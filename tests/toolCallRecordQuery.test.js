const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const {
  buildQuery,
  resolveCallerSignature,
  isDetailRequested
} = require('../Plugin/ToolCallRecordQuery/ToolCallRecordQuery');

test('defaults callerSignature to outer maid/valet when caller is omitted on list queries', () => {
  const maidQuery = buildQuery({ maid: '赞妮', limit: 5 });
  assert.equal(maidQuery.callerSignature, '赞妮');

  const valetQuery = buildQuery({ valet: 'Kerr', limit: 5 });
  assert.equal(valetQuery.callerSignature, 'Kerr');
});

test('explicit caller overrides outer maid and supports all/* wildcards to query all callers', () => {
  assert.equal(buildQuery({ maid: '赞妮', caller: 'Lucy' }).callerSignature, 'Lucy');
  assert.equal(buildQuery({ maid: '赞妮', caller: 'all' }).callerSignature, undefined);
  assert.equal(buildQuery({ maid: '赞妮', caller: 'ALL' }).callerSignature, undefined);
  assert.equal(buildQuery({ maid: '赞妮', caller: ' * ' }).callerSignature, undefined);
  assert.equal(buildQuery({ maid: '赞妮', callerSignature: 'all' }).callerSignature, undefined);
  assert.equal(buildQuery({ maid: '赞妮', caller_signature: '*' }).callerSignature, undefined);
  assert.equal(resolveCallerSignature({ maid: 'all' }), undefined);
  assert.equal(resolveCallerSignature({ valet: '*' }), undefined);
});

test('exact id query does not implicitly bind outer maid unless caller is explicitly supplied', () => {
  const byIdOnly = buildQuery({
    id: 'tcr-1796268843727-ce398465-8eb8-4d7e-ae9a-ece3b6739f5e',
    maid: '赞妮'
  });
  assert.equal(byIdOnly.id, 'tcr-1796268843727-ce398465-8eb8-4d7e-ae9a-ece3b6739f5e');
  assert.equal(byIdOnly.callerSignature, undefined);

  const byRecordId = buildQuery({
    record_id: '  tcr-123  ',
    maid: '赞妮'
  });
  assert.equal(byRecordId.id, 'tcr-123');
  assert.equal(byRecordId.callerSignature, undefined);

  const byIdWithExplicitCaller = buildQuery({
    id: 'tcr-123',
    maid: '赞妮',
    caller: 'Lucy'
  });
  assert.equal(byIdWithExplicitCaller.callerSignature, 'Lucy');
});

test('recognizes detail/mode flags and tool aliases consistently', () => {
  assert.equal(isDetailRequested({ detail: true }), true);
  assert.equal(isDetailRequested({ detail: 'TRUE' }), true);
  assert.equal(isDetailRequested({ detail: '1' }), true);
  assert.equal(isDetailRequested({ mode: 'DETAIL' }), true);
  assert.equal(isDetailRequested({ detail: false }), false);
  assert.equal(isDetailRequested({ detail: 'false' }), false);

  const q = buildQuery({
    targetTool: 'ServerFileOperator',
    toolName: 'OtherTool',
    mode: 'detail',
    caller: 'all'
  });
  assert.equal(q.toolName, 'ServerFileOperator');
  assert.equal(q.detail, true);
  assert.equal(q.callerSignature, undefined);
});

test('plugin-manifest.json and TVStxt/supertool.txt document caller=all/* and detail=true contract', () => {
  const manifestPath = path.join(REPO_ROOT, 'Plugin', 'ToolCallRecordQuery', 'plugin-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const desc = manifest.capabilities.invocationCommands[0].description;
  assert.match(desc, /传 all 或 \*/);
  assert.match(desc, /targetTool/);

  const supertoolPath = path.join(REPO_ROOT, 'TVStxt', 'supertool.txt');
  const supertool = fs.readFileSync(supertoolPath, 'utf8');
  assert.match(supertool, /ToolCallRecordQuery/);
  assert.match(supertool, /detail\?:true/);
  assert.match(supertool, /caller:'all'/);
  assert.match(supertool, /tcr-\.\.\./);
});