const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { createHash } = require('node:crypto');

const ROUTE = '/background-chat';
const GENERATE_PATH = '/api/backends/chat-completions/generate';
const RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_REPLY_BYTES = 16 * 1024 * 1024;
const MAX_RUNNING_PER_USER = 3;
const MAX_RUNNING = 24;
const MAX_RUNTIME_MS = 30 * 60 * 1000;
const NOTIFY_GRACE_MS = 5000;
const FILE_NAME = /^[a-f0-9]{64}\.json(?:\.tmp)?$/;
const VALID_ID = /^[a-f0-9]{32}$/;

function resultState(job, body) {
    if (job.status < 200 || job.status >= 300 || !body.length) return 'failed';
    const text = body.toString('utf8');
    if (!job.stream) {
        try {
            const data = JSON.parse(text);
            return data && !data.error ? 'done' : 'failed';
        } catch {
            return 'failed';
        }
    }
    let ended = false;
    let hasReply = false;
    for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const value = line.slice(5).trim();
        if (value === '[DONE]') {
            ended = true;
            continue;
        }
        try {
            const data = JSON.parse(value);
            const reason = data.choices?.[0]?.finish_reason ?? data.candidates?.[0]?.finishReason;
            const delta = data.choices?.[0]?.delta;
            if (data.error || data.type === 'error' || data.promptFeedback?.blockReason
                || ['content_filter', 'length', 'refusal', 'SAFETY', 'MAX_TOKENS', 'RECITATION'].includes(reason)
                || ['max_tokens', 'refusal'].includes(data.delta?.stop_reason) || delta?.refusal) return 'failed';
            if (delta?.content || data.choices?.[0]?.message?.content || data.choices?.[0]?.text || data.delta?.text || data.text
                || data.delta?.message?.content?.text || data.delta?.message?.tool_plan
                || data.candidates?.[0]?.content?.parts?.some(part => (part.text && !part.thought) || part.inlineData)
                || data.type === 'content-delta') hasReply = true;
            if (reason || data.type === 'message_stop' || data.type === 'message-end') ended = true;
        } catch {
            continue;
        }
    }
    return ended && hasReply ? 'done' : 'failed';
}

