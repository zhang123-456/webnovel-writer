import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, readFile, readdir } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ragTestEndpoint } from './rag-test-client.js'

type Settings = Record<string, unknown>
type SecretName = 'embedding' | 'rerank'

export interface RagRuntimeResult extends Record<string, unknown> {
  query: string
  mode: 'hybrid' | 'vector' | 'lexical_fallback'
  results: Array<Record<string, unknown>>
  degraded_reason?: string
}

function priority(settings: Settings, target: SecretName): string[] {
  const configured = String(settings[`${target}_model`] || '').trim()
  const stored = settings[`${target}_model_priority`]
  const ordered = Array.isArray(stored) ? stored.map(String).map(item => item.trim()).filter(Boolean) : []
  return [...new Set([...ordered, configured].filter(Boolean))].slice(0, 20)
}

function decodeEmbedding(value: unknown): number[] {
  if (!(value instanceof Uint8Array) || value.byteLength % 4) return []
  const view = new DataView(value.buffer, value.byteOffset, value.byteLength)
  return Array.from({ length: value.byteLength / 4 }, (_, index) => view.getFloat32(index * 4, true))
}

function cosine(left: number[], right: number[]): number {
  if (!left.length || left.length !== right.length) return -1
  let dot = 0, leftNorm = 0, rightNorm = 0
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!, b = right[index]!
    dot += a * b; leftNorm += a * a; rightNorm += b * b
  }
  return leftNorm && rightNorm ? dot / Math.sqrt(leftNorm * rightNorm) : -1
}

export class RagRuntime {
  private readonly webnovelDir: string
  private readonly logPath: string

  constructor(
    private readonly projectRoot: string,
    private readonly getSettings: () => Promise<Settings>,
    private readonly getSecret: (name: SecretName) => Promise<string>,
    private readonly fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  ) {
    this.webnovelDir = join(projectRoot, '.webnovel')
    this.logPath = join(this.webnovelDir, 'rag-process-log.jsonl')
  }

  private async log(phase: string, status: string, detail: Record<string, unknown>): Promise<void> {
    await mkdir(this.webnovelDir, { recursive: true })
    await appendFile(this.logPath, `${JSON.stringify({ id: randomUUID(), phase, status, ...detail, created_at: new Date().toISOString() })}\n`, 'utf8')
  }

  private async embedding(query: string, settings: Settings): Promise<{ vector: number[]; model: string } | undefined> {
    const result = await this.embedBatch([query], settings)
    return result ? { vector: result.vectors[0] || [], model: result.model } : undefined
  }

