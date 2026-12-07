'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    JEV_RERANK_MODES,
    normalizeJevRerankMode,
    readRerankNoulConfig,
    estimateConservativeTokens,
    buildNoulChunks,
    scoreDocumentsWithJevNoul
} = require('../modules/jevMemoryReranker');
const RAGConfigManager = require('../Plugin/RAGDiaryPlugin/RAGConfigManager');
const rag = require('../Plugin/RAGDiaryPlugin/RAGDiaryPlugin');
const TDBPlaceholderProcessor = require('../Plugin/RAGDiaryPlugin/TDBPlaceholderProcessor');
const light = require('../Plugin/LightMemo/LightMemo');

function createRagHost(overrides = {}) {
    const instance = Object.create(rag);
    instance.queryCacheEnabled = false;
    instance.ragParams = {};
    instance.pushVcpInfo = null;
    instance.rerankConfig = {
        useJev: true,
        jevMode: JEV_RERANK_MODES.NOUL,
        jevNoulChunkSize: 10,
        jevNoulMaxDocumentChars: 2000,
        jevNoulConcurrency: 3,
        jevNoulTimeoutMs: 15000,
        multiplier: 2,
        jevMaxChoices: 255,
        jevMaxDocumentChars: 6000,
        jevPrompt: '默认评判准则',
        jevPrompts: { 1: '预设1', 2: '预设2', 3: '', 4: '' },
        ...overrides
    };
    return instance;
}

function createNoulClient(scoreByText, opts = {}) {
    const calls = [];
    let inFlight = 0;
    let maxInFlight = 0;
    return {
        calls,
        get maxInFlight() { return maxInFlight; },
        isConfigured: () => opts.configured !== false,
        async decide(state, questions, options) {
            inFlight++;
            if (inFlight > maxInFlight) maxInFlight = inFlight;
            const callIndex = calls.length;
            calls.push({ state, questions, options });
            try {
                if (opts.delayMs) {
                    await new Promise(resolve => setTimeout(resolve, opts.delayMs));
                }
                if (typeof opts.shouldFail === 'function' && opts.shouldFail(callIndex, state, questions)) {
                    throw new Error(opts.failMessage || 'simulated chunk failure');
                }
                const answers = {};
                for (const candidate of state.candidates || []) {
                    if (typeof opts.skipId === 'function' && opts.skipId(candidate, callIndex)) continue;
                    let score = opts.defaultScore ?? 0.1;
                    for (const [needle, prob] of Object.entries(scoreByText || {})) {
                        if (String(candidate.content || '').includes(needle)) {
                            score = prob;
                            break;
                        }
                    }
                    answers[candidate.id] = { type: 'noul', noul: score };
                }
                return { model: 'jev-test', answers };
            } finally {
                inFlight--;
            }
        }
    };
}

test('normalizeJevRerankMode defaults safely to choice and accepts noul case-insensitively', () => {
    assert.equal(normalizeJevRerankMode(undefined), 'choice');
    assert.equal(normalizeJevRerankMode(''), 'choice');
    assert.equal(normalizeJevRerankMode('choice'), 'choice');
    assert.equal(normalizeJevRerankMode('unknown'), 'choice');
    assert.equal(normalizeJevRerankMode('noul'), 'noul');
    assert.equal(normalizeJevRerankMode(' NOUL '), 'noul');
});

test('readRerankNoulConfig prefers explicit config, falls back to env and clamps bounds', () => {
    const cfg = readRerankNoulConfig(
        { JevRerankMode: 'noul', JevRerankNoulChunkSize: '999', JevRerankNoulConcurrency: '0' },
        { JevRerankMode: 'choice', JevRerankNoulMaxDocumentChars: '50', JevRerankNoulTimeoutMs: '500000' }
    );
    assert.deepEqual(cfg, {
        jevMode: 'noul',
        jevNoulChunkSize: 50,
        jevNoulMaxDocumentChars: 200,
        jevNoulConcurrency: 1,
        jevNoulTimeoutMs: 120000
    });
});

