"use strict";

const { computeMessageFingerprint } = require("../core/hash");
const { parseSyncError } = require("../error-contract");

const WIRE_PROTOCOL_VERSION = "1.2";
const MAX_WARNING_SAMPLES = 8;
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;
const MAX_SQLITE_INTEGER = BigInt("9223372036854775807");

class SyncProtocolError extends Error {
  constructor(message, code = "SYNC_PROTOCOL_INVALID") {
    super(message);
    this.name = "SyncProtocolError";
    this.code = code;
  }
}

class BoundedWarnings {
  constructor(limit = MAX_WARNING_SAMPLES) {
    this.limit = limit;
    this.count = 0;
    this.samples = [];
  }

  push(message) {
    this.count += 1;
    if (this.samples.length < this.limit) {
      this.samples.push(message);
    }
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireNonEmptyString(value, field) {
  if (typeof value !== "string" || value.length === 0) {
    throw new SyncProtocolError(`${field} must be a non-empty string`);
  }
  return value;
}

function canonicalSha256(value) {
  if (typeof value !== "string" || !SHA256_PATTERN.test(value)) {
    return null;
  }
  return value.toLowerCase();
}

function readHashField(object, key) {
  if (!Object.prototype.hasOwnProperty.call(object, key) || object[key] === null) {
    return { kind: "missing" };
  }
  const hash = canonicalSha256(object[key]);
  return hash ? { kind: "valid", hash } : { kind: "invalid" };
}

function normalizeNonNegativeInteger(value, field) {
  let parsed;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new SyncProtocolError(`${field} must be a non-negative safe integer`);
    }
    parsed = BigInt(value);
  } else if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) {
    parsed = BigInt(value);
  } else {
    throw new SyncProtocolError(
      `${field} must be a non-negative integer or integer string`,
    );
  }

  if (parsed > MAX_SQLITE_INTEGER || parsed > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new SyncProtocolError(`${field} exceeds the supported integer range`);
  }
  return Number(parsed);
}

function normalizeAttachmentSize(value, field) {
  if (value === undefined || value === null) return 0;
  return normalizeNonNegativeInteger(value, field);
}

function canonicalizeAttachment(value, messageId, index, warnings) {
  if (!isPlainObject(value)) {
    throw new SyncProtocolError(
      `Message ${messageId} attachment ${index} must be an object`,
    );
  }

  const object = { ...value };
  let nested = null;
  if (Object.prototype.hasOwnProperty.call(object, "_fileManagerData")) {
    const rawNested = object._fileManagerData;
    if (rawNested !== null && !isPlainObject(rawNested)) {
      warnings.push(
        `message=${messageId} attachment=${index}: invalid _fileManagerData`,
      );
      return null;
    }
    if (isPlainObject(rawNested)) nested = { ...rawNested };
  }

  const topHash = readHashField(object, "hash");
  const nestedHash = nested
    ? readHashField(nested, "hash")
    : { kind: "missing" };

  let hash = null;
  if (topHash.kind === "valid" && nestedHash.kind === "valid") {
    if (topHash.hash === nestedHash.hash) hash = topHash.hash;
  } else if (topHash.kind === "valid") {
    hash = topHash.hash;
  } else if (nestedHash.kind === "valid") {
    hash = nestedHash.hash;
  }

  if (!hash) {
    warnings.push(
      `message=${messageId} attachment=${index}: missing, invalid, or conflicting SHA-256`,
    );
    return null;
  }

  const selectPublic = (key) => {
    if (Object.prototype.hasOwnProperty.call(object, key)) return object[key];
    return nested && Object.prototype.hasOwnProperty.call(nested, key)
      ? nested[key]
      : undefined;
  };

  const attachment = {
    type: typeof object.type === "string" ? object.type : "",
    name: typeof object.name === "string" ? object.name : "unnamed",
    size: normalizeAttachmentSize(
      object.size,
      `Message ${messageId} attachment ${index} size`,
    ),
    hash,
  };

  const extractedText = selectPublic("extractedText");
  if (extractedText !== undefined && extractedText !== null) {
    if (typeof extractedText !== "string") {
      throw new SyncProtocolError(
        `Message ${messageId} attachment ${index} extractedText must be a string`,
      );
    }
    attachment.extractedText = extractedText;
  }

  const imageFrames = selectPublic("imageFrames");
  if (imageFrames !== undefined && imageFrames !== null) {
    if (
      !Array.isArray(imageFrames) ||
      imageFrames.some((frame) => typeof frame !== "string")
    ) {
      throw new SyncProtocolError(
        `Message ${messageId} attachment ${index} imageFrames must contain strings`,
      );
    }
    attachment.imageFrames = [...imageFrames];
  }

  const createdAt = selectPublic("createdAt");
  if (createdAt !== undefined && createdAt !== null) {
    attachment.createdAt = normalizeNonNegativeInteger(
      createdAt,
      `Message ${messageId} attachment ${index} createdAt`,
    );
  }

  return attachment;
}

