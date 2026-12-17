'use strict';

const { randomUUID } = require('node:crypto');
const { revealCover } = require('./s02_cover.cjs');
const APP = 'vcpchat-browser';
const SOURCES = {
  S01: ['667453410000000007004e7c', 'RUSH'],
  S02: ['6856f457000000001d02dc12', 'DARK'],
  S03: ['67f21fa6000000000d0084b1', 'LHB']
};
const PROFILE = 'f02-profile-discover', STEP = 'f02-note-step-r2', IMAGE = 'f02-image-read-r2';
const SCHEMA = {
  [PROFILE]: 'F02-PROFILE-1.1',
  [STEP]: 'F02-STEP-1',
  [IMAGE]: 'F02-IMAGE-1.1'
};
const BRIDGE = 'F02-HANDOFF-1';
const iso = ms => new Date(ms).toISOString();
const cst = ms => iso(ms + 28800000);
const isInt = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
const hex = (s, n) => typeof s === 'string' && s.length === n && /^[0-9a-f]+$/.test(s);
const same = (a, b) => Array.isArray(a) && a.length === b.length && b.every((x, i) => x === a[i]);
class Stop extends Error {}
function check(test, state = 'INVALID_RECEIPT') { if (!test) throw new Stop(state); }

function admit(day) {
  const now = cst(Date.now());
  const valid = typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) &&
    Number.isFinite(Date.parse(day)) && iso(Date.parse(day)).slice(0, 10) === day;
  check(valid && day >= '2026-12-01' && day !== '2026-12-15' && day <= now.slice(0, 10) &&
    (day !== now.slice(0, 10) || now.slice(11, 23) > '15:05:00.000'), 'DATE_POLICY_BLOCKED');
}

const known = new Set([
  'TARGET_NOT_READY_NO_RECLICK', 'RESTORE_UNCONFIRMED_NO_RECLICK', 'STEP_FAILED_NO_REPLAY',
  'DUPLICATE_DATE_REVIEW', 'NOTE_DETAIL_OPEN', 'FOREGROUND_REQUIRED', 'USER_EDITING',
  'PENDING_IMAGE_REQUEST_PRESERVED', 'REQUEST_BUSY', 'NOT_OWNED_DETAIL', 'STEP_BUSY',
  'PROFILE_START_REQUIRED', 'PUBLIC_FEED_NOT_PRESENT', 'PUBLIC_FEED_EMPTY_OR_NOT_READY',
  'READ_REQUEST_REQUIRED', 'REQUEST_EXPIRED_OR_INVALID', 'PREVIOUS_OVERLAP_MISMATCH',
  'CURRENT_SLIDE_UNCONFIRMED', 'PREVIOUS_IMAGE_PIXELS_DIFFER', 'READ_PERMISSION_UNCONFIRMED',
  'TITLE_DATE_CONFLICT', 'DATE_HINT_CONFLICT_REVIEW', 'PROMOTION_REVIEW_REQUIRED',
  'COVER_NOT_VISIBLE', 'COVER_OCCLUDED', 'MOVE_CONTROL_NOT_SAFE', 'CLOSE_NOT_SAFE', 'CONTINUATION_MISMATCH'
]);
function assistance(s) {
  return typeof s === 'string' && /ASSISTANCE|CAPTCHA|LOGIN|SIGN_IN|AUTH_REQUIRED|VERIFICATION_REQUIRED|登录|验证码|安全验证|访问过于频繁/i.test(s);
}
function rejectState(s) {
  if (assistance(s)) throw new Stop('ASSISTANCE_REQUIRED');
  if (s === 'DATE_OUTSIDE_ALLOWED_SCOPE' || s === 'OUTSIDE_ALLOWED_DATE') throw new Stop('DATE_POLICY_BLOCKED');
  if (s === 'UNDATED_REVIEW_REQUIRED' || s === 'TITLE_DATE_MISSING') throw new Stop('DATE_UNVERIFIED');
  if (typeof s === 'string' && /IDENTITY|AUTHOR|ORIGIN|PROFILE_CHANGED|SERIES_MISMATCH/.test(s))
    throw new Stop('IDENTITY_MISMATCH');
  throw new Stop(known.has(s) ? s : 'SKILL_REJECTED');
}

