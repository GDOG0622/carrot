import {
    exportLegacySettings,
    flushSettings,
    getSettings,
    importLegacySettings,
    saveSettings,
} from './config.js';
import { POPUP_RESULT, POPUP_TYPE, Popup } from '/scripts/popup.js';
import { rewriteCatboxUrl } from './catbox-proxy.js';

let _notificationSoundsInited = false;
const _soundAudioCache = new Map();
const GLOBAL_FONT_STYLE_ID = 'cip-global-font-style';

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function escapeCssString(value) {
    return String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ');
}

function isCssFontUrl(url) {
    try {
        return new URL(url, window.location.href).pathname.toLowerCase().endsWith('.css');
    } catch (error) {
        return /\.css(?:[?#].*)?$/i.test(url);
    }
}

function getFontFormat(url) {
    const lower = String(url || '').split(/[?#]/)[0].toLowerCase();
    if (lower.endsWith('.woff2')) return 'woff2';
    if (lower.endsWith('.woff')) return 'woff';
    if (lower.endsWith('.ttf') || lower.endsWith('.tff')) return 'truetype';
    if (lower.endsWith('.otf')) return 'opentype';
    return '';
}

function normalizeMessageFontSize(value) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return '';
    return String(Math.min(96, Math.max(8, parsed)));
}

function normalizeMessageFontWeight(value) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return '';
    return String(Math.min(1000, Math.max(100, parsed)));
}

function normalizeMessageLineHeight(value) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return '';
    return String(Math.min(4, Math.max(0.8, parsed)));
}

function normalizeMessageParagraphSpacing(value) {
    if (value === '' || value === null || value === undefined) return '';
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) return '';
    return String(Math.min(96, Math.max(0, parsed)));
}

function normalizeMessageLetterSpacing(value) {
    // 允许负值和 0；空字符串表示不设置
    if (value === '' || value === null || value === undefined) return '';
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return '';
    return String(Math.min(20, Math.max(-5, parsed)));
}

// === 消息字体度量：行内 !important 注入 ===
// 为什么用行内而不是 <style>：酒馆自定义 CSS 可能更具体、在后面、或也用 !important，
// 从而盖过 carrot 注入的样式表规则。行内 style 的 !important 优先级高于任何外部样式表，
// 无论对方多具体、加没加 !important，都必胜。度量走这里，字体家族仍走 <style>（buildGlobalFontCss）。
const CARROT_MSG_TEXT_SELECTOR = '.mes_text';
// 段间距的落点。酒馆原生消息里「一段」就是 showdown 出来的 <p>；胡萝卜自定义渲染的消息
// 则不是——气泡/系统行/时间戳这些块级元素都是 <div>，而且 v8.0.55 把 messageFormatting
// 多包的那层 <p> 拆掉之后，气泡里已经完全没有 <p> 可打了（以前那份 margin 还是打在气泡
// 内部、把气泡撑高，本来也不是段间距该有的样子）。所以这里补上 .carrot-format-rendered
// 的顶层块：一块就是一段，段间距就是块与块之间的距离，正文行和气泡的行为也一致了。
const CARROT_MSG_PARAGRAPH_SELECTOR = '.mes_text p, .mes_text .carrot-format-rendered > *';
let _msgMetricsObserver = null;

function getMessageMetrics() {
    const s = getSettings();
    return {
        size: normalizeMessageFontSize(s.globalMessageFontSize),
        weight: normalizeMessageFontWeight(s.globalMessageFontWeight),
        lineHeight: normalizeMessageLineHeight(s.globalMessageLineHeight),
        letterSpacing: normalizeMessageLetterSpacing(s.globalMessageLetterSpacing),
        paragraph: normalizeMessageParagraphSpacing(s.globalMessageParagraphSpacing),
    };
}

function applyMetricsToTextEl(el, m) {
    if (!el?.style) return;
    const set = (prop, val) => {
        if (val !== '') el.style.setProperty(prop, val, 'important');
        else el.style.removeProperty(prop);
    };
    set('font-size', m.size !== '' ? `${m.size}px` : '');
    set('font-weight', m.weight !== '' ? String(m.weight) : '');
    set('line-height', m.lineHeight !== '' ? String(m.lineHeight) : '');
    set('letter-spacing', m.letterSpacing !== '' ? `${m.letterSpacing}px` : '');
}

function applyParagraphToEl(p, m) {
    if (!p?.style) return;
    if (m.paragraph !== '') {
        p.style.setProperty('margin-top', '0', 'important');
        p.style.setProperty('margin-bottom', `${m.paragraph}px`, 'important');
    } else {
        p.style.removeProperty('margin-top');
        p.style.removeProperty('margin-bottom');
    }
}

function applyMessageMetricsWithin(root, m) {
    if (!root) return;
    if (root.matches?.(CARROT_MSG_TEXT_SELECTOR)) applyMetricsToTextEl(root, m);
    root.querySelectorAll?.(CARROT_MSG_TEXT_SELECTOR).forEach((el) => applyMetricsToTextEl(el, m));
    if (root.matches?.(CARROT_MSG_PARAGRAPH_SELECTOR)) applyParagraphToEl(root, m);
    root.querySelectorAll?.(CARROT_MSG_PARAGRAPH_SELECTOR).forEach((p) => applyParagraphToEl(p, m));
}

function applyMessageMetrics() {
    const m = getMessageMetrics();
    applyMessageMetricsWithin(document.body, m);
    // 监听新消息（含流式重渲染时新建的 <p>），持续把度量打到行内
    if (_msgMetricsObserver) return;
    const chat = document.getElementById('chat') || document.body;
    if (!chat) return;
    // 攒一帧再批量打样式：流式输出时 ST 会不停重建消息内部节点，
    // 以前每个新增节点都要立刻跑 2 次 querySelectorAll + 若干 !important 行内样式，
    // 等于持续触发样式重算。
    const pendingNodes = new Set();
    let metricsHandle = 0;

    const flushMetrics = () => {
        metricsHandle = 0;
        if (!pendingNodes.size) return;
        const metrics = getMessageMetrics(); // 每帧读一次设置就够
        const nodes = Array.from(pendingNodes);
        pendingNodes.clear();
        nodes.forEach((node) => {
            if (node.isConnected) applyMessageMetricsWithin(node, metrics);
        });
    };

    const scheduleMetrics = () => {
        if (metricsHandle) return;
        metricsHandle = typeof requestAnimationFrame === 'function'
            ? requestAnimationFrame(flushMetrics)
            : setTimeout(flushMetrics, 16);
    };

    _msgMetricsObserver = new MutationObserver((mutations) => {
        for (const mut of mutations) {
            mut.addedNodes.forEach((node) => {
                if (node.nodeType === 1) pendingNodes.add(node);
            });
        }
        if (pendingNodes.size) scheduleMetrics();
    });
    _msgMetricsObserver.observe(chat, { childList: true, subtree: true });
}

function buildGlobalFontCss(font) {
    // 只负责「字体家族」（@font-face + 应用到全局/消息）。
    // 字号/字重/行距/段距/字间距等度量改由 applyMessageMetrics() 行内注入，
    // 以必胜酒馆自定义 CSS（含其 !important）。
    const hasFont = !!(font?.name && font?.url);
    if (!hasFont) return '';

    const name = hasFont ? escapeCssString(font.name.trim()) : '';
    // 猫箱字体链接改走代理；格式/是否 CSS 的判断要看原始 URL 的扩展名，代理 URL 本身没有扩展名
    const url = hasFont ? escapeCssString(rewriteCatboxUrl(font.url.trim())) : '';
    const format = hasFont ? getFontFormat(font.url) : '';
    const sourceCss = !hasFont
        ? ''
        : isCssFontUrl(font.url)
        ? `@import url("${url}");\n`
        : `@font-face {
    font-family: "${name}";
    src: url("${url}")${format ? ` format("${format}")` : ''};
    font-weight: 100 900;
    font-style: normal;
    font-display: swap;
}\n`;
    const fontVarCss = hasFont
        ? `    --cip-global-font-family: "${name}";\n`
        : '';
    const textFontCss = hasFont
        ? `    font-family: var(--cip-global-font-family), system-ui, sans-serif !important;\n`
        : '';
    const messageFontCss = '    font-family: var(--cip-global-font-family), sans-serif !important;';

    return `${sourceCss}
:root {
${fontVarCss.trimEnd()}
}

html body,
html body :not([class*="fa-"]):not(.fa):not(.fas):not(.far):not(.fal):not(.fab):not(.fa-solid):not(.fa-regular):not(.fa-brands):not(.svg_icon):not(svg):not(path):not(use) {
${textFontCss.trimEnd()}
}

.mes_text,
.mes_text *,
.mes_text p,
.mes_text span:not([class*="fa-"]):not(.svg_icon),
.mes_text div:not([class*="fa-"]):not(.svg_icon) {
${messageFontCss}
}

.fa,
.fas,
.fa-solid {
    font-family: "Font Awesome 6 Free", "Font Awesome 5 Free" !important;
    font-weight: 900 !important;
}

.far,
.fa-regular,
.fal,
.fa-light,
.fa-thin {
    font-family: "Font Awesome 6 Free", "Font Awesome 5 Free" !important;
    font-weight: 400 !important;
}

.fab,
.fa-brands {
    font-family: "Font Awesome 6 Brands", "Font Awesome 5 Brands" !important;
    font-weight: 400 !important;
}
`;
}

