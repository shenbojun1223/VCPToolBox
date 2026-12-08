const fieldBoundary = require('../vcpLoop/fieldBoundaryDispatch');
const { matchesNativeToolIsolation } = require('../nativeToolIsolation.js');
const { UpstreamError, assertResponseOk, abortableDelay, abortError, throwIfAborted, isClaudeBridgeModel } = require('../upstreamErrors.js');
// modules/handlers/nonStreamHandler.js
// AICW 内层禁工具消费回执（opt-in）：仅在请求携带本机控制头时写入保留响应头。
const { emitVcpToolForbiddenReceipt } = require('../vcpToolForbiddenReceipt.js');
const vcpInfoHandler = require('../../vcpInfoHandler.js');
const { inspectModelOutput, NOTICE: modelProtocolNotice } = require('../vcpLoop/modelOutputGuard');
const contextBudget = require('../contextBudget.js');
const finalContextStore = require('../finalContextStore.js');
const roleDivider = require('../roleDivider.js');
const { formatToolResultBatch, projectToolBatchForUpstream, buildToolPayloadMessage } = require('../toolResultBatch.js');
const { NATIVE_CALL_ID, entriesOf, admitNativeCalls, rejectionNotice, buildBoundedNativeReceipts } = require('../nativeToolLoop');
const protocolCorrection = require('../vcpLoop/protocolCorrection');
const { gateBusyAt } = require('../vcpLoop/breakpointCompaction');

const {
  buildClientVisibleContent,
  removeReasoningFields,
  normalizeReasoningTag,
  shouldConvertReasoningForModel
} = require('../reasoningContentAdapter.js');
const { createRollKeeper } = require('../vcpLoop/rollKeeper');

// 读取软预算配置：缺失/空白/非法/非正数一律视为禁用 token 黄灯（0），绝不让请求抛错。
function readSoftTokenBudgetEnv() {
  const raw = process.env.VCP_CONTEXT_SOFT_BUDGET;
  if (raw === undefined || raw === null) return 0;
  const trimmed = String(raw).trim();
  if (trimmed === '') return 0;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function hasVisibleContent(content) {
  if (typeof content === 'string') return content.trim().length > 0;
  if (Array.isArray(content)) {
    return content.some(part => {
      if (typeof part === 'string') return part.trim().length > 0;
      if (part?.type === 'text' && typeof part.text === 'string') return part.text.trim().length > 0;
      return false;
    });
  }
  return content !== undefined && content !== null && String(content).trim().length > 0;
}

function hasReasoningOnlySignal(message, choice) {
  const reasoningKeys = [
    'reasoning_content',
    'reasoning',
    'reasoning_details',
    'thought',
    'thoughts',
    'thinking',
    'reasoning_text'
  ];

  const hasReasoningField = (obj) => obj && typeof obj === 'object' && reasoningKeys.some(key => hasVisibleContent(obj[key]));
  return hasReasoningField(message) || hasReasoningField(choice) || hasReasoningField(choice?.delta);
}

function hasToolOrRefusalPayload(message) {
  return (
    (Array.isArray(message?.tool_calls) && message.tool_calls.length > 0) ||
    (message?.function_call && typeof message.function_call === 'object') ||
    hasVisibleContent(message?.refusal)
  );
}

function parseNonStreamResponse(rawResponseText) {
  try {
    const parsedJson = JSON.parse(rawResponseText);
    return {
      parsedJson,
      message: parsedJson.choices?.[0]?.message || null,
      choice: parsedJson.choices?.[0] || null
    };
  } catch (e) {
    return { parsedJson: null, message: null, choice: null };
  }
}

function hasNativeToolCallPayload(message) {
  return (
    (message?.tool_calls != null && (Array.isArray(message.tool_calls) ? message.tool_calls.length > 0 : typeof message.tool_calls === 'object')) ||
    Boolean(message?.function_call && typeof message.function_call === 'object')
  );
}

function isCompleteNonStreamResponse(readResult) {
  const { parsedJson, message, choice } = parseNonStreamResponse(readResult.text);
  if (!readResult.response.ok || readResult.semanticRetryExhausted || !parsedJson || parsedJson.error || !message) {
    return false;
  }
  if (hasNativeToolCallPayload(message) &&
      ['tool_calls', 'function_call', 'stop'].includes(choice?.finish_reason)) {
    return true;
  }
  return hasVisibleContent(message.content) && choice?.finish_reason === 'stop';
}

function isReasoningOnlyNonStreamResponse(rawResponseText) {
  const { parsedJson, message, choice } = parseNonStreamResponse(rawResponseText);
  if (!parsedJson || !message || hasToolOrRefusalPayload(message)) return false;
  return !hasVisibleContent(message.content) && hasReasoningOnlySignal(message, choice);
}

async function readNonStreamResponseWithSemanticRetry({
  initialResponse = null,
  fetchResponse,
  retries = 3,
  delay = 1000,
  debugMode = false,
  signal,
  label = 'non_stream',
  timelineTrace
}) {
  const maxAttempts = Math.max(Number.isFinite(Number(retries)) && Number(retries) > 0 ? Math.floor(Number(retries)) : 1, 1);
  let response = initialResponse;
  let responseText = '';
  let lastReasoningOnlyText = '';

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    throwIfAborted(signal);
    if (!response) {
      response = await fetchResponse(attempt);
    }

    await assertResponseOk(response, { phase: label === 'initial' ? 'initial' : 'tool_continuation' }, signal);
    const upstreamAttempt = timelineTrace?.responses.get(response);
    timelineTrace?.emit('upstream_body_read_started', { attempt: upstreamAttempt });
    let arrayBuffer;
    const abortRead = () => response.body?.destroy(abortError());
    signal?.addEventListener('abort', abortRead, { once: true });
    try {
      throwIfAborted(signal);
      arrayBuffer = await response.arrayBuffer();
      timelineTrace?.emit('upstream_body_read_finished', { attempt: upstreamAttempt });
    } catch (error) {
      const code = error?.code;
      const errorCode = typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : undefined;
      timelineTrace?.emit('upstream_body_read_failed', { attempt: upstreamAttempt, errorCode });
      response.body?.destroy();
      throw new UpstreamError({ status: response.status,
        code: signal?.aborted ? 'aborted' : 'stream_error',
        phase: label === 'initial' ? 'initial' : 'tool_continuation', attempt: attempt + 1 });
    } finally {
      signal?.removeEventListener('abort', abortRead);
    }
    throwIfAborted(signal);
    responseText = Buffer.from(arrayBuffer).toString('utf-8');

    if (!isReasoningOnlyNonStreamResponse(responseText)) {
      return {
        response,
        text: responseText,
        semanticRetryTriggered: attempt > 0,
        semanticRetryExhausted: false
      };
    }

    lastReasoningOnlyText = responseText;
    if (attempt >= maxAttempts - 1) {
      if (debugMode) {
        console.warn(`[NonStream Semantic Retry] ${label}: reasoning-only response detected, but semantic retries are exhausted. Returning last response.`);
      }
      return {
        response,
        text: lastReasoningOnlyText,
        semanticRetryTriggered: true,
        semanticRetryExhausted: true
      };
    }

    const currentDelay = delay * (attempt + 1);
    if (debugMode) {
      console.warn(`[NonStream Semantic Retry] ${label}: upstream returned reasoning-only response without visible content. Retrying in ${currentDelay}ms... (${attempt + 1}/${maxAttempts})`);
    }
    await abortableDelay(currentDelay, signal);
    response = null;
  }

  return {
    response,
    text: responseText || lastReasoningOnlyText,
    semanticRetryTriggered: true,
    semanticRetryExhausted: true
  };
}

