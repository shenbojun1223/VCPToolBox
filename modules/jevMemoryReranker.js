'use strict';

/**
 * 共享 JEV 记忆精排核心（Noul 独立概率模式 + 公共配置规范化）
 *
 * 供 RAGDiaryPlugin（RerankService）与 LightMemo 共同复用，解决 Choice 单选互斥
 * （概率总和强制为 1）导致多篇相关记忆相互挤压、触发 ::Truncate 误杀的问题。
 *
 * 设计要点：
 * 1. 默认模式仍为 'choice'，未显式配置 JevRerankMode=noul 时零行为变化；
 * 2. Noul 模式对每篇候选提出独立的 [0, 1] 相关性判断，互不竞争总和；
 * 3. 分块同时受「每批最大篇数」与「保守 cl100k Token 安全预算（<32k 单题门禁）」双重约束；
 * 4. 有界并发执行分批请求；部分批次失败时保留已评分项并按原序补位，全部失败时由调用方回退原检索序。
 */

const { isValidProbability } = require('./jevScorer');

const JEV_RERANK_MODES = Object.freeze({
    CHOICE: 'choice',
    NOUL: 'noul'
});

const NOUL_DEFAULTS = Object.freeze({
    chunkSize: 10,
    maxDocumentChars: 2000,
    maxMetaChars: 240,
    concurrency: 3,
    timeoutMs: 15000,
    maxRetries: 1,
    maxQueryChars: 2000,
    maxPromptChars: 1500,
    // OpenRouter 单题上限 32000 tokens；留出充足安全边距避免触发 JEV_LONG_CONTEXT_UNSUPPORTED。
    maxChunkEstimatedTokens: 24000
});

const ENTRY_OVERHEAD_TOKENS = 80;

function normalizeJevRerankMode(value) {
    const normalized = String(value ?? '').trim().toLowerCase();
    return normalized === JEV_RERANK_MODES.NOUL
        ? JEV_RERANK_MODES.NOUL
        : JEV_RERANK_MODES.CHOICE;
}

function clampInteger(raw, fallback, min, max) {
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        return fallback;
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.max(min, Math.min(max, parsed));
}

function readRerankNoulConfig(primary = {}, fallbackEnv = process.env) {
    const pick = key => (
        primary && primary[key] !== undefined && primary[key] !== null && String(primary[key]).trim() !== ''
            ? primary[key]
            : fallbackEnv?.[key]
    );
    return {
        jevMode: normalizeJevRerankMode(pick('JevRerankMode')),
        jevNoulChunkSize: clampInteger(pick('JevRerankNoulChunkSize'), NOUL_DEFAULTS.chunkSize, 1, 50),
        jevNoulMaxDocumentChars: clampInteger(
            pick('JevRerankNoulMaxDocumentChars'),
            NOUL_DEFAULTS.maxDocumentChars,
            200,
            50000
        ),
        jevNoulConcurrency: clampInteger(pick('JevRerankNoulConcurrency'), NOUL_DEFAULTS.concurrency, 1, 10),
        jevNoulTimeoutMs: clampInteger(pick('JevRerankNoulTimeoutMs'), NOUL_DEFAULTS.timeoutMs, 1000, 120000)
    };
}

function truncateText(text, maxChars) {
    const str = String(text ?? '').trim();
    if (str.length <= maxChars) return str;
    return `${str.slice(0, maxChars)}…`;
}

/**
 * 保守估算 cl100k_base Token 数，确保中文密集语料也不会越过 32k 单题上限。
 */
function estimateConservativeTokens(text) {
    if (!text) return 0;
    const str = String(text);
    let nonAscii = 0;
    for (let i = 0; i < str.length; i++) {
        if (str.charCodeAt(i) > 127) nonAscii++;
    }
    const ascii = str.length - nonAscii;
    return Math.ceil(nonAscii * 2.3 + ascii * 0.4) + 24;
}

