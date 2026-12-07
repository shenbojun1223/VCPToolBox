'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tempLogRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-synchub-toolcards-'));
process.env.VCP_MOBILE_SYNC_LOG_DIR = path.join(tempLogRoot, 'logs');

const database = require('../Plugin/VCPChatSyncHub/core/db');
const logger = require('../Plugin/VCPChatSyncHub/core/logger');
const {
  canonicalizeAssistantSegments,
  canonicalizeMessage,
  canonicalizeNativeToolEvents,
  messageContentHash,
} = require('../Plugin/VCPChatSyncHub/sync/canonical');
const {
  preserveDesktopExtensionsOnMobilePush,
  projectMobileMessage,
} = require('../Plugin/VCPChatSyncHub/sync/projection');
const {
  downloadMessagesStreamRaw,
  uploadMessagesBatchRaw,
} = require('../Plugin/VCPChatSyncHub/sync/message');
const {
  messageHash14,
  registerWire14Routes,
} = require('../Plugin/VCPChatSyncHub/wire14');

const TOPIC_ID = 'toolcards-topic';

function sampleSegments() {
  const seg1 = '先调用计算器核对。';
  const receipt = '\n<<<[ROLE_DIVIDE_USER]>>>\n\n<<<[VCP_TOOL_BATCH_START:2026-11-29]>>>\n42\n<<<[VCP_TOOL_BATCH_END]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n';
  const seg3 = '答案是 42。';
  return {
    content: seg1 + receipt + seg3,
    assistantSegments: [
      { content: seg1 },
      {
        tool_calls: [
          {
            id: 'call_00_calc_1',
            type: 'function',
            function: {
              name: 'vcptools',
              arguments: JSON.stringify({ JEV: '计算【40 + 2】。', maid: 'DeepSeek' }),
            },
          },
          {
            id: 'call_01_calc_2',
            type: 'function',
            function: {
              name: 'vcptools',
              arguments: JSON.stringify({ tool_name: 'SciCalculator', expression: '6*7' }),
            },
          },
        ],
      },
      { content: receipt, receipt: true },
      { content: seg3 },
    ],
  };
}

function sampleNativeEvents() {
  return [
    {
      schema: 1,
      source: 'agy-native',
      requestId: 'chatcmpl-ff764cd2-6aa0-4307-94bb-f9b95a4cb6d5',
      callId: 'step:2',
      revision: 4,
      sequence: 2,
      name: 'manage_task',
      status: 'succeeded',
      evidence: 'transport_reported',
      detailsPolicy: 'withheld',
    },
    {
      schema: 1,
      source: 'agy-native',
      requestId: 'chatcmpl-ff764cd2-6aa0-4307-94bb-f9b95a4cb6d5',
      callId: 'step:3',
      revision: 0,
      sequence: 1,
      name: null,
      status: 'unknown',
      evidence: 'missing_terminal',
      detailsPolicy: 'withheld',
    },
  ];
}

function richAssistantMessage(id = 'asst-rich-1') {
  const { content, assistantSegments } = sampleSegments();
  return {
    id,
    role: 'assistant',
    name: '鲸鱼娘',
    agentId: 'agent-whale',
    content,
    timestamp: 1795962453365,
    finishReason: 'completed',
    assistantSegments,
    nativeToolEvents: sampleNativeEvents(),
  };
}

async function projectOne(rawMessage, options = {}) {
  return projectMobileMessage({
    rawMessage,
    topicId: TOPIC_ID,
    parentId: 'agent-whale',
    ownerType: 'agent',
    db: { prepare() { throw new Error('No attachment database access expected'); } },
    appDataPath: os.tmpdir(),
    fabricateAgentId: false,
    ...options,
  });
}