function initBackgroundChat(router, sendNotification, directory = path.join(__dirname, 'background-data')) {
    const jobs = new Map();
    const timers = new Set();
    const httpAgent = new http.Agent({ keepAlive: false });
    const httpsAgent = new https.Agent({ keepAlive: false, rejectUnauthorized: false });
    const keyFor = (user, id) => createHash('sha256').update(JSON.stringify([user, id])).digest('hex');
    const filename = (key) => path.join(directory, key + '.json');

    function getJob(req) {
        const user = req.user?.profile?.handle;
        const id = req.params.id;
        if (!user || !VALID_ID.test(id)) return null;
        const key = keyFor(user, id);
        const current = jobs.get(key);
        if (current) return current;
        try {
            const data = JSON.parse(fs.readFileSync(filename(key), 'utf8'));
            if (Date.now() - data.finishedAt > RETENTION_MS) return null;
            return { ...data, chunks: [Buffer.from(data.body, 'base64')], readers: new Set() };
        } catch (error) {
            if (error.code !== 'ENOENT') console.warn('[carrot] 无法读取后台回复', error.message);
            return null;
        }
    }

    function publish(job) {
        for (const send of job.readers) send();
    }

    function finish(job, state) {
        if (job.state !== 'running') return;
        clearTimeout(job.timeout);
        if (!job.status) job.status = 502;
        const body = Buffer.concat(job.chunks);
        job.finishedAt = Date.now();
        job.state = state === 'done' ? resultState(job, body) : state;
        try {
            fs.mkdirSync(directory, { recursive: true });
            const file = filename(job.key);
            const temporary = file + '.tmp';
            fs.writeFileSync(temporary, JSON.stringify({
                id: job.id, anchor: job.anchor, state: job.state, status: job.status,
                contentType: job.contentType, stream: job.stream, source: job.source,
                length: job.length, finishedAt: job.finishedAt, body: body.toString('base64'),
            }), { mode: 0o600 });
            fs.renameSync(temporary, file);
        } catch (error) {
            console.warn('[carrot] 无法保存后台回复', error.message);
            job.state = 'failed';
        }
        publish(job);
        if (!job.notification || job.state === 'cancelled' || job.seen) return;

        const timer = setTimeout(async () => {
            timers.delete(timer);
            if (job.seen) return;
            const { local, successTitle, successBody, failTitle, failBody } = job.notification;
            const done = job.state === 'done';
            try {
                await sendNotification(job.user, local, {
                    title: done ? successTitle : failTitle,
                    body: done ? successBody : failBody,
                    tag: 'carrot-background-' + job.id,
                });
            } catch (error) {
                console.warn('[carrot] 后台生成通知失败', error.message);
            }
        }, NOTIFY_GRACE_MS);
        timer.unref();
        timers.add(timer);
    }

    function run(job, req, payload) {
        const encrypted = Boolean(req.socket.encrypted);
        const address = String(req.socket.localAddress || '');
        const host = address.includes(':') && !address.startsWith('::ffff:') ? '::1' : '127.0.0.1';
        const body = Buffer.from(JSON.stringify(payload));
        const headers = {
            'content-type': 'application/json',
            'content-length': body.length,
            'accept-encoding': 'identity',
        };
        for (const name of ['cookie', 'authorization', 'x-csrf-token']) {
            if (typeof req.headers[name] === 'string') headers[name] = req.headers[name];
        }
        const transport = encrypted ? https : http;
        const upstream = transport.request({
            host, port: req.socket.localPort, path: GENERATE_PATH, method: 'POST', headers,
            agent: encrypted ? httpsAgent : httpAgent,
        }, (response) => {
            job.status = response.statusCode;
            job.contentType = response.headers['content-type'] || '';
            publish(job);
            response.on('data', (chunk) => {
                if (job.state !== 'running') return;
                if (job.length + chunk.length > MAX_REPLY_BYTES) {
                    finish(job, 'failed');
                    upstream.destroy();
                    return;
                }
                job.chunks.push(chunk);
                job.length += chunk.length;
                publish(job);
            });
            response.on('end', () => finish(job, 'done'));
            response.on('error', () => finish(job, 'failed'));
            response.on('close', () => {
                if (!response.complete) finish(job, 'failed');
            });
        });
        job.upstream = upstream;
        upstream.on('error', () => finish(job, 'failed'));
        job.timeout = setTimeout(() => {
            finish(job, 'failed');
            upstream.destroy();
        }, MAX_RUNTIME_MS);
        job.timeout.unref();
        upstream.end(body);
    }

    function serve(job, res, offset) {
        let index = 0;
        let sent = 0;
        let paused = false;
        const close = () => job.readers.delete(send);
        const resume = () => {
            paused = false;
            send();
        };
        function send() {
            if (res.destroyed || res.writableEnded || paused || !job.status) return;
            if (!res.headersSent) {
                res.set({
                    'Cache-Control': 'no-store, no-transform',
                    'X-Accel-Buffering': 'no',
                    'X-Carrot-Status': String(job.status),
                });
                if (job.contentType) res.set('Content-Type', job.contentType);
                res.flushHeaders();
            }
            while (index < job.chunks.length) {
                const chunk = job.chunks[index++];
                const from = Math.max(0, offset - sent);
                sent += chunk.length;
                if (from >= chunk.length) continue;
                if (!res.write(chunk.subarray(from))) {
                    paused = true;
                    res.once('drain', resume);
                    return;
                }
            }
            if (job.state !== 'running') res.end();
        }
        res.once('close', close);
        job.readers.add(send);
        send();
    }

    function removeExpired() {
        const cutoff = Date.now() - RETENTION_MS;
        for (const [key, job] of jobs) {
            if (job.finishedAt && job.readers.size === 0 && Date.now() - job.finishedAt > 30_000) jobs.delete(key);
        }
        try {
            for (const name of fs.readdirSync(directory)) {
                if (!FILE_NAME.test(name)) continue;
                const file = path.join(directory, name);
                try {
                    if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file);
                } catch (error) {
                    if (error.code !== 'ENOENT') console.warn('[carrot] 无法清理后台回复', error.message);
                }
            }
        } catch (error) {
            if (error.code !== 'ENOENT') console.warn('[carrot] 无法清理后台回复目录', error.message);
        }
    }

    router.post(ROUTE + '/jobs', (req, res) => {
        const user = req.user?.profile?.handle;
        if (!user) return res.sendStatus(403);
        const { id, payload, anchor, notification } = req.body || {};
        if (!VALID_ID.test(id) || !payload || !Array.isArray(payload.messages) || !anchor
            || !Number.isInteger(anchor.index) || anchor.index < 0
            || typeof anchor.date !== 'string' || !anchor.date || anchor.date.length > 128) return res.sendStatus(400);
        const key = keyFor(user, id);
        if (jobs.has(key) || fs.existsSync(filename(key))) return res.sendStatus(202);
        const active = Array.from(jobs.values()).filter(job => job.state === 'running');
        if (active.length >= MAX_RUNNING || active.filter(job => job.user === user).length >= MAX_RUNNING_PER_USER) {
            return res.sendStatus(429);
        }

        const text = (value, fallback = '') => typeof value === 'string' ? value.slice(0, 300) || fallback : fallback;
        const job = {
            id, key, user, anchor: { index: anchor.index, date: anchor.date },
            stream: Boolean(payload.stream), source: text(payload.chat_completion_source),
            chunks: [], readers: new Set(), length: 0, state: 'running', status: 0,
            notification: notification ? {
                local: require('./termux-notify').isLocalRequest(req),
                successTitle: text(notification.successTitle, 'AI 回复完成'),
                successBody: text(notification.successBody),
                failTitle: text(notification.failTitle, 'AI 回复中断'),
                failBody: text(notification.failBody),
            } : null,
        };
        jobs.set(key, job);
        try {
            run(job, req, payload);
        } catch {
            finish(job, 'failed');
        }
        res.sendStatus(202);
    });

    router.get(ROUTE + '/jobs/:id', (req, res) => {
        const job = getJob(req);
        if (!job) return res.sendStatus(404);
        res.set('Cache-Control', 'no-store');
        res.json({
            state: job.state, anchor: job.anchor, finishedAt: job.finishedAt,
            stream: job.stream, source: job.source, length: job.length,
        });
    });

    router.get(ROUTE + '/jobs/:id/stream', (req, res) => {
        const job = getJob(req);
        if (!job) return res.sendStatus(404);
        const offset = Number(req.query.offset ?? 0);
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > job.length) return res.sendStatus(416);
        serve(job, res, offset);
    });

    router.post(ROUTE + '/jobs/:id/seen', (req, res) => {
        const job = getJob(req);
        if (!job) return res.sendStatus(404);
        job.seen = true;
        res.sendStatus(204);
    });

    router.post(ROUTE + '/jobs/:id/cancel', (req, res) => {
        const job = getJob(req);
        if (!job) return res.sendStatus(404);
        job.seen = true;
        if (job.state === 'running') {
            finish(job, 'cancelled');
            job.upstream?.destroy();
        }
        res.sendStatus(204);
    });

    removeExpired();
    const cleanup = setInterval(removeExpired, 60_000);
    cleanup.unref();
    return () => {
        clearInterval(cleanup);
        for (const timer of timers) clearTimeout(timer);
        for (const job of jobs.values()) clearTimeout(job.timeout);
        httpAgent.destroy();
        httpsAgent.destroy();
    };
}

module.exports = { initBackgroundChat };