// VCPChat 自身把群聊与多模态消息的 content 合法地表达为 { text } 对象或
// [{ type: "text", text }] 数组（见 Groupmodules/groupchat.js 的 contentToText）。
// 同步层过去对此硬失败，会让整个话题帧因单条消息永久无法入库；改为按应用既有
// contentToText 语义展平为字符串。与 topicId 归一化同理，展平单独计数，不混入
// 附件 warnings。无法确定语义的形态仍然拒绝，不做猜测。
function flattenMessageContent(value) {
  if (isPlainObject(value)) {
    return typeof value.text === "string" ? value.text : null;
  }
  if (Array.isArray(value)) {
    const parts = [];
    for (const part of value) {
      if (!isPlainObject(part) || typeof part.text !== "string") return null;
      parts.push(part.text);
    }
    return parts.join("\n");
  }
  return null;
}

const MAX_ASSISTANT_SEGMENTS = 2048;
const MAX_SEGMENT_TOOL_CALLS = 256;
const MAX_NATIVE_TOOL_EVENTS = 128;
const NATIVE_TOOL_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const NATIVE_TOOL_NAME_PATTERN = /^[A-Za-z0-9_.:/-]{1,128}$/;
const NATIVE_TOOL_STATUSES = new Set([
  "pending",
  "running",
  "succeeded",
  "failed",
  "denied",
  "cancelled",
  "unknown",
]);
const NATIVE_TOOL_EVIDENCE = new Set([
  "transport_reported",
  "missing_terminal",
]);

function canonicalizeAssistantSegments(value, role, content) {
  if (
    role !== "assistant" ||
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_ASSISTANT_SEGMENTS
  ) {
    return null;
  }
  const normalized = [];
  const flatParts = [];
  for (const segment of value) {
    if (!isPlainObject(segment)) return null;
    const hasToolCalls = Object.prototype.hasOwnProperty.call(segment, "tool_calls");
    const hasContent = Object.prototype.hasOwnProperty.call(segment, "content");
    const hasReceipt = Object.prototype.hasOwnProperty.call(segment, "receipt");
    if (hasToolCalls) {
      if (
        hasContent ||
        hasReceipt ||
        !Array.isArray(segment.tool_calls) ||
        segment.tool_calls.length === 0 ||
        segment.tool_calls.length > MAX_SEGMENT_TOOL_CALLS
      ) {
        return null;
      }
      const seenCallIds = new Set();
      const toolCalls = [];
      for (const call of segment.tool_calls) {
        if (
          !isPlainObject(call) ||
          typeof call.id !== "string" ||
          call.id.length === 0 ||
          seenCallIds.has(call.id) ||
          call.type !== "function" ||
          !isPlainObject(call.function) ||
          typeof call.function.name !== "string" ||
          call.function.name.length === 0 ||
          typeof call.function.arguments !== "string"
        ) {
          return null;
        }
        seenCallIds.add(call.id);
        toolCalls.push({
          id: call.id,
          type: "function",
          function: {
            name: call.function.name,
            arguments: call.function.arguments,
          },
        });
      }
      normalized.push({ tool_calls: toolCalls });
      continue;
    }
    if (typeof segment.content !== "string") return null;
    if (hasReceipt && segment.receipt !== undefined && typeof segment.receipt !== "boolean") {
      return null;
    }
    flatParts.push(segment.content);
    normalized.push(
      segment.receipt === true
        ? { content: segment.content, receipt: true }
        : { content: segment.content },
    );
  }
  if (flatParts.join("") !== content) return null;
  return normalized;
}

