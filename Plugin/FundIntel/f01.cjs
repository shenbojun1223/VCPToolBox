'use strict';

/**
 * F02-R2 / F01-LHB-1 restricted business adapter (Todo #2).
 *
 * Minimal CommonJS wrapper around the unchanged F01 research CLI:
 *   python: C:\VCP\ForgeProjects\vcp-research-v0.2\stage1\.venv\Scripts\python.exe
 *   cli   : C:\VCP\ForgeProjects\vcp-research-radar\f01\f01_cli.py
 *
 * Rules: no writes, no ledger, no implicit network, no retries, no source
 * switching, fixed argv only, shell:false, strict request shape.
 */

const { execFile } = require('node:child_process');

const PYTHON = 'C:\\VCP\\ForgeProjects\\vcp-research-v0.2\\stage1\\.venv\\Scripts\\python.exe';
const CLI = 'C:\\VCP\\ForgeProjects\\vcp-research-radar\\f01\\f01_cli.py';

const VERSION = 'F01-LHB-1';
const NOTICE = 'RESEARCH_OBSERVATION_ONLY_NOT_TRADING';
const FIRST_DAY = '2026-12-14';
const CST_OFFSET_MS = 8 * 3_600_000;
const CLOSE_GUARD = '15:05:00';
const DEFAULT_TIMEOUT_MS = 90_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_BUFFER = 8 * 1024 * 1024;
const ENDPOINT = 'https://datacenter-web.eastmoney.com/api/data/v1/get';

const MODES = Object.freeze({
  F01Preflight: Object.freeze({ mode: 'LOCAL_PREFLIGHT', fetch: false, detail: false, requests: 0 }),
  F01Org: Object.freeze({ mode: 'ORG_SUMMARY', fetch: true, detail: false, requests: 1 }),
  F01Detail: Object.freeze({ mode: 'SEAT_DETAIL', fetch: true, detail: true, requests: 3 }),
});

const REQUIRED_SOURCES = Object.freeze({
  LOCAL_PREFLIGHT: Object.freeze(['P2']),
  ORG_SUMMARY: Object.freeze(['P2', 'ORG']),
  SEAT_DETAIL: Object.freeze(['P2', 'ORG', 'BUY', 'SELL']),
});

const REPORTS = Object.freeze({
  ORG: 'RPT_ORGANIZATION_TRADE_DETAILS',
  BUY: 'RPT_BILLBOARD_DAILYDETAILSBUY',
  SELL: 'RPT_BILLBOARD_DAILYDETAILSSELL',
});

const FETCH_FIELDS = Object.freeze({
  ORG: Object.freeze(['TRADE_DATE', 'SECURITY_CODE', 'SECURITY_NAME_ABBR', 'BUY_AMT', 'SELL_AMT', 'NET_BUY_AMT', 'EXPLANATION']),
  BUY: Object.freeze(['TRADE_DATE', 'SECURITY_CODE', 'OPERATEDEPT_NAME', 'EXPLANATION', 'BUY', 'SELL', 'NET']),
  SELL: Object.freeze(['TRADE_DATE', 'SECURITY_CODE', 'OPERATEDEPT_NAME', 'EXPLANATION', 'BUY', 'SELL', 'NET']),
});

const P2_FIELDS = Object.freeze(['代码', '名称', '上榜日', '上榜原因', '龙虎榜买入额', '龙虎榜卖出额', '龙虎榜净买额']);

const DAY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const CODE = /^(?:000|001|002|003|300|301|600|601|603|605|688)[0-9]{3}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const ISSUE_CODE = /^[A-Z][A-Z0-9_]{0,47}$/;
const REF = /^(?:P2|ORG|BUY|SELL):[1-9][0-9]{0,9}$/;
const NUMBER = /^-?[0-9]{1,20}(?:\.[0-9]{1,24})?$/;
const CST_STAMP = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?\+08:00$/;
const P2_REF = /^P2:[1-9][0-9]{0,9}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const SOURCE_STATES = Object.freeze(['NOT_REQUESTED', 'ERROR', 'EMPTY', 'NO_MATCH', 'QUARANTINED', 'PRESENT']);
const WINDOWS = Object.freeze(['D1', 'D3', 'UNKNOWN']);
const STATUSES = Object.freeze(['VERIFIED', 'ORG_ONLY', 'REVIEW']);