function estimateEntryTokens(payload) {
    return estimateConservativeTokens(JSON.stringify(payload)) + ENTRY_OVERHEAD_TOKENS;
}

function fitTextToBudget(text, fits) {
    const str = String(text ?? '');
    if (fits(str)) return str;
    if (!fits('')) return '';
    let low = 0;
    let high = str.length - 1;
    let best = '';
    while (low <= high) {
        const mid = (low + high) >> 1;
        const candidate = mid === 0 ? '' : `${str.slice(0, mid)}…`;
        if (fits(candidate)) {
            best = candidate;
            low = mid + 1;
        } else {
            high = mid - 1;
        }
    }
    return best;
}

function fitPayloadToTokenBudget(rawPayload, maxEntryTokens, maxMetaChars = NOUL_DEFAULTS.maxMetaChars) {
    const content = String(rawPayload?.content ?? '');
    const metaEntries = [];
    for (const [k, v] of Object.entries(rawPayload || {})) {
        if (k === 'content') continue;
        if (v !== undefined && v !== null && String(v).trim() !== '') {
            metaEntries.push([k, truncateText(v, maxMetaChars)]);
        }
    }
    const payload = { content };
    for (const [k, v] of metaEntries) {
        payload[k] = v;
    }
    const initialTokens = estimateEntryTokens(payload);
    if (initialTokens <= maxEntryTokens) {
        return { payload, estimatedTokens: initialTokens };
    }

    const metaBudget = Math.min(
        maxEntryTokens,
        Math.max(ENTRY_OVERHEAD_TOKENS + 40, Math.floor(maxEntryTokens * 0.25))
    );
    let boundedMeta = {};
    for (const [k, v] of metaEntries) {
        if (estimateEntryTokens({ content: '', ...boundedMeta, [k]: v }) <= metaBudget) {
            boundedMeta[k] = v;
        } else {
            const fittedVal = fitTextToBudget(
                v,
                candidate => estimateEntryTokens({ content: '', ...boundedMeta, [k]: candidate }) <= metaBudget
            );
            if (fittedVal) {
                boundedMeta[k] = fittedVal;
            }
            break;
        }
    }
    if (estimateEntryTokens({ content: '', ...boundedMeta }) > maxEntryTokens) {
        boundedMeta = {};
    }

    const fittedContent = fitTextToBudget(
        content,
        candidate => estimateEntryTokens({ content: candidate, ...boundedMeta }) <= maxEntryTokens
    );
    const finalPayload = { content: fittedContent, ...boundedMeta };
    return {
        payload: finalPayload,
        estimatedTokens: estimateEntryTokens(finalPayload)
    };
}

function clampEntryToBudget(entry, maxEntryTokens) {
    if (!entry || entry.estimatedTokens <= maxEntryTokens) {
        return entry;
    }
    if (!entry.payload || typeof entry.payload !== 'object') {
        return entry;
    }
    const { payload, estimatedTokens } = fitPayloadToTokenBudget(
        entry.payload,
        maxEntryTokens,
        NOUL_DEFAULTS.maxMetaChars
    );
    return {
        ...entry,
        payload,
        estimatedTokens
    };
}

function buildNoulChunks(entries, { chunkSize, baseTokens, maxChunkEstimatedTokens }) {
    const maxEntryTokens = Math.max(0, maxChunkEstimatedTokens - baseTokens);
    const chunks = [];
    let current = [];
    let currentTokens = baseTokens;

    for (const rawEntry of entries) {
        const entry = clampEntryToBudget(rawEntry, maxEntryTokens);
        const entryTokens = entry.estimatedTokens;
        const hitsCountLimit = current.length >= chunkSize;
        const hitsTokenLimit = current.length > 0 && (currentTokens + entryTokens > maxChunkEstimatedTokens);
        if (hitsCountLimit || hitsTokenLimit) {
            chunks.push(current);
            current = [entry];
            currentTokens = baseTokens + entryTokens;
        } else {
            current.push(entry);
            currentTokens += entryTokens;
        }
    }
    if (current.length > 0) {
        chunks.push(current);
    }
    return chunks;
}

