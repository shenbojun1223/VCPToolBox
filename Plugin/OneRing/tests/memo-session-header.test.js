'use strict';

// 覆盖 OneRingMemo 出站 session 头契约与空正文诊断判据。
// node-fetch 3.x 为 ESM-only，无法经 require.cache 预置拦截，且 callSummaryModel
// 内部用动态 import 取 fetch，故这里不做 mock，直接起回环 HTTP server 实收请求，
// 以“上游真正收到了什么 header”作为断言面。

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');

const memo = require('../OneRingMemo.js');
const { resolveOpenCodeGoSession } = require('../../../modules/opencodeGoSession.js');

const { resolveMemoSessionHeader, callSummaryModel } = memo.__test__;

const SENTINEL = '[[ONERING_MEMO_COMPLETE]]';
const FIXTURE_SECRET = 'fixture-secret';
// 不含 eventTimestamp 与独立日期行，使 requiredDates 为空，便于单独检验头与诊断逻辑。
const PLAIN_INPUT = '这是一段不含任何日期的时间线正文。';
const MEMO_CONFIG = Object.freeze({ maxOutputTokens: 2000 });

function gateOn() {
    memo.configure({
        runtimeConfig: { OpenCodeGoSessionEnabled: 'true', Key: FIXTURE_SECRET }
    });
}

function startUpstream(handler) {
    return new Promise(resolve => {
        const received = [];
        const server = http.createServer((req, res) => {
            let body = '';
            req.on('data', chunk => { body += chunk; });
            req.on('end', () => {
                received.push({ url: req.url, headers: req.headers, body });
                const result = handler(received.length);
                res.writeHead(result.status || 200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(result.payload));
            });
        });
        server.listen(0, '127.0.0.1', () => resolve({
            received,
            url: `http://127.0.0.1:${server.address().port}`,
            close: () => new Promise(done => server.close(done))
        }));
    });
}

function okPayload(content, extra = {}) {
    return {
        status: 200,
        payload: {
            choices: [{ message: { content }, finish_reason: 'stop' }],
            ...extra
        }
    };
}

test('session 头按 Agent 维度稳定派生，并复用主链路同一派生器', () => {
    gateOn();

    const first = resolveMemoSessionHeader('Lucy');
    assert.deepEqual(resolveMemoSessionHeader('Lucy'), first, '同一 Agent 必须复算出同一 session id');
    assert.match(
        first['x-opencode-session'],
        /^vcp_[0-9a-f]{32}$/,
        'session id 必须满足 opencodeGoSession 的 SESSION_ID_PATTERN'
    );

    const expected = resolveOpenCodeGoSession(
        { headers: {}, body: { conversationId: 'onering-memo-Lucy' } },
        FIXTURE_SECRET
    );
    assert.equal(
        first['x-opencode-session'],
        expected,
        'memo 侧不得自建第二套派生策略，必须与 chatCompletionHandler 主链路一致'
    );

    const chineseNamed = resolveMemoSessionHeader('赞妮');
    assert.match(
        chineseNamed['x-opencode-session'],
        /^vcp_[0-9a-f]{32}$/,
        'Agent 名含中文时也须经 HMAC 摘要后满足字符集约束'
    );
    assert.notEqual(
        chineseNamed['x-opencode-session'],
        first['x-opencode-session'],
        '不同 Agent 不得共用同一 session，避免上游上下文串用'
    );

    assert.equal(
        resolveMemoSessionHeader('   ')['x-opencode-session'],
        resolveMemoSessionHeader(undefined)['x-opencode-session'],
        'agentName 缺失或空白须退化到同一 unscoped 作用域而非抛错'
    );
});

