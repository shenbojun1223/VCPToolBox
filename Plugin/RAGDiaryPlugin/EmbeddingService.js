'use strict';

const crypto = require('crypto');
const { chunkText, getTokenCount } = require('../../TextChunker.js');
const { projectContextEmbeddingInput } = require('../../modules/contextEmbeddingInput');
const { getEmbeddingsBatch } = require('../../EmbeddingUtils.js');
const VectorMathUtils = require('./VectorMathUtils.js');

async function getSingleEmbedding(host, text, options = {}) {
    if (options?.signal?.aborted) {
        const abortErr = new Error('Embedding request aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
    }
    if (!text) {
        console.error('[RAGDiaryPlugin] getSingleEmbedding was called with no text.');
        return null;
    }

    const apiKey = process.env.API_Key;
    const apiUrl = process.env.API_URL;
    if (!apiKey || !apiUrl) {
        console.error('[RAGDiaryPlugin] Embedding API credentials not configured (API_Key / API_URL).');
        return null;
    }

    // Optional provenance must not alter generation or legacy return values.
    let observer = null;
    try {
        if (typeof options?.onResultMetadata === 'function')
            observer = options.onResultMetadata;
    } catch { /* Invalid optional observer means no metadata. */ }

    try {
        const normalizedText = String(text).trim();
        const chunks = chunkText(normalizedText);
        if (chunks.length === 0) {
            console.error('[RAGDiaryPlugin] getSingleEmbedding: text became empty after chunking.');
            return null;
        }
        if (chunks.length > 1) {
            console.warn(
                `[RAGDiaryPlugin] getSingleEmbedding: input exceeds safe embedding window; ` +
                `split into ${chunks.length} chunks and will merge by token-weighted average.`
            );
        }

        let chunkMetadata = null;
        const results = await getEmbeddingsBatch(chunks, {
            apiUrl, apiKey,
            ...(options?.signal ? { signal: options.signal } : {}),
            ...(typeof options?.onBatchComplete === 'function' ? { onBatchComplete: options.onBatchComplete } : {}),
            ...(observer ? { onResultMetadata: records => { chunkMetadata = records; } } : {})
        });
        const weights = chunks.map(chunk => Math.max(
            1,
            typeof getTokenCount === 'function' ? getTokenCount(chunk) : host._estimateTokens(chunk)
        ));
        const vector = host._getWeightedAverageVector(results, weights);

        if (!vector) {
            console.error('[RAGDiaryPlugin] getSingleEmbedding: EmbeddingUtils returned no usable vectors for the input text/chunks.');
        }

        // Report what was actually merged, never certify semantic completeness
        // or embedding-space identity from a model name or dimension alone.
        try {
            if (observer && vector) {
                const valid = value => (Array.isArray(value) ||
                    value instanceof Float32Array || value instanceof Float64Array) &&
                    value.length > 0 && value.length <= 4096 &&
                    Array.from(value).every(n => typeof n === 'number' && Number.isFinite(n)) &&
                    Array.from(value).some(n => n !== 0);
                if (valid(vector)) {
                    const dimension = vector.length;
                    let usableChunks = 0, describedChunks = 0;
                    let requestedModel = null, responseModel = null;
                    let consistentModels = true;
                    for (let i = 0; i < chunks.length; i++) {
                        const chunkVector = results[i];
                        if (!valid(chunkVector) || chunkVector.length !== dimension) continue;
                        usableChunks++;
                        const item = chunkMetadata?.[i];
                        const validName = name => typeof name === 'string' &&
                            name.trim().length > 0 && name.length <= 256;
                        if (item?.schema !== 'embedding-result-metadata-v1' ||
                            item.source !== 'api-response' ||
                            item.indexBinding !== 'explicit-unique' ||
                            item.dimension !== dimension ||
                            !validName(item.requestedModel) || !validName(item.responseModel))
                            continue;
                        describedChunks++;
                        if (describedChunks === 1) {
                            requestedModel = item.requestedModel;
                            responseModel = item.responseModel;
                        } else if (requestedModel !== item.requestedModel ||
                            responseModel !== item.responseModel) consistentModels = false;
                    }
                    const fullCoverage = results.length === chunks.length &&
                        usableChunks === chunks.length;
                    const modelDeclarationsConsistent = fullCoverage &&
                        describedChunks === chunks.length && consistentModels;
                    const hash = value => crypto.createHash('sha256').update(value).digest('hex');
                    const metadata = {
                        schema: 'embedding-generation-metadata-v1',
                        source: chunks.length === 1 ? 'generated-single' : 'generated-chunk-merge',
                        textHash: hash(normalizedText),
                        vectorHash: hash(JSON.stringify(Array.from(vector))),
                        dimension, chunkCount: chunks.length, usableChunks,
                        describedChunks, fullCoverage,
                        modelDeclarationsConsistent,
                        requestedModel: modelDeclarationsConsistent ? requestedModel : null,
                        responseModel: modelDeclarationsConsistent ? responseModel : null,
                        spaceVerified: false,
                        foldEligible: false
                    };
                    const pending = observer(metadata);
                    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
                }
            }
        } catch { /* Metadata failure must not discard a generated vector. */ }
        return vector || null;
    } catch (error) {
        if (error?.name === 'AbortError' || options?.signal?.aborted) {
            const abortErr = error instanceof Error ? error : new Error('Embedding request aborted');
            abortErr.name = 'AbortError';
            throw abortErr;
        }
        console.error('[RAGDiaryPlugin] getSingleEmbedding failed via EmbeddingUtils:', error.message);
        return null;
    }
}

async function getBatchEmbeddings(host, texts, options = {}) {
    if (options?.signal?.aborted) {
        const abortErr = new Error('Batch embedding request aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
    }
    if (!texts || !Array.isArray(texts) || texts.length === 0) return [];

    const apiKey = process.env.API_Key;
    const apiUrl = process.env.API_URL;

    if (!apiKey || !apiUrl) {
        console.error('[RAGDiaryPlugin] Embedding API credentials not configured (API_Key / API_URL).');
        return new Array(texts.length).fill(null);
    }

    try {
        // 🌟 统一调用 EmbeddingUtils：自动享受模型容灾链、并发批量、token 精确切分、429 退避
        return await getEmbeddingsBatch(texts, {
            apiUrl,
            apiKey,
            ...(options?.signal ? { signal: options.signal } : {}),
            ...(typeof options?.onBatchComplete === 'function' ? { onBatchComplete: options.onBatchComplete } : {})
        });
    } catch (error) {
        if (error?.name === 'AbortError' || options?.signal?.aborted) {
            const abortErr = error instanceof Error ? error : new Error('Batch embedding request aborted');
            abortErr.name = 'AbortError';
            throw abortErr;
        }
        console.error('[RAGDiaryPlugin] getBatchEmbeddings failed via EmbeddingUtils:', error.message);
        return new Array(texts.length).fill(null);
    }
}

async function getBatchEmbeddingsCached(host, texts, options = {}) {
    if (options?.signal?.aborted) {
        const abortErr = new Error('Batch embedding request aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
    }
    if (!texts || !Array.isArray(texts) || texts.length === 0) return [];

    const results = new Array(texts.length).fill(null);
    const missingIndices = [];
    const missingTexts = [];

    texts.forEach((text, index) => {
        if (!text || !text.trim()) return;
        const normalized = text.trim();
        const cacheKey = host.cacheManager.generateKey({ text: normalized });
        const vector = host.cacheManager.get('embedding', cacheKey);
        if (vector) {
            host._rememberEmbeddingText(cacheKey, normalized);
            results[index] = vector;
        } else {
            missingIndices.push(index);
            missingTexts.push(text);
        }
    });

    if (missingTexts.length > 0) {
        console.log(`[RAGDiaryPlugin] Batch cache miss: ${missingTexts.length}/${texts.length} texts. Requesting API...`);
        const persistCompletedItem = (text, vec) => {
            if (!vec || !text || !text.trim()) return;
            const normalized = text.trim();
            const cacheKey = host.cacheManager.generateKey({ text: normalized });
            host.cacheManager.set('embedding', cacheKey, vec);
            host._rememberEmbeddingText(cacheKey, normalized);
        };
        const newEmbeddings = await host.getBatchEmbeddings(missingTexts, {
            ...(options?.signal ? { signal: options.signal } : {}),
            onBatchComplete: ({ texts: batchTexts, vectors: batchVectors }) => {
                if (!Array.isArray(batchTexts) || !Array.isArray(batchVectors)) return;
                batchVectors.forEach((vec, idx) => persistCompletedItem(batchTexts[idx], vec));
            }
        });
        newEmbeddings.forEach((vec, i) => {
            if (vec) {
                const originalIndex = missingIndices[i];
                results[originalIndex] = vec;
                persistCompletedItem(missingTexts[i], vec);
            }
        });
    }

    return results;
}

async function getSingleEmbeddingCached(host, text, options = {}) {
    const signal = options?.signal || null;
    if (signal?.aborted) {
        const abortErr = new Error('Embedding request aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
    }
    if (!text || !text.trim()) return null;

    const awaitWithSignal = (promise) => {
        if (!signal) return promise;
        return new Promise((resolve, reject) => {
            if (signal.aborted) {
                promise.catch(() => {});
                const abortErr = new Error('Embedding request aborted');
                abortErr.name = 'AbortError';
                reject(abortErr);
                return;
            }
            const onAbort = () => {
                promise.catch(() => {});
                const abortErr = new Error('Embedding request aborted');
                abortErr.name = 'AbortError';
                reject(abortErr);
            };
            signal.addEventListener('abort', onAbort, { once: true });
            promise.then(
                value => {
                    signal.removeEventListener('abort', onAbort);
                    resolve(value);
                },
                err => {
                    signal.removeEventListener('abort', onAbort);
                    reject(err);
                }
            );
        });
    };

    const normalizedText = projectContextEmbeddingInput(text, options?.contextRole);
    if (!normalizedText) return null;
    const cacheKey = host.cacheManager.generateKey({ text: normalizedText });
    const hash = value => crypto.createHash('sha256').update(value).digest('hex');
    const describe = (vector, metadata, route) => {
        try {
            if (typeof options?.onResultMetadata !== 'function') return;
            let generation = null;
            if (metadata?.schema === 'embedding-generation-metadata-v1' && vector &&
                metadata.textHash === hash(normalizedText) &&
                metadata.vectorHash === hash(JSON.stringify(Array.from(vector))) &&
                ['generated-single','generated-chunk-merge','fuzzy-reuse'].includes(metadata.source)) {
                generation = structuredClone(metadata);
            }
            const pending = options.onResultMetadata({
                schema:'embedding-cache-result-v1',
                route,
                source:generation?.source || 'unknown',
                generation,
                spaceVerified:false,
                foldEligible:false
            });
            if (pending && typeof pending.catch === 'function') pending.catch(() => {});
        } catch { /* Optional descriptions cannot change vector return values. */ }
    };
    const readEntry = () => typeof host.cacheManager.getWithMetadata === 'function'
        ? host.cacheManager.getWithMetadata('embedding', cacheKey)
        : {value:host.cacheManager.get('embedding', cacheKey), metadata:null};
    const entry = readEntry();
    if (entry?.value) {
        host._rememberEmbeddingText(cacheKey, normalizedText);
        describe(entry.value, entry.metadata, 'cache');
        return entry.value;
    }

    if (host.pendingEmbeddingRequests.has(cacheKey)) {
        // Keep Promise<vector> compatibility. Reuse only metadata attached
        // to the same still-live value; eviction never triggers regeneration.
        const vector = await awaitWithSignal(host.pendingEmbeddingRequests.get(cacheKey));
        let metadata = null;
        try {
            const completed = readEntry();
            if (completed?.value === vector) metadata = completed.metadata;
        } catch { /* Unknown provenance on failed metadata lookup. */ }
        describe(vector, metadata, 'pending');
        return vector;
    }

    // 🌟 最小修复：精确缓存未命中时，在 API 前尝试高阈值 fuzzy 复用。
    // 目的：兼容 superDetectors / 占位符处理导致的极小文本差异（如 “……” -> “…”），
    // 避免 RAG 主链路与 DynamicFold 对同一段 AI 发言重复向量化。
    const fuzzyMatch = host._findFuzzyEmbeddingFromCache(normalizedText);
    if (fuzzyMatch && fuzzyMatch.vector) {
        let metadata = null;
        try {
            metadata = {
                schema:'embedding-generation-metadata-v1',
                source:'fuzzy-reuse',
                textHash:hash(normalizedText),
                vectorHash:hash(JSON.stringify(Array.from(fuzzyMatch.vector))),
                fullCoverage:false, spaceVerified:false, foldEligible:false
            };
        } catch { /* Preserve legacy reuse if optional metadata is unavailable. */ }
        host.cacheManager.set('embedding', cacheKey, fuzzyMatch.vector, metadata);
        host._rememberEmbeddingText(cacheKey, normalizedText);
        console.log(
            `[RAGDiaryPlugin] Fuzzy embedding cache hit: ` +
            `sim=${fuzzyMatch.similarity.toFixed(4)}, len=${normalizedText.length}/${fuzzyMatch.length}`
        );
        describe(fuzzyMatch.vector, metadata, 'fuzzy');
        return fuzzyMatch.vector;
    }

    // Shared generation survives caller detach; publish before invoking the producer.
    let generatedMetadata = null;
    let captureOpen = true;
    // Register the pending promise before invoking the producer, including
    // synchronous fixture failures. Keep the public Promise<vector> shape.
    const requestPromise = Promise.resolve().then(async () => {
        try {
            const vector = await host.getSingleEmbedding(normalizedText, {
                onResultMetadata: metadata => {
                    if (!captureOpen) return;
                    try { generatedMetadata = structuredClone(metadata); }
                    catch { generatedMetadata = null; }
                }
            });
            captureOpen = false;
            if (vector) {
                host.cacheManager.set('embedding', cacheKey, vector, generatedMetadata);
                host._rememberEmbeddingText(cacheKey, normalizedText);
            }
            return vector;
        } finally {
            captureOpen = false;
            if (host.pendingEmbeddingRequests.get(cacheKey) === requestPromise)
                host.pendingEmbeddingRequests.delete(cacheKey);
        }
    });

    host.pendingEmbeddingRequests.set(cacheKey, requestPromise);
    const vector = await awaitWithSignal(requestPromise);
    describe(vector, generatedMetadata, 'generated');
    return vector;
}

function _rememberEmbeddingText(host, cacheKey, normalizedText) {
    if (!cacheKey || !normalizedText) return;
    if (host.embeddingTextIndex.has(cacheKey)) {
        host.embeddingTextIndex.delete(cacheKey);
    }
    host.embeddingTextIndex.set(cacheKey, normalizedText);

    while (host.embeddingTextIndex.size > host.embeddingTextIndexMaxSize) {
        const oldestKey = host.embeddingTextIndex.keys().next().value;
        host.embeddingTextIndex.delete(oldestKey);
    }
}

function _textDiceSimilarity(host, textA, textB) {
    return VectorMathUtils.textDiceSimilarity(textA, textB);
}

function _getFuzzyEmbeddingOptions(host, options = {}) {
    const hotConfig = host.ragParams?.ContextFoldingV2?.fuzzyEmbedding || {};
    const defaults = {
        threshold: 0.985,
        minLength: 80,
        maxScan: 200,
        maxLengthDiffRatio: 0.02,
        maxLengthDiffAbs: 80
    };

    const readNumber = (key) => {
        const optionValue = options[key];
        if (Number.isFinite(Number(optionValue))) return Number(optionValue);
        const hotValue = hotConfig[key];
        if (Number.isFinite(Number(hotValue))) return Number(hotValue);
        return defaults[key];
    };

    return {
        threshold: readNumber('threshold'),
        minLength: readNumber('minLength'),
        maxScan: readNumber('maxScan'),
        maxLengthDiffRatio: readNumber('maxLengthDiffRatio'),
        maxLengthDiffAbs: readNumber('maxLengthDiffAbs')
    };
}

function _findFuzzyEmbeddingFromCache(host, text, options = {}) {
    if (!text || typeof text !== 'string') return null;

    const normalizedText = text.trim();
    const fuzzyOptions = host._getFuzzyEmbeddingOptions(options);
    const threshold = fuzzyOptions.threshold;
    const minLength = fuzzyOptions.minLength;
    const maxScan = fuzzyOptions.maxScan;
    const maxLengthDiffRatio = fuzzyOptions.maxLengthDiffRatio;
    const maxLengthDiffAbs = fuzzyOptions.maxLengthDiffAbs;

    if (normalizedText.length < minLength || host.embeddingTextIndex.size === 0) {
        return null;
    }

    const entries = Array.from(host.embeddingTextIndex.entries()).slice(-maxScan);
    let best = null;

    for (const [cacheKey, cachedText] of entries) {
        if (!cachedText || cachedText.length < minLength) continue;

        const lengthDiff = Math.abs(normalizedText.length - cachedText.length);
        const allowedLengthDiff = Math.max(maxLengthDiffAbs, normalizedText.length * maxLengthDiffRatio);
        if (lengthDiff > allowedLengthDiff) continue;

        const similarity = host._textDiceSimilarity(normalizedText, cachedText);
        if (similarity < threshold) continue;

        const vector = host.cacheManager.get('embedding', cacheKey);
        if (!vector) continue;

        if (!best || similarity > best.similarity) {
            best = {
                cacheKey,
                vector,
                textPreview: cachedText.substring(0, 80),
                similarity,
                length: cachedText.length
            };
        }
    }

    return best;
}

function _getEmbeddingFromCacheOnly(host, text, contextRole) {
    const normalizedText = projectContextEmbeddingInput(text, contextRole);
    if (!normalizedText) return null;
    const cacheKey = host.cacheManager.generateKey({ text: normalizedText });
    const vector = host.cacheManager.get('embedding', cacheKey);
    if (vector) {
        host._rememberEmbeddingText(cacheKey, normalizedText);
    }
    return vector;
}

module.exports = { getSingleEmbedding, getBatchEmbeddings, getBatchEmbeddingsCached, getSingleEmbeddingCached, _rememberEmbeddingText, _textDiceSimilarity, _getFuzzyEmbeddingOptions, _findFuzzyEmbeddingFromCache, _getEmbeddingFromCacheOnly };