  private async embedBatch(inputs: string[], settings: Settings): Promise<{ vectors: number[][]; model: string } | undefined> {
    const key = await this.getSecret('embedding')
    const automatic = settings.embedding_auto_enabled !== false
    const models = automatic ? priority(settings, 'embedding') : [String(settings.embedding_model || '')]
    if (!key) { await this.log('embedding', 'skipped', { detail: '缺少 Embedding API Key' }); return undefined }
    for (let index = 0; index < models.length; index += 1) {
      const model = models[index]!, startedAt = Date.now()
      try {
        const response = await this.fetchImpl(ragTestEndpoint('embedding', { provider: String(settings.embedding_provider || ''), baseUrl: String(settings.embedding_base_url || ''), model }), {
          method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ input: inputs, model, encoding_format: 'float' }), signal: AbortSignal.timeout(60_000),
        })
        const text = await response.text()
        if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 300)}`)
        const payload = JSON.parse(text) as { data?: Array<{ embedding?: number[]; index?: number }> }
        const vectors = [...(payload.data || [])].sort((left, right) => Number(left.index || 0) - Number(right.index || 0)).map(item => item.embedding || [])
        if (vectors.length !== inputs.length || vectors.some(vector => !vector.length)) throw new Error(`服务返回向量数量异常：${vectors.length}/${inputs.length}`)
        await this.log('embedding', 'success', { model, priority: index + 1, latency_ms: Date.now() - startedAt, dimensions: vectors[0]?.length || 0, batch_size: inputs.length })
        return { vectors, model }
      } catch (error) {
        await this.log('embedding', 'failed', { model, priority: index + 1, latency_ms: Date.now() - startedAt, detail: error instanceof Error ? error.message : String(error) })
      }
    }
    return undefined
  }

  async indexFile(path: string, chapter: number): Promise<Record<string, unknown>> {
    const startedAt = Date.now(), databasePath = join(this.webnovelDir, 'vectors.db')
    const source = relative(this.projectRoot, path).replaceAll('\\', '/')
    await this.log('incremental_index_started', 'running', { chapter, source_file: source, detail: `开始更新第 ${chapter} 章向量索引` })
    if (!existsSync(databasePath)) {
      await this.log('incremental_index_skipped', 'skipped', { chapter, source_file: source, detail: 'vectors.db 不存在' })
      return { status: 'skipped', reason: 'vectors.db_missing', chunks: 0 }
    }
    try {
      const content = (await readFile(path, 'utf8')).trim()
      const chunks = content.split(/\n{2,}/).map(item => item.trim()).filter(Boolean).reduce<string[]>((result, paragraph) => {
        if (!result.length || result[result.length - 1]!.length + paragraph.length > 1200) result.push(paragraph)
        else result[result.length - 1] += `\n\n${paragraph}`
        return result
      }, [])
      if (!chunks.length) throw new Error('章节正文为空')
      const settings = await this.getSettings(), embedded = await this.embedBatch(chunks, settings)
      if (!embedded) throw new Error('Embedding 优先级队列全部失败')
      const database = new DatabaseSync(databasePath)
      try {
        database.exec('BEGIN')
        database.prepare('DELETE FROM vectors WHERE source_file=?').run(source)
        const insert = database.prepare('INSERT INTO vectors(chunk_id,chapter,scene_index,content,embedding,parent_chunk_id,chunk_type,source_file) VALUES(?,?,?,?,?,?,?,?)')
        chunks.forEach((text, index) => {
          const vector = embedded.vectors[index]!, buffer = Buffer.alloc(vector.length * 4)
          vector.forEach((value, offset) => buffer.writeFloatLE(value, offset * 4))
          insert.run(createHash('sha256').update(`${source}:${index + 1}:${text}`).digest('hex'), chapter, index + 1, text, buffer, null, 'scene', source)
        })
        database.exec('COMMIT')
      } catch (error) { try { database.exec('ROLLBACK') } catch { /* ignore */ } throw error }
      finally { database.close() }
      await this.log('incremental_index_completed', 'success', { chapter, source_file: source, chunks: chunks.length, model: embedded.model, latency_ms: Date.now() - startedAt, detail: `第 ${chapter} 章向量索引已更新` })
      return { status: 'done', chunks: chunks.length, model: embedded.model }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      await this.log('incremental_index_failed', 'failed', { chapter, source_file: source, latency_ms: Date.now() - startedAt, detail })
      return { status: `failed:${detail.slice(0, 120)}`, chunks: 0 }
    }
  }

  async reindex(): Promise<Record<string, unknown>> {
    const startedAt = Date.now(), databasePath = join(this.webnovelDir, 'vectors.db')
    if (!existsSync(databasePath)) throw new Error('vectors.db 不存在，请先初始化 Vector DB')
    const files: string[] = []
    const visit = async (directory: string): Promise<void> => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (entry.isDirectory() && ['.webnovel', '.story-system', 'node_modules', '.git'].includes(entry.name)) continue
        const path = join(directory, entry.name)
        if (entry.isDirectory()) await visit(path)
        else if (/\.md$/i.test(entry.name)) files.push(path)
      }
    }
    await visit(this.projectRoot)
    const chunks: Array<{ id: string; content: string; source: string; chapter: number; scene: number }> = []
    for (const file of files) {
      const source = relative(this.projectRoot, file).replaceAll('\\', '/'), content = (await readFile(file, 'utf8')).trim()
      if (!content) continue
      const chapter = Number(source.match(/(?:第|chapter[_ -]?)(\d+)/i)?.[1] || 0)
      const paragraphs = content.split(/\n{2,}/).map(item => item.trim()).filter(Boolean)
      let current = '', scene = 0
      const push = () => { if (!current) return; scene += 1; chunks.push({ id: createHash('sha256').update(`${source}:${scene}:${current}`).digest('hex'), content: current, source, chapter, scene }); current = '' }
      for (const paragraph of paragraphs) {
        if (current && current.length + paragraph.length > 1200) push()
        current = current ? `${current}\n\n${paragraph}` : paragraph
        while (current.length > 1600) { const part = current.slice(0, 1200); current = current.slice(1000); scene += 1; chunks.push({ id: createHash('sha256').update(`${source}:${scene}:${part}`).digest('hex'), content: part, source, chapter, scene }) }
      }
      push()
    }
    await this.log('index_scan', 'success', { files: files.length, chunks: chunks.length })
    const settings = await this.getSettings(), embedded: Array<{ chunk: typeof chunks[number]; vector: number[] }> = []
    for (let offset = 0; offset < chunks.length; offset += 16) {
      const batch = chunks.slice(offset, offset + 16), result = await this.embedBatch(batch.map(item => item.content), settings)
      if (!result) throw new Error(`Embedding 队列全部失败，索引停在 ${offset}/${chunks.length}`)
      batch.forEach((chunk, index) => embedded.push({ chunk, vector: result.vectors[index]! }))
      await this.log('index_batch', 'success', { model: result.model, completed: embedded.length, total: chunks.length })
    }
    const database = new DatabaseSync(databasePath)
    try {
      database.exec('BEGIN; DELETE FROM vectors; DELETE FROM bm25_index; DELETE FROM doc_stats;')
      const insert = database.prepare('INSERT INTO vectors(chunk_id,chapter,scene_index,content,embedding,parent_chunk_id,chunk_type,source_file) VALUES(?,?,?,?,?,?,?,?)')
      for (const item of embedded) {
        const buffer = Buffer.alloc(item.vector.length * 4)
        item.vector.forEach((value, index) => buffer.writeFloatLE(value, index * 4))
        insert.run(item.chunk.id, item.chunk.chapter, item.chunk.scene, item.chunk.content, buffer, null, 'scene', item.chunk.source)
      }
      database.exec('COMMIT')
    } catch (error) { try { database.exec('ROLLBACK') } catch { /* ignore */ } throw error }
    finally { database.close() }
    await this.log('index_completed', 'success', { files: files.length, chunks: embedded.length, latency_ms: Date.now() - startedAt })
    return { ok: true, files: files.length, chunks: embedded.length, latency_ms: Date.now() - startedAt }
  }

  private async rerank(query: string, candidates: Array<Record<string, unknown>>, settings: Settings, limit: number): Promise<Array<Record<string, unknown>> | undefined> {
    const keyName = settings.rerank_uses_embedding_key ? 'embedding' : 'rerank'
    const key = await this.getSecret(keyName)
    const automatic = settings.rerank_auto_enabled !== false
    const models = automatic ? priority(settings, 'rerank') : [String(settings.rerank_model || '')]
    if (!key) { await this.log('rerank', 'skipped', { detail: '缺少 Rerank API Key，保留向量排序' }); return undefined }
    for (let index = 0; index < models.length; index += 1) {
      const model = models[index]!, startedAt = Date.now()
      try {
        const baseUrl = String(settings.rerank_base_url || ''), nativeDashscope = /dashscope\.aliyuncs\.com/i.test(baseUrl) && ['gte-rerank-v2', 'qwen3-vl-rerank'].includes(model.toLowerCase())
        const documents = candidates.map(item => String(item.content || ''))
        const body = nativeDashscope
          ? { model, input: { query, documents }, parameters: { return_documents: false, top_n: limit } }
          : { query, documents, model, top_n: limit, return_documents: false }
        const response = await this.fetchImpl(ragTestEndpoint('rerank', { provider: String(settings.rerank_provider || ''), baseUrl, model }), {
          method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
        })
        const text = await response.text()
        if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 300)}`)
        const payload = JSON.parse(text) as { results?: Array<{ index?: number; relevance_score?: number; score?: number }>; output?: { results?: Array<{ index?: number; relevance_score?: number; score?: number }> } }
        const rows = payload.results || payload.output?.results || []
        if (!rows.length) throw new Error('服务返回空排序')
        const result = rows.map(row => ({ ...candidates[Number(row.index || 0)], rerank_score: Number(row.relevance_score ?? row.score ?? 0) })).slice(0, limit)
        await this.log('rerank', 'success', { model, priority: index + 1, candidates: candidates.length, results: result.length, latency_ms: Date.now() - startedAt })
        return result
      } catch (error) {
        await this.log('rerank', 'failed', { model, priority: index + 1, latency_ms: Date.now() - startedAt, detail: error instanceof Error ? error.message : String(error) })
      }
    }
    return undefined
  }

  private async lexicalFallback(query: string, limit: number, reason: string): Promise<RagRuntimeResult> {
    const path = join(this.webnovelDir, 'index.db'), results: Array<Record<string, unknown>> = []
    if (existsSync(path)) {
      const database = new DatabaseSync(path, { readOnly: true })
      try {
        const pattern = `%${query.replaceAll('%', '\\%').replaceAll('_', '\\_')}%`
        for (const row of database.prepare("SELECT chapter,title,summary FROM chapters WHERE title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' ORDER BY chapter DESC LIMIT ?").all(pattern, pattern, limit) as Array<Record<string, unknown>>) results.push({ ...row, source: 'chapter_index' })
        for (const row of database.prepare("SELECT id,canonical_name,type,desc FROM entities WHERE canonical_name LIKE ? ESCAPE '\\' OR desc LIKE ? ESCAPE '\\' ORDER BY tier LIMIT ?").all(pattern, pattern, limit) as Array<Record<string, unknown>>) results.push({ ...row, source: 'entity_index' })
      } catch { /* incomplete index schema */ } finally { database.close() }
    }
    await this.log('completed', 'degraded', { query, mode: 'lexical_fallback', reason, results_count: results.length })
    return { query, mode: 'lexical_fallback', results: results.slice(0, limit), degraded_reason: reason }
  }

  async search(query: string, limit = 8, chapter?: number): Promise<RagRuntimeResult> {
    const startedAt = Date.now(), path = join(this.webnovelDir, 'vectors.db')
    await this.log('query_received', 'running', { query, limit, chapter })
    if (!existsSync(path)) return this.lexicalFallback(query, limit, 'vectors.db 不存在')
    const database = new DatabaseSync(path, { readOnly: true })
    let rows: Array<Record<string, unknown>> = []
    try {
      rows = database.prepare(`SELECT chunk_id,chapter,scene_index,content,embedding,parent_chunk_id,chunk_type,source_file FROM vectors${chapter ? ' WHERE chapter <= ?' : ''}`).all(...(chapter ? [chapter] : [])) as Array<Record<string, unknown>>
    } catch (error) { return this.lexicalFallback(query, limit, `向量库不可读：${error instanceof Error ? error.message : String(error)}`) }
    finally { database.close() }
    if (!rows.length) return this.lexicalFallback(query, limit, '向量库为空，尚未建立章节向量')
    const settings = await this.getSettings(), embedded = await this.embedding(query, settings)
    if (!embedded) return this.lexicalFallback(query, limit, 'Embedding 队列全部失败')
    const candidates = rows.map(row => ({ ...row, embedding: undefined, vector_score: cosine(embedded.vector, decodeEmbedding(row.embedding)) }))
      .filter(row => Number(row.vector_score) >= -0.5).sort((a, b) => Number(b.vector_score) - Number(a.vector_score)).slice(0, Math.max(limit * 3, 12))
    await this.log('vector_recall', 'success', { model: embedded.model, scanned: rows.length, candidates: candidates.length })
    const reranked = candidates.length ? await this.rerank(query, candidates, settings, limit) : undefined
    const results = (reranked || candidates).slice(0, limit)
    await this.log('completed', 'success', { query, mode: reranked ? 'hybrid' : 'vector', results_count: results.length, latency_ms: Date.now() - startedAt })
    return { query, mode: reranked ? 'hybrid' : 'vector', results }
  }
}
