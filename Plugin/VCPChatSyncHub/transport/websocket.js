/**
 * WebSocket 服务
 */

const { getLogger, setWss } = require("../core/logger");
const {
  LEGACY_WIRE_PROTOCOL_VERSION,
  parseJsonWithoutDuplicateKeys,
  resolveWireProtocol,
  validateSyncRequestFrame,
} = require("../protocol");
const {
  createSyncError,
  createSyncErrorFrame,
  parseSyncError,
  withSyncErrorContext,
} = require("../error-contract");
const { TextDecoder } = require("node:util");
const crypto = require("node:crypto");

let WebSocket;
try {
  WebSocket = require("ws");
} catch (e) {
  console.error("[VCPMobileSync] 缺失 ws:", e.message);
}

let wss = null;
let wsServerPort = null;
// 绑定状态对外可观测。EADDRINUSE 只会触发一次异步 error 回调，之后本插件不再
// 重试绑定，因此必须把"同步总线未启动"保留成可查询状态，而不是只落一行日志。
let wsBindState = {
  bound: false,
  port: null,
  lastError: null,
  lastErrorMessage: null,
  lastErrorAt: null,
};

function errorStageForPayload(payload, versionAccepted, currentStage) {
  if (!versionAccepted || payload?.type === "VERSION_CHECK") return "handshake";
  if (payload?.type === "SYNC_ERROR") return "shutdown";
  if (
    payload?.type === "SYNC_MESSAGE_DIFF_REQUEST" ||
    payload?.type === "SYNC_MESSAGE_DIFF_BATCH" ||
    payload?.type === "GET_MESSAGE_MANIFEST"
  ) {
    return "messages";
  }
  if (
    payload?.type === "SYNC_TOPIC_DIFF_REQUEST" ||
    payload?.type === "SYNC_TOPIC_HASH_BATCH" ||
    payload?.type === "SYNC_TOPIC_HASH_BATCH_V2"
  ) {
    return "topic_validation";
  }
  if (
    payload?.type === "SYNC_MANIFEST" ||
    payload?.type === "SYNC_MANIFEST_REQUEST"
  ) {
    if (payload?.manifestType) {
      return payload.manifestType === "topic"
        ? "topic_metadata"
        : "owner_metadata";
    }
    return ["topic", "agent_topic", "group_topic"].includes(payload.dataType)
      ? "topic_metadata"
      : "owner_metadata";
  }
  if (
    payload?.type === "SYNC_ENTITY_UPDATE" ||
    payload?.type === "SYNC_ENTITY_DELETE"
  ) {
    if (payload.dataType === "message" || payload.targetType === "message") {
      return "messages";
    }
    if (payload.targetType === "topic") return "topic_metadata";
    return ["topic", "agent_topic", "group_topic"].includes(payload.dataType)
      ? "topic_metadata"
      : "owner_metadata";
  }
  if (
    (payload?.type === "PHASE_START" || payload?.type === "PHASE_COMPLETED") &&
    [
      "owner_metadata",
      "topic_metadata",
      "topic_validation",
      "messages",
      "finalize",
    ].includes(payload.phase)
  ) {
    if (
      payload.type === "PHASE_COMPLETED" &&
      Number.isSafeInteger(payload.sessionId) &&
      Number.isSafeInteger(payload.attemptId) &&
      typeof payload.nonce === "string"
    ) {
      return "finalize";
    }
    return payload.phase;
  }
  return currentStage;
}

function parseClientSyncFailure(value, protocolVersion) {
  if (protocolVersion !== LEGACY_WIRE_PROTOCOL_VERSION) {
    return parseSyncError(value);
  }
  const code = value && typeof value.code === "string" && value.code.length > 0
    ? value.code
    : "MOBILE_SYNC_ERROR";
  const message = value && typeof value.message === "string" && value.message.length > 0
    ? value.message
    : "Mobile reported a sync failure";
  return Object.assign(new Error(message), { code });
}

function createProtocolErrorFrame(error, protocolVersion) {
  if (protocolVersion !== LEGACY_WIRE_PROTOCOL_VERSION) {
    return createSyncErrorFrame(error);
  }
  return {
    type: "SYNC_ERROR",
    error: {
      code: error.code || "SYNC_ATTEMPT_FAILED",
      message: error.message || "Desktop sync failed",
    },
  };
}

/**
 * 启动 WebSocket 服务器
 * @param {object} params
 * @param {number} params.port - 端口
 * @param {string} params.syncToken - 同步令牌
 * @param {function} params.onMessage - 消息处理回调
 * @returns {object|null} WebSocket 服务器实例
 */
