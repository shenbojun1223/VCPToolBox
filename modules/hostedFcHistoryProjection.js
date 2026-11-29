'use strict';

const HOSTED_TOOL_NAME = 'vcptools';
const HOSTED_SUMMARY_PLACEHOLDER = '原始结果保留上下文摘要';
const MAX_ARGUMENT_PREVIEW_CHARS = 500;
const PRIORITY_ARG_KEYS = [
    'command', 'projectId', 'path', 'paths', 'filePath', 'directoryPath',
    'from', 'to', 'query', 'url', 'agent_name', 'folder', 'fileName', 'todo', 'seq'
];

function isPlainObject(value) {
    return value != null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Check whether the outbound request declares a `vcptools` function tool
 * (either injected by VCP managed FC or explicitly supplied by the client).
 */
function declaresVcptoolsTool(body) {
    if (!body || typeof body !== 'object') return false;
    if (Array.isArray(body.tools)) {
        for (const tool of body.tools) {
            if (tool?.type === 'function' && tool?.function?.name === HOSTED_TOOL_NAME) return true;
            if (!tool?.type && tool?.name === HOSTED_TOOL_NAME) return true;
        }
    }
    if (Array.isArray(body.functions)) {
        for (const fn of body.functions) {
            if (fn?.name === HOSTED_TOOL_NAME) return true;
        }
    }
    return false;
}

function isHostedVcptoolsCall(call) {
    return isPlainObject(call)
        && call.type === 'function'
        && isPlainObject(call.function)
        && call.function.name === HOSTED_TOOL_NAME
        && typeof call.id === 'string'
        && call.id.length > 0;
}

function isHostedVcptoolsAssistantMessage(message) {
    return isPlainObject(message)
        && message.role === 'assistant'
        && Array.isArray(message.tool_calls)
        && message.tool_calls.length > 0
        && message.tool_calls.every(isHostedVcptoolsCall);
}

function isHostedSummaryPlaceholderContent(content) {
    if (typeof content === 'string') {
        return content.trim() === HOSTED_SUMMARY_PLACEHOLDER;
    }
    if (Array.isArray(content) && content.length === 1) {
        const part = content[0];
        return part?.type === 'text'
            && typeof part.text === 'string'
            && part.text.trim() === HOSTED_SUMMARY_PLACEHOLDER;
    }
    return false;
}

function isHostedReceiptUserMessage(message) {
    if (!isPlainObject(message) || message.role !== 'user') return false;
    const text = extractTextFromContent(message.content);
    if (!text) return false;
    return text.includes('<<<[VCP_TOOL_BATCH_START:')
        || text.includes('【工具返回批次开始｜时间：')
        || text.includes('[[VCP调用结果信息汇总:')
        || text.includes('[本轮工具调用摘要:]');
}

function hasFollowingHostedReceipt(messages, startIndex) {
    for (let k = startIndex; k < messages.length && messages[k]?.role === 'user'; k++) {
        if (isHostedReceiptUserMessage(messages[k])) return true;
    }
    return false;
}

/**
 * Identify streaming display-only `vcptools` frames emitted by VCP main
 * when `VCP_FC_FORWARD_TO_CLIENT=true`. Kept strictly aligned with
 * VCPBridgeServer's `isHostedVcptoolsChunk` contract.
 */
function isHostedVcptoolsChunk(eventJson) {
    const choices = eventJson?.choices;
    if (!Array.isArray(choices) || choices.length === 0) return false;
    let sawVcptools = false;
    for (const choice of choices) {
        if (!choice || choice.finish_reason != null) return false;
        const delta = choice.delta || choice.message;
        if (!delta || typeof delta !== 'object') return false;
        if (typeof delta.content === 'string' && delta.content.length > 0) return false;
        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) return false;
        if (typeof delta.reasoning === 'string' && delta.reasoning.length > 0) return false;
        if (!Array.isArray(delta.tool_calls) || delta.tool_calls.length === 0) return false;
        if (!delta.tool_calls.every(tc => tc?.function?.name === HOSTED_TOOL_NAME)) return false;
        sawVcptools = true;
    }
    return sawVcptools;
}

