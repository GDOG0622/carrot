const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'link-vision.js'), 'utf8')
    .replace(/^import .*;\r?\n/gm, '').replace(/^export /gm, '');

function setup(includeCovers) {
    const fetched = [];
    const context = vm.createContext({
        URL, console,
        window: { location: { origin: 'https://tavern.test' } },
        document: { createElement: () => ({ set innerHTML(value) { this.value = value; } }) },
        getSettings: () => ({ linkParse: { attachCoverImage: includeCovers } }),
    });
    vm.runInContext(source, context);
    context.mockFetch = async url => { fetched.push(url); return 'data:image/jpeg;base64,abc'; };
    vm.runInContext('coverToDataUrl = mockFetch', context);
    return { context, fetched };
}

test('uploaded images reach the prompt when link cover vision is disabled', async () => {
    const { context, fetched } = setup(false);
    const message = { role: 'user', content: '<carrot-image src="/api/plugins/carrot/uploads/a.png"></carrot-image><link cover="/api/plugins/carrot/covers/b.png"></link>' };
    await context.handlePromptReady({ chat: [message] });
    assert.deepEqual(fetched, ['https://tavern.test/api/plugins/carrot/uploads/a.png']);
    assert.equal(message.content[0].type, 'text');
    assert.equal(message.content[1].image_url.url, 'data:image/jpeg;base64,abc');
});

test('uploaded images take priority over link covers within the limit', async () => {
    const { context, fetched } = setup(true);
    const message = { content: [ { type: 'text', text: '<link cover="/api/plugins/carrot/covers/1.png"></link><link cover="/api/plugins/carrot/covers/2.png"></link><link cover="/api/plugins/carrot/covers/3.png"></link><carrot-image src="/api/plugins/carrot/uploads/a.png"></carrot-image>' } ] };
    await context.handlePromptReady({ chat: [message] });
    assert.deepEqual(fetched, ['https://tavern.test/api/plugins/carrot/uploads/a.png', 'https://tavern.test/api/plugins/carrot/covers/1.png', 'https://tavern.test/api/plugins/carrot/covers/2.png']);
    assert.equal(message.content.length, 4);
});
