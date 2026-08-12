import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, appendFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join, relative, resolve, sep } from 'node:path'
import cors from '@fastify/cors'
import sensible from '@fastify/sensible'
import staticPlugin from '@fastify/static'
import chokidar from 'chokidar'
import Fastify, { type FastifyInstance } from 'fastify'
import { AgentError } from '../agent/agent-errors.js'
import { registerAgentRoutes } from '../agent/agent-routes.js'
import { executeApproval } from '../agent/approval-executor.js'
import type { AgentBackend } from '../agent/pi-types.js'
import { PiSdkBackend } from '../agent/pi-sdk-backend.js'
import { PiSessionService } from '../agent/pi-session-service.js'
import { THINKING_LEVELS } from '../agent/pi-types.js'
import { useProject } from '../core/project-root.js'
import { all, one, openReadonly, type Row } from './database.js'
import { testRagConnection, type RagTestTarget } from './rag-test-client.js'
import { RagRuntime } from './rag-runtime.js'
import { inspectExistingProject, repairExistingProject } from './project-integrity-service.js'
import { ProjectSecretStore, type SecretName, type SecretStore } from './secret-store.js'
import { WriterStore } from './writer-store.js'
import { WriterWorkflowService } from './writer-workflow-service.js'
import { EMPTY_STYLE_PROFILE, normalizeStyleProfile } from './style-profile.js'
import { MemoryRuntime } from './memory-runtime.js'

const parsed = (value: unknown, fallback: unknown): unknown => {
  if (typeof value !== 'string') return value ?? fallback
  try { return JSON.parse(value) } catch { return fallback }
}

function agentMessageText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (!Array.isArray(value)) return ''
  return value.map(part => {
    if (typeof part === 'string') return part
    if (!part || typeof part !== 'object') return ''
    const item = part as { text?: unknown; content?: unknown }
    return typeof item.text === 'string' ? item.text : typeof item.content === 'string' ? item.content : ''
  }).join('').trim()
}

function lastAgentAssistantText(messages: unknown[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const item = messages[index] as { role?: unknown; content?: unknown } | undefined
    if (item?.role !== 'assistant') continue
    const content = agentMessageText(item.content)
    if (content) return content
  }
  return ''
}

function queryValue(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

function bounded(value: unknown, fallback = 100, max = 2000): number {
  const number = Number(value)
  return Number.isFinite(number) ? Math.max(1, Math.min(max, Math.floor(number))) : fallback
}

function enrich(rows: Row[]): Row[] {
  return rows.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, key.endsWith('_json') || ['characters', 'tags', 'projection_status'].includes(key) ? parsed(value, key === 'characters' || key === 'tags' ? [] : {}) : value])))
}

export interface AppOptions {
  projectRoot: string
  staticDir: string
  writer?: boolean
  agentBackend?: AgentBackend
  secretStore?: SecretStore
  fetchImpl?: typeof globalThis.fetch
}

