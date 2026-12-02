const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawnSync } = require('node:child_process');

const SUPPORTED_COMMIT = '06bde939fb1e9c4c8d8641d810f0a916b5bce127';
const PATCH = path.join(__dirname, 'light-optimization.patch');
const LEGACY_PATCH = path.join(__dirname, 'light-optimization-legacy.patch');
const HOST_FILES = [
    'public/script.js',
    'public/scripts/nai-settings.js',
    'public/scripts/textgen-models.js',
];

function git(root, args) {
    return spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 10_000, windowsHide: true });
}

function applies(root, patch, reverse = false) {
    return git(root, ['apply', '--check', ...(reverse ? ['--reverse'] : []), patch]).status === 0;
}

async function initLightOptimization(root, router) {
    const revision = git(root, ['rev-parse', 'HEAD']);
    if (revision.error?.code === 'ENOENT') return { state: 'git-missing' };
    if (revision.status !== 0 || revision.stdout.trim() !== SUPPORTED_COMMIT) return { state: 'unsupported' };

    if (applies(root, LEGACY_PATCH, true)) return { state: 'installed' };

    const installed = applies(root, PATCH, true);
    const nativeSettingsPath = 'src/endpoints/settings.js';
    const cleanFiles = installed ? [nativeSettingsPath] : [...HOST_FILES, nativeSettingsPath];
    if (git(root, ['diff', '--quiet', 'HEAD', '--', ...cleanFiles]).status !== 0 || (!installed && !applies(root, PATCH))) {
        return { state: 'conflict' };
    }

    let emptyDirectory;
    try {
        const settingsModule = await import(pathToFileURL(path.join(root, nativeSettingsPath)).href);
        const getRoute = settingsModule.router.stack.find(layer => layer.route?.path === '/get' && layer.route.methods.post);
        const handler = getRoute?.route.stack[0]?.handle;
        if (typeof handler !== 'function') throw new Error('找不到酒馆的设置加载接口');

        emptyDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'carrot-light-presets-'));
        if (!installed) {
            const result = git(root, ['apply', PATCH]);
            if (result.status !== 0) throw new Error(result.stderr?.trim() || '启动补丁应用失败');
        }

        router.post('/light-settings', (request, response) => {
            if (!request.user?.directories) return response.sendStatus(403);
            const disabled = Array.isArray(request.body?.disabledApis) ? request.body.disabledApis : [];
            const user = request.user;
            const directories = { ...user.directories };
            if (disabled.includes('novel')) directories.novelAI_Settings = emptyDirectory;
            if (disabled.includes('textgenerationwebui')) directories.textGen_Settings = emptyDirectory;
            if (disabled.includes('kobold') && disabled.includes('koboldhorde')) {
                directories.koboldAI_Settings = emptyDirectory;
            }

            request.user = { ...user, directories };
            try {
                return handler(request, response);
            } finally {
                request.user = user;
            }
        });
        return { state: 'installed', cleanup: () => removeEmptyDirectory(emptyDirectory) };
    } catch (error) {
        if (emptyDirectory) removeEmptyDirectory(emptyDirectory);
        console.warn('[carrot-plugin] 酒馆轻优化安装失败', error.message);
        return { state: 'failed' };
    }
}

function removeEmptyDirectory(directory) {
    try {
        fs.rmdirSync(directory);
    } catch (error) {
        if (error.code !== 'ENOENT') console.warn('[carrot-plugin] 无法清理轻优化临时目录', error.message);
    }
}

function restoreLightOptimization(root) {
    const patch = [PATCH, LEGACY_PATCH].find(file => applies(root, file, true));
    if (!patch) {
        if (fs.existsSync(path.join(root, 'public', 'scripts', 'carrot-light-optimization.js'))) {
            throw new Error('找到了轻优化启动文件，但当前源码无法安全还原补丁。');
        }
        return false;
    }
    const result = git(root, ['apply', '--reverse', patch]);
    if (result.status !== 0) throw new Error(result.stderr?.trim() || '启动补丁还原失败');
    return true;
}

if (require.main === module) {
    const [command, root] = process.argv.slice(2);
    if (command !== '--restore' || !root) {
        console.error('用法: node light-optimization.js --restore <SillyTavern 根目录>');
        process.exitCode = 2;
    } else {
        try {
            const restored = restoreLightOptimization(root);
            console.log(restored ? '已还原酒馆轻优化补丁。' : '未找到可还原的酒馆轻优化补丁。');
        } catch (error) {
            console.error(error.message);
            process.exitCode = 1;
        }
    }
}

module.exports = { initLightOptimization, restoreLightOptimization };
