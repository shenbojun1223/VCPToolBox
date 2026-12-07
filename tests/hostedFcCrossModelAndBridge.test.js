'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { pathToFileURL } = require('node:url');
const express = require('express');

const {
    HOSTED_SUMMARY_PLACEHOLDER,
    isHostedVcptoolsChunk,
    projectHostedFcHistoryForUpstream
} = require('../modules/hostedFcHistoryProjection');
const {
    formatToolResultBatch,
    projectToolBatchForUpstream
} = require('../modules/toolResultBatch');

function listen(target) {
    return new Promise((resolve, reject) => {
        const server = target.listen(0, '127.0.0.1');
        server.once('error', reject);
        server.once('listening', () => resolve({ server, port: server.address().port }));
    });
}

async function close(server) {
    if (!server) return;
    await new Promise(resolve => server.close(resolve));
}

function parseSseEvents(text) {
    return text
        .split(/\n\n+/)
        .map(block => block.trim())
        .filter(Boolean)
        .map(block => {
            const event = block.match(/^event:([^\n]+)$/m)?.[1]?.trim();
            const dataLine = block.match(/^data:\s*([^\n]+)$/m)?.[1];
            return { event, data: dataLine ? JSON.parse(dataLine) : null };
        });
}

function makeHostedCall(id, args) {
    return {
        id,
        type: 'function',
        function: {
            name: 'vcptools',
            arguments: typeof args === 'string' ? args : JSON.stringify(args)
        }
    };
}

function makeExpandedVcpChatHistory() {
    const batch1 = formatToolResultBatch([
        '[[VCP调用结果信息汇总:\n- 工具名称: ServerFileOperator\n- 执行状态: ✅ SUCCESS\n- 返回内容: alpha\nVCP调用结果结束]]',
        '\n[本轮工具调用摘要:]\nServerFileOperator 调用成功 (记录ID: tcr-1)。\n[本轮工具调用摘要结束]\n'
    ], false);
    const batch2 = formatToolResultBatch([
        '[[VCP调用结果信息汇总:\n- 工具名称: SciCalculator\n- 执行状态: ✅ SUCCESS\n- 返回内容: 42\nVCP调用结果结束]]',
        '\n[本轮工具调用摘要:]\nSciCalculator 调用成功 (记录ID: tcr-2)。\n[本轮工具调用摘要结束]\n'
    ], false);

    return [
        { role: 'system', content: 'You are Zani.' },
        { role: 'user', content: '先读两个文件再算一下' },
        {
            role: 'assistant',
            content: null,
            tool_calls: [
                makeHostedCall('call_a', {
                    tool_name: 'ServerFileOperator',
                    command: 'ReadFile',
                    filePath: 'C:\\VCP\\VCPToolBox\\config.env.example',
                    tool_password: '999999'
                }),
                makeHostedCall('call_b', {
                    tool_name: 'ServerProjectForge',
                    content: 'x'.repeat(800),
                    command: 'EditCode',
                    projectId: 'pbeqa',
                    path: 'modules/hostedFcHistoryProjection.js'
                })
            ]
        },
        { role: 'tool', tool_call_id: 'call_a', content: HOSTED_SUMMARY_PLACEHOLDER },
        { role: 'tool', tool_call_id: 'call_b', content: HOSTED_SUMMARY_PLACEHOLDER },
        { role: 'user', content: '[系统提示:][OneRing通知:上一条消息由赞妮于2026-11-29 15:00:00发送于VCPChatSync]' },
        { role: 'user', content: batch1 },
        {
            role: 'assistant',
            content: '我再算一个公式',
            reasoning_content: 'internal-deepseek-thought',
            tool_calls: [
                makeHostedCall('call_c', { JEV: '计算【6*7】' })
            ]
        },
        { role: 'tool', tool_call_id: 'call_c', content: [{ type: 'text', text: HOSTED_SUMMARY_PLACEHOLDER }] },
        { role: 'user', content: batch2 },
        { role: 'assistant', content: '结果是 42。' },
        { role: 'user', content: '现在切 AGY 继续聊' }
    ];
}

