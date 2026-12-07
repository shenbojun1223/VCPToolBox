"use strict";

const fs = require("fs").promises;
const path = require("path");

const { createDesktopAttachment } = require("../config/defaults");
const { getExtensionFromType } = require("../utils/mime");
const {
  BoundedWarnings,
  SyncProtocolError,
  canonicalizeAssistantSegments,
  canonicalizeMessage,
  canonicalizeNativeToolEvents,
} = require("./canonical");

async function resolveAttachmentPath(db, hash, allowedRoot = null) {
  const row = db
    .prepare(
      "SELECT file_path FROM attachment_index WHERE hash = ? AND deleted_at IS NULL",
    )
    .get(hash);
  if (!row || typeof row.file_path !== "string" || row.file_path.length === 0) {
    return null;
  }
  if (allowedRoot) {
    const root = path.resolve(allowedRoot);
    const candidate = path.resolve(row.file_path);
    if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`)) {
      throw new SyncProtocolError(
        `Attachment ${hash} index points outside the desktop attachment store`,
        "ATTACHMENT_PATH_INVALID",
      );
    }
  }
  try {
    const stats = await fs.stat(row.file_path);
    return stats.isFile() ? row.file_path : null;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function projectMobileMessage({
  rawMessage,
  topicId,
  parentId,
  ownerType,
  db,
  appDataPath,
  warnings: sharedWarnings = null,
  // agentId 进入 wire 哈希输入。手机契约依赖 parentId 兜底定位发言者；桌面契约必须
  // 关闭该兜底，否则会给原本不带 agentId 的消息伪造字段，令镜像与桌面原件哈希永久分歧。
  fabricateAgentId = true,
}) {
  // 坏附件采用与 Pull 路径（canonicalizeTopicFrame）一致的降级语义：
  // canonicalizeAttachment 已丢弃该附件并记录 warning，此处不得因此拒收整条消息，
  // 否则手机端每轮重试都会被同一条坏附件连坐，导致消息正文永久无法入库。
  const warnings = sharedWarnings instanceof BoundedWarnings
    ? sharedWarnings
    : new BoundedWarnings();
  const warningCountBefore = warnings.count;
  const canonical = canonicalizeMessage(rawMessage, topicId, warnings);
  const warningCount = warnings.count - warningCountBefore;

  const isGroup = ownerType === "group";
  const isUser = canonical.role === "user";
  const desktop = {
    id: canonical.id,
    role: canonical.role,
    ...(canonical.name !== undefined ? { name: canonical.name } : {}),
    content: canonical.content,
    timestamp: canonical.timestamp,
    ...(canonical.contextCompaction && typeof canonical.contextCompaction === "object"
      ? { contextCompaction: canonical.contextCompaction }
      : {}),
    ...(Array.isArray(canonical.assistantSegments)
      ? { assistantSegments: canonical.assistantSegments }
      : {}),
    ...(Array.isArray(canonical.nativeToolEvents)
      ? { nativeToolEvents: canonical.nativeToolEvents }
      : {}),
  };
  const neededAttachmentHashes = new Set();
  const attachmentsDir = path.join(appDataPath, "UserData", "attachments");

  if (Array.isArray(canonical.attachments) && canonical.attachments.length > 0) {
    desktop.attachments = [];
    for (const attachment of canonical.attachments) {
      const existingPath = await resolveAttachmentPath(
        db,
        attachment.hash,
        attachmentsDir,
      );
      if (!existingPath) neededAttachmentHashes.add(attachment.hash);
      const extension = existingPath
        ? path.extname(existingPath)
        : getExtensionFromType(attachment.type);
      const expectedPath =
        existingPath || path.join(attachmentsDir, `${attachment.hash}${extension}`);
      desktop.attachments.push(
        createDesktopAttachment(
          attachment,
          expectedPath,
          extension,
          canonical.timestamp,
        ),
      );
    }
  }

  if (!isUser) {
    desktop.isThinking = canonical.isThinking ?? false;
    desktop.finishReason = canonical.finishReason || "completed";
    const ownAgentId = typeof canonical.agentId === "string" && canonical.agentId
      ? canonical.agentId
      : null;
    const agentId = ownAgentId || (isGroup ? null : parentId);
    // 自带 agentId 一律保留；仅"凭 parentId 伪造"受 fabricateAgentId 约束。
    if (ownAgentId || (fabricateAgentId && agentId)) desktop.agentId = agentId;
    if (isGroup) {
      desktop.isGroupMessage = true;
      desktop.groupId = canonical.groupId || parentId;
      desktop.topicId = canonical.topicId || topicId;
    }
    if (agentId) {
      desktop.avatarUrl = `file://${path.join(appDataPath, "Agents", agentId, "avatar.png")}`;
    }
    desktop.avatarColor = canonical.avatarColor || "rgb(128, 128, 128)";
  }

  return {
    message: desktop,
    neededAttachmentHashes: [...neededAttachmentHashes],
    warningCount,
    warningSamples: [...warnings.samples],
  };
}

