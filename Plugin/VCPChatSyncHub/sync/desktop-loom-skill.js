"use strict";

const crypto = require("crypto");
const fs = require("fs").promises;
const path = require("path");

const {
  getDesktopLoomSkillIndex,
  getDesktopLoomSkills,
  upsertDesktopLoomSkillIndex,
  softDeleteDesktopLoomSkillIndex,
} = require("../core/db");
const { stableStringify } = require("../core/hash");
const { acquireLock } = require("../utils/lock");

const SKILL_FILE_SUFFIX = ".skill.json";
const SAFE_LOOM_SKILL_ID = /^[a-z0-9][a-z0-9_-]{1,63}$/;
// A skill may target the official built-in side browser, so unlike LoomApps the
// appId here must NOT exclude "vcpchat-browser".
const SAFE_LOOM_SKILL_APP_ID = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const MAX_LOOM_SKILL_BYTES = 256 * 1024;

function normalizeLoomSkillId(value) {
  const id = typeof value === "string" ? value.trim().toLowerCase() : "";
  return SAFE_LOOM_SKILL_ID.test(id) ? id : "";
}

function resolveLoomSkillsRoot(appDataPath) {
  return path.join(appDataPath, "LoomSkills");
}

function resolveLoomSkillFile(appDataPath, id) {
  return path.join(resolveLoomSkillsRoot(appDataPath), `${id}${SKILL_FILE_SUFFIX}`);
}

function sanitizeLoomSkillForSync(skill, id) {
  if (!skill || typeof skill !== "object" || Array.isArray(skill)) {
    throw new Error("Loom skill must be a JSON object");
  }
  const normalized = JSON.parse(JSON.stringify(skill));
  if (normalized.schemaVersion !== 2) {
    throw new Error("Unsupported Loom skill schemaVersion");
  }
  // The file name is the identity of record; a payload claiming another skillId
  // must never be able to overwrite a different skill.
  normalized.skillId = id;
  const appId = typeof normalized.appId === "string" ? normalized.appId.trim().toLowerCase() : "";
  if (!SAFE_LOOM_SKILL_APP_ID.test(appId)) {
    throw new Error("Loom skill requires a valid appId");
  }
  normalized.appId = appId;
  if (!Array.isArray(normalized.steps) || normalized.steps.length === 0) {
    throw new Error("Loom skill requires at least one step");
  }
  const serialized = JSON.stringify(normalized);
  if (Buffer.byteLength(serialized, "utf8") > MAX_LOOM_SKILL_BYTES) {
    throw new Error("Loom skill exceeds byte budget");
  }
  return normalized;
}

function computeDesktopLoomSkillHash(skill, id) {
  const normalized = sanitizeLoomSkillForSync(skill, id);
  // updatedAt is a local bookkeeping stamp rewritten on every save; including it
  // would make two byte-identical skills look different and ping-pong forever.
  delete normalized.updatedAt;
  return crypto
    .createHash("sha256")
    .update(stableStringify(normalized))
    .digest("hex");
}

async function readLoomSkillFile(filePath, id) {
  const [raw, stats] = await Promise.all([
    fs.readFile(filePath, "utf8"),
    fs.stat(filePath),
  ]);
  if (!stats.isFile()) {
    const error = new Error("Loom skill path is not a file");
    error.code = "ENOENT";
    throw error;
  }
  if (stats.size > MAX_LOOM_SKILL_BYTES) {
    throw new Error("Loom skill file exceeds 256 KB limit");
  }
  const skill = sanitizeLoomSkillForSync(JSON.parse(raw), id);
  return {
    id,
    skill,
    hash: computeDesktopLoomSkillHash(skill, id),
    mtimeMs: Math.trunc(stats.mtimeMs || 0) || Date.now(),
  };
}