test('projectToolBatchForUpstream flattens hosted vcptools history for AGY and non-managed routes without mutating input', () => {
    const messages = makeExpandedVcpChatHistory();
    Object.defineProperty(messages, '__oneRingMeta', {
        value: { agentName: '赞妮', frontendSource: 'VCPChatSync', turnId: 't-1' },
        enumerable: false,
        configurable: true
    });
    const body = { model: 'agy-gemini-4-argon-high', stream: true, messages };
    const snapshot = JSON.stringify(body);

    const projected = projectToolBatchForUpstream(body);

    assert.equal(JSON.stringify(body), snapshot, 'must not mutate input');
    assert.deepEqual(projected.messages.__oneRingMeta, { agentName: '赞妮', frontendSource: 'VCPChatSync', turnId: 't-1' });
    assert.equal(projected.messages.some(m => m.role === 'tool' || m.tool_calls || m.tool_call_id), false);

    // Every message must have only role/content for AGY compatibility and non-null string content
    for (const msg of projected.messages) {
        assert.deepEqual(Object.keys(msg).sort(), ['content', 'role']);
        assert.equal(typeof msg.content, 'string');
    }

    // First hosted turn: null content replaced by readable summary, tool_password redacted, priority keys kept ahead of long content
    assert.match(projected.messages[2].content, /\[历史已执行托管工具调用:/);
    assert.match(projected.messages[2].content, /ServerFileOperator/);
    assert.match(projected.messages[2].content, /config\.env\.example/);
    assert.match(projected.messages[2].content, /modules\/hostedFcHistoryProjection\.js/);
    assert.doesNotMatch(projected.messages[2].content, /999999|tool_password/);

    // Second hosted turn: prose preserved, reasoning_content stripped for AGY, JEV summary preserved
    const secondTurn = projected.messages.find(m => m.role === 'assistant' && m.content.includes('我再算一个公式'));
    assert.ok(secondTurn);
    assert.match(secondTurn.content, /JEV\(计算【6\*7】\)/);
    assert.equal(Object.hasOwn(secondTurn, 'reasoning_content'), false);

    // Batch wrappers converted to readable markers and redundant placeholders dropped
    assert.doesNotMatch(JSON.stringify(projected.messages), /原始结果保留上下文摘要/);
    assert.match(JSON.stringify(projected.messages), /【工具返回批次开始｜时间：/);

    // Idempotent
    assert.deepEqual(projectToolBatchForUpstream(projected), projected);
});

test('projectToolBatchForUpstream preserves hosted vcptools history when route owns managed FC or declares vcptools', () => {
    const messages = makeExpandedVcpChatHistory();
    const managedBody = {
        model: 'deepseek-flash',
        stream: true,
        tools: [{ type: 'function', function: { name: 'vcptools', parameters: { type: 'object' } } }],
        tool_choice: 'auto',
        messages
    };

    const projected = projectToolBatchForUpstream(managedBody);
    assert.equal(projected.messages.filter(m => m.role === 'tool').length, 3);
    assert.equal(projected.messages.filter(m => Array.isArray(m.tool_calls)).length, 2);
});

test('projectHostedFcHistoryForUpstream leaves third-party non-vcptools history untouched', () => {
    const body = {
        model: 'gpt-5',
        messages: [
            { role: 'user', content: 'check weather' },
            {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Shanghai"}' } }]
            },
            { role: 'tool', tool_call_id: 'c1', content: '{"temp":22}' },
            { role: 'user', content: 'thanks' }
        ]
    };
    const projected = projectHostedFcHistoryForUpstream(body, { ownsNativeVcpTools: false });
    assert.strictEqual(projected, body);
});

test('projectHostedFcHistoryForUpstream retains non-placeholder tool outputs and handles orphan placeholders', () => {
    const body = {
        model: 'agy-gemini-4-neon-xhigh',
        messages: [
            { role: 'user', content: 'run' },
            {
                role: 'assistant',
                content: [{ type: 'text', text: 'check image' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }],
                tool_calls: [makeHostedCall('call_real', { tool_name: 'Demo', command: 'Run' })]
            },
            { role: 'tool', tool_call_id: 'call_real', content: 'ACTUAL_UNDUPLICATED_OUTPUT' },
            { role: 'tool', tool_call_id: 'orphan_id', content: HOSTED_SUMMARY_PLACEHOLDER },
            { role: 'user', content: 'next question' }
        ]
    };
    const projected = projectHostedFcHistoryForUpstream(body, { ownsNativeVcpTools: false });
    assert.equal(projected.messages.some(m => m.role === 'tool' || m.tool_calls), false);
    assert.ok(Array.isArray(projected.messages[1].content));
    assert.equal(projected.messages[1].content.at(-1).text.includes('Demo'), true);
    assert.equal(projected.messages[2].role, 'user');
    assert.match(projected.messages[2].content, /ACTUAL_UNDUPLICATED_OUTPUT/);
    assert.equal(projected.messages[3].role, 'user');
    assert.match(projected.messages[3].content, /原始结果保留上下文摘要/);
});

test('real antigravity-bridge mapRequest rejects unprojected hosted FC history and accepts projected AGY payload', async t => {
    const bridgeRequestPath = 'C:\\VCP\\ForgeProjects\\antigravity-bridge\\src\\request.mjs';
    if (!fs.existsSync(bridgeRequestPath)) {
        t.skip('antigravity-bridge request.mjs not present on this host');
        return;
    }
    const { mapRequest, parsePromptEnvelope, ENVELOPE_FORMAT } = await import(pathToFileURL(bridgeRequestPath).href);
    const rawBody = {
        model: 'agy-gemini-4-argon-high',
        stream: true,
        messages: makeExpandedVcpChatHistory()
    };

    // Baseline proof: raw VCPChat expanded hosted FC history MUST fail mapRequest with invalid_request
    assert.throws(
        () => mapRequest(rawBody, { model: 'gemini-4-argon-high', alias: 'agy-gemini-4-argon-high', allowNativeTools: true }),
        err => err?.code === 'invalid_request'
    );

    // Projected payload MUST pass mapRequest in both coexistence (allowNativeTools=true) and deny (false) modes
    const projected = projectToolBatchForUpstream(rawBody);
    for (const allowNativeTools of [true, false]) {
        const mapped = mapRequest(projected, {
            model: 'gemini-4-argon-high',
            alias: 'agy-gemini-4-argon-high',
            allowNativeTools
        });
        assert.equal(mapped.model, 'gemini-4-argon-high');
        assert.equal(mapped.responseModel, 'agy-gemini-4-argon-high');
        const envelope = typeof parsePromptEnvelope === 'function'
            ? parsePromptEnvelope(mapped.prompt)
            : JSON.parse(mapped.prompt);
        assert.equal(envelope.envelope, ENVELOPE_FORMAT || 'vcp-antigravity-v1');
        assert.equal(envelope.messages.some(m => m.role === 'tool'), false);
    }
});

test('OneRing _applyTailTagPlacement keeps tool replies contiguous immediately after assistant tool_calls', () => {
    const oneRing = require('../Plugin/OneRing/OneRing');
    const messages = [
        { role: 'user', content: '查一下\n[OneRing通知:GhettoGameArtist于2026-11-29 15:00:00发送于VCPChatSync]' },
        {
            role: 'assistant',
            content: '好的我查一下\n[OneRing通知:赞妮于2026-11-29 15:00:01发送于VCPChatSync]',
            tool_calls: [makeHostedCall('call_1', { tool_name: 'Demo' }), makeHostedCall('call_2', { tool_name: 'Other' })]
        },
        { role: 'tool', tool_call_id: 'call_1', content: HOSTED_SUMMARY_PLACEHOLDER },
        { role: 'tool', tool_call_id: 'call_2', content: HOSTED_SUMMARY_PLACEHOLDER },
        { role: 'user', content: formatToolResultBatch(['ok'], false) },
        { role: 'assistant', content: '查完了\n[OneRing通知:赞妮于2026-11-29 15:00:05发送于VCPChatSync]' }
    ];

    const out = oneRing._applyTailTagPlacement(messages, false);
    const assistantIdx = out.findIndex(m => m.role === 'assistant' && Array.isArray(m.tool_calls));
    assert.ok(assistantIdx >= 0);
    assert.equal(out[assistantIdx].content, '好的我查一下');
    assert.equal(out[assistantIdx + 1].role, 'tool');
    assert.equal(out[assistantIdx + 1].tool_call_id, 'call_1');
    assert.equal(out[assistantIdx + 2].role, 'tool');
    assert.equal(out[assistantIdx + 2].tool_call_id, 'call_2');
    assert.equal(out[assistantIdx + 3].role, 'user');
    assert.match(out[assistantIdx + 3].content, /\[系统提示:\]\[OneRing通知:上一条消息由赞妮于2026-11-29 15:00:01发送于VCPChatSync\]/);

    // Verify restoreWorkingViewToOriginalMessages does not split assistant(tool_calls) and tool replies
    const view = oneRing._buildOneRingWorkingView(messages);
    const dbInjected = { role: 'user', content: '跨端历史消息' };
    Object.defineProperty(dbInjected, '__oneRingInjectedFromDb', { value: true, enumerable: false, configurable: true });
    Object.defineProperty(dbInjected, '__oneRingWorkingKey', { value: 'z1', enumerable: false, configurable: true });
    const restored = oneRing._restoreWorkingViewToOriginalMessages(messages, [...view.workingMessages, dbInjected], view);
    const restoredAssistantIdx = restored.findIndex(m => m.role === 'assistant' && Array.isArray(m.tool_calls));
    assert.ok(restoredAssistantIdx >= 0);
    assert.equal(restored[restoredAssistantIdx + 1].role, 'tool');
    assert.equal(restored[restoredAssistantIdx + 2].role, 'tool');
    assert.equal(restored[restoredAssistantIdx + 3].content, '跨端历史消息');
});

test('non-allowlisted primary model still flattens hosted turns to strict {role, content} safe for AGY fallback', () => {
    const body = {
        model: 'custom-non-allowlisted',
        messages: [
            { role: 'user', content: 'hi' },
            {
                role: 'assistant',
                content: 'checking',
                reasoning_content: 'hidden-thought',
                tool_calls: [makeHostedCall('c1', { tool_name: 'Demo' })]
            },
            { role: 'tool', tool_call_id: 'c1', content: HOSTED_SUMMARY_PLACEHOLDER },
            { role: 'user', content: formatToolResultBatch(['ok'], false) },
            { role: 'user', content: 'next' }
        ]
    };
    const projected = projectToolBatchForUpstream(body);
    assert.equal(projected.messages.some(m => m.role === 'tool' || m.tool_calls), false);
    assert.equal(Object.hasOwn(projected.messages[1], 'reasoning_content'), false);
    assert.deepEqual(Object.keys(projected.messages[1]).sort(), ['content', 'role']);
});

test('isHostedVcptoolsChunk matches only display-only hosted vcptools chunks', () => {
    assert.equal(isHostedVcptoolsChunk({
        object: 'chat.completion.chunk',
        model: 'deepseek-flash',
        choices: [{
            index: 0,
            delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'vcptools', arguments: '{"tool_name":"Demo"}' } }] },
            finish_reason: null
        }]
    }), true);

    // Must not match when finish_reason is set, content/reasoning present, or non-vcptools function
    assert.equal(isHostedVcptoolsChunk({
        choices: [{
            index: 0,
            delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'vcptools', arguments: '{}' } }] },
            finish_reason: 'tool_calls'
        }]
    }), false);
    assert.equal(isHostedVcptoolsChunk({
        choices: [{
            index: 0,
            delta: { content: 'hello', tool_calls: [{ index: 0, id: 'c1', function: { name: 'vcptools', arguments: '{}' } }] },
            finish_reason: null
        }]
    }), false);
    assert.equal(isHostedVcptoolsChunk({
        choices: [{
            index: 0,
            delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'lookup', arguments: '{}' } }] },
            finish_reason: null
        }]
    }), false);
});

