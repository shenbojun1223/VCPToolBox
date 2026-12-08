#!/usr/bin/env node
const toolCallRecordStore = require('../../modules/toolCallRecordStore');
const {
  formatQueryReport,
  formatDetailReport,
  formatBatchDetailReport
} = require('./toolCallRecordReportFormatter');

const MAX_BATCH_DETAIL_IDS = 20;

function parseInput(raw) {
  if (!raw || !raw.trim()) return {};
  return JSON.parse(raw);
}

function normalizeBoolean(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'boolean') return value;
  const normalized = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'y', '成功', '是'].includes(normalized)) return true;
  if (['false', '0', 'no', 'n', '失败', '否'].includes(normalized)) return false;
  return undefined;
}

const ALL_CALLERS_TOKENS = new Set(['all', '*']);

function firstNonEmptyString(values) {
  for (const value of values) {
    if (value === undefined || value === null) continue;
    const trimmed = String(value).trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function pickRawId(args = {}) {
  for (const candidate of [args.id, args.recordId, args.record_id]) {
    if (candidate === undefined || candidate === null) continue;
    if (Array.isArray(candidate)) {
      if (candidate.length > 0) return candidate;
      continue;
    }
    if (String(candidate).trim() !== '') return candidate;
  }
  return undefined;
}

function isDetailRequested(args = {}) {
  if (normalizeBoolean(args.detail) === true) return true;
  return String(args.mode || '').trim().toLowerCase() === 'detail';
}

function resolveCallerSignature(args = {}, { hasExactId = false } = {}) {
  const explicit = firstNonEmptyString([
    args.callerSignature,
    args.caller_signature,
    args.caller
  ]);
  if (explicit !== undefined) {
    return ALL_CALLERS_TOKENS.has(explicit.toLowerCase()) ? undefined : explicit;
  }

  if (hasExactId) {
    return undefined;
  }

  const implicit = firstNonEmptyString([args.maid, args.valet]);
  if (implicit !== undefined) {
    return ALL_CALLERS_TOKENS.has(implicit.toLowerCase()) ? undefined : implicit;
  }

  return undefined;
}

function buildQuery(args = {}, providedIdList) {
  const idList = Array.isArray(providedIdList)
    ? providedIdList
    : toolCallRecordStore.normalizeIdList(pickRawId(args));
  const id = idList.length === 1 ? idList[0] : (idList.length > 1 ? idList : undefined);
  return {
    id,
    toolName: firstNonEmptyString([args.targetTool, args.toolName, args.tool_name, args.tool]),
    callerSignature: resolveCallerSignature(args, { hasExactId: idList.length > 0 }),
    callerType: firstNonEmptyString([args.callerType, args.caller_type]),
    status: firstNonEmptyString([args.status]),
    success: normalizeBoolean(args.success),
    from: firstNonEmptyString([args.from, args.startTime, args.start_time, args.startedAfter]),
    to: firstNonEmptyString([args.to, args.endTime, args.end_time, args.startedBefore]),
    search: firstNonEmptyString([args.search, args.keyword, args.q]),
    limit: args.limit ?? (idList.length > 1 ? idList.length : undefined),
    offset: args.offset,
    order: args.order,
    detail: isDetailRequested(args)
  };
}

function wantsJsonOutput(args = {}) {
  return String(args.format || args.output || '').trim().toLowerCase() === 'json';
}

function buildFormatterOptions(args = {}) {
  return {
    migrateMultimodal: args.migrateMultimodal !== false && args.migrate_multimodal !== false,
    includeRaw: args.includeRaw === true || args.include_raw === true || String(args.includeRaw || args.include_raw || '').toLowerCase() === 'true',
    maxTextChars: args.maxTextChars || args.max_text_chars,
    maxJsonChars: args.maxJsonChars || args.max_json_chars,
    maxRecords: args.maxRecords || args.max_records || args.limit
  };
}

function runStoreOperationQuietly(operation) {
  const originalLog = console.log;
  console.log = (...args) => {
    console.error(...args);
  };

  try {
    return operation();
  } finally {
    console.log = originalLog;
  }
}

async function main() {
  const chunks = [];
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }

  try {
    const args = parseInput(chunks.join(''));
    runStoreOperationQuietly(() => toolCallRecordStore.initialize());

    const rawId = pickRawId(args);
    const idList = toolCallRecordStore.normalizeIdList(rawId);
    const wantsDetail = isDetailRequested(args);

    if (idList.length > 0 && wantsDetail) {
      if (idList.length === 1) {
        const id = idList[0];
        const record = runStoreOperationQuietly(() => toolCallRecordStore.getRecordById(id));
        if (!record) {
          console.log(JSON.stringify({
            status: 'success',
            result: {
              content: [{ type: 'text', text: `未找到工具调用记录: ${id}` }],
              query: { id },
              record: null
            }
          }));
          return;
        }

        if (wantsJsonOutput(args)) {
          console.log(JSON.stringify({
            status: 'success',
            result: {
              content: [{
                type: 'text',
                text: JSON.stringify({ status: 'success', record }, null, 2)
              }],
              record
            }
          }));
          return;
        }

        const report = formatDetailReport(record, buildFormatterOptions(args));
        console.log(JSON.stringify({
          status: 'success',
          result: {
            content: [{ type: 'text', text: report.markdown }],
            record: report.record,
            assets: report.assets
          }
        }));
        return;
      }

      if (idList.length > MAX_BATCH_DETAIL_IDS) {
        console.log(JSON.stringify({
          status: 'error',
          error: `ToolCallRecordQuery Error: 单次 detail 批量查询最多支持 ${MAX_BATCH_DETAIL_IDS} 个记录ID（当前 ${idList.length} 个），请分批展开。`
        }));
        process.exitCode = 1;
        return;
      }

      const records = runStoreOperationQuietly(() => toolCallRecordStore.getRecordsByIds(idList));
      const foundIds = new Set(records.map(record => record.id));
      const missingIds = idList.filter(id => !foundIds.has(id));

      if (wantsJsonOutput(args)) {
        const payload = {
          status: 'success',
          requestedIds: idList,
          totalRequested: idList.length,
          found: records.length,
          missingIds,
          records
        };
        console.log(JSON.stringify({
          status: 'success',
          result: {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
            requestedIds: idList,
            missingIds,
            records
          }
        }));
        return;
      }

      const report = formatBatchDetailReport(
        records,
        { requestedIds: idList, missingIds },
        buildFormatterOptions(args)
      );
      console.log(JSON.stringify({
        status: 'success',
        result: {
          content: [{ type: 'text', text: report.markdown }],
          requestedIds: idList,
          missingIds: report.missingIds,
          records: report.records,
          assets: report.assets
        }
      }));
      return;
    }

    const query = buildQuery(args, idList);
    const result = runStoreOperationQuietly(() => toolCallRecordStore.queryRecords(query));

    if (wantsJsonOutput(args)) {
      const text = JSON.stringify(result, null, 2);
      console.log(JSON.stringify({
        status: 'success',
        result: {
          content: [{ type: 'text', text }],
          query,
          ...result
        }
      }));
      return;
    }

    const report = formatQueryReport(result, query, buildFormatterOptions(args));
    console.log(JSON.stringify({
      status: 'success',
      result: {
        content: [{ type: 'text', text: report.markdown }],
        query,
        total: result.total,
        limit: result.limit,
        offset: result.offset,
        records: report.records,
        assets: report.assets
      }
    }));
  } catch (error) {
    console.log(JSON.stringify({
      status: 'error',
      error: `ToolCallRecordQuery Error: ${error.message}`
    }));
    process.exitCode = 1;
  } finally {
    toolCallRecordStore.shutdown();
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  MAX_BATCH_DETAIL_IDS,
  ALL_CALLERS_TOKENS,
  parseInput,
  normalizeBoolean,
  firstNonEmptyString,
  pickRawId,
  isDetailRequested,
  resolveCallerSignature,
  buildQuery,
  wantsJsonOutput,
  buildFormatterOptions,
  main
};
