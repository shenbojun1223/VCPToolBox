'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { withNativeToolDebug: inject } = require('../modules/nativeToolDebug');

const serverPolicy = { allowlist: 'deepseek-flash', candidates: null, isIsolated: () => false };
const original = () => ({ model: 'deepseek-flash', stream: true, messages: [{ role: 'user', content: 'Read the requested file.' }] });

test('scoped schema documents read host and server argument without changing the user conversation', () => {
    const b = original(), before = JSON.stringify(b);
    const o = inject(b, 'false', serverPolicy);
    assert.notStrictEqual(o, b);
    assert.strictEqual(o.messages, b.messages);
    assert.equal(JSON.stringify(b), before);
    assert.equal(o.tool_choice, 'auto');
    assert.equal(o.tools.length, 1);
    const fn = o.tools[0].function;
    assert.equal(fn.name, 'vcptools');
    assert.match(fn.description, /VCP server, use tool_name="ServerFileOperator", command="ReadFile", and filePath/);
    assert.match(fn.description, /FileOperator targets the VCPChat client, not the server/);
    assert.doesNotMatch(fn.description, /[A-Za-z]:[\\/]|FCV-|dsfc-prod-|fc-readonly-/i);
    assert.deepEqual(fn.parameters, { type: 'object', additionalProperties: true });
});
test('legacy debug, unapproved routes and caller-owned declarations do not acquire the scoped hint', () => {
    const b = original();
    assert.doesNotMatch(inject(b, 'true').tools[0].function.description, /ServerFileOperator/);
    const agy = { ...b, model: 'agy-gemini-4-argon-low' };
    assert.strictEqual(inject(agy, 'true', serverPolicy), agy);
    const owned = { ...b, tools: [{ type: 'function', function: { name: 'vcptools', description: 'client-owned' } }] };
    assert.strictEqual(inject(owned, 'true', serverPolicy), owned);
    assert.equal(owned.tools[0].function.description, 'client-owned');
});