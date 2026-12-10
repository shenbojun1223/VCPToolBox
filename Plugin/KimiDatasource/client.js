'use strict';

const fs = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const windows = ['5h', '7d'];
const ascii = v => typeof v === 'string' ? v.replace(/[^\x20-\x7e]/g, '').trim().slice(0, 256) : '';
const validRatio = n => Number.isFinite(n) && n >= 0 && n <= 1;
const ratios = u => windows.map(w => u?.[`limit_${w}`]?.used_ratio);
const unavailable = why => new Error(`BUDGET_GATE_BLOCKED：双窗额度不可用（${why}）；可回退 VSearch / UrlFetch`);

function loadCpaCredential(env = {}) {
  const dir = env.KIMI_CPA_AUTH_DIR?.trim() || 'C:\\VCP\\CLIProxyAPI\\auths';
  const file = env.KIMI_CPA_AUTH_FILE?.trim();
  let paths;
  try {
    paths = file ? [file] : fs.readdirSync(dir).filter(n => /^kimi.*\.json$/i.test(n)).map(n => join(dir, n));
  } catch { throw new Error('无法读取 CPA Kimi 凭据目录'); }
  let best;
  for (const p of paths.sort()) {
    try {
      const st = fs.lstatSync(p);
      if (!st.isFile() || st.size > 1048576 || /\.lock(?:\.json)?$/i.test(p)) continue;
      const o = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
      const token = o.access_token?.trim();
      if (o.disabled === true || !token || !/^[!-~]+$/.test(token)) continue;
      const v = o.last_refresh;
      const t = typeof v === 'number' ? v * (v < 1e12 ? 1000 : 1) : Date.parse(v);
      const rank = Number.isFinite(t) ? t : st.mtimeMs;
      if (!best || rank > best.rank || (rank === best.rank && st.mtimeMs > best.mtime)) {
        best = { o, token, rank, mtime: st.mtimeMs };
      }
    } catch { /* Malformed or rotated candidate. */ }
  }
  if (!best) throw new Error('未找到可用的 CPA Kimi 凭据');
  const { o, token } = best;
  const url = URL.parse(o.base_url ?? 'https://api.kimi.com/coding');
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('CPA Kimi base_url 必须是无认证信息、查询或片段的 HTTPS URL');
  }
  return { token, base: url.href.replace(/\/+$/, ''), refresh: o.refresh_token, id: ascii(o.device_id) || randomUUID() };
}