test('buildNoulChunks splits by both count limit and conservative token budget', () => {
    const entries = Array.from({ length: 7 }, (_, index) => ({
        index,
        payload: { content: `doc-${index}` },
        estimatedTokens: 3000
    }));
    const byTokens = buildNoulChunks(entries, {
        chunkSize: 10,
        baseTokens: 1000,
        maxChunkEstimatedTokens: 10000
    });
    assert.deepEqual(byTokens.map(chunk => chunk.length), [3, 3, 1]);

    const byCount = buildNoulChunks(entries, {
        chunkSize: 2,
        baseTokens: 1000,
        maxChunkEstimatedTokens: 50000
    });
    assert.deepEqual(byCount.map(chunk => chunk.length), [2, 2, 2, 1]);
});

test('scoreDocumentsWithJevNoul enforces bounded concurrency, truncation and partial-failure resilience', async () => {
    const docs = Array.from({ length: 12 }, (_, index) => ({
        text: index === 0 ? `DOC_0 ${'甲'.repeat(600)}` : `DOC_${index} body`
    }));
    const client = createNoulClient(
        { DOC_0: 0.91, DOC_5: 0.84, DOC_11: 0.77 },
        {
            delayMs: 12,
            defaultScore: 0.2,
            shouldFail: callIndex => callIndex === 1
        }
    );
    const result = await scoreDocumentsWithJevNoul({
        jevClient: client,
        task: 'rag_memory_rerank',
        query: '测试查询',
        documents: docs,
        prompt: '测试准则',
        config: {
            chunkSize: 4,
            maxDocumentChars: 200,
            concurrency: 2,
            timeoutMs: 8000
        }
    });

    assert.equal(result.chunkCount, 3);
    assert.equal(result.failedChunks, 1);
    assert.equal(result.scoredCount, 8);
    assert.ok(client.maxInFlight <= 2, `expected concurrency <= 2, got ${client.maxInFlight}`);
    assert.equal(client.calls[0].state.candidates[0].content.length, 201);
    assert.equal(client.calls[0].options.timeoutMs, 8000);
    assert.equal(result.scores[0], 0.91);
    assert.equal(result.scores[4], null);
    assert.equal(result.scores[5], null);
    assert.equal(result.scores[11], 0.77);
});

test('RAGDiaryPlugin noul mode scores single and multi-doc candidates independently without Choice fields', async () => {
    const instance = createRagHost({ jevNoulChunkSize: 3, jevNoulConcurrency: 2 });
    const client = createNoulClient({
        '方案本体': 0.94,
        '方案续篇': 0.78,
        '姊妹笔记': 0.62,
        '无关记录': 0.08
    });
    instance.jevClient = client;

    // 单篇候选在 Noul 模式下也会打分，便于 ::Truncate 精准拦截低分项
    const single = await instance._rerankDocuments(
        '代理方案',
        [{ chunkId: 10, text: '无关记录', score: 0.72, retrieval_rank: 1 }],
        1,
        null,
        instance._parseRerankModifiers('::Jev')
    );
    assert.equal(single.length, 1);
    assert.equal(single[0].rerank_score, 0.08);
    assert.equal(single[0].jev_mode, 'noul');
    assert.equal(single[0].jev_choice, undefined);

    const docs = [
        { chunkId: 1, text: '无关记录 A', score: 0.85, retrieval_rank: 1 },
        { chunkId: 2, text: '姊妹笔记', score: 0.75, retrieval_rank: 2 },
        { chunkId: 3, text: '方案本体', score: 0.64, retrieval_rank: 3 },
        { chunkId: 4, text: '方案续篇', score: 0.73, retrieval_rank: 4 }
    ];
    const ranked = await instance._rerankDocuments(
        '代理方案',
        docs,
        4,
        null,
        instance._parseRerankModifiers('::Jev2')
    );
    assert.deepEqual(ranked.map(doc => doc.chunkId), [3, 4, 2, 1]);
    const probSum = ranked.reduce((acc, doc) => acc + doc.rerank_score, 0);
    assert.ok(probSum > 2.0, `expected independent non-zero-sum probabilities, got sum=${probSum}`);
    assert.equal(client.calls[1].state.evaluation_criteria, '预设2');
});

