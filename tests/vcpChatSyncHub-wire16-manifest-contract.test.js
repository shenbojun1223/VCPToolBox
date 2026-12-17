"use strict";

// Regression guard for the Wire 1.6 manifest contract.
//
// Wire 1.5 moved the mobile TopicManifestLive to a metadata-only five-field
// shape and switched Owner configHash to the mobile DTO. Wire 1.6 reuses that
// exact contract and only differs in the message diff frame, but wire14.js
// gated those branches on a bare `protocolVersion === "1.5"` literal. A real
// VCPMobile 1.1.9 client therefore fell through to the legacy six-field branch
// and every live topic was rejected with
// `Manifest item N has unexpected or missing fields`, aborting topic_metadata.
//
// The production report pointed at item 35 because the 35 topic tombstones
// ahead of it take the four-field branch and pass; the first live topic is the
// one that trips the gate. TOMBSTONE_PREFIX below reproduces that layout so the
// index itself stays covered, not just the shape.

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

// Independent oracle. Every hashed fixture object here has flat scalar fields,
// so a sorted-key JSON digest reproduces the hub's hash without importing it.
function hashObject(value) {
  const sorted = Object.fromEntries(
    Object.keys(value).sort().map((key) => [key, value[key]]),
  );
  return crypto.createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

function aggregate(hashes) {
  return hashes.length
    ? crypto.createHash("sha256").update([...hashes].sort().join("")).digest("hex")
    : "";
}

// Classify the outcome so an unrelated failure can never be mistaken for the
// shape verdict this suite is about.
async function classify(run) {
  try {
    const value = await run();
    return { verdict: "accepted", value };
  } catch (error) {
    return /unexpected or missing fields/.test(error.message)
      ? { verdict: "shape-rejected", message: error.message }
      : { verdict: `other:${error.code || "unknown"}`, message: error.message };
  }
}

const TOMBSTONE_PREFIX = 35;

test("Wire 1.6 reuses the Wire 1.5 structured manifest contract", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vcp-wire16-manifest-"));
  const previousLogDir = process.env.VCP_MOBILE_SYNC_LOG_DIR;
  // Logger cleanup runs in its constructor, so isolate before requiring the hub.
  process.env.VCP_MOBILE_SYNC_LOG_DIR = path.join(root, "logs");

  let db;
  try {
    db = require("../Plugin/VCPChatSyncHub/core/db");
    const { handleManifest14 } = require("../Plugin/VCPChatSyncHub/wire14");

    const appDataPath = path.join(root, "AppData");
    assert.ok(db.initDb(path.join(root, "sync_state.db")));

    const ownerId = "wire16-agent";
    const owner = { ownerType: "agent", ownerId };

    // Mirror the fixture shape already proven to equal the extracted owner DTO.
    const dto = {
      name: "Synthetic", systemPrompt: "Fixture only", model: "fixture",
      temperature: 0.7, contextTokenLimit: 12345,
      maxOutputTokens: 6789, streamOutput: true,
    };
    const topic = {
      id: "default", name: "Fixture topic", createdAt: 1,
      locked: true, unread: false,
    };
    const messages = [
      { id: "m-a", role: "user", content: "Alpha", timestamp: 101 },
      { id: "m-b", role: "assistant", content: "Beta", timestamp: 102 },
    ];

    const configPath = path.join(appDataPath, "Agents", ownerId, "config.json");
    const historyPath = path.join(
      appDataPath, "UserData", ownerId, "topics", topic.id, "history.json",
    );
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.mkdir(path.dirname(historyPath), { recursive: true });
    await fs.writeFile(
      configPath,
      JSON.stringify({ ...dto, customCss: "desktop-only", topics: [topic] }),
    );
    await fs.writeFile(historyPath, JSON.stringify(messages));

    const configBefore = await fs.readFile(configPath);
    const historyBefore = await fs.readFile(historyPath);
    const updatedAt = Math.trunc((await fs.stat(configPath)).mtimeMs);

    const configHash = hashObject(dto);
    const topicConfigHash = hashObject(topic);
    const contentHash = aggregate(
      messages.map((message) => hashObject({ id: message.id, hash: hashObject(message) })),
    );
    const ownerRoot = aggregate([
      hashObject({ topicId: topic.id, configHash: topicConfigHash, contentHash }),
    ]);

    const liveTopicItem = { ...owner, topicId: topic.id, configHash: topicConfigHash, updatedAt };
    const legacyTopicItem = { ...liveTopicItem, contentHash };
    const topicRequest = (items) => ({
      type: "SYNC_MANIFEST_REQUEST", manifestType: "topic",
      targetedOwners: [owner], items,
    });
    const run = (payload, protocolVersion) =>
      handleManifest14(payload, appDataPath, { protocolVersion });

    await t.test("1.6 accepts the mobile five-field topic manifest and converges", async () => {
      for (const protocolVersion of ["1.5", "1.6"]) {
        const outcome = await classify(() => run(topicRequest([liveTopicItem]), protocolVersion));
        assert.equal(
          outcome.verdict, "accepted",
          `wire ${protocolVersion} rejected the mobile shape: ${outcome.message}`,
        );
        assert.deepEqual(
          outcome.value.results, [],
          `wire ${protocolVersion} live topic must converge on the mobile hash contract`,
        );
      }
    });

    await t.test("1.6 rejects a live topic carrying the legacy contentHash field", async () => {
      // Guards the opposite direction: the branch must not have been widened into
      // "accept anything", which would let a stale client's shape pass silently.
      for (const protocolVersion of ["1.5", "1.6"]) {
        const outcome = await classify(() => run(topicRequest([legacyTopicItem]), protocolVersion));
        assert.equal(
          outcome.verdict, "shape-rejected",
          `wire ${protocolVersion} must not accept the six-field topic shape`,
        );
      }
    });

    await t.test("1.4 keeps its six-field topic contract", async () => {
      const legacy = await classify(() => run(topicRequest([legacyTopicItem]), "1.4"));
      assert.equal(legacy.verdict, "accepted", `wire 1.4 lost its contract: ${legacy.message}`);
      const mobileShape = await classify(() => run(topicRequest([liveTopicItem]), "1.4"));
      assert.equal(
        mobileShape.verdict, "shape-rejected",
        "wire 1.4 must still require contentHash",
      );
    });

    await t.test("tombstones ahead of a live topic do not shift the verdict", async () => {
      // Reproduces the production payload layout that surfaced as "item 35".
      const items = [];
      for (let index = 0; index < TOMBSTONE_PREFIX; index++) {
        items.push({
          ...owner, topicId: `topic-tombstone-${index}`, deletedAt: 1700000000000 + index,
        });
      }
      items.push(liveTopicItem);

      const outcome = await classify(() => run(topicRequest(items), "1.6"));
      assert.equal(
        outcome.verdict, "accepted",
        `wire 1.6 still rejects the live topic after tombstones: ${outcome.message}`,
      );
      const pushDeletes = outcome.value.results.filter((item) => item.action === "PUSH_DELETE");
      assert.equal(
        pushDeletes.length, TOMBSTONE_PREFIX,
        "every remote tombstone must still be acknowledged",
      );
      assert.ok(
        !outcome.value.results.some((item) => item.topicId === topic.id),
        "the live topic must converge rather than emit an action",
      );
    });

    await t.test("1.6 owner manifest uses the mobile DTO and topic leaf aggregation", async () => {
      // Covers the owner-side branches: mobile DTO configHash and the owner root
      // aggregated from live topic configHash/contentHash leaves. Both were gated
      // on the same literal, so a miss here means 1.6 never converges and every
      // round forces a full recompute.
      const ownerRequest = (rootHash) => ({
        type: "SYNC_MANIFEST_REQUEST", manifestType: "owner",
        items: [{ ...owner, configHash, contentHash: rootHash, updatedAt }],
      });

      for (let round = 0; round < 2; round++) {
        const outcome = await classify(() => run(ownerRequest(ownerRoot), "1.6"));
        assert.equal(outcome.verdict, "accepted", `owner manifest failed: ${outcome.message}`);
        assert.deepEqual(
          outcome.value.results, [], "wire 1.6 owner must converge and stay idempotent",
        );
      }

      const wrongRoot = await classify(() => run(ownerRequest(""), "1.6"));
      assert.equal(wrongRoot.verdict, "accepted");
      assert.ok(
        wrongRoot.value.results.length > 0,
        "an empty owner content root must not be silently ignored",
      );
    });

    await t.test("manifest handling never rewrites the fixtures", async () => {
      assert.deepEqual(await fs.readFile(configPath), configBefore);
      assert.deepEqual(await fs.readFile(historyPath), historyBefore);
    });
  } finally {
    if (db) db.closeDb();
    if (previousLogDir === undefined) delete process.env.VCP_MOBILE_SYNC_LOG_DIR;
    else process.env.VCP_MOBILE_SYNC_LOG_DIR = previousLogDir;
    await fs.rm(root, { recursive: true, force: true });
  }
});