test('assistantSegments and nativeToolEvents survive canonicalization and projection without changing fingerprints', async () => {
  const raw = richAssistantMessage();
  const before = structuredClone(raw);

  const canonical = canonicalizeMessage(raw, TOPIC_ID);
  assert.deepEqual(canonical.assistantSegments, before.assistantSegments);
  assert.deepEqual(canonical.nativeToolEvents, before.nativeToolEvents);

  const plain = structuredClone(before);
  delete plain.assistantSegments;
  delete plain.nativeToolEvents;
  const plainCanonical = canonicalizeMessage(plain, TOPIC_ID);
  assert.equal(messageContentHash(canonical), messageContentHash(plainCanonical));
  assert.equal(messageHash14(canonical), messageHash14(plainCanonical));

  const projected = await projectOne(JSON.parse(JSON.stringify(canonical)));
  assert.deepEqual(projected.message.assistantSegments, before.assistantSegments);
  assert.deepEqual(projected.message.nativeToolEvents, before.nativeToolEvents);

  const roundTrip = canonicalizeMessage(JSON.parse(JSON.stringify(projected.message)), TOPIC_ID);
  assert.deepEqual(roundTrip.assistantSegments, before.assistantSegments);
  assert.deepEqual(roundTrip.nativeToolEvents, before.nativeToolEvents);
  assert.equal(messageContentHash(roundTrip), messageContentHash(canonical));
  assert.equal(messageHash14(roundTrip), messageHash14(canonical));
  assert.deepEqual(raw, before, 'source message must not be mutated');
});

test('canonicalizeAssistantSegments rejects invalid or mismatched shapes and strips unknown keys', () => {
  const { content, assistantSegments } = sampleSegments();

  // Unknown fields on segments/calls are stripped; receipt:false normalizes cleanly.
  const noisy = structuredClone(assistantSegments);
  noisy[0].extra = 'drop-me';
  noisy[0].receipt = false;
  noisy[1].tool_calls[0].extraCall = 123;
  noisy[1].tool_calls[0].function.extraFn = true;
  const cleaned = canonicalizeAssistantSegments(noisy, 'assistant', content);
  assert.deepEqual(cleaned, assistantSegments);

  // Non-assistant role is ignored.
  assert.equal(canonicalizeAssistantSegments(assistantSegments, 'user', content), null);

  // Flat text mismatch is ignored so stale segments never survive edited text.
  assert.equal(canonicalizeAssistantSegments(assistantSegments, 'assistant', content + ' edited'), null);

  // Malformed shapes return null rather than throwing.
  const badCases = [
    null,
    'not-array',
    [],
    [null],
    [{ tool_calls: [], content: '' }],
    [{ tool_calls: [] }],
    [{ tool_calls: [{ id: 'c1', type: 'function', function: { name: 'vcptools', arguments: '{}' } }], content: 'x' }],
    [{ tool_calls: [{ id: 'c1', type: 'function', function: { name: 'vcptools', arguments: '{}' } }], receipt: true }],
    [{
      tool_calls: [
        { id: 'dup', type: 'function', function: { name: 'vcptools', arguments: '{}' } },
        { id: 'dup', type: 'function', function: { name: 'vcptools', arguments: '{}' } },
      ],
    }],
    [{ tool_calls: [{ id: 'c1', type: 'other', function: { name: 'vcptools', arguments: '{}' } }] }],
    [{ tool_calls: [{ id: 'c1', type: 'function', function: { name: '', arguments: '{}' } }] }],
    [{ tool_calls: [{ id: 'c1', type: 'function', function: { name: 'vcptools', arguments: 42 } }] }],
    [{ content: content, receipt: 'yes' }],
    [{ content: 123 }],
  ];
  for (const bad of badCases) {
    assert.equal(canonicalizeAssistantSegments(bad, 'assistant', content), null);
  }

  // Invalid assistantSegments in canonicalizeMessage is safely omitted without failing the message.
  const msg = canonicalizeMessage({ ...richAssistantMessage(), assistantSegments: [{ content: 'mismatch' }] }, TOPIC_ID);
  assert.equal(Object.hasOwn(msg, 'assistantSegments'), false);
  assert.ok(Array.isArray(msg.nativeToolEvents));
});