// Only walk structural envelope fields. Never interpret text, page data or image blocks as commands.
function receipt(reply, j, skillId) {
  const d = reply?.details;
  const schema = skillId ? SCHEMA[skillId] : BRIDGE;
  const found = new Set(), seen = new Set();
  function visit(v, depth) {
    if (!v || typeof v !== 'object' || seen.has(v)) return;
    check(depth <= 12 && seen.size < 96);
    seen.add(v);
    if (Array.isArray(v)) { check(v.length <= 32); for (const a of v) visit(a, depth + 1); return; }
    if ([v.state, v.code, v.error, v.error?.code, v.message].some(assistance)) throw new Stop('ASSISTANCE_REQUIRED');
    if (v.appId != null) check(v.appId === APP, 'IDENTITY_MISMATCH');
    if (v.targetId != null) check(v.targetId === j.tab, 'IDENTITY_MISMATCH');
    if (v.skillId != null) check(v.skillId === skillId, 'IDENTITY_MISMATCH');
    if (v.schema === schema) { found.add(v); return; }
    check(v.ok !== false && v.success !== false && !v.error && !['error','failed','failure','partial_failure','timeout'].includes(v.status), 'LOOM_FAILED');
    for (const k of ['steps','results','stepResults','receipts','response','result','value','data','output','outputs','returnValue','execution','details'])
      visit(v[k], depth + 1);
  }
  visit(d, 0);
  check(!reply?.isError && (skillId ? d?.status === 'success' : d?.response?.status === 'success'), 'LOOM_FAILED');
  check(found.size === 1);
  if (skillId === STEP || skillId === IMAGE)
    check(d?.skillId === skillId, 'IDENTITY_MISMATCH');
  const [r] = found;
  if (r.ok !== true) rejectState(r.state);
  if (skillId) {
    check(typeof r.observedAt === 'string' && Number.isFinite(Date.parse(r.observedAt)) &&
      iso(Date.parse(r.observedAt)) === r.observedAt);
    check(r.source === 'F02/' + j.source, 'IDENTITY_MISMATCH');
    if (skillId !== PROFILE)
      check(r.noteId === j.noteId && r.requestedDay === j.day && r.requestConsumed === true, 'IDENTITY_MISMATCH');
    if (skillId === PROFILE) j.observedAt = r.observedAt;
  }
  return r;
}

function takeTab(reply) {
  const d = reply?.details, b = d?.browser;
  if ([d?.code, d?.message, d?.error, b?.code, b?.state].some(assistance) || b?.assistance?.status === 'waiting')
    throw new Stop('ASSISTANCE_REQUIRED');
  check(d && !d.error && d.ok !== false && d.success !== false &&
    !['error','failed','failure','partial_failure','timeout'].includes(d.status) &&
    b?.ok !== false && b?.success !== false && !b?.error, 'LOOM_FAILED');
  const ids = [d.targetId, b?.targetId, d.tabId, b?.tabId].filter(x => x != null);
  check(ids.length && ids.every(x => typeof x === 'string' && /^browser:[0-9]{1,16}$/.test(x) && x === ids[0]) &&
    [d.appId, b?.appId].every(x => x == null || x === APP), 'IDENTITY_MISMATCH');
  return ids[0];
}

