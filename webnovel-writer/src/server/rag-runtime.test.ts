import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { RagRuntime } from './rag-runtime.js'

function embedding(values: number[]): Buffer {
  const buffer = Buffer.alloc(values.length * 4)
  values.forEach((value, index) => buffer.writeFloatLE(value, index * 4))
  return buffer
}

test('RAG runtime falls through priority models, recalls vectors, reranks and writes phase logs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'webnovel-rag-'))
  try {
    const dataDir = join(root, '.webnovel')
    await mkdir(dataDir)
    const database = new DatabaseSync(join(dataDir, 'vectors.db'))
    database.exec('CREATE TABLE vectors(chunk_id TEXT PRIMARY KEY,chapter INTEGER,scene_index INTEGER,content TEXT,embedding BLOB,parent_chunk_id TEXT,chunk_type TEXT,source_file TEXT,created_at TEXT)')
    const insert = database.prepare('INSERT INTO vectors VALUES(?,?,?,?,?,?,?,?,?)')
    insert.run('a', 1, 1, '苏晚找到失踪者的录音', embedding([1, 0]), null, 'scene', '正文/第1章.md', new Date().toISOString())
    insert.run('b', 2, 1, '雾港下了一场大雨', embedding([0, 1]), null, 'scene', '正文/第2章.md', new Date().toISOString())
    database.close()
    const requests: string[] = []
    const fetchImpl: typeof fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body || '{}'))
      requests.push(body.model)
      if (body.model === 'broken-embedding') return new Response('missing', { status: 404 })
      if (String(input).endsWith('/embeddings')) return new Response(JSON.stringify({ data: [{ embedding: [1, 0] }] }))
      return new Response(JSON.stringify({ results: [{ index: 0, relevance_score: 0.99 }] }))
    }
    const runtime = new RagRuntime(root, async () => ({
      embedding_provider: 'custom', embedding_base_url: 'https://example.test/v1', embedding_model: 'good-embedding', embedding_auto_enabled: true,
      embedding_model_priority: ['broken-embedding', 'good-embedding'], rerank_provider: 'custom', rerank_base_url: 'https://example.test/v1',
      rerank_model: 'good-rerank', rerank_auto_enabled: true, rerank_model_priority: ['good-rerank'],
    }), async () => 'secret', fetchImpl)
    const result = await runtime.search('谁找到了录音', 1)
    assert.equal(result.mode, 'hybrid')
    assert.equal(result.results[0]?.chunk_id, 'a')
    assert.deepEqual(requests, ['broken-embedding', 'good-embedding', 'good-rerank'])
    const logs = (await readFile(join(dataDir, 'rag-process-log.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.ok(logs.some(item => item.phase === 'embedding' && item.status === 'failed' && item.priority === 1))
    assert.ok(logs.some(item => item.phase === 'embedding' && item.status === 'success' && item.priority === 2))
    assert.ok(logs.some(item => item.phase === 'vector_recall'))
    assert.ok(logs.some(item => item.phase === 'rerank'))
    assert.ok(logs.some(item => item.phase === 'completed' && item.mode === 'hybrid'))
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('RAG runtime explains lexical degradation when vectors are unavailable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'webnovel-rag-fallback-'))
  try {
    await mkdir(join(root, '.webnovel'))
    const runtime = new RagRuntime(root, async () => ({}), async () => '', async () => { throw new Error('should not fetch') })
    const result = await runtime.search('主角', 5)
    assert.equal(result.mode, 'lexical_fallback')
    assert.match(String(result.degraded_reason), /vectors\.db/)
    const logs = await readFile(join(root, '.webnovel', 'rag-process-log.jsonl'), 'utf8')
    assert.match(logs, /query_received/)
    assert.match(logs, /lexical_fallback/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('RAG runtime rebuilds vectors from project markdown and persists index progress', async () => {
  const root = await mkdtemp(join(tmpdir(), 'webnovel-rag-index-'))
  try {
    const dataDir = join(root, '.webnovel')
    await mkdir(dataDir); await mkdir(join(root, '正文'))
    const chapterPath = join(root, '正文', '第0001章-开始.md')
    await import('node:fs/promises').then(fs => fs.writeFile(chapterPath, '# 开始\n\n主角在雾港找到一盘录音。'))
    const database = new DatabaseSync(join(dataDir, 'vectors.db'))
    database.exec('CREATE TABLE vectors(chunk_id TEXT PRIMARY KEY,chapter INTEGER,scene_index INTEGER,content TEXT,embedding BLOB,parent_chunk_id TEXT,chunk_type TEXT,source_file TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP); CREATE TABLE bm25_index(term TEXT,chunk_id TEXT,tf REAL); CREATE TABLE doc_stats(chunk_id TEXT,doc_length INTEGER)')
    database.close()
    const runtime = new RagRuntime(root, async () => ({ embedding_provider: 'custom', embedding_base_url: 'https://example.test/v1', embedding_model: 'embed', embedding_model_priority: ['embed'] }), async () => 'secret', async (_input, init) => {
      const body = JSON.parse(String(init?.body || '{}'))
      return new Response(JSON.stringify({ data: body.input.map((_value: string, index: number) => ({ index, embedding: [1, 0] })) }))
    })
    const result = await runtime.reindex()
    assert.equal(result.files, 1)
    assert.equal(result.chunks, 1)
    const indexed = new DatabaseSync(join(dataDir, 'vectors.db'), { readOnly: true })
    assert.equal((indexed.prepare('SELECT COUNT(*) AS count FROM vectors').get() as { count: number }).count, 1)
    indexed.close()
    await import('node:fs/promises').then(fs => fs.writeFile(chapterPath, '# 开始\n\n主角找到录音。\n\n录音中出现失踪者的声音。'))
    const incremental = await runtime.indexFile(chapterPath, 1)
    assert.equal(incremental.status, 'done')
    const logs = await readFile(join(dataDir, 'rag-process-log.jsonl'), 'utf8')
    assert.match(logs, /index_completed/)
    assert.match(logs, /incremental_index_completed/)
  } finally { await rm(root, { recursive: true, force: true }) }
})