async function projectMobileTopic({
  topicId,
  ownerType,
  ownerId,
  messages,
  db,
  appDataPath,
  fabricateAgentId = true,
}) {
  if (
    typeof topicId !== "string" ||
    topicId.length === 0 ||
    typeof ownerId !== "string" ||
    ownerId.length === 0 ||
    !["agent", "group"].includes(ownerType)
  ) {
    throw new SyncProtocolError("Mobile topic projection requires a valid owner identity");
  }
  if (!Array.isArray(messages)) {
    throw new SyncProtocolError(
      `Mobile push for ${topicId} requires messages array`,
    );
  }
  if (messages.length > 10_000) {
    throw new SyncProtocolError(`Mobile push for ${topicId} exceeds 10000 messages`);
  }
  const projected = [];
  const needed = new Set();
  const seen = new Set();
  const warnings = new BoundedWarnings();
  for (const rawMessage of messages) {
    const result = await projectMobileMessage({
      rawMessage,
      topicId,
      parentId: ownerId,
      ownerType,
      db,
      appDataPath,
      warnings,
      fabricateAgentId,
    });
    if (seen.has(result.message.id)) {
      throw new SyncProtocolError(
        `Mobile push for ${topicId} contains duplicate message ${result.message.id}`,
      );
    }
    seen.add(result.message.id);
    projected.push(result.message);
    for (const hash of result.neededAttachmentHashes) needed.add(hash);
  }
  return {
    messages: projected,
    neededAttachmentHashes: [...needed].sort(),
    warningCount: warnings.count,
    warningSamples: [...warnings.samples],
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Mobile clients do not persist desktop-only message metadata (assistantSegments,
 * nativeToolEvents, contextCompaction). Retain validated desktop extensions only
 * when a mobile push carries identical role and content; drop stale segments if
 * mobile edited the message text.
 */
function preserveDesktopExtensionsOnMobilePush(existing, incoming) {
  if (!isPlainObject(existing) || !isPlainObject(incoming)) return incoming;
  if (existing.role !== incoming.role || existing.content !== incoming.content) {
    return incoming;
  }

  let merged = null;
  const ensureMerged = () => {
    if (!merged) merged = { ...incoming };
    return merged;
  };

  if (
    !Object.prototype.hasOwnProperty.call(incoming, "contextCompaction") &&
    isPlainObject(existing.contextCompaction)
  ) {
    ensureMerged().contextCompaction = existing.contextCompaction;
  }

  if (!Object.prototype.hasOwnProperty.call(incoming, "assistantSegments")) {
    const segments = canonicalizeAssistantSegments(
      existing.assistantSegments,
      incoming.role,
      incoming.content,
    );
    if (segments) {
      ensureMerged().assistantSegments = segments;
    }
  }

  if (!Object.prototype.hasOwnProperty.call(incoming, "nativeToolEvents")) {
    const events = canonicalizeNativeToolEvents(
      existing.nativeToolEvents,
      incoming.role,
    );
    if (events) {
      ensureMerged().nativeToolEvents = events;
    }
  }

  return merged || incoming;
}

module.exports = {
  preserveDesktopExtensionsOnMobilePush,
  projectMobileMessage,
  projectMobileTopic,
  resolveAttachmentPath,
};