function startWsServer({ port, syncToken, onMessage }) {
  if (!WebSocket) {
    const logger = getLogger();
    logger.logOperation("websocket", "init", "wsServer", "error", "WebSocket module not available");
    return null;
  }

  // 关闭旧服务
  if (wss) {
    try {
      wss.close();
    } catch {}
    wss = null;
    wsServerPort = null;
  }

  wsBindState = {
    bound: false,
    port,
    lastError: null,
    lastErrorMessage: null,
    lastErrorAt: null,
  };

  wss = new WebSocket.Server({
    host: "0.0.0.0",
    port,
    maxPayload: 32 * 1024 * 1024,
  });
  wsServerPort = port;
  setWss(wss);

  wss.on("listening", () => {
    const logger = getLogger();
    wsBindState = {
      bound: true,
      port,
      lastError: null,
      lastErrorMessage: null,
      lastErrorAt: null,
    };
    logger.logInfo("websocket", `WebSocket 同步总线已启动: ws://0.0.0.0:${port}`);
  });

  wss.on("error", (err) => {
    const logger = getLogger();
    const code = err && err.code ? String(err.code) : "UNKNOWN";
    wsBindState = {
      bound: false,
      port,
      lastError: code,
      lastErrorMessage: err && err.message ? String(err.message) : null,
      lastErrorAt: Date.now(),
    };
    logger.logOperation("websocket", "error", "wsServer", "error", `port=${port}, ${err.message}`);

    if (code === "EADDRINUSE") {
      // 绑定冲突是运维级故障：移动端同步会完全不可用，而本插件不会自动重试。
      // 典型成因是上一代进程脱离了进程管理器仍在监听该端口（孤儿残留），
      // 此时进程管理器的进程列表全部正常，只有端口归属能暴露真相。
      logger.logOperation(
        "websocket",
        "bind_conflict",
        "wsServer",
        "error",
        `port=${port} is already in use; mobile sync bus is DOWN and will not be retried`,
      );
      console.error(
        `[VCPChatSyncHub] CRITICAL: port ${port} is already in use. ` +
          `The mobile sync bus did NOT start and will not be retried automatically. ` +
          `Identify the holder with "netstat -ano | findstr :${port}" (Windows) or ` +
          `"ss -ltnp | grep :${port}" (Linux), then verify whether it is a stale instance ` +
          `that escaped the process manager. Process-manager listings alone cannot reveal this.`,
      );
    }
  });

  wss.on("connection", (ws, req) => {
    const requestUrl = req?.url || "/";
    const url = new URL(
      requestUrl,
      `http://${req.headers.host || "127.0.0.1"}`,
    );
    let pathname = url.pathname;

    // 移除末尾斜杠
    if (pathname.endsWith("/") && pathname.length > 1) {
      pathname = pathname.slice(0, -1);
    }

    // 验证路径
    if (pathname !== "/" && pathname !== "/ws-sync") {
      const logger = getLogger();
      logger.logOperation("websocket", "connection", req.socket?.remoteAddress || "unknown", "warn", `unknown path: ${pathname}`);
      ws.close(1008, "Unsupported path");
      return;
    }

    // 验证令牌
    const token = url.searchParams.get("token") || "";
    const expected = Buffer.from(String(syncToken || ""));
    const provided = Buffer.from(String(token));
    const authenticated = expected.length > 0 &&
      expected.length === provided.length &&
      crypto.timingSafeEqual(expected, provided);
    if (!authenticated) {
      const logger = getLogger();
      logger.logOperation("websocket", "connection", req.socket?.remoteAddress || "unknown", "warn", "unauthorized");
      ws.close(4001, "Unauthorized");
      return;
    }

    const logger = getLogger();
    logger.startSession("sync");
    logger.logOperation(
      "websocket",
      "connection",
      req.socket?.remoteAddress || "unknown",
      "success",
      `token=ok, path=${pathname}`,
    );

    let versionAccepted = false;
    let protocolVersion = null;
    let currentStage = "handshake";
    let terminated = false;
    let messageChain = Promise.resolve();
    const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

    const handleMessage = async (message) => {
      if (terminated) return;
      let payload = null;
      try {
        const text =
          typeof message === "string" ? message : utf8Decoder.decode(message);
        payload = parseJsonWithoutDuplicateKeys(text);
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
          throw createSyncError(
            "PROTOCOL_INVALID",
            "WebSocket payload must be an object",
            { stage: "handshake" },
          );
        }
        if (!versionAccepted && payload.type !== "VERSION_CHECK") {
          throw createSyncError(
            "VERSION_CHECK_REQUIRED",
            "VERSION_CHECK must be the first business frame",
          );
        }
        if (versionAccepted && payload.type === "VERSION_CHECK") {
          throw createSyncError(
            "VERSION_CHECK_DUPLICATE",
            "VERSION_CHECK may only appear once per connection",
          );
        }
        const frameProtocolVersion = payload.type === "VERSION_CHECK"
          ? resolveWireProtocol(payload)
          : protocolVersion;
        validateSyncRequestFrame(payload, frameProtocolVersion);
        if (payload.type === "SYNC_ERROR") {
          throw withSyncErrorContext(
            parseClientSyncFailure(payload.error, frameProtocolVersion),
            {
            code: "MOBILE_SYNC_ERROR",
            origin: "mobile_sync",
            stage: "shutdown",
            },
          );
        }

        const response = await onMessage(payload, {
          protocolVersion: frameProtocolVersion,
          legacy: frameProtocolVersion === LEGACY_WIRE_PROTOCOL_VERSION,
        });
        if (payload.type === "VERSION_CHECK") {
          protocolVersion = frameProtocolVersion;
          versionAccepted = true;
          currentStage = "startup";
        } else {
          currentStage = errorStageForPayload(
            payload,
            versionAccepted,
            currentStage,
          );
        }
        if (response) {
          const responseText = JSON.stringify(response);
          const logger = getLogger();
          // 记录发送给手机端的响应摘要
          if (response.type === "SYNC_DIFF_RESULTS" && Array.isArray(response.data)) {
            const pullItems = response.data.filter(r => r.action === "PULL");
            const pushItems = response.data.filter(r => r.action === "PUSH");
            logger.logInfo("websocket", `→ 发送 ${response.type} (dataType=${response.dataType}): total=${response.data.length}, PULL=${pullItems.length}, PUSH=${pushItems.length}, bytes=${responseText.length}`);
          } else {
            logger.logInfo("websocket", `→ 发送 ${response.type || "unknown"}: bytes=${responseText.length}`);
          }
          await new Promise((resolve, reject) => {
            ws.send(responseText, (error) => (error ? reject(error) : resolve()));
          });
        }
      } catch (e) {
        terminated = true;
        const logger = getLogger();
        const error = withSyncErrorContext(e, {
          code: "SYNC_ATTEMPT_FAILED",
          origin: "desktop_plugin",
          stage: errorStageForPayload(payload, versionAccepted, currentStage),
        });
        logger.logOperation(
          "websocket",
          "message_handler",
          error.code,
          "error",
          `origin=${error.origin} stage=${error.stage} ${error.message}`,
        );
        if (ws.readyState === WebSocket.OPEN) {
          const frame = JSON.stringify(
            createProtocolErrorFrame(error, protocolVersion),
          );
          try {
            await new Promise((resolve) => ws.send(frame, resolve));
          } catch {}
          ws.close(1002, "Sync protocol failure");
        }
      }
    };

    ws.on("message", (message) => {
      messageChain = messageChain.then(() => handleMessage(message));
    });

    ws.on("close", (code, reason) => {
      terminated = true;
      const logger = getLogger();
      logger.logOperation("websocket", "disconnection", req.socket?.remoteAddress || "unknown", "info", `code=${code}`);
      logger.endSession();
    });
  });

  return wss;
}

function stopWsServer() {
  if (!wss) return;
  try {
    for (const client of wss.clients || []) client.terminate();
    wss.close();
  } catch {}
  wss = null;
  wsServerPort = null;
  wsBindState = {
    bound: false,
    port: null,
    lastError: null,
    lastErrorMessage: null,
    lastErrorAt: null,
  };
  setWss(null);
}

// 同步总线绑定状态快照。bound 为 true 才代表移动端同步真正可用；
// listening 仅说明进程内持有 server 对象，不足以证明端口绑定成功。
function getWsServerStatus() {
  return {
    bound: wsBindState.bound === true,
    port: wsBindState.port,
    lastError: wsBindState.lastError,
    lastErrorMessage: wsBindState.lastErrorMessage,
    lastErrorAt: wsBindState.lastErrorAt,
    listening: !!(wss && wsServerPort !== null),
  };
}

module.exports = {
  startWsServer,
  stopWsServer,
  getWsServerStatus,
};
