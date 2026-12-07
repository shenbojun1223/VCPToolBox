'use strict';
const Parser = require('./toolCallParser');
const OPEN = '\u300c始\u300d', CLOSE = '\u300c末\u300d';
const EOPEN = '\u300c始ESCAPE\u300d', ECLOSE = '\u300c末ESCAPE\u300d';
const forbidden = new Set(['__proto__', 'prototype', 'constructor']);
const H = /[ \t]/, W = /[ \t\r\n]/;

function literalBreakLen(text, i) {
    if (text.startsWith('\\n', i)) return 2;
    if (text.startsWith('\\r\\n', i)) return 4;
    return 0;
}

// Offline candidate, not a replacement for parse() or the output guard.
// Only canonical field delimiters are admitted; language in values is opaque.
function strictFields(text) {
    if (typeof text !== 'string' || text.length > 1024 * 1024) return null;
    const field = /([A-Za-z_][A-Za-z0-9_]{0,63})[ \t]*:[ \t]*/y;
    const seen = new Set(), edits = [], keys = [];
    let i = 0;
    let headRealBreak = false;
    while (i < text.length && W.test(text[i])) {
        if (text[i] === '\r' || text[i] === '\n') headRealBreak = true;
        i++;
    }
    const leading = literalBreakLen(text, i);
    if (leading) {
        if (headRealBreak) return null;
        edits.push([i, leading]);
        i += leading;
        while (i < text.length && H.test(text[i])) i++;
        if (i === text.length) return null;
    }
    while (i < text.length) {
        field.lastIndex = i;
        const m = field.exec(text);
        if (!m) return null;
        const k = m[1].toLowerCase();
        if (forbidden.has(k) || seen.has(k) || keys.length >= 128) return null;
        keys.push(m[1]); seen.add(k); i = field.lastIndex;
        const esc = text.startsWith(EOPEN, i);
        if (!esc && !text.startsWith(OPEN, i)) return null;
        const from = i + (esc ? EOPEN.length : OPEN.length);
        const end = esc ? ECLOSE : CLOSE;
        const j = text.indexOf(end, from);
        if (j < 0) return null;
        i = j + end.length;
        if (i === text.length) break;
        const boundary = i;
        while (i < text.length && H.test(text[i])) i++;
        let hadComma = false;
        if (text[i] === ',') { hadComma = true; i++; }
        let hadRealBreak = false;
        while (i < text.length && W.test(text[i])) {
            if (text[i] === '\r' || text[i] === '\n') hadRealBreak = true;
            i++;
        }
        if (i === text.length) break;
        const brk = literalBreakLen(text, i);
        if (brk) {
            if (hadRealBreak) return null;
            edits.push([i, brk]);
            i += brk;
            while (i < text.length && H.test(text[i])) i++;
            if (i === text.length) {
                // Comma + literal newline at block end may indicate a truncated field; stay rejected.
                if (hadComma) return null;
                break;
            }
        } else if (i === boundary) return null;
        // The next iteration must consume a whole field, not just a plausible key.
    }
    if (!keys.length) return null;
    const parts = [];
    let start = 0;
    for (const [pos, len] of edits) { parts.push(text.slice(start, pos), '\n'); start = pos + len; }
    parts.push(text.slice(start));
    const normalized = parts.join('');
    const scanned = Parser._scanFields(normalized);
    if (scanned.length !== keys.length || scanned.some((f,n)=>f.key!==keys[n])) return null;
    const call = Parser.parseBlock(normalized);
    if (!call) return null;
    return { call, corrections: edits.length };
}

// Receives known complete block bodies only. Never releases a partial batch.
function inspectBatch(blocks) {
    if (!Array.isArray(blocks) || !blocks.length || blocks.length>64) return {status:'reject',calls:[]};
    const checked = blocks.map(strictFields);
    if (checked.some(x=>!x)) return {status:'reject',calls:[]};
    return {status:'parsed',calls:checked.map(x=>x.call),corrections:checked.reduce((n,x)=>n+x.corrections,0)};
}
module.exports={strictFields,inspectBatch};