'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createMemoryThreadBackend } = require('../modules/memoryThreadBackend');

function makeTempSqlite(t, rows) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-sqlite-backfill-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'knowledge_base.sqlite');
    const db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.exec(`
        CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT, diary_name TEXT, checksum TEXT);
        CREATE TABLE chunks (id INTEGER PRIMARY KEY, file_id INTEGER, chunk_index INTEGER, content TEXT);
    `);
    const insFile = db.prepare('INSERT INTO files (id, path, diary_name, checksum) VALUES (?, ?, ?, ?)');
    const insChunk = db.prepare('INSERT INTO chunks (id, file_id, chunk_index, content) VALUES (?, ?, ?, ?)');
    for (const r of rows) {
        insFile.run(r.fileId, r.sourceFile, r.diaryName, r.checksum);
        insChunk.run(r.id, r.fileId, r.chunkIndex, r.text);
    }
    db.close();
    return dbPath;
}

test('memoryThreadBackend backfills chunkOrdinal and revision read-only from SQLite when native hydrate omits them', async t => {
    const dbPath = makeTempSqlite(t, [
        { id: 101, fileId: 10, chunkIndex: 2, sourceFile: 'notes/2026-12-08-demo.txt', diaryName: 'notes', checksum: 'sha-demo-101', text: 'chunk text' }
    ]);
    const service = createMemoryThreadBackend({
        kbm: {
            dbPath,
            executeNativeRiverQuery: async () => ({
                results: [{ chunkId: 101, score: 0.9, baseScore: 0.9, matchedTags: [], source: 'river' }],
                diagnostics: { degraded: false }
            }),
            hydrateChunksByIds: async () => ([
                { id: 101, fileId: 10, diaryName: 'notes', sourceFile: 'notes/2026-12-08-demo.txt', text: 'chunk text', vector: new Float32Array([1, 0]) }
            ])
        },
        getRagPlugin: () => ({
            getBatchEmbeddings: async () => [[1, 0]],
            _getBM25FileCandidates: async () => ({ files: [] })
        }),
        getJevClient: () => ({
            isConfigured: () => true,
            decide: async () => ({ answers: { include: { noul: 0.95 }, expand: { noul: 0.05 } } })
        }),
        policy: {
            'query:river': { default: { weak: 0.2, strong: 0.5 } },
            'chunk:river': { default: { weak: 0.2, strong: 0.5 } }
        },
        concurrency: 2
    });

    const result = await service.run({ query: 'demo', diaries: ['notes'], subqueries: [] });
    assert.equal(result.status, 'complete');
    assert.equal(result.chunks.length, 1);
    assert.equal(result.chunks[0].ordinal, 2);
    assert.equal(result.chunks[0].revision, 'sha-demo-101');
    assert.equal(result.chunks[0].recordedAt, '2026-12-08');
});

test('memoryThreadBackend fails closed when neither native hydrate nor SQLite provides valid metadata', async () => {
    const service = createMemoryThreadBackend({
        kbm: {
            dbPath: null,
            executeNativeRiverQuery: async () => ({
                results: [{ chunkId: 202, score: 0.9, baseScore: 0.9, matchedTags: [], source: 'river' }],
                diagnostics: { degraded: false }
            }),
            hydrateChunksByIds: async () => ([
                { id: 202, fileId: 20, diaryName: 'notes', sourceFile: 'notes/2026-12-08-missing.txt', text: 'missing', vector: new Float32Array([1, 0]) }
            ])
        },
        getRagPlugin: () => ({
            getBatchEmbeddings: async () => [[1, 0]],
            _getBM25FileCandidates: async () => ({ files: [] })
        }),
        getJevClient: () => ({
            isConfigured: () => true,
            decide: async () => ({ answers: { include: { noul: 0.95 }, expand: { noul: 0.05 } } })
        }),
        policy: {
            'query:river': { default: { weak: 0.2, strong: 0.5 } },
            'chunk:river': { default: { weak: 0.2, strong: 0.5 } }
        },
        concurrency: 2
    });

    await assert.rejects(
        () => service.run({ query: 'demo', diaries: ['notes'], subqueries: [] }),
        /MemoryThread requires the updated native chunk metadata/
    );
});