function extractNoulProbability(answers, questionId) {
    const answer = answers && answers[questionId];
    if (!answer || typeof answer !== 'object') return null;
    if (answer.type && String(answer.type).toLowerCase() !== 'noul') return null;
    const prob = answer.noul;
    return isValidProbability(prob) ? prob : null;
}

/**
 * 对候选记忆执行分块并发 JEV Noul 独立相关性打分。
 *
 * @param {object} params
 * @param {object} params.jevClient           共享 JevClient 实例（需支持 decide）
 * @param {string} params.task                任务标识（如 rag_memory_rerank / lightmemo_memory_rerank）
 * @param {string} params.query               当前查询文本
 * @param {Array<object>} params.documents    已截断到候选上限的文档列表
 * @param {string} params.prompt              评判准则（JevRerankPrompt 或 ::Jev1-4 预设）
 * @param {object} [params.config]            Noul 参数（chunkSize / maxDocumentChars / concurrency / timeoutMs / maxChunkEstimatedTokens）
 * @param {function} [params.buildMeta]       (doc, globalIndex) => 可选元数据对象（source/diary/path）
 * @param {string} [params.logPrefix]         日志前缀
 * @returns {Promise<{scores:Array<number|null>, scoredCount:number, chunkCount:number, failedChunks:number, errors:Array<string>}>}
 */
