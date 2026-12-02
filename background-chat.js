import { cleanUpMessage, extractMessageFromData } from '/script.js';
import { getStreamingReply } from '/scripts/openai.js';
import EventSourceStream from '/scripts/sse-stream.js';
import { jsonRequestHeaders } from './request-headers.js';

const API = '/api/plugins/carrot/background-chat/jobs';
const GENERATE = '/api/backends/chat-completions/generate';
const SAVE_CHAT = '/api/chats/save';
const CACHED_FOR = 24 * 60 * 60 * 1000;
const JOBS_KEY = 'carrot.backgroundChat.jobs';
const RECONNECT_MS = 750;

function context() {
    return window.SillyTavern?.getContext?.();
}

function conversation(ctx) {
    const avatar = ctx?.characters?.[ctx.characterId]?.avatar;
    if (ctx?.groupId || !ctx?.chatId || !avatar) return '';
    return JSON.stringify([avatar, ctx.chatId]);
}

function newId() {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), value => value.toString(16).padStart(2, '0')).join('');
}

function pendingJobs() {
    try {
        const records = JSON.parse(localStorage.getItem(JOBS_KEY) || '[]');
        return Array.isArray(records) ? records.filter(job => Date.now() - job.createdAt < CACHED_FOR) : [];
    } catch {
        return [];
    }
}

function updatePending(update) {
    try {
        localStorage.setItem(JOBS_KEY, JSON.stringify(update(pendingJobs())));
    } catch {
        // The server can still finish and notify if browser storage is unavailable.
    }
}

async function extractReply(response, job) {
    if (!job.stream) {
        const data = await response.json();
        const choice = data?.choices?.[0]?.message;
        return {
            text: extractMessageFromData(data, 'openai'),
            reasoning: choice?.reasoning_content ?? choice?.reasoning ?? data?.content?.find?.(part => part.type === 'thinking')?.thinking,
        };
    }
    const reader = response.body.pipeThrough(new EventSourceStream()).getReader();
    const state = { reasoning: '', images: [], signature: '', toolSignatures: {} };
    let text = '';
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done || value.data === '[DONE]') break;
            const data = JSON.parse(value.data);
            if (data.choices?.[0]?.index > 0) continue;
            text += getStreamingReply(data, state, { chatCompletionSource: job.source || null });
        }
    } finally {
        await reader.cancel().catch(() => {});
    }
    return { text, reasoning: state.reasoning, imageUrls: state.images, reasoningSignature: state.signature };
}

