'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const StreamHandler = require('../modules/handlers/streamHandler');
const NonStreamHandler = require('../modules/handlers/nonStreamHandler');
const Parser = require('../modules/vcpLoop/toolCallParser');
const { inspectModelOutput } = require('../modules/vcpLoop/modelOutputGuard');
const { strictFields, inspectBatch } = require('../modules/vcpLoop/strictToolFields');
const { inspectFieldBoundaryTurn, STATUS, NOTICE } = require('../modules/vcpLoop/fieldBoundaryDispatch');

const OPEN = '<<<' + '[TOOL_REQUEST]>>>';
const CLOSE = '<<<' + '[END_TOOL_REQUEST]>>>';
const field = (k, v, esc = false) =>
  `${k}:\u300c\u59cb${esc ? 'ESCAPE' : ''}\u300d${v}\u300c\u672b${esc ? 'ESCAPE' : ''}\u300d`;

const maid = field('maid', 'OfflineOnly');
const tool = field('tool_name', 'NeverDispatchProbe');
const value = String.raw`C:\new\note.txt` + '\n' + JSON.stringify({ a: '1\n2', lit: 'x\\ny' });
const payload = field('content', value);
const cleanBody = [maid, tool, payload].join(',\n');
const wrap = (body, pre = '\n', post = '\n') => `${OPEN}${pre}${body}${post}${CLOSE}`;
const runGuard = text => {
  const g = inspectModelOutput(text);
  assert.equal(g.halt, null);
  return inspectFieldBoundaryTurn(g.executionText);
};

test('clean real newlines stay on legacy path without corrections', () => {
  const res = runGuard(wrap(cleanBody));
  assert.equal(res.kind, 'legacy');
});

for (const [label, text, expectedCorrections] of [
  ['between fields literal \\n', wrap([maid, tool, payload].join(',\\n')), 2],
  ['between fields literal \\r\\n', wrap([maid, tool, payload].join(',\\r\\n')), 2],
  ['leading literal \\n only', wrap(cleanBody, '\\n', '\n'), 1],
  ['leading literal \\r\\n only', wrap(cleanBody, '\\r\\n', '\n'), 1],
  ['trailing literal \\n without comma only', wrap(cleanBody, '\n', '\\n'), 1],
  ['trailing literal \\r\\n without comma only', wrap(cleanBody, '\n', '\\r\\n'), 1],
  ['leading + between + trailing literal \\n (observed 2026-12-03 AGY shape)', wrap([maid, tool, payload].join(',\\n'), '\\n', '\\n'), 4],
  ['between + trailing literal \\n (observed 2026-11-29 / 12-04 AGY shape)', wrap([maid, tool, payload].join(',\\n'), '\n', '\\n'), 3],
  ['no-comma between + trailing literal \\n (observed 2026-12-02 AGY shape)', wrap([maid, tool, payload].join('\\n'), '\n', '\\n'), 3],
  ['leading + trailing with horizontal spaces', wrap(`\\n  ${maid},\\n  ${tool},\\n  ${payload}\\n  `, '', ''), 4],
]) {
  test(`repairs unambiguous boundary: ${label}`, () => {
    const res = runGuard(text);
    assert.equal(res.kind, 'repaired');
    assert.equal(res.corrections, expectedCorrections);
    assert.deepEqual(res.calls, [Parser.parseBlock(cleanBody)]);
    assert.equal(res.calls[0].args.content, value);
  });
}

test('literal \\n or \\r\\n solely inside field values stays on legacy path untouched', () => {
  const body = [
    maid,
    tool,
    field('filePath', String.raw`C:\new\report\name.txt`),
    field('script', 'const a = "line1\\nline2\\r\\n";\nconsole.log(a);', true),
  ].join(',\n');
  const res = runGuard(wrap(body));
  assert.equal(res.kind, 'legacy');
  const parsed = Parser.parse(wrap(body));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].args.filePath, String.raw`C:\new\report\name.txt`);
  assert.equal(parsed[0].args.script, 'const a = "line1\\nline2\\r\\n";\nconsole.log(a);');
});