class F01Error extends Error {
  constructor(state) {
    super(state);
    this.state = state;
  }
}
const reject = (state) => { throw new F01Error(state); };

function isPlain(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function ownValue(obj, key, state) {
  const d = Object.getOwnPropertyDescriptor(obj, key);
  if (!d || !Object.hasOwn(d, 'value')) reject(state);
  return d.value;
}

function exactKeys(obj, keys, state) {
  const own = Reflect.ownKeys(obj);
  if (own.length !== keys.length || keys.some((k) => !own.includes(k))) reject(state);
  for (const k of keys) ownValue(obj, k, state);
}

function list(value, min, max, state) {
  if (!Array.isArray(value) || value.length < min || value.length > max) reject(state);
  if (Reflect.ownKeys(value).length !== value.length + 1) reject(state);
  const out = [];
  for (let i = 0; i < value.length; i += 1) {
    const d = Object.getOwnPropertyDescriptor(value, i);
    if (!d || !Object.hasOwn(d, 'value')) reject(state);
    out.push(d.value);
  }
  return out;
}

function str(value, max, state) {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || CONTROL.test(value)) reject(state);
  return value;
}

function issueList(value, max, state) {
  const arr = list(value, 0, max, state);
  for (const item of arr) {
    if (typeof item !== 'string' || !ISSUE_CODE.test(item)) reject(state);
  }
  return arr;
}

function refList(value, min, max, state, re = REF) {
  const arr = list(value, min, max, state);
  for (const item of arr) {
    if (typeof item !== 'string' || !re.test(item)) reject(state);
  }
  return arr;
}

function cstStamp(value, state = 'F01_REPORT_MISMATCH') {
  if (typeof value !== 'string' || !CST_STAMP.test(value) || !Number.isFinite(Date.parse(value))) reject(state);
  return value;
}

function normalizeRequest(req) {
  if (!isPlain(req)) reject('INVALID_REQUEST');
  exactKeys(req, ['command', 'day', 'codes'], 'INVALID_REQUEST');
  const command = req.command;
  if (typeof command !== 'string' || !Object.hasOwn(MODES, command)) reject('UNKNOWN_COMMAND');
  const day = req.day;
  if (typeof day !== 'string' || !DAY.test(day)) reject('INVALID_DAY');
  return { day, rawCodes: req.codes, spec: MODES[command] };
}

function checkDay(day, nowMs) {
  if (typeof day !== 'string' || !DAY.test(day)) reject('INVALID_DAY');
  const ms = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== day) reject('INVALID_DAY');
  if (day < FIRST_DAY) reject('DATE_OUTSIDE_ALLOWED_RANGE');
  const local = new Date(nowMs + CST_OFFSET_MS).toISOString();
  const today = local.slice(0, 10);
  if (day > today) reject('FUTURE_DAY');
  if (day === today && local.slice(11, 19) <= CLOSE_GUARD) reject('NOT_AFTER_CLOSE_GUARD');
}

function normalizeCodes(rawCodes, spec) {
  const codes = list(rawCodes, 1, 30, 'INVALID_CODE_COUNT');
  for (const code of codes) {
    // 'ALL' and any non whitelisted prefix/number fail CODE and are rejected.
    if (typeof code !== 'string' || !CODE.test(code) || code === '000000') reject('INVALID_CODE');
  }
  if (new Set(codes).size !== codes.length) reject('DUPLICATE_CODE');
  if (spec.detail && codes.length > 5) reject('DETAIL_REQUIRES_EXPLICIT_FETCH_AND_MAX_FIVE');
  return codes;
}

function buildArgs(day, codes, spec) {
  const args = ['-X', 'utf8', '-B', '-s', CLI, '--day', day, '--codes', ...codes];
  if (spec.fetch) args.push('--fetch-em');
  if (spec.detail) args.push('--detail');
  args.push('--format', 'json');
  return Object.freeze(args);
}

function execRunner(invocation) {
  const { file, args, timeoutMs, maxBuffer } = invocation;
  return new Promise((resolve) => {
    execFile(file, args, {
      shell: false,
      windowsHide: true,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer,
      killSignal: 'SIGKILL',
    }, (error, stdout, stderr) => {
      if (!error) {
        resolve({
          code: 0,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
          timedOut: false,
        });
        return;
      }
      resolve({
        code: typeof error.code === 'number' ? error.code : null,
        stdout: typeof stdout === 'string' ? stdout : '',
        stderr: typeof stderr === 'string' ? stderr : '',
        timedOut: Boolean(error.killed),
      });
    });
  });
}