function truncatePreview(text, maxChars = MAX_ARGUMENT_PREVIEW_CHARS) {
    const normalized = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (normalized.length <= maxChars) return normalized;
    return `${normalized.slice(0, maxChars)}…`;
}

function formatSingleHostedCall(call) {
    const rawArgs = call?.function?.arguments;
    let parsed = null;
    if (typeof rawArgs === 'string') {
        try {
            const value = JSON.parse(rawArgs);
            if (isPlainObject(value)) parsed = value;
        } catch {
            parsed = null;
        }
    } else if (isPlainObject(rawArgs)) {
        parsed = rawArgs;
    }

    if (parsed) {
        if (typeof parsed.tool_name === 'string' && parsed.tool_name.trim()) {
            const toolName = parsed.tool_name.trim();
            const rest = {};
            for (const key of PRIORITY_ARG_KEYS) {
                if (Object.hasOwn(parsed, key)) rest[key] = parsed[key];
            }
            for (const [key, value] of Object.entries(parsed)) {
                if (key === 'tool_name' || key === 'tool_password' || Object.hasOwn(rest, key)) continue;
                rest[key] = value;
            }
            const restKeys = Object.keys(rest);
            if (restKeys.length === 0) return `${toolName}()`;
            return `${toolName}(${truncatePreview(JSON.stringify(rest))})`;
        }
        const jevKey = Object.keys(parsed).find(key => key.toLowerCase() === 'jev');
        if (jevKey && typeof parsed[jevKey] === 'string' && parsed[jevKey].trim()) {
            return `JEV(${truncatePreview(parsed[jevKey])})`;
        }
    }

    const preview = typeof rawArgs === 'string'
        ? truncatePreview(rawArgs)
        : truncatePreview(JSON.stringify(rawArgs ?? ''));
    return `${HOSTED_TOOL_NAME}(${preview})`;
}

function formatHostedToolCallsSummary(toolCalls) {
    const items = toolCalls.map(formatSingleHostedCall);
    return `[历史已执行托管工具调用: ${items.join('; ')}]`;
}

function appendSummaryToAssistantContent(content, summary) {
    if (content == null) return summary;
    if (typeof content === 'string') {
        return content.trim() ? `${content}\n${summary}` : summary;
    }
    if (Array.isArray(content)) {
        const hasNonText = content.some(part => part?.type !== 'text');
        if (!hasNonText) {
            const joined = content
                .map(part => (typeof part?.text === 'string' ? part.text : ''))
                .join('');
            return joined.trim() ? `${joined}\n${summary}` : summary;
        }
        return [...content, { type: 'text', text: summary }];
    }
    return summary;
}

function extractTextFromContent(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
        .map(part => (part?.type === 'text' && typeof part.text === 'string' ? part.text : ''))
        .filter(Boolean)
        .join('\n');
}

function formatHostedToolResultFallback(toolMessage) {
    const label = toolMessage.tool_call_id
        ? `[历史托管工具结果 (${toolMessage.tool_call_id})]`
        : '[历史托管工具结果]';
    const rawContent = toolMessage.content;
    if (Array.isArray(rawContent) && rawContent.some(part => part?.type === 'image_url')) {
        const images = rawContent.filter(part => part?.type === 'image_url');
        const text = extractTextFromContent(rawContent).trim();
        return [
            { type: 'text', text: `${label}: ${text || '[含图片回执]'}` },
            ...images
        ];
    }
    const text = extractTextFromContent(rawContent).trim();
    return `${label}: ${text || '[空输出]'}`;
}