test('门禁关闭时不得注入 session 头', () => {
    memo.configure({
        runtimeConfig: { OpenCodeGoSessionEnabled: 'false', Key: FIXTURE_SECRET }
    });
    assert.deepEqual(resolveMemoSessionHeader('Lucy'), {}, '门禁为 false 时必须返回空头集合');

    memo.configure({ runtimeConfig: { Key: FIXTURE_SECRET } });
    const inherited = resolveMemoSessionHeader('Lucy');
    const fromEnv = String(process.env.OpenCodeGoSessionEnabled) === 'true';
    assert.equal(
        Object.prototype.hasOwnProperty.call(inherited, 'x-opencode-session'),
        fromEnv,
        'runtimeConfig 未声明时须回退到 process.env 门禁，不得擅自默认开启'
    );
});

test('摘要请求真实携带 x-opencode-session 出站，并返回去哨兵正文', async () => {
    const upstream = await startUpstream(() => okPayload(`- 已完成一次验收\n${SENTINEL}`));
    try {
        memo.configure({
            runtimeConfig: {
                API_URL: upstream.url,
                API_Key: 'sk-fixture',
                OpenCodeGoSessionEnabled: 'true',
                Key: FIXTURE_SECRET
            }
        });

        const output = await callSummaryModel('fixture-model', 'sys', PLAIN_INPUT, MEMO_CONFIG, 'Lucy');
        assert.equal(output, '- 已完成一次验收', '返回值须剥离完整性哨兵');

        assert.equal(upstream.received.length, 1);
        const [hit] = upstream.received;
        assert.equal(hit.url, '/v1/chat/completions');
        assert.equal(
            hit.headers['x-opencode-session'],
            resolveMemoSessionHeader('Lucy')['x-opencode-session'],
            '上游必须实收到与派生结果一致的 session 头，否则 opencode 渠道会回 400 MissingSessionID'
        );
        assert.equal(hit.headers.authorization, 'Bearer sk-fixture', '原有鉴权头不得被覆盖');
        assert.equal(hit.headers['content-type'], 'application/json');
    } finally {
        await upstream.close();
    }
});

test('空正文须报出截断诊断而非笼统的“未返回有效文本”，且每次重试都带 session 头', async () => {
    const upstream = await startUpstream(() => ({
        status: 200,
        payload: {
            choices: [{ message: { content: '', reasoning_content: '思考中' }, finish_reason: 'length' }],
            usage: { completion_tokens_details: { reasoning_tokens: 1997 } }
        }
    }));
    try {
        memo.configure({
            runtimeConfig: {
                API_URL: upstream.url,
                API_Key: 'sk-fixture',
                OpenCodeGoSessionEnabled: 'true',
                Key: FIXTURE_SECRET
            }
        });

        await assert.rejects(
            () => callSummaryModel('fixture-model', 'sys', PLAIN_INPUT, MEMO_CONFIG, 'Lucy'),
            error => {
                assert.match(error.message, /输出预算耗尽被截断/, '须定性为截断而非“没返回”');
                assert.match(error.message, /finish_reason=length/);
                assert.match(error.message, /reasoning_tokens=1997/, '须带出思维链占用，指向真实因果');
                assert.match(error.message, /max_tokens=\d+/);
                return true;
            }
        );

        assert.equal(upstream.received.length, 3, '空正文属可重试失败，应耗尽 maxAttempts');
        const expectedHeader = resolveMemoSessionHeader('Lucy')['x-opencode-session'];
        for (const hit of upstream.received) {
            assert.equal(hit.headers['x-opencode-session'], expectedHeader, '重试请求不得丢失 session 头');
        }
        const budgets = upstream.received.map(hit => JSON.parse(hit.body).max_tokens);
        assert.deepEqual(budgets, [2000, 4000, 8000], '重试须逐轮抬升输出预算');
    } finally {
        await upstream.close();
    }
});

