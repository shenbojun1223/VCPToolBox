'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const ROOT = 'C:\\VCP\\ResearchData\\fund_intel';
const MIN_DAY = '2026-12-01';
const DAY_MS = 86_400_000;
const CST = 8 * 3_600_000;
const VERSION = 'v001';
const MAX_ROWS = 256;
const MAX_JSON = 256 * 1024;
const POLICY = Object.freeze({ freezeEligible: false, tradingAllowed: false });
const SOURCES = Object.freeze({
  S01: Object.freeze({ name: '麦当劳财神酱', accountId: '667453410000000007004e7c' }),
  S02: Object.freeze({ name: '锈了的皇冠', accountId: '6856f457000000001d02dc12' }),
  S03: Object.freeze({ name: '柚子龙虎榜pro', accountId: '67f21fa6000000000d0084b1' }),
});
const SOURCE_KEYS = Object.keys(SOURCES);
const BASE = ['code', 'name', 'imageIndex', 'position'];
const EXTRA = {
  S01: { order: 'amount', match: 'amount', amplitude: 'pct' },
  S02: { changePct: 'pct', dark: 'amount', publicFlow: 'amount', ratio: 'pct' },
  S03: { label: 'label', amount: 'amount', window: 'window' },
};
const PUT = ['command', 'day', 'source', 'noteId', 'observedAt', 'dateState', 'status', 'rows', 'issues'];
const NUM = '[+-]?[0-9]{1,24}(?:\\.[0-9]{1,16})?';
const AMOUNT = new RegExp(`^${NUM}[万亿元]$`, 'u');
const PCT = new RegExp(`^${NUM}%$`);
const DAY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const CODE = /^[0-9]{6}$/;
const NOTE_ID = /^[0-9a-f]{24}$/;
const ISSUE = /^[A-Z]+(?:_[A-Z]+)*$/;
const CREDENTIAL = /(?:bearer|password|passwd|cookie|secret|token|credential|api[ _-]?key|private[ _-]?key|authorization|验证码|密钥|令牌|密码|口令)/iu;
// Securities are short display names, not arbitrary descriptions or identifiers.
const NAME = /^(?:\*?[\p{Script=Han}A-Za-z][\p{Script=Han}A-Za-z0-9· -]{0,23}|[0-9]{1,3}\p{Script=Han}[\p{Script=Han}A-Za-z0-9· -]{0,19})$/u;
const LABEL = /^[\p{Script=Han}A-Za-z0-9][\p{Script=Han}A-Za-z0-9· -]{0,23}$/u;
const HAN = /\p{Script=Han}/u;

class ArchiveError extends Error {
  constructor(state) { super(state); this.state = state; }
}
const reject = (state = 'INVALID_REQUEST') => { throw new ArchiveError(state); };
const result = (ok, state, data = {}) => ({ ok, state, ...POLICY, ...data });
const stamp = ms => new Date(ms).toISOString();
const hash = text => createHash('sha256').update(text).digest('hex');
const text = (v, re) => typeof v === 'string' && re.test(v);
const integer = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

function fields(obj, required, optional = []) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(obj))) reject();
  const keys = Reflect.ownKeys(obj);
  if (keys.some(k => !required.includes(k) && !optional.includes(k)) ||
      required.some(k => !Object.hasOwn(obj, k)) ||
      keys.some(k => !Object.hasOwn(Object.getOwnPropertyDescriptor(obj, k), 'value'))) reject();
}

function array(v, max) {
  if (!Array.isArray(v) || v.length > max) reject();
  if (Reflect.ownKeys(v).length !== v.length + 1) reject();
  return Array.from({ length: v.length }, (_, i) => {
    const d = Object.getOwnPropertyDescriptor(v, i);
    if (!d || !Object.hasOwn(d, 'value')) reject();
    return d.value;
  });
}

function dayMs(v) {
  if (!text(v, DAY)) reject('INVALID_DATE');
  const ms = Date.parse(`${v}T00:00:00Z`);
  if (!Number.isFinite(ms) || stamp(ms).slice(0, 10) !== v) reject('INVALID_DATE');
  return ms;
}

function asOf(now) {
  const local = stamp(now + CST);
  return { day: local.slice(0, 10), closed: local.slice(11, 23) > '15:05:00.000' };
}