test('canonicalizeNativeToolEvents enforces exact schema and strips unknown fields', () => {
  const valid = sampleNativeEvents();
  const noisy = valid.map(item => ({ ...item, unexpected: 'should-drop', args: { secret: true } }));
  assert.deepEqual(canonicalizeNativeToolEvents(noisy, 'assistant'), valid);

  assert.equal(canonicalizeNativeToolEvents(valid, 'user'), null);
  assert.equal(canonicalizeNativeToolEvents([], 'assistant'), null);
  assert.equal(canonicalizeNativeToolEvents('bad', 'assistant'), null);

  const base = valid[0];
  const badItems = [
    { ...base, schema: 2 },
    { ...base, source: 'other' },
    { ...base, requestId: 'bad id with spaces' },
    { ...base, callId: '' },
    { ...base, revision: -1 },
    { ...base, sequence: 0 },
    { ...base, status: 'completed' },
    { ...base, detailsPolicy: 'exposed' },
    { ...base, evidence: 'verified' },
    { ...base, evidence: 'missing_terminal', status: 'running' },
    { ...base, name: 'bad name with spaces' },
  ];
  for (const bad of badItems) {
    assert.equal(canonicalizeNativeToolEvents([bad], 'assistant'), null);
  }

  // Duplicate (requestId, callId) rejected.
  assert.equal(canonicalizeNativeToolEvents([base, { ...base, sequence: 3 }], 'assistant'), null);

  // Over-limit (>128) rejected.
  const tooMany = Array.from({ length: 129 }, (_, idx) => ({ ...base, callId: `step:${idx}` }));
  assert.equal(canonicalizeNativeToolEvents(tooMany, 'assistant'), null);
});

test('preserveDesktopExtensionsOnMobilePush retains cards on identical content and drops stale cards on edit', () => {
  const existing = {
    ...richAssistantMessage('m-1'),
    contextCompaction: { schemaVersion: 1, type: 'context_checkpoint' },
  };
  const mobileUnchanged = {
    id: 'm-1',
    role: 'assistant',
    name: '鲸鱼娘',
    agentId: 'agent-whale',
    content: existing.content,
    timestamp: existing.timestamp,
    finishReason: 'completed',
  };
  const preserved = preserveDesktopExtensionsOnMobilePush(existing, mobileUnchanged);
  assert.deepEqual(preserved.assistantSegments, existing.assistantSegments);
  assert.deepEqual(preserved.nativeToolEvents, existing.nativeToolEvents);
  assert.deepEqual(preserved.contextCompaction, existing.contextCompaction);

  const mobileEdited = { ...mobileUnchanged, content: '手机端修改了回复正文' };
  const dropped = preserveDesktopExtensionsOnMobilePush(existing, mobileEdited);
  assert.equal(Object.hasOwn(dropped, 'assistantSegments'), false);
  assert.equal(Object.hasOwn(dropped, 'nativeToolEvents'), false);
  assert.equal(Object.hasOwn(dropped, 'contextCompaction'), false);
});

