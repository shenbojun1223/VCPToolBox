'use strict';

const SOURCES = Object.freeze({
  stock_finance_data: ['常规门禁', '股票行情、财务与估值数据'],
  cls: ['常规门禁', '财联社快讯与事件脉络'],
  xhcj: ['常规门禁', '新华财经资讯与宏观快讯'],
  gildata: ['常规门禁', '聚源证券与金融结构化数据'],
  finance_research: ['高耗（实测单次约 5.7% 的 5h 配额）', '金融研报与行业研究'],
  tianyancha: ['常规门禁', '企业与工商信息'],
  china_nbs: ['常规门禁', '国家统计局宏观指标'],
  caixin: ['常规门禁', '财新财经新闻'],
  wind: ['默认排除：上游欠费', 'Wind 金融数据'],
  dongcai: ['默认排除：共享日限易耗尽', '东方财富金融数据'],
});
const DEFAULT_SOURCES = Object.freeze(Object.keys(SOURCES).slice(0, 8));
const SOURCE_ID = /^[a-z][a-z0-9_]{0,63}$/;
const PAIRS = [
  ['start_date', 'end_date'], ['startdate', 'enddate'], ['begin_date', 'end_date'],
  ['begtime', 'endtime'], ['start', 'end'], ['start_time', 'end_time'],
  ['publish_date_from', 'publish_date_to'],
];
const TIME_KEYS = new Set(['timestamp', ...PAIRS.flat()]);
const QUERY_KEYS = new Set(['query', 'question', 'keyword', 'title']);

function allowedSources(env = {}) {
  if (env.KIMI_ALLOWED_SOURCES === undefined) return DEFAULT_SOURCES;
  const names = [...new Set(String(env.KIMI_ALLOWED_SOURCES).split(',').map(s => s.trim()).filter(Boolean))];
  if (!names.every(s => SOURCE_ID.test(s))) throw new Error('KIMI_ALLOWED_SOURCES 配置无效');
  return names;
}

function requireSource(source, env) {
  if (typeof source !== 'string' || !source.trim()) throw new Error('缺少 source');
  const name = source.trim();
  if (!allowedSources(env).includes(name)) throw new Error('SOURCE_NOT_ALLOWED：数据源不在白名单，请先使用 list_sources');
  return name;
}

function calendarDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const date = new Date(`${s}T00:00:00Z`);
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === s ? s : null;
}

function getOosConfig(env = {}) {
  const mode = String(env.KIMI_OOS_GUARD_ENABLED ?? 'true').trim().toLowerCase();
  if (!['true', 'false'].includes(mode)) throw new Error('OOS_GUARD_BLOCKED：启用配置必须为 true 或 false');
  const enabled = mode === 'true';
  const start = calendarDate(env.KIMI_OOS_START ?? '2024-01-01');
  const end = calendarDate(env.KIMI_OOS_END ?? '2025-12-31');
  if (enabled && (!start || !end || start > end)) throw new Error('OOS_GUARD_BLOCKED：OOS 窗口配置无效');
  return { enabled, start, end };
}

function dateTokens(value, key) {
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return [];
  const text = String(value).trim();
  if (TIME_KEYS.has(key) && /^(?:\d{10}|\d{13})$/.test(text)) {
    const epoch = Number(text) * (text.length === 10 ? 1000 : 1);
    return [new Date(epoch + 8 * 3600000).toISOString().slice(0, 10)];
  }
  const dates = [];
  for (const m of text.matchAll(/(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)|(?<!\d)(\d{4})(\d{2})(\d{2})(?!\d)/g)) {
    const d = calendarDate(`${m[1] ?? m[4]}-${m[2] ?? m[5]}-${m[3] ?? m[6]}`);
    if (d) dates.push(d);
  }
  return dates;
}

function enforceOos(params, env) {
  const { enabled, start, end } = getOosConfig(env);
  if (!enabled) return;
  const deny = reason => { throw new Error(`OOS_GUARD_BLOCKED：${reason}（保护窗口 ${start} 至 ${end}）`); };
  const before = new Date(Date.parse(`${start}T00:00:00Z`) - 86400000).toISOString().split('T')[0];
  const inWindow = d => start <= d && d <= end;
  const stack = [[params, '']];
  while (stack.length) {
    const [value, key] = stack.pop();
    if (Array.isArray(value)) {
      for (const child of value) stack.push([child, key]);
    } else if (value && typeof value === 'object') {
      const fields = new Map();
      for (const [name, child] of Object.entries(value)) {
        const k = name.toLowerCase();
        if (dateTokens(name, '').some(inWindow)) deny('参数键含受保护日期');
        if (TIME_KEYS.has(k)) fields.set(k, (fields.get(k) ?? []).concat(dateTokens(child, k)));
        stack.push([child, k]);
      }
      for (const [from, to] of PAIRS) {
        for (const s of fields.get(from) ?? []) {
          const ends = fields.get(to) ?? [];
          if (s < start && !ends.length) deny(`请显式指定 end_date <= ${before}（或对应的结束日期字段）`);
          if (s <= end && ends.some(e => e >= start)) deny('查询区间与保护窗口相交');
        }
      }
    } else {
      if (dateTokens(value, key).some(inWindow)) deny('参数含受保护日期');
      if (QUERY_KEYS.has(key) && typeof value === 'string') {
        for (const [year] of value.matchAll(/(?<!\d)\d{4}(?!\d)/g)) {
          if (start.slice(0, 4) <= year && year <= end.slice(0, 4)) deny('自然语言含受保护年份');
        }
      }
    }
  }
}

function normalizeVirtualPaths(value, depth = 0) {
  if (depth > 64) throw new Error('params 嵌套超过 64 层');
  if (Array.isArray(value)) return value.map(v => normalizeVirtualPaths(v, depth + 1));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, v]) => {
    if (!/^(file_path|filepath)$/i.test(key)) return [key, normalizeVirtualPaths(v, depth + 1)];
    if (typeof v === 'string') return [key, '/tmp/vcp_kimi_out.csv'];
    if (Array.isArray(v) && v.every(p => typeof p === 'string')) {
      return [key, v.map((_, i) => `/tmp/vcp_kimi_out_${i + 1}.csv`)];
    }
    throw new Error('file_path / filepath 必须为字符串或字符串数组');
  }));
}

const pct = n => `${(100 * n).toFixed(2)}%`;
function resetTime(s) {
  const n = typeof s === 'string' && /(?:Z|[+-]\d\d:\d\d)$/i.test(s) ? Date.parse(s) + 28800000 : NaN;
  const d = new Date(n);
  return Number.isFinite(+d) ? d.toISOString().slice(0, 19).replace('T', ' ') + ' (UTC+08:00)' : '未知';
}

const describeUsage = (u, caps) => ['5h', '7d'].map((w, i) => {
  const { used_ratio: n, reset_time: t } = u[`limit_${w}`];
  return `${w} 已用 ${pct(n)} / 剩余 ${pct(1 - n)} / 阈值 ${pct(caps[i])} / 重置 ${resetTime(t)}`;
}).join('\n');

module.exports = {
  SOURCES, DEFAULT_SOURCES, allowedSources, requireSource, getOosConfig, enforceOos, normalizeVirtualPaths,
  pct, describeUsage,
};