function checkDay(v, clock) {
  const ms = dayMs(v);
  if (v < MIN_DAY || v > clock.day) reject('DATE_OUT_OF_RANGE');
  if (v === clock.day && !clock.closed) reject('MARKET_NOT_CLOSED');
  return ms;
}

function timestamp(v) {
  const m = typeof v === 'string' && v.match(
    /^([0-9]{4}-[0-9]{2}-[0-9]{2})T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,9})?(?:Z|[+-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00))$/,
  );
  if (!m || !Number.isFinite(Date.parse(v))) reject();
  const dateMs = Date.parse(`${m[1]}T00:00:00Z`);
  if (!Number.isFinite(dateMs) || stamp(dateMs).slice(0, 10) !== m[1]) reject();
  return v;
}

function sourceKey(v) {
  if (!SOURCE_KEYS.includes(v)) reject();
  return v;
}

function display(v, type) {
  const isName = type === 'name';
  if (!text(v, isName ? NAME : LABEL) || v !== v.trim() || CREDENTIAL.test(v) ||
      (!HAN.test(v) && (isName
        ? !/^[A-Za-z][A-Za-z0-9]{0,7}$/.test(v)
        : !/^[A-Za-z][A-Za-z0-9· -]{0,15}$/.test(v)))) reject();
  return v;
}

function normalizePut(req) {
  fields(req, PUT);
  if (req.command !== 'PutSource') reject();
  const { day, source, noteId, dateState, status } = req;
  sourceKey(source);
  if (!text(noteId, NOTE_ID) || !['VERIFIED', 'INDIRECT', 'UNVERIFIED'].includes(dateState) ||
      !['COMPLETE', 'PARTIAL'].includes(status)) reject();
  const observedAt = timestamp(req.observedAt);
  const issues = [...new Set(array(req.issues, 24).map(v => {
    if (!text(v, ISSUE) || v.length > 48 || CREDENTIAL.test(v)) reject();
    return v;
  }))].sort();
  const securities = new Set();
  const positions = new Set();
  const extras = EXTRA[source];
  const rows = array(req.rows, MAX_ROWS).map(row => {
    fields(row, [...BASE, ...Object.keys(extras)]);
    const { code, imageIndex, position } = row;
    if (!text(code, CODE) || !integer(imageIndex, 0, 255) || !integer(position, 1, 2048)) reject();
    const normalized = { code, name: display(row.name, 'name'), imageIndex, position };
    for (const [key, type] of Object.entries(extras)) {
      const v = row[key];
      if (type === 'label') display(v, 'label');
      else if (type === 'window') {
        if (!['D1', 'D3', 'UNKNOWN'].includes(v)) reject();
      } else if (v === null) {
        if (status !== 'PARTIAL' || issues.length === 0) reject('NULL_REQUIRES_PARTIAL');
      } else if (!text(v, type === 'amount' ? AMOUNT : PCT)) reject('INVALID_METRIC');
      normalized[key] = v;
    }
    const security = source === 'S03'
      ? `${code}:${normalized.label}:${normalized.window}`
      : code;
    const loc = `${imageIndex}:${position}`;
    if (securities.has(security) || positions.has(loc)) reject('DUPLICATE_ROW');
    securities.add(security);
    positions.add(loc);
    return normalized;
  }).sort((a, b) => a.imageIndex - b.imageIndex || a.position - b.position);
  if (rows.length === 0) reject('EMPTY_SOURCE');
  return { observedAt, data: { day, source, noteId, dateState, status, rows, issues } };
}

function preparePut(req, at) {
  const normalized = normalizePut(req);
  checkDay(normalized.data.day, asOf(at));
  if (Date.parse(normalized.observedAt) > at) reject('OBSERVED_IN_FUTURE');
  return normalized;
}

// Pure candidate validation. This is not an archive version or a publication.
function validateCandidate(req) {
  try {
    const { data, observedAt } = preparePut(req, Date.now());
    return result(true, 'VALIDATED_CANDIDATE', {
      candidate: {
        ...data,
        observedAt,
        contentSha256: hash(JSON.stringify(data)),
        published: false,
        freeze_eligible: false,
        trading_authority: false
      }
    });
  } catch (error) {
    return result(false, error instanceof ArchiveError ? error.state : 'INVALID_REQUEST');
  }
}

function snapshot(normalized, archivedAt) {
  const { data, observedAt } = normalized;
  const record = {
    schemaVersion: 1, version: VERSION, ...data, identity: SOURCES[data.source],
    ...POLICY, observedAt, archivedAt, contentSha256: hash(JSON.stringify(data)),
  };
  return { ...record, sha256: hash(JSON.stringify(record)) };
}