async function refreshDesktopLoomSkillIndex(appDataPath) {
  const basePath = resolveLoomSkillsRoot(appDataPath);
  let entries = [];
  try {
    entries = await fs.readdir(basePath, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  // "Could not index it" must never be conflated with "it is gone": a tombstone
  // written here is broadcast as DELETE to every PC, so a transient read failure
  // would escalate a local hiccup into fleet-wide data loss. Only a file that is
  // genuinely absent may reach the purge loop below.
  const presentOnDisk = new Set();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith(SKILL_FILE_SUFFIX)) continue;
    const rawId = entry.name.slice(0, -SKILL_FILE_SUFFIX.length);
    const id = normalizeLoomSkillId(rawId);
    if (!id || id !== rawId) continue;
    const filePath = path.join(basePath, entry.name);
    presentOnDisk.add(id);

    try {
      const current = getDesktopLoomSkillIndex(id);
      const record = await readLoomSkillFile(filePath, id);
      if (current && current.deleted_at != null && record.mtimeMs <= current.deleted_at) {
        await fs.rm(filePath, { force: true });
        presentOnDisk.delete(id);
        continue;
      }
      const updatedAt = current && current.deleted_at == null && current.hash === record.hash
        ? current.updated_at
        : record.mtimeMs;
      upsertDesktopLoomSkillIndex(id, filePath, record.hash, updatedAt);
    } catch (error) {
      if (error.code === "ENOENT") {
        presentOnDisk.delete(id);
      } else {
        console.warn(`[VCPChatSyncHub] Failed to index LoomSkill ${id}: ${error.message}`);
      }
    }
  }

  for (const row of getDesktopLoomSkills()) {
    if (row.deleted_at != null) continue;
    if (!presentOnDisk.has(row.id)) {
      softDeleteDesktopLoomSkillIndex(row.id, Date.now(), row.file_path);
    }
  }
}

async function applyDesktopLoomSkillDeletions(appDataPath, deletions) {
  const processedDeletions = [];
  for (const raw of Array.isArray(deletions) ? deletions : []) {
    const id = normalizeLoomSkillId(raw?.id);
    const deletedAt = Number(raw?.deletedAt);
    if (!id || !Number.isSafeInteger(deletedAt) || deletedAt < 0) continue;

    const filePath = resolveLoomSkillFile(appDataPath, id);
    const release = await acquireLock(filePath);
    try {
      const current = getDesktopLoomSkillIndex(id);
      if (current && current.deleted_at == null && current.updated_at > deletedAt) {
        // A newer live revision exists on the hub; keep it and acknowledge the
        // tombstone so the client pulls the newer skill instead of deleting it.
        processedDeletions.push(id);
        continue;
      }
      await fs.rm(filePath, { force: true });
      softDeleteDesktopLoomSkillIndex(id, deletedAt, filePath);
      processedDeletions.push(id);
    } finally {
      release();
    }
  }
  return processedDeletions;
}

async function compareDesktopLoomSkillManifest(appDataPath, payload = {}) {
  const remoteItems = Array.isArray(payload) ? payload : payload?.items;
  const deletions = Array.isArray(payload) ? [] : payload?.deletions;

  await refreshDesktopLoomSkillIndex(appDataPath);
  const processedDeletions = await applyDesktopLoomSkillDeletions(appDataPath, deletions);

  const remote = Array.isArray(remoteItems) ? remoteItems : [];
  const localRows = getDesktopLoomSkills();
  const localMap = new Map(localRows.map((row) => [row.id, row]));
  const remoteMap = new Map();
  const results = [];

  for (const item of remote) {
    const id = normalizeLoomSkillId(item?.id);
    const hash = typeof item?.hash === "string" ? item.hash.trim().toLowerCase() : "";
    const remoteTs = Number(item?.ts) || 0;
    if (!id || !/^[a-f0-9]{64}$/.test(hash)) continue;
    remoteMap.set(id, { id, hash, ts: remoteTs });
    const local = localMap.get(id);
    if (!local) {
      results.push({ id, action: "PUSH" });
    } else if (local.deleted_at != null) {
      if (remoteTs > local.deleted_at) {
        results.push({ id, action: "PUSH" });
      } else {
        results.push({ id, action: "DELETE", deletedAt: local.deleted_at });
      }
    } else if (local.hash !== hash) {
      results.push({
        id,
        action: remoteTs > local.updated_at ? "PUSH" : "PULL",
      });
    }
  }

  for (const row of localRows) {
    if (row.deleted_at != null) continue;
    if (!remoteMap.has(row.id)) {
      results.push({ id: row.id, action: "PULL" });
    }
  }

  return {
    actions: results,
    processedDeletions,
  };
}