function applyGlobalFont(fontName = getSettings().activeGlobalFont) {
    const s = getSettings();
    const font = fontName ? s.globalFonts?.[fontName] : null;
    const css = buildGlobalFontCss(font);
    let style = document.getElementById(GLOBAL_FONT_STYLE_ID);
    if (css && !style) {
        style = document.createElement('style');
        style.id = GLOBAL_FONT_STYLE_ID;
    }
    if (css) {
        document.head.appendChild(style);
        style.textContent = css;
    } else {
        style?.remove();
    }
    // 字号/字重/行距/段距/字间距走行内注入，必胜自定义 CSS
    applyMessageMetrics();
    // 只要设了字体或任一度量，就算「应用了设置」
    const m = getMessageMetrics();
    const hasMetric = m.size !== '' || m.weight !== '' || m.lineHeight !== '' || m.letterSpacing !== '' || m.paragraph !== '';
    return !!css || hasMetric;
}

// --- 系统通知 ---
function getNotifPermStatus() {
    if (!('Notification' in window)) return '不支持';
    const p = Notification.permission;
    if (p === 'granted') return '已授权 ✅';
    if (p === 'denied') return '已拒绝 ❌';
    return '未授权';
}

async function requestNotifPermission() {
    if (!('Notification' in window)) return 'unsupported';
    try {
        return await Notification.requestPermission();
    } catch (e) {
        return Notification.permission || 'denied';
    }
}

/** 弹本地系统通知。返回是否成功弹出（供后端推送兜底判断） */
async function showSystemNotification(title, body) {
    if (!('Notification' in window)) return false;
    if (Notification.permission !== 'granted') return false;
    const safeTitle = title || 'Carrot';
    const safeBody = body || '';
    const isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
    const options = {
        body: safeBody,
        icon: '/favicon.ico',
        badge: '/favicon.ico',
        tag: `carrot-notification-${Date.now()}`,
        requireInteraction: false,
        renotify: true,
        silent: false,
        timestamp: Date.now(),
    };
    const sendRegular = () => {
        const notification = new Notification(safeTitle, options);
        notification.onclick = () => {
            try { window.focus(); } catch (e) {}
            try { notification.close(); } catch (e) {}
        };
        if (isMobile) {
            setTimeout(() => {
                try { notification.close(); } catch (e) {}
            }, 8000);
        }
        return notification;
    };
    // 优先用 Service Worker 的持久化通知：桌面 Windows 的 Chrome/Edge 对 new Notification()
    // 显示很不可靠（常常静默不弹），registration.showNotification() 才稳定，
    // 也和 Web Push 的通知走同一条路。拿不到 SW 时再退回 new Notification()。
    try {
        const { ensureNotifRegistration } = await import('./push-client.js?v=8.0.60');
        const registration = await ensureNotifRegistration();
        if (registration?.showNotification) {
            await registration.showNotification(safeTitle, options);
            return true;
        }
    } catch (error) {
        // 落到下面的 new Notification 兜底
    }
    try {
        sendRegular();
        return true;
    } catch (fallbackError) {
        console.warn('Carrot: system notification failed', fallbackError);
        return false;
    }
}

/**
 * 硬刷新：酒馆用固定 URL 加载扩展 script.js / style.css，走浏览器 HTTP 磁盘缓存，
 * 普通 reload 刷不掉。先 cache:'reload' 从网络重拉写回缓存，再刷新即为新版。
 */