function copyNonIndexOwnProperties(source, target) {
    for (const key of Reflect.ownKeys(source)) {
        if (typeof key === 'string' && /^(?:length|0|[1-9]\d*)$/.test(key)) continue;
        if (!Object.hasOwn(target, key)) {
            Object.defineProperty(target, key, Object.getOwnPropertyDescriptor(source, key));
        }
    }
    return target;
}

/**
 * Outbound-only projection for VCP-hosted `vcptools` conversation history.
 *
 * When the active outbound route does NOT declare `vcptools` (for example, a
 * DeepSeek hosted-FC topic switched to an `agy-*` route, another non-allowlisted
 * model, or a `[[VCPToolUse=Forbidden]]` compaction request), structured
 * `assistant.tool_calls` (`vcptools`) and paired `role: "tool"` messages are
 * rejected (HTTP 400) by strict providers such as `antigravity-bridge` and
 * tool-declaration-enforcing gateways.
 *
 * This projection never mutates input history, never touches non-`vcptools`
 * third-party tool calls, and is a no-op when `vcptools` is declared on `body`.
 */
function projectHostedFcHistoryForUpstream(body, options = null) {
    if (!body || typeof body !== 'object' || !Array.isArray(body.messages) || body.messages.length === 0) {
        return body;
    }
    if (options?.ownsNativeVcpTools === true || declaresVcptoolsTool(body)) {
        return body;
    }

    const messages = body.messages;
    let projected = null;

    const ensureProjected = (upToIndex) => {
        if (projected === null) {
            projected = messages.slice(0, upToIndex);
        }
    };

    for (let i = 0; i < messages.length; i++) {
        const msg = messages[i];

        if (isHostedVcptoolsAssistantMessage(msg)) {
            ensureProjected(i);
            const callIds = new Set(msg.tool_calls.map(tc => tc.id));
            const summary = formatHostedToolCallsSummary(msg.tool_calls);

            // Emit strict { role, content } so flattened hosted turns stay valid for
            // strict providers (including direct or fallback AGY routes) and never
            // carry cross-model reasoning/tool_call fields.
            projected.push({
                role: 'assistant',
                content: appendSummaryToAssistantContent(msg.content, summary)
            });

            let j = i + 1;
            const matchedToolMessages = [];
            while (j < messages.length && messages[j]?.role === 'tool' &&
                typeof messages[j].tool_call_id === 'string' && callIds.has(messages[j].tool_call_id)) {
                matchedToolMessages.push(messages[j]);
                j++;
            }

            const followingReceipt = hasFollowingHostedReceipt(messages, j);
            for (const toolMsg of matchedToolMessages) {
                if (followingReceipt && isHostedSummaryPlaceholderContent(toolMsg.content)) {
                    continue;
                }
                projected.push({
                    role: 'user',
                    content: formatHostedToolResultFallback(toolMsg)
                });
            }

            i = j - 1;
            continue;
        }

        // Orphan VCPChat hosted summary placeholder left after aggressive window slicing.
        if (msg?.role === 'tool' && isHostedSummaryPlaceholderContent(msg.content)) {
            ensureProjected(i);
            if (!hasFollowingHostedReceipt(messages, i + 1)) {
                projected.push({
                    role: 'user',
                    content: formatHostedToolResultFallback(msg)
                });
            }
            continue;
        }

        if (projected !== null) {
            projected.push(msg);
        }
    }

    if (projected === null) return body;
    copyNonIndexOwnProperties(messages, projected);
    return { ...body, messages: projected };
}

module.exports = {
    HOSTED_TOOL_NAME,
    HOSTED_SUMMARY_PLACEHOLDER,
    declaresVcptoolsTool,
    isHostedVcptoolsCall,
    isHostedVcptoolsAssistantMessage,
    isHostedSummaryPlaceholderContent,
    isHostedReceiptUserMessage,
    isHostedVcptoolsChunk,
    formatHostedToolCallsSummary,
    projectHostedFcHistoryForUpstream
};