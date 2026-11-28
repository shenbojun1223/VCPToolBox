'use strict';

// delegationStream 独立模块回归（不依赖 AgentAssistant 集成，不访问任何真实模型）。
// 锁定契约：
//   1. 只有模型自身产出（正文/思维链）与宿主工具回执算有效活动，保活与空白不算；
//   2. idle 看门狗被有效活动续期，绝对总预算不被任何活动续期；
//   3. 断流、坏帧、取消一律是终态失败，不重试；
//   4. 宿主工具回执清空本轮缓冲，回执原文不得冒充模型产出完成本轮。

const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createRequire } = require('node:module');

const entry = path.resolve(__dirname, '../Plugin/AgentAssistant/AgentAssistant.js');
const { readDelegationRound } = createRequire(entry)('./delegationStream.js');

const MIN = 60_000;
const START = 1_700_000_000_000;
const HALT = 'VCP_MODEL_PROTOCOL_HALT';
const COMPLETE_TAG = '[[' + 'Flowlock::Complete]]';

function dataLine(event, eol = '\n') {
    return `data: ${JSON.stringify(event)}${eol}`;
}
const bodyLine = (content, id = 'chatcmpl-1', extra = {}) => dataLine({
    id, model: 'offline-only', choices: [{ index: 0, delta: { content, ...extra } }]
});
const stopLine = (id = 'chatcmpl-1') => dataLine({
    id, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
});
const doneLine = 'data: [DONE]\n';