export async function createApp(options: AppOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: true })
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: 32 * 1024 * 1024 }, (_request, body, done) => done(null, body))
  const projectRoot = resolve(options.projectRoot)
  const webnovelDir = join(projectRoot, '.webnovel')
  const dbPath = join(webnovelDir, 'index.db')
  const csrf = randomBytes(24).toString('base64url')
  const writer = options.writer === false ? undefined : new WriterStore(join(webnovelDir, 'writer.db'))
  const secretStore = writer ? options.secretStore || new ProjectSecretStore(join(webnovelDir, 'credentials.json')) : undefined
  if (writer && secretStore) {
    const legacy = writer.settings()
    const legacyKeys: Array<[string, SecretName]> = [['api_key', 'deepseek'], ['embedding_api_key', 'embedding'], ['rerank_api_key', 'rerank']]
    for (const [settingKey, secretName] of legacyKeys) {
      const value = typeof legacy[settingKey] === 'string' ? legacy[settingKey].trim() : ''
      if (value && !(await secretStore.get(secretName))) await secretStore.set(secretName, value)
    }
    writer.deleteSettings(legacyKeys.map(([settingKey]) => settingKey))
  }
  const agentBackend = writer ? options.agentBackend || new PiSdkBackend() : undefined
  const initialDeepSeekKey = secretStore ? await secretStore.get('deepseek') : ''
  if (initialDeepSeekKey) await agentBackend?.setApiKey?.('deepseek', initialDeepSeekKey)
  const ragRuntime = writer && secretStore ? new RagRuntime(projectRoot, async () => {
    const stored = writer.settings()
    return {
      embedding_provider: stored.embedding_provider || 'modelscope', embedding_base_url: stored.embedding_base_url || 'https://api-inference.modelscope.cn/v1', embedding_model: stored.embedding_model || 'Qwen/Qwen3-Embedding-8B',
      embedding_auto_enabled: stored.embedding_auto_enabled === undefined ? true : stored.embedding_auto_enabled, embedding_model_priority: stored.embedding_model_priority || [],
      rerank_provider: stored.rerank_provider || 'jina', rerank_base_url: stored.rerank_base_url || 'https://api.jina.ai/v1', rerank_model: stored.rerank_model || 'jina-reranker-v3',
      rerank_auto_enabled: stored.rerank_auto_enabled === undefined ? true : stored.rerank_auto_enabled, rerank_model_priority: stored.rerank_model_priority || [], rerank_uses_embedding_key: stored.rerank_uses_embedding_key,
    }
  }, name => secretStore.get(name), options.fetchImpl || globalThis.fetch) : undefined
  const memoryRuntime = writer ? new MemoryRuntime(projectRoot) : undefined
  const agent = writer && agentBackend ? new PiSessionService(projectRoot, writer, agentBackend, ragRuntime ? (query, limit, chapter) => ragRuntime.search(query, limit, chapter) : undefined, memoryRuntime ? (chapter, windowSize) => memoryRuntime.loadContext(chapter, windowSize) : undefined) : undefined
  const workflowService = writer && secretStore ? new WriterWorkflowService(projectRoot, writer, secretStore, options.fetchImpl || globalThis.fetch, agent) : undefined
  await app.register(sensible)
  await app.register(cors, { origin: [/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/], methods: ['GET', 'POST', 'PUT', 'DELETE'] })
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof AgentError) return reply.code(error.statusCode).send({ error: error.code, detail: error.message })
    const candidate = error && typeof error === 'object' ? error as { statusCode?: unknown; message?: unknown } : {}
    const status = typeof candidate.statusCode === 'number' ? candidate.statusCode : 500
    return reply.code(status).send({ detail: status >= 500 ? '服务内部错误' : String(candidate.message || '请求失败') })
  })

  const state = async (required = false): Promise<Record<string, unknown>> => {
    try { return JSON.parse(await readFile(join(webnovelDir, 'state.json'), 'utf8')) as Record<string, unknown> }
    catch { if (required) throw app.httpErrors.notFound('state.json 不存在'); return {} }
  }
  const db = () => {
    if (!existsSync(dbPath)) throw app.httpErrors.notFound('index.db 不存在')
    return openReadonly(dbPath)
  }

  const vectorDbPath = join(webnovelDir, 'vectors.db')
  const legacyVectorDbPath = join(webnovelDir, 'vector.db')
  const inspectVectorDb = async (): Promise<Record<string, unknown>> => {
    const result: Record<string, unknown> = {
      path: relative(projectRoot, vectorDbPath).replaceAll('\\', '/'),
      exists: existsSync(vectorDbPath), valid: false, record_count: 0, size_bytes: 0,
      schema_version: '', legacy_path: existsSync(legacyVectorDbPath) ? relative(projectRoot, legacyVectorDbPath).replaceAll('\\', '/') : '',
    }
    if (!existsSync(vectorDbPath)) {
      result.error = existsSync(legacyVectorDbPath) ? '检测到旧版 vector.db，尚未迁移到标准 vectors.db' : 'vectors.db 不存在，RAG 尚未初始化'
      result.solution = existsSync(legacyVectorDbPath) ? '点击修复可备份并迁移旧向量库' : '点击初始化可创建标准向量库；随后运行索引任务生成向量'
      return result
    }
    try {
      result.size_bytes = (await stat(vectorDbPath)).size
      const database = new DatabaseSync(vectorDbPath, { readOnly: true })
      try {
        const integrity = String((database.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined)?.quick_check || '')
        if (integrity !== 'ok') throw new Error(`SQLite 完整性检查失败：${integrity || 'unknown'}`)
        const table = database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='vectors'").get()
        if (!table) throw new Error('缺少 vectors 表')
        const columns = (database.prepare('PRAGMA table_info(vectors)').all() as Array<Record<string, unknown>>).map(row => String(row.name))
        const required = ['chunk_id', 'chapter', 'scene_index', 'content', 'embedding', 'parent_chunk_id', 'chunk_type', 'source_file', 'created_at']
        const missing = required.filter(column => !columns.includes(column))
        if (missing.length) throw new Error(`vectors 表缺少字段：${missing.join(', ')}`)
        result.record_count = Number((database.prepare('SELECT COUNT(*) AS count FROM vectors').get() as Record<string, unknown> | undefined)?.count || 0)
        result.schema_version = String((database.prepare("SELECT value FROM rag_schema_meta WHERE key='schema_version'").get() as Record<string, unknown> | undefined)?.value || 'legacy')
        result.valid = true
        result.error = ''
        result.solution = Number(result.record_count) > 0 ? '向量库结构正常' : '结构已就绪但没有向量；请运行小说初始化或重新索引'
      } finally { database.close() }
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error)
      result.solution = '点击修复；系统会先备份现有数据库，再补齐或重建标准结构'
    }
    return result
  }

  const ensureVectorSchema = (database: DatabaseSync): void => database.exec(`
    CREATE TABLE IF NOT EXISTS vectors (
      chunk_id TEXT PRIMARY KEY, chapter INTEGER, scene_index INTEGER, content TEXT, embedding BLOB,
      parent_chunk_id TEXT, chunk_type TEXT DEFAULT 'scene', source_file TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS bm25_index (term TEXT, chunk_id TEXT, tf REAL, PRIMARY KEY (term, chunk_id));
    CREATE TABLE IF NOT EXISTS doc_stats (chunk_id TEXT PRIMARY KEY, doc_length INTEGER);
    CREATE TABLE IF NOT EXISTS rag_schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);
    INSERT INTO rag_schema_meta (key, value, updated_at) VALUES ('schema_version', '2', CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=CURRENT_TIMESTAMP;
    CREATE INDEX IF NOT EXISTS idx_vectors_chapter ON vectors(chapter);
    CREATE INDEX IF NOT EXISTS idx_vectors_parent ON vectors(parent_chunk_id);
    CREATE INDEX IF NOT EXISTS idx_vectors_type ON vectors(chunk_type);
    CREATE INDEX IF NOT EXISTS idx_bm25_term ON bm25_index(term);
  `)

  const manuscriptRows = async (): Promise<Array<{ chapter: number; title: string; location: string }>> => {
    const root = join(projectRoot, '正文')
    if (!existsSync(root)) return []
    const result: Array<{ chapter: number; title: string; location: string }> = []
    const visit = async (directory: string): Promise<void> => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name)
        if (entry.isDirectory()) await visit(path)
        else {
          const match = /^第0*(\d+)章(?:[-_ ](.*?))?\.(?:md|txt|markdown)$/i.exec(entry.name)
          if (!match) continue
          result.push({
            chapter: Number(match[1]),
            title: String(match[2] || `第${Number(match[1])}章`),
            location: relative(projectRoot, path).replaceAll('\\', '/'),
          })
        }
      }
    }
    await visit(root)
    return result.sort((left, right) => left.chapter - right.chapter)
  }

  const chapterSource = async (chapter: number): Promise<{ content: string; location: string } | undefined> => {
    let location = ''
    if (existsSync(dbPath)) {
      const database = openReadonly(dbPath)
      try { location = String(one(database, 'SELECT location FROM chapters WHERE chapter=?', chapter)?.location || '') }
      finally { database.close() }
    }
    if (!location) location = (await manuscriptRows()).find(item => item.chapter === chapter)?.location || ''
    if (!location) return undefined
    const target = resolve(projectRoot, location)
    if (target !== projectRoot && !target.startsWith(`${projectRoot}${sep}`)) throw app.httpErrors.badRequest('章节正文路径越界')
    if (!existsSync(target)) return undefined
    return { content: await readFile(target, 'utf8'), location: relative(projectRoot, target).replaceAll('\\', '/') }
  }

  app.get('/api/project/info', () => state(true))
  app.get('/api/health', () => ({
    ok: true,
    runtime: 'typescript',
    project_root: projectRoot,
    services: {
      dashboard: 'up',
      writer_api: options.writer === false ? 'disabled' : 'up',
      agent_sessions: agent ? 'up' : 'disabled',
      agent_events: agent ? 'up' : 'disabled',
      sse: 'up',
      file_watcher: 'up',
    },
    checked_at: new Date().toISOString(),
  }))
  app.get('/api/story-runtime/health', async () => {
    const payload = await state()
    const commits = join(webnovelDir, 'commits')
    const files = existsSync(commits) ? await readdir(commits) : []
    return { mainline_ready: files.length > 0, latest_commit_status: files.length ? 'committed' : 'missing', fallback_sources: files.length ? [] : ['state'], progress: payload.progress || {} }
  })

  app.get('/api/entities', request => {
    const q = request.query as Record<string, unknown>, database = db()
    try {
      const clauses: string[] = [], params: unknown[] = []
      if (queryValue(q.type)) { clauses.push('type=?'); params.push(q.type) }
      if (q.include_archived !== 'true') {
        const columns = new Set((database.prepare('PRAGMA table_info(entities)').all() as Array<{ name: string }>).map(column => column.name))
        if (columns.has('is_archived')) clauses.push('COALESCE(is_archived,0)=0')
        else if (columns.has('status')) clauses.push("COALESCE(status,'active') != 'archived'")
      }
      return enrich(all(database, `SELECT * FROM entities${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''} ORDER BY COALESCE(tier,99),canonical_name`, ...params))
    } finally { database.close() }
  })
  app.get('/api/entities/:id', request => { const database = db(); try { return one(database, 'SELECT * FROM entities WHERE id=?', (request.params as {id:string}).id) || app.httpErrors.notFound('实体不存在') } finally { database.close() } })

  const listRoute = (path: string, table: string, order: string, filters: Record<string, string> = {}) => app.get(path, request => {
    const q = request.query as Record<string, unknown>, clauses: string[] = [], params: unknown[] = []
    for (const [queryKey, column] of Object.entries(filters)) if (queryValue(q[queryKey])) { clauses.push(`${column}=?`); params.push(q[queryKey]) }
    const database = db()
    try { return enrich(all(database, `SELECT * FROM ${table}${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''} ORDER BY ${order} LIMIT ?`, ...params, bounded(q.limit))) }
    finally { database.close() }
  })
  listRoute('/api/relationships', 'relationships', 'chapter DESC', { entity: 'from_entity' })
  listRoute('/api/relationship-events', 'relationship_events', 'chapter DESC', { entity: 'from_entity' })
  listRoute('/api/scenes', 'scenes', 'chapter ASC, scene_index ASC', { chapter: 'chapter' })
  listRoute('/api/reading-power', 'chapter_reading_power', 'chapter DESC')
  listRoute('/api/review-metrics', 'review_metrics', 'end_chapter DESC')
  listRoute('/api/state-changes', 'state_changes', 'chapter DESC', { entity: 'entity_id' })
  listRoute('/api/aliases', 'aliases', 'entity_id', { entity: 'entity_id' })
  listRoute('/api/overrides', 'override_contracts', 'chapter DESC', { status: 'status' })
  listRoute('/api/debts', 'chase_debt', 'updated_at DESC', { status: 'status' })
  listRoute('/api/debt-events', 'debt_events', 'chapter DESC, id DESC', { debt_id: 'debt_id' })
  listRoute('/api/invalid-facts', 'invalid_facts', 'marked_at DESC', { status: 'status' })
  listRoute('/api/rag-queries', 'rag_query_log', 'created_at DESC', { query_type: 'query_type' })
  listRoute('/api/tool-stats', 'tool_call_stats', 'created_at DESC', { tool_name: 'tool_name' })
  listRoute('/api/checklist-scores', 'writing_checklist_scores', 'chapter DESC')
  listRoute('/api/story-events', 'story_events', 'chapter DESC, created_at DESC', { event_type: 'event_type' })

  app.get('/api/chapters', () => { const database = db(); try { return enrich(all(database, 'SELECT * FROM chapters ORDER BY chapter ASC')) } finally { database.close() } })
  app.get('/api/stats/chapter-trend', async request => {
    const q = request.query as Record<string, unknown>, database = db()
    try {
      const rows = enrich(all(database, 'SELECT chapter,title,location,word_count,characters,summary FROM chapters ORDER BY chapter ASC'))
      let readingRows: Row[] = []
      try { readingRows = enrich(all(database, 'SELECT * FROM chapter_reading_power')) } catch { /* optional projection */ }
      const readingByChapter = new Map(readingRows.map(item => [Number(item.chapter), item]))
      const storyState = await state(), tracker = storyState.strand_tracker && typeof storyState.strand_tracker === 'object' ? storyState.strand_tracker as Record<string, unknown> : {}
      const strandByChapter = new Map((Array.isArray(tracker.history) ? tracker.history : []).map(item => [Number((item as Record<string, unknown>).chapter), String((item as Record<string, unknown>).dominant || '')]))
      const hookValues: Record<string, number> = { weak: 1, medium: 3, strong: 5 }
      const projected = rows.map(row => {
        const reading = readingByChapter.get(Number(row.chapter)) || {}, hookStrength = String(reading.hook_strength || '')
        return { ...row, ...reading, hook_strength_value: hookValues[hookStrength.toLowerCase()] || Number(reading.total_score || 0), strand: strandByChapter.get(Number(row.chapter)) || '', is_transition: Boolean(reading.is_transition) }
      })
      const total = Number(one(database, 'SELECT COUNT(*) AS count FROM chapters')?.count || 0)
      const offset = Math.max(0, Number(q.offset || 0)), limit = bounded(q.limit, 50, 500)
      return { items: projected.slice(offset, offset + limit), total, offset, limit }
    } finally { database.close() }
  })

  app.get('/api/commits', async request => {
    const directory = join(webnovelDir, 'commits'); if (!existsSync(directory)) return { items: [], total: 0 }
    const files = (await readdir(directory)).filter(file => file.endsWith('.json')).sort().reverse()
    const items = await Promise.all(files.slice(0, bounded((request.query as Record<string, unknown>).limit, 20, 200)).map(async file => parsed(await readFile(join(directory, file), 'utf8'), {})))
    return { items, total: files.length }
  })
  app.get('/api/contracts/summary', async () => ({ chapter: (await state()).progress && ((await state()).progress as Record<string, unknown>).current_chapter, counts: {}, current_contracts: {} }))
  app.get('/api/env-status', async () => {
    const settings = writer?.settings() || {}
    const embeddingKey = secretStore ? await secretStore.get('embedding') : ''
    const rerankKey = settings.rerank_uses_embedding_key ? embeddingKey : secretStore ? await secretStore.get('rerank') : ''
    const vectorDb = await inspectVectorDb()
    return {
      embed: { api_key_present: Boolean(embeddingKey), provider: settings.embedding_provider, base_url: settings.embedding_base_url, model: settings.embedding_model },
      rerank: { api_key_present: Boolean(rerankKey), provider: settings.rerank_provider, base_url: settings.rerank_base_url, model: settings.rerank_model },
      vector_db: vectorDb, rag_mode: vectorDb.valid && Number(vectorDb.record_count) > 0 ? 'hybrid_auto' : 'lexical_fallback',
    }
  })
  app.get('/api/env-status/probe', async () => {
    const vectorDb = await inspectVectorDb()
    const settings = writer?.settings() || {}
    const embeddingKey = secretStore ? await secretStore.get('embedding') : ''
    const rerankKey = settings.rerank_uses_embedding_key ? embeddingKey : secretStore ? await secretStore.get('rerank') : ''
    const checks = [
      { name: 'embed', ok: Boolean(embeddingKey), status: embeddingKey ? 'ok' : 'error', detail: embeddingKey ? 'Embedding 凭据已配置' : '缺少 Embedding API Key' },
      { name: 'rerank', ok: Boolean(rerankKey), status: rerankKey ? 'ok' : 'error', detail: rerankKey ? 'Rerank 凭据已配置' : '缺少 Rerank API Key' },
      { name: 'vector_db', ok: Boolean(vectorDb.valid), status: vectorDb.valid ? 'ok' : 'error', detail: vectorDb.error || vectorDb.solution },
    ]
    return { ok: checks.every(check => check.ok), checked_at: new Date().toISOString(), checks, vector_db: vectorDb }
  })
  app.get('/api/story-events/health', () => ({ ok: true }))

  async function tree(directory: string): Promise<unknown[]> {
    const entries = await readdir(directory, { withFileTypes: true })
    return Promise.all(entries.filter(item => !item.name.startsWith('.')).map(async item => ({ name: item.name, path: relative(projectRoot, join(directory, item.name)).replaceAll(sep, '/'), type: item.isDirectory() ? 'directory' : 'file', ...(item.isDirectory() ? { children: await tree(join(directory, item.name)) } : {}) })))
  }
  app.get('/api/files/tree', async () => ({ items: await tree(projectRoot) }))
  app.get('/api/files/read', async request => {
    const requested = queryValue((request.query as Record<string, unknown>).path) || ''
    const target = resolve(projectRoot, requested)
    if (target !== projectRoot && !target.startsWith(`${projectRoot}${sep}`)) throw app.httpErrors.forbidden('路径越界')
    const info = await stat(target); if (!info.isFile() || info.size > 2_000_000) throw app.httpErrors.badRequest('文件不可读取')
    const content = await readFile(target, 'utf8')
    return { path: requested, content, content_hash: createHash('sha256').update(content).digest('hex') }
  })
  app.get('/api/system/rag-process-logs', async request => {
    const limit = bounded((request.query as Record<string, unknown>).limit, 100, 500)
    const runtimePath = join(webnovelDir, 'rag-process-log.jsonl')
    const runtimeLogs: Array<Record<string, unknown>> = []
    if (existsSync(runtimePath)) {
      const lines = (await readFile(runtimePath, 'utf8')).split(/\r?\n/).filter(Boolean).slice(-limit).reverse()
      for (const line of lines) try { runtimeLogs.push(JSON.parse(line) as Record<string, unknown>) } catch { /* skip malformed historical line */ }
    }
    let queryLogs: Row[] = []
    if (existsSync(dbPath)) {
      const database = openReadonly(dbPath)
      try { queryLogs = all(database, 'SELECT * FROM rag_query_log ORDER BY created_at DESC, id DESC LIMIT ?', limit) } catch { queryLogs = [] } finally { database.close() }
    }
    return { runtime_logs: runtimeLogs, query_logs: enrich(queryLogs), total: runtimeLogs.length + queryLogs.length }
  })
  app.get('/api/system/memory-processes', async request => {
    const limit = bounded((request.query as Record<string, unknown>).limit, 100, 500)
    const memoryDirectory = join(webnovelDir, 'memory'), commitDirectory = join(projectRoot, '.story-system', 'commits')
    const files = existsSync(memoryDirectory) ? (await readdir(memoryDirectory)).filter(file => /^ch\d+\.json$/i.test(file)).sort().reverse().slice(0, limit) : []
    const items = await Promise.all(files.map(async file => {
      const memoryPath = join(memoryDirectory, file), memory = parsed(await readFile(memoryPath, 'utf8'), {}) as Record<string, unknown>
      const chapter = Number(memory.chapter || file.match(/\d+/)?.[0] || 0)
      const commitPath = join(commitDirectory, `chapter_${String(chapter).padStart(3, '0')}.commit.json`)
      const commit = existsSync(commitPath) ? parsed(await readFile(commitPath, 'utf8'), {}) as Record<string, any> : {}
      const projection = commit.projection_status || {}
      const info = await stat(memoryPath)
      const counts = Object.fromEntries(['state_deltas', 'entity_deltas', 'entities_appeared', 'scenes'].map(key => [key, Array.isArray(memory[key]) ? memory[key].length : 0]))
      return {
        chapter, memory_file: relative(projectRoot, memoryPath).replaceAll('\\', '/'), commit_file: existsSync(commitPath) ? relative(projectRoot, commitPath).replaceAll('\\', '/') : '',
        updated_at: info.mtime.toISOString(), commit_status: commit.meta?.status || 'memory_only', projection_status: projection,
        dominant_strand: String(memory.dominant_strand || ''), chapter_meta: memory.chapter_meta || {}, counts,
        stages: [
          { stage: '状态增量抽取', status: 'done', detail: `${counts.state_deltas} 条` },
          { stage: '实体与关系抽取', status: 'done', detail: `${counts.entity_deltas} 条变更，${counts.entities_appeared} 个出场实体` },
          { stage: '场景记忆生成', status: projection.memory || 'done', detail: `${counts.scenes} 个场景` },
          { stage: '状态投影', status: projection.state || 'unknown', detail: 'state.json' },
          { stage: '伏笔投影', status: projection.foreshadowing || 'unknown', detail: 'plot_threads.foreshadowing' },
          { stage: '节奏投影', status: projection.pacing || 'unknown', detail: 'chapter_reading_power / strand_tracker' },
          { stage: '索引投影', status: projection.index || 'unknown', detail: 'index.db' },
          { stage: '摘要投影', status: projection.summary || 'unknown', detail: 'summaries' },
          { stage: '向量投影', status: projection.vector || 'unknown', detail: 'vector store' },
        ],
      }
    }))
    const logs = memoryRuntime ? await memoryRuntime.recentLogs(limit) : []
    return { items, logs, total: items.length, log_total: logs.length }
  })

  if (writer) {
    app.get('/api/writer/capabilities', () => ({ enabled: true, csrf_token: csrf, project_root: projectRoot, workspace_root: dirname(projectRoot), orchestration: 'pi-agent', agent_sessions: true, workflow_session_links: true }))
    app.post('/api/system/vector-db/repair', async (request, reply) => {
      if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid')
      await mkdir(webnovelDir, { recursive: true })
      const before = await inspectVectorDb()
      const backupDir = join(webnovelDir, 'backups')
      let backupPath = ''
      try {
        if (!existsSync(vectorDbPath) && existsSync(legacyVectorDbPath)) await copyFile(legacyVectorDbPath, vectorDbPath)
        if (existsSync(vectorDbPath)) {
          await mkdir(backupDir, { recursive: true })
          backupPath = join(backupDir, `vectors.db.repair.${new Date().toISOString().replace(/[:.]/g, '-')}.bak`)
          await copyFile(vectorDbPath, backupPath)
          if (/not a database|malformed|file is encrypted/i.test(String(before.error || ''))) await writeFile(vectorDbPath, Buffer.alloc(0))
        }
        let database: DatabaseSync
        try { database = new DatabaseSync(vectorDbPath) }
        catch {
          if (!backupPath && existsSync(vectorDbPath)) {
            await mkdir(backupDir, { recursive: true })
            backupPath = join(backupDir, `vectors.db.corrupt.${Date.now()}.bak`)
            await copyFile(vectorDbPath, backupPath)
          }
          await writeFile(vectorDbPath, Buffer.alloc(0))
          database = new DatabaseSync(vectorDbPath)
        }
        try {
          const columns = (() => { try { return (database.prepare('PRAGMA table_info(vectors)').all() as Array<Record<string, unknown>>).map(row => String(row.name)) } catch { return [] } })()
          const required = ['chunk_id', 'chapter', 'scene_index', 'content', 'embedding', 'parent_chunk_id', 'chunk_type', 'source_file', 'created_at']
          if (columns.length && required.some(column => !columns.includes(column))) {
            database.exec('ALTER TABLE vectors RENAME TO vectors_legacy_repair')
            ensureVectorSchema(database)
            const common = required.filter(column => columns.includes(column))
            if (common.length) database.exec(`INSERT OR REPLACE INTO vectors (${common.join(',')}) SELECT ${common.join(',')} FROM vectors_legacy_repair`)
          } else ensureVectorSchema(database)
        } finally { database.close() }
        const result = await inspectVectorDb()
        return { ok: Boolean(result.valid), before, vector_db: result, backup_path: backupPath ? relative(projectRoot, backupPath).replaceAll('\\', '/') : '' }
      } catch (error) {
        return reply.code(500).send({ detail: `Vector DB 修复失败：${error instanceof Error ? error.message : String(error)}`, backup_path: backupPath })
      }
    })
    app.post('/api/system/rag/search', async request => {
      if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid')
      const body = request.body as Record<string, unknown>, query = String(body.query || '').trim()
      if (!query || query.length > 200) throw app.httpErrors.badRequest('检索词不能为空且不能超过 200 字')
      return ragRuntime!.search(query, bounded(body.limit, 8, 20), body.chapter === undefined ? undefined : Number(body.chapter))
    })
    app.post('/api/system/rag/reindex', async (request, reply) => {
      if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid')
      try { return await ragRuntime!.reindex() }
      catch (error) { return reply.code(502).send({ detail: `RAG 重建索引失败：${error instanceof Error ? error.message : String(error)}` }) }
    })
    const characterJobPath = join(webnovelDir, 'character-rebuild-job.json')
    const readCharacterJob = async (): Promise<Record<string, any>> => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try { return JSON.parse(await readFile(characterJobPath, 'utf8')) as Record<string, any> }
        catch { if (attempt < 2) await new Promise(resolveRetry => setTimeout(resolveRetry, 5)) }
      }
      return { status: 'idle', progress: 0, stage: '尚未运行', logs: [], result: {}, error: '' }
    }
    app.get('/api/system/characters/rebuild/status', readCharacterJob)
    app.post('/api/system/characters/rebuild', async (request, reply) => {
      if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid')
      const current = await readCharacterJob()
      if (current.status === 'running') return reply.code(202).send(current)
      if (!existsSync(dbPath)) return reply.code(400).send({ detail: 'index.db 不存在，请先初始化小说项目' })
      const now = new Date().toISOString()
      let job: Record<string, any> = { id: randomBytes(12).toString('hex'), status: 'running', progress: 2, stage: '准备分析', logs: [], result: {}, error: '', created_at: now, updated_at: now }
      let jobWriteTail = Promise.resolve()
      const update = async (stage: string, progress: number, detail: string, status = 'running', extra: Record<string, unknown> = {}): Promise<void> => {
        const at = new Date().toISOString()
        job = { ...job, ...extra, status, progress, stage, updated_at: at, logs: [...(job.logs || []), { at, stage, status, detail }].slice(-100) }
        const snapshot = `${JSON.stringify(job, null, 2)}\n`
        jobWriteTail = jobWriteTail.then(async () => {
          await writeFile(characterJobPath, snapshot, 'utf8')
        })
        await jobWriteTail
      }
      await update('准备分析', 2, '后台任务已创建，页面切换不会中断')
      void (async () => {
        try {
          const sourceFiles: string[] = []
          await update('扫描项目文档', 8, '正在扫描设定集、大纲和正文中的 Markdown 文件')
          for (const directoryName of ['设定集', '大纲', '正文']) {
            const directory = join(projectRoot, directoryName)
            if (!existsSync(directory)) continue
            const visit = async (currentDirectory: string): Promise<void> => {
              for (const entry of await readdir(currentDirectory, { withFileTypes: true })) {
                const path = join(currentDirectory, entry.name)
                if (entry.isDirectory()) await visit(path)
                else if (/\.md$/i.test(entry.name)) sourceFiles.push(path)
              }
            }
            await visit(directory)
          }
          if (!sourceFiles.length) throw new Error('设定集、大纲和正文中没有可分析的 Markdown 文件')
          await update('读取项目资料', 18, `已发现 ${sourceFiles.length} 个 Markdown 文件`)
          const parts: string[] = []
          let sourceLength = 0
          for (const path of sourceFiles) {
            const content = await readFile(path, 'utf8'), remaining = 90_000 - sourceLength
            if (remaining <= 0) break
            const value = `\n\n## 文件：${relative(projectRoot, path).replaceAll('\\', '/')}\n${content.slice(0, remaining)}`
            parts.push(value); sourceLength += value.length
          }
          const settings = writer.settings()
          const preferredProvider = String(settings.agent_model_provider || '')
          const preferredModel = String(settings.agent_model_id || '')
          const preferredThinking = THINKING_LEVELS.includes(settings.agent_thinking_level as typeof THINKING_LEVELS[number])
            ? settings.agent_thinking_level as typeof THINKING_LEVELS[number] : 'medium'
          const existingSession = agent!.list(200).find(item => item.title === '角色图鉴')
          const session = existingSession ? await agent!.get(existingSession.id) : await agent!.create({
            mode: 'agent', title: '角色图鉴', thinkingLevel: preferredThinking,
            ...(preferredProvider && preferredModel ? { model: { provider: preferredProvider, modelId: preferredModel } } : {}),
          })
          await update('Agent 角色抽取', 28, `已复用 Pi Agent 会话 ${session.id.slice(0, 8)}，输入 ${sourceLength} 字符`, 'running', { agent_session_id: session.id })
          let runStarted = false, thinkingLogged = false
          const terminal = new Promise<void>((resolveRun, rejectRun) => {
            const unsubscribe = agent!.subscribe(session.id, event => {
              if (event.type === 'run.started') { runStarted = true; void update('Agent 分析中', 36, 'Pi Agent 已开始分析角色、别名与人物关系') }
              if (runStarted && event.type === 'thinking.delta' && !thinkingLogged) { thinkingLogged = true; void update('Agent 思考', 44, 'Pi Agent 正在推理并整理结构化角色资料') }
              if (runStarted && event.type === 'tool.started') void update('Agent 工具调用', 52, `正在调用 ${String(event.data.tool_name || 'story tool')}`)
              if (runStarted && event.type === 'run.completed') { unsubscribe(); resolveRun() }
              if (runStarted && event.type === 'run.failed') { unsubscribe(); rejectRun(new Error(String(event.data.error || 'Pi Agent 角色分析失败'))) }
            })
          })
          const prompt = `WEBNOVEL_CHARACTER_ATLAS_ANALYSIS\n这是角色图鉴重建任务。根据下列项目文档抽取角色、别名和关系。不要调用任何写入工具，最终只输出严格 JSON：{"entities":[{"id":"稳定的小写英文或拼音ID","type":"角色|势力|地点|物品|招式","canonical_name":"名称","tier":"核心|重要|支线|装饰","desc":"简洁描述","current":{},"aliases":[],"first_appearance":0,"last_appearance":0,"is_protagonist":false}],"relationships":[{"from_entity":"实体ID","to_entity":"实体ID","type":"关系类型","description":"关系说明","chapter":0}]}。必须抽取所有有名称的主要角色；关系两端必须存在于 entities；不要臆造原文不存在的人物。\n\n${parts.join('')}`
          await agent!.prompt(session.id, prompt)
          await terminal
          const finalSession = await agent!.get(session.id)
          const text = lastAgentAssistantText(finalSession.messages)
          await update('解析角色结果', 68, '模型响应完成，正在校验实体和关系')
          const raw = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
          if (!raw) throw new Error('Pi Agent 返回了空角色分析结果')
          const payload = JSON.parse(raw) as { entities?: Array<Record<string, unknown>>; relationships?: Array<Record<string, unknown>> }
          const entities = (payload.entities || []).filter(item => String(item.id || '').trim() && String(item.canonical_name || '').trim())
          if (!entities.length) throw new Error('没有从项目文档中识别到角色，请检查设定集或正文内容')
          const ids = new Set(entities.map(item => String(item.id).trim()))
          const relationships = (payload.relationships || []).filter(item => ids.has(String(item.from_entity || '')) && ids.has(String(item.to_entity || '')))
          const backupDir = join(webnovelDir, 'backups'); await mkdir(backupDir, { recursive: true })
          const backupPath = join(backupDir, `index.db.characters.${new Date().toISOString().replace(/[:.]/g, '-')}.bak`)
          await update('备份角色索引', 78, `写入前备份 index.db：${relative(projectRoot, backupPath).replaceAll('\\', '/')}`)
          await copyFile(dbPath, backupPath)
          await update('写入角色图鉴', 86, `正在写入 ${entities.length} 个实体和 ${relationships.length} 条关系`)
          const database = new DatabaseSync(dbPath)
          try {
            const entityColumns = new Set((database.prepare('PRAGMA table_info(entities)').all() as Array<{ name: string }>).map(column => column.name))
            if (!entityColumns.has('is_archived')) database.exec('ALTER TABLE entities ADD COLUMN is_archived INTEGER NOT NULL DEFAULT 0')
            database.exec('BEGIN; DELETE FROM relationship_events; DELETE FROM relationships; DELETE FROM aliases; DELETE FROM state_changes; DELETE FROM entities;')
            const insertEntity = database.prepare('INSERT INTO entities(id,type,canonical_name,tier,desc,current_json,first_appearance,last_appearance,is_protagonist,is_archived) VALUES(?,?,?,?,?,?,?,?,?,0)')
            const insertAlias = database.prepare('INSERT OR IGNORE INTO aliases(alias,entity_id,entity_type) VALUES(?,?,?)')
            for (const entity of entities) {
              const id = String(entity.id).trim(), type = String(entity.type || '角色'), name = String(entity.canonical_name).trim()
              insertEntity.run(id, type, name, String(entity.tier || '装饰'), String(entity.desc || ''), JSON.stringify(entity.current || {}), Number(entity.first_appearance || 0), Number(entity.last_appearance || entity.first_appearance || 0), entity.is_protagonist ? 1 : 0)
              insertAlias.run(name, id, type)
              for (const alias of Array.isArray(entity.aliases) ? entity.aliases : []) if (String(alias).trim()) insertAlias.run(String(alias).trim(), id, type)
            }
            const insertRelationship = database.prepare('INSERT INTO relationships(from_entity,to_entity,type,description,chapter) VALUES(?,?,?,?,?)')
            for (const relation of relationships) insertRelationship.run(String(relation.from_entity), String(relation.to_entity), String(relation.type || '关联'), String(relation.description || ''), Number(relation.chapter || 0))
            database.exec('COMMIT')
          } catch (error) { try { database.exec('ROLLBACK') } catch { /* ignore */ } throw error }
          finally { database.close() }
          const result = { entities: entities.length, characters: entities.filter(item => String(item.type || '角色') === '角色').length, relationships: relationships.length, files: sourceFiles.length, backup_path: relative(projectRoot, backupPath).replaceAll('\\', '/'), agent_session_id: session.id, agent_model: `${finalSession.model_provider}/${finalSession.model_id}` }
          await update('分析完成', 100, `${result.characters} 个角色，${result.relationships} 条关系`, 'completed', { result })
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          await update('分析失败', Number(job.progress || 0), detail, 'failed', { error: detail })
        }
      })()
      return reply.code(202).send(job)
    })
    app.put('/api/writer/files', async request => {
      if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid')
      const body = request.body as Record<string, unknown>
      const requested = String(body.path || '').trim().replaceAll('\\', '/')
      if (!requested || !/\.(?:md|markdown|txt|json|ya?ml)$/i.test(requested)) throw app.httpErrors.badRequest('只支持编辑 Markdown、TXT、JSON 或 YAML 文档')
      const target = resolve(projectRoot, requested)
      if (target === projectRoot || !target.startsWith(`${projectRoot}${sep}`) || requested.split('/').some(part => part.startsWith('.'))) throw app.httpErrors.forbidden('文件路径越界或属于系统保留目录')
      const info = await stat(target).catch(() => undefined)
      if (!info?.isFile() || info.size > 2_000_000) throw app.httpErrors.badRequest('文件不存在或超过 2 MB')
      const current = await readFile(target, 'utf8')
      const currentHash = createHash('sha256').update(current).digest('hex')
      if (body.base_hash && String(body.base_hash) !== currentHash) throw app.httpErrors.conflict('文件已被其他任务修改，请重新载入后再保存')
      const content = String(body.content ?? '')
      if (Buffer.byteLength(content, 'utf8') > 2_000_000) throw app.httpErrors.badRequest('文件内容不能超过 2 MB')
      await writeFile(target, content, 'utf8')
      return { path: requested, content_hash: createHash('sha256').update(content).digest('hex'), saved: true }
    })
    const writerSettings = async () => {
      const stored = writer.settings()
      const modelPriority = (target: 'embedding' | 'rerank', fallback: string): string[] => {
        const value = stored[`${target}_model_priority`]
        const values = Array.isArray(value) ? value : []
        return [...new Set([...values.map(String), fallback].map(item => item.trim()).filter(Boolean))].slice(0, 20)
      }
      const embeddingModel = String(stored.embedding_model || 'Qwen/Qwen3-Embedding-8B')
      const rerankModel = String(stored.rerank_model || 'jina-reranker-v3')
      return {
        base_url: stored.base_url || 'https://api.deepseek.com',
        fast_model: stored.fast_model || 'deepseek-v4-flash',
        deep_model: stored.deep_model || 'deepseek-v4-pro',
        deep_model_thinking_enabled: stored.deep_model_thinking_enabled === undefined ? true : Boolean(stored.deep_model_thinking_enabled),
        timeout_seconds: stored.timeout_seconds || 180,
        embedding_provider: stored.embedding_provider || 'modelscope',
        embedding_base_url: stored.embedding_base_url || 'https://api-inference.modelscope.cn/v1',
        embedding_model: embeddingModel,
        embedding_auto_enabled: stored.embedding_auto_enabled === undefined ? true : Boolean(stored.embedding_auto_enabled),
        embedding_model_priority: modelPriority('embedding', embeddingModel),
        rerank_provider: stored.rerank_provider || 'jina',
        rerank_base_url: stored.rerank_base_url || 'https://api.jina.ai/v1',
        rerank_model: rerankModel,
        rerank_auto_enabled: stored.rerank_auto_enabled === undefined ? true : Boolean(stored.rerank_auto_enabled),
        rerank_model_priority: modelPriority('rerank', rerankModel),
        rerank_uses_embedding_key: Boolean(stored.rerank_uses_embedding_key),
        api_key_present: Boolean(await secretStore!.get('deepseek')),
        embedding_api_key_present: Boolean(await secretStore!.get('embedding')),
        rerank_api_key_present: Boolean(stored.rerank_uses_embedding_key ? await secretStore!.get('embedding') : await secretStore!.get('rerank')),
      }
    }
    app.get('/api/writer/settings', writerSettings)
    app.put('/api/writer/settings', async request => {
      if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid')
      const body = { ...(request.body as Record<string, unknown>) }
      const secretFields: Array<[string, SecretName, string]> = [
        ['api_key', 'deepseek', 'deepseek'],
        ['embedding_api_key', 'embedding', ''],
        ['rerank_api_key', 'rerank', ''],
      ]
      for (const [field, secretName, provider] of secretFields) {
        const value = typeof body[field] === 'string' ? body[field].trim() : ''
        delete body[field]
        delete body[`${field}_present`]
        if (value) {
          await secretStore!.set(secretName, value)
          if (provider) await agentBackend?.setApiKey?.(provider, value)
        }
      }
      writer.saveSettings(body)
      return writerSettings()
    })
    app.get('/api/writer/style-profile', () => normalizeStyleProfile(writer.settings().style_profile || EMPTY_STYLE_PROFILE))
    app.put('/api/writer/style-profile', request => {
      if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid')
      const profile = normalizeStyleProfile({ ...(request.body as Record<string, unknown>), updated_at: new Date().toISOString() })
      writer.saveSettings({ style_profile: profile })
      return profile
    })
    app.post('/api/writer/settings/test', async (request, reply) => {
      if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid')
      const key = await secretStore!.get('deepseek')
      if (!key) return reply.code(400).send({ detail: 'DeepSeek API Key 尚未配置' })
      const settings = await writerSettings()
      const baseUrl = String(settings.base_url).replace(/\/+$/, '')
      const startedAt = Date.now()
      try {
        const response = await (options.fetchImpl || globalThis.fetch)(`${baseUrl}/models`, {
          headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
          signal: AbortSignal.timeout(15_000),
        })
        const text = await response.text()
        if (!response.ok) {
          let detail = `DeepSeek 返回 HTTP ${response.status}`
          try {
            const payload = JSON.parse(text) as { error?: { message?: string }; message?: string }
            detail = payload.error?.message || payload.message || detail
          } catch { /* keep status-only error */ }
          return reply.code(response.status >= 400 && response.status < 500 ? response.status : 502).send({ detail })
        }
        const payload = JSON.parse(text) as { data?: Array<{ id?: string }> }
        const models = (payload.data || []).map(model => model.id).filter((id): id is string => Boolean(id))
        const configuredModels = [String(settings.fast_model), String(settings.deep_model)]
        const missingModels = configuredModels.filter(model => !models.includes(model))
        if (missingModels.length) return reply.code(400).send({ detail: `DeepSeek 不提供当前配置模型：${missingModels.join(', ')}` })
        return { ok: true, latency_ms: Date.now() - startedAt, models }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        return reply.code(502).send({ detail: `无法连接 DeepSeek：${detail}` })
      }
    })
    app.post('/api/writer/settings/rag/test', async (request, reply) => {
      if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid')
      const target = (request.body as { target?: unknown })?.target
      if (target !== 'embedding' && target !== 'rerank') return reply.code(400).send({ detail: 'target 必须是 embedding 或 rerank' })
      const settings = await writerSettings()
      const useEmbeddingKey = target === 'embedding' || Boolean(settings.rerank_uses_embedding_key)
      const key = await secretStore!.get(useEmbeddingKey ? 'embedding' : 'rerank')
      if (!key) return reply.code(400).send({ detail: `尚未配置 ${target === 'embedding' ? 'Embedding' : 'Rerank'} API Key` })
      const prefix = target === 'embedding' ? 'embedding' : 'rerank'
      const provider = String(settings[`${prefix}_provider` as keyof typeof settings])
      const baseUrl = String(settings[`${prefix}_base_url` as keyof typeof settings])
      const configuredModel = String(settings[`${prefix}_model` as keyof typeof settings])
      const automatic = Boolean(settings[`${prefix}_auto_enabled` as keyof typeof settings])
      const priority = settings[`${prefix}_model_priority` as keyof typeof settings]
      const models = automatic && Array.isArray(priority) ? priority.map(String).filter(Boolean) : [configuredModel]
      const errors: string[] = []
      for (let index = 0; index < models.length; index += 1) {
        const model = models[index]!, startedAt = Date.now(), createdAt = new Date().toISOString()
        try {
          const result = await testRagConnection(target as RagTestTarget, { provider, baseUrl, model }, key, options.fetchImpl || globalThis.fetch)
          await appendFile(join(webnovelDir, 'rag-process-log.jsonl'), `${JSON.stringify({ id: `${Date.now()}-${target}-${index}`, phase: 'priority_route', target, status: 'success', attempt: index + 1, priority: index + 1, provider, model, endpoint: baseUrl, latency_ms: Date.now() - startedAt, result, created_at: createdAt })}\n`, 'utf8')
          return { ...result, automatic, selected_model: model, attempts: index + 1, priority_order: models }
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          errors.push(`${model}: ${detail}`)
          await appendFile(join(webnovelDir, 'rag-process-log.jsonl'), `${JSON.stringify({ id: `${Date.now()}-${target}-${index}`, phase: 'priority_route', target, status: 'failed', attempt: index + 1, priority: index + 1, provider, model, endpoint: baseUrl, latency_ms: Date.now() - startedAt, detail, created_at: createdAt })}\n`, 'utf8')
        }
      }
      return reply.code(502).send({ detail: `${target === 'embedding' ? 'Embedding' : 'Rerank'} 优先级队列全部失败：${errors.join('；')}`, attempts: models.length })
    })
    app.get('/api/writer/chapters', async () => {
      const indexed: Array<Record<string, unknown>> = []
      if (existsSync(dbPath)) {
        const database = openReadonly(dbPath)
        try { indexed.push(...all(database, 'SELECT * FROM chapters ORDER BY chapter ASC')) }
        finally { database.close() }
      }
      const manuscripts = await manuscriptRows()
      const drafts = writer.draftSummaries(projectRoot)
      const chapters = new Map<number, Record<string, unknown>>()
      for (const item of manuscripts) chapters.set(item.chapter, { ...item, word_count: 0, summary: '', source: 'manuscript' })
      for (const item of indexed) chapters.set(Number(item.chapter), { ...chapters.get(Number(item.chapter)), ...item, source: 'manuscript' })
      for (const item of drafts) chapters.set(item.chapter, { chapter: item.chapter, title: `第${item.chapter}章`, location: '', summary: '', source: 'draft', ...chapters.get(item.chapter), has_draft: true, revision: item.revision, draft_word_count: item.word_count, updated_at: item.updated_at })
      return [...chapters.values()].sort((left, right) => Number(left.chapter) - Number(right.chapter))
    })
    app.get('/api/writer/drafts/:chapter', async request => {
      const chapter = Number((request.params as {chapter:string}).chapter)
      const draft = writer.draft(projectRoot, chapter)
      if (draft.revision || draft.content) return { ...draft, source: 'draft' }
      const manuscript = await chapterSource(chapter)
      if (!manuscript) return { ...draft, source: 'empty' }
      return { ...draft, content: manuscript.content, sha256: createHash('sha256').update(manuscript.content).digest('hex'), source: 'manuscript', location: manuscript.location }
    })
    app.put('/api/writer/drafts/:chapter', request => { if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid'); const body = request.body as {content:string;base_revision:number}; return writer.saveDraft(projectRoot, Number((request.params as {chapter:string}).chapter), body.content, body.base_revision) })
    app.post('/api/writer/drafts/:chapter/finalize', async request => {
      if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid')
      const chapter = Number((request.params as {chapter:string}).chapter), expectedRevision = Number((request.body as {expected_revision?: unknown}).expected_revision)
      const draft = writer.draft(projectRoot, chapter)
      if (draft.revision !== expectedRevision) throw app.httpErrors.conflict(`草稿版本冲突：当前 revision=${draft.revision}`)
      if (draft.reviewed_sha256 !== draft.sha256) throw app.httpErrors.conflict('当前草稿尚未审查或审查已经失效')
      await memoryRuntime!.log('finalize_analysis_started', 'running', chapter, `开始通过 Pi Agent 提取第 ${chapter} 章定稿记忆`)
      const settings = writer.settings(), preferredProvider = String(settings.agent_model_provider || ''), preferredModel = String(settings.agent_model_id || '')
      const thinking = THINKING_LEVELS.includes(settings.agent_thinking_level as typeof THINKING_LEVELS[number]) ? settings.agent_thinking_level as typeof THINKING_LEVELS[number] : 'high'
      const reusable = agent!.list(200).find(item => item.title === `正文创作·第${chapter}章` && item.status !== 'running')
      const session = reusable ? await agent!.get(reusable.id) : await agent!.create({ mode: 'agent', title: `正文创作·第${chapter}章`, thinkingLevel: thinking, ...(preferredProvider && preferredModel ? { model: { provider: preferredProvider, modelId: preferredModel } } : {}) })
      let started = false
      const terminal = new Promise<void>((resolveRun, rejectRun) => {
        const unsubscribe = agent!.subscribe(session.id, event => {
          if (event.type === 'run.started') started = true
          if (started && event.type === 'run.completed') { unsubscribe(); resolveRun() }
          if (started && event.type === 'run.failed') { unsubscribe(); rejectRun(new Error(String(event.data.error || 'Pi Agent 定稿分析失败'))) }
        })
      })
      await agent!.prompt(session.id, `这是第${chapter}章定稿前记忆提取任务。必须先调用 story_context 读取正文、最近章节记忆和角色关系，再调用 story_search 检索本章涉及的人物、冲突与伏笔。随后分析本章并调用 story_propose_commit，chapter=${chapter}，expected_revision=${expectedRevision}。artifacts 必须完整提供 planned_nodes、covered_nodes、missed_nodes、extra_nodes、pending_disambiguation、accepted_events、state_deltas、entity_deltas、entities_appeared、scenes、chapter_meta、dominant_strand、summary_text；用 open_loop_created/open_loop_closed 表示伏笔变化；chapter_meta 提供 hook_type、hook_strength（weak|medium|strong）、coolpoint_patterns、micropayoffs、hard_violations、soft_suggestions、is_transition、override_count、debt_balance。不要直接修改正文。`)
      await terminal
      const approval = writer.approvals(projectRoot, 'pending').find(item => item.session_id === session.id && item.operation === 'draft.finalize' && Number(item.payload.chapter) === chapter)
      if (!approval) throw app.httpErrors.badGateway('Pi Agent 未生成定稿提案，请进入本章 Agent 会话查看原因')
      await memoryRuntime!.log('finalize_analysis_completed', 'success', chapter, `定稿记忆提取完成，准备执行统一投影`, { agent_session_id: session.id, approval_id: approval.id })
      const result = await executeApproval(approval, writer, {
        memoryLog: (targetChapter, phase, status, detail, extra) => memoryRuntime!.log(phase, status, targetChapter, detail, extra),
        vectorProject: (path, targetChapter) => ragRuntime!.indexFile(path, targetChapter),
      })
      writer.resolveApproval(approval.id, 'approved', result)
      return { ...result, agent_session_id: session.id }
    })
    app.get('/api/writer/workflows', request => writer.workflows(projectRoot, bounded((request.query as Record<string, unknown>).limit, 20, 100)))
    app.get('/api/writer/workflows/:id', request => {
      const workflow = writer.workflow(projectRoot, (request.params as {id:string}).id)
      if (!workflow) throw app.httpErrors.notFound('工作流记录不存在')
      return workflow
    })
    app.post('/api/writer/workflows', request => { if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid'); return workflowService!.start(request.body as Record<string, unknown>) })
    app.post('/api/writer/imports/files', async request => {
      if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid')
      const query = request.query as Record<string, unknown>
      const uploadId = String(query.upload_id || ''), name = String(query.name || ''), relativePath = String(query.relative_path || name), importMode = String(query.import_mode || 'files')
      const index = Number(query.index), total = Number(query.total)
      if (!/^[0-9a-f-]{36}$/i.test(uploadId)) throw app.httpErrors.badRequest('无效的导入会话')
      if (!Number.isInteger(index) || index < 0 || !Number.isInteger(total) || total < 1 || total > 2000 || index >= total) throw app.httpErrors.badRequest('无效的文件序号')
      if (!/\.(txt|md|markdown)$/i.test(name)) throw app.httpErrors.badRequest('仅支持 TXT、MD 和 Markdown 文件')
      if (importMode === 'md-directory' && !/\.md$/i.test(name)) throw app.httpErrors.badRequest('目录导入只接收 .md 文件')
      const body = request.body
      if (!Buffer.isBuffer(body) || !body.length) throw app.httpErrors.badRequest('导入文件为空')
      const directory = join(webnovelDir, 'imports', uploadId)
      await mkdir(directory, { recursive: true })
      const dataPath = join(directory, `${String(index).padStart(5, '0')}.bin`)
      await writeFile(dataPath, body)
      const manifestPath = join(directory, 'manifest.json')
      let manifest: { files: Array<Record<string, unknown>> } = { files: [] }
      try { manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as typeof manifest } catch { /* first file */ }
      manifest.files = manifest.files.filter(file => Number(file.index) !== index)
      manifest.files.push({ index, total, name: name.slice(0, 240), relative_path: relativePath.slice(0, 1000), size: body.length, data_path: dataPath, import_mode: importMode })
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
      return { ok: true, upload_id: uploadId, index, uploaded: manifest.files.length, total }
    })
    app.post('/api/writer/imports/start', async request => {
      if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid')
      const body = request.body as Record<string, unknown>
      const uploadId = String(body.upload_id || '')
      if (!/^[0-9a-f-]{36}$/i.test(uploadId)) throw app.httpErrors.badRequest('无效的导入会话')
      return workflowService!.start({ type: 'import_novel', execution_mode: 'agent', payload: { upload_id: uploadId, workspace_root: String(body.workspace_root || dirname(projectRoot)), title_hint: String(body.title_hint || '') } })
    })
    app.post('/api/writer/projects/inspect', async request => {
      if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid')
      const root = String((request.body as Record<string, unknown>).project_root || '').trim()
      if (!root) throw app.httpErrors.badRequest('请输入已有项目目录')
      return inspectExistingProject(root)
    })
    app.post('/api/writer/projects/use', async (request, reply) => {
      if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid')
      const body = request.body as Record<string, unknown>, root = String(body.project_root || '').trim()
      if (!root) throw app.httpErrors.badRequest('请输入已有项目目录')
      let report
      try { report = body.repair === true ? await repairExistingProject(root) : await inspectExistingProject(root) }
      catch (error) { return reply.code(500).send({ detail: `项目备份或结构修复失败：${error instanceof Error ? error.message : String(error)}` }) }
      if (!report.valid_project) throw app.httpErrors.badRequest('目标目录不是有效的小说项目')
      await useProject(report.project_root, dirname(projectRoot))
      const isCurrent = resolve(report.project_root) === projectRoot
      return {
        ...report,
        registered: true,
        active: isCurrent,
        restart_required: !isCurrent,
        restart_command: !isCurrent ? `webnovel --project-root "${report.project_root}" start` : '',
      }
    })
    app.post('/api/writer/workflows/:id/actions', async request => {
      if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid')
      const body = request.body as { action?: unknown; payload?: Record<string, unknown> }
      return workflowService!.action((request.params as {id:string}).id, String(body.action || ''), body.payload || {})
    })
    const agentPreferences = () => {
      const stored = writer.settings()
      const latestSession = writer.agentSessions(projectRoot, 1)[0]
      const storedThinking = stored.agent_thinking_level || latestSession?.thinking_level
      return {
        model_provider: String(stored.agent_model_provider || latestSession?.model_provider || ''),
        model_id: String(stored.agent_model_id || latestSession?.model_id || ''),
        thinking_level: THINKING_LEVELS.includes(storedThinking as typeof THINKING_LEVELS[number]) ? storedThinking : 'medium',
      }
    }
    app.get('/api/agent/preferences', agentPreferences)
    app.put('/api/agent/preferences', async request => {
      if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid')
      const body = request.body as { model_provider?: unknown; model_id?: unknown; thinking_level?: unknown }
      const modelProvider = String(body.model_provider || ''), modelId = String(body.model_id || '')
      const thinkingLevel = String(body.thinking_level || '') as typeof THINKING_LEVELS[number]
      if (!THINKING_LEVELS.includes(thinkingLevel)) throw app.httpErrors.badRequest('无效的思考等级')
      const models = await agent!.models()
      const selected = models.find(model => model.provider === modelProvider && model.model_id === modelId)
      if (!selected) throw app.httpErrors.badRequest('选择的模型不存在')
      if (!selected.configured) throw app.httpErrors.badRequest('选择的模型尚未配置凭据')
      writer.saveSettings({ agent_model_provider: modelProvider, agent_model_id: modelId, agent_thinking_level: thinkingLevel })
      return agentPreferences()
    })
    app.get('/api/writer/usage', request => writer.usageSummary(projectRoot, bounded((request.query as Record<string, unknown>).limit, 20, 200)))
    app.get('/api/writer/events', (_request, reply) => {
      reply.hijack()
      reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
      reply.raw.write(`data: ${JSON.stringify({ type: 'connected' })}\n\n`)
      const unsubscribe = workflowService!.subscribe(event => reply.raw.write(`data: ${JSON.stringify(event)}\n\n`))
      const heartbeat = setInterval(() => reply.raw.write(': heartbeat\n\n'), 15_000)
      reply.raw.on('close', () => { clearInterval(heartbeat); unsubscribe() })
    })
    registerAgentRoutes(app, agent!, writer, csrf, {
      memoryLog: (targetChapter, phase, status, detail, extra) => memoryRuntime!.log(phase, status, targetChapter, detail, extra),
      vectorProject: (path, targetChapter) => ragRuntime!.indexFile(path, targetChapter),
    })
  }

  const sseClients = new Set<NodeJS.WritableStream>()
  app.get('/api/events', (_request, reply) => { reply.hijack(); reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' }); sseClients.add(reply.raw); reply.raw.on('close', () => sseClients.delete(reply.raw)) })
  const watcher = chokidar.watch([webnovelDir, join(projectRoot, '.story-system')], { ignoreInitial: true, depth: 5 })
  watcher.on('all', (event, path) => { const data = `data: ${JSON.stringify({ event, path: relative(projectRoot, path), at: new Date().toISOString() })}\n\n`; for (const client of sseClients) client.write(data) })
  await new Promise<void>((resolveReady, rejectReady) => {
    watcher.once('ready', resolveReady)
    watcher.once('error', rejectReady)
  })
  app.addHook('onClose', async () => {
    await watcher.close()
    workflowService?.close()
    await agent?.close()
    writer?.close()
  })

  if (existsSync(options.staticDir)) {
    await app.register(staticPlugin, { root: options.staticDir, prefix: '/' })
    app.setNotFoundHandler((request, reply) => request.url.startsWith('/api/') ? reply.code(404).send({ message: 'Not Found' }) : reply.sendFile('index.html'))
  }
  return app
}