class NonStreamHandler {
  constructor(context) {
    this.context = context;
    this.config = context;
  }

  async handle(req, res, firstAiAPIResponse) {
    const {
      apiUrl,
      apiKey,
      pluginManager,
      writeDebugLog,
      writeChatLog,
      DEBUG_MODE,
      SHOW_VCP_OUTPUT,
      maxVCPLoopNonStream,
      apiRetries,
      apiRetryDelay,
      RAGMemoRefresh,
      enableRoleDivider,
      touchRequestActivity,
      toolExecutor,
      ToolCallParser,
      abortController,
      originalBody,
      clientIp,
      _refreshRagBlocksIfNeeded,
      fetchWithRetry,
      budgetGuard,
      agentDelegation,
      timelineTrace,
      vcpToolUseForbidden,
      vcpToolForbiddenReceipt,
      apiConnectionTimeoutMs,
      semanticModelFallbackCandidates,
      oneRingResponseMeta,
      shouldProcessMedia,
      shouldProcessMediaPlus,
      isTextOnlyForceTranslateModel,
      requestPreprocessorConfig,
      openCodeGoSessionHeader,
      reasoningToContentEnabled: reasoningToContentGloballyEnabled,
      reasoningToContentTag,
      reasoningToContentModels
    } = this.context;

    const shouldShowVCP = SHOW_VCP_OUTPUT || this.context.forceShowVCP;
    const reasoningToContentEnabled = shouldConvertReasoningForModel(
      originalBody.model,
      reasoningToContentGloballyEnabled,
      reasoningToContentModels
    );
    const reasoningTag = normalizeReasoningTag(reasoningToContentTag);

    const containsImageUrlPart = (content) => Array.isArray(content) &&
      content.some(part => part?.type === 'image_url' && part.image_url && typeof part.image_url.url === 'string');

    const maybeTranslateToolPayloadMedia = async (content) => {
      if (!containsImageUrlPart(content)) return content;

      const shouldTranslateToolMedia = shouldProcessMedia || isTextOnlyForceTranslateModel;
      if (!shouldTranslateToolMedia) return content;

      const processorName = pluginManager.messagePreprocessors.has('MultiModalProcessor')
        ? 'MultiModalProcessor'
        : 'ImageProcessor';
      if (!pluginManager.messagePreprocessors.has(processorName)) {
        if (DEBUG_MODE) console.warn(`[VCP NonStream Loop] Tool payload contains image_url, but ${processorName} is unavailable. Forwarding original payload.`);
        return content;
      }

      const originalImageParts = content.filter(part => part?.type === 'image_url' && part.image_url && typeof part.image_url.url === 'string');
      const payloadMessage = { role: 'user', content: JSON.parse(JSON.stringify(content)) };

      if (DEBUG_MODE) {
        console.log(`[VCP NonStream Loop] Translating tool-returned image_url content via ${processorName}. textOnly=${!!isTextOnlyForceTranslateModel}, plus=${!!shouldProcessMediaPlus}`);
      }

      let translatedMessages;
      try {
        translatedMessages = await pluginManager.executeMessagePreprocessor(
          processorName,
          [payloadMessage],
          requestPreprocessorConfig || {}
        );
      } catch (pluginError) {
        console.error(`[VCP NonStream Loop] Error translating tool-returned media via ${processorName}:`, pluginError);
        return content;
      }

      const translatedContent = translatedMessages?.[0]?.content;
      if (!Array.isArray(translatedContent)) return content;

      if (shouldProcessMediaPlus && !isTextOnlyForceTranslateModel) {
        const translatedWithoutImages = translatedContent.filter(part => part?.type !== 'image_url');
        return [
          ...translatedWithoutImages,
          ...JSON.parse(JSON.stringify(originalImageParts))
        ];
      }

      return translatedContent;
    };

    // round：工具循环的轮次，给断点压缩记下这一轮实际发出的请求（存档用同一份请求体，命中缓存）。
    const fetchNonStreamCompletion = (body, label, round = null) => {
      const projected = projectToolBatchForUpstream(body, { ownsNativeVcpTools: this.context.ownsNativeVcpTools === true });
      const noteLoopDispatch = round ? this.context.loopCompaction?.noteSent({
        round, sentCount: projected.messages?.length ?? 0, loopCount: body.messages?.length ?? 0, body: projected,
      }) : null;
      return fetchWithRetry(
        `${apiUrl}/v1/chat/completions`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}`, ...openCodeGoSessionHeader },
          body: JSON.stringify(projected),
          signal: abortController.signal,
        },
        { retries: apiRetries, delay: apiRetryDelay, debugMode: DEBUG_MODE, connectionTimeout: apiConnectionTimeoutMs, modelFallbackCandidates: semanticModelFallbackCandidates, timelineTrace, phase: label === 'initial' ? 'initial' : 'tool_continuation', noteLoopDispatch }
      );
    };

    const firstReadResult = await readNonStreamResponseWithSemanticRetry({
      initialResponse: firstAiAPIResponse,
      fetchResponse: () => fetchNonStreamCompletion(originalBody, 'initial'),
      retries: isClaudeBridgeModel(originalBody.model) ? 1 : apiRetries,
      delay: apiRetryDelay,
      debugMode: DEBUG_MODE,
      signal: abortController.signal,
      label: 'initial',
      timelineTrace
    });
    firstAiAPIResponse = firstReadResult.response;
    const aiResponseText = firstReadResult.text;
    const noteUpstreamUsage = (responseText, isInitial = false) => {
      try {
        const usage = JSON.parse(responseText)?.usage;
        if (isInitial) finalContextStore.recordUpstreamUsage(originalBody.requestId || originalBody.messageId, usage);
        budgetGuard?.noteUsage(usage, isInitial ? firstAiAPIResponse?.vcpAttemptModel : undefined);
        this.context.loopCompaction?.noteUsage(usage);
      } catch (_) { /* 非 JSON 响应没有 usage，面板保留本地估算 */ }
    };
    noteUpstreamUsage(aiResponseText, true);

    /**
     * 工具循环每次再发上游之前的预算检查。超预算时先压缩本轮之前的工具结果，
     * 仍然超则返回说明文字（调用方把它交给客户端并退出循环）；可以发送时返回 null。
     */
    let delegationBudgetStop = null;
    const checkLoopBudget = (messages) => {
      if (!budgetGuard?.active) return null;
      const build = () => projectToolBatchForUpstream(
        { ...originalBody, messages, stream: false },
        { ownsNativeVcpTools: this.context.ownsNativeVcpTools === true }
      );
      let body = build();
      let check = budgetGuard.check(body, 'tool_loop', { silent: budgetGuard.enforcing });
      if (check.over && budgetGuard.enforcing) {
        let roundStartIndex = messages.length;
        for (let i = messages.length - 1; i >= 0; i--) {
          if (messages[i]?.role === 'assistant') { roundStartIndex = i; break; }
        }
        const slimmed = contextBudget.slimToFit(messages, roundStartIndex, () => budgetGuard.check(build(), 'tool_loop', { silent: true }).over);
        if (slimmed > 0) {
          body = build();
          const before = check.estimated;
          check = budgetGuard.check(body, 'tool_loop', { silent: true });
          console.warn(`[ContextBudget] 工具循环超预算，已压缩 ${slimmed} 条较早的工具结果: ${before} -> ${check.estimated} / ${check.limit}`);
        }
      }
      if (check.over && budgetGuard.enforcing) {
        console.warn(`[ContextBudget] 工具循环已停止: estimated=${check.estimated} limit=${check.limit}`);
        const breakdown = budgetGuard.breakdown(body);
        if (agentDelegation) delegationBudgetStop = { stage: 'tool_loop', estimated: check.estimated, limit: check.limit, breakdown };
        return `\n\n> [!WARNING]\n> ${contextBudget.exceededMessage(check, 'tool_loop', breakdown)}\n`;
      }
      budgetGuard.noteRequest(body);
      return null;
    };
    let chatLogs = [];
    let oneRingAssistantTurnParts = [];
    let validUpstreamTurns = isCompleteNonStreamResponse(firstReadResult);
    let completed = false;
    let protocolHalt = null;
    let currentInspection = null;
    let currentExecutionText = '';

    let fullContentFromAI = '';
    let currentAIContentForClient = '';
    const extractedResponse = (rawResponseText) => parseNonStreamResponse(rawResponseText);
    const extractVisibleContent = (message, fallbackText = '') => {
      currentInspection = inspectModelOutput(message ? (message.content || '') : fallbackText);
      protocolHalt = currentInspection.halt;
      currentExecutionText = currentInspection.executionText;
      return currentInspection.content;
    };
    const extractClientContent = (message, fallbackText = '', choice = null) => {
      if (!message) return currentInspection?.content || fallbackText;
      return buildClientVisibleContent(
        { ...message, content: currentInspection.content },
        reasoningToContentEnabled,
        reasoningTag,
        choice,
        choice?.delta
      );
    };

    const initParsedResponse = extractedResponse(aiResponseText);
    const initMessage = initParsedResponse.message;
    if (initMessage) {
      fullContentFromAI = extractVisibleContent(initMessage);
      currentAIContentForClient = extractClientContent(initMessage, '', initParsedResponse.choice);
    } else {
      fullContentFromAI = extractVisibleContent(null, aiResponseText);
      currentAIContentForClient = fullContentFromAI;
    }
    if (writeChatLog) chatLogs.push({ request: originalBody, response: initMessage || fullContentFromAI});
    if (!protocolHalt && fullContentFromAI && fullContentFromAI.trim()) {
      oneRingAssistantTurnParts.push(fullContentFromAI);
    }

    let recursionDepth = 0;
    const parsedMaxRecursion = Number.parseInt(maxVCPLoopNonStream, 10);
    const maxRecursion = Number.isFinite(parsedMaxRecursion) && parsedMaxRecursion > 0
      ? parsedMaxRecursion
      : 20;
    const rollKeeper = createRollKeeper({ maxRecursion, tokenBudget: readSoftTokenBudgetEnv() });
    const maxCorrectionRetries = protocolCorrection.getMaxCorrectionRetries(this.context.maxProtocolCorrectionRetries);
    let correctionRetries = 0;
    // 硬暂停（repeat_halt）时保存停止信息，交由循环后的 stuck 分支统一收口。
    let stuckHalt = null;
    let conversationHistoryForClient = [];
    let currentAIContentForLoop = fullContentFromAI;
    // AICW 内层禁工具消费回执：仅记录本次请求真实发生的分支事实（是否跳过解析、
    // 实际执行了几个内层工具）。未 opt-in 时这两个变量只被写入、不会被读用。
    let toolParseSkippedThisRequest = false;
    let toolExecutionsThisRequest = 0;
    let currentParsedResponse = initParsedResponse;
    let nativeTerminalResponse = null;
    let currentMessagesForNonStreamLoop = originalBody.messages ? JSON.parse(JSON.stringify(originalBody.messages)) : [];
    // 断点压缩（modules/vcpLoop/breakpointCompaction.js）：工具结果之后、派发下一轮之前是一个断点。
    const loopBreakpoint = async () => {
      const loopCompaction = this.context.loopCompaction;
      if (!loopCompaction) return;
      loopCompaction.atBreakpoint({ kind: 'tool', gateBusy: gateBusyAt(this.context), messages: currentMessagesForNonStreamLoop });
      await loopCompaction.spliceAt(currentMessagesForNonStreamLoop);
    };
    const noteToolBatch = content => {
      if (content) this.context.loopCompaction?.noteBatch(content);
      return content;
    };

    do {
      // 检查中止信号并刷新非流式多轮工具循环活性时间戳
      if (abortController && abortController.signal.aborted) {
        if (DEBUG_MODE) console.log('[VCP NonStream Loop] Abort detected, exiting loop.');
        break;
      }
      touchRequestActivity?.();

      if (protocolHalt) {
        conversationHistoryForClient.push(modelProtocolNotice);
        completed = false;
        break;
      }
      const rollInjection = rollKeeper.evaluate({ recursionDepth, messages: currentMessagesForNonStreamLoop });
      if (rollInjection && rollInjection.kind === 'repeat_halt') {
        // 同指纹连续失败达到阈值：硬暂停本轮工具循环，未派发的工具一律不执行。
        stuckHalt = rollInjection;
        break;
      }
      let anyToolProcessedInCurrentIteration = false;
      conversationHistoryForClient.push(currentAIContentForClient);

      toolParseSkippedThisRequest = vcpToolUseForbidden === true;
      const nativeMessage = currentParsedResponse.message;
      const nativeChoice = currentParsedResponse.choice;
      let nativeCalls = null;
      let ownedCalls = null;
      if (validUpstreamTurns && !protocolHalt && hasNativeToolCallPayload(nativeMessage)) {
        const isolateTurn = matchesNativeToolIsolation(originalBody?.model) ||
          matchesNativeToolIsolation(currentParsedResponse.parsedJson?.model);
        if (isolateTurn) { completed = false; break; }
        if (!this.context.ownsNativeVcpTools) {
          nativeTerminalResponse = currentParsedResponse.parsedJson;
          completed = true;
          break;
        }
        const rawEntries = entriesOf(nativeMessage);
        const batch = admitNativeCalls(rawEntries, name => !!pluginManager?.getPlugin?.(name));
        const notice = rejectionNotice(batch, originalBody);
        const canRetryRejectedNative = Boolean(
          !vcpToolUseForbidden &&
          !batch.calls.length &&
          batch.rejected.length > 0 &&
          typeof fetchWithRetry === 'function' &&
          correctionRetries < maxCorrectionRetries &&
          !ToolCallParser.endsWithCompleteToolRequest?.(currentExecutionText)
        );
        if (notice && !canRetryRejectedNative) conversationHistoryForClient.push(notice);
        if (!vcpToolUseForbidden && batch.calls.length) {
          nativeCalls = batch.calls;
          ownedCalls = batch.normalized;
        } else if (canRetryRejectedNative) {
          correctionRetries += 1;
          const diagnostics = protocolCorrection.diagnoseNativeBatch(rawEntries, batch, pluginManager);
          const assistantBody = (currentAIContentForLoop && currentAIContentForLoop.trim())
            ? currentAIContentForLoop
            : '（上一轮发起了格式无效的原生工具调用）';
          currentMessagesForNonStreamLoop.push({ role: 'assistant', content: assistantBody });
          currentMessagesForNonStreamLoop.push({
            role: 'user',
            content: protocolCorrection.buildNativeCorrectionPrompt(diagnostics)
          });
          console.warn(`[VCP NonStream Protocol Correction] requestId=${originalBody?.requestId || originalBody?.messageId || 'unknown'} 原生 FC 整批被拒，正在内存纠偏重试（第 ${correctionRetries}/${maxCorrectionRetries} 次）`);
          const retryBudgetNotice = checkLoopBudget(currentMessagesForNonStreamLoop);
          if (retryBudgetNotice) {
            conversationHistoryForClient.push(retryBudgetNotice);
            break;
          }
          const retryBody = { ...originalBody, messages: currentMessagesForNonStreamLoop, stream: false };
          const retryReadResult = await readNonStreamResponseWithSemanticRetry({
            fetchResponse: () => fetchNonStreamCompletion(retryBody, `native_correction_${correctionRetries}`),
            retries: isClaudeBridgeModel(retryBody.model) ? 1 : apiRetries,
            delay: apiRetryDelay,
            debugMode: DEBUG_MODE,
            signal: abortController.signal,
            label: `native_correction_${correctionRetries}`,
            timelineTrace
          });
          if (!retryReadResult.response.ok) break;
          validUpstreamTurns = validUpstreamTurns && isCompleteNonStreamResponse(retryReadResult);
          const retryText = retryReadResult.text;
          noteUpstreamUsage(retryText);
          const retryParsedResponse = extractedResponse(retryText);
          currentParsedResponse = retryParsedResponse;
          const retryMessage = retryParsedResponse.message;
          const clientLinePrefix = conversationHistoryForClient.some(s => s && s.length > 0) ? '\n' : '';
          if (retryMessage) {
            currentAIContentForLoop = extractVisibleContent(retryMessage);
            currentAIContentForClient = clientLinePrefix + extractClientContent(retryMessage, '', retryParsedResponse.choice);
          } else {
            currentAIContentForLoop = extractVisibleContent(null, retryText);
            currentAIContentForClient = clientLinePrefix + currentAIContentForLoop;
          }
          if (!protocolHalt && currentAIContentForLoop && currentAIContentForLoop.trim()) {
            oneRingAssistantTurnParts.push(currentAIContentForLoop);
          }
          if (writeChatLog) {
            chatLogs.push({ request: currentMessagesForNonStreamLoop, response: retryMessage || retryText });
          }
          continue;
        } else if (vcpToolUseForbidden || !ToolCallParser.endsWithCompleteToolRequest?.(currentExecutionText)) {
          completed = false;
          break;
        }
      }
      const skipTools = vcpToolUseForbidden || protocolHalt || !validUpstreamTurns;
      const boundary = !skipTools && !ownedCalls ? fieldBoundary.inspectFieldBoundaryTurn(currentExecutionText) : null;
      if (boundary?.kind === 'invalid') {
        protocolHalt = boundary.status;
        completed = false;
        break;
      }
      let textProtocolErrors = [];
      let toolCalls;
      if (skipTools) {
        toolCalls = [];
        if (!vcpToolUseForbidden && !protocolHalt && !ownedCalls) {
          textProtocolErrors = protocolCorrection.inspectTextToolCalls(currentExecutionText, {
            ToolCallParser,
            pluginManager
          }).protocolErrors;
        }
      } else if (ownedCalls) {
        toolCalls = ownedCalls;
      } else if (boundary?.kind === 'repaired') {
        toolCalls = boundary.calls;
      } else {
        const textInspection = protocolCorrection.inspectTextToolCalls(currentExecutionText, {
          ToolCallParser,
          pluginManager
        });
        toolCalls = textInspection.validCalls;
        textProtocolErrors = textInspection.protocolErrors;
      }
      const makeAssistantMessage = () => {
        if (!ownedCalls) return { role: 'assistant', content: currentAIContentForLoop };
        const { content, reasoning_content, reasoning_details } = nativeMessage;
        return {
          role: 'assistant',
          content: content ?? null,
          tool_calls: nativeCalls,
          ...(reasoning_content != null ? { reasoning_content } : {}),
          ...(reasoning_details != null ? { reasoning_details } : {})
        };
      };

      if (toolCalls.length === 0 && textProtocolErrors.length > 0) {
        const isLengthTruncated = nativeChoice?.finish_reason === 'length' || nativeChoice?.native_finish_reason === 'length';
        const canRetryText =
          validUpstreamTurns &&
          !isLengthTruncated &&
          typeof fetchWithRetry === 'function' &&
          correctionRetries < maxCorrectionRetries &&
          !abortController?.signal.aborted &&
          !res.destroyed &&
          !res.writableEnded;
        if (canRetryText) {
          correctionRetries += 1;
          currentMessagesForNonStreamLoop.push(makeAssistantMessage());
          currentMessagesForNonStreamLoop.push({
            role: 'user',
            content: protocolCorrection.buildTextCorrectionPrompt(textProtocolErrors)
          });
          console.warn(`[VCP NonStream Protocol Correction] requestId=${originalBody?.requestId || originalBody?.messageId || 'unknown'} 文本工具协议校验失败 (${textProtocolErrors.map(e => e.errorCode).join(', ')})，正在内存纠偏重试（第 ${correctionRetries}/${maxCorrectionRetries} 次）`);
          const retryBudgetNotice = checkLoopBudget(currentMessagesForNonStreamLoop);
          if (retryBudgetNotice) {
            conversationHistoryForClient.push(retryBudgetNotice);
            break;
          }
          const retryBody = { ...originalBody, messages: currentMessagesForNonStreamLoop, stream: false };
          const retryReadResult = await readNonStreamResponseWithSemanticRetry({
            fetchResponse: () => fetchNonStreamCompletion(retryBody, `text_correction_${correctionRetries}`),
            retries: isClaudeBridgeModel(retryBody.model) ? 1 : apiRetries,
            delay: apiRetryDelay,
            debugMode: DEBUG_MODE,
            signal: abortController.signal,
            label: `text_correction_${correctionRetries}`,
            timelineTrace
          });
          if (!retryReadResult.response.ok) break;
          validUpstreamTurns = validUpstreamTurns && isCompleteNonStreamResponse(retryReadResult);
          const retryText = retryReadResult.text;
          noteUpstreamUsage(retryText);
          const retryParsedResponse = extractedResponse(retryText);
          currentParsedResponse = retryParsedResponse;
          const retryMessage = retryParsedResponse.message;
          const clientLinePrefix = conversationHistoryForClient.some(s => s && s.length > 0) ? '\n' : '';
          if (retryMessage) {
            currentAIContentForLoop = extractVisibleContent(retryMessage);
            currentAIContentForClient = clientLinePrefix + extractClientContent(retryMessage, '', retryParsedResponse.choice);
          } else {
            currentAIContentForLoop = extractVisibleContent(null, retryText);
            currentAIContentForClient = clientLinePrefix + currentAIContentForLoop;
          }
          if (!protocolHalt && currentAIContentForLoop && currentAIContentForLoop.trim()) {
            oneRingAssistantTurnParts.push(currentAIContentForLoop);
          }
          if (writeChatLog) {
            chatLogs.push({ request: currentMessagesForNonStreamLoop, response: retryMessage || retryText });
          }
          continue;
        }
        const errSummary = textProtocolErrors.map(e => `${e.errorCode}: ${e.message}`).join('；');
        conversationHistoryForClient.push(`\n[VCP 工具协议校验未通过，本轮工具未执行：${errSummary}]\n`);
      }

      if (toolCalls.length > 0) {
        const expandedCalls = await (toolExecutor.expandCalls?.(toolCalls) ?? toolCalls);
        if (abortController?.signal.aborted || res.destroyed || res.writableEnded) break;
        anyToolProcessedInCurrentIteration = true;
        toolExecutionsThisRequest += expandedCalls.length;
        const { normal: normalCalls, archery: archeryCalls } = ToolCallParser.separate(expandedCalls);
        const archeryReceiptGroups = [];
        const archeryStatusSummaryItems = [];
        const visibleToolResults = [];

        // 执行 Archery 调用
        const archeryLogs = await Promise.all(archeryCalls.map(async (toolCall, index) => {
          try {
            const result = await toolExecutor.execute(toolCall, clientIp, currentMessagesForNonStreamLoop);
            const isError = !result.success || (result.raw && this.context.isToolResultError(result.raw));

            if (isError) {
              archeryStatusSummaryItems.push(`${toolCall.name} 调用失败${result.recordId ? ` (记录ID: ${result.recordId})` : ''}`);
              archeryReceiptGroups[index] = { name: toolCall.name, callId: toolCall[NATIVE_CALL_ID], parts: [{
                type: 'text',
                text: `[异步工具 "${toolCall.name}" 返回了错误，请注意]:\n${result.content[0].text}`
              }] };
              const forceThisOne = !shouldShowVCP && toolCall.markHistory;
              if ((shouldShowVCP || forceThisOne) && (isError || forceThisOne)) {
                const vcpText = vcpInfoHandler.streamVcpInfo(null, originalBody.model, toolCall.name, result.success ? 'success' : 'error', result.raw || result.error, abortController);
                if (vcpText) visibleToolResults.push(vcpText);
              }
            } else if (result.approvalFeedbackContent?.length) {
              // 用户明确输入的审核留言优先于 archery 静默；业务成功状态保持不变。
              archeryReceiptGroups[index] = { name: toolCall.name, callId: toolCall[NATIVE_CALL_ID], parts: result.approvalFeedbackContent };
            }
            return { tool: toolCall, result: result.content };
          } catch (e) {
            console.error(`[NonStream Archery Error] ${toolCall.name}:`, e);
            return { tool: toolCall, result: [{ type: 'text', text: String(e.message) }] };
          }
        }));
        const archeryGroups = archeryReceiptGroups.filter(Boolean);
        const archeryErrorContents = archeryGroups.flatMap(group => group.parts);
        const textProtocolErrorGroups = !ownedCalls
          ? textProtocolErrors.map(err => protocolCorrection.createTextProtocolErrorResult(err))
          : [];

        // 处理纯 Archery 的错误、用户审核留言或同轮混杂的文本协议错误。
        if (normalCalls.length === 0 && (archeryErrorContents.length > 0 || textProtocolErrorGroups.length > 0)) {
          currentMessagesForNonStreamLoop.push(makeAssistantMessage());
          // Keep the response at its original position for upstream signature replay.
          if (!ownedCalls && rollInjection && rollInjection.kind && rollInjection.content) {
            currentMessagesForNonStreamLoop.push({ role: 'system', content: rollInjection.content });
          }

          const combinedArcheryGroups = [...archeryGroups, ...textProtocolErrorGroups];
          if (ownedCalls) {
            currentMessagesForNonStreamLoop.push(...buildBoundedNativeReceipts(nativeCalls, archeryGroups, archeryCalls));
            if (rollInjection?.kind && rollInjection.content) currentMessagesForNonStreamLoop.push({ role: 'system', content: rollInjection.content });
          } else {
            const { content: errorPayload } = await buildToolPayloadMessage(combinedArcheryGroups);
            const { truncateToolPayload: truncateErrPayload } = require('../vcpLoop/toolPayloadTruncator.js');
            currentMessagesForNonStreamLoop.push({ role: 'user', content: truncateErrPayload(errorPayload, {
              toolNames: archeryCalls.map(call => call.name),
              exempt: archeryCalls.some(call => call.markHistory)
            }) });
          }

          if (archeryStatusSummaryItems.length > 0) {
            visibleToolResults.push(`\n[本轮工具调用摘要:]\n${archeryStatusSummaryItems.join('；')}。\n[本轮工具调用摘要结束]\n`);
          }
          conversationHistoryForClient.push(noteToolBatch(formatToolResultBatch(visibleToolResults, enableRoleDivider)));

          await loopBreakpoint();
          throwIfAborted(abortController.signal);
          if (res.writableEnded || res.destroyed) { rollKeeper.reset(); return; }
          const archeryBudgetNotice = checkLoopBudget(currentMessagesForNonStreamLoop);
          if (archeryBudgetNotice) {
            conversationHistoryForClient.push(archeryBudgetNotice);
            break;
          }
          const recursionBody = { ...originalBody, messages: currentMessagesForNonStreamLoop, stream: false };
          const recursionReadResult = await readNonStreamResponseWithSemanticRetry({
            fetchResponse: () => fetchNonStreamCompletion(recursionBody, `archery_error_depth_${recursionDepth}`, recursionDepth + 2),
            retries: isClaudeBridgeModel(recursionBody.model) ? 1 : apiRetries,
            delay: apiRetryDelay,
            debugMode: DEBUG_MODE,
            signal: abortController.signal,
            label: `archery_error_depth_${recursionDepth}`,
            timelineTrace
          });
          const recursionAiResponse = recursionReadResult.response;

          if (recursionAiResponse.ok) {
            validUpstreamTurns = validUpstreamTurns && isCompleteNonStreamResponse(recursionReadResult);
            const recursionText = recursionReadResult.text;
            noteUpstreamUsage(recursionText);
            const recursionParsedResponse = extractedResponse(recursionText);
            currentParsedResponse = recursionParsedResponse;
            const recursionMessage = recursionParsedResponse.message;
            if (recursionMessage) {
              currentAIContentForLoop = extractVisibleContent(recursionMessage);
              currentAIContentForClient = '\n' + extractClientContent(recursionMessage, '', recursionParsedResponse.choice);
            } else {
              currentAIContentForLoop = extractVisibleContent(null, recursionText);
              currentAIContentForClient = '\n' + currentAIContentForLoop;
            }
            if (!protocolHalt && currentAIContentForLoop && currentAIContentForLoop.trim()) {
              oneRingAssistantTurnParts.push(currentAIContentForLoop);
            }
            if (writeChatLog) {
              chatLogs.push({
                request: currentMessagesForNonStreamLoop,
                toolCalls: archeryLogs,
                response: recursionMessage || recursionText,
              });
            }
            recursionDepth++;
            continue;
          }
          break; // 后续上游失败，不提交交互时间。
        }

        if (normalCalls.length === 0) {
          conversationHistoryForClient.push(noteToolBatch(formatToolResultBatch(visibleToolResults, enableRoleDivider)));
          completed = validUpstreamTurns && archeryErrorContents.length === 0;
          break;
        }

        // 执行普通调用
        // Model-generated text stays assistant; only the executor adds result messages.
        currentMessagesForNonStreamLoop.push(makeAssistantMessage());
        // Keep the response at its original position for upstream signature replay.
        if (!ownedCalls && rollInjection && rollInjection.kind && rollInjection.content) {
          currentMessagesForNonStreamLoop.push({ role: 'system', content: rollInjection.content });
        }

        const nonStreamActivityTimer = setInterval(() => {
          touchRequestActivity?.();
        }, 5000);
        nonStreamActivityTimer.unref?.();
        let toolResults;
        try {
          toolResults = await toolExecutor.executeAll(normalCalls, clientIp, currentMessagesForNonStreamLoop);
        } finally {
          clearInterval(nonStreamActivityTimer);
          touchRequestActivity?.();
        }
        for (let i = 0; i < normalCalls.length; i++) {
          // 结构化判错：success=false 或 raw 明确报错都算失败，不靠工具回执文本猜成败。
          const recordedResult = toolResults[i];
          const recordedError = !recordedResult || !recordedResult.success ||
            !!(recordedResult.raw && this.context.isToolResultError(recordedResult.raw));
          rollKeeper.record({
            name: normalCalls[i].name,
            args: normalCalls[i].args,
            success: !recordedError
          });
        }
        const normalCallLogs = (() => {
          let logs = [];
          if (writeChatLog) {
            for (let i = 0; i < normalCalls.length; i++) {
              logs.push({ tool: normalCalls[i], result: toolResults[i]?.content });
            }
          }
          return logs;
        })();

        // VCP 信息展示 - 批量包裹为单个 USER 角色
        const toolStatusSummaryItems = [...archeryStatusSummaryItems];
        for (let i = 0; i < normalCalls.length; i++) {
          const toolCall = normalCalls[i];
          const result = toolResults[i];
          const forceThisOne = !shouldShowVCP && toolCall.markHistory;
          const isError = !result?.success || (result?.raw && this.context.isToolResultError(result.raw));
          const rawObject = result?.raw && typeof result.raw === 'object' ? result.raw : null;
          const errorText = isError ? [
            result?.error,
            result?.raw,
            ...(Array.isArray(result?.content) ? result.content.map(item => item?.text) : [])
          ].filter(Boolean).map(item => typeof item === 'string' ? item : JSON.stringify(item)).join('\n') : '';

          // 摘要状态顺序：先由 isError/结构化 success 确定成败；只有失败时才进一步细分“拒绝”，最后再判超时。
          const isRejected = isError && (
            rawObject?.rejected_by_user === true ||
            rawObject?.error_type === 'approval_rejected' ||
            /manual\s*approval\s*was\s*rejected|rejected\s*by\s*user|approval\s*rejected|用户拒绝|人工审核.*拒绝/i.test(errorText)
          );
          const isTimeout = isError && !isRejected && /超时|timeout|timed\s*out|DIRECT_TOOL_TIMEOUT|TIMEOUT/i.test(errorText);
          const statusText = isRejected ? '调用拒绝' : (isTimeout ? '调用超时' : (isError ? '调用失败' : '调用成功'));
          toolStatusSummaryItems.push(`${toolCall.name} ${statusText}${result?.recordId ? ` (记录ID: ${result.recordId})` : ''}`);

          if (shouldShowVCP || forceThisOne) {
            const vcpText = vcpInfoHandler.streamVcpInfo(null, originalBody.model, toolCall.name, result.success ? 'success' : 'error', result.raw || result.error, abortController);
            if (vcpText) visibleToolResults.push(vcpText);
          }
        }

        if (toolStatusSummaryItems.length > 0) {
          visibleToolResults.push(`\n[本轮工具调用摘要:]\n${toolStatusSummaryItems.join('；')}。\n[本轮工具调用摘要结束]\n`);
        }
        conversationHistoryForClient.push(noteToolBatch(formatToolResultBatch(visibleToolResults, enableRoleDivider)));

        const toolResultsTextForRAG = JSON.stringify([...toolResults.flatMap(result => result.content), ...archeryErrorContents], (k, v) =>
          (k === 'url' || k === 'image_url') && typeof v === 'string' && v.startsWith('data:') ? "[Omitted]" : v
        );

        if (RAGMemoRefresh) {
          currentMessagesForNonStreamLoop = await _refreshRagBlocksIfNeeded(currentMessagesForNonStreamLoop, {
            lastAiMessage: currentAIContentForLoop,
            toolResultsText: toolResultsTextForRAG
          }, pluginManager, DEBUG_MODE);
        }

        const modelResultGroups = [
          ...toolResults.map((result, index) => ({
            name: normalCalls[index]?.name,
            callId: normalCalls[index]?.[NATIVE_CALL_ID],
            parts: result.contentForAI ?? result.content
          })),
          ...archeryGroups,
          ...textProtocolErrorGroups
        ];
        let payloadForLoop;
        if (ownedCalls) {
          const receipts = buildBoundedNativeReceipts(nativeCalls, modelResultGroups, [...normalCalls, ...archeryCalls]);
          currentMessagesForNonStreamLoop.push(...receipts);
          if (rollInjection?.kind && rollInjection.content) currentMessagesForNonStreamLoop.push({ role: 'system', content: rollInjection.content });
          payloadForLoop = receipts.at(-1)?.content ?? '';
        } else {
          const { content } = await buildToolPayloadMessage(modelResultGroups, maybeTranslateToolPayloadMedia);
          const { truncateToolPayload } = require('../vcpLoop/toolPayloadTruncator.js');
          const calls = [...normalCalls, ...archeryCalls];
          payloadForLoop = truncateToolPayload(content, { toolNames: calls.map(call => call.name), exempt: calls.some(call => call.markHistory) });
          currentMessagesForNonStreamLoop.push({ role: 'user', content: payloadForLoop });
        }
        // Recheck cancellation after awaited tool execution.
        if (abortController?.signal.aborted || res.writableEnded || res.destroyed) {
          break;
        }

        await loopBreakpoint();
        if (abortController?.signal.aborted || res.writableEnded || res.destroyed) break;
        const loopBudgetNotice = checkLoopBudget(currentMessagesForNonStreamLoop);
        if (loopBudgetNotice) {
          conversationHistoryForClient.push(loopBudgetNotice);
          break;
        }
        const recursionBody = { ...originalBody, messages: currentMessagesForNonStreamLoop, stream: false };
        const recursionReadResult = await readNonStreamResponseWithSemanticRetry({
          fetchResponse: () => fetchNonStreamCompletion(recursionBody, `tool_loop_depth_${recursionDepth}`, recursionDepth + 2),
          retries: isClaudeBridgeModel(recursionBody.model) ? 1 : apiRetries,
          delay: apiRetryDelay,
          debugMode: DEBUG_MODE,
          signal: abortController.signal,
          label: `tool_loop_depth_${recursionDepth}`,
          timelineTrace
        });
        const recursionAiResponse = recursionReadResult.response;

        await assertResponseOk(recursionAiResponse, { phase: 'tool_continuation' }, abortController.signal);

        validUpstreamTurns = validUpstreamTurns && isCompleteNonStreamResponse(recursionReadResult);
        const recursionText = recursionReadResult.text;
        noteUpstreamUsage(recursionText);
        const recursionParsedResponse = extractedResponse(recursionText);
        currentParsedResponse = recursionParsedResponse;
        const recursionMessage = recursionParsedResponse.message;
        if (recursionMessage) {
          // Display separators belong only to client output, never replayed model text.
          currentAIContentForLoop = extractVisibleContent(recursionMessage);
          currentAIContentForClient = '\n' + extractClientContent(recursionMessage, '', recursionParsedResponse.choice);
        } else {
          currentAIContentForLoop = extractVisibleContent(null, recursionText);
          currentAIContentForClient = '\n' + currentAIContentForLoop;
        }
        if (!protocolHalt && currentAIContentForLoop && currentAIContentForLoop.trim()) {
          oneRingAssistantTurnParts.push(currentAIContentForLoop);
        }
        if (writeChatLog) {
          chatLogs.push({
            request: currentMessagesForNonStreamLoop,
            toolCalls: [ ...archeryLogs, ...normalCallLogs ],
            response: recursionMessage || recursionText,
          });
        }

      } else {
        anyToolProcessedInCurrentIteration = false;
        completed = validUpstreamTurns;
      }

      if (!anyToolProcessedInCurrentIteration) break;
      recursionDepth++;
    } while (recursionDepth < maxRecursion && !(abortController && abortController.signal.aborted));

    // 轮数保真器：循环结束（正常退出 / break / 熔断分支）后释放本次会话状态。
    rollKeeper.reset();

    throwIfAborted(abortController.signal);
    if (res.writableEnded || res.destroyed) return;
    if (protocolHalt) {
      const notice = protocolHalt.code === fieldBoundary.STATUS ? fieldBoundary.NOTICE : modelProtocolNotice;
      if (!conversationHistoryForClient.includes(notice)) conversationHistoryForClient.push(notice);
    }
    const loopEndedAtLimit = !protocolHalt && recursionDepth >= maxRecursion
      && !(abortController && abortController.signal.aborted);
    let pendingToolCallsAtLimit = [];
    if (loopEndedAtLimit && !vcpToolUseForbidden) {
      try {
        pendingToolCallsAtLimit = ToolCallParser.parse(currentExecutionText);
      } catch (parseError) {
        console.error('[VCP NonStream Loop] Failed to inspect pending tool calls at loop limit:', parseError);
      }
    }

    const hasPendingToolCallsAtLimit = pendingToolCallsAtLimit.length > 0;

    // 独立暂停原因：同一工具同参数连续失败达到阈值。与 limit 分支互斥。
    const loopEndedAtStuck = stuckHalt !== null
      && !(abortController && abortController.signal.aborted);
    let pendingToolCallsAtStuck = [];
    if (loopEndedAtStuck && !vcpToolUseForbidden) {
      try {
        pendingToolCallsAtStuck = ToolCallParser.parse(currentExecutionText);
      } catch (parseError) {
        console.error('[VCP NonStream Loop] Failed to inspect pending tool calls at stuck halt:', parseError);
      }
    }
    const hasPendingToolCallsAtStuck = pendingToolCallsAtStuck.length > 0;

    if ((loopEndedAtLimit || loopEndedAtStuck) && currentAIContentForClient && currentAIContentForClient.trim()) {
      conversationHistoryForClient.push(currentAIContentForClient);
    }
    if (loopEndedAtStuck) {
      const pendingClauseAtStuck = hasPendingToolCallsAtStuck
        ? '最后生成的 ' + pendingToolCallsAtStuck.length + ' 个工具请求尚未执行（已如实保留，未派发）。'
        : '停止时没有待执行的工具请求。';
      const stuckNotice = '\n\n> [!WARNING]\n> **VCP 工具循环已硬暂停（同一调用连续失败）**：检测到同一工具以完全相同参数连续失败达到阈值，已停止本轮工具执行以打断重复失败循环。任务尚未完成；' + pendingClauseAtStuck + '请检查阻塞原因（工具参数、权限或上游状态）后发送“继续”恢复。为避免重复副作用，系统不会自动重放。\n';
      conversationHistoryForClient.push(stuckNotice);
      oneRingAssistantTurnParts.push(stuckNotice);
    }
    if (hasPendingToolCallsAtLimit) {
      const notice = '\n\n> [!WARNING]\n> **VCP 工具循环已暂停**：本轮已达到 ' + maxRecursion + ' 次工具递归上限，最后生成的 ' + pendingToolCallsAtLimit.length + ' 个工具请求尚未执行。任务尚未完成；请发送“继续”恢复。为避免重复副作用，系统不会自动重放。\n';
      conversationHistoryForClient.push(notice);
      oneRingAssistantTurnParts.push(notice);
    }

    let finalContentForClient = conversationHistoryForClient.join('');

    // ★ 熔断收口时净化尾部未闭合的 VCP 工具块残片，确保落盘 history.json 的语法完整。
    if ((loopEndedAtLimit || loopEndedAtStuck) && !vcpToolUseForbidden && finalContentForClient) {
      try {
        const { sanitizeContent } = require('../vcpLoop/historySanitizer.js');
        finalContentForClient = sanitizeContent(finalContentForClient);
      } catch (sanitizeErr) {
        if (DEBUG_MODE) console.warn('[VCP NonStream Loop] Final content sanitize failed:', sanitizeErr.message);
      }
    }

    const finalFinishReason = hasPendingToolCallsAtLimit ? 'length' : 'stop';
    let finalJsonResponse;
    try {
      finalJsonResponse = nativeTerminalResponse || JSON.parse(aiResponseText);
      const stripTools = matchesNativeToolIsolation(originalBody?.model) || matchesNativeToolIsolation(finalJsonResponse?.model);

      const choice0 = finalJsonResponse.choices?.[0];
      const msg0 = choice0?.message;
      const preserveNativeToolTurn = !stripTools && !protocolHalt && !loopEndedAtStuck && !hasPendingToolCallsAtLimit && nativeTerminalResponse !== null;

      if (!msg0) {
        finalJsonResponse.choices = [{ message: { content: finalContentForClient } }];
        finalJsonResponse.choices[0].finish_reason = finalFinishReason;
      } else {
        if (!preserveNativeToolTurn) {
          delete msg0.tool_calls;
          delete msg0.function_call;
        }
        if (!preserveNativeToolTurn || finalContentForClient.trim().length > 0 || msg0.content !== null) {
          msg0.content = finalContentForClient;
        }
        if (reasoningToContentEnabled) {
          removeReasoningFields(msg0);
          removeReasoningFields(choice0);
        }
        if (!preserveNativeToolTurn) {
          choice0.finish_reason = finalFinishReason;
        } else if (!['tool_calls', 'function_call'].includes(choice0.finish_reason)) {
          choice0.finish_reason = msg0.function_call && !msg0.tool_calls ? 'function_call' : 'tool_calls';
        }
      }
    } catch (e) {
      finalJsonResponse = {
        choices: [{ index: 0, message: { role: 'assistant', content: finalContentForClient }, finish_reason: finalFinishReason }]
      };
    }

    if (protocolHalt) {
      finalJsonResponse.vcp_status = protocolHalt;
    } else if (loopEndedAtStuck) {
      finalJsonResponse.vcp_status = {
        code: 'VCP_TOOL_LOOP_STUCK',
        current: recursionDepth,
        max: maxRecursion,
        pendingToolCalls: pendingToolCallsAtStuck.length,
      };
    } else if (hasPendingToolCallsAtLimit) {
      finalJsonResponse.vcp_status = {
        code: 'VCP_TOOL_LOOP_LIMIT',
        current: recursionDepth,
        max: maxRecursion,
        pendingToolCalls: pendingToolCallsAtLimit.length,
      };
    }

    if (delegationBudgetStop) {
      finalJsonResponse.vcp_incomplete = true;
      finalJsonResponse.vcp_context_budget = delegationBudgetStop;
    }

    if (writeChatLog) writeChatLog(originalBody, chatLogs);
    // OneRing 由主流程在整轮完成且响应发送完成后提交。
    if (!res.writableEnded && !res.destroyed) {
      // ★ AICW 内层禁工具消费回执：在最终有效非流式回应处生成，本机字段强制覆盖
      //   上游同名字段（emit 内部再次复核真实分支事实并重新计算响应摘要）。
      const finalResponseBuffer = Buffer.from(JSON.stringify(finalJsonResponse));
      emitVcpToolForbiddenReceipt(res, {
        binding: vcpToolForbiddenReceipt,
        markerConsumed: vcpToolForbiddenReceipt ? vcpToolForbiddenReceipt.markerConsumed === true : false,
        toolForbidden: vcpToolUseForbidden === true,
        toolParsingSkipped: toolParseSkippedThisRequest === true,
        toolsExecuted: toolExecutionsThisRequest,
        backendModel: vcpToolForbiddenReceipt ? vcpToolForbiddenReceipt.backendModel : null,
        responseText: finalResponseBuffer.toString('utf8')
      });
      res.send(finalResponseBuffer);
    }
    return {
      completed: completed && !abortController?.signal.aborted && !res.destroyed,
      aiText: oneRingAssistantTurnParts.join('\n')
    };
  }
}

module.exports = NonStreamHandler;
