'use strict';

const test = require('node:test');
const a = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const { handleCommand: run } = require('./KimiDatasource');
const { loadCpaCredential: load } = require('./client');
const { enforceOos } = require('./guards');

const A = 'mock-secret-a', B = 'mock-secret-b', R = 'mock-secret-r';
const doc = { source: 'cls' }, call = { ...doc, api_name: 'quote' };
const item = text => ({ type: 'text', text });
const ok = { is_success: true, result: { assistant: [], user: [item('user text')] } };
const quota = (x = .12, y = .03) => [200, { usages: {
  limit_5h: { used_ratio: x, reset_time: '2026-12-09T18:42:54Z' },
  limit_7d: { used_ratio: y },
} }];
const clean = r => a.doesNotMatch(JSON.stringify(r), /mock-secret|stray-secret|access_token|refresh_token|Bearer\s/i);
function text(r) { clean(r); a.equal(r.status, 'success'); return r.result.content[0].text; }
function error(r, re) { clean(r); a.equal(r.status, 'error'); a.match(r.error, re); }

function fixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'vcp-kimi-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'kimi-a.json');
  const env = { KIMI_CPA_AUTH_DIR: dir, KIMI_CPA_AUTH_FILE: '' };
  const put = (name = 'kimi-a.json', token = A, extra) => fs.writeFileSync(join(dir, name), JSON.stringify({
    access_token: token, refresh_token: R, base_url: 'https://kimi.invalid/coding///', device_id: 'édev\nice', ...extra,
  }));
  put();
  return { dir, file, env, put };
}

function mock(...steps) {
  const seen = [];
  const fetch = async (url, init) => {
    const step = steps[seen.push(init) - 1];
    a.equal(url, 'https://kimi.invalid/coding/v1/' + (init.method === 'GET' ? 'usages' : 'tools'));
    if (step instanceof Error) throw step;
    const [status, body] = typeof step === 'function' ? step() : step ?? [500];
    return new Response(JSON.stringify(body), { status });
  };
  return { seen, fetch };
}

test('credential rank, exclusions and redaction', async t => {
  const { dir, file, env, put } = fixture(t);
  put('kimi-b.json', B);
  fs.utimesSync(file, 100, 100);
  a.equal(load(env).token, B);
  put(undefined, A, { last_refresh: '2090-01-01' });
  put('kimi-off.json', B, { disabled: true, last_refresh: '2099-01-01' });
  put('kimi-off.lock.json', B, { last_refresh: '2099-01-01' });
  a.equal(load(env).token, A);
  const leak = `${A}; ${R}; Bearer stray-secret; "refresh_token":"stray-secret"`;
  const m = mock([200, `doc ${leak}`], [200, { is_success: false, error: `denied ${leak}` }]);
  for (const name of ['absent.json', 'kimi-off.json']) {
    error(await run(doc, { ...env, KIMI_CPA_AUTH_FILE: join(dir, name) }, m.fetch), /CPA/);
  }
  a.equal(m.seen.length, 0);
  a.match(text(await run(doc, env, m.fetch)), /^doc/);
  error(await run(doc, env, m.fetch), /^denied/);
});

test('401: rotate once, unchanged and repeated failures stop', async t => {
  const { env, put } = fixture(t);
  for (const [rotate, status] of [[true, 200], [false, 401], [true, 401]]) {
    put();
    const m = mock(quota(), () => {
      if (rotate) put(undefined, B);
      return [401];
    }, quota(), [status, ok]);
    const r = await run(call, env, m.fetch);
    if (status === 200) a.match(text(r), /user text/);
    else error(r, /HTTP 401/);
    a.deepEqual(m.seen.map(i => i.method), rotate ? ['GET', 'POST', 'GET', 'POST'] : ['GET', 'POST']);
    a.deepEqual(m.seen.map(i => i.headers.Authorization), (rotate ? [A, A, B, B] : [A, A]).map(s => `Bearer ${s}`));
  }
});

test('budget fail closed', async t => {
  const { env } = fixture(t);
  for (const [step, source = 'cls'] of [
    [quota(.65, 0)], [quota(0, .75)], [[503]], [[200, {}]], [quota('0.1', 0)], [new Error()],
    [quota(.45, 0), 'finance_research'], [quota(0, .60), 'finance_research'],
  ]) {
    const m = mock(step);
    error(await run({ ...call, source }, env, m.fetch), /BUDGET_GATE_BLOCKED/);
    a.deepEqual(m.seen.map(i => i.method), ['GET']);
  }
  const u = text(await run({ command: 'check_usage' }, env, mock(quota(.46)).fetch));
  a.match(u, /46\.00%.*54\.00%.*2026-12-10 02:42:54/);
  a.match(u, /finance_research：BUDGET_GATE_BLOCKED/);
});