async function runCli(runner, args, timeoutMs) {
  let raw;
  try {
    raw = await runner(Object.freeze({ file: PYTHON, args, timeoutMs, maxBuffer: MAX_BUFFER }));
  } catch {
    reject('F01_EXEC_ERROR');
  }
  if (!isPlain(raw)) reject('F01_EXEC_ERROR');
  if (raw.timedOut === true) reject('F01_TIMEOUT');
  const stdout = raw.stdout;
  const stderr = raw.stderr;
  const code = raw.code;
  if (typeof stdout !== 'string' || typeof stderr !== 'string') reject('F01_EXEC_ERROR');
  if (!Number.isInteger(code) || code < 0 || code > 255) reject('F01_EXEC_ERROR');
  return { code, stdout, stderr };
}

function triple(value, state) {
  if (value === null) return null;
  if (!isPlain(value)) reject(state);
  const buy = ownValue(value, 'buy_fen', state);
  const sell = ownValue(value, 'sell_fen', state);
  const net = ownValue(value, 'net_fen', state);
  if (![buy, sell, net].every((n) => Number.isSafeInteger(n))) reject(state);
  if (buy < 0 || sell < 0 || buy - sell !== net) reject(state);
  return { buyFen: buy, sellFen: sell, netFen: net };
}

function projectQuarantine(q, day, codes) {
  const state = 'F01_SOURCE_CONTRACT';
  if (!isPlain(q)) reject(state);
  const ref = ownValue(q, 'ref', state);
  if (typeof ref !== 'string' || !P2_REF.test(ref)) reject(state);
  const code = ownValue(q, 'code', state);
  if (typeof code !== 'string' || !codes.includes(code)) reject(state);
  if (ownValue(q, 'day', state) !== day) reject(state);
  const name = ownValue(q, 'name', state);
  if (name !== null) str(name, 80, state);
  const reason = ownValue(q, 'reason', state);
  if (reason !== null) str(reason, 256, state);
  const issues = issueList(ownValue(q, 'issues', state), 16, state);
  if (issues.length === 0) reject(state);
  const rawYuan = list(ownValue(q, 'raw_yuan', state), 3, 3, state).map((v) => {
    if (v === null) return null;
    if (typeof v !== 'string' || !NUMBER.test(v)) reject(state);
    return v;
  });
  const out = { ref, name, reason, issues, rawYuan };
  if (Object.hasOwn(q, 'subcent_fields')) {
    out.subcentFields = list(q.subcent_fields, 1, 3, state).map((v) => str(v, 40, state));
  }
  for (const [src, dst] of [
    ['buy_minus_sell_yuan', 'buyMinusSellYuan'],
    ['computed_minus_reported_yuan', 'computedMinusReportedYuan'],
  ]) {
    if (Object.hasOwn(q, src)) {
      const v = ownValue(q, src, state);
      if (typeof v !== 'string' || !NUMBER.test(v)) reject(state);
      out[dst] = v;
    }
  }
  return out;
}

function stdRow(row, kind, day, codes, exactRef) {
  const state = 'F01_SOURCE_CONTRACT';
  if (!isPlain(row)) reject(state);
  const code = ownValue(row, 'code', state);
  if (typeof code !== 'string' || !codes.includes(code)) reject(state);
  if (ownValue(row, 'day', state) !== day) reject(state);
  const name = ownValue(row, 'name', state);
  if (typeof name !== 'string' || name.length === 0 || name.length > 160 || CONTROL.test(name)) reject(state);
  const reason = ownValue(row, 'reason', state);
  if (typeof reason !== 'string' || reason.length === 0 || reason.length > 512 || CONTROL.test(reason)) reject(state);
  const ref = ownValue(row, 'ref', state);
  if (typeof ref !== 'string' || !REF.test(ref)) reject(state);
  if (!ref.startsWith(`${kind}:`)) reject(state);
  if (exactRef !== null && ref !== exactRef) reject(state);
  const buy = ownValue(row, 'buy_fen', state);
  const sell = ownValue(row, 'sell_fen', state);
  const net = ownValue(row, 'net_fen', state);
  if (![buy, sell, net].every((n) => Number.isSafeInteger(n))) reject('F01_INVALID_AMOUNT');
  if (buy < 0 || sell < 0 || buy - sell !== net) reject('F01_INVALID_AMOUNT');
  return { code, ref };
}