async function downloadDesktopLoomSkills(appDataPath, items) {
  await refreshDesktopLoomSkillIndex(appDataPath);
  const results = [];
  for (const item of Array.isArray(items) ? items : []) {
    const id = normalizeLoomSkillId(item?.id ?? item);
    if (!id) continue;
    const row = getDesktopLoomSkillIndex(id);
    if (!row || row.deleted_at != null) {
      results.push({ id, ok: false, error: "LoomSkill not found" });
      continue;
    }
    const filePath = row.file_path || resolveLoomSkillFile(appDataPath, id);
    try {
      const record = await readLoomSkillFile(filePath, id);
      results.push({
        id,
        ok: true,
        skill: record.skill,
        hash: record.hash,
        ts: row.updated_at,
      });
    } catch (error) {
      results.push({ id, ok: false, error: error.message });
    }
  }
  return { items: results };
}

async function writeAtomicFile(filePath, content) {
  const tempPath = `${filePath}.tmp_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  try {
    await fs.writeFile(tempPath, String(content ?? ""), "utf8");
    await fs.rename(tempPath, filePath);
  } finally {
    // A failed rename would otherwise leave .tmp_* litter in LoomSkills/, which the
    // index scan has to step around.
    await fs.rm(tempPath, { force: true }).catch(() => {});
  }
}

async function uploadDesktopLoomSkills(appDataPath, items) {
  const results = [];
  for (const item of Array.isArray(items) ? items : []) {
    const id = normalizeLoomSkillId(item?.id || item?.skill?.skillId);
    if (!id || !item?.skill || typeof item.skill !== "object" || Array.isArray(item.skill)) {
      results.push({ id: id || item?.id, ok: false, error: "Invalid LoomSkill item" });
      continue;
    }

    const updatedAt = Number.isSafeInteger(Number(item.ts)) && Number(item.ts) > 0
      ? Number(item.ts)
      : Date.now();
    const current = getDesktopLoomSkillIndex(id);
    if (current?.deleted_at != null && updatedAt <= current.deleted_at) {
      results.push({ id, ok: false, error: "LoomSkill is tombstoned" });
      continue;
    }

    // Validate the whole payload before touching the filesystem, so a malformed
    // item cannot create or truncate a file on the hub.
    let skill;
    try {
      skill = sanitizeLoomSkillForSync(item.skill, id);
    } catch (error) {
      results.push({ id, ok: false, success: false, error: error.message });
      continue;
    }

    const basePath = resolveLoomSkillsRoot(appDataPath);
    const filePath = resolveLoomSkillFile(appDataPath, id);
    await fs.mkdir(basePath, { recursive: true });
    const release = await acquireLock(filePath);
    try {
      await writeAtomicFile(filePath, `${JSON.stringify(skill, null, 2)}\n`);
      const mtimeDate = new Date(updatedAt);
      try {
        await fs.utimes(filePath, mtimeDate, mtimeDate);
      } catch (error) {
        // mtime feeds refreshDesktopLoomSkillIndex's updated_at, the only clock
        // behind every PUSH/PULL verdict; swallowing this silently would make
        // later conflicts unexplainable.
        console.warn(`[VCPChatSyncHub] Could not stamp synced mtime on LoomSkill ${id}: ${error.message}`);
      }
      const hash = computeDesktopLoomSkillHash(skill, id);
      upsertDesktopLoomSkillIndex(id, filePath, hash, updatedAt);
      results.push({ id, ok: true, success: true, hash, ts: updatedAt });
    } catch (error) {
      results.push({ id, ok: false, success: false, error: error.message });
    } finally {
      release();
    }
  }
  return { items: results };
}

module.exports = {
  SAFE_LOOM_SKILL_ID,
  SKILL_FILE_SUFFIX,
  normalizeLoomSkillId,
  sanitizeLoomSkillForSync,
  computeDesktopLoomSkillHash,
  readLoomSkillFile,
  refreshDesktopLoomSkillIndex,
  applyDesktopLoomSkillDeletions,
  compareDesktopLoomSkillManifest,
  downloadDesktopLoomSkills,
  uploadDesktopLoomSkills,
};