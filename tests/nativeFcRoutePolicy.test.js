'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { withNativeToolDebug: inject } = require('../modules/nativeToolDebug');

const ds = 'deepseek-flash';
const agy = 'agy-gemini-4-argon-high';
const body = (model = ds, extra = {}) => ({ model, messages: [], ...extra });
const policy = (candidates = null, allowlist = ds) =>
    ({ candidates, allowlist, isIsolated: () => false });

for (const stream of [true, false]) {
    test(`sole allowed backend gets one managed declaration, stream=${stream}`, () => {
        const original = body(ds, { stream });
        const out = inject(original, 'false', policy());
        assert.notStrictEqual(out, original);
        assert.equal(out.tool_choice, 'auto');
        assert.deepEqual(out.tools.map(tool => tool.function.name), ['vcptools']);
        assert.equal(out.stream, stream);
        assert.strictEqual(out.messages, original.messages);
        assert.ok(!Object.hasOwn(original, 'tools'));
        assert.strictEqual(inject(out, 'true', policy()), out);
    });
}

for (const [description, model, route] of [
    ['direct AGY', agy, policy()],
    ['AGY accidentally on allowlist', agy, policy(null, `${ds},${agy}`)],
    ['AGY as later fallback', ds, policy([ds, agy])],
    ['AGY first, DeepSeek later', agy, policy([agy, ds])],
    ['unknown fallback', ds, policy([ds, 'unknown'])],
    ['primary absent from allowlist even if candidates allowed', 'unknown', policy([ds])],
    ['alias suffix not approved', ds + '-high', policy()],
    ['model comparison is exact', ds.toUpperCase(), policy()],
    ['empty setting disables global debug', ds, policy(null, '')],
    ['whitespace setting disables', ds, policy(null, '   ')],
    ['wildcard not supported', ds, policy(null, 'deepseek-*')],
    ['malformed list fails closed', ds, policy(null, ds + ',')],
    ['invalid candidate list type', ds, policy(ds)],
    ['unknown candidate', ds, policy([null])],
    ['legacy isolation blocks primary', ds, { ...policy(), isIsolated: m => m === ds }],
    ['legacy isolation blocks one fallback', ds, { ...policy([ds, 'second'], ds+',second'), isIsolated: m => m === 'second' }]
]) {
    test(description, () => {
        const original = body(model);
        assert.strictEqual(inject(original, 'true', route), original);
    });
}

for (const fields of [
    { tools: [] }, { tools: [{ type: 'function', function: { name: 'vcptools' } }] },
    { tool_choice: 'none' }, { tool_choice: 'auto' },
    { functions: [] }, { function_call: 'none' }
]) {
    test(`client owns explicit ${JSON.stringify(fields)}`, () => {
        const original = body(ds, fields);
        assert.strictEqual(inject(original, 'true', policy()), original);
    });
}

test('all resolved candidates allowed, list whitespace does not change model names', () => {
    const original = body();
    const out = inject(original, 'false', policy([ds, 'second', ds], ` ${ds}, second `));
    assert.notStrictEqual(out, original);
});
test('absent allowlist preserves the opt-in debug contract', () => {
    const original = body('legacy');
    const absent = { ...policy(), allowlist: undefined };
    assert.strictEqual(inject(original, 'false', absent), original);
    assert.notStrictEqual(inject(original, 'true', absent), original);
});
test('request fields cannot opt a model into the server allowlist', () => {
    const original = body('unapproved', { VCP_FC_MODEL_ALLOWLIST: 'unapproved' });
    assert.strictEqual(inject(original, 'false', policy()), original);
});