const json = record => `${JSON.stringify(record, null, 2)}\n`;
const quote = value => `"${String(value ?? '').replaceAll('"', '""')}"`;
function csv(record) {
  const meta = ['day', 'source', 'version', 'noteId', 'dateState', 'status', 'issues',
    'observedAt', 'archivedAt', 'sha256', 'contentSha256', 'freezeEligible', 'tradingAllowed'];
  const columns = [...BASE, ...Object.keys(EXTRA[record.source])];
  const values = meta.map(k => k === 'issues' ? record.issues.join('|') : record[k]);
  return [['recordType', ...meta, ...columns], ['META', ...values, ...columns.map(() => '')],
    ...record.rows.map(row => ['ROW', ...values, ...columns.map(k => row[k])])]
    .map(row => row.map(quote).join(',')).join('\r\n') + '\r\n';
}

function markdown(r) {
  return [
    `# ${r.day} · ${r.source} ${r.version}`, '',
    `- 来源：${r.identity.name}（${r.identity.accountId}）；笔记：${r.noteId}`,
    `- 日期状态：${r.dateState}；质量：${r.status}；异常：${r.issues.join('、') || '无'}`,
    `- 归档行数：${r.rows.length}；仅表示观察记录，不代表资金为零`,
    `- 观察：${r.observedAt}；归档：${r.archivedAt}`,
    `- SHA-256：${r.sha256}；实质 SHA-256：${r.contentSha256}`,
    '- 冻结资格：false；交易权限：false', '',
  ].join('\n');
}