async function carrotHardReload() {
    try {
        if (window.caches?.keys) {
            const keys = await caches.keys();
            await Promise.all(keys.map((key) => caches.delete(key)));
        }
        // Service Worker（push-sw.js）浏览器默认最多 24 小时才自动检查一次更新，
        // 清缓存时顺手主动触发一次检查，避免通知逻辑改了但迟迟不生效。
        if ('serviceWorker' in navigator) {
            const regs = await navigator.serviceWorker.getRegistrations().catch(() => []);
            await Promise.all(regs.filter((r) => /\/carrot\//.test(r.scope)).map((r) => r.update().catch(() => {})));
        }
        // script.js/style.css/manifest.json 由酒馆用固定 URL 加载；photo-stack.js 被
        // format-renderer 以无版本戳静态 import，同样走 HTTP 缓存，一并硬刷新
        const coreFiles = ['script.js', 'style.css', 'manifest.json', 'photo-stack.js', '/script.js'];
        await Promise.all(coreFiles.map((f) => {
            const u = new URL('./' + f, import.meta.url);
            u.search = ''; // 酒馆加载它们时不带参数，刷同一个缓存键
            return fetch(u.pathname, { cache: 'reload' }).catch(() => {});
        }));
    } catch (e) {
        // 刷新缓存失败也照常刷新页面
    }
    const url = new URL(window.location.href);
    url.searchParams.delete('carrot_cache_bust'); // 去掉历史遗留参数，避免污染地址
    window.location.replace(url.toString());
}

// --- 提示音 ---
function buildSoundOptions(selectEl) {
    if (!selectEl) return;
    const sounds = getSettings().notifSounds || {};
    selectEl.innerHTML = '<option value="">无</option>';
    Object.keys(sounds).forEach((name) => {
        const opt = document.createElement('option');
        opt.value = name;
        opt.textContent = name;
        selectEl.appendChild(opt);
    });
}

function buildFontOptions(selectEl) {
    if (!selectEl) return;
    const fonts = getSettings().globalFonts || {};
    selectEl.innerHTML = '<option value="">无</option>';
    Object.keys(fonts).sort().forEach((name) => {
        const opt = document.createElement('option');
        opt.value = name;
        opt.textContent = name;
        selectEl.appendChild(opt);
    });
}

function parseNameUrlLines(text) {
    const entries = [];
    String(text || '').split('\n').forEach((line) => {
        const parts = line.split(':');
        if (parts.length < 2) return;
        const name = parts[0].trim();
        const url = parts.slice(1).join(':').trim();
        if (name && url) entries.push({ name, url });
    });
    return entries;
}

function isAllowedResourceUrl(url) {
    return /^https?:\/\//i.test(url) || url.startsWith('/') || url.startsWith('./') || url.startsWith('../');
}

async function showSoundAddPopup() {
    const content = document.createElement('div');
    content.className = 'cip-popup-form';
    content.innerHTML = `
        <label>
            <span>名称</span>
            <input type="text" class="text_pole" data-field="name" placeholder="提示音名称">
        </label>
        <label>
            <span>链接</span>
            <input type="text" class="text_pole" data-field="url" placeholder="音频直链 URL">
        </label>
    `;
    const popup = new Popup(content, POPUP_TYPE.CONFIRM, '', {
        okButton: '保存',
        cancelButton: '取消',
    });
    const result = await popup.show();
    if (result !== POPUP_RESULT.AFFIRMATIVE) return null;
    return {
        name: String(content.querySelector('[data-field="name"]')?.value || '').trim(),
        url: String(content.querySelector('[data-field="url"]')?.value || '').trim(),
    };
}

async function showSelectRemovePopup(title, selectEl) {
    const content = document.createElement('div');
    const label = document.createElement('div');
    label.textContent = title;
    label.style.marginBottom = '8px';
    content.append(label, selectEl);
    const popup = new Popup(content, POPUP_TYPE.CONFIRM, '', {
        okButton: '移除',
        cancelButton: '取消',
    });
    const result = await popup.show();
    if (result !== POPUP_RESULT.AFFIRMATIVE) return '';
    return selectEl.value || '';
}

async function showFontAddPopup() {
    const content = document.createElement('div');
    content.className = 'cip-popup-font-content cip-popup-form';
    content.innerHTML = `
        <h4>单独添加</h4>
        <label>
            <span>输入名字</span>
            <input type="text" class="text_pole" data-field="name" placeholder="字体名称 / font-family">
        </label>
        <label>
            <span>输入链接</span>
            <input type="text" class="text_pole" data-field="url" placeholder="CSS 或 woff2/woff/ttf/otf 链接">
        </label>
        <h4>批量添加</h4>
        <textarea class="text_pole" data-field="batch" rows="8" placeholder="每行一个：字体名字: 链接"></textarea>
    `;
    const popup = new Popup(content, POPUP_TYPE.CONFIRM, '', {
        okButton: '保存',
        cancelButton: '取消',
        wide: true,
    });
    const result = await popup.show();
    if (result !== POPUP_RESULT.AFFIRMATIVE) return null;

    const singleName = String(content.querySelector('[data-field="name"]')?.value || '').trim();
    const singleUrl = String(content.querySelector('[data-field="url"]')?.value || '').trim();
    const batch = String(content.querySelector('[data-field="batch"]')?.value || '');
    const entries = [];
    if (singleName || singleUrl) entries.push({ name: singleName, url: singleUrl });
    entries.push(...parseNameUrlLines(batch));
    return entries;
}

async function playSound(name) {
    const sounds = getSettings().notifSounds || {};
    const rawUrl = sounds[name];
    if (!rawUrl) return false;
    const url = rewriteCatboxUrl(rawUrl); // 猫箱直链走代理，其它链接原样播放
    let audio = _soundAudioCache.get(name);
    if (!audio || audio.src !== url) {
        audio = new Audio(url);
        audio.preload = 'auto';
        audio.playsInline = true;
        audio.setAttribute('playsinline', '');
        audio.setAttribute('webkit-playsinline', '');
        _soundAudioCache.set(name, audio);
    }
    try {
        audio.pause();
        audio.currentTime = 0;
        await audio.play();
        return true;
    } catch (error) {
        console.warn('Carrot: notification sound play failed', error);
        _soundAudioCache.delete(name);
    }
    try {
        const audio = new Audio(url);
        audio.preload = 'auto';
        await audio.play();
        return true;
    } catch (error) {
        console.warn('胡萝卜插件：提示音播放失败', error);
        return false;
    }
}

// --- 事件绑定（只执行一次）---
function initNotificationSounds(backgroundChatHandlesNotification) {
    if (_notificationSoundsInited) return;
    _notificationSoundsInited = true;
    import('/scripts/events.js').then((eventsModule) => {
        const evTypes = eventsModule.event_types;
        const getEventSource = () => {
            try {
                return window.SillyTavern?.getContext?.()?.eventSource || eventsModule.eventSource;
            } catch (e) {
                return null;
            }
        };
        const run = {
            active: false,
            failed: false,
            played: false,
            lastErrorAt: 0,
        };
        // 系统通知：页面在后台/失焦时才发。自动去重——本地通知优先（即时），
        // 本地没开或弹出失败时，才走后端 Web Push 兜底，两者不会重复弹。
        const notifyUser = async (title, body) => {
            const s = getSettings();
            if (!document.hidden && document.hasFocus()) return;
            if (s.notifWebPush) {
                try {
                    const push = await import('./push-client.js?v=8.0.60');
                    if (await push.getBackendPushMode() === 'termux-local') {
                        const result = await push.sendBackendPush(title, body);
                        if (!result?.ok) console.warn('[carrot] Termux 本地通知失败', result?.error);
                        return;
                    }
                } catch (e) { console.warn('[carrot] 检测本地通知失败', e); }
            }
            let localShown = false;
            if (s.notifPopupEnabled) {
                localShown = await showSystemNotification(title, body);
            }
            if (s.notifWebPush && !localShown) {
                import('./push-client.js?v=8.0.60')
                    .then((m) => m.sendBackendPush(title, body))
                    .catch(() => {});
            }
        };
        const playSuccess = (serverNotifies = false) => {
            const s = getSettings();
            if (run.played) return;
            run.played = true;
            if (s.notifSuccess) {
                playSound(s.notifSuccess);
            }
            if (!serverNotifies) notifyUser(s.notifSuccessTitle || 'AI 回复完成', s.notifSuccessBody || '');
        };
        const playFail = (serverNotifies = false) => {
            const s = getSettings();
            if (run.played) return;
            run.played = true;
            if (s.notifFail) {
                playSound(s.notifFail);
            }
            if (!serverNotifies) notifyUser(s.notifFailTitle || 'AI 回复中断', s.notifFailBody || '');
        };
        const markFailed = () => {
            if (!run.active) return;
            run.failed = true;
            run.lastErrorAt = Date.now();
        };
        const errorTextLooksGenerationRelated = (...parts) => {
            const text = parts
                .filter((part) => part !== undefined && part !== null)
                .map((part) => String(part))
                .join(' ');
            return /\b(4\d\d|5\d\d)\b|api|unauthorized|forbidden|rate limit|quota|network error|failed to fetch|request failed|timeout|connection refused|ECONN|ETIMEDOUT|ENOTFOUND|ECONNRESET/i.test(text);
        };
        if (window.toastr?.error && !window.toastr._carrotNotifErrorPatched) {
            const originalToastrError = window.toastr.error.bind(window.toastr);
            window.toastr.error = (...args) => {
                if (errorTextLooksGenerationRelated(...args)) {
                    markFailed();
                }
                return originalToastrError(...args);
            };
            window.toastr._carrotNotifErrorPatched = true;
        }
        if (!window.fetch._carrotNotifErrorPatched) {
            const originalFetch = window.fetch.bind(window);
            window.fetch = async (...args) => {
                try {
                    const response = await originalFetch(...args);
                    const url = String(args[0]?.url || args[0] || '');
                    if (run.active && url.includes('/api/') && !response.ok && response.status >= 400) {
                        markFailed();
                    }
                    return response;
                } catch (error) {
                    const url = String(args[0]?.url || args[0] || '');
                    if (run.active && url.includes('/api/')) {
                        markFailed();
                    }
                    throw error;
                }
            };
            window.fetch._carrotNotifErrorPatched = true;
        }
        const tryBind = () => {
            const es = getEventSource();
            if (!es) {
                setTimeout(tryBind, 2000);
                return;
            }
            es.on(evTypes.GENERATION_STARTED, () => {
                run.active = true;
                run.failed = false;
                run.played = false;
                run.lastErrorAt = 0;
            });
            es.on(evTypes.GENERATION_STOPPED, () => {
                if (!run.active) return;
                markFailed();
                const serverNotifies = backgroundChatHandlesNotification();
                setTimeout(() => {
                    if (!run.active || run.played) return;
                    playFail(serverNotifies);
                    run.active = false;
                }, 300);
            });
            es.on(evTypes.GENERATION_ENDED, () => {
                const serverNotifies = backgroundChatHandlesNotification();
                setTimeout(() => {
                    if (run.active && !run.played) {
                        const hasRecentError = run.failed || (Date.now() - run.lastErrorAt < 2000);
                        if (hasRecentError) {
                            playFail(serverNotifies);
                        } else {
                            playSuccess(serverNotifies);
                        }
                    }
                    run.active = false;
                }, 300);
            });
        };
        tryBind();
    }).catch(() => {});
}
export function injectExtensionDrawer({
    backgroundChatHandlesNotification = () => false,
    carrotButton,
    floatVisible,
    floatIconUrl,
    floatSize,
    floatOpacity,
    renderEnabled,
    setFloatVisible,
    setFloatIconUrl,
    setFloatSize,
    setFloatOpacity,
    setRenderEnabled,
    applyFloatIcon,
    applyFloatVisibility,
    resetButtonPosition,
    reprocessRegexPlaceholders,
}) {
    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!container) return;

    const s = getSettings();
    const wrapper = document.createElement('div');
    wrapper.id = 'cip-extension-container';
    wrapper.className = 'extension_container';
    wrapper.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>🥕 胡萝卜面板</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <div class="cip-ext-nav">
                    <button class="cip-ext-nav-btn menu_button" data-cip-tab="main">主要</button>
                    <button class="cip-ext-nav-btn menu_button" data-cip-tab="notifications">通知</button>
                    <button class="cip-ext-nav-btn menu_button" data-cip-tab="optimization">酒馆轻优化</button>
                    <button class="cip-ext-nav-btn menu_button" data-cip-tab="api">API</button>
                    <button class="cip-ext-nav-btn menu_button" data-cip-tab="message">消息</button>
                </div>
                <div id="cip-ext-pane-main" class="cip-ext-pane">
                    <div class="cip-ext-checkboxes">
                        <div class="cip-ext-float-visible-row">
                            <label class="cip-ext-label checkbox_label">
                                <input type="checkbox" id="cip-ext-float-visible" ${floatVisible ? 'checked' : ''}>
                                <span>显示浮标</span>
                            </label>
                            <button type="button" id="cip-ext-rescue-carrot" class="menu_button" title="浮标被拖出屏幕外点不到了？点这个把它复位">🥕 救救胡萝卜</button>
                        </div>
                        <label class="cip-ext-label checkbox_label">
                            <input type="checkbox" id="cip-ext-render-toggle" ${renderEnabled ? 'checked' : ''}>
                            <span>美化渲染</span>
                        </label>
                    </div>
                    <div class="cip-ext-field">
                        <small>浮标图片（支持图片直链或 &lt;!--描述.qqr--&gt;）</small>
                        <input type="text" id="cip-ext-float-icon" class="text_pole" placeholder="图片链接 / <!--描述.qqr-->；留空使用默认图标" value="${floatIconUrl}">
                    </div>
                    <div class="cip-ext-range-field">
                        <label>
                            <span>浮标大小</span>
                            <i class="fa-solid fa-circle-info" title="等比例放大或缩小浮标图片"></i>
                        </label>
                        <input type="range" id="cip-ext-float-size" min="20" max="120" step="1" value="${floatSize}">
                        <output id="cip-ext-float-size-value">${floatSize}</output>
                    </div>
                    <div class="cip-ext-range-field">
                        <label>
                            <span>透明度</span>
                            <i class="fa-solid fa-circle-info" title="调整浮标整体透明度"></i>
                        </label>
                        <input type="range" id="cip-ext-float-opacity" min="0.2" max="1" step="0.01" value="${floatOpacity}">
                        <output id="cip-ext-float-opacity-value">${Number(floatOpacity).toFixed(2)}</output>
                    </div>
                </div>
                <div id="cip-ext-pane-notifications" class="cip-ext-pane" style="display:none;">
                    <div class="cip-ext-field">
                        <small>系统通知推送 <span id="cip-ext-notif-perm-status" class="cip-ext-notif-perm-label"></span></small>
                        <div class="cip-ext-notif-perm-row">
                            <button id="cip-ext-notif-request-perm" class="menu_button">申请权限</button>
                            <button id="cip-ext-notif-test-success" class="menu_button">测试成功</button>
                            <button id="cip-ext-notif-test-fail" class="menu_button">测试失败</button>
                        </div>
                    </div>
                    <div class="cip-ext-checkboxes">
                        <label class="cip-ext-label checkbox_label">
                            <input type="checkbox" id="cip-ext-notif-popup-enabled" ${s.notifPopupEnabled ? 'checked' : ''}>
                            <span>后台时弹出系统通知</span>
                        </label>
                        <label class="cip-ext-label checkbox_label">
                            <input type="checkbox" id="cip-ext-background-chat" ${s.backgroundChat ? 'checked' : ''}>
                            <span>聊天切到后台后继续生成</span>
                        </label>
                        <label class="cip-ext-label checkbox_label">
                            <input type="checkbox" id="cip-ext-notif-webpush" ${s.notifWebPush ? 'checked' : ''}>
                            <span id="cip-ext-notif-webpush-label">后端推送（Web Push）</span>
                        </label>
                    </div>
                    <div class="cip-ext-field">
                        <div class="cip-ext-notif-perm-row">
                            <button id="cip-ext-notif-webpush-test" class="menu_button">测试后端推送</button>
                        </div>
                        <div id="cip-ext-notif-webpush-help" style="font-size:.78em;color:#888;margin-top:.3em;line-height:1.5;">
                            后台生成适用于普通单聊的聊天补全，需要同步 Carrot 后端。开启后端推送后，手机离开页面也能收到完成或中断通知。iOS 需 16.4+，请从主屏幕图标打开酒馆后开启 Web Push。
                        </div>
                    </div>
                    <div id="cip-ext-notif-status" class="cip-ext-status" role="status"></div>
                </div>
                <div id="cip-ext-pane-optimization" class="cip-ext-pane" style="display:none;">
                    <p>取消勾选后，下次打开酒馆时跳过该接口的初始化及专属预设。聊天补全始终启用。</p>
                    <div class="cip-ext-checkboxes" id="cip-ext-optimization-apis"></div>
                    <div id="cip-ext-optimization-status" class="cip-ext-status" role="status"></div>
                </div>
                <div id="cip-ext-pane-api" class="cip-ext-pane" style="display:none;">

                    <!-- 后端状态 -->
                    <div class="cip-ext-field">
                        <small>后端 plugin 状态</small>
                        <div id="cip-api-status" class="cip-ext-status">
                            <span id="cip-api-status-dot">⏳</span>
                            <span id="cip-api-status-text">检测中…</span>
                        </div>
                        <div class="cip-ext-sync-btns">
                            <button id="cip-api-check-btn" class="menu_button">重新检测</button>
                            <button id="cip-api-guide-btn" class="menu_button">重开引导</button>
                            <button id="cip-api-clear-cache-btn" class="menu_button" title="清除浏览器 Cache Storage 与 Service Worker 后刷新页面（相当于硬刷新）">清缓存</button>
                            <button id="cip-api-restart-btn" class="menu_button" style="display:none;" title="把新版 carrot/plugin 同步到 plugins/carrot；pm2/systemd 环境会顺便自动重启">同步后端</button>
                        </div>
                        <div id="cip-api-runtime" style="margin-top:.4em;color:#888;font-size:.85em;"></div>
                    </div>

                    <!-- 链接解析 -->
                    <details class="cip-ext-field">
                        <summary><b>链接解析</b></summary>
                        <div id="cip-api-link-status" style="margin:.5em 0;color:#888;font-size:.9em;"></div>
                        <div class="cip-ext-field">
                            <small>
                                Jina Reader Key（可选，反爬时兜底）
                                <a href="#" id="cip-api-jina-howto" style="margin-left:.5em;font-size:.85em;">怎么拿 key？</a>
                            </small>
                            <input type="password" id="cip-api-jina-token" class="text_pole" placeholder="jina_xxx 多个 key 用英文逗号分隔，前一个用完自动切下一个">
                            <div style="font-size:.78em;color:#888;margin-top:.3em;line-height:1.5;">
                                只在网页正常抓取失败时调用；多 key 时按顺序轮换。
                            </div>
                            <div id="cip-api-jina-howto-panel" style="display:none;background:rgba(0,0,0,.05);border-radius:6px;padding:8px 10px;margin-top:.4em;font-size:.82em;line-height:1.6;">
                                <b>3 步拿 key（免费）</b>：<br>
                                1. 打开 <a href="https://jina.ai/reader" target="_blank" rel="noopener">jina.ai/reader</a>，往下滑到「API Key」区<br>
                                2. 用 Google / GitHub 邮箱登录（每个号送 1M tokens 额度）<br>
                                3. 复制 <code>jina_</code> 开头的 key 粘进上方输入框<br>
                                <span style="color:#888;">额度用完可再注册一个邮箱，多个 key 用英文逗号 <code>,</code> 接起来粘进去，本扩展会自动轮换。</span>
                            </div>
                        </div>
                        <label class="checkbox_label" style="display:flex;gap:.5em;align-items:center;margin:.5em 0;">
                            <input type="checkbox" id="cip-api-link-cover-vision">
                            <span>把链接封面作为图片发给视觉模型</span>
                        </label>
                        <button id="cip-api-link-reenable" class="menu_button" style="display:none;">重新启用链接解析</button>
                    </details>

                    <!-- 语音 STT -->
                    <details class="cip-ext-field">
                        <summary><b>语音 STT</b></summary>
                        <div class="cip-ext-field">
                            <small>
                                硅基流动 Key（推荐，国内可直连）
                                <a href="#" id="cip-api-asr-silicon-howto" style="margin-left:.5em;font-size:.85em;">怎么拿 key？</a>
                            </small>
                            <input type="password" id="cip-api-asr-silicon" class="text_pole" placeholder="sk-...">
                            <div id="cip-api-asr-silicon-howto-panel" style="display:none;background:rgba(0,0,0,.05);border-radius:6px;padding:8px 10px;margin-top:.4em;font-size:.82em;line-height:1.6;">
                                打开 <a href="https://cloud.siliconflow.cn" target="_blank" rel="noopener">cloud.siliconflow.cn</a>，用手机号注册，控制台 → API 密钥 → 新建。使用免费的 <code>FunAudioLLM/SenseVoiceSmall</code> 模型。
                            </div>
                        </div>
                        <div class="cip-ext-field">
                            <small>
                                Groq Key（需要梯子）
                                <a href="#" id="cip-api-asr-groq-howto" style="margin-left:.5em;font-size:.85em;">怎么拿 key？</a>
                            </small>
                            <input type="password" id="cip-api-asr-groq" class="text_pole" placeholder="gsk_...">
                            <div id="cip-api-asr-groq-howto-panel" style="display:none;background:rgba(0,0,0,.05);border-radius:6px;padding:8px 10px;margin-top:.4em;font-size:.82em;line-height:1.6;">
                                打开 <a href="https://console.groq.com" target="_blank" rel="noopener">console.groq.com</a>，用 Google/GitHub 登录，API Keys → Create。使用免费的 <code>whisper-large-v3-turbo</code>，速度很快。
                            </div>
                        </div>
                    </details>

                </div>
                <div id="cip-ext-pane-message" class="cip-ext-pane" style="display:none;">
                    <div id="proactive-container"></div>
                </div>
            </div>
        </div>
    `;
    container.prepend(wrapper);

    const navBtns = wrapper.querySelectorAll('.cip-ext-nav-btn');
    const panes = wrapper.querySelectorAll('.cip-ext-pane');
    function switchExtTab(tabName) {
        navBtns.forEach((btn) => btn.classList.toggle('active', btn.dataset.cipTab === tabName));
        panes.forEach((pane) => {
            pane.style.display = pane.id === `cip-ext-pane-${tabName}` ? '' : 'none';
        });
    }
    switchExtTab('main');
    navBtns.forEach((btn) => btn.addEventListener('click', (e) => {
        e.stopPropagation();
        switchExtTab(btn.dataset.cipTab);
    }));

    const floatVisibleCheckbox = document.getElementById('cip-ext-float-visible');
    const rescueCarrotBtn = document.getElementById('cip-ext-rescue-carrot');
    const renderToggleCheckbox = document.getElementById('cip-ext-render-toggle');
    const floatIconInput = document.getElementById('cip-ext-float-icon');
    const floatSizeInput = document.getElementById('cip-ext-float-size');
    const floatSizeValue = document.getElementById('cip-ext-float-size-value');
    const floatOpacityInput = document.getElementById('cip-ext-float-opacity');
    const floatOpacityValue = document.getElementById('cip-ext-float-opacity-value');

    floatVisibleCheckbox?.addEventListener('change', () => {
        const next = floatVisibleCheckbox.checked;
        setFloatVisible(next);
        getSettings().floatVisible = next;
        saveSettings();
        applyFloatVisibility(carrotButton);
    });
    rescueCarrotBtn?.addEventListener('click', () => {
        resetButtonPosition();
        if (typeof toastr !== 'undefined') toastr.success('浮标已复位到默认位置', 'carrot');
    });
    renderToggleCheckbox?.addEventListener('change', () => {
        const next = renderToggleCheckbox.checked;
        getSettings().regexEnabled = next;
        saveSettings();
        setRenderEnabled(next);
        reprocessRegexPlaceholders();
    });
    floatIconInput?.addEventListener('change', () => {
        const next = floatIconInput.value.trim();
        setFloatIconUrl(next);
        getSettings().floatIconUrl = next;
        saveSettings();
        applyFloatIcon(carrotButton);
    });
    floatSizeInput?.addEventListener('input', () => {
        const next = Number(floatSizeInput.value);
        setFloatSize(next);
        getSettings().floatSize = next;
        if (floatSizeValue) floatSizeValue.textContent = String(next);
        saveSettings();
        applyFloatIcon(carrotButton);
    });
    floatOpacityInput?.addEventListener('input', () => {
        const next = Number(floatOpacityInput.value);
        setFloatOpacity(next);
        getSettings().floatOpacity = next;
        if (floatOpacityValue) floatOpacityValue.textContent = next.toFixed(2);
        saveSettings();
        applyFloatIcon(carrotButton);
    });

    bindNotificationPane(wrapper.querySelector('#cip-ext-pane-notifications'), s);
    bindOptimizationPane(wrapper.querySelector('#cip-ext-pane-optimization'));

    bindSyncPane();
    initNotificationSounds(backgroundChatHandlesNotification);
}

function bindOptimizationPane(panel) {
    const list = panel.querySelector('#cip-ext-optimization-apis');
    const status = panel.querySelector('#cip-ext-optimization-status');
    const host = window.carrotLightOptimization;
    const labels = new Map([
        ['textgenerationwebui', '文本补全'],
        ['novel', 'NovelAI'],
        ['koboldhorde', 'AI Horde'],
        ['kobold', 'KoboldAI Classic'],
    ]);
    const apiOptions = document.getElementById('main_api')?.options;
    if (apiOptions) {
        for (const option of apiOptions) {
            if (labels.has(option.value)) labels.set(option.value, option.textContent.trim() || labels.get(option.value));
        }
    }
    const saved = new Set(host?.disabledApis || []);
    if (host) {
        try {
            const value = JSON.parse(localStorage.getItem(host.storageKey) || '[]');
            if (Array.isArray(value)) {
                saved.clear();
                for (const api of value) if (labels.has(api)) saved.add(api);
            }
        } catch {
            status.textContent = '无法读取本机的 API 开关。';
        }
    } else {
        status.textContent = '先在「API」同步 Carrot 后端并重启酒馆，启动补丁会自动安装。';
        const tab = panel.parentElement.querySelector('[data-cip-tab="optimization"]');
        tab?.addEventListener('click', async () => {
            const { pingBackend, getBackendStatus } = await import('./backend.js');
            await pingBackend();
            const state = getBackendStatus().lightOptimization;
            const messages = {
                installed: '启动补丁已安装。请刷新酒馆页面。',
                unsupported: '此 SillyTavern 版本无法自动安装轻优化。',
                conflict: '相关酒馆源码已有改动，自动安装已跳过。',
                'git-missing': '服务器上的 Git 不可用，自动安装已跳过。',
                failed: '自动安装失败，请查看酒馆服务日志。',
            };
            if (messages[state]) status.textContent = messages[state];
        }, { once: true });
    }

    const controls = [...labels].map(([api, name]) => {
        const label = document.createElement('label');
        label.className = 'cip-ext-label checkbox_label';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.value = api;
        input.checked = !saved.has(api);
        input.disabled = !host;
        label.append(input, document.createTextNode(name));
        list.append(label);
        return input;
    });
    if (!host) return;
    list.addEventListener('change', () => {
        const disabled = controls.filter(input => !input.checked).map(input => input.value);
        try {
            localStorage.setItem(host.storageKey, JSON.stringify(disabled));
        } catch {
            for (const input of controls) input.checked = !saved.has(input.value);
            status.textContent = '无法保存本机的 API 开关。';
            return;
        }
        saved.clear();
        for (const api of disabled) saved.add(api);
        status.textContent = '已保存，下次打开酒馆生效。';
    });
}

export function initGearPreferences(panel) {
    const settings = getSettings();
    const fontPane = panel?.querySelector('#cip-settings-font');
    const soundPane = panel?.querySelector('#cip-settings-sound');
    if (fontPane) bindFontPane(fontPane, settings);
    if (soundPane) bindSoundPane(soundPane, settings);
    applyGlobalFont(settings.activeGlobalFont);
}

function bindFontPane(wrapper, s) {
    const fontAddOpenBtn = wrapper.querySelector('#cip-ext-font-add-open');
    const fontRemoveOpenBtn = wrapper.querySelector('#cip-ext-font-remove-open');
    const fontActiveSelect = wrapper.querySelector('#cip-ext-font-active');
    const fontApplyBtn = wrapper.querySelector('#cip-ext-font-apply');
    const messageFontSizeInput = wrapper.querySelector('#cip-ext-message-font-size');
    const messageFontWeightInput = wrapper.querySelector('#cip-ext-message-font-weight');
    const messageLineHeightInput = wrapper.querySelector('#cip-ext-message-line-height');
    const messageParagraphSpacingInput = wrapper.querySelector('#cip-ext-message-paragraph-spacing');
    const messageLetterSpacingInput = wrapper.querySelector('#cip-ext-message-letter-spacing');
    const fontStatus = wrapper.querySelector('#cip-ext-font-status');

    const setFontStatus = (message) => {
        if (fontStatus) fontStatus.textContent = message || '';
    };
    const refreshFontSelects = () => {
        buildFontOptions(fontActiveSelect);
        if (fontActiveSelect) fontActiveSelect.value = s.activeGlobalFont || '';
    };
    refreshFontSelects();
    for (const [input, value] of [
        [messageFontSizeInput, s.globalMessageFontSize],
        [messageFontWeightInput, s.globalMessageFontWeight],
        [messageLineHeightInput, s.globalMessageLineHeight],
        [messageParagraphSpacingInput, s.globalMessageParagraphSpacing],
        [messageLetterSpacingInput, s.globalMessageLetterSpacing],
    ]) {
        if (input) input.value = value ?? '';
    }

    fontAddOpenBtn?.addEventListener('click', async (e) => {
        e.stopPropagation();
        const entries = await showFontAddPopup();
        if (!entries) return;
        const validEntries = entries.filter(({ name, url }) => name && url && isAllowedResourceUrl(url));
        if (!validEntries.length) {
            setFontStatus('未解析到有效字体。请填写名称和 http(s)/站内链接');
            return;
        }
        if (validEntries.length !== entries.length) {
            setFontStatus(`⚠️ 已跳过 ${entries.length - validEntries.length} 条无效字体`);
        }
        if (!s.globalFonts) s.globalFonts = {};
        validEntries.forEach(({ name, url }) => {
            s.globalFonts[name] = { name, url };
        });
        saveSettings();
        refreshFontSelects();
        if (fontActiveSelect && !s.activeGlobalFont) fontActiveSelect.value = validEntries[0].name;
        setFontStatus(`✅ 已保存 ${validEntries.length} 个字体`);
    });

    fontRemoveOpenBtn?.addEventListener('click', async (e) => {
        e.stopPropagation();
        const select = document.createElement('select');
        select.className = 'text_pole wide100p';
        buildFontOptions(select);
        const name = await showSelectRemovePopup('移除字体', select);
        if (!name) {
            setFontStatus('请选择要移除的字体');
            return;
        }
        if (s.globalFonts) delete s.globalFonts[name];
        if (s.activeGlobalFont === name) {
            s.activeGlobalFont = '';
            applyGlobalFont('');
        }
        saveSettings();
        refreshFontSelects();
        setFontStatus(`✅ 已移除字体：${name}`);
    });

    fontApplyBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        const name = fontActiveSelect?.value || '';
        s.activeGlobalFont = name;
        s.globalMessageFontSize = normalizeMessageFontSize(messageFontSizeInput?.value || '');
        s.globalMessageFontWeight = normalizeMessageFontWeight(messageFontWeightInput?.value || '');
        s.globalMessageLineHeight = normalizeMessageLineHeight(messageLineHeightInput?.value || '');
        s.globalMessageParagraphSpacing = normalizeMessageParagraphSpacing(messageParagraphSpacingInput?.value || '');
        s.globalMessageLetterSpacing = normalizeMessageLetterSpacing(messageLetterSpacingInput?.value || '');
        if (messageFontSizeInput) messageFontSizeInput.value = s.globalMessageFontSize;
        if (messageFontWeightInput) messageFontWeightInput.value = s.globalMessageFontWeight;
        if (messageLineHeightInput) messageLineHeightInput.value = s.globalMessageLineHeight;
        if (messageParagraphSpacingInput) messageParagraphSpacingInput.value = s.globalMessageParagraphSpacing;
        if (messageLetterSpacingInput) messageLetterSpacingInput.value = s.globalMessageLetterSpacing;
        saveSettings();
        const applied = applyGlobalFont(name);
        setFontStatus(applied ? `✅ 已应用字体设置${name ? `：${name}` : ''}` : '✅ 已恢复默认字体设置');
    });

    fontActiveSelect?.addEventListener('change', () => {
        setFontStatus('');
    });
    messageFontSizeInput?.addEventListener('input', () => setFontStatus(''));
    messageFontWeightInput?.addEventListener('input', () => setFontStatus(''));
    messageLineHeightInput?.addEventListener('input', () => setFontStatus(''));
    messageParagraphSpacingInput?.addEventListener('input', () => setFontStatus(''));
    messageLetterSpacingInput?.addEventListener('input', () => setFontStatus(''));
}

function bindSoundPane(wrapper, s) {
    const soundAddOpenBtn = wrapper.querySelector('#cip-ext-sound-add-open');
    const soundRemoveOpenBtn = wrapper.querySelector('#cip-ext-sound-remove-open');
    const soundSuccessSelect = wrapper.querySelector('#cip-ext-sound-success');
    const soundFailSelect = wrapper.querySelector('#cip-ext-sound-fail');
    const soundStatus = wrapper.querySelector('#cip-ext-sound-status');
    const setSoundStatus = (message) => {
        if (soundStatus) soundStatus.textContent = message || '';
    };

    function refreshSoundSelects() {
        buildSoundOptions(soundSuccessSelect);
        buildSoundOptions(soundFailSelect);
        soundSuccessSelect.value = s.notifSuccess || '';
        soundFailSelect.value = s.notifFail || '';
    }
    refreshSoundSelects();
    for (const [id, key] of [
        ['success-title', 'notifSuccessTitle'],
        ['success-body', 'notifSuccessBody'],
        ['fail-title', 'notifFailTitle'],
        ['fail-body', 'notifFailBody'],
    ]) {
        const input = wrapper.querySelector('#cip-ext-notif-' + id);
        if (!input) continue;
        input.value = s[key] ?? '';
        input.addEventListener('change', () => {
            getSettings()[key] = input.value.trim();
            saveSettings();
        });
    }

    soundAddOpenBtn?.addEventListener('click', async (e) => {
        e.stopPropagation();
        const payload = await showSoundAddPopup();
        if (!payload) return;
        const { name, url } = payload;
        if (!name || !url) {
            setSoundStatus('请输入提示音名称和音频直链');
            return;
        }
        if (!s.notifSounds) s.notifSounds = {};
        s.notifSounds[name] = url;
        saveSettings();
        refreshSoundSelects();
        soundSuccessSelect.value = s.notifSuccess || '';
        soundFailSelect.value = s.notifFail || '';
        setSoundStatus('✅ 提示音已保存');
    });

    soundRemoveOpenBtn?.addEventListener('click', async (e) => {
        e.stopPropagation();
        const select = document.createElement('select');
        select.className = 'text_pole wide100p';
        buildSoundOptions(select);
        const name = await showSelectRemovePopup('移除提示音', select);
        if (!name) {
            setSoundStatus('请选择要移除的提示音');
            return;
        }
        if (s.notifSounds) delete s.notifSounds[name];
        _soundAudioCache.delete(name);
        if (s.notifSuccess === name) s.notifSuccess = '';
        if (s.notifFail === name) s.notifFail = '';
        saveSettings();
        refreshSoundSelects();
        setSoundStatus(`✅ 已移除提示音：${name}`);
    });

    soundSuccessSelect?.addEventListener('change', () => {
        s.notifSuccess = soundSuccessSelect.value;
        saveSettings();
    });
    soundFailSelect?.addEventListener('change', () => {
        s.notifFail = soundFailSelect.value;
        saveSettings();
    });

    wrapper.querySelectorAll('.cip-ext-sound-play').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const sel = wrapper.querySelector('#' + btn.dataset.target);
            if (!sel?.value) {
                setSoundStatus('请选择一个提示音');
                return;
            }
            setSoundStatus('正在试听...');
            const ok = await playSound(sel.value);
            setSoundStatus(ok ? '✅ 试听成功' : '❌ 试听失败，请检查直链或浏览器播放权限');
        });
    });
}

function bindNotificationPane(wrapper, s) {
    const status = wrapper.querySelector('#cip-ext-notif-status');
    const setNotificationStatus = (message) => {
        if (status) status.textContent = message;
    };
    const notifPermStatus = wrapper.querySelector('#cip-ext-notif-perm-status');
    const notifRequestPermBtn = wrapper.querySelector('#cip-ext-notif-request-perm');
    const notifTestSuccessBtn = wrapper.querySelector('#cip-ext-notif-test-success');
    const notifTestFailBtn = wrapper.querySelector('#cip-ext-notif-test-fail');
    const notifPopupEnabledCb = wrapper.querySelector('#cip-ext-notif-popup-enabled');
    const backgroundChatCb = wrapper.querySelector('#cip-ext-background-chat');

    const refreshPermStatus = () => {
        if (notifPermStatus) notifPermStatus.textContent = getNotifPermStatus();
    };
    refreshPermStatus();

    notifRequestPermBtn?.addEventListener('click', async (e) => {
        e.stopPropagation();
        const before = 'Notification' in window ? Notification.permission : null;
        const result = await requestNotifPermission();
        refreshPermStatus();
        if (result === 'unsupported') {
            setNotificationStatus('❌ 此浏览器不支持系统通知');
        } else if (result === 'granted') {
            setNotificationStatus('✅ 通知权限已授权');
        } else if (result === 'denied') {
            if (before === 'denied') {
                setNotificationStatus('❌ 通知权限之前已被拒绝。请在浏览器地址栏左侧点击网站信息图标 → 通知 → 允许，然后刷新页面');
            } else {
                setNotificationStatus('❌ 通知权限被拒绝');
            }
        } else if (result === 'default') {
            setNotificationStatus('⚠️ 未做选择，请在弹出的对话框中点击"允许"');
        }
    });

    const sendTestNotif = (title, body, label) => {
        if (!('Notification' in window)) {
            setNotificationStatus('❌ 此浏览器不支持系统通知');
            return;
        }
        if (Notification.permission !== 'granted') {
            setNotificationStatus('❌ 请先申请通知权限');
            return;
        }
        showSystemNotification(title, body);
        setNotificationStatus(`✅ ${label}测试通知已发送`);
    };

    notifTestSuccessBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        sendTestNotif(
            s.notifSuccessTitle || 'AI 回复完成',
            s.notifSuccessBody || '这是一条成功测试通知',
            '成功',
        );
    });

    notifTestFailBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        sendTestNotif(
            s.notifFailTitle || 'AI 回复中断',
            s.notifFailBody || '这是一条失败测试通知',
            '失败',
        );
    });

    notifPopupEnabledCb?.addEventListener('change', () => {
        s.notifPopupEnabled = notifPopupEnabledCb.checked;
        saveSettings();
    });

    backgroundChatCb?.addEventListener('change', () => {
        s.backgroundChat = backgroundChatCb.checked;
        saveSettings();
    });

    const notifWebPushCb = wrapper.querySelector('#cip-ext-notif-webpush');
    const notifWebPushTestBtn = wrapper.querySelector('#cip-ext-notif-webpush-test');

    import('./push-client.js?v=8.0.60').then((m) => m.getBackendPushMode()).then((mode) => {
        if (mode !== 'termux-local') return;
        const label = wrapper.querySelector('#cip-ext-notif-webpush-label');
        const help = wrapper.querySelector('#cip-ext-notif-webpush-help');
        if (label) label.textContent = '后端通知（Termux 本机直达，无需 Google 推送）';
        if (help) help.textContent = '本机通过 localhost 访问 Termux 酒馆时使用安卓本地通知。新版 Google Play 版已内置支持，无需额外 App；GitHub/F-Droid 版需同来源的 Termux:API 应用及 pkg install termux-api。请允许对应应用的安卓通知权限。无需 Google 网络、浏览器推送权限或 HTTPS；酒馆后端须保持运行。上方权限和测试按钮仅用于浏览器通知，请点“测试 Termux 本地通知”确认。';
        if (notifWebPushTestBtn) notifWebPushTestBtn.textContent = '测试 Termux 本地通知';
    }).catch(() => {});

    notifWebPushCb?.addEventListener('change', async () => {
        if (notifWebPushTestBtn) notifWebPushTestBtn.disabled = true;
        if (notifWebPushCb.checked) {
            notifWebPushCb.disabled = true;
            try {
                const { enableBackendPush } = await import('./push-client.js?v=8.0.60');
                const result = await enableBackendPush();
                s.notifWebPush = true;
                saveSettings();
                setNotificationStatus(result.mode === 'termux-local' ? '✅ Termux 本地通知已开启，请点击测试确认安卓通知权限' : `✅ 后端推送已开启（当前 ${result.count || 1} 个设备已订阅）`);
            } catch (e) {
                notifWebPushCb.checked = false;
                s.notifWebPush = false;
                saveSettings();
                setNotificationStatus(`❌ ${e?.message || '开启后端推送失败'}`);
            } finally {
                notifWebPushCb.disabled = false;
                if (notifWebPushTestBtn) notifWebPushTestBtn.disabled = false;
            }
        } else {
            notifWebPushCb.disabled = true;
            s.notifWebPush = false;
            saveSettings();
            try {
                const { disableBackendPush } = await import('./push-client.js?v=8.0.60');
                await disableBackendPush();
                setNotificationStatus('后端通知已关闭');
            } catch (e) {
                s.notifWebPush = true;
                notifWebPushCb.checked = true;
                saveSettings();
                setNotificationStatus(`❌ ${e?.message || '关闭后端通知失败'}`);
            } finally {
                notifWebPushCb.disabled = false;
                if (notifWebPushTestBtn) notifWebPushTestBtn.disabled = false;
            }
        }
    });

    notifWebPushTestBtn?.addEventListener('click', async (e) => {
        e.stopPropagation();
        notifWebPushTestBtn.disabled = true;
        if (notifWebPushCb) notifWebPushCb.disabled = true;
        try {
            const { enableBackendPush, sendBackendPush, getBackendPushMode } = await import('./push-client.js?v=8.0.60');
            // 还没订阅（没勾开关，或勾了但没订上）时，先自动订阅一次再测——省得报「没有已订阅的设备」
            if (!s.notifWebPush || !notifWebPushCb?.checked || await getBackendPushMode() === 'termux-local') {
                setNotificationStatus('正在开启后端推送…');
                try {
                    const enabled = await enableBackendPush();
                    s.notifWebPush = true;
                    saveSettings();
                    if (notifWebPushCb) notifWebPushCb.checked = true;
                    setNotificationStatus(enabled.mode === 'termux-local' ? '正在测试 Termux 本地通知…' : `✅ 后端推送已开启（${enabled.count || 1} 个设备），正在发送测试…`);
                } catch (err) {
                    setNotificationStatus(`❌ ${err?.message || '开启后端推送失败'}`);
                    return;
                }
            }
            const result = await sendBackendPush('carrot 测试推送', '收到这条说明后端推送链路正常', 'carrot-push-test');
            if (result?.ok && result.sent > 0) {
                setNotificationStatus(result.mode === 'termux-local' ? '✅ 已调用安卓本地通知；若未显示，请检查 Termux（或 Termux:API）的通知权限' : `✅ 已推送到 ${result.sent} 个设备${result.removed ? `（清理了 ${result.removed} 个失效订阅）` : ''}`);
            } else {
                setNotificationStatus(`❌ ${result?.error || '推送未送达，请检查后端日志及推送服务网络连接'}`);
            }
        } catch (err) {
            setNotificationStatus(`❌ ${err?.message || '测试后端通知失败'}`);
        } finally {
            notifWebPushTestBtn.disabled = false;
            if (notifWebPushCb) notifWebPushCb.disabled = false;
        }
    });

}

function bindSyncPane() {
    const exportBtn = document.getElementById('cip-ext-export-btn');
    const importBtn = document.getElementById('cip-ext-import-btn');
    const importFileInput = document.getElementById('cip-ext-import-file');
    const syncStatus = document.getElementById('cip-ext-sync-status');

    exportBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        try {
            const data = exportLegacySettings();
            const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            const d = new Date();
            link.download = `carrot-settings-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.json`;
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            URL.revokeObjectURL(url);
            if (syncStatus) syncStatus.textContent = '✅ 导出成功';
        } catch (err) {
            console.error('胡萝卜插件：导出失败', err);
            if (syncStatus) syncStatus.textContent = '❌ 导出失败';
        }
    });
    importBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        importFileInput?.click();
    });
    importFileInput?.addEventListener('change', (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = async (ev) => {
            try {
                const imported = JSON.parse(ev.target.result);
                if (!imported || typeof imported !== 'object') throw new Error('无效格式');
                importLegacySettings(imported);
                await flushSettings();
                if (syncStatus) syncStatus.textContent = '✅ 导入成功，刷新页面以应用全部更改';
                setTimeout(() => window.location.reload(), 300);
            } catch (err) {
                console.error('胡萝卜插件：导入失败', err);
                if (syncStatus) syncStatus.textContent = '❌ 导入失败，文件格式不正确';
            }
        };
        reader.readAsText(file);
        e.target.value = '';
    });

    // ===== v8.0: API 面板 =====
    initApiPane();
}

async function initApiPane() {
    const { pingBackend, isBackendReady, showGuideModal, getBackendStatus, syncBackendPlugin, requestBackendRestart } = await import('./backend.js');
    const s = getSettings();
    s.asr = s.asr || {};

    const statusDot = document.getElementById('cip-api-status-dot');
    const statusText = document.getElementById('cip-api-status-text');
    const checkBtn = document.getElementById('cip-api-check-btn');
    const guideBtn = document.getElementById('cip-api-guide-btn');
    const clearCacheBtn = document.getElementById('cip-api-clear-cache-btn');
    const restartBtn = document.getElementById('cip-api-restart-btn');
    const runtimeInfo = document.getElementById('cip-api-runtime');
    const linkStatus = document.getElementById('cip-api-link-status');
    const linkReenableBtn = document.getElementById('cip-api-link-reenable');
    const jinaToken = document.getElementById('cip-api-jina-token');
    const linkCoverVision = document.getElementById('cip-api-link-cover-vision');
    const asrSilicon = document.getElementById('cip-api-asr-silicon');
    const asrGroq = document.getElementById('cip-api-asr-groq');

    function refreshStatus() {
        const ready = isBackendReady();
        const st = getBackendStatus();
        statusDot.textContent = ready ? '✅' : '⏳';
        statusText.textContent = ready
            ? `已启用（plugin v${st.version || '?'}）`
            : '未启用';

        // 统一一个「同步后端」按钮：pm2/systemd 环境点了会自动重启，其它环境需要手动重启
        if (ready && st.runtime?.managed) {
            restartBtn.style.display = '';
            restartBtn.textContent = '同步并重启';
            restartBtn.title = '把新版 carrot/plugin 同步到 plugins/carrot，并让酒馆 node 进程退出由 ' + st.runtime.manager + ' 自动拉起';
            restartBtn.dataset.mode = 'restart';
            runtimeInfo.textContent = `运行环境：${st.runtime.manager}（点「同步并重启」一键升级）`;
        } else if (ready) {
            restartBtn.style.display = '';
            restartBtn.textContent = '同步后端';
            restartBtn.title = '把新版 carrot/plugin 同步到 plugins/carrot；同步后请手动重启酒馆 node 进程';
            restartBtn.dataset.mode = 'sync';
            const tag = st.runtime?.manager === 'docker-unknown'
                ? 'docker（未知 restart policy）'
                : '裸 node';
            runtimeInfo.textContent = `运行环境：${tag}（同步后请手动重启酒馆服务器进程）`;
        } else {
            restartBtn.style.display = 'none';
            runtimeInfo.textContent = '';
        }

        // 前后端版本一致性检查（copy 部署，升级后需同步后端）
        if (ready && st.version) {
            const FE_VERSION = '8.0.56';
            if (String(st.version) !== FE_VERSION) {
                runtimeInfo.innerHTML += `<br><span style="color:#d33;">⚠ 后端 plugin v${st.version} 与前端 v${FE_VERSION} 不一致，请点击「${restartBtn.textContent}」</span>`;
            }
        }
        // 链接解析子节状态
        const linkDisabled = !!(s.linkParse && s.linkParse.disabled);
        if (linkDisabled) {
            linkStatus.innerHTML = '<span style="color:#d33;">⚠ 你已主动关闭链接解析</span>';
            linkReenableBtn.style.display = '';
        } else if (!ready) {
            linkStatus.innerHTML = '<span style="color:#d33;">⚠ 需要启用后端 plugin（见上方"重开引导"）</span>';
            linkReenableBtn.style.display = 'none';
        } else {
            linkStatus.innerHTML = '<span style="color:#3a3;">✓ 链接解析已就绪</span>';
            linkReenableBtn.style.display = 'none';
        }
    }

    checkBtn?.addEventListener('click', async () => {
        statusDot.textContent = '⏳';
        statusText.textContent = '检测中…';
        await pingBackend();
        refreshStatus();
    });

    guideBtn?.addEventListener('click', () => {
        showGuideModal();
    });

    clearCacheBtn?.addEventListener('click', async () => {
        clearCacheBtn.disabled = true;
        const prevText = clearCacheBtn.textContent;
        clearCacheBtn.textContent = '清理中…';
        try {
            await carrotHardReload();
        } catch (e) {
            if (typeof toastr !== 'undefined') toastr.warning('已尝试清缓存，请手动刷新页面', 'carrot');
            window.location.reload();
        } finally {
            clearCacheBtn.disabled = false;
            clearCacheBtn.textContent = prevText;
        }
    });

    restartBtn?.addEventListener('click', async () => {
        const mode = restartBtn.dataset.mode || 'sync';
        if (mode === 'sync') {
            restartBtn.disabled = true;
            const prevText = restartBtn.textContent;
            restartBtn.textContent = '同步中…';
            try {
                await syncBackendPlugin();
                if (typeof toastr !== 'undefined') toastr.success('后端文件已同步，请手动重启酒馆 node 进程后生效', 'carrot');
                await pingBackend();
                refreshStatus();
            } catch (e) {
                if (typeof toastr !== 'undefined') toastr.error(e?.message || String(e), '同步失败');
            } finally {
                restartBtn.disabled = false;
                restartBtn.textContent = prevText;
            }
            return;
        }
        if (!confirm('将先同步 carrot 后端文件，再让酒馆 node 进程退出，由 pm2/systemd 自动拉起。\n后端拉起后页面会自动刷新（必须，否则 CSRF token 会失效导致发送 403）。\n约 5-15 秒后页面会重新连上。继续？')) return;
        restartBtn.disabled = true;
        const prevText = restartBtn.textContent;
        restartBtn.textContent = '重启中…';
        try {
            await requestBackendRestart();
            statusDot.textContent = '⏳';
            statusText.textContent = '后端已退出，等待自动拉起…';
            // 每秒 ping 一次，最长等 30s
            let attempts = 0;
            const timer = setInterval(async () => {
                attempts++;
                const ok = await pingBackend();
                if (ok) {
                    clearInterval(timer);
                    refreshStatus();
                    if (typeof toastr !== 'undefined') toastr.info('后端已恢复，正在硬刷新页面以拿到新 CSRF token 和最新前端…', 'carrot');
                    // 关键：进程重启后服务器 session 全新，浏览器持有的 CSRF token 已失效，
                    // 必须刷新整页才能拿到新 token，否则发送消息会 403。
                    // 用硬刷新，顺便把缓存的 script.js/style.css 一起换成新版。
                    setTimeout(() => carrotHardReload(), 600);
                    return;
                } else if (attempts >= 30) {
                    clearInterval(timer);
                    statusText.textContent = '超过 30s 未拉起，请手动检查 pm2/systemd';
                    restartBtn.disabled = false;
                    restartBtn.textContent = prevText;
                }
            }, 1000);
        } catch (e) {
            if (typeof toastr !== 'undefined') toastr.error(e?.message || String(e), '重启失败');
            restartBtn.disabled = false;
            restartBtn.textContent = prevText;
        }
    });

    linkReenableBtn?.addEventListener('click', () => {
        s.linkParse = s.linkParse || {};
        s.linkParse.disabled = false;
        saveSettings();
        refreshStatus();
    });

    const jinaHowto = document.getElementById('cip-api-jina-howto');
    const jinaHowtoPanel = document.getElementById('cip-api-jina-howto-panel');
    const toggleHowto = (link, panel) => link?.addEventListener('click', (e) => {
        e.preventDefault();
        if (panel) {
            panel.style.display = panel.style.display === 'none' ? '' : 'none';
        }
    });
    toggleHowto(jinaHowto, jinaHowtoPanel);
    toggleHowto(
        document.getElementById('cip-api-asr-silicon-howto'),
        document.getElementById('cip-api-asr-silicon-howto-panel'),
    );
    toggleHowto(
        document.getElementById('cip-api-asr-groq-howto'),
        document.getElementById('cip-api-asr-groq-howto-panel'),
    );

    if (jinaToken) {
        s.linkParse = s.linkParse || {};
        jinaToken.value = s.linkParse.jinaToken || '';
        jinaToken.addEventListener('input', () => {
            s.linkParse = s.linkParse || {};
            s.linkParse.jinaToken = jinaToken.value.trim();
            saveSettings();
        });
    }

    if (linkCoverVision) {
        s.linkParse = s.linkParse || {};
        linkCoverVision.checked = s.linkParse.attachCoverImage !== false;
        linkCoverVision.addEventListener('change', () => {
            s.linkParse = s.linkParse || {};
            s.linkParse.attachCoverImage = !!linkCoverVision.checked;
            saveSettings();
        });
    }

    if (asrSilicon) {
        asrSilicon.value = s.asr.siliconflowKey || '';
        asrSilicon.addEventListener('input', () => {
            s.asr = s.asr || {};
            s.asr.siliconflowKey = asrSilicon.value.trim();
            saveSettings();
        });
    }
    if (asrGroq) {
        asrGroq.value = s.asr.groqKey || '';
        asrGroq.addEventListener('input', () => {
            s.asr = s.asr || {};
            s.asr.groqKey = asrGroq.value.trim();
            saveSettings();
        });
    }

    // 初次刷新
    refreshStatus();
    // 启动时若 backend 还没 ping 过，自己 ping 一下
    if (!isBackendReady()) {
        await pingBackend();
        refreshStatus();
    }
}