export function initBackgroundChat(getSettings) {
    const initial = context();
    if (!initial?.eventSource) return () => false;

    const nativeFetch = window.fetch.bind(window);
    const { eventSource, eventTypes } = initial;
    let candidate = null;
    let currentJob = null;
    let recoveryTimer = null;
    let recovering = false;
    let generationInProgress = false;
    let savingRecoveredReply = null;

    const visible = () => !document.hidden && document.hasFocus();
    const forget = id => updatePending(jobs => jobs.filter(job => job.id !== id));
    const get = (path, signal) => nativeFetch(path, { signal, cache: 'no-store' });
    const post = (path, body, keepalive = false) => nativeFetch(path, {
        method: 'POST', headers: jsonRequestHeaders(), body: JSON.stringify(body), keepalive,
        signal: keepalive ? undefined : AbortSignal.timeout(15_000),
    });
    const tellServer = (id, action) => post(API + '/' + id + '/' + action, {}, true).catch(() => {});
    const status = (id, signal) => get(API + '/' + id, signal);

    function scheduleRecovery(delay = 300) {
        clearTimeout(recoveryTimer);
        recoveryTimer = setTimeout(() => recover().catch(error => {
            console.warn('[carrot] 恢复后台聊天失败', error.message);
        }), delay);
    }

    async function recover() {
        const ctx = context();
        const key = conversation(ctx);
        if (document.hidden || generationInProgress || !key || recovering) return;
        const jobs = pendingJobs().filter(job => job.key === key);
        if (!jobs.length) return;
        recovering = true;
        let unfinished = false;
        try {
            for (const { id } of jobs) {
                const restore = async () => {
                    if (!pendingJobs().some(job => job.id === id)) return;
                    const response = await status(id);
                    if (response.status === 404) return forget(id);
                    if (!response.ok) return;
                    const job = await response.json();
                    if (job.state === 'running') {
                        unfinished = true;
                        return;
                    }
                    if (job.state !== 'done') return forget(id);
                    const { index, date } = job.anchor;
                    const user = ctx.chat[index];
                    const reply = ctx.chat[index + 1];
                    if (!user?.is_user || String(user.send_date) !== date) return;
                    const replacePartial = reply?.extra?.carrotBackgroundPartial === id;
                    if (ctx.chat.length !== (replacePartial ? index + 2 : index + 1)) return;

                    const content = await get(API + '/' + id + '/stream');
                    if (!content.ok) return;
                    const { text, ...extra } = await extractReply(content, job);
                    if (typeof text !== 'string' || !text.trim()) return;
                    const latest = context();
                    if (conversation(latest) !== key || latest.chat !== ctx.chat || latest.chat.length !== (replacePartial ? index + 2 : index + 1)
                        || latest.chat[index] !== user || latest.chat[index + 1] !== reply || generationInProgress) return;

                    const getMessage = cleanUpMessage({ getMessage: text, isImpersonate: false, isContinue: false });
                    if (!getMessage.trim()) return;
                    await latest.saveReply({ type: replacePartial ? 'appendFinal' : 'normal', getMessage, ...extra });
                    if (replacePartial) delete reply.extra.carrotBackgroundPartial;
                    savingRecoveredReply = { id, key };
                    try {
                        await latest.saveChat();
                    } finally {
                        savingRecoveredReply = null;
                    }
                };
                if (navigator.locks) {
                    await navigator.locks.request('carrot.backgroundChat.' + id, { ifAvailable: true }, lock => lock && restore());
                } else {
                    await restore();
                }
            }
        } finally {
            recovering = false;
            if (unfinished) scheduleRecovery(3000);
        }
    }

    async function relay(input, init, attempt, payload) {
        const id = newId();
        const { signal } = init;
        const base = API + '/' + id;
        const settings = getSettings();
        const notification = settings.notifWebPush ? {
            successTitle: settings.notifSuccessTitle, successBody: settings.notifSuccessBody,
            failTitle: settings.notifFailTitle, failBody: settings.notifFailBody,
        } : null;
        const start = { id, payload, anchor: attempt.anchor, notification };
        signal?.throwIfAborted();

        updatePending(jobs => [...jobs, { id, key: attempt.key, createdAt: Date.now() }]);
        const job = { id, key: attempt.key, anchor: attempt.anchor, notification, signal, started: false };
        currentJob = job;
        let accepted;
        try {
            accepted = await post(API, start);
        } catch {
            // An acknowledgement can be lost after the server received the job.
            // Retry with the same ID so the upstream request is never repeated.
            signal?.throwIfAborted();
            accepted = await post(API, start);
        }
        if (accepted.status === 404 || accepted.status === 405) {
            forget(id);
            if (currentJob === job) currentJob = null;
            return nativeFetch(input, init);
        }
        if (accepted.status !== 202) {
            forget(id);
            if (currentJob === job) currentJob = null;
            return accepted;
        }
        job.started = true;

        if (job.cancelled) tellServer(id, 'cancel');
        signal?.throwIfAborted();

        function stream(offset) {
            return get(base + '/stream?offset=' + offset, signal);
        }

        let reader;
        let first;
        let offset = 0;
        let attempts = 0;
        let closed = false;
        const waitToRetry = async (error) => {
            signal?.throwIfAborted();
            if (closed || ++attempts > 3) throw error;
            await new Promise(resolve => setTimeout(resolve, RECONNECT_MS));
        };
        while (!first) {
            try {
                first = await stream(0);
            } catch (error) {
                await waitToRetry(error);
            }
        }
        if (!first.ok) return first;
        reader = first.body?.getReader();
        const code = Number(first.headers.get('X-Carrot-Status') || 502);
        const headers = first.headers.get('content-type')
            ? { 'Content-Type': first.headers.get('content-type') }
            : undefined;

        const body = new ReadableStream({
            async pull(controller) {
                while (!closed) {
                    try {
                        if (!reader) {
                            const response = await stream(offset);
                            if (!response.ok || !response.body) throw new Error('后台生成连接恢复失败');
                            reader = response.body.getReader();
                        }
                        const chunk = await reader.read();
                        if (chunk.done) {
                            const check = await status(id, signal);
                            if (!check.ok) throw new Error('后台生成状态不可用');
                            const saved = await check.json();
                            if (saved.state === 'running' || saved.length > offset) throw new Error('后台生成连接已中断');
                            controller.close();
                            return;
                        }
                        offset += chunk.value.byteLength;
                        attempts = 0;
                        controller.enqueue(chunk.value);
                        return;
                    } catch (error) {
                        reader = null;
                        await waitToRetry(error);
                    }
                }
            },
            cancel(reason) {
                closed = true;
                return reader?.cancel(reason);
            },
        });
        const statusCode = code >= 200 && code <= 599 ? code : 502;
        return new Response([204, 205, 304].includes(statusCode) ? null : body, { status: statusCode, headers });
    }

    eventSource.on(eventTypes.GENERATION_AFTER_COMMANDS, (type, options, dryRun) => {
        if (type === 'quiet' || dryRun) return;
        generationInProgress = true;
        currentJob = null;
        const key = conversation(context());
        candidate = type === 'normal' && !options?.automatic_trigger && getSettings().backgroundChat && key ? { key } : null;
    });

    eventSource.on(eventTypes.MESSAGE_SENT, (index) => {
        const ctx = context();
        const message = ctx?.chat[index];
        if (candidate && conversation(ctx) === candidate.key && message?.is_user && message.send_date) {
            candidate.anchor = { index, date: String(message.send_date) };
        }
    });

    eventSource.on(eventTypes.CHAT_COMPLETION_SETTINGS_READY, data => {
        if (candidate?.anchor) candidate.payload = data;
    });

    eventSource.on(eventTypes.MESSAGE_RECEIVED, index => {
        const job = currentJob;
        const ctx = context();
        if (!job?.started || job.cancelled || conversation(ctx) !== job.key
            || index !== job.anchor.index + 1 || String(ctx.chat[job.anchor.index]?.send_date) !== job.anchor.date) return;
        const reply = ctx.chat[index];
        if (!reply || reply.is_user || reply.is_system) return;
        if (job.signal?.aborted) (reply.extra ??= {}).carrotBackgroundPartial = job.id;
        else job.receivedReply = true;
    });

    function generationFinished() {
        generationInProgress = false;
        candidate = null;
        if (visible() && currentJob?.notification && currentJob.started && !currentJob.signal?.aborted) {
            tellServer(currentJob.id, 'seen');
        }
        scheduleRecovery(1000);
    }
    eventSource.on(eventTypes.GENERATION_ENDED, generationFinished);
    eventSource.on(eventTypes.GENERATION_STOPPED, () => {
        if (currentJob && !document.hidden) {
            currentJob.cancelled = true;
            if (currentJob.started) tellServer(currentJob.id, 'cancel');
        }
        generationFinished();
    });
    eventSource.on(eventTypes.CHAT_CHANGED, () => {
        generationInProgress = false;
        candidate = null;
        scheduleRecovery();
    });
    window.addEventListener('pageshow', () => scheduleRecovery());
    window.addEventListener('online', () => scheduleRecovery());
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) scheduleRecovery();
    });

    window.fetch = function (input, init) {
        if (input === SAVE_CHAT && init?.method === 'POST') {
            const completed = savingRecoveredReply || (currentJob?.receivedReply ? currentJob : null);
            if (completed?.key === conversation(context())) {
                // SillyTavern's saveChat() can catch save errors internally.
                // Clear the recovery pointer only when the save actually succeeded.
                return nativeFetch(input, init).then(response => {
                    if (response.ok) forget(completed.id);
                    return response;
                });
            }
        }
        if (input === GENERATE && init?.method === 'POST' && typeof init.body === 'string'
            && candidate?.payload && conversation(context()) === candidate.key
            && init.body === JSON.stringify(candidate.payload)) {
            const attempt = candidate;
            candidate = null;
            if (!attempt.payload.tools?.length && Number(attempt.payload.n || 1) === 1) {
                return relay(input, init, attempt, attempt.payload);
            }
        }
        return nativeFetch(input, init);
    };
    scheduleRecovery();
    return () => Boolean(currentJob?.started && currentJob.notification);
}