function candidate(j, r) {
  const [aid, series] = SOURCES[j.source];
  check(r.profileIdentityVerified === true && r.authorId === aid && r.series === series, 'IDENTITY_MISMATCH');
  const rows = r.candidates;
  check(Array.isArray(rows) && rows.length <= 30 && rows.length === r.candidateCount);
  if (r.state === 'PARTIAL') throw new Stop('PARTIAL');
  check(r.state === (rows.length ? 'CANDIDATES_PRESENT' : 'NO_MATCH_IN_OBSERVED_SCOPE'));
  const matches = rows.filter(x => x.titleMonthDay === j.day.slice(5) &&
    (x.titleYear === null || x.titleYear === j.day.slice(0, 4)));
  check(matches.length <= 1 && !matches.some(x => x.issues?.includes('DUPLICATE_DATE_REVIEW')), 'DUPLICATE_DATE_REVIEW');
  if (!matches.length) {
    if (j.source === 'S01') {
      const undated = rows.filter(x => x.titleMonthDay === null &&
        (x.titleYear === null || x.titleYear === undefined) && x.idDateHint === j.day);
      check(undated.length <= 1, 'DUPLICATE_DATE_REVIEW');
      if (undated.length === 1) {
        const [u] = undated;
        check(u.series === series && hex(u.noteId, 24) && u.noteId !== aid, 'IDENTITY_MISMATCH');
        check(cst(parseInt(u.noteId.slice(0, 8), 16) * 1000).slice(0, 10) === j.day, 'DATE_HINT_CONFLICT_REVIEW');
        check(u.state === 'DATE_UNVERIFIED' && Array.isArray(u.issues) && !u.issues.length &&
          u.dateState === 'ID_HINT_ONLY' && u.coverCount === 1 && typeof u.coverVisible === 'boolean', 'REVIEW_REQUIRED');
        return { ...u, allowUndatedReview: true };
      }
    }
    if (rows.some(x => x.idDateHint === j.day && x.state === 'REVIEW_REQUIRED')) throw new Stop('REVIEW_REQUIRED');
    throw new Stop('NO_MATCH_IN_OBSERVED_SCOPE');
  }
  const [x] = matches;
  check(x.series === series && hex(x.noteId, 24) && x.noteId !== aid, 'IDENTITY_MISMATCH');
  check(x.idDateHint === j.day && cst(parseInt(x.noteId.slice(0, 8), 16) * 1000).slice(0, 10) === j.day, 'DATE_HINT_CONFLICT_REVIEW');
  check(x.state === 'TITLE_CANDIDATE' && Array.isArray(x.issues) && !x.issues.length &&
    x.dateState === (x.titleYear ? 'TITLE_YEAR_EXPLICIT' : 'TITLE_MONTH_DAY_ONLY') &&
    x.coverCount === 1 && typeof x.coverVisible === 'boolean', 'REVIEW_REQUIRED');
  return { ...x, allowUndatedReview: false };
}