// 假时钟：now/schedule/unschedule 全部由测试驱动，不依赖任何真实墙上时间。
function clock(start = START) {
    let nowMs = start;
    let seq = 0;
    const timers = new Map();
    return {
        now: () => nowMs,
        pending: () => timers.size,
        schedule(fn, ms) {
            const id = `t${++seq}`;
            timers.set(id, { fn, at: nowMs + Math.max(0, Number(ms) || 0) });
            return id;
        },
        unschedule(id) {
            if (id !== undefined && id !== null) timers.delete(id);
        },
        advance(ms) {
            const target = nowMs + ms;
            for (;;) {
                let hit = null;
                for (const [id, timer] of timers) {
                    if (timer.at > target) continue;
                    if (!hit || timer.at < hit[1].at) hit = [id, timer];
                }
                if (!hit) break;
                timers.delete(hit[0]);
                nowMs = Math.max(nowMs, hit[1].at);
                hit[1].fn();
            }
            nowMs = Math.max(nowMs, target);
        }
    };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

// 严格惰性的 async iterable：消费一片才推进一步。
// 不用 Readable.from 是因为它会预读缓冲，导致脚本里的时钟推进跑在消费者前面。
function source(script, c) {
    const self = {
        destroyed: false,
        destroy() { self.destroyed = true; },
        async *[Symbol.asyncIterator]() {
            for (const step of script) {
                if (self.destroyed) return;
                if (step.wait !== undefined) { c.advance(step.wait); await tick(); continue; }
                if (step.act) { step.act(); await tick(); continue; }
                yield step.chunk;
            }
        }
    };
    return self;
}

function round({ script = [], c = clock(), idleMs = 5 * MIN, budget = 60 * MIN,
    data, registerCancel } = {}) {
    const activity = [];
    const state = { c, activity, signal: null, stream: null, posts: 0 };
    state.promise = readDelegationRound({
        post: signal => {
            state.posts += 1;
            state.signal = signal;
            if (data) return data(signal);
            state.stream = source(script, c);
            return Promise.resolve({ data: state.stream });
        },
        idleMs,
        deadline: c.now() + budget,
        onActivity: (kind, at) => activity.push({ kind, at }),
        registerCancel,
        now: c.now,
        schedule: c.schedule,
        unschedule: c.unschedule
    });
    return state;
}

// 意外成功时把实际响应体带进断言失败信息，避免只看到 undefined。
const failure = promise => promise.then(
    value => ({ code: `UNEXPECTED_RESOLVE ${JSON.stringify(value?.data)}` }),
    error => error
);

test('25 分钟持续有效活动可以完成，看门狗一次都不触发', { timeout: 10000 }, async () => {
    const c = clock();
    const script = [];
    let expected = '';
    for (let i = 0; i < 6; i++) {
        script.push({ wait: 4 * MIN });
        script.push({ chunk: bodyLine(`seg${i} `) });
        expected += `seg${i} `;
    }
    script.push({ wait: MIN }, { chunk: stopLine() }, { chunk: doneLine });

    const s = round({ script, c, idleMs: 5 * MIN, budget: 40 * MIN });
    const res = await s.promise;

    assert.equal(res.data.choices[0].message.content, expected);
    assert.equal(res.data.model, 'offline-only');
    assert.equal(res.data.vcp_status, null);
    assert.equal(c.now() - START, 25 * MIN, '必须真的跨过 25 分钟');
    assert.equal(s.activity.length, 6);
    assert.deepEqual([...new Set(s.activity.map(a => a.kind))], ['model_output']);
    assert.equal(s.posts, 1, '单次委托轮只能发一个请求，不得重试');
    assert.equal(c.pending(), 0, 'finally 必须清掉 idle 与总预算定时器');
    assert.ok(s.signal.aborted, 'finally 必须收口 HTTP 连接');
});

test('只有保活与空白时，15 分钟的流在第 5 分钟就判 idle 超时', { timeout: 10000 }, async () => {
    const c = clock();
    const script = [];
    for (let i = 0; i < 15; i++) {
        script.push({ wait: MIN });
        script.push({
            chunk: i % 2
                ? ': keepalive\n\n'
                : bodyLine('   ', `chatcmpl-vcp-separator-${i}`)
        });
    }
    script.push({ chunk: stopLine() }, { chunk: doneLine });

    const s = round({ script, c, idleMs: 5 * MIN, budget: 60 * MIN });
    const err = await failure(s.promise);

    assert.equal(err?.code, 'DELEGATION_IDLE_TIMEOUT');
    assert.equal(c.now() - START, 5 * MIN, 'idle 窗口到期即断，不许熬满 15 分钟');
    assert.equal(s.activity.length, 0, '保活与空白不得记为有效活动');
    assert.equal(s.stream.destroyed, true);
    assert.ok(s.signal.aborted);
    assert.equal(c.pending(), 0);
});

test('HTTP 头都没回时，idle 看门狗仍能打破等待', { timeout: 10000 }, async () => {
    const c = clock();
    const s = round({ c, idleMs: 5 * MIN, budget: 60 * MIN, data: () => new Promise(() => {}) });
    await tick();
    c.advance(5 * MIN);
    const err = await failure(s.promise);

    assert.equal(err?.code, 'DELEGATION_IDLE_TIMEOUT');
    assert.equal(s.posts, 1);
    assert.ok(s.signal.aborted, '首包超时必须中止悬挂的请求');
    assert.equal(c.pending(), 0);
});

test('首包回了头但一个字节正文都没来，同样判 idle 超时', { timeout: 10000 }, async () => {
    const c = clock();
    const s = round({ c, idleMs: 5 * MIN, script: [{ wait: 5 * MIN }, { chunk: bodyLine('too late') }] });
    const err = await failure(s.promise);

    assert.equal(err?.code, 'DELEGATION_IDLE_TIMEOUT');
    assert.equal(c.now() - START, 5 * MIN);
    assert.equal(s.activity.length, 0);
    assert.equal(s.stream.destroyed, true);
});

test('总预算独立于有效活动：持续产出也会在绝对 deadline 收口', { timeout: 10000 }, async () => {
    const c = clock();
    const script = [];
    for (let i = 0; i < 10; i++) script.push({ wait: MIN }, { chunk: bodyLine(`tick${i} `) });
    script.push({ chunk: stopLine() }, { chunk: doneLine });

    const s = round({ script, c, idleMs: 10 * MIN, budget: 5 * MIN });
    const err = await failure(s.promise);

    assert.equal(err?.code, 'DELEGATION_TOTAL_TIMEOUT');
    assert.equal(c.now() - START, 5 * MIN);
    assert.equal(s.activity.length, 4, '有效活动只续期 idle，绝不续期总预算');
    assert.ok(s.activity.every(a => a.kind === 'model_output'));
    assert.equal(c.pending(), 0);
});

for (const [name, script, code] of [
    ['流被截断且没有 DONE', [{ chunk: bodyLine('half') }], 'DELEGATION_STREAM_INCOMPLETE'],
    ['DONE 之前没有 stop', [{ chunk: bodyLine('body') }, { chunk: doneLine }], 'DELEGATION_STREAM_INCOMPLETE'],
    ['finish_reason 不是 stop', [{ chunk: bodyLine('body') }, {
        chunk: dataLine({ id: 'chatcmpl-1', choices: [{ index: 0, delta: {}, finish_reason: 'length' }] })
    }], 'DELEGATION_STREAM_INCOMPLETE'],
    ['data 行不是合法 JSON', [{ chunk: 'data: {not json\n' }], 'DELEGATION_INVALID_SSE'],
    ['上游错误事件', [{
        chunk: dataLine({ error: { message: 'PRIVATE_UPSTREAM_DETAIL' } })
    }], 'DELEGATION_STREAM_ERROR'],
    ['全程只有空白正文', [{ chunk: bodyLine('   ') }, { chunk: stopLine() }, { chunk: doneLine }],
        'DELEGATION_EMPTY_RESPONSE'],
    ['没有换行的超长帧', [{ chunk: `data: ${'a'.repeat(4 * 1024 * 1024 + 16)}` }], 'DELEGATION_FRAME_LIMIT']
]) {
    test(`断流判定：${name}`, { timeout: 10000 }, async () => {
        const c = clock();
        const s = round({ script, c, idleMs: 30 * MIN, budget: 60 * MIN });
        const err = await failure(s.promise);

        assert.equal(err?.code, code);
        assert.ok(!String(err.message).includes('PRIVATE_UPSTREAM_DETAIL'), '不得把上游错误原文泄回');
        assert.equal(c.pending(), 0);
        assert.ok(s.signal.aborted);
    });
}

test('响应体不是可迭代流时立刻判定协议不符', { timeout: 10000 }, async () => {
    const c = clock();
    const s = round({ c, data: () => Promise.resolve({ data: { choices: [] } }) });
    const err = await failure(s.promise);

    assert.equal(err?.code, 'DELEGATION_EXPECTED_SSE');
    assert.equal(c.pending(), 0);
});

test('协作式取消：注销钩子只跑一次，连接与流都被收口', { timeout: 10000 }, async () => {
    const c = clock();
    let fire = null;
    let detached = 0;
    const s = round({
        c,
        idleMs: 30 * MIN,
        script: [
            { chunk: bodyLine('partial ') },
            { act: () => { fire(); fire(); } },
            { chunk: bodyLine('never arrives') },
            { chunk: stopLine() },
            { chunk: doneLine }
        ],
        registerCancel: fn => { fire = fn; return () => { detached += 1; }; }
    });
    const err = await failure(s.promise);

    assert.equal(err?.code, 'DELEGATION_CANCELLED');
    assert.equal(detached, 1, 'detach 只能跑一次');
    assert.equal(s.stream.destroyed, true);
    assert.ok(s.signal.aborted);
    assert.equal(c.pending(), 0);
});

test('idle 与总预算同时到期只产生一个终态，AbortController 只收口一次', { timeout: 10000 }, async () => {
    const c = clock();
    let aborts = 0;
    const s = round({
        c,
        idleMs: 5 * MIN,
        budget: 5 * MIN,
        data: signal => {
            signal.addEventListener('abort', () => { aborts += 1; });
            return new Promise(() => {});
        }
    });
    await tick();
    c.advance(5 * MIN);
    const err = await failure(s.promise);

    assert.ok(['DELEGATION_IDLE_TIMEOUT', 'DELEGATION_TOTAL_TIMEOUT'].includes(err?.code));
    assert.equal(aborts, 1);
    assert.equal(c.pending(), 0);
});

test('逐字节分片的真实 Buffer 流能完整重组 UTF8 与跨片 JSON', { timeout: 10000 }, async () => {
    const content = '流式·委托🜂 done';
    const raw = Buffer.from(bodyLine(content) + stopLine() + doneLine, 'utf8');
    const chunks = [...raw].map(b => Buffer.from([b]));
    const c = clock();
    const s = round({
        c, idleMs: 30 * MIN,
        data: () => Promise.resolve({ data: Readable.from(chunks) })
    });
    const res = await s.promise;

    assert.equal(res.data.choices[0].message.content, content);
    assert.ok(chunks.length > Buffer.byteLength(content, 'utf8'), '分片数必须多于正文字节数');
});

test('CRLF、裸 CR 与注释保活都按单一行边界处理', { timeout: 10000 }, async () => {
    const c = clock();
    const s = round({
        c, idleMs: 30 * MIN,
        script: [
            { chunk: bodyLine('a').replace(/\n$/, '\r\n') },
            { chunk: ': keepalive comment\r\n\r\n' },
            { chunk: bodyLine('b').replace(/\n$/, '\r') },
            { chunk: stopLine() },
            { chunk: doneLine }
        ]
    });
    const res = await s.promise;

    assert.equal(res.data.choices[0].message.content, 'ab');
    assert.deepEqual(s.activity.map(a => a.kind), ['model_output', 'model_output'],
        '注释保活不得记为有效活动');
});

test('宿主工具回执是活动证据，但其正文不得冒充模型产出完成本轮', { timeout: 10000 }, async () => {
    const c = clock();
    const s = round({
        c, idleMs: 30 * MIN,
        script: [
            { chunk: bodyLine('我先调用工具。') },
            { chunk: bodyLine(`${COMPLETE_TAG} 工具已执行`, 'chatcmpl-vcp-batch-1') },
            { chunk: stopLine() },
            { chunk: doneLine }
        ]
    });
    const err = await failure(s.promise);

    assert.equal(err?.code, 'DELEGATION_EMPTY_RESPONSE',
        '工具回执清空缓冲后没有新模型正文，不能算一轮产出');
    assert.deepEqual(s.activity.map(a => a.kind), ['model_output', 'tool_result']);
});

test('工具回执与分隔帧之后的模型正文才是本轮产出，回执原文不混入', { timeout: 10000 }, async () => {
    const c = clock();
    const s = round({
        c, idleMs: 30 * MIN,
        script: [
            { chunk: bodyLine('调用前的话。') },
            { chunk: bodyLine(`${COMPLETE_TAG} 回执`, 'chatcmpl-vcp-batch-1') },
            { chunk: bodyLine('工具循环内的中间话。') },
            { chunk: bodyLine('\n\n', 'chatcmpl-vcp-separator-1') },
            { chunk: bodyLine('最终结论。') },
            { chunk: stopLine() },
            { chunk: doneLine }
        ]
    });
    const res = await s.promise;

    const content = res.data.choices[0].message.content;
    assert.equal(content, '最终结论。', '只保留最后一个工具循环边界之后的正文');
    assert.ok(!content.includes('Flowlock'), '工具回执正文绝不进入模型产出');
    assert.ok(!content.includes('回执'));
    assert.deepEqual(s.activity.map(a => a.kind),
        ['model_output', 'tool_result', 'model_output', 'model_output']);
});

test('同一帧的正文与思维链只记一次有效活动', { timeout: 10000 }, async () => {
    const c = clock();
    const s = round({
        c, idleMs: 30 * MIN,
        script: [
            { chunk: bodyLine('x', 'chatcmpl-1', { reasoning_content: 'y' }) },
            { chunk: bodyLine('', 'chatcmpl-1', { reasoning_content: '思考中' }) },
            { chunk: stopLine() },
            { chunk: doneLine }
        ]
    });
    const res = await s.promise;

    assert.equal(res.data.choices[0].message.content, 'x');
    assert.deepEqual(s.activity.map(a => a.kind), ['model_output', 'model_reasoning']);
    assert.ok(s.activity.every(a => a.at === START), '活动时间戳取注入时钟，不取墙上时间');
});

test('HALT 状态作为终态返回且不带模型正文与上游原因', { timeout: 10000 }, async () => {
    const c = clock();
    const s = round({
        c, idleMs: 30 * MIN,
        script: [
            { chunk: bodyLine('不可信正文') },
            { chunk: dataLine({ vcp_status: { code: HALT, reason: 'UNTRUSTED_REASON' } }) },
            { chunk: bodyLine('halt 之后的内容必须被忽略') },
            { chunk: doneLine }
        ]
    });
    const res = await s.promise;

    assert.deepEqual(res.data.vcp_status, { code: HALT });
    assert.equal(res.data.choices[0].message.content, '');
    assert.ok(!JSON.stringify(res.data).includes('UNTRUSTED_REASON'));
    assert.ok(!JSON.stringify(res.data).includes('不可信正文'));
});

for (const [name, code, expected] of [
    ['非 HALT 的状态码直接判失败', 'VCP_TOOL_LOOP_STUCK', 'VCP_TOOL_LOOP_STUCK'],
    ['非法状态码被归一化', 'inject<script>alert(1)</script>', 'DELEGATION_STREAM_ERROR']
]) {
    test(`流内状态码：${name}`, { timeout: 10000 }, async () => {
        const c = clock();
        const s = round({
            c, idleMs: 30 * MIN,
            script: [
                { chunk: bodyLine('body') },
                { chunk: dataLine({ vcp_status: { code } }) },
                { chunk: stopLine() },
                { chunk: doneLine }
            ]
        });
        const err = await failure(s.promise);

        assert.equal(err?.code, expected);
        assert.ok(!String(err.message).includes('<script>'));
        assert.equal(c.pending(), 0);
    });
}