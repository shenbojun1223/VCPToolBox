const crypto = require("crypto");
const fs = require("fs").promises;
const path = require("path");

const {
  getDesktopConfigIndex,
  getDesktopConfigs,
  upsertDesktopConfigIndex,
  upsertEntityIndex,
} = require("../core/db");
const { stableStringify, computeDtoHash } = require("../core/hash");
const { acquireLock } = require("../utils/lock");
const { sanitizeId, writeIntentLock } = require("./entity");
const {
  extractAgentDTO,
  extractGroupDTO,
  applyAgentDTO,
  applyGroupDTO,
  AGENT_SYNC_FIELDS,
  GROUP_SYNC_FIELDS,
} = require("../dto");

const { createAgentConfig, createGroupConfig } = require("../config/defaults");

const LOCAL_ONLY_KEY = /(?:path|dir|directory|executable)$/i;
const SECRET_KEY = /(?:api[_-]?key|token|secret|password|credential)/i;

function sanitizeDesktopConfigValue(value, key = "") {
  if (key === "topics" || key === "avatarUrl") return undefined;
  if (SECRET_KEY.test(key) || LOCAL_ONLY_KEY.test(key)) return undefined;
  if (typeof value === "string" && /^(?:file:\/\/|[a-z]:[\\/])/i.test(value)) {
    return undefined;
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => sanitizeDesktopConfigValue(item))
      .filter((item) => item !== undefined);
  }
  if (value && typeof value === "object") {
    const result = {};
    for (const [childKey, childValue] of Object.entries(value)) {
      const sanitized = sanitizeDesktopConfigValue(childValue, childKey);
      if (sanitized !== undefined) result[childKey] = sanitized;
    }
    return result;
  }
  return value;
}

function sanitizeDesktopConfig(config) {
  return sanitizeDesktopConfigValue(config || {}) || {};
}

function computeDesktopConfigHash(config) {
  return crypto
    .createHash("sha256")
    .update(stableStringify(sanitizeDesktopConfig(config)))
    .digest("hex");
}

function resolveConfigPath(appDataPath, type, id) {
  const folder = type === "group" ? "AgentGroups" : "Agents";
  return path.join(appDataPath, folder, id, "config.json");
}

async function refreshDesktopConfigIndex(appDataPath) {
  for (const type of ["agent", "group"]) {
    const basePath = path.join(
      appDataPath,
      type === "group" ? "AgentGroups" : "Agents",
    );
    let entries = [];
    try {
      entries = await fs.readdir(basePath, { withFileTypes: true });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const id = sanitizeId(entry.name);
      if (!id || id !== entry.name) continue;
      const filePath = path.join(basePath, entry.name, "config.json");
      try {
        const [raw, stats] = await Promise.all([
          fs.readFile(filePath, "utf8"),
          fs.stat(filePath),
        ]);
        const config = JSON.parse(raw);
        const hash = computeDesktopConfigHash(config);
        const current = getDesktopConfigIndex(id, type);
        const updatedAt = current && current.hash === hash
          ? current.updated_at
          : Math.trunc(stats.mtimeMs || Date.now());
        upsertDesktopConfigIndex(id, type, filePath, hash, updatedAt);
      } catch (error) {
        if (error.code !== "ENOENT") {
          console.warn(`[VCPChatSyncHub] Failed to index ${type} ${id}: ${error.message}`);
        }
      }
    }
  }
}

async function compareDesktopConfigManifest(appDataPath, remoteItems) {
  await refreshDesktopConfigIndex(appDataPath);
  const remote = Array.isArray(remoteItems) ? remoteItems : [];
  const localRows = getDesktopConfigs();
  const localMap = new Map(localRows.map((row) => [`${row.type}:${row.id}`, row]));
  const remoteMap = new Map();
  const results = [];

  for (const item of remote) {
    const id = sanitizeId(item?.id);
    const type = item?.type === "group" ? "group" : item?.type === "agent" ? "agent" : "";
    if (!id || !type) continue;
    const key = `${type}:${id}`;
    remoteMap.set(key, item);
    const local = localMap.get(key);
    if (!local) {
      results.push({ id, type, action: "PUSH" });
    } else if (local.deleted_at != null) {
      results.push({
        id,
        type,
        action: "DELETE",
        deletedAt: local.deleted_at,
      });
    } else if (local.hash !== item.hash) {
      const remoteTs = Number(item.ts) || 0;
      results.push({
        id,
        type,
        action: remoteTs > local.updated_at ? "PUSH" : "PULL",
      });
    }
  }

  for (const row of localRows) {
    if (row.deleted_at != null) continue;
    const key = `${row.type}:${row.id}`;
    if (!remoteMap.has(key)) {
      results.push({ id: row.id, type: row.type, action: "PULL" });
    }
  }

  return { actions: results };
}

async function downloadDesktopConfigs(items, { ownerDto = false } = {}) {
  const results = [];
  for (const item of Array.isArray(items) ? items : []) {
    const id = sanitizeId(item?.id);
    const type = item?.type === "group" ? "group" : item?.type === "agent" ? "agent" : "";
    if (!id || !type) continue;
    const row = getDesktopConfigIndex(id, type);
    if (!row || row.deleted_at) continue;
    try {
      const config = JSON.parse(await fs.readFile(row.file_path, "utf8"));
      results.push({
        id,
        type,
        data: ownerDto
          ? (() => {
              if (!config || typeof config !== "object" || Array.isArray(config)) {
                throw new TypeError("Owner config must be an object");
              }
              return type === "agent" ? extractAgentDTO(config) : extractGroupDTO(config);
            })()
          : sanitizeDesktopConfig(config),
        hash: row.hash,
        ts: row.updated_at,
      });
    } catch (error) {
      results.push({ id, type, error: error.message });
    }
  }
  return { items: results };
}