async function scoreDocumentsWithJevNoul({
    jevClient,
    task,
    query,
    documents,
    prompt,
    config = {},
    buildMeta = null,
    logPrefix = '[JevMemoryReranker]'
}) {
    const chunkSize = clampInteger(config.chunkSize, NOUL_DEFAULTS.chunkSize, 1, 50);
    const maxDocumentChars = clampInteger(config.maxDocumentChars, NOUL_DEFAULTS.maxDocumentChars, 200, 50000);
    const concurrency = clampInteger(config.concurrency, NOUL_DEFAULTS.concurrency, 1, 10);
    const timeoutMs = clampInteger(config.timeoutMs, NOUL_DEFAULTS.timeoutMs, 1000, 120000);
    const maxRetries = clampInteger(config.maxRetries, NOUL_DEFAULTS.maxRetries, 0, 3);
    const maxChunkEstimatedTokens = clampInteger(
        config.maxChunkEstimatedTokens,
        NOUL_DEFAULTS.maxChunkEstimatedTokens,
        2000,
        200000
    );

    let boundedQuery = truncateText(query, NOUL_DEFAULTS.maxQueryChars);
    let boundedPrompt = truncateText(prompt, NOUL_DEFAULTS.maxPromptChars);
    const minEntryTokens = Math.min(800, Math.floor(maxChunkEstimatedTokens * 0.4));
    const maxBaseTokens = Math.max(240, maxChunkEstimatedTokens - minEntryTokens);
    let baseTokens = estimateConservativeTokens(boundedQuery)
        + estimateConservativeTokens(boundedPrompt)
        + 180;
    if (baseTokens > maxBaseTokens) {
        const textBudget = Math.max(0, maxBaseTokens - 180);
        const promptBudget = Math.min(
            estimateConservativeTokens(boundedPrompt),
            Math.floor(textBudget * 0.4)
        );
        boundedPrompt = fitTextToBudget(
            boundedPrompt,
            candidate => estimateConservativeTokens(candidate) <= promptBudget
        );
        const queryBudget = Math.max(0, textBudget - estimateConservativeTokens(boundedPrompt));
        boundedQuery = fitTextToBudget(
            boundedQuery,
            candidate => estimateConservativeTokens(candidate) <= queryBudget
        );
        baseTokens = estimateConservativeTokens(boundedQuery)
            + estimateConservativeTokens(boundedPrompt)
            + 180;
    }
    const maxEntryTokens = Math.max(0, maxChunkEstimatedTokens - baseTokens);

    const entries = documents.map((document, index) => {
        const meta = typeof buildMeta === 'function' ? (buildMeta(document, index) || {}) : {};
        const rawPayload = {
            content: truncateText(document?.text || '', maxDocumentChars)
        };
        for (const [k, v] of Object.entries(meta)) {
            if (k === 'content') continue;
            if (v !== undefined && v !== null && String(v).trim() !== '') {
                rawPayload[k] = String(v).trim();
            }
        }
        const { payload, estimatedTokens } = fitPayloadToTokenBudget(
            rawPayload,
            maxEntryTokens,
            NOUL_DEFAULTS.maxMetaChars
        );
        return { index, payload, estimatedTokens };
    });

    const chunks = buildNoulChunks(entries, { chunkSize, baseTokens, maxChunkEstimatedTokens });
    const scores = new Array(documents.length).fill(null);
    const errors = [];
    let failedChunks = 0;
    let nextChunkIndex = 0;

    const runChunk = async (chunk, chunkIdx) => {
        const candidates = [];
        const questions = {};
        const globalIndexByQid = new Map();

        chunk.forEach((entry, localIdx) => {
            const qid = `doc_${String(localIdx).padStart(3, '0')}`;
            candidates.push({ id: qid, ...entry.payload });
            questions[qid] = {
                type: 'noul',
                instructions: boundedPrompt
                    ? `按照 evaluation_criteria，独立判断候选记忆 \`${qid}\` 本身是否与 \`query\` 实质相关且值得召回（仅评估 \`${qid}\` 自身价值，不与其他候选竞争名额）。`
                    : `独立判断候选记忆 \`${qid}\` 本身是否与 \`query\` 实质相关且值得召回（仅评估 \`${qid}\` 自身价值，不与其他候选竞争名额）。`
            };
            globalIndexByQid.set(qid, entry.index);
        });

        const state = {
            task: String(task || 'rag_memory_rerank'),
            query: boundedQuery,
            ...(boundedPrompt ? { evaluation_criteria: boundedPrompt } : {}),
            candidates
        };

        try {
            const response = await jevClient.decide(state, questions, { timeoutMs, maxRetries });
            const answers = response?.answers;
            if (!answers || typeof answers !== 'object') {
                throw new Error('Jev noul response is missing answers object.');
            }
            let chunkValidCount = 0;
            for (const [qid, globalIndex] of globalIndexByQid.entries()) {
                const prob = extractNoulProbability(answers, qid);
                if (prob !== null) {
                    scores[globalIndex] = prob;
                    chunkValidCount++;
                }
            }
            if (chunkValidCount === 0) {
                throw new Error('Jev noul response returned no valid probabilities.');
            }
        } catch (error) {
            failedChunks++;
            const message = error?.message || String(error);
            errors.push(`chunk#${chunkIdx + 1}: ${message}`);
            console.warn(`${logPrefix} Jev noul chunk ${chunkIdx + 1}/${chunks.length} failed: ${message}`);
        }
    };

    const workerCount = Math.min(concurrency, chunks.length);
    const workers = Array.from({ length: workerCount }, async () => {
        while (true) {
            const idx = nextChunkIndex++;
            if (idx >= chunks.length) return;
            await runChunk(chunks[idx], idx);
        }
    });
    await Promise.all(workers);

    const scoredCount = scores.reduce((count, value) => count + (value === null ? 0 : 1), 0);
    return {
        scores,
        scoredCount,
        chunkCount: chunks.length,
        failedChunks,
        errors
    };
}

module.exports = {
    JEV_RERANK_MODES,
    NOUL_DEFAULTS,
    normalizeJevRerankMode,
    readRerankNoulConfig,
    estimateConservativeTokens,
    buildNoulChunks,
    scoreDocumentsWithJevNoul
};