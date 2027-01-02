const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

function getBasePrefs(pane)
{
    const prefs = new Map();
    const context = vm.createContext({
        pref: (name, value) => prefs.set(name, value),
        Zotero: {
            Prefs: { get: name => prefs.get(name) },
            Attachments: { shouldAutoRenameFile: () => false },
            getActiveZoteroPane: () => pane,
        },
    });
    for (const file of ['prefs.js', 'src/02-zotmoov.js'])
    {
        vm.runInContext(readFileSync(join(__dirname, '..', file), 'utf8'), context, { filename: file });
    }
    return new context.ZotMoov().getBasePrefs();
}

test('no library window means no preferred collection', () => {
    assert.equal(getBasePrefs(null).preferred_collection, null);
});

test('the first selected collection still takes precedence', () => {
    const pane = { getSelectedCollections: () => [{ id: 42 }, { id: 7 }] };
    assert.equal(getBasePrefs(pane).preferred_collection, 42);
});

test('older panes can still supply a single selected collection', () => {
    const pane = { getSelectedCollection: () => ({ id: 7 }) };
    assert.equal(getBasePrefs(pane).preferred_collection, 7);
});