function canonicalizeNativeToolEvents(value, role) {
  if (
    role !== "assistant" ||
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_NATIVE_TOOL_EVENTS
  ) {
    return null;
  }
  const seen = new Set();
  const normalized = [];
  for (const item of value) {
    if (
      !isPlainObject(item) ||
      item.schema !== 1 ||
      item.source !== "agy-native" ||
      typeof item.requestId !== "string" ||
      !NATIVE_TOOL_ID_PATTERN.test(item.requestId) ||
      typeof item.callId !== "string" ||
      !NATIVE_TOOL_ID_PATTERN.test(item.callId) ||
      !Number.isSafeInteger(item.revision) ||
      item.revision < 0 ||
      !Number.isSafeInteger(item.sequence) ||
      item.sequence < 1 ||
      !NATIVE_TOOL_STATUSES.has(item.status) ||
      item.detailsPolicy !== "withheld" ||
      !NATIVE_TOOL_EVIDENCE.has(item.evidence)
    ) {
      return null;
    }
    if (
      item.name !== null &&
      (typeof item.name !== "string" || !NATIVE_TOOL_NAME_PATTERN.test(item.name))
    ) {
      return null;
    }
    if (item.evidence === "missing_terminal" && item.status !== "unknown") {
      return null;
    }
    const key = `${item.requestId}\0${item.callId}`;
    if (seen.has(key)) return null;
    seen.add(key);
    normalized.push({
      schema: 1,
      source: "agy-native",
      requestId: item.requestId,
      callId: item.callId,
      revision: item.revision,
      sequence: item.sequence,
      name: item.name,
      status: item.status,
      evidence: item.evidence,
      detailsPolicy: "withheld",
    });
  }
  return normalized;
}

function canonicalizeMessage(
  value,
  topicId,
  warnings = new BoundedWarnings(),
  contentRewrites = null,
) {
  if (!isPlainObject(value)) {
    throw new SyncProtocolError(`Topic ${topicId} contains a non-object message`);
  }

  const id = requireNonEmptyString(value.id, `Topic ${topicId} message id`);
  const role = requireNonEmptyString(value.role, `Message ${id} role`);
  if (
    Object.prototype.hasOwnProperty.call(value, "topicId") &&
    value.topicId !== null &&
    (typeof value.topicId !== "string" || value.topicId !== topicId)
  ) {
    throw new SyncProtocolError(
      typeof value.topicId === "string"
        ? `Message ${id} topicId ${value.topicId} conflicts with frame topic ${topicId}`
        : `Message ${id} topicId must be a string`,
    );
  }
  if (
    value.status === "removed" ||
    (Object.prototype.hasOwnProperty.call(value, "deletedAt") &&
      value.deletedAt !== null)
  ) {
    throw new SyncProtocolError(
      `Tombstoned message ${id} must not appear in a live pull frame`,
    );
  }

  const message = {
    id,
    role,
  };
  if (value.name !== undefined && value.name !== null) {
    if (typeof value.name !== "string") {
      throw new SyncProtocolError(`Message ${id} name must be a string`);
    }
    message.name = value.name;
  }
  if (value.content !== undefined && value.content !== null && typeof value.content !== "string") {
    const flattened = flattenMessageContent(value.content);
    if (flattened === null) {
      throw new SyncProtocolError(`Message ${id} content must be a string`);
    }
    if (contentRewrites) {
      contentRewrites.push(
        `message=${id}: non-string content flattened (${
          Array.isArray(value.content) ? "array" : "object"
        })`,
      );
    }
    message.content = flattened;
  } else {
    message.content = typeof value.content === "string" ? value.content : "";
  }
  message.timestamp = normalizeNonNegativeInteger(
    value.timestamp,
    `Message ${id} timestamp`,
  );

  for (const [key, type] of [
    ["isThinking", "boolean"],
    ["agentId", "string"],
    ["groupId", "string"],
    ["topicId", "string"],
    ["isGroupMessage", "boolean"],
  ]) {
    const fieldValue = value[key];
    if (fieldValue !== undefined && fieldValue !== null && typeof fieldValue !== type) {
      throw new SyncProtocolError(`Message ${id} ${key} must be a ${type}`);
    }
    message[key] = fieldValue ?? null;
  }

  for (const key of ["finishReason", "avatarColor"]) {
    const fieldValue = value[key];
    if (fieldValue !== undefined && fieldValue !== null) {
      if (typeof fieldValue !== "string") {
        throw new SyncProtocolError(`Message ${id} ${key} must be a string`);
      }
      message[key] = fieldValue;
    }
  }

  if (value.attachments !== undefined && value.attachments !== null) {
    if (!Array.isArray(value.attachments)) {
      throw new SyncProtocolError(`Message ${id} attachments must be an array or null`);
    }
    const attachments = [];
    for (let index = 0; index < value.attachments.length; index += 1) {
      const attachment = canonicalizeAttachment(
        value.attachments[index],
        id,
        index,
        warnings,
      );
      if (attachment) attachments.push(attachment);
    }
    if (attachments.length > 0) message.attachments = attachments;
  }

  if (isPlainObject(value.contextCompaction)) {
    message.contextCompaction = value.contextCompaction;
  }

  const assistantSegments = canonicalizeAssistantSegments(
    value.assistantSegments,
    role,
    message.content,
  );
  if (assistantSegments) {
    message.assistantSegments = assistantSegments;
  }

  const nativeToolEvents = canonicalizeNativeToolEvents(
    value.nativeToolEvents,
    role,
  );
  if (nativeToolEvents) {
    message.nativeToolEvents = nativeToolEvents;
  }

  return message;
}