async function discover(call, j) {
  let x = candidate(j, (await skill(call, j, PROFILE)).r);
  if (x.coverVisible === false) {
    admit(j.day);
    const projection = {
      source: j.source, day: j.day, noteId: x.noteId,
      allowUndatedReview: x.allowUndatedReview === true
    };
    const code = `return (${revealCover.toString()})(${JSON.stringify(projection)});`;
    const raw = await call({
      command: 'ExecuteAction', appId: APP, actionId: 'runtime_execute_script',
      params: { targetId: j.tab, executionWorld: 'ISOLATED', code }
    });
    const r = receipt(raw, j);
    check(r.state === 'READY' && r.noteId === x.noteId && r.source === j.source &&
      r.day === j.day && r.scrolls === 1 && r.clicked === false &&
      r.coverVisible === true && r.centerHitVerified === true &&
      Number.isFinite(r.epoch) && r.epoch > 0, 'COVER_NOT_VISIBLE');

    // Rediscover exactly once. No recursive reveal, even if the cover moved again.
    const after = candidate(j, (await skill(call, j, PROFILE)).r);
    check(after.noteId === x.noteId && after.dateState === x.dateState &&
      after.titleMonthDay === x.titleMonthDay && after.titleYear === x.titleYear &&
      after.allowUndatedReview === x.allowUndatedReview,
      'IDENTITY_MISMATCH');
    check(after.coverVisible === true, 'COVER_NOT_VISIBLE');
    j.epoch = r.epoch;
    x = after;
  }
  check(x.coverVisible === true, 'REVIEW_REQUIRED');
  admit(j.day);
  j.noteId = x.noteId;
  j.allowUndatedReview = x.allowUndatedReview === true;
  j.dateState = j.allowUndatedReview ? 'DATE_UNVERIFIED' : x.dateState;
}
// Serialized only from this fixed function and locally projected, validated values.
// CHECK is a read-only preflight, never a note-step action.
function handoff(p) {
  const out = (state, more) => ({ schema: 'F02-HANDOFF-1', ok: state === 'READY', state, ...more });
  if (location.origin !== 'https://www.xiaohongshu.com') return out('ORIGIN_MISMATCH');
  if (document.visibilityState !== 'visible') return out('FOREGROUND_REQUIRED');
  if (document.activeElement?.matches('input,textarea,[contenteditable=true]')) return out('USER_EDITING');
  if (/安全验证|请完成验证|访问过于频繁|请先登录/.test(document.body?.innerText || ''))
    return out('ASSISTANCE_REQUIRED');
  const key = Symbol.for('vcp.f02.step.request.v1'), read = Symbol.for('vcp.f02.read.request.v2');
  const owner = Symbol.for('vcp.f02.step.owner.v1'), lock = Symbol.for('vcp.f02.step.busy.v1');
  const has = k => Object.prototype.hasOwnProperty.call(globalThis, k);
  const at = performance.now(), epoch = performance.timeOrigin;
  const { action, source, noteId, requestedDay, imageIndex } = p;
  if (has(key) || has(lock)) return out('REQUEST_BUSY');
  const profile = '/user/profile/' + p.authorId;
  const path = location.pathname.replace(/\/$/, '');
  const o = globalThis[owner];
  if (action === 'OPEN') {
    if (path !== profile || has(owner) || (p.epoch != null && epoch !== p.epoch))
      return out('PROFILE_START_REQUIRED');
  } else {
    if (epoch !== p.epoch || ![profile + '/' + noteId, '/explore/' + noteId].includes(path) ||
        !o || !Object.isFrozen(o) || o.source !== source || o.noteId !== noteId || o.day !== requestedDay ||
        !o.root?.isConnected || !Number.isFinite(o.openedAt) || o.openedAt < p.since || o.openedAt > at ||
        at - o.openedAt > 1800000 || (p.ownedAt != null && o.openedAt !== p.ownedAt))
      return out('NOT_OWNED_DETAIL');
  }
  const allowUndated = p.allowUndatedReview === true && source === 'F02/S01';
  const discard = action === 'RESTORE' && p.discardContinuation === true;
  if (action === 'CHECK' || discard) {
    const r = globalThis[read];
    if (!has(read) || !r || !Object.isFrozen(r) || r.version !== 2 || r.source !== source ||
        r.noteId !== noteId || r.authorId !== p.authorId || r.requestedDay !== requestedDay ||
        r.allowUndatedReview !== allowUndated || r.imageIndex !== imageIndex || r.part !== p.part ||
        r.startY !== p.startY || r.previousOverlap !== p.previousOverlap ||
        !Number.isFinite(r.issuedAt) || !Number.isFinite(r.expiresAt) || r.issuedAt < o.openedAt ||
        r.issuedAt > at || r.expiresAt <= at || r.expiresAt - r.issuedAt > 300001 ||
        (p.part > 1 && (r.previousEnd !== p.previousEnd || r.expectedWidth !== p.width ||
          r.expectedHeight !== p.height || r.expectedImageCount !== p.count)))
      return out('CONTINUATION_MISMATCH');
    if (!discard) return out('READY', { ownedAt: o.openedAt, epoch });
    // Only the verified, still-owned continuation may be withdrawn.
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, read);
    if (p.ownedAt !== o.openedAt || !Number.isSafeInteger(p.part) ||
        p.part <= 1 || !descriptor || descriptor.value !== r ||
        descriptor.configurable !== true || globalThis[read] !== r ||
        !Reflect.deleteProperty(globalThis, read) || has(read))
      return out('PENDING_IMAGE_REQUEST_PRESERVED');
  }
  if (has(read)) return out('PENDING_IMAGE_REQUEST_PRESERVED');
  if (!['OPEN', 'MOVE', 'RESTORE'].includes(action)) return out('INVALID_ACTION');
  const req = { version: 1, action, source, noteId, requestedDay, allowUndatedReview: allowUndated,
    issuedAt: at, expiresAt: at + 300000 };
  if (action !== 'RESTORE') req.imageIndex = imageIndex;
  if (action === 'MOVE') {
    Object.freeze(p.prior.sourceSize);
    Object.freeze(p.prior.crop);
    req.prior = Object.freeze(p.prior);
  }
  Object.freeze(req);
  Object.defineProperty(globalThis, key, { value: req, configurable: true, enumerable: false, writable: false });
  setTimeout(() => { if (globalThis[key] === req) delete globalThis[key]; }, 300000);
  return out('READY', { epoch, issuedAt: at });
}

