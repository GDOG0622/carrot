const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { setTimeout: wait } = require('node:timers/promises');
const { initBackgroundChat } = require('../plugin/background-chat');

const base = '/background-chat/jobs';
const first = 'data: {"choices":[{"delta":{"content":"one "}}]}\n\n';
const last = 'data: {"choices":[{"delta":{"content":"two"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';

async function eventually(check, timeout = 2500) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        const result = await check();
        if (result) return result;
        await wait(20);
    }
    assert.fail('Timed out waiting for the expected state');
}

async function fixture(t, directory, assets = new Map()) {
    const routes = [];
    const register = method => (name, handler) => {
        routes.push({ method, path: new RegExp('^' + name.replace(':id', '([^/]+)') + '$'), handler });
    };
    const notifications = [];
    const sources = new Map();
    const count = new Map();
    const cleanup = initBackgroundChat({ get: register('GET'), post: register('POST') },
        async (user, local, payload) => { notifications.push({ user, local, ...payload }); }, directory);

    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://localhost');
        const pathname = url.pathname.replace(/^\/api\/plugins\/carrot(?=\/background-chat\/)/, '');
        res.status = num => { res.statusCode = num; return res; };
        res.set = (name, value) => {
            for (const [key, item] of Object.entries(typeof name === 'string' ? { [name]: value } : name)) {
                res.setHeader(key, item);
            }
            return res;
        };
        res.json = data => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(data)); };
        res.sendStatus = num => { res.statusCode = num; res.end(); };
        if (req.method === 'GET' && assets.has(pathname)) {
            res.setHeader('Content-Type', pathname === '/' ? 'text/html' : 'text/javascript');
            res.end(assets.get(pathname));
            return;
        }
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        req.body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
        if (pathname === '/api/chats/save' && req.method === 'POST') return res.json({ result: 'ok' });
        if (url.pathname === '/api/backends/chat-completions/generate') {
            const input = req.body.messages[0].content;
            assert.equal(req.headers.cookie, 'session=fixture');
            assert.equal(req.headers['x-csrf-token'], 'fixture-token');
            count.set(input, (count.get(input) || 0) + 1);
            res.setHeader('Content-Type', 'text/event-stream');
            res.write(first);
            sources.set(input, { end: () => res.end(last), res });
            return;
        }
        req.user = req.headers['x-test-user'] ? { profile: { handle: req.headers['x-test-user'] } } : undefined;
        req.query = Object.fromEntries(url.searchParams);
        for (const route of routes) {
            const match = route.path.exec(pathname);
            if (match && route.method === req.method) {
                req.params = { id: match[1] };
                return route.handler(req, res);
            }
        }
        res.sendStatus(404);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        cleanup();
        server.closeAllConnections();
        server.close();
    });

    const origin = 'http://127.0.0.1:' + server.address().port;
    function request(route, init = {}, account = 'tester') {
        return fetch(origin + route, {
            ...init,
            headers: {
                'Content-Type': 'application/json', 'X-Test-User': account,
                'X-CSRF-Token': 'fixture-token', Cookie: 'session=fixture',
            },
        });
    }
    function start(id, input) {
        return request(base, { method: 'POST', body: JSON.stringify({
            id, anchor: { index: 1, date: 'today' }, notification: { successTitle: 'Finished' },
            payload: { stream: true, chat_completion_source: 'openai', messages: [{ role: 'user', content: input }] },
        }) });
    }
    return { origin, request, start, sources, count, notifications };
}