async function statOrNull(file) {
  try { return await fs.lstat(file); } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

async function noRedirect(file, st) {
  if (st.isSymbolicLink() || path.relative(file, await fs.realpath(file)) !== '') reject('CORRUPT');
}

// Check each ancestor, including junctions; no recursive mkdir through unchecked paths.
async function dir(file, create = false) {
  let st = await statOrNull(file);
  if (!st && create) {
    try { await fs.mkdir(file, { mode: 0o700 }); } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    st = await statOrNull(file);
    if (!st) reject('STORAGE_ERROR');
  }
  if (!st) return false;
  if (!st.isDirectory()) reject('CORRUPT');
  await noRedirect(file, st);
  return true;
}

async function dirTree(file, create) {
  const parent = path.dirname(file);
  if (parent !== file && !await dirTree(parent, create)) return false;
  return dir(file, create && parent !== file);
}

async function readRecord(file, day, source) {
  const before = await statOrNull(file);
  if (!before?.isFile() || before.nlink !== 1 || before.size < 1 || before.size > MAX_JSON) reject('CORRUPT');
  await noRedirect(file, before);
  const fd = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const valid = st => st.isFile() && st.dev === before.dev && st.ino === before.ino &&
      st.nlink === 1 && st.size === before.size && st.mtimeMs === before.mtimeMs;
    if (!valid(await fd.stat())) reject('CORRUPT');
    const bytes = Buffer.alloc(before.size + 1);
    let n = 0;
    while (n < bytes.length) {
      const { bytesRead } = await fd.read(bytes, n, bytes.length - n, n);
      if (!bytesRead) break;
      n += bytesRead;
    }
    if (n !== before.size || !valid(await fd.stat())) reject('CORRUPT');
    const raw = JSON.parse(bytes.subarray(0, n).toString('utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) reject('CORRUPT');
    const req = { command: 'PutSource' };
    for (const k of PUT.slice(1)) req[k] = raw[k];
    if (req.day !== day || req.source !== source || typeof raw.archivedAt !== 'string' ||
        stamp(Date.parse(raw.archivedAt)) !== raw.archivedAt) reject('CORRUPT');
    const checked = snapshot(normalizePut(req), raw.archivedAt);
    if (!bytes.subarray(0, n).equals(Buffer.from(json(checked)))) reject('CORRUPT');
    return checked;
  } finally { await fd.close(); }
}

const missing = source => ({ source, state: 'MISSING' });
const corrupt = source => ({ source, state: 'CORRUPT' });
function info(r) {
  return {
    source: r.source, state: 'FOUND', version: r.version, noteId: r.noteId,
    dateState: r.dateState, status: r.status, issues: r.issues, observedAt: r.observedAt,
    archivedAt: r.archivedAt, sha256: r.sha256, contentSha256: r.contentSha256, rowCount: r.rows.length,
  };
}

async function lookup(daily, day, source) {
  try {
    const d = path.join(daily, day);
    const s = path.join(d, source);
    const v = path.join(s, VERSION);
    if (!await dir(d) || !await dir(s) || !await dir(v)) return missing(source);
    const record = await readRecord(path.join(v, 'archive.json'), day, source);
    return { ...info(record), record };
  } catch (e) {
    if (!(e instanceof ArchiveError || e instanceof SyntaxError || e instanceof RangeError ||
          ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(e?.code))) throw e;
    return corrupt(source);
  }
}

async function durableWrite(file, value) {
  const fd = await fs.open(file, 'wx', 0o600);
  try { await fd.writeFile(value, 'utf8'); await fd.sync(); } finally { await fd.close(); }
}

function compare(prior, record) {
  if (prior.state === 'CORRUPT') return result(false, 'CORRUPT');
  if (prior.state === 'MISSING') return null;
  const data = { day: record.day, ...info(prior.record) };
  delete data.state;
  if (prior.contentSha256 === record.contentSha256) return result(true, 'UNCHANGED', data);
  return result(false, 'CONFLICT', { ...data, confirmationRequired: true });
}

function assertPublication(guard, record, phase, lease) {
  if (guard === undefined) return;
  let allowed = false;
  try {
    allowed = guard(record.day, record.source, record.observedAt,
      record.contentSha256, phase, lease) === true;
  } catch {
    allowed = false;
  }
  if (!allowed) reject('PUBLICATION_NOT_AUTHORIZED');
}

async function commitDirectory(tmp, destination, record, guard, lease, original) {
  const delays = [30, 80, 160];
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(tmp, destination);
      return;
    } catch (error) {
      if (error?.code !== 'EPERM' || attempt >= delays.length) throw error;
      if (await statOrNull(destination)) throw error;
      await new Promise(resolve => setTimeout(resolve, delays[attempt]));
      if (!await dirTree(tmp, false)) throw error;
      const current = await fs.lstat(tmp);
      if (!current.isDirectory() || current.isSymbolicLink() ||
          current.dev !== original.dev || current.ino !== original.ino)
        reject('CORRUPT');
      const staged = await readRecord(
        path.join(tmp, 'archive.json'), record.day, record.source
      );
      if (staged.sha256 !== record.sha256 ||
          staged.contentSha256 !== record.contentSha256)
        reject('CORRUPT');
      if (await statOrNull(destination)) throw error;
      if (guard !== undefined) {
        let active = false;
        try { active = lease.recheck?.() === true; } catch {}
        if (!active) reject('PUBLICATION_NOT_AUTHORIZED');
      }
    }
  }
}