test('content_filter 须先于空正文分支短路且不重试', async () => {
    const upstream = await startUpstream(() => ({
        status: 200,
        payload: { choices: [{ message: { content: '' }, finish_reason: 'content_filter' }] }
    }));
    try {
        memo.configure({
            runtimeConfig: {
                API_URL: upstream.url,
                API_Key: 'sk-fixture',
                OpenCodeGoSessionEnabled: 'true',
                Key: FIXTURE_SECRET
            }
        });

        await assert.rejects(
            () => callSummaryModel('fixture-model', 'sys', PLAIN_INPUT, MEMO_CONFIG, 'Lucy'),
            /安全策略中止输出: content_filter/
        );
        assert.equal(upstream.received.length, 1, '安全策略中止不可重试，必须立即抛出');
    } finally {
        await upstream.close();
    }
});
test('normalizeConfig 对 disableThinking 的三条语义', () => {
    // 缺省即关闭思维链——这是生产默认行为，不得在重构中被静默改成"缺省放开"。
    assert.equal(memo.normalizeConfig({}).disableThinking, true, '缺省必须视为关闭思维链');
    assert.equal(memo.DEFAULT_CONFIG.disableThinking, true, 'DEFAULT_CONFIG 必须显式声明默认关闭');
    // 只有显式 false 才放开，避免误配（如字符串 'false'）意外打开思维链。
    assert.equal(memo.normalizeConfig({ disableThinking: false }).disableThinking, false, '显式 false 必须放开');
    assert.equal(memo.normalizeConfig({ disableThinking: 'false' }).disableThinking, true, '字符串 false 不是布尔 false，须保持关闭');
    assert.equal(memo.normalizeConfig({ disableThinking: 0 }).disableThinking, true, '非 false 的假值仍须保持关闭');
    assert.equal(memo.normalizeConfig({ disableThinking: true }).disableThinking, true);
});

test('默认出站请求体须携带思维链关闭字段', async () => {
    const upstream = await startUpstream(() => okPayload(`- 已完成一次验收\n${SENTINEL}`));
    try {
        memo.configure({
            runtimeConfig: {
                API_URL: upstream.url,
                API_Key: 'sk-fixture',
                OpenCodeGoSessionEnabled: 'true',
                Key: FIXTURE_SECRET
            }
        });

        // 刻意不传 disableThinking，验证缺省路径。
        await callSummaryModel('fixture-model', 'sys', PLAIN_INPUT, { maxOutputTokens: 2000 }, 'Lucy');

        assert.equal(upstream.received.length, 1);
        const body = JSON.parse(upstream.received[0].body);
        // 两个字段同时发送：实测 NewAPI→opencode 对二者都生效，并存可兼容上游命名差异。
        assert.deepEqual(
            body.thinking,
            { type: 'disabled' },
            '缺少 thinking:{type:disabled} 会让思维链吃光 max_tokens 预算，content 恒为空'
        );
        assert.equal(body.enable_thinking, false, 'enable_thinking:false 为兼容字段，不得遗漏');
        // 不得误伤原有请求契约。
        assert.equal(body.model, 'fixture-model');
        assert.equal(body.stream, false);
        assert.equal(body.max_tokens, 2000);
        assert.equal(body.messages.length, 2);
    } finally {
        await upstream.close();
    }
});

test('disableThinking=false 时出站请求体不得注入思维链字段', async () => {
    const upstream = await startUpstream(() => okPayload(`- 已完成一次验收\n${SENTINEL}`));
    try {
        memo.configure({
            runtimeConfig: {
                API_URL: upstream.url,
                API_Key: 'sk-fixture',
                OpenCodeGoSessionEnabled: 'true',
                Key: FIXTURE_SECRET
            }
        });

        await callSummaryModel(
            'fixture-model',
            'sys',
            PLAIN_INPUT,
            { maxOutputTokens: 2000, disableThinking: false },
            'Lucy'
        );

        const body = JSON.parse(upstream.received[0].body);
        assert.equal(
            Object.prototype.hasOwnProperty.call(body, 'thinking'),
            false,
            '退回开关必须真正移除字段，否则供应商回 400 时无法规避'
        );
        assert.equal(Object.prototype.hasOwnProperty.call(body, 'enable_thinking'), false);
    } finally {
        await upstream.close();
    }
});