test('OOS forms, boundaries and off switch', async t => {
  const { env } = fixture(t), m = mock();
  const ts = Date.parse('2023-12-31T16:00:00Z');
  for (const params of [
    { n: [{ d: '2024-01-01T00:00:01+08:00' }] }, { 20251231: true }, { d: 20240331 },
    { startdate: 20231201, enddate: 20260101 }, { begin_date: '2023-12-31' },
    { start: ts / 1000 }, { timestamp: String(ts) }, { publish_date_from: '2023-06-01' },
    { query: '年报2024' }, { title: '2025年报' },
  ]) {
    error(await run({ ...call, params }, env, m.fetch), /OOS_GUARD_BLOCKED/);
    enforceOos(params, { KIMI_OOS_GUARD_ENABLED: 'false' });
  }
  enforceOos({ d: ['2023-12-31', 20231231, '2026-12-09', '600519.SH', '300750.SZ', 1, 100],
    start_date: '2023-01-01', end_date: '2023-12-31', publish_date_from: '2026-11-01' });
  a.equal(m.seen.length, 0);
});

test('source allowlist and opt-in', async t => {
  const { env } = fixture(t), m = mock([200, 'Wind doc']);
  for (const source of ['wind', 'dongcai', 'unknown']) error(await run({ source }, env, m.fetch), /SOURCE_NOT_ALLOWED/);
  a.equal(m.seen.length, 0);
  a.equal(text(await run({ source: 'wind' }, { ...env, KIMI_ALLOWED_SOURCES: 'wind' }, m.fetch)), 'Wind doc');
});

test('strict success, channels and documentation forms', async t => {
  const { env } = fixture(t);
  const m = mock(quota(), [200, { is_success: false, error: { assistant: [item('API_CALL_ERROR - daily quota')] } }],
    quota(), [200, { error: 'missing flag' }], quota(), [200, ok],
    quota(), [200, { ...ok, result: { ...ok.result, assistant: [item('assistant')] } }],
    [200, '# string'], [200, { is_success: true, result: '# object' }], [200, { is_success: false, error: 'doc denied' }]);
  for (const re of [/^API_CALL_ERROR - daily quota$/, /^missing flag$/]) error(await run(call, env, m.fetch), re);
  a.match(text(await run(call, env, m.fetch)), /^user text/);
  const dedup = text(await run(call, env, m.fetch));
  a.match(dedup, /^assistant\n/);
  a.doesNotMatch(dedup, /user text/);
  for (const s of ['# string', '# object']) a.equal(text(await run(doc, env, m.fetch)), s);
  error(await run(doc, env, m.fetch), /^doc denied$/);
});

test('virtual paths, inline CSV, no host writes', async t => {
  const { dir, file, env } = fixture(t);
  const sink = join(dir, 'never.csv');
  const before = fs.readFileSync(file);
  const m = mock(quota(), [200, { ...ok, files: [
    { encoding: 'base64', content: 'encoded' },
    { mime: 'application/octet-stream', content: 'binary' },
    { path: sink, content: 'a,b\n1,2\n'.padEnd(1989, ',') + A + ',z'.repeat(1000) },
  ] }]);
  const params = { file_path: sink, n: { filepath: ['../x', 'C:\\private'] } };
  const out = text(await run({ ...call, params }, { ...env, KIMI_MAX_OUTPUT_CHARS: '2100' }, m.fetch));
  a.match(out, /a,b\n1,2[\s\S]*已截断[\s\S]*来源/);
  a.doesNotMatch(out, /encoded|binary|never\.csv|mock-/);
  a.ok(out.length <= 2100 && !fs.existsSync(sink));
  a.deepEqual(fs.readFileSync(file), before);
  const p = '/tmp/vcp_kimi_out';
  a.deepEqual(JSON.parse(m.seen[1].body).params.params, {
    file_path: p + '.csv', n: { filepath: [p + '_1.csv', p + '_2.csv'] },
  });
});

test('real stdio: one JSON line and exit zero', t => {
  const { dir } = fixture(t);
  for (const [input, status] of [['{}', 'success'], ['{bad', 'error']]) {
    const c = spawnSync(process.execPath, [join(__dirname, 'KimiDatasource.js')], {
      input, cwd: dir, encoding: 'utf8', timeout: 5000,
      env: { SystemRoot: process.env.SystemRoot || '', KIMI_CPA_AUTH_FILE: join(dir, 'absent.json') },
    });
    a.ifError(c.error);
    a.equal(c.status, 0);
    a.equal(c.stderr, '');
    a.equal(c.stdout.trimEnd().split('\n').length, 1);
    const r = JSON.parse(c.stdout);
    a.equal(r.status, status);
    clean(r);
  }
});