function checkP2(receipt, day, sorted) {
  const state = 'F01_SOURCE_CONTRACT';
  if (!isPlain(receipt)) reject(state);
  if (receipt.kind !== 'P2' || receipt.day !== day) reject(state);
  const rCodes = list(receipt.codes, 1, 30, state);
  if (rCodes.length !== sorted.length || rCodes.some((c, i) => c !== sorted[i])) reject(state);
  if (receipt.source !== 'stock_lhb_detail_em') reject(state);
  if (receipt.observation_kind !== 'ARCHIVE_READ_TIME_ONLY' || receipt.coverage !== 'COVERAGE_UNKNOWN') reject(state);
  const fields = list(receipt.fields, P2_FIELDS.length, P2_FIELDS.length, state);
  if (fields.some((f, i) => f !== P2_FIELDS[i])) reject(state);
  if (typeof receipt.sha256 !== 'string' || !SHA256.test(receipt.sha256)) reject(state);
  cstStamp(receipt.observed_at, state);
  const rows = list(receipt.rows, 0, 4096, state);
  const quarantineRaw = list(receipt.quarantine, 0, 4096, state);
  const status = receipt.status;
  if (!['OK', 'EMPTY', 'REVIEW'].includes(status)) reject(state);
  if ((status === 'REVIEW') !== (quarantineRaw.length > 0)) reject(state);
  if (status === 'OK' && rows.length === 0) reject(state);
  if (status === 'EMPTY' && rows.length > 0) reject(state);
  const seen = new Set();
  for (const row of rows) {
    const { code, ref } = stdRow(row, 'P2', day, sorted, null);
    if (seen.has(ref)) reject(state);
    seen.add(ref);
  }
  const quarantine = quarantineRaw.map((q) => {
    const projected = projectQuarantine(q, day, sorted);
    if (seen.has(projected.ref)) reject(state);
    seen.add(projected.ref);
    return projected;
  });
  const expectedBlocked = [...new Set(quarantineRaw.map((q) => q.code))].sort();
  const blockedCodes = list(receipt.blocked_codes, 0, 30, state);
  if (blockedCodes.length !== expectedBlocked.length || blockedCodes.some((c, i) => c !== expectedBlocked[i])) reject(state);
  const matched = new Set();
  for (const row of rows) matched.add(row.code);
  for (const q of quarantineRaw) matched.add(q.code);
  const expectedMissing = sorted.filter((c) => !matched.has(c));
  const missingCodes = list(receipt.missing_codes, 0, 30, state);
  if (missingCodes.length !== expectedMissing.length || missingCodes.some((c, i) => c !== expectedMissing[i])) reject(state);
  if (!Number.isInteger(receipt.physical_lines) || receipt.physical_lines < 0) reject(state);
  if (receipt.matched_rows !== rows.length + quarantineRaw.length) reject(state);
  return {
    kind: 'P2',
    status,
    observedAt: receipt.observed_at,
    sha256: receipt.sha256,
    matchedRows: receipt.matched_rows,
    blockedCodes,
    missingCodes,
    quarantine,
  };
}

function checkFetch(receipt, kind, day, sorted) {
  const state = 'F01_SOURCE_CONTRACT';
  if (!isPlain(receipt)) reject(state);
  if (receipt.kind !== kind || receipt.day !== day) reject(state);
  const rCodes = list(receipt.codes, 1, 30, state);
  if (rCodes.length !== sorted.length || rCodes.some((c, i) => c !== sorted[i])) reject(state);
  const status = receipt.status;
  if (!['OK', 'EMPTY', 'ERROR'].includes(status)) reject(state);
  if (receipt.report !== REPORTS[kind]) reject(state);
  if (receipt.endpoint !== ENDPOINT) reject(state);
  const fields = list(receipt.fields, 7, 7, state);
  if (fields.some((f, i) => f !== FETCH_FIELDS[kind][i])) reject(state);
  if (receipt.observation_kind !== 'FETCH_TIME_ONLY') reject(state);
  cstStamp(receipt.observed_at, state);
  const rows = list(receipt.rows, 0, 4096, state);
  if (status === 'ERROR') reject('F01_SOURCE_ERROR');
  if (Object.hasOwn(receipt, 'error') && receipt.error) reject('F01_SOURCE_ERROR');
  if (typeof receipt.sha256 !== 'string' || !SHA256.test(receipt.sha256)) reject(state);
  if ((status === 'OK') !== (rows.length > 0)) reject(state);
  const seen = new Set();
  rows.forEach((row, index) => {
    const { ref } = stdRow(row, kind, day, sorted, `${kind}:${index + 1}`);
    if (seen.has(ref)) reject(state);
    seen.add(ref);
  });
  return { kind, status, observedAt: receipt.observed_at, sha256: receipt.sha256, rows: rows.length };
}