test('RAGDiaryPlugin noul mode bypasses Rust GreenLane/ParallelRank, preserves Omega RRF and fixes Truncate leak', async () => {
    const instance = createRagHost({ jevNoulChunkSize: 4 });
    let broadcast = null;
    instance.pushVcpInfo = info => { broadcast = info; };
    instance.jevClient = createNoulClient({
        '正主方案': 0.94,
        '核心续篇': 0.69,
        '关联笔记': 0.55,
        '噪声条目': 0.06
    });
    let riverCalls = 0;
    instance.vectorDBManager = {
        config: { nativeRiverQueryEnabled: true },
        nativeKnowledgeRuntime: {
            executeExternalRerank() { throw new Error('Rust GreenLane must be bypassed in noul mode'); },
            executeParallelRerank() { throw new Error('Rust ParallelRank must be bypassed in noul mode'); }
        },
        async executeExternalRerank() {
            throw new Error('executeExternalRerank must not run in noul mode');
        },
        async executeParallelRerank() {
            throw new Error('executeParallelRerank must not run in noul mode');
        },
        async executeNativeRiverQuery() {
            riverCalls++;
            return {
                omega: { omega: 0.9, regime: 'convergent' },
                results: [
                    { chunkId: 1, text: '噪声条目 1', score: 0.79 },
                    { chunkId: 2, text: '核心续篇', score: 0.74 },
                    { chunkId: 3, text: '关联笔记', score: 0.68 },
                    { chunkId: 4, text: '正主方案', score: 0.64 },
                    { chunkId: 5, text: '噪声条目 2', score: 0.61 }
                ]
            };
        },
        async deduplicateResults(results) { return results; }
    };

    const results = await instance._processRAGPlaceholder({
        dbName: ['A', 'B'],
        modifiers: '::Jev+::RiverMemo::Truncate0.35',
        queryVector: [1, 0],
        userContent: '代理分流方案是什么',
        dynamicK: 4,
        timeRanges: [],
        returnRawResults: true
    });

    assert.equal(riverCalls, 1);
    // 噪声条目 1/2 虽有高 RiverMemo score (0.79/0.61)，但在统一池内被 Noul 打 0.06 并由 Truncate0.35 精准过滤；
    // 3 篇相关记忆 (0.94 / 0.69 / 0.55) 全部独立通过阈值，不再互相挤压。
    assert.deepEqual(results.map(item => item.chunkId).sort((a, b) => a - b), [2, 3, 4]);
    assert.ok(results.every(item => item.rerank_score >= 0.35 && Number.isFinite(item.rrf_score)));
    // 验证 Ω=0.9 自动权重 alpha=0.3（不带 returnRawResults 时广播）
    await instance._processRAGPlaceholder({
        dbName: ['A', 'B'],
        modifiers: '::Jev+::RiverMemo::Truncate0.35',
        queryVector: [1, 0],
        userContent: '代理分流方案是什么',
        dynamicK: 4,
        timeRanges: []
    });
    assert.equal(broadcast.jevRerankMode, 'noul');
    assert.ok(Math.abs(broadcast.rrfAlpha - 0.3) < 1e-12);
});

test('RAGDiaryPlugin cache key isolates choice vs noul mode and total noul failure preserves retrieval order', async () => {
    const instance = createRagHost({ jevMode: 'choice' });
    const keyChoicePlus = instance._generateCacheKey({ dbName: 'Diary', modifiers: '::Jev+' });
    const keyChoicePlain = instance._generateCacheKey({ dbName: 'Diary', modifiers: '::Jev' });
    instance.rerankConfig.jevMode = 'noul';
    const keyNoulPlus = instance._generateCacheKey({ dbName: 'Diary', modifiers: '::Jev+' });
    const keyNoulPlain = instance._generateCacheKey({ dbName: 'Diary', modifiers: '::Jev' });
    assert.notEqual(keyChoicePlus, keyNoulPlus);
    assert.notEqual(keyChoicePlain, keyNoulPlain);

    instance.jevClient = createNoulClient({}, { shouldFail: () => true });
    const docs = [
        { chunkId: 11, text: 'first', score: 0.9, retrieval_rank: 1 },
        { chunkId: 22, text: 'second', score: 0.8, retrieval_rank: 2 }
    ];
    const fallback = await instance._rerankDocuments('query', docs, 2, { alpha: 0.5 }, instance._parseRerankModifiers('::Jev+'));
    assert.deepEqual(fallback.map(doc => doc.chunkId), [11, 22]);
    assert.equal(fallback[0].rerank_score, undefined);
});

