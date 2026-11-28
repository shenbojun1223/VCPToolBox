'use strict';

const { StringDecoder } = require('node:string_decoder');

const MAX_FRAME = 4 * 1024 * 1024;
const MAX_TEXT = 8 * 1024 * 1024;
function fault(code, detail = '') {
    return Object.assign(new Error(detail ? `${code}: ${detail}` : code), { code });
}

// VCP emits one complete JSON data line per chunk, plus comments, blank lines and [DONE].
// The host suppresses upstream finish reasons and supplies the final VCP finish itself.
async function readDelegationRound({ post, idleMs, deadline, onActivity = () => {}, registerCancel,
    now = Date.now, schedule = setTimeout, unschedule = clearTimeout }) {
    const controller = new AbortController();
    let idleTimer, totalTimer, stream, detach, reason, rejectWatch;
    let last = now(), carry = '', text = '', finish = null, model, status = null, contextBudget = null;
    let started = false, lastSeq = 0, lastBatch = null;
    const watch = new Promise((_, reject) => { rejectWatch = reject; });
    function abort(error) {
        if (reason) return;
        reason = error;
        rejectWatch(error);
        controller.abort();
        stream?.destroy?.();
    }
    function check() {
        if (reason) throw reason;
        if (now() >= deadline) throw fault('DELEGATION_TOTAL_TIMEOUT');
        if (now() - last >= idleMs) throw fault('DELEGATION_IDLE_TIMEOUT');
    }
    function armIdle() {
        unschedule(idleTimer);
        idleTimer = schedule(() => abort(fault('DELEGATION_IDLE_TIMEOUT')), idleMs);
    }
    function activity(kind) {
        last = now();
        onActivity(kind, last);
        armIdle();
    }
    function line(raw) {
        const s = raw.trim();
        if (!s.startsWith('data:')) return false;
        const value = s.slice(5).trim();
        if (!value) return false;
        if (value === '[DONE]') {
            if (!finish && !status) throw fault('DELEGATION_STREAM_INCOMPLETE');
            return true;
        }
        let event;
        try { event = JSON.parse(value); } catch { throw fault('DELEGATION_INVALID_SSE'); }
        if (!event || typeof event !== 'object') throw fault('DELEGATION_INVALID_SSE');
        if (event.error) {
            const http = Number(event.error.status);
            throw fault('DELEGATION_STREAM_ERROR', Number.isInteger(http) && http >= 400 && http <= 599 ? `HTTP ${http}` : '');
        }
        if (event.vcp_context_budget && typeof event.vcp_context_budget === 'object') {
            contextBudget = event.vcp_context_budget;
        }
        if (event.vcp_status?.code) {
            const code = String(event.vcp_status.code);
            status = { code: /^[A-Z0-9_]{1,80}$/.test(code) ? code : 'DELEGATION_STREAM_ERROR' };
            if (status.code !== 'VCP_MODEL_PROTOCOL_HALT') throw fault(status.code);
            return false;
        }
        if (status) return false;
        if (event.object === 'vcp.delegation.activity') {
            const { kind, seq } = event.activity || {};
            if (Number.isSafeInteger(seq) && seq > lastSeq &&
                ['tool_start', 'tool_result', 'tool_progress'].includes(kind)) {
                lastSeq = seq;
                if (kind === 'tool_start' || kind === 'tool_result') text = '';
                activity(kind);
            }
            return false;
        }
        const id = String(event.id || '');
        const choice = event.choices?.find(c => (c.index ?? 0) === 0);
        if (!choice) return false;
        if (choice.finish_reason) {
            finish = choice.finish_reason;
            if (finish !== 'stop') throw fault('DELEGATION_STREAM_INCOMPLETE');
        }
        if (event.model) model = event.model;
        const delta = choice.delta || {};
        const content = typeof delta.content === 'string' ? delta.content : '';
        // Host tool receipts are evidence of activity, not agent-authored Flowlock instructions.
        if (/^chatcmpl-vcp-batch-/i.test(id)) {
            if (content.trim() && lastBatch !== id) {
                lastBatch = id;
                activity('tool_result');
            }
            // A receipt does not certify the pre-tool narrative. Require fresh model text
            // before interpreting Flowlock, even when a pure-archery round ends here.
            text = '';
        } else if (/^chatcmpl-vcp-separator-/i.test(id)) {
            // Host emits this only on a tool-loop boundary. Do not count whitespace as model output.
            text = '';
        } else {
            if (content.trim()) activity('model_output');
            else if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.trim()) activity('model_reasoning');
            if (content) {
                if (text.length + content.length > MAX_TEXT) throw fault('DELEGATION_RESPONSE_LIMIT');
                text += content;
            }
        }
        return false;
    }
    async function read() {
        check();
        const res = await post(controller.signal);
        if (reason) { res.data?.destroy?.(); throw reason; }
        stream = res.data;
        if (!stream?.[Symbol.asyncIterator]) throw fault('DELEGATION_EXPECTED_SSE');
        const decoder = new StringDecoder('utf8');
        // A trailing CR is a complete line ending; ignore the LF on the next iteration.
        for await (const bytes of stream) {
            check();
            const chunk = typeof bytes === 'string' ? bytes : decoder.write(bytes);
            const lines = chunk.split(/\r\n|\r|\n/);
            for (let i = 0; i < lines.length; i++) {
                carry += lines[i];
                if (carry.length > MAX_FRAME) throw fault('DELEGATION_FRAME_LIMIT');
                if (i === lines.length - 1) break;
                if (line(carry)) return result();
                carry = '';
            }
        }
        // No clean DONE line: a truncated response cannot complete the delegation.
        throw fault('DELEGATION_STREAM_INCOMPLETE');
    }
    function result() {
        check();
        if (!status && !contextBudget && !text.trim()) throw fault('DELEGATION_EMPTY_RESPONSE');
        return {
            data: {
                model,
                vcp_status: status,
                ...(contextBudget ? { vcp_context_budget: contextBudget } : {}),
                choices: [{ message: { content: status ? '' : text } }]
            }
        };
    }
    try {
        check();
        armIdle();
        totalTimer = schedule(() => abort(fault('DELEGATION_TOTAL_TIMEOUT')), deadline - now());
        detach = registerCancel?.(() => abort(fault('DELEGATION_CANCELLED')));
        started = true;
        return await Promise.race([watch, read()]);
    } finally {
        unschedule(idleTimer);
        unschedule(totalTimer);
        detach?.();
        if (started && !controller.signal.aborted) controller.abort();
        stream?.destroy?.();
    }
}

module.exports = { readDelegationRound };