test('Wire 1.4/1.5 HTTP routes preserve tool cards for desktop, strip for mobile pull, and protect on mobile push', { timeout: 15000 }, async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vcp-wire14-toolcards-'));
  const appDataPath = path.join(dir, 'AppData');
  const ownerId = 'agent-whale';
  const topicId = 'topic-cards';
  const historyPath = path.join(appDataPath, 'UserData', ownerId, 'topics', topicId, 'history.json');
  const configPath = path.join(appDataPath, 'Agents', ownerId, 'config.json');
  await fsp.mkdir(path.dirname(historyPath), { recursive: true });
  await fsp.mkdir(path.dirname(configPath), { recursive: true });
  await fsp.mkdir(path.join(appDataPath, 'UserData', 'attachments'), { recursive: true });
  await fsp.writeFile(configPath, JSON.stringify({
    id: ownerId,
    name: '鲸鱼娘',
    topics: [{ id: topicId, name: 'Cards', createdAt: 1 }],
  }));
  await fsp.writeFile(historyPath, '[]');

  database.initDb(path.join(dir, 'sync_state.db'));
  database.upsertEntityIndex(
    topicId,
    'agent_topic',
    path.join(appDataPath, 'Agents', ownerId, 'config.json'),
    'a'.repeat(64),
    1,
  );

  const app = express();
  const router = express.Router();
  registerWire14Routes(router, { appDataPath });
  router.post('/download-messages-stream', express.json(), async (req, res) => {
    await downloadMessagesStreamRaw(req.body.requests, appDataPath, res);
  });
  router.post('/upload-messages-batch', async (req, res) => {
    await uploadMessagesBatchRaw(req, appDataPath, res);
  });
  app.use('/api/mobile-sync', router);

  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/mobile-sync`;

  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    database.closeDb();
    logger.getLogger().endSession();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  const rich = richAssistantMessage('msg-cards-1');
  const pushBody = (messages) => JSON.stringify({
    kind: 'topic',
    topicId,
    ownerType: 'agent',
    ownerId,
    messages,
    deletedMessages: [],
  }) + '\n';

  // 1. Desktop PC-A pushes message with assistantSegments + nativeToolEvents.
  const desktopPush = await fetch(`${baseUrl}/messages/push`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-ndjson',
      'X-VCP-Sync-Contract': 'desktop-full-v1',
    },
    body: pushBody([rich]),
  });
  assert.equal(desktopPush.status, 200);
  const desktopPushFrame = JSON.parse((await desktopPush.text()).trim());
  assert.equal(desktopPushFrame.ok, true);

  const persistedAfterDesktopPush = JSON.parse(await fsp.readFile(historyPath, 'utf8'));
  assert.equal(persistedAfterDesktopPush.length, 1);
  assert.deepEqual(persistedAfterDesktopPush[0].assistantSegments, rich.assistantSegments);
  assert.deepEqual(persistedAfterDesktopPush[0].nativeToolEvents, rich.nativeToolEvents);

  // 2. Desktop PC-B pulls with desktop-full-v1 -> receives both fields intact.
  const desktopPull = await fetch(`${baseUrl}/messages/pull`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'X-VCP-Sync-Contract': 'desktop-full-v1',
    },
    body: JSON.stringify({
      topics: [{ topicId, ownerType: 'agent', ownerId, messageIds: [rich.id] }],
    }),
  });
  assert.equal(desktopPull.status, 200);
  const desktopPullFrame = JSON.parse((await desktopPull.text()).trim());
  assert.equal(desktopPullFrame.ok, true);
  assert.deepEqual(desktopPullFrame.messages[0].assistantSegments, rich.assistantSegments);
  assert.deepEqual(desktopPullFrame.messages[0].nativeToolEvents, rich.nativeToolEvents);

  // 3. Mobile pulls without contract header -> strips desktop-only card fields and preserves contentHash.
  const mobilePull = await fetch(`${baseUrl}/messages/pull`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      topics: [{ topicId, ownerType: 'agent', ownerId, messageIds: [rich.id] }],
    }),
  });
  assert.equal(mobilePull.status, 200);
  const mobilePullFrame = JSON.parse((await mobilePull.text()).trim());
  assert.equal(mobilePullFrame.ok, true);
  assert.equal(Object.hasOwn(mobilePullFrame.messages[0], 'assistantSegments'), false);
  assert.equal(Object.hasOwn(mobilePullFrame.messages[0], 'nativeToolEvents'), false);
  assert.equal(mobilePullFrame.messages[0].content, rich.content);
  assert.equal(mobilePullFrame.messages[0].contentHash, messageHash14(rich));

  // 4. Legacy mobile pull (/download-messages-stream) also strips desktop-only card fields.
  const legacyPull = await fetch(`${baseUrl}/download-messages-stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      requests: [{ topicId, ownerType: 'agent', ownerId, msgIds: [rich.id] }],
    }),
  });
  assert.equal(legacyPull.status, 200);
  const legacyPullFrame = JSON.parse((await legacyPull.text()).trim());
  assert.equal(Object.hasOwn(legacyPullFrame.messages[0], 'assistantSegments'), false);
  assert.equal(Object.hasOwn(legacyPullFrame.messages[0], 'nativeToolEvents'), false);

  // 5. Mobile pushes back the same unedited message without card fields -> server retains desktop cards.
  const mobileVersion = { ...mobilePullFrame.messages[0] };
  delete mobileVersion.contentHash;
  const mobilePushSame = await fetch(`${baseUrl}/messages/push`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-ndjson' },
    body: pushBody([mobileVersion]),
  });
  assert.equal(mobilePushSame.status, 200);
  const mobilePushSameFrame = JSON.parse((await mobilePushSame.text()).trim());
  assert.equal(mobilePushSameFrame.ok, true);

  const persistedAfterMobileSame = JSON.parse(await fsp.readFile(historyPath, 'utf8'));
  assert.deepEqual(persistedAfterMobileSame[0].assistantSegments, rich.assistantSegments);
  assert.deepEqual(persistedAfterMobileSame[0].nativeToolEvents, rich.nativeToolEvents);

  // 6. Legacy mobile batch push with identical content also retains desktop cards.
  const legacyPushSame = await fetch(`${baseUrl}/upload-messages-batch`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-ndjson' },
    body: JSON.stringify({
      topicId,
      ownerType: 'agent',
      ownerId,
      messages: [mobileVersion],
    }) + '\n',
  });
  assert.equal(legacyPushSame.status, 200);
  const legacyPushFrame = JSON.parse((await legacyPushSame.text()).trim());
  assert.equal(legacyPushFrame.success, true);
  const persistedAfterLegacySame = JSON.parse(await fsp.readFile(historyPath, 'utf8'));
  assert.deepEqual(persistedAfterLegacySame[0].assistantSegments, rich.assistantSegments);
  assert.deepEqual(persistedAfterLegacySame[0].nativeToolEvents, rich.nativeToolEvents);

  // 7. Mobile edits content and pushes -> stale cards are dropped cleanly.
  const mobileEditedPush = await fetch(`${baseUrl}/messages/push`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-ndjson' },
    body: pushBody([{ ...mobileVersion, content: '手机端已改写正文' }]),
  });
  assert.equal(mobileEditedPush.status, 200);
  const persistedAfterMobileEdit = JSON.parse(await fsp.readFile(historyPath, 'utf8'));
  assert.equal(persistedAfterMobileEdit[0].content, '手机端已改写正文');
  assert.equal(Object.hasOwn(persistedAfterMobileEdit[0], 'assistantSegments'), false);
  assert.equal(Object.hasOwn(persistedAfterMobileEdit[0], 'nativeToolEvents'), false);

  // 8. Desktop pushes rich again, then desktop pushes plain (regenerated) -> desktop is authoritative and clears cards.
  await fetch(`${baseUrl}/messages/push`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-ndjson',
      'X-VCP-Sync-Contract': 'desktop-full-v1',
    },
    body: pushBody([rich]),
  });
  const plainDesktop = structuredClone(rich);
  delete plainDesktop.assistantSegments;
  delete plainDesktop.nativeToolEvents;
  await fetch(`${baseUrl}/messages/push`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-ndjson',
      'X-VCP-Sync-Contract': 'desktop-full-v1',
    },
    body: pushBody([plainDesktop]),
  });
  const persistedAfterDesktopPlain = JSON.parse(await fsp.readFile(historyPath, 'utf8'));
  assert.equal(Object.hasOwn(persistedAfterDesktopPlain[0], 'assistantSegments'), false);
  assert.equal(Object.hasOwn(persistedAfterDesktopPlain[0], 'nativeToolEvents'), false);
});

test.after(async () => {
  await fsp.rm(tempLogRoot, { recursive: true, force: true });
});