for (const [label, badText] of [
  ['trailing comma + literal \\n (possible truncation)', wrap(`${tool},\\n`)],
  ['trailing comma + literal \\r\\n (possible truncation)', wrap(`${tool},\\r\\n`)],
  ['double literal \\n at head', wrap(cleanBody, '\\n\\n', '\n')],
  ['double literal \\n at tail', wrap(cleanBody, '\n', '\\n\\n')],
  ['double literal \\n between fields', wrap(`${maid},\\n\\n${tool}`)],
  ['double-escaped \\\\n between fields', wrap(`${maid},\\\\n${tool}`)],
  ['double-escaped \\\\r\\\\n between fields', wrap(`${maid},\\\\r\\\\n${tool}`)],
  ['real CRLF stacked before literal \\n at head', wrap(cleanBody, '\r\n\\n', '\n')],
  ['literal \\n stacked before real CRLF at head', wrap(cleanBody, '\\n\r\n', '\n')],
  ['real CRLF stacked before literal \\n between fields', wrap(`${maid},\r\n\\n${tool}`)],
  ['literal \\n stacked before real CRLF between fields', wrap(`${maid},\\n\r\n${tool}`)],
  ['real CRLF stacked before literal \\n at tail', wrap(cleanBody, '\n', '\r\n\\n')],
  ['literal \\n stacked before real CRLF at tail', wrap(cleanBody, '\n', '\\n\r\n')],
  ['leading literal \\n only with empty body', wrap('', '\\n', '')],
  ['repeated key with trailing literal \\n', wrap(`${tool},\\n${payload},\\n${payload}`, '\n', '\\n')],
  ['unparsed prose leaked into block', wrap(`${maid},\\n${tool},\nWait — STOP!`)],
  ['unknown \\t separator', wrap(`${tool},\\t${payload}`)],
  ['unclosed trailing block after valid block', `${wrap(cleanBody)}\n${OPEN}\\n${tool}`],
]) {
  test(`rejects whole batch fail-closed: ${label}`, () => {
    const mixed = label.includes('unclosed') ? badText : `${wrap(cleanBody)}\n${badText}`;
    const res = runGuard(mixed);
    assert.equal(res.kind, 'invalid');
    assert.equal(res.status.code, STATUS);
  });
}

test('non-executable markdown fences, inline code, blockquotes and reasoning remain untouched', () => {
  const damaged = wrap([maid, tool, payload].join(',\\n'), '\\n', '\\n');
  for (const doc of [
    '```text\n' + damaged + '\n```',
    '`' + OPEN + '\\n' + tool + '\\n' + CLOSE + '`',
    damaged.split('\n').map(l => '> ' + l).join('\n'),
    '<think>\n' + damaged + '\n</think>',
    '[[' + 'Flowlock::NextPrompt]]\n' + damaged + '\n[[/' + 'Flowlock::NextPrompt]]',
  ]) {
    const res = runGuard(doc);
    assert.equal(res.kind, 'legacy');
    assert.deepEqual(Parser.parse(inspectModelOutput(doc).executionText), []);
  }
});

test('limits remain fail-closed', () => {
  assert.equal(strictFields('x'.repeat(1024 * 1024 + 1)), null);
  assert.equal(inspectBatch(Array(65).fill(cleanBody)).status, 'reject');
});

function makeUpstreamResponse(text, stream) {
  if (!stream) {
    const raw = Buffer.from(JSON.stringify({
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    }));
    return { ok: true, status: 200, body: null, arrayBuffer: async () => raw };
  }
  const frames = [...String(text)].map(ch =>
    'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: ch }, finish_reason: null }] }) + '\n\n'
  );
  frames.push('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n', 'data: [DONE]\n\n');
  return { ok: true, status: 200, body: Readable.from(frames.map(f => Buffer.from(f))) };
}

