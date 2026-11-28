'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { readDelegationRound } = require('../Plugin/AgentAssistant/delegationStream');
const minute = 60000;
const drain = () => new Promise(r => setImmediate(r));
function run(totalMinutes = 60) {
    let t = 0, id = 0, requests = 0;
    const timers = new Map(), input = new PassThrough(), seen = [];
    const pending = readDelegationRound({
        post: async () => { requests++; return { data: input }; },
        idleMs: 15 * minute, deadline: totalMinutes * minute,
        now: () => t,
        schedule: (fn, ms) => { timers.set(++id, [t + ms, fn]); return id; },
        unschedule: key => timers.delete(key),
        onActivity: (kind, at) => seen.push([kind, at / minute])
    });
    const result = pending.then(x => x, e => e.code);
    const api = {
        input, result, seen, timers,
        at(m) {
            const until = m * minute;
            for (;;) {
                const first = [...timers].sort((a,b) => a[1][0] - b[1][0])[0];
                if (!first || first[1][0] > until) break;
                timers.delete(first[0]); t = first[1][0]; first[1][1]();
            }
            t = until;
        },
        async frame(obj) { input.write('data: ' + JSON.stringify(obj) + '\r\n\r\n'); await drain(); },
        requests: () => requests
    };
    return api;
}
const tool = (kind, seq) => ({ object: 'vcp.delegation.activity', activity: { kind, seq } });
test('25 minute turn succeeds with real tool transitions, one request only', async () => {
    const h = run();
    h.at(10); await h.frame(tool('tool_start', 1));
    h.at(20); await h.frame(tool('tool_result', 2));
    h.at(25); await h.frame({ choices: [{ delta: { content: '报告' }, finish_reason: 'stop' }] });
    h.input.end('data: [DONE]\n\n');
    assert.equal((await h.result).data.choices[0].message.content, '报告');
    assert.deepEqual(h.seen, [['tool_start',10],['tool_result',20],['model_output',25]]);
    assert.equal(h.requests(), 1); assert.equal(h.timers.size, 0);
});
test('keepalive, empty choice and whitespace do not extend initial silence', async () => {
    const h = run();
    h.at(14); h.input.write(': vcp-keepalive\n\n');
    await h.frame({ choices: [{ delta: { content: '  ' } }] });
    h.at(15);
    assert.equal(await h.result, 'DELEGATION_IDLE_TIMEOUT');
    assert.deepEqual(h.seen, []); assert.equal(h.timers.size, 0);
});
test('replayed tool sequence cannot extend idle, independent total deadline wins with activity', async () => {
    const a = run(), b = run(18);
    a.at(1); await a.frame(tool('tool_start', 1));
    a.at(14); await a.frame(tool('tool_start', 1));
    a.at(16); assert.equal(await a.result, 'DELEGATION_IDLE_TIMEOUT');
    b.at(14); await b.frame(tool('tool_start', 1));
    b.at(17); await b.frame(tool('tool_result', 2));
    b.at(18); assert.equal(await b.result, 'DELEGATION_TOTAL_TIMEOUT');
    assert.equal(a.requests()+b.requests(),2);
});