test('RAGConfigManager loads JevRerankMode and Noul settings from environment', t => {
    const keys = [
        'JevAdvancedRerank',
        'JevRerankMode',
        'JevRerankNoulChunkSize',
        'JevRerankNoulMaxDocumentChars',
        'JevRerankNoulConcurrency',
        'JevRerankNoulTimeoutMs'
    ];
    const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    t.after(() => {
        for (const k of keys) {
            if (saved[k] === undefined) delete process.env[k];
            else process.env[k] = saved[k];
        }
    });
    process.env.JevAdvancedRerank = 'true';
    process.env.JevRerankMode = 'noul';
    process.env.JevRerankNoulChunkSize = '8';
    process.env.JevRerankNoulMaxDocumentChars = '1800';
    process.env.JevRerankNoulConcurrency = '4';
    process.env.JevRerankNoulTimeoutMs = '12000';

    const host = {
        cacheManager: { createCache() {} },
        jevClient: { isConfigured: () => true }
    };
    RAGConfigManager.loadEnvironment(host);
    assert.equal(host.rerankConfig.useJev, true);
    assert.equal(host.rerankConfig.jevMode, 'noul');
    assert.equal(host.rerankConfig.jevNoulChunkSize, 8);
    assert.equal(host.rerankConfig.jevNoulMaxDocumentChars, 1800);
    assert.equal(host.rerankConfig.jevNoulConcurrency, 4);
    assert.equal(host.rerankConfig.jevNoulTimeoutMs, 12000);
});

