'use strict';

const fs = require('node:fs');
const { join } = require('node:path');
const guards = require('./guards');
const client = require('./client');

function parseEnvFile(text) {
  const env = Object.create(null);
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?(KIMI_[A-Z0-9_]+)\s*=\s*(.*)$/);
    if (!m) continue;
    const v = m[2].trim();
    const quote = v.match(/^(["'])(.*?)\1\s*(?:#.*)?$/);
    if (!quote && /^["']/.test(v)) throw new Error('Kimi config.env 引号未正确闭合');
    env[m[1]] = quote ? quote[2] : v.replace(/#.*$/, '').trim();
  }
  return env;
}

const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
function parseParams(raw) {
  if (raw === undefined) return {};
  let v = raw;
  if (typeof v === 'string') {
    if (v.length > 1048576) throw new Error('params 超过长度限制');
    try { v = JSON.parse(v); } catch { throw new Error('params 不是合法 JSON'); }
  }
  if (!record(v)) throw new Error('params 必须为对象或 JSON 对象字符串');
  return v;
}

function truncate(text, max) {
  if (text.length <= max) return text;
  const marker = '\n…（已截断）';
  const suffix = marker.length <= max ? marker : '…';
  return text.slice(0, max - suffix.length).replace(/[\uD800-\uDBFF]$/, '') + suffix;
}

// Only inline text; no host paths, file names, binary payloads or disk writes.
function previewFiles(files, safe) {
  const previews = [];
  for (const f of files.slice(0, 24)) {
    if (!record(f) || f.base64 || f.is_base64 || /base64/i.test(`${f.encoding ?? ''} ${f.type ?? ''}`)) continue;
    const mime = f.mime_type ?? f.content_type ?? f.mime;
    if (mime && !/^(?:text\/|application\/(?:csv|json)\b)/i.test(mime)) continue;
    const v = f.text ?? f.content ?? f.data;
    if (typeof v !== 'string' || !v.trim() || /^\s*data:/i.test(v) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(v)) continue;
    const compact = v.replace(/\s/g, '');
    if (compact.length >= 8 && /^[A-Za-z0-9+/_-]+={0,2}$/.test(compact)) continue;
    previews.push(truncate(safe(v), 2000));
    if (previews.length === 3) break;
  }
  return previews.map((v, i) => `文件文本预览 ${i + 1}：\n${v}`).join('\n\n');
}

function listSources(env) {
  const { enabled, start, end } = guards.getOosConfig(env);
  const policy = (source, label) => `${label}：${client.budgetPolicy(source, env).map(client.pct).join(' / ')}（5h / 7d）`;
  return [
    '当前只读数据源白名单：',
    ...guards.allowedSources(env).map(source => {
      const [tier, use] = Object.hasOwn(guards.SOURCES, source) ? guards.SOURCES[source] : ['常规门禁', '自定义数据源'];
      return `- ${source}：${tier}；${use}`;
    }),
    '默认排除 wind（欠费）与 dongcai（共享日限易耗尽）。',
    policy('', '常规阈值'), policy('finance_research', '研报阈值'),
    `OOS：${enabled ? `开启，阻断 ${start} 至 ${end}（含边界）` : '已关闭'}`,
  ].join('\n');
}

function usageText(u, env) {
  return ['', 'finance_research'].map(source => {
    let state = '通过';
    const caps = client.budgetPolicy(source, env);
    try { client.checkBudgetGate(source, u, env); } catch { state = 'BUDGET_GATE_BLOCKED'; }
    return `${source || '常规源'}：${state}\n${client.describeUsage(u, caps)}`;
  }).join('\n\n');
}

function docText(o) {
  const d = record(o) ? o.result ?? o : o;
  if (typeof d === 'string' && d.trim()) return d;
  const text = d?.markdown ?? d?.description ?? d?.text ?? client.extractChannelText(d);
  if (typeof text === 'string' && text.trim()) return text;
  throw new Error('Kimi 上游没有返回可用的文档文本');
}

async function handleCommand(input, env = process.env, fetchImpl = globalThis.fetch) {
  const scope = client.commandScope();
  let max = 12000;
  const safe = s => client.sanitizeError(s, scope.secrets);
  try {
    if (!record(input)) throw new Error('输入必须是 JSON 对象');
    max = Number(env.KIMI_MAX_OUTPUT_CHARS ?? 12000);
    if (!Number.isInteger(max) || max < 1 || max > 100000) {
      max = 12000;
      throw new Error('KIMI_MAX_OUTPUT_CHARS 须为 1–100000 的整数');
    }
    const command = input.command ?? (Object.hasOwn(input, 'api_name') ? 'call' : Object.hasOwn(input, 'source') ? 'get_desc' : 'list_sources');
    let text, cite = '';
    if (command === 'list_sources') text = listSources(env);
    else if (command === 'check_usage') text = usageText(await client.fetchUsage(env, fetchImpl, scope), env);
    else if (command === 'get_desc' || command === 'call') {
      const source = guards.requireSource(input.source, env);
      if (command === 'get_desc') {
        text = docText(await client.callKimiEndpoint('get_data_source_desc', { name: source }, env, fetchImpl, scope));
      } else {
        const api = typeof input.api_name === 'string' ? input.api_name.trim() : '';
        if (!api || api.length > 160 || /[\x00-\x1f\x7f]/.test(api)) throw new Error('api_name 必须为非空的有效名称');
        const params = parseParams(input.params);
        guards.enforceOos(params, env);
        const o = await client.callKimiEndpoint('call_data_source_tool', {
          data_source_name: source, api_name: api, params: guards.normalizeVirtualPaths(params),
        }, env, fetchImpl, scope);
        const previews = previewFiles([...(Array.isArray(o.files) ? o.files.slice(0, 24) : []),
          ...(Array.isArray(o.result?.files) ? o.result.files.slice(0, 24) : [])], safe);
        text = [client.extractChannelText(o.result), previews].filter(Boolean).join('\n\n') || '上游成功，未返回可展示文本。';
        cite = `\n\n来源：KimiDatasource / ${source} / ${api}（数据由上游提供）`;
      }
    } else throw new Error('command 仅支持 list_sources / check_usage / get_desc / call');
    cite = safe(cite);
    const fitted = cite && max > cite.length + 12 ? truncate(safe(text), max - cite.length) + cite : truncate(safe(text) + cite, max);
    return { status: 'success', result: { content: [{ type: 'text', text: fitted }] } };
  } catch (err) {
    return { status: 'error', error: truncate(safe(err), max) };
  }
}

async function main(stdin = process.stdin, stdout = process.stdout, env = process.env, fetchImpl = globalThis.fetch) {
  let response;
  try {
    stdin.setEncoding('utf8');
    let text = '';
    for await (const chunk of stdin) {
      text += chunk;
      if (text.length > 1048576) throw new Error('stdin 超过长度限制');
    }
    let input;
    try { input = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw new Error('stdin 不是合法 JSON'); }
    let config = '';
    try { config = fs.readFileSync(join(__dirname, 'config.env'), 'utf8'); }
    catch (err) { if (err.code !== 'ENOENT') throw new Error('无法读取 Kimi 插件配置'); }
    response = await handleCommand(input, { ...parseEnvFile(config), ...env }, fetchImpl);
  } catch (err) {
    response = { status: 'error', error: client.sanitizeError(err) };
  }
  stdout.write(JSON.stringify(response) + '\n');
}

module.exports = { main, handleCommand, parseEnvFile };
if (require.main === module) void main();