test('background generation survives disconnection, resumes by byte offset and notifies only when unseen', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'carrot-chat-test-'));
    t.after(async () => {
        for (const file of await fs.readdir(directory)) await fs.unlink(path.join(directory, file));
        await fs.rmdir(directory);
    });
    const testServer = await fixture(t, directory);
    const { request, start, count, sources, notifications } = testServer;
    const disconnected = '0'.repeat(32);
    const seen = '1'.repeat(32);
    const cancelled = '2'.repeat(32);

    assert.equal((await start(disconnected, 'detached')).status, 202);
    assert.equal((await start(disconnected, 'detached')).status, 202);
    const connection = new AbortController();
    const response = await request(base + '/' + disconnected + '/stream', { signal: connection.signal });
    assert.equal(response.headers.get('X-Carrot-Status'), '200');
    const reader = response.body.getReader();
    assert.equal(Buffer.from((await reader.read()).value).toString(), first);
    connection.abort();
    await assert.rejects(reader.read(), { name: 'AbortError' });
    assert.equal(sources.get('detached').res.destroyed, false);
    assert.equal(count.get('detached'), 1);
    assert.equal((await request(base + '/' + disconnected, {}, 'another-account')).status, 404);
    assert.equal((await request(base + '/' + disconnected + '/stream', {}, 'another-account')).status, 404);
    sources.get('detached').end();

    assert.equal((await start(seen, 'foreground')).status, 202);
    await eventually(() => sources.get('foreground'));
    sources.get('foreground').end();
    assert.equal((await request(base + '/' + seen + '/seen', { method: 'POST' })).status, 204);
    assert.equal((await start(cancelled, 'cancelled')).status, 202);
    await eventually(() => sources.get('cancelled'));
    assert.equal((await request(base + '/' + cancelled + '/cancel', { method: 'POST' })).status, 204);
    await eventually(() => sources.get('cancelled').res.destroyed);

    const result = await eventually(async () => {
        const state = await (await request(base + '/' + disconnected)).json();
        return state.state === 'done' && state;
    });
    assert.equal(result.anchor.index, 1);
    assert.equal(result.length, Buffer.byteLength(first + last));
    assert.equal(await (await request(base + '/' + disconnected + '/stream?offset=' + Buffer.byteLength(first))).text(), last);
    await eventually(() => notifications.length > 0, 6500);
    assert.deepEqual(notifications.map(item => [item.user, item.title, item.tag]), [
        ['tester', 'Finished', 'carrot-background-' + disconnected],
    ]);
    const restarted = await fixture(t, directory);
    assert.equal(await (await restarted.request(base + '/' + disconnected + '/stream')).text(), first + last);
});

let chromium;
try { ({ chromium } = require(process.env.CARROT_PLAYWRIGHT_MODULE || 'playwright')); } catch {}