test('LightMemo noul mode scores full AB pool across chunks, marks mode and excludes failed-chunk items', async () => {
    const owner = Object.create(light);
    owner.loadConfig({
        JevRerankMode: 'noul',
        JevRerankNoulChunkSize: 3,
        JevRerankNoulMaxDocumentChars: 1200,
        JevRerankNoulConcurrency: 2
    });
    assert.equal(owner.rerankConfig.jevMode, 'noul');
    assert.equal(owner.rerankConfig.jevNoulChunkSize, 3);

    const pool = [
        { id: 1, text: '普通日志 1', vectorScore: 0.80, dbName: 'A', sourceFile: 'A/1.txt' },
        { id: 2, text: '核心方案 A', vectorScore: 0.72, dbName: 'A', sourceFile: 'A/2.txt' },
        { id: 3, text: '核心方案 B', vectorScore: 0.69, dbName: 'A', sourceFile: 'A/3.txt' },
        { id: 4, text: '第二批条目 4', vectorScore: 0.65, dbName: 'A', sourceFile: 'A/4.txt' },
        { id: 5, text: '第二批条目 5', vectorScore: 0.61, dbName: 'A', sourceFile: 'A/5.txt' }
    ];
    owner.getSingleEmbedding = async () => [1, 0];
    owner.jevClient = createNoulClient(
        { '核心方案 A': 0.93, '核心方案 B': 0.81, '普通日志 1': 0.12 },
        { shouldFail: callIndex => callIndex === 1 }
    );
    owner.vectorDBManager = {
        async executeLightMemoQuery() {
            return {
                comparisonPool: pool,
                tdbTopK: pool.slice(0, 3),
                river: { results: pool.slice(0, 3).map(item => ({ ...item, score: 0.7 })) }
            };
        }
    };

    const report = await owner.handleMemoryAB({
        query: '核心方案',
        folder: 'A',
        k: 5,
        compare_rerank: 'false',
        compare_jev: 'true'
    });
    assert.match(report, /获得有效外部评分（模式：noul）/);
    assert.match(report, /\| 2 \| 核心方案 A \| .* \| #1 \/ 0\.9300 \|/);
    assert.match(report, /\| 3 \| 核心方案 B \| .* \| #2 \/ 0\.8100 \|/);
    // 失败批次中的条目 (id 4/5) 不得冒充 JEV 分数出现在 Jev 轨道
    assert.doesNotMatch(report, /\| 4 \| 第二批条目 4 \| .* \| #\d+ \//);
    assert.equal(pool[0].jev_score, undefined);

    // 验证 RRF 融合在 LightMemo Noul 模式下生效
    owner.jevClient = createNoulClient({ '核心方案 A': 0.95, '普通日志 1': 0.40 });
    const fused = await owner._jevRerankDocuments(
        '核心方案',
        [
            { id: 1, text: '普通日志 1', retrieval_rank: 1 },
            { id: 2, text: '核心方案 A', retrieval_rank: 2 }
        ],
        2,
        { alpha: 0.7 }
    );
    assert.equal(fused[0].id, 2);
    assert.equal(fused[0].jev_score, 0.95);
    assert.equal(fused[0].rerank_score, 0.95);
    assert.ok(Number.isFinite(fused[0].rrf_score));
});

test('scoreDocumentsWithJevNoul rejects non-number/invalid wire noul values without coercing to 0 or 1', async () => {
    const wireValues = [null, '', false, true, '0.8', Number.NaN, -0.1, 1.2, 0, 0.8];
    const docs = wireValues.map((_, idx) => ({ text: `doc-${idx}` }));
    const client = {
        isConfigured: () => true,
        async decide(state) {
            const answers = {};
            state.candidates.forEach((candidate, idx) => {
                answers[candidate.id] = { type: 'noul', noul: wireValues[idx] };
            });
            return { model: 'jev-test', answers };
        }
    };

    const result = await scoreDocumentsWithJevNoul({
        jevClient: client,
        task: 'rag_memory_rerank',
        query: 'wire validation',
        documents: docs,
        prompt: 'criteria',
        config: { chunkSize: 20 }
    });
    assert.deepEqual(result.scores, [null, null, null, null, null, null, null, null, 0, 0.8]);
    assert.equal(result.scoredCount, 2);
    assert.equal(result.failedChunks, 0);

    // 整批全部返回非法值时应判为分块失败并触发 RAGDiaryPlugin 回退原序
    const allInvalidClient = {
        isConfigured: () => true,
        async decide(state) {
            const invalid = [null, '', false, true];
            const answers = {};
            state.candidates.forEach((candidate, idx) => {
                answers[candidate.id] = { type: 'noul', noul: invalid[idx % invalid.length] };
            });
            return { model: 'jev-test', answers };
        }
    };
    const instance = createRagHost();
    instance.jevClient = allInvalidClient;
    const rawDocs = [
        { chunkId: 1, text: 'first', score: 0.88, retrieval_rank: 1 },
        { chunkId: 2, text: 'second', score: 0.71, retrieval_rank: 2 }
    ];
    const fallback = await instance._rerankDocuments(
        'wire validation',
        rawDocs,
        2,
        { alpha: 0.5 },
        instance._parseRerankModifiers('::Jev+')
    );
    assert.deepEqual(fallback.map(d => d.chunkId), [1, 2]);
    assert.equal(fallback[0].rerank_score, undefined);
    assert.equal(fallback[0].rerank_failed, undefined);
});

test('partial noul failure denies fake rerank_rank, prevents RRF upset and blocks Truncate bypass', async () => {
    // 复现反例：A 检索#1/原分 0.82/分块失败无分，B 检索#2/原分 0.60/Noul 0.95，alpha=0.3
    const docs = [
        { chunkId: 1, text: 'missing doc', score: 0.82, retrieval_rank: 1 },
        { chunkId: 2, text: 'hit doc', score: 0.60, retrieval_rank: 2 }
    ];
    const partialClient = createNoulClient(
        { 'hit doc': 0.95 },
        { shouldFail: callIndex => callIndex === 0 }
    );

    const instance = createRagHost({ jevNoulChunkSize: 1, jevNoulConcurrency: 1 });
    instance.jevClient = partialClient;

    const top1 = await instance._rerankDocuments(
        'query',
        docs,
        1,
        { alpha: 0.3 },
        instance._parseRerankModifiers('::Jev+')
    );
    assert.equal(top1.length, 1);
    assert.equal(top1[0].chunkId, 2);
    assert.equal(top1[0].rerank_score, 0.95);
    assert.equal(top1[0].rerank_rank, 1);
    assert.equal(top1[0].rerank_failed, false);

    // K=2 时：已评分 B 排前，缺分 A 排后且无 rerank_rank / rerank_score，精排侧 RRF 贡献为 0
    instance.jevClient = createNoulClient(
        { 'hit doc': 0.95 },
        { shouldFail: callIndex => callIndex === 0 }
    );
    const top2 = await instance._rerankDocuments(
        'query',
        docs,
        2,
        { alpha: 0.3 },
        instance._parseRerankModifiers('::Jev+')
    );
    assert.deepEqual(top2.map(d => d.chunkId), [2, 1]);
    assert.equal(top2[1].rerank_failed, true);
    assert.equal(top2[1].rerank_rank, undefined);
    assert.equal(top2[1].rerank_score, undefined);
    assert.ok(Math.abs(top2[1].rrf_score - (0.7 / 61)) < 1e-12);

    // 全链路 ::Jev+::RiverMemo::Truncate0.35：局部失败项不得凭原始检索分 0.82 混过 0.35 门槛
    instance.jevClient = createNoulClient(
        { 'hit doc': 0.95 },
        { shouldFail: callIndex => callIndex === 0 }
    );
    instance.vectorDBManager = {
        config: { nativeRiverQueryEnabled: true },
        async executeNativeRiverQuery() {
            return {
                omega: { omega: 0.9, regime: 'convergent' },
                results: docs.map(d => ({ ...d }))
            };
        },
        async deduplicateResults(results) { return results; }
    };
    const truncated = await instance._processRAGPlaceholder({
        dbName: ['A'],
        modifiers: '::Jev+::RiverMemo::Truncate0.35',
        queryVector: [1, 0],
        userContent: 'query',
        dynamicK: 2,
        timeRanges: [],
        returnRawResults: true
    });
    assert.deepEqual(truncated.map(d => d.chunkId), [2]);
    assert.equal(truncated[0].rerank_score, 0.95);

    // 对照：全批失败才整池回退 RiverMemo 原序并保留原始检索分
    instance.jevClient = createNoulClient({}, { shouldFail: () => true });
    const fullFallback = await instance._processRAGPlaceholder({
        dbName: ['A'],
        modifiers: '::Jev+::RiverMemo::Truncate0.35',
        queryVector: [1, 0],
        userContent: 'query',
        dynamicK: 2,
        timeRanges: [],
        returnRawResults: true
    });
    assert.deepEqual(fullFallback.map(d => d.chunkId), [1, 2]);
    assert.equal(fullFallback[0].rerank_failed, undefined);

    // LightMemo 同反例验证（RRF alpha=0.3）
    const owner = Object.create(light);
    owner.loadConfig({ JevRerankMode: 'noul', JevRerankNoulChunkSize: 1, JevRerankNoulConcurrency: 1 });
    owner.jevClient = createNoulClient(
        { 'hit doc': 0.95 },
        { shouldFail: callIndex => callIndex === 0 }
    );
    const lmTop1 = await owner._jevRerankDocuments(
        'query',
        [
            { id: 1, text: 'missing doc', vectorScore: 0.82, retrieval_rank: 1 },
            { id: 2, text: 'hit doc', vectorScore: 0.60, retrieval_rank: 2 }
        ],
        1,
        { alpha: 0.3 }
    );
    assert.equal(lmTop1.length, 1);
    assert.equal(lmTop1[0].id, 2);
    assert.equal(lmTop1[0].jev_score, 0.95);
    assert.equal(lmTop1[0].rerank_rank, 1);

    owner.jevClient = createNoulClient(
        { 'hit doc': 0.95 },
        { shouldFail: callIndex => callIndex === 0 }
    );
    const lmTop2 = await owner._jevRerankDocuments(
        'query',
        [
            { id: 1, text: 'missing doc', vectorScore: 0.82, retrieval_rank: 1 },
            { id: 2, text: 'hit doc', vectorScore: 0.60, retrieval_rank: 2 }
        ],
        2,
        { alpha: 0.3 }
    );
    assert.deepEqual(lmTop2.map(d => d.id), [2, 1]);
    assert.equal(lmTop2[1].rerank_failed, true);
    assert.equal(lmTop2[1].rerank_rank, undefined);
    assert.equal(lmTop2[1].jev_score, undefined);
    assert.equal(lmTop2[1].rerank_score, undefined);
    assert.ok(Math.abs(lmTop2[1].rrf_score - (0.7 / 61)) < 1e-12);
});

test('buildNoulChunks and scoreDocumentsWithJevNoul enforce hard token budget on first entry, rollover entry and metadata', async () => {
    const oversizedText = '甲'.repeat(15000);
    const oversizedPayload = { content: oversizedText, path: '路径/'.repeat(600) };
    const oversizedTokens = estimateConservativeTokens(JSON.stringify(oversizedPayload)) + 80;
    assert.ok(oversizedTokens > 30000);

    // 1. 首篇即超预算
    const firstChunked = buildNoulChunks(
        [{ index: 0, payload: oversizedPayload, estimatedTokens: oversizedTokens }],
        { chunkSize: 10, baseTokens: 1000, maxChunkEstimatedTokens: 24000 }
    );
    assert.equal(firstChunked.length, 1);
    assert.ok(1000 + firstChunked[0][0].estimatedTokens <= 24000);
    assert.ok(firstChunked[0][0].payload.content.endsWith('…'));
    assert.ok(firstChunked[0][0].payload.path.length <= 241);

    // 2. 换块后首篇超预算
    const normalPayload = { content: '乙'.repeat(2000) };
    const normalTokens = estimateConservativeTokens(JSON.stringify(normalPayload)) + 80;
    const rolloverChunked = buildNoulChunks(
        [
            { index: 0, payload: normalPayload, estimatedTokens: normalTokens },
            { index: 1, payload: oversizedPayload, estimatedTokens: oversizedTokens }
        ],
        { chunkSize: 10, baseTokens: 1000, maxChunkEstimatedTokens: 24000 }
    );
    assert.equal(rolloverChunked.length, 2);
    for (const chunk of rolloverChunked) {
        const chunkTotal = 1000 + chunk.reduce((sum, entry) => sum + entry.estimatedTokens, 0);
        assert.ok(chunkTotal <= 24000, `expected chunk total <= 24000, got ${chunkTotal}`);
    }

    // 3. 端到端 scoreDocumentsWithJevNoul：手动调大 maxDocumentChars 且带超长元数据与紧密预算
    const client = createNoulClient({}, { defaultScore: 0.66 });
    const res = await scoreDocumentsWithJevNoul({
        jevClient: client,
        task: 'rag_memory_rerank',
        query: '问'.repeat(2500),
        documents: [
            { text: '短条目正常内容' },
            { text: '甲'.repeat(25000) },
            { text: '丙'.repeat(25000) }
        ],
        prompt: '评'.repeat(2000),
        config: {
            chunkSize: 10,
            maxDocumentChars: 50000,
            maxChunkEstimatedTokens: 4000
        },
        buildMeta: () => ({
            source: 'rag',
            path: `超长目录/${'子'.repeat(4000)}/file.txt`
        })
    });
    assert.equal(res.scoredCount, 3);
    assert.equal(res.failedChunks, 0);
    for (const call of client.calls) {
        const stateBase = estimateConservativeTokens(call.state.query)
            + estimateConservativeTokens(call.state.evaluation_criteria || '')
            + 180;
        let entriesSum = 0;
        for (const candidate of call.state.candidates) {
            const { id, ...rest } = candidate;
            assert.ok(id.startsWith('doc_'));
            if (rest.path) {
                assert.ok(rest.path.length <= 241, `meta path too long: ${rest.path.length}`);
            }
            entriesSum += estimateConservativeTokens(JSON.stringify(rest)) + 80;
        }
        assert.ok(
            stateBase + entriesSum <= 4000,
            `expected chunk estimated tokens <= 4000, got ${stateBase + entriesSum}`
        );
    }
});

test('RAGDiaryPlugin and LightMemo Noul logs report both first and max scores distinctly under RRF', async t => {
    const logs = [];
    const origLog = console.log;
    console.log = (...args) => { logs.push(args.join(' ')); };
    t.after(() => { console.log = origLog; });

    // Doc 1 检索#1 但 Noul 仅 0.27；Doc 2 检索#5 但 Noul 0.95；alpha=0.25 时 RRF #1 为 Doc 1 (first=0.2700, max=0.9500)
    const ragHost = createRagHost();
    ragHost.jevClient = createNoulClient({ 'low-noul-top-rrf': 0.27, 'high-noul-second-rrf': 0.95 });
    const ragDocs = [
        { chunkId: 1, text: 'low-noul-top-rrf', score: 0.9, retrieval_rank: 1 },
        { chunkId: 2, text: 'high-noul-second-rrf', score: 0.5, retrieval_rank: 20 }
    ];
    await ragHost._rerankDocuments('q', ragDocs, 2, { alpha: 0.25 }, ragHost._parseRerankModifiers('::Jev+'));
    const ragLog = logs.find(line => line.includes('[RAGDiaryPlugin] Jev+(RRF)(noul) rerank completed:'));
    assert.ok(ragLog, 'expected RAGDiaryPlugin noul completion log');
    assert.match(ragLog, /first=0\.2700, max=0\.9500/);

    logs.length = 0;
    const owner = Object.create(light);
    owner.loadConfig({ JevRerankMode: 'noul' });
    owner.jevClient = createNoulClient({ 'low-noul-top-rrf': 0.27, 'high-noul-second-rrf': 0.95 });
    await owner._jevRerankDocuments(
        'q',
        [
            { id: 1, text: 'low-noul-top-rrf', retrieval_rank: 1 },
            { id: 2, text: 'high-noul-second-rrf', retrieval_rank: 20 }
        ],
        2,
        { alpha: 0.25 }
    );
    const lmLog = logs.find(line => line.includes('[LightMemo] Jev(noul) rerank completed:'));
    assert.ok(lmLog, 'expected LightMemo noul completion log');
    assert.match(lmLog, /first=0\.2700, max=0\.9500/);
});

test('TDBPlaceholderProcessor Truncate blocks partial rerank_failed items while preserving full-fallback items', async () => {
    const ragHost = createRagHost({ jevNoulChunkSize: 1, jevNoulConcurrency: 1 });
    ragHost.jevClient = createNoulClient(
        { 'hit tdb': 0.91 },
        { shouldFail: callIndex => callIndex === 0 }
    );
    const tdb = new TDBPlaceholderProcessor(ragHost);
    tdb.tdbKnowledgeManager = {
        async searchWithVector() {
            return [
                { chunkId: 1, text: 'missing tdb', score: 0.85 },
                { chunkId: 2, text: 'hit tdb', score: 0.62 }
            ];
        }
    };

    const partialHits = await tdb._retrieve([1, 0], 'query', ['LibA'], {
        k: 2,
        useRerank: true,
        useRerankPlus: true,
        rrfAlpha: 0.3,
        truncateThreshold: 0.35,
        useExpand: false,
        useBM25: false
    });
    assert.deepEqual(partialHits.map(item => item.chunkId), [2]);
    assert.equal(partialHits[0].rerank_score, 0.91);

    // 全批失败时整池回退原序，不设 rerank_failed，允许原检索分通过 Truncate
    ragHost.jevClient = createNoulClient({}, { shouldFail: () => true });
    const fallbackHits = await tdb._retrieve([1, 0], 'query', ['LibA'], {
        k: 2,
        useRerank: true,
        useRerankPlus: true,
        rrfAlpha: 0.3,
        truncateThreshold: 0.35,
        useExpand: false,
        useBM25: false
    });
    assert.deepEqual(fallbackHits.map(item => item.chunkId), [1, 2]);
    assert.equal(fallbackHits[0].rerank_failed, undefined);
});