function projectSeat(seat) {
  const state = 'F01_INVALID_REPORT';
  if (!isPlain(seat)) reject(state);
  const name = str(ownValue(seat, 'name', state), 160, state);
  const buy = ownValue(seat, 'buy_fen', state);
  const sell = ownValue(seat, 'sell_fen', state);
  const net = ownValue(seat, 'net_fen', state);
  if (![buy, sell, net].every((n) => Number.isSafeInteger(n)) || buy < 0 || sell < 0 || buy - sell !== net) {
    reject('F01_INVALID_AMOUNT');
  }
  const sides = list(ownValue(seat, 'sides', state), 1, 2, state);
  if (sides.some((s) => s !== 'BUY' && s !== 'SELL')) reject(state);
  const refs = refList(ownValue(seat, 'refs', state), 1, 64, state);
  return { name, buyFen: buy, sellFen: sell, netFen: net, sides, refs };
}

function projectRecord(record, spec, day, sorted) {
  const state = 'F01_INVALID_REPORT';
  if (!isPlain(record)) reject('F01_SOURCE_CONTRACT');
  if (Object.hasOwn(record, 'day') && record.day !== day) reject(state);
  const window = ownValue(record, 'window', state);
  if (!WINDOWS.includes(window)) reject(state);
  const status = ownValue(record, 'status', state);
  if (!STATUSES.includes(status)) reject(state);
  const reasons = list(ownValue(record, 'reasons', state), 1, 16, state).map((r) => str(r, 512, state));
  const p2 = triple(ownValue(record, 'p2', state), 'F01_INVALID_AMOUNT');
  const org = triple(ownValue(record, 'org', state), 'F01_INVALID_AMOUNT');
  const refs = refList(ownValue(record, 'refs', state), 1, 2048, state);
  const issues = issueList(ownValue(record, 'issues', state), 64, state);
  const divergence = ownValue(record, 'divergence', state);
  if (divergence !== null && typeof divergence !== 'boolean') reject(state);
  if (status === 'REVIEW' && divergence !== null) reject(state);
  if (status !== 'REVIEW' && (p2 === null || org === null)) reject(state);
  const seatsRaw = ownValue(record, 'seats', state);
  if (!spec.detail) {
    if (!Array.isArray(seatsRaw) || seatsRaw.length !== 0) reject('F01_SOURCE_CONTRACT');
    return { window, status, reasons, p2, org, refs, issues, divergence };
  }
  const seatTotal = triple(ownValue(record, 'seat_total', state), 'F01_INVALID_AMOUNT');
  const orgSeatTotal = triple(ownValue(record, 'org_seat_total', state), 'F01_INVALID_AMOUNT');
  if (status === 'VERIFIED' && (seatTotal === null || orgSeatTotal === null)) reject(state);
  const seats = list(seatsRaw, 0, 512, state).map(projectSeat);
  return { window, status, reasons, p2, org, refs, issues, divergence, seatTotal, orgSeatTotal, seats };
}