async function prepare(call, j, action, index) {
  const p = { action, source: 'F02/' + j.source, authorId: SOURCES[j.source][0],
    noteId: j.noteId, requestedDay: j.day, imageIndex: index,
    allowUndatedReview: j.allowUndatedReview === true,
    epoch: j.epoch, since: j.since, ownedAt: j.ownedAt };
  if (action === 'CHECK') Object.assign(p, j.expected);
  if (action === 'RESTORE' && j.expected && j.discardContinuation === true)
    Object.assign(p, j.expected, { discardContinuation: true });
  if (action === 'MOVE') p.prior = j.prior;
  const code = `return (${handoff.toString()})(${JSON.stringify(p)});`;
  const raw = await call({ command: 'ExecuteAction', appId: APP, actionId: 'runtime_execute_script',
    params: { targetId: j.tab, executionWorld: 'ISOLATED', code } });
  const r = receipt(raw, j);
  check(r.state === 'READY' && Number.isFinite(r.epoch) && r.epoch > 0);
  if (action === 'OPEN') {
    check(Number.isFinite(r.issuedAt) && r.issuedAt >= 0);
    check(j.epoch == null || j.epoch === r.epoch, 'PROFILE_START_REQUIRED');
    j.epoch = r.epoch;
    j.since = r.issuedAt;
  } else {
    check(r.epoch === j.epoch, 'NOT_OWNED_DETAIL');
    if (action === 'CHECK') {
      check(Number.isFinite(r.ownedAt) && r.ownedAt >= j.since &&
        (j.ownedAt == null || r.ownedAt === j.ownedAt), 'NOT_OWNED_DETAIL');
      j.ownedAt = r.ownedAt;
    }
  }
}

async function skill(call, j, id) {
  // The source and logical action are trusted capture state, never caller-selected skill IDs.
  const skillId = id;
  const raw = await call({ command: 'ExecuteSkill', appId: APP, skillId,
    mode: 'sync', inputs: { tabId: j.tab } });
  return { r: receipt(raw, j, skillId), content: id === IMAGE ? raw.content : undefined };
}

async function step(call, j, action, index) {
  await prepare(call, j, action, index);
  const { r } = await skill(call, j, STEP);
  check(r.action === action && r.clicked === true);
  if (action === 'RESTORE') {
    check(r.state === 'PROFILE_RESTORED' && r.detailVisible === false &&
      r.readStateResidual === false && r.ownershipResidual === false);
    return;
  }
  check(r.state === 'READ_REQUEST_READY' && r.activeIndex === index && r.stableGeometry === true &&
    r.authorNameAndAvatarMatch === true && isInt(r.logicalImageCount, 1, 30) &&
    index < r.logicalImageCount && Array.isArray(r.naturalSize) && r.naturalSize.length === 2 &&
    isInt(r.naturalSize[0], 1, 8192) && isInt(r.naturalSize[1], 1, 65536));
  check(j.allowUndatedReview
    ? (j.source === 'S01' && r.dateState === 'DATE_UNVERIFIED')
    : ['TITLE_YEAR_EXPLICIT','TITLE_MONTH_DAY_ONLY'].includes(r.dateState), 'DATE_UNVERIFIED');
  if (action === 'MOVE') check(r.initialIndex === index - 1 && r.previousChecksumVerified === true &&
    r.logicalImageCount === j.count && r.direction === 'right', 'CONTINUATION_MISMATCH');
  j.count = r.logicalImageCount;
  j.expected = { imageIndex: index, part: 1, startY: 0, previousOverlap: null,
    width: r.naturalSize[0], height: r.naturalSize[1], count: j.count };
  j.prior = null;
}

function png(content, r, w, h) {
  const images = Array.isArray(content) && content.filter(x => x?.type === 'image_url');
  const url = images?.[0]?.image_url?.url;
  check(images?.length === 1 && typeof url === 'string' && url.length === r.encodedChars &&
    url.length <= 4194304 && url.startsWith('data:image/png;base64,'), 'INVALID_PNG');
  const body = url.slice(22);
  const bytes = Buffer.from(body, 'base64');
  check(bytes.length >= 45 && bytes.toString('base64') === body &&
    bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
    bytes.toString('ascii', 12, 16) === 'IHDR' && bytes.readUInt32BE(16) === w &&
    bytes.readUInt32BE(20) === h && bytes.subarray(-12).toString('hex') === '0000000049454e44ae426082', 'INVALID_PNG');
  return [{ type: 'image_url', image_url: { url } }];
}

