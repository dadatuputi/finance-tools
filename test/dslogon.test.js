'use strict';

// DS Logon password generator tests. The page's own script is loaded against a stub
// DOM, so these exercise the file that ships.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {webcrypto} = require('node:crypto');

const DOCS = path.join(__dirname, '..', 'docs');
const RUNS = 200;

function load() {
    const nodes = {};
    const node = id => nodes[id] ||= {
        value: '', textContent: '', className: '', disabled: false, type: '', listeners: {},
        addEventListener(type, listener) { this.listeners[type] = listener; }
    };
    const copied = [];
    const sandbox = {
        crypto: webcrypto,
        document: {getElementById: node},
        navigator: {clipboard: {writeText: async text => { copied.push(text); }}}
    };
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(DOCS, 'static', 'dslogon.js'), 'utf8'), sandbox);
    return {
        node, copied,
        all: vm.runInContext('ALL_CHARS', sandbox),
        generate: sandbox.generatePassword,
        randomInt: sandbox.randomInt,
        submit: () => node('form').listeners.submit({preventDefault() {}})
    };
}

const app = load();
const missingFrom = (chars, password) => [...chars].filter(ch => !password.includes(ch));
const newChars = (password, current) => new Set([...password].filter(ch => !current.includes(ch)));

function assertCompliant(password, length) {
    assert.strictEqual(password.length, length);
    assert.match(password, /[a-z]/);
    assert.match(password, /[A-Z]/);
    assert.match(password, /[0-9]/);
    assert.match(password, /[^a-zA-Z0-9]/);
    assert.ok([...password].every(ch => app.all.includes(ch)));
}

test('the character set is every printable ASCII character except space', () => {
    const ascii = Array.from({length: 94}, (_, i) => String.fromCharCode(33 + i));
    assert.deepStrictEqual([...app.all].sort(), ascii);
});

test('every length has the right size and all four kinds of character', () => {
    for (let length = 15; length <= 128; length++) {
        assertCompliant(app.generate(length).password, length);
    }
});

test('lengths outside 15-128 are refused', () => {
    for (const length of [14, 129, 20.5, NaN]) {
        assert.throws(() => app.generate(length), /15 to 128/);
    }
});

test('at least 8 distinct characters are new compared to the current password', () => {
    const current = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH';
    for (let i = 0; i < RUNS; i++) {
        const {password, different} = app.generate(15, current);
        assertCompliant(password, 15);
        assert.ok(newChars(password, current).size >= 8);
        assert.strictEqual(different, newChars(password, current).size);
    }
});

test('reserved characters are never used, so a 128-character password can always be rotated', () => {
    let current = '';
    for (let i = 0; i < RUNS; i++) {
        const {password, reserved} = app.generate(128, current);
        assertCompliant(password, 128);
        assert.strictEqual(reserved.length, 8);
        assert.deepStrictEqual(missingFrom(reserved, password), [...reserved]);
        if (current) assert.ok(newChars(password, current).size >= 8);
        current = password;
    }
});

test('a current password that uses nearly every character is refused with a way out', () => {
    assert.throws(() => app.generate(128, app.all.slice(7)), /Forgot Password/);
});

test('random integers cover the range evenly', () => {
    const counts = new Array(10).fill(0);
    for (let i = 0; i < 20000; i++) counts[app.randomInt(10)]++;
    for (const count of counts) assert.ok(count > 1700 && count < 2300, `${counts}`);
});

test('generating and copying from the page', async () => {
    const page = load();
    page.node('length').value = '30';
    page.submit();
    const password = page.node('password').textContent;
    assertCompliant(password, 30);
    assert.strictEqual(page.node('copy').disabled, false);

    await page.node('copy').listeners.click();
    assert.deepStrictEqual(page.copied, [password]);

    // A failed attempt must not leave the previous password looking like its result
    page.node('length').value = '5';
    page.submit();
    assert.strictEqual(page.node('password').textContent, '');
    assert.strictEqual(page.node('copy').disabled, true);
    assert.match(page.node('status').textContent, /15 to 128/);
});

test('the page can only load its own files and cannot make requests', () => {
    const html = fs.readFileSync(path.join(DOCS, 'dslogon', 'index.html'), 'utf8');
    const [, policy] = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/);
    assert.strictEqual(policy, "default-src 'none'; script-src 'self'; style-src 'self'; form-action 'none'; base-uri 'none'");
});
