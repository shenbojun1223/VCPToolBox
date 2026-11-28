'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough, Readable } = require('node:stream');
const StreamHandler = require('../modules/handlers/streamHandler');
const { readDelegationRound } = require('../Plugin/AgentAssistant/delegationStream');
const { parseFlowlockDirectives } = require('../Plugin/AgentAssistant/flowlockProtocol');
const response = content => ({ ok: true, body: Readable.from([
    `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`
]) });
for (const optedIn of [false, true]) {
    test(`actual host stream -> delegation reader; opt-in=${optedIn}`, async () => {
        const body = new PassThrough(), frames = [], activity = [];
        let runs = 0;
        const ctx = {
            originalBody: { model: 'test', messages: [] },
            pluginManager: { messagePreprocessors: new Map() }, abortController: new AbortController(),
            ToolCallParser: {
                parse: s => s === 'CALL' ? [{ name: 'Demo' }] : [],
                separate: calls => ({ normal: calls, archery: [] })
            },
            toolExecutor: { executeAll: async () => {
                runs++;
                return [{ success: true, raw: '[[Flowlock::Complete]]', content: [{ type: 'text', text: '[[Flowlock::Complete]]' }] }];
            } },
            SHOW_VCP_OUTPUT: true,
            isToolResultError: () => false,
            fetchWithRetry: async () => response('已停止\n[[Flowlock::Stop]]')
        };
        const res = {
            writableEnded: false, destroyed: false,
            write(s, cb) { frames.push(s); body.write(s); cb?.(); },
            once: (...args) => body.once(...args),
            end() { this.writableEnded = true; body.end(); }
        };
        const read = readDelegationRound({ post: async () => ({ data: body }), idleMs: 3000,
            deadline: Date.now() + 5000, onActivity: kind => activity.push(kind) });
        const [, report] = await Promise.all([
            new StreamHandler(ctx).handle({ headers: optedIn ? { 'x-vcp-delegation-activity': '1' } : {} }, res, response('CALL')),
            read
        ]);
        const events = frames.filter(s => s.includes('"object":"vcp.delegation.activity"')).map(s => JSON.parse(s.slice(6)).activity);
        assert.deepEqual(events, optedIn ? [{ kind: 'tool_start', seq: 1 }, { kind: 'tool_result', seq: 2 }] : []);
        assert.equal(activity.includes('tool_start'), optedIn);
        assert.equal(runs, 1);
        const text = report.data.choices[0].message.content;
        assert.equal(text, '已停止\n[[Flowlock::Stop]]');
        assert.equal(parseFlowlockDirectives(text).action, 'stop');
    });
}