function sanitizeError(msg, secret = []) {
  let s = typeof msg === 'string' ? msg : String(msg?.message ?? 'Kimi 请求失败');
  const keys = typeof secret === 'string' ? [secret] : [...secret];
  for (const k of keys.filter(Boolean).sort((a, b) => b.length - a.length)) {
    for (const v of new Set([k, JSON.stringify(k).slice(1, -1)])) s = s.split(v).join('[已隐藏]');
  }
  return s.replace(/\bBearer[ \t]+[^\s"',;]+/gi, '[已隐藏]')
    .replace(/\b(?:access_token|refresh_token)\b(?:"?\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'[^']*'|\S+))?/gi, '[已隐藏]');
}

const { pct, describeUsage } = require('./guards');

function budgetPolicy(source, env = {}) {
  const high = source === 'finance_research';
  return windows.map((w, i) => {
    const key = `KIMI_${high ? 'RESEARCH_' : ''}MAX_${w.toUpperCase()}_RATIO`;
    const v = env[key] ?? (high ? [0.45, 0.60] : [0.65, 0.75])[i];
    if (!String(v).trim() || !validRatio(Number(v))) throw unavailable(`${key} 须为 0–1`);
    return Number(v);
  });
}

function checkBudgetGate(source, usage, env) {
  const caps = budgetPolicy(source, env);
  const used = ratios(usage);
  if (!used.every(validRatio)) throw unavailable('缺少有效的 5h / 7d used_ratio');
  if (used.some((n, i) => n >= caps[i])) {
    throw new Error(`BUDGET_GATE_BLOCKED：已达到阈值\n${describeUsage(usage, caps)}\n可回退 VSearch / UrlFetch`);
  }
}

const commandScope = () => ({ deadline: performance.now() + 42000, secrets: new Set() });
function credential(env, scope) {
  const c = loadCpaCredential(env);
  scope.secrets.add(c.token);
  if (typeof c.refresh === 'string' && c.refresh) scope.secrets.add(c.refresh);
  return c;
}

async function exchange(route, payload, c, env, fetchImpl, scope) {
  const n = Number(env.KIMI_TIMEOUT_MS ?? 30000);
  if (!Number.isInteger(n) || n < 1000 || n > 40000) throw new Error('KIMI_TIMEOUT_MS 须为 1000–40000 的整数');
  const ms = Math.min(n, Math.floor(scope.deadline - performance.now()));
  if (ms < 1) throw new Error('Kimi 命令超时');
  const ctrl = new AbortController();
  const work = async () => {
    const r = await fetchImpl(`${c.base}/v1/${route}`, {
      method: payload ? 'POST' : 'GET', redirect: 'error', signal: ctrl.signal,
      body: payload ? JSON.stringify(payload) : undefined,
      headers: {
        Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json',
        'X-Msh-Tool-Call-Id': randomUUID(), 'X-Msh-Platform': 'kimi-code-cli', 'X-Msh-Version': '3.4.0',
        'X-Msh-Device-Name': ascii(os.hostname()), 'X-Msh-Device-Model': ascii(os.arch()),
        'X-Msh-Os-Version': ascii(os.release()), 'X-Msh-Device-Id': c.id, 'User-Agent': 'kimi-datasource/3.4.0',
      },
    });
    const { status, ok } = r;
    if (status === 401 || (route === 'usages' && status !== 200)) {
      void r.body?.cancel().catch(() => {});
      return { status, ok };
    }
    try { return { status, ok, body: await r.json() }; } catch { return { status, ok }; }
  };
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { reject(new Error('Kimi 请求超时')); ctrl.abort(); }, ms);
  });
  const failed = () => { throw new Error('Kimi 网络请求失败'); };
  try { return await Promise.race([timeout, work().catch(failed)]); }
  finally { clearTimeout(timer); }
}

async function fetchUsage(env = {}, fetchImpl = globalThis.fetch, scope = commandScope(), initial, retry = true) {
  let c, r;
  try {
    c = initial || credential(env, scope);
    r = await exchange('usages', null, c, env, fetchImpl, scope);
    if (r.status === 401 && retry) {
      const next = credential(env, scope);
      if (next.token !== c.token) r = await exchange('usages', null, c = next, env, fetchImpl, scope);
    }
  } catch (err) { throw unavailable(sanitizeError(err, scope.secrets)); }
  if (r.status !== 200) throw unavailable(`HTTP ${r.status}`);
  const usage = r.body?.usages;
  if (!r.ok || !ratios(usage).every(validRatio)) throw unavailable('缺少有效的 5h / 7d used_ratio');
  return initial ? { usage, c } : usage;
}

async function callKimiEndpoint(method, params, env = {}, fetchImpl = globalThis.fetch, scope = commandScope()) {
  const call = method === 'call_data_source_tool';
  if (!call && method !== 'get_data_source_desc') throw new Error('不支持的 Kimi 上游方法');
  const gated = async (c, retry) => {
    if (!call) return c;
    const check = await fetchUsage(env, fetchImpl, scope, c, retry);
    checkBudgetGate(params.data_source_name, check.usage, env);
    return check.c;
  };
  const c = await gated(credential(env, scope), true);
  const send = cred => exchange('tools', { method, params }, cred, env, fetchImpl, scope);
  let r = await send(c);
  if (r.status === 401) {
    const next = credential(env, scope);
    if (next.token !== c.token) r = await send(await gated(next, false));
  }
  const o = r.body;
  const record = o && typeof o === 'object' && !Array.isArray(o);
  if (!r.ok || (call ? !record || o.is_success !== true : record && o.is_success === false)) {
    const e = record ? o.error : null;
    const text = typeof e === 'string' ? e : e ? extractChannelText(e) || e.message || JSON.stringify(e) : '';
    throw new Error(sanitizeError(text || (r.ok ? 'Kimi 上游未返回有效成功结果' : `Kimi HTTP ${r.status}`), scope.secrets));
  }
  return o;
}

function extractChannelText(r) {
  for (const k of ['assistant', 'user']) {
    const items = Array.isArray(r?.[k]) ? r[k] : [];
    const text = items.filter(x => x?.type === 'text' && typeof x.text === 'string' && x.text.trim())
      .map(x => x.text).join('\n\n').trim();
    if (text) return text;
  }
  return '';
}

module.exports = {
  loadCpaCredential, fetchUsage, checkBudgetGate, callKimiEndpoint, extractChannelText,
  sanitizeError, budgetPolicy, describeUsage, commandScope, pct,
};