function messageContentHash(message) {
  return computeMessageFingerprint(message);
}

function canonicalizeTopicFrame(value, { includeContentHash = true } = {}) {
  if (!isPlainObject(value)) {
    throw new SyncProtocolError("NDJSON frame must be an object");
  }
  const topicId = requireNonEmptyString(value.topicId, "NDJSON frame topicId");
  const hasOwnerType = value.ownerType !== undefined && value.ownerType !== null;
  const hasOwnerId = value.ownerId !== undefined && value.ownerId !== null;
  if (hasOwnerType !== hasOwnerId) {
    throw new SyncProtocolError(
      `NDJSON frame for ${topicId} requires ownerType and ownerId together`,
    );
  }
  let ownerIdentity = {};
  if (hasOwnerType) {
    if (value.ownerType !== "agent" && value.ownerType !== "group") {
      throw new SyncProtocolError(
        `NDJSON frame for ${topicId} has unsupported ownerType`,
      );
    }
    ownerIdentity = {
      ownerType: value.ownerType,
      ownerId: requireNonEmptyString(
        value.ownerId,
        `NDJSON frame ${topicId} ownerId`,
      ),
    };
  }
  if (value._error !== undefined && value._error !== null) {
    if (
      value.messages !== undefined &&
      (!Array.isArray(value.messages) || value.messages.length !== 0)
    ) {
      throw new SyncProtocolError(
        `NDJSON error frame for ${topicId} must not contain live messages`,
      );
    }
    const error = parseSyncError(value._error);
    return {
      frame: { topicId, ...ownerIdentity, messages: [], _error: error },
      warningCount: 0,
      warningSamples: [],
      contentRewriteCount: 0,
      contentRewriteSamples: [],
      contentHashes: [],
    };
  }
  if (!Array.isArray(value.messages)) {
    throw new SyncProtocolError(`NDJSON frame for ${topicId} requires messages array`);
  }

  const warnings = new BoundedWarnings();
  if (
    value.legacyAttachmentWarnings !== undefined &&
    value.legacyAttachmentWarnings !== null
  ) {
    const upstreamCount = normalizeNonNegativeInteger(
      value.legacyAttachmentWarnings,
      `NDJSON frame ${topicId} legacyAttachmentWarnings`,
    );
    const upstreamSamples = value.warningSamples ?? [];
    if (
      !Array.isArray(upstreamSamples) ||
      upstreamSamples.some((sample) => typeof sample !== "string")
    ) {
      throw new SyncProtocolError(
        `NDJSON frame ${topicId} warningSamples must contain strings`,
      );
    }
    warnings.count = upstreamCount;
    warnings.samples = upstreamSamples.slice(0, warnings.limit);
  }
  const seen = new Set();
  // Mobile 会拒绝未知响应字段，展平计数只向调用方返回、不写入 frame。
  const contentRewrites = new BoundedWarnings();
  const messages = value.messages.map((rawMessage) => {
    const message = canonicalizeMessage(rawMessage, topicId, warnings, contentRewrites);
    if (seen.has(message.id)) {
      throw new SyncProtocolError(
        `Topic ${topicId} contains duplicate message ${message.id}`,
      );
    }
    seen.add(message.id);
    if (includeContentHash) {
      message.contentHash = messageContentHash(message);
    }
    return message;
  });

  return {
    frame: {
      topicId,
      ...ownerIdentity,
      messages,
      ...(warnings.count > 0
        ? {
            legacyAttachmentWarnings: warnings.count,
            warningSamples: [...warnings.samples],
          }
        : {}),
    },
    warningCount: warnings.count,
    warningSamples: [...warnings.samples],
    contentRewriteCount: contentRewrites.count,
    contentRewriteSamples: [...contentRewrites.samples],
    contentHashes: messages.map(messageContentHash),
  };
}

function canonicalizeHistory(history, topicId, options) {
  if (!Array.isArray(history)) {
    throw new SyncProtocolError(`History root for ${topicId} must be an array`);
  }
  return canonicalizeTopicFrame({ topicId, messages: history }, options);
}

module.exports = {
  BoundedWarnings,
  MAX_WARNING_SAMPLES,
  SyncProtocolError,
  WIRE_PROTOCOL_VERSION,
  canonicalSha256,
  canonicalizeAssistantSegments,
  canonicalizeAttachment,
  canonicalizeHistory,
  canonicalizeMessage,
  canonicalizeNativeToolEvents,
  canonicalizeTopicFrame,
  flattenMessageContent,
  messageContentHash,
  normalizeNonNegativeInteger,
};