async function read(call, j) {
  const e = j.expected;
  await prepare(call, j, 'CHECK', e.imageIndex);
  const { r, content } = await skill(call, j, IMAGE);
  check(r.state === 'NATIVE_PNG_PART_READY' && r.authorHeaderVerified === true &&
    r.authorNameAndAvatarMatch === true && r.stableGeometry === true && r.scale === 1);
  check(j.allowUndatedReview
    ? (j.source === 'S01' && r.dateState === 'DATE_UNVERIFIED')
    : ['TITLE_MONTH_DAY_ONLY','TITLE_YEAR_EXPLICIT'].includes(r.dateState), 'DATE_UNVERIFIED');
  check(r.imageIndex === e.imageIndex && r.logicalImageCount === j.count && r.part === e.part &&
    same(r.sourceSize, [e.width, e.height]) && Array.isArray(r.crop) && r.crop.length === 4, 'CONTINUATION_MISMATCH');
  const [x, y, w, h] = r.crop;
  const end = y + h;
  check(x === 0 && y === e.startY && w === e.width && isInt(h, 1, 1920) && w * h <= 3000000 &&
    end === r.endExclusive && end <= e.height && r.done === (end === e.height) &&
    r.continuationPending === !r.done && hex(r.fullPartChecksum, 8), 'CONTINUATION_MISMATCH');
  const overlap = Math.min(384, Math.floor(Math.min(1920, Math.floor(3000000 / w)) / 5));
  check(r.overlapRows === Math.min(overlap, h) && hex(r.bottomChecksum, 8) && hex(r.topChecksum, 8) &&
    (e.part === 1 || (r.topChecksum === e.previousOverlap && end > e.previousEnd)), 'CONTINUATION_MISMATCH');
  check(r.done ? r.nextStartY === null && r.nextExpectedOverlap === null :
    e.part < 100 && r.nextStartY === end - overlap && r.nextStartY > y &&
    r.nextExpectedOverlap === r.bottomChecksum, 'CONTINUATION_MISMATCH');
  const image = png(content, r, w, h);
  j.observedAt = r.observedAt;
  j.imageIndex = r.imageIndex;
  j.part = r.part;
  j.dateState = r.dateState;
  // S02's requested product is the complete first-image TOP20 table.
  // r.done still requires every pixel row of that image to be captured.
  j.done = r.done && (r.imageIndex + 1 === j.count ||
    (j.top20Only && j.source === 'S02' && r.imageIndex === 0));
  j.expected = r.done ? null : { ...e, startY: r.nextStartY, part: r.part + 1,
    previousEnd: r.endExclusive, previousOverlap: r.nextExpectedOverlap };
  // No reply, page text, encoded bytes or caller-supplied prior retained.
  j.prior = r.done && !j.done ? {
    ok: r.ok, done: r.done, continuationPending: r.continuationPending, source: r.source,
    noteId: r.noteId, requestedDay: r.requestedDay, imageIndex: r.imageIndex,
    logicalImageCount: r.logicalImageCount, sourceSize: [...r.sourceSize],
    endExclusive: r.endExclusive, crop: [...r.crop], fullPartChecksum: r.fullPartChecksum
  } : null;
  j.cursor = j.done ? null : randomUUID();
  j.state = j.done ? 'CAPTURE_COMPLETE' : 'NATIVE_PNG_PART_READY';
  j.ok = true;
  return {
    image,
    segment:{
      sourceSize:[e.width,e.height],
      crop:[x,y,w,h],
      overlapRows:r.overlapRows,
      topChecksum:r.topChecksum,
      bottomChecksum:r.bottomChecksum,
      fullPartChecksum:r.fullPartChecksum,
      imageDone:r.done
    }
  };
}

function result(j = {}, error, content) {
  return { ok: !error && j.ok === true, state: error || j.state, jobId: j.id ?? null,
    cursor: error ? null : j.cursor ?? null, day: j.day ?? null, source: j.source ?? null,
    noteId: j.noteId ?? null, observedAt: j.observedAt ?? null,
    dateState: error === 'DATE_UNVERIFIED' ? error : j.dateState ?? null,
    imageIndex: j.imageIndex ?? null, part: j.part ?? null, done: j.done === true,
    ...(content ? { content } : {}) };
}