async function runHandlerOffline(stream, outputs) {
  const executed = [], fetched = [], chunks = [];
  const res = {
    writableEnded: false, destroyed: false, ends: 0, sent: null,
    setHeader() {},
    write(chunk, cb) { chunks.push(String(chunk)); cb?.(); return true; },
    end() { this.ends++; this.writableEnded = true; },
    send(buf) { this.sent = JSON.parse(buf.toString()); this.end(); },
  };
  const record = { success: true, raw: 'OFFLINE_OK', content: [{ type: 'text', text: 'OFFLINE_OK' }] };
  const ctx = {
    originalBody: { model: 'offline', messages: [{ role: 'user', content: 'fixture' }], stream },
    ToolCallParser: Parser,
    toolExecutor: {
      expandCalls: async cs => cs,
      executeAll: async cs => { executed.push(...cs); return cs.map(() => record); },
      execute: async c => { executed.push(c); return record; },
    },
    isToolResultError: () => false,
    pluginManager: { messagePreprocessors: new Map() },
    abortController: new AbortController(),
    apiUrl: 'http://offline.invalid', apiKey: 'offline',
    maxVCPLoopNonStream: 4, maxVCPLoopStream: 4,
    apiRetries: 1, apiRetryDelay: 0,
    RAGMemoRefresh: false, SHOW_VCP_OUTPUT: true, enableRoleDivider: false,
    fetchWithRetry: async (_u, init) => {
      fetched.push(JSON.parse(init.body));
      assert.ok(fetched.length < outputs.length, 'unexpected continuation');
      return makeUpstreamResponse(outputs[fetched.length], stream);
    },
  };
  const result = await new (stream ? StreamHandler : NonStreamHandler)(ctx)
    .handle({ headers: {} }, res, makeUpstreamResponse(outputs[0], stream));
  const wire = chunks.join('').split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trim());
  const events = wire.filter(l => l && l !== '[DONE]').map(JSON.parse);
  const status = stream ? events.find(e => e.vcp_status)?.vcp_status : res.sent?.vcp_status;
  const visible = stream ? events.map(e => e.choices?.[0]?.delta?.content ?? '').join('') : res.sent?.choices?.[0]?.message?.content;
  assert.equal(res.ends, 1);
  if (stream) assert.equal(wire.filter(x => x === '[DONE]').length, 1);
  return { executed, fetched, result, status, visible };
}

for (const stream of [false, true]) {
  const mode = stream ? 'streamHandler' : 'nonStreamHandler';
  test(`${mode}: repairs leading + between + trailing literal \\\\n and executes once`, async () => {
    const damaged = wrap([maid, tool, payload].join(',\\n'), '\\n', '\\n');
    const out = await runHandlerOffline(stream, [damaged, 'FINAL_DONE']);
    assert.equal(out.result.completed, true);
    assert.equal(out.executed.length, 1);
    assert.equal(out.executed[0].name, 'NeverDispatchProbe');
    assert.equal(out.executed[0].args.content, value);
    assert.equal(out.fetched.length, 1);
    assert.ok(out.fetched[0].messages.some(m => m.role === 'assistant' && m.content === damaged));
    assert.ok(out.visible.includes('FINAL_DONE'));
    assert.equal(out.status, undefined);
  });

  test(`${mode}: stacked real CRLF + literal \\\\n at head/tail rejects whole batch with zero dispatch`, async () => {
    const mixed = `${wrap(cleanBody)}\n${wrap(cleanBody, '\r\n\\n', '\n')}`;
    const out = await runHandlerOffline(stream, [mixed]);
    assert.equal(out.result.completed, false);
    assert.equal(out.executed.length, 0);
    assert.equal(out.fetched.length, 0);
    assert.equal(out.status?.code, STATUS);
    assert.ok(out.visible.includes(NOTICE.trim()));
  });
}