function buildProjection(report, ctx) {
  const { day, codes, spec, exitCode } = ctx;
  const sorted = [...codes].sort();
  const bad = 'F01_REPORT_MISMATCH';
  if (!isPlain(report)) reject('F01_INVALID_REPORT');
  if (report.version !== VERSION || report.notice !== NOTICE) reject(bad);
  if (report.day !== day) reject(bad);
  const reportCodes = list(report.codes, 1, 30, bad);
  if (reportCodes.length !== sorted.length || reportCodes.some((c, i) => c !== sorted[i])) reject(bad);
  if (report.mode !== spec.mode) reject(bad);
  if (report.network_requests !== spec.requests) reject(bad);
  if (report.freeze_eligible !== false || report.trading_authority !== false) reject('F01_POLICY_VIOLATION');
  if (report.coverage !== 'COVERAGE_UNKNOWN') reject(bad);
  if (typeof report.generated_after_cutoff !== 'boolean') reject(bad);
  if (report.usage !== (report.generated_after_cutoff ? 'POST_CUTOFF_RESEARCH_ONLY' : 'RESEARCH_ONLY')) reject(bad);
  const observedAt = cstStamp(report.generated_at, bad);
  cstStamp(report.cutoff, bad);

  const sources = report.sources;
  if (!isPlain(sources)) reject('F01_SOURCE_CONTRACT');
  const kinds = REQUIRED_SOURCES[spec.mode];
  const own = Reflect.ownKeys(sources);
  if (own.length !== kinds.length || kinds.some((k) => !own.includes(k))) reject('F01_SOURCE_CONTRACT');
  const p2 = checkP2(sources.P2, day, sorted);
  const sourceDigests = {
    P2: { status: p2.status, observedAt: p2.observedAt, sha256: p2.sha256, rows: p2.matchedRows },
  };
  for (const kind of kinds) {
    if (kind === 'P2') continue;
    const digest = checkFetch(sources[kind], kind, day, sorted);
    sourceDigests[kind] = {
      status: digest.status,
      observedAt: digest.observedAt,
      sha256: digest.sha256,
      rows: digest.rows,
    };
  }

  const s = report.summary;
  if (!isPlain(s)) reject(bad);
  if (s.requested_codes !== sorted.length) reject(bad);
  if (!Number.isInteger(s.windows) || s.windows < 0) reject(bad);
  const countsRaw = s.window_status_counts;
  if (!isPlain(countsRaw)) reject(bad);
  const counts = {};
  for (const key of ['VERIFIED', 'ORG_ONLY', 'REVIEW']) {
    const v = ownValue(countsRaw, key, bad);
    if (!Number.isInteger(v) || v < 0) reject(bad);
    counts[key] = v;
  }
  if (counts.VERIFIED + counts.ORG_ONLY + counts.REVIEW !== s.windows) reject(bad);
  if (!Number.isInteger(s.codes_without_records) || s.codes_without_records < 0 || s.codes_without_records > sorted.length) reject(bad);
  const blockedP2 = list(s.blocked_p2_codes, 0, 30, bad);
  if (blockedP2.length !== p2.blockedCodes.length || blockedP2.some((c, i) => c !== p2.blockedCodes[i])) reject(bad);
  const sourceErrors = list(s.source_errors, 0, 4, bad);
  if (sourceErrors.some((k) => typeof k !== 'string' || !kinds.includes(k))) reject(bad);
  if (sourceErrors.length > 0) reject('F01_SOURCE_ERROR');

  const expectedExit = spec.fetch
    ? (s.codes_without_records > 0 || counts.REVIEW > 0 ? 1 : 0)
    : (p2.blockedCodes.length > 0 || p2.missingCodes.length > 0 ? 1 : 0);
  if (exitCode !== expectedExit) reject('F01_EXIT_MISMATCH');

  const securitiesRaw = list(report.securities, 1, 30, bad);
  if (securitiesRaw.length !== sorted.length) reject(bad);
  const securities = securitiesRaw.map((sec, index) => {
    if (!isPlain(sec)) reject(bad);
    if (sec.code !== sorted[index]) reject(bad);
    const names = list(sec.names, 0, 8, bad).map((n) => str(n, 160, bad));
    const statesRaw = sec.source_states;
    if (!isPlain(statesRaw)) reject(bad);
    const sourceStates = {};
    for (const k of ['P2', 'ORG', 'BUY', 'SELL']) {
      const v = ownValue(statesRaw, k, bad);
      if (!SOURCE_STATES.includes(v)) reject(bad);
      if (k === 'BUY' || k === 'SELL') {
        if (!spec.detail && v !== 'NOT_REQUESTED') reject(bad);
      }
      if (k === 'ORG' && !spec.fetch && v !== 'NOT_REQUESTED') reject(bad);
      sourceStates[k] = v;
    }
    const issues = issueList(sec.issues, 16, bad);
    const quarantine = list(sec.quarantine, 0, 64, bad).map((q) => projectQuarantine(q, day, sorted));
    const windows = list(sec.records, 0, 8, bad).map((r) => projectRecord(r, spec, day, sorted));
    return { code: sec.code, names, sourceStates, issues, quarantine, windows };
  });

  return {
    ok: true,
    state: exitCode === 0 ? 'OK' : 'REVIEW',
    day,
    mode: spec.mode,
    summary: {
      requestedCodes: s.requested_codes,
      windows: s.windows,
      windowStatusCounts: counts,
      codesWithoutRecords: s.codes_without_records,
      blockedP2Codes: blockedP2,
      sourceErrors: [],
    },
    observedAt,
    networkRequests: spec.requests,
    securities,
    sourceDigests,
  };
}