function createCapture({ loom, s02Top20Only = false } = {}) {
  let job, busy = false, outstanding = false;
  async function call(args) {
    check(!outstanding, 'BUSY');
    outstanding = true;
    let timer;
    // A timed-out action may still have clicked. Release only when that actual call settles.
    const pending = Promise.resolve().then(() => loom(args)).finally(() => { outstanding = false; });
    try {
      const raw = await Promise.race([pending, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Stop('LOOM_TIMEOUT_NO_REPLAY')), 30000);
      })]);
      if ([raw?.code, raw?.message, raw?.error, raw?.error?.code, raw?.error?.message].some(assistance))
        throw new Stop('ASSISTANCE_REQUIRED');
      check(raw && !raw.isError && raw.ok !== false && raw.success !== false && !raw.error &&
        !['error','failed','failure','partial_failure','timeout'].includes(raw.status), 'LOOM_FAILED');
      return raw;
    } catch (err) {
      if (err instanceof Stop) throw err;
      throw new Stop([err?.code, err?.message, err].some(assistance) ? 'ASSISTANCE_REQUIRED' : 'LOOM_FAILED');
    } finally { clearTimeout(timer); }
  }
  async function handle(req, capacityCursor) {
    if (busy) return result(undefined, 'BUSY');
    busy = true;
    let j;
    try {
      const { command, day, source, jobId, cursor } = req || {};
      if (typeof loom !== 'function' || !['StartCapture','NextCapture','CaptureStatus','FinishCapture'].includes(command))
        return result(undefined, 'UNAVAILABLE');
      const now = Date.now();
      if (job && (now >= job.until || now < job.created)) job = undefined;
      if (command === 'StartCapture') {
        admit(day);
        check(typeof source === 'string' && Object.hasOwn(SOURCES, source), 'INVALID_SOURCE');
        if (outstanding || (job?.ok && job.state !== 'PROFILE_RESTORED')) return result(undefined, 'BUSY');
        j = job = { id: randomUUID(), day, source, created: now, count: 0, steps: 0,
          top20Only: source === 'S02' && s02Top20Only === true };
        const url = 'https://www.xiaohongshu.com/user/profile/' + SOURCES[source][0];
        j.tab = takeTab(await call({ command: 'OpenVCPChatBrowser', url }));
        await discover(call, j);
        await step(call, j, 'OPEN', 0);
      } else {
        if (!job || job.id !== jobId) return result(undefined, 'JOB_NOT_FOUND');
        if (command === 'CaptureStatus') return result(job);
        if (!job.ok || job.state === 'PROFILE_RESTORED') return result(job, 'JOB_TERMINAL');
        if (command === 'FinishCapture') {
          const discard = capacityCursor !== undefined;
          if (discard && (outstanding || job.done !== false ||
              job.state !== 'NATIVE_PNG_PART_READY' ||
              typeof capacityCursor !== 'string' || !capacityCursor ||
              job.cursor !== capacityCursor ||
              (job.expected && !(job.expected.part > 1))))
            return result(job, 'CURSOR_MISMATCH');
          if (job.expected && !discard)
            return result(job, 'PENDING_IMAGE_REQUEST_PRESERVED');
          if (job.ownedAt == null) return result(job, 'NOT_OWNED_DETAIL');
          j = job;
          j.cursor = null;
          j.discardContinuation = discard && !!j.expected;
          await step(call, j, 'RESTORE');
          j.expected = j.prior = null;
          j.discardContinuation = false;
          j.state = 'PROFILE_RESTORED';
          return result(j);
        }
        if (!job.cursor || cursor !== job.cursor) return result(job, 'CURSOR_MISMATCH');
        j = job;
        j.cursor = null;
        admit(j.day);
        check(j.steps < 100, 'STEP_LIMIT');
        if (j.prior) await step(call, j, 'MOVE', j.imageIndex + 1);
      }
      j.steps++;
      const {image,segment} = await read(call, j);
      return {...result(j, null, image),segment,
        ...(j.top20Only && j.count > 1 ? {
          captureScope: 'S02_FIRST_IMAGE_TOP20',
          logicalImageCount: j.count
        } : {})};
    } catch (err) {
      const error = err instanceof Stop ? err.message : 'INVALID_RECEIPT';
      if (!j) return result(undefined, error);
      j.ok = false;
      j.state = error;
      j.cursor = j.prior = j.expected = null;
      if (error === 'DATE_UNVERIFIED') j.dateState = error;
      return result(j);
    } finally {
      if (j) j.until = Math.min(j.created + 1500000, Date.now() + 270000);
      busy = false;
    }
  }
  return { handle };
}

module.exports = { createCapture };