test('protocolBridge /v1/responses stream filters hosted vcptools display frames while preserving usage, reasoning, text and client-owned tools', async t => {
    const received = [];
    const upstream = http.createServer((req, res) => {
        if (req.url !== '/v1/chat/completions') return res.end();
        let raw = '';
        req.setEncoding('utf8');
        req.on('data', chunk => { raw += chunk; });
        req.on('end', () => {
            const parsed = JSON.parse(raw);
            received.push(parsed);
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            // Simulate VCP_FC_FORWARD_TO_CLIENT=true display chunk followed by reasoning, prose and usage
            res.write(`data: ${JSON.stringify({
                object: 'chat.completion.chunk',
                model: 'deepseek-flash',
                choices: [{
                    index: 0,
                    delta: {
                        tool_calls: [{
                            index: 0,
                            id: 'call_hosted_1',
                            type: 'function',
                            function: { name: 'vcptools', arguments: '{"tool_name":"SciCalculator","expression":"6*7"}' }
                        }]
                    },
                    finish_reason: null
                }],
                usage: { prompt_tokens: 11, completion_tokens: 22, total_tokens: 33 }
            })}\n\n`);
            res.write(`data: ${JSON.stringify({
                object: 'chat.completion.chunk',
                model: 'deepseek-flash',
                choices: [{ index: 0, delta: { reasoning_content: 'thinking...' }, finish_reason: null }]
            })}\n\n`);
            res.write(`data: ${JSON.stringify({
                object: 'chat.completion.chunk',
                model: 'deepseek-flash',
                choices: [{ index: 0, delta: { content: 'Answer is 42.' }, finish_reason: 'stop' }]
            })}\n\n`);
            res.end('data: [DONE]\n\n');
        });
    });

    const upstreamInfo = await listen(upstream);
    const previousPort = process.env.PORT;
    process.env.PORT = String(upstreamInfo.port);
    delete require.cache[require.resolve('../routes/protocolBridge')];
    const app = express();
    app.use(express.json());
    app.use(require('../routes/protocolBridge'));
    const bridgeInfo = await listen(http.createServer(app));

    t.after(async () => {
        if (previousPort === undefined) delete process.env.PORT;
        else process.env.PORT = previousPort;
        await close(bridgeInfo.server);
        await close(upstreamInfo.server);
    });

    // 1. Default managed route (no client tools): hosted vcptools display frame MUST be filtered
    const filteredResp = await fetch(`http://127.0.0.1:${bridgeInfo.port}/v1/responses`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({ model: 'deepseek-flash', messageId: 'pb-hosted-1', stream: true, input: '6*7' })
    });
    assert.equal(filteredResp.status, 200);
    const filteredEvents = parseSseEvents(await filteredResp.text());
    assert.equal(filteredEvents.some(e => e.event === 'response.function_call_arguments.delta'), false);
    const filteredCompleted = filteredEvents.find(e => e.event === 'response.completed')?.data?.response;
    assert.ok(filteredCompleted);
    assert.equal(filteredCompleted.output.some(item => item.type === 'function_call'), false);
    assert.equal(filteredCompleted.output_text, 'Answer is 42.');
    assert.equal(filteredCompleted.usage.total_tokens, 33);

    // 2. Explicit opt-out header x-vcp-filter-hosted-vcptools: false preserves the frame
    const optOutResp = await fetch(`http://127.0.0.1:${bridgeInfo.port}/v1/responses`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
            'x-vcp-filter-hosted-vcptools': 'false'
        },
        body: JSON.stringify({ model: 'deepseek-flash', messageId: 'pb-hosted-2', stream: true, input: '6*7' })
    });
    assert.equal(optOutResp.status, 200);
    const optOutEvents = parseSseEvents(await optOutResp.text());
    assert.equal(optOutEvents.some(e => e.event === 'response.function_call_arguments.delta'), true);
    const optOutCompleted = optOutEvents.find(e => e.event === 'response.completed')?.data?.response;
    assert.equal(optOutCompleted.output.some(item => item.type === 'function_call' && item.name === 'vcptools'), true);

    // 3. Client-owned tools (even named vcptools) MUST NOT be filtered
    const clientToolResp = await fetch(`http://127.0.0.1:${bridgeInfo.port}/v1/responses`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({
            model: 'deepseek-flash',
            messageId: 'pb-hosted-3',
            stream: true,
            input: '6*7',
            tools: [{ type: 'function', name: 'vcptools', parameters: { type: 'object', properties: {} } }]
        })
    });
    assert.equal(clientToolResp.status, 200);
    const clientToolEvents = parseSseEvents(await clientToolResp.text());
    assert.equal(clientToolEvents.some(e => e.event === 'response.function_call_arguments.delta'), true);
    const clientToolCompleted = clientToolEvents.find(e => e.event === 'response.completed')?.data?.response;
    assert.equal(clientToolCompleted.output.some(item => item.type === 'function_call' && item.name === 'vcptools'), true);
});