async function put(daily, record, guard) {
  const { day, source } = record;
  const before = compare(await lookup(daily, day, source), record);
  if (before) return before;
  const d = path.join(daily, day);
  const parent = path.join(d, source);
  await dir(d, true);
  await dir(parent, true);
  const tmp = await fs.mkdtemp(path.join(parent, '.stage-'));
  try {
    await dir(tmp);
    assertPublication(guard, record, 'stage');
    await durableWrite(path.join(tmp, 'archive.json'), json(record));
    await durableWrite(path.join(tmp, 'rows.csv'), csv(record));
    await durableWrite(path.join(tmp, 'summary.md'), markdown(record));
    if (!await dirTree(parent, false)) reject('STORAGE_ERROR');
    const raced = compare(await lookup(daily, day, source), record);
    if (raced) return raced;
    const original = await fs.lstat(tmp);
    const lease = Object.create(null);
    assertPublication(guard, record, 'commit', lease);
    try {
      // A nonempty v001 is never replaced. Retry only this staged version.
      await commitDirectory(tmp, path.join(parent, VERSION), record, guard, lease, original);
    } catch (e) {
      const winner = compare(await lookup(daily, day, source), record);
      if (winner) return winner;
      throw e;
    }
    const data = { day, ...info(record) };
    delete data.state;
    return result(true, 'CREATED', data);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

function summarize(sources, found, data) {
  if (sources.some(s => s.state === 'CORRUPT')) {
    const usable = sources.some(s => s.state === 'FOUND');
    return result(usable, usable ? 'DEGRADED' : 'CORRUPT', data);
  }
  return result(true, found ? 'FOUND' : 'NOT_FOUND', data);
}

function createArchive(root, now = Date.now, guard) {
  if (!path.isAbsolute(root)) throw new TypeError('Archive root must be absolute');
  if (guard !== undefined && typeof guard !== 'function')
    throw new TypeError('Invalid archive publication guard');
  const productionTarget = process.platform === 'win32' &&
    path.resolve(root).toLowerCase() === path.resolve(ROOT).toLowerCase();
  const daily = path.join(path.resolve(root), 'daily');
  return async function handle(req) {
    try {
      const at = now();
      const clock = asOf(at);
      const commandField = req && Object.getOwnPropertyDescriptor(req, 'command');
      if (!commandField || !Object.hasOwn(commandField, 'value')) reject();
      const command = commandField.value;
      if (!['PutSource', 'GetDay', 'GetSecurity', 'ListDays'].includes(command)) reject('UNKNOWN_COMMAND');
      if (command === 'PutSource') {
        if (productionTarget && guard === undefined)
          reject('PUBLICATION_NOT_AUTHORIZED');
        const normalized = preparePut(req, at);
        const record = snapshot(normalized, stamp(at));
        assertPublication(guard, record, 'prepare');
        if (!await dirTree(daily, true)) reject('STORAGE_ERROR');
        return await put(daily, record, guard);
      }
      if (command === 'GetDay') {
        fields(req, ['command', 'day'], ['source']);
        const { day } = req;
        checkDay(day, clock);
        const keys = Object.hasOwn(req, 'source') ? [sourceKey(req.source)] : SOURCE_KEYS;
        const ready = await dirTree(daily, false);
        const sources = await Promise.all(keys.map(s => ready ? lookup(daily, day, s) : missing(s)));
        return summarize(sources, sources.some(s => s.state === 'FOUND'), { day, sources });
      }
      if (command === 'GetSecurity') {
        fields(req, ['command', 'code', 'from', 'to']);
        const { code, from, to } = req;
        if (!text(code, CODE)) reject();
        const start = checkDay(from, clock);
        const end = checkDay(to, clock);
        if (end < start || end - start >= 31 * DAY_MS) reject('INVALID_RANGE');
        const ready = await dirTree(daily, false);
        const coverage = [], matches = [];
        for (let atDay = start; atDay <= end; atDay += DAY_MS) {
          const day = stamp(atDay).slice(0, 10);
          const entries = await Promise.all(SOURCE_KEYS.map(s => ready ? lookup(daily, day, s) : missing(s)));
          coverage.push({ day, sources: entries.map(({ record, ...meta }) => meta) });
          for (const entry of entries) {
            for (const row of entry.record?.rows ?? []) {
              if (row.code === code) matches.push({
                day, source: entry.source, version: entry.version, dateState: entry.dateState,
                status: entry.status, noteId: entry.noteId, row,
              });
            }
          }
        }
        return summarize(coverage.flatMap(d => d.sources), matches.length > 0, { code, from, to, coverage, matches });
      }
      fields(req, ['command'], ['limit']);
      const limit = Object.hasOwn(req, 'limit') ? req.limit : 30;
      if (!integer(limit, 1, 90)) reject();
      const days = [];
      if (await dirTree(daily, false)) {
        const dates = (await fs.readdir(daily)).filter(v => {
          try { checkDay(v, clock); return true; } catch { return false; }
        }).sort().reverse();
        for (const day of dates) {
          const sources = await Promise.all(SOURCE_KEYS.map(s => lookup(daily, day, s)));
          if (sources.some(s => s.state !== 'MISSING')) {
            days.push({ day, sources: sources.map(({ record, ...meta }) => meta) });
            if (days.length === limit) break;
          }
        }
      }
      return summarize(days.flatMap(d => d.sources), days.length > 0, { days });
    } catch (e) {
      return result(false, e instanceof ArchiveError ? e.state : 'STORAGE_ERROR');
    }
  };
}

const production = process.platform === 'win32' ? createArchive(ROOT) : null;
async function handle(req) {
  return production ? production(req) : result(false, 'STORAGE_ERROR');
}
function createGuardedProduction(guard) {
  if (process.platform !== 'win32' || typeof guard !== 'function')
    throw new TypeError('Trusted Windows publication guard required');
  return Object.freeze({ handle: createArchive(ROOT, Date.now, guard) });
}

module.exports = { handle, createArchive, validateCandidate, createGuardedProduction };