const RENAME_RETRY_DELAYS_MS = [25, 50, 100, 200];

async function replaceFileAtomic(filePath, serialized) {
  const tempPath = `${filePath}.tmp_${process.pid}_${Date.now()}`;
  try {
    await fs.writeFile(tempPath, serialized, "utf8");
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rename(tempPath, filePath);
        return;
      } catch (error) {
        // On Windows an open read handle on the destination turns rename into
        // EPERM (errno -4048). That is a transient sharing violation, not a
        // permission problem, so retry briefly before giving up.
        if (error.code !== "EPERM" || attempt >= RENAME_RETRY_DELAYS_MS.length) {
          throw error;
        }
        await new Promise((resolve) =>
          setTimeout(resolve, RENAME_RETRY_DELAYS_MS[attempt]),
        );
      }
    }
  } finally {
    // A failed rename would otherwise leave .tmp_<pid>_* litter next to
    // config.json, which refreshDesktopConfigIndex has to step around.
    await fs.rm(tempPath, { force: true }).catch(() => {});
  }
}

async function uploadDesktopConfigs(appDataPath, items, { ownerDto = false } = {}) {
  const results = [];
  for (const item of Array.isArray(items) ? items : []) {
    const id = sanitizeId(item?.id);
    const type = item?.type === "group" ? "group" : item?.type === "agent" ? "agent" : "";
    if (!id || !type || !item.data || typeof item.data !== "object" || (ownerDto && Array.isArray(item.data))) {
      results.push({ id: id || item?.id, type, success: false, error: "Invalid item" });
      continue;
    }
    const current = getDesktopConfigIndex(id, type);
    if (current?.deleted_at != null) {
      results.push({
        id,
        type,
        success: false,
        error: "Desktop config is tombstoned",
      });
      continue;
    }

    const filePath = resolveConfigPath(appDataPath, type, id);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    // The watcher's ingestConfigToDb opens config.json for reading, and an open
    // read handle makes the rename below fail with EPERM on Windows. entity.js
    // guards its own writes with this same intent lock; desktop config writes
    // were the only remaining unguarded path, which is why this path alone left
    // .tmp_<pid>_* litter behind and reported SYNC_ENTITY_WRITE_FAILED.
    writeIntentLock.add(id);
    const release = await acquireLock(filePath);
    try {
      let existing = {};
      let missing = false;
      try {
        existing = JSON.parse(await fs.readFile(filePath, "utf8"));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        missing = true;
      }
      let merged;
      if (ownerDto) {
        if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
          throw new TypeError("Owner config must be an object");
        }
        const fields = type === "agent" ? AGENT_SYNC_FIELDS : GROUP_SYNC_FIELDS;
        const incoming = {};
        for (const field of fields) {
          if (Object.prototype.hasOwnProperty.call(item.data, field) &&
              item.data[field] !== undefined) {
            incoming[field] = item.data[field];
          }
        }
        if (missing) {
          merged = type === "agent"
            ? createAgentConfig(id, incoming)
            : createGroupConfig(id, incoming);
        } else {
          merged = { ...existing };
          if (type === "agent") applyAgentDTO(merged, incoming);
          else applyGroupDTO(merged, incoming);
        }
      } else {
        const topics = Array.isArray(existing.topics) ? existing.topics : [];
        const incoming = sanitizeDesktopConfig(item.data);
        merged = { ...existing, ...incoming, topics };
        delete merged.avatarUrl;
      }
      if (type === "group") merged.id = id;

      // Finish DTO extraction, hashing and serialization before replacing the file.
      // This does not make the subsequent file/index updates a single transaction.
      const dto = type === "agent" ? extractAgentDTO(merged) : extractGroupDTO(merged);
      const dtoHash = computeDtoHash(dto, type === "agent" ? AGENT_SYNC_FIELDS : GROUP_SYNC_FIELDS);
      const hash = computeDesktopConfigHash(merged);
      const updatedAt = Number(item.ts) || Date.now();
      const serialized = JSON.stringify(merged, null, 2);

      await replaceFileAtomic(filePath, serialized);

      upsertDesktopConfigIndex(id, type, filePath, hash, updatedAt);
      upsertEntityIndex(
        id,
        type,
        filePath,
        dtoHash,
        updatedAt,
      );
      results.push({ id, type, success: true, hash, ts: updatedAt });
    } catch (error) {
      results.push({ id, type, success: false, error: error.message });
    } finally {
      release();
      // Mirror entity.js: hold the intent lock a little past the write so the
      // watcher's debounced event does not re-ingest a file we just replaced,
      // then always release it. Never leaving this Set would silently stop the
      // watcher from indexing this entity for the rest of the process lifetime.
      setTimeout(() => writeIntentLock.delete(id), 1000);
    }
  }
  return { items: results };
}

module.exports = {
  sanitizeDesktopConfig,
  computeDesktopConfigHash,
  refreshDesktopConfigIndex,
  compareDesktopConfigManifest,
  downloadDesktopConfigs,
  uploadDesktopConfigs,
};