function failure(state, day, mode) {
  return {
    ok: false,
    state: state instanceof Error ? 'F01_INTERNAL_ERROR' : state,
    day: typeof day === 'string' && DAY.test(day) ? day : null,
    mode: typeof mode === 'string' ? mode : null,
    summary: null,
    observedAt: null,
    networkRequests: 0,
    securities: [],
    sourceDigests: {},
  };
}

function createF01(options = {}) {
  if (!isPlain(options)) throw new TypeError('INVALID_F01_OPTIONS');
  const own = Reflect.ownKeys(options);
  for (const key of own) {
    const d = Object.getOwnPropertyDescriptor(options, key);
    if (!d || !Object.hasOwn(d, 'value')) throw new TypeError('INVALID_F01_OPTIONS');
  }
  const allowed = ['allowNetwork', 'runner', 'clock', 'now', 'timeoutMs'];
  if (own.some((k) => !allowed.includes(k))) throw new TypeError('INVALID_F01_OPTIONS');
  const allowNetwork = Object.hasOwn(options, 'allowNetwork') ? options.allowNetwork : false;
  if (typeof allowNetwork !== 'boolean') throw new TypeError('INVALID_F01_OPTIONS');
  const runner = Object.hasOwn(options, 'runner') ? options.runner : execRunner;
  if (typeof runner !== 'function') throw new TypeError('INVALID_F01_OPTIONS');
  if (Object.hasOwn(options, 'clock') && Object.hasOwn(options, 'now')) throw new TypeError('INVALID_F01_OPTIONS');
  const clock = Object.hasOwn(options, 'clock')
    ? options.clock
    : (Object.hasOwn(options, 'now') ? options.now : Date.now);
  if (typeof clock !== 'function') throw new TypeError('INVALID_F01_OPTIONS');
  const timeoutMs = Object.hasOwn(options, 'timeoutMs') ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    throw new TypeError('INVALID_F01_OPTIONS');
  }

  return async function run(req) {
    let day = null;
    let mode = null;
    try {
      const normalized = normalizeRequest(req);
      day = normalized.day;
      mode = normalized.spec.mode;
      const rawNow = clock();
      const nowMs = rawNow instanceof Date ? rawNow.getTime() : rawNow;
      if (!Number.isFinite(nowMs)) reject('F01_CLOCK_ERROR');
      checkDay(day, nowMs);
      const codes = normalizeCodes(normalized.rawCodes, normalized.spec);
      if (normalized.spec.fetch && !allowNetwork) reject('NETWORK_NOT_AUTHORIZED');
      const args = buildArgs(day, codes, normalized.spec);
      const { code, stdout, stderr } = await runCli(runner, args, timeoutMs);
      if (code === 2) {
        const match = /(?:^|\r?\n)F01_ERROR ([A-Z0-9_]{1,100})/.exec(stderr);
        reject(match ? match[1] : 'F01_CLI_ERROR');
      }
      if (code !== 0 && code !== 1) reject('F01_EXEC_ERROR');
      let report;
      try {
        report = JSON.parse(stdout);
      } catch {
        reject('F01_INVALID_REPORT');
      }
      return buildProjection(report, { day, codes, spec: normalized.spec, exitCode: code });
    } catch (err) {
      return failure(err instanceof F01Error ? err.state : err, day, mode);
    }
  };
}

const production = createF01();
async function handle(req) {
  return production(req);
}

module.exports = { handle, createF01 };