test('browser: a normal send survives closing the tab and returns to the correct chat', {
    skip: !chromium && 'Set CARROT_PLAYWRIGHT_MODULE',
}, async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'carrot-chat-browser-'));
    t.after(async () => {
        for (const file of await fs.readdir(directory)) await fs.unlink(path.join(directory, file));
        await fs.rmdir(directory);
    });
    const assets = new Map([
        ['/', '<script type="module" src="/fixture.js"></script>'],
        ['/background-chat.js', await fs.readFile(path.join(__dirname, '..', 'background-chat.js'), 'utf8')],
        ['/script.js', 'export const cleanUpMessage = ({ getMessage }) => getMessage.trim(); export const extractMessageFromData = data => data.choices[0].message.content;'],
        ['/scripts/openai.js', 'export const getStreamingReply = data => data.choices?.[0]?.delta?.content || "";'],
        ['/scripts/sse-stream.js', String.raw`
            export default class EventSourceStream extends TransformStream {
                constructor() {
                    let pending = '';
                    const decoder = new TextDecoder();
                    super({ transform(chunk, controller) {
                        pending += decoder.decode(chunk, { stream: true });
                        const lines = pending.split('\n');
                        pending = lines.pop();
                        for (const line of lines) {
                            if (line.startsWith('data:')) controller.enqueue({ data: line.slice(5).trim() });
                        }
                    } });
                }
            }
        `],
        ['/request-headers.js', 'export const jsonRequestHeaders = () => ({ "Content-Type": "application/json", "X-CSRF-Token": "fixture-token" });'],
        ['/fixture.js', `
            import { initBackgroundChat } from '/background-chat.js';
            const eventTypes = Object.fromEntries([
                'GENERATION_AFTER_COMMANDS', 'MESSAGE_SENT', 'CHAT_COMPLETION_SETTINGS_READY',
                'GENERATION_ENDED', 'GENERATION_STOPPED', 'CHAT_CHANGED', 'MESSAGE_RECEIVED',
            ].map(event => [event, event]));
            const events = new Map();
            const eventSource = {
                on(event, handler) {
                    if (!events.has(event)) events.set(event, []);
                    events.get(event).push(handler);
                },
                async emit(event, ...args) {
                    for (const handler of events.get(event) || []) await handler(...args);
                },
            };
            const chatId = new URL(location.href).searchParams.get('chat') || 'target';
            const savedKey = 'saved-' + chatId;
            const ctx = {
                chatId, characterId: 0, characters: [{ avatar: 'character.png' }],
                chat: JSON.parse(localStorage.getItem(savedKey) || 'null')
                    || [{ is_user: false, mes: 'Hello' }, { is_user: true, mes: 'Test', send_date: 'today' }],
                eventSource, eventTypes,
                async saveReply({ getMessage }) { ctx.chat.push({ is_user: false, mes: getMessage }); },
                async saveChat() {
                    const result = await fetch('/api/chats/save', { method: 'POST', body: JSON.stringify(ctx.chat) });
                    if (result.ok) localStorage.setItem(savedKey, JSON.stringify(ctx.chat));
                },
            };
            window.SillyTavern = { getContext: () => ctx };
            initBackgroundChat(() => ({ backgroundChat: true, notifWebPush: true, notifSuccessTitle: 'Finished' }));
            window.submit = async (input) => {
                await eventSource.emit(eventTypes.GENERATION_AFTER_COMMANDS, 'normal', {}, false);
                await eventSource.emit(eventTypes.MESSAGE_SENT, 1);
                const payload = {
                    stream: true, chat_completion_source: 'openai',
                    messages: [{ role: 'user', content: input }],
                };
                await eventSource.emit(eventTypes.CHAT_COMPLETION_SETTINGS_READY, payload);
                const response = await fetch('/api/backends/chat-completions/generate', {
                    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'fixture-token' },
                    body: JSON.stringify(payload), signal: new AbortController().signal,
                });
                await response.text();
                await eventSource.emit(eventTypes.GENERATION_ENDED);
            };
        `],
    ]);
    const { origin, sources, count, notifications } = await fixture(t, directory, assets);
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    try {
        const context = await browser.newContext({ extraHTTPHeaders: { 'X-Test-User': 'tester' } });
        await context.addCookies([{ name: 'session', value: 'fixture', url: origin }]);
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.goto(origin);
        await page.waitForFunction(() => typeof window.submit === 'function', { timeout: 5000 });
        await page.evaluate(() => { void window.submit('browser-closed'); });
        await eventually(() => sources.get('browser-closed'));
        await page.close();
        sources.get('browser-closed').end();
        await eventually(() => notifications.length === 1, 6500);
        assert.equal(notifications[0].title, 'Finished');
        assert.equal(count.get('browser-closed'), 1);

        const reopened = await context.newPage();
        reopened.on('pageerror', error => errors.push(error.message));
        await reopened.goto(origin + '/?chat=other');
        await reopened.waitForFunction(() => Boolean(window.SillyTavern));
        assert.equal(await reopened.evaluate(() => window.SillyTavern.getContext().chat.length), 2);
        await reopened.goto(origin);
        await reopened.waitForFunction(() => JSON.parse(localStorage.getItem('saved-target') || '[]').length === 3);
        assert.equal(await reopened.evaluate(() => window.SillyTavern.getContext().chat.at(-1).mes), 'one two');
        assert.equal(await reopened.evaluate(() => JSON.parse(localStorage.getItem('carrot.backgroundChat.jobs')).length), 0);
        await reopened.reload();
        await reopened.waitForFunction(() => Boolean(window.SillyTavern));
        assert.equal(await reopened.evaluate(() => window.SillyTavern.getContext().chat.length), 3);

        const foreground = await context.newPage();
        await foreground.goto(origin + '/?chat=foreground');
        await foreground.waitForFunction(() => typeof window.submit === 'function');
        await foreground.bringToFront();
        const seen = foreground.waitForResponse(response => response.url().endsWith('/seen') && response.status() === 204);
        await foreground.evaluate(() => { void window.submit('browser-foreground'); });
        await eventually(() => sources.get('browser-foreground'));
        sources.get('browser-foreground').end();
        await seen;
        assert.equal(count.get('browser-foreground'), 1);

        const legacy = await context.newPage();
        await legacy.route('**/background-chat/jobs', route => route.fulfill({ status: 404, body: '' }));
        await legacy.goto(origin + '/?chat=legacy');
        await legacy.waitForFunction(() => typeof window.submit === 'function');
        await legacy.evaluate(() => { void window.submit('old-backend'); });
        await eventually(() => sources.get('old-backend'));
        sources.get('old-backend').end();
        assert.equal(count.get('old-backend'), 1);
        assert.deepEqual(errors, []);
    } finally {
        await browser.close();
    }
});
