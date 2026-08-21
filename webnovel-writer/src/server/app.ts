import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, appendFile, mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join, relative, resolve, sep } from 'node:path'
import cors from '@fastify/cors'
import sensible from '@fastify/sensible'
import staticPlugin from '@fastify/static'
import chokidar from 'chokidar'
import Fastify, { type FastifyInstance } from 'fastify'
import { AgentError } from '../agent/agent-errors.js'
import { registerAgentRoutes } from '../agent/agent-routes.js'
import { contextualizeDisambiguationApproval, contextualizeFinalizeApproval, executeApproval, type DisambiguationResolution, type MissedNodeResolution } from '../agent/approval-executor.js'
import type { AgentBackend } from '../agent/pi-types.js'
import { PiSdkBackend } from '../agent/pi-sdk-backend.js'
import { PiSessionService } from '../agent/pi-session-service.js'
import { THINKING_LEVELS } from '../agent/pi-types.js'
import { useProject } from '../core/project-root.js'
import { automaticProxyStatus, configureAutomaticProxy } from '../core/proxy.js'
import { all, one, openReadonly, type Row } from './database.js'
import { testRagConnection, type RagTestTarget } from './rag-test-client.js'
import { RagRuntime } from './rag-runtime.js'
import { initializeLegacyProject, inspectExistingProject, repairExistingProject } from './project-integrity-service.js'
import { ProjectSecretStore, RoutedSecretStore, type SecretName, type SecretStore } from './secret-store.js'
import { RAG_SETTING_KEYS, SharedRagSettingsStore, pickRagSettings } from './shared-rag-settings.js'
import { WriterStore, type StoredApproval } from './writer-store.js'
import { WriterWorkflowService } from './writer-workflow-service.js'
import { EMPTY_STYLE_PROFILE, normalizeStyleProfile } from './style-profile.js'
import { MemoryRuntime } from './memory-runtime.js'
import { stageUploadedProject } from './legacy-project-upload-service.js'
import { listTrashedProjects, purgeTrashedProject, restoreTrashedProject, trashProject } from './project-trash-service.js'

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
  switchProject?: (projectRoot: string) => Promise<void>
  workspaceRoot?: string
}

export async function createApp(options: AppOptions): Promise<FastifyInstance> {
  configureAutomaticProxy()
  const app = Fastify({ logger: true })
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: 32 * 1024 * 1024 }, (_request, body, done) => done(null, body))
  const projectRoot = resolve(options.projectRoot)
  const webnovelDir = join(projectRoot, '.webnovel')
  const workspaceRoot = resolve(options.workspaceRoot || projectRoot)
  const sharedRagDir = join(workspaceRoot, '.webnovel-shared')
  const legacyProjectDataDirs = [webnovelDir]
  if (options.writer !== false && existsSync(workspaceRoot)) {
    for (const entry of await readdir(workspaceRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const candidate = join(workspaceRoot, entry.name, '.webnovel')
      if (candidate !== webnovelDir && existsSync(candidate)) legacyProjectDataDirs.push(candidate)
    }
  }
  const dbPath = join(webnovelDir, 'index.db')
  const csrf = randomBytes(24).toString('base64url')
  const writer = options.writer === false ? undefined : new WriterStore(join(webnovelDir, 'writer.db'))
  let secretStore: SecretStore | undefined
  if (writer) {
    if (options.secretStore) secretStore = options.secretStore
    else {
      const projectSecrets = new ProjectSecretStore(join(webnovelDir, 'credentials.json'))
      const sharedRagSecrets = new ProjectSecretStore(join(sharedRagDir, 'rag-credentials.json'))
      for (const name of ['embedding', 'rerank'] as const) {
        if (await sharedRagSecrets.get(name)) continue
        for (const directory of legacyProjectDataDirs) {
          const legacyValue = await new ProjectSecretStore(join(directory, 'credentials.json')).get(name).catch(() => '')
          if (!legacyValue) continue
          await sharedRagSecrets.set(name, legacyValue)
          break
        }
      }
      secretStore = new RoutedSecretStore(projectSecrets, sharedRagSecrets)
    }
  }
  const sharedRagSettings = writer ? new SharedRagSettingsStore(join(sharedRagDir, 'rag-settings.json')) : undefined
  if (writer && sharedRagSettings) {
    const projectSettings = writer.settings()
    if (!sharedRagSettings.exists()) {
      let migrationSeed = pickRagSettings(projectSettings)
      if (!Object.keys(migrationSeed).length) {
        for (const directory of legacyProjectDataDirs) {
          const legacyDatabasePath = join(directory, 'writer.db')
          if (!existsSync(legacyDatabasePath)) continue
          const legacyDatabase = new DatabaseSync(legacyDatabasePath, { readOnly: true })
          try {
            const rows = legacyDatabase.prepare("SELECT key,value FROM settings WHERE key LIKE 'embedding_%' OR key LIKE 'rerank_%'").all() as Array<{key:string; value:string}>
            const candidate = pickRagSettings(Object.fromEntries(rows.map(row => {
              try { return [row.key, JSON.parse(row.value)] } catch { return [row.key, row.value] }
            })))
            if (Object.keys(candidate).length) { migrationSeed = candidate; break }
          } finally { legacyDatabase.close() }
        }
      }
      await sharedRagSettings.save(migrationSeed)
    }
    writer.deleteSettings([...RAG_SETTING_KEYS])
  }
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
    return sharedRagSettings!.get()
  }, name => secretStore.get(name), options.fetchImpl || globalThis.fetch) : undefined
  const memoryRuntime = writer ? new MemoryRuntime(projectRoot) : undefined
  const agent = writer && agentBackend ? new PiSessionService(projectRoot, writer, agentBackend, ragRuntime ? (query, limit, chapter) => ragRuntime.search(query, limit, chapter) : undefined, memoryRuntime ? (chapter, windowSize) => memoryRuntime.loadContext(chapter, windowSize) : undefined) : undefined
  const workflowService = writer && secretStore ? new WriterWorkflowService(projectRoot, writer, secretStore, options.fetchImpl || globalThis.fetch, agent) : undefined
  await app.register(sensible)
  await app.register(cors, { origin: [/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/], methods: ['GET', 'POST', 'PUT', 'DELETE'] })
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AgentError) return reply.code(error.statusCode).send({ error: error.code, detail: error.message })
    const candidate = error && typeof error === 'object' ? error as { statusCode?: unknown; message?: unknown } : {}
    const status = typeof candidate.statusCode === 'number' ? candidate.statusCode : 500
    const detail = String(candidate.message || '请求失败')
    if (status >= 500) request.log.error({ err: error, request_id: request.id }, 'request failed')
    return reply.code(status).send({ detail: status >= 500 ? `服务内部错误：${detail}` : detail, request_id: request.id })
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
    proxy: automaticProxyStatus(),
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
    const commitDirectories = [join(projectRoot, '.story-system', 'commits'), join(webnovelDir, 'commits')]
    const commitFiles = (await Promise.all(commitDirectories.map(async directory => existsSync(directory)
      ? (await readdir(directory)).filter(file => file.endsWith('.json'))
      : []))).flat()
    return { mainline_ready: commitFiles.length > 0, latest_commit_status: commitFiles.length ? 'committed' : 'missing', fallback_sources: commitFiles.length ? [] : ['state', 'index'], progress: payload.progress || {} }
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
    const settings = sharedRagSettings ? await sharedRagSettings.get() : {}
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
    const settings = sharedRagSettings ? await sharedRagSettings.get() : {}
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
    const chapterNumber = (name: string): number | undefined => {
      const match = /第\s*0*(\d+)\s*章/i.exec(name) || /chapter[_\s-]*0*(\d+)/i.exec(name) || /^0*(\d+)[_\s-]/.exec(name)
      return match ? Number(match[1]) : undefined
    }
    const entries = (await readdir(directory, { withFileTypes: true }))
      .filter(item => !item.name.startsWith('.'))
      .sort((left, right) => {
        if (left.isDirectory() !== right.isDirectory()) return left.isDirectory() ? -1 : 1
        const leftChapter = chapterNumber(left.name), rightChapter = chapterNumber(right.name)
        if (leftChapter !== undefined && rightChapter !== undefined && leftChapter !== rightChapter) return leftChapter - rightChapter
        if (leftChapter !== undefined && rightChapter === undefined) return -1
        if (leftChapter === undefined && rightChapter !== undefined) return 1
        return left.name.localeCompare(right.name, 'zh-CN', { numeric: true, sensitivity: 'base' })
      })
    return Promise.all(entries.map(async item => ({ name: item.name, path: relative(projectRoot, join(directory, item.name)).replaceAll(sep, '/'), type: item.isDirectory() ? 'directory' : 'file', ...(item.isDirectory() ? { children: await tree(join(directory, item.name)) } : {}) })))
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
          await agent!.promptAndWait(session.id, prompt)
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
      const stored = { ...writer.settings(), ...(await sharedRagSettings!.get()) }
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
        rag_settings_scope: 'workspace',
        rag_settings_path: relative(workspaceRoot, sharedRagSettings!.path).replaceAll('\\', '/'),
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
      const ragChanges = pickRagSettings(body)
      for (const key of RAG_SETTING_KEYS) delete body[key]
      if (Object.keys(ragChanges).length) await sharedRagSettings!.save(ragChanges)
      writer.saveSettings(body)
      return writerSettings()
    })
    app.get('/api/writer/style-profile', () => normalizeStyleProfile(writer.settings().style_profile || EMPTY_STYLE_PROFILE))
    app.get('/api/writer/style-sample', async request => {
      const query = request.query as Record<string, unknown>
      const requestedText = String(query.chapters || '').trim()
      const requested = requestedText ? [...new Set(requestedText.split(',').map(value => Number(value.trim())))] : []
      if (requested.length > 50 || requested.some(value => !Number.isInteger(value) || value < 1)) throw app.httpErrors.badRequest('章节选择必须是逗号分隔的有效章节号，最多 50 章')
      const manuscripts = await manuscriptRows()
      const chapterNumbers = [...new Set(manuscripts.map(item => item.chapter).filter(value => Number.isInteger(value) && value > 0))].sort((left, right) => left - right)
      const selected = requested.length
        ? requested
        : chapterNumbers.length <= 5
          ? chapterNumbers
          : [...new Set([chapterNumbers[0]!, chapterNumbers[1]!, chapterNumbers[Math.floor(chapterNumbers.length / 2)]!, chapterNumbers[chapterNumbers.length - 2]!, chapterNumbers[chapterNumbers.length - 1]!])].sort((left, right) => left - right)
      const chapters: Array<Record<string, unknown>> = []
      const segments: string[] = []
      for (const chapter of selected) {
        const source = await chapterSource(chapter)
        const content = String(source?.content || '').trim()
        if (!source || !content) continue
        const meta = manuscripts.find(item => item.chapter === chapter)
        const excerpt = content.slice(0, 12_000)
        chapters.push({ chapter, title: meta?.title || `第${chapter}章`, location: source.location, characters: excerpt.length })
        segments.push(`第${chapter}章 ${String(meta?.title || '').replace(/^第\d+章\s*/, '')}\n${excerpt}`)
      }
      const sample = segments.join('\n\n---\n\n').slice(0, 58_000)
      if (sample.length < 80) throw app.httpErrors.conflict('当前小说没有足够的已定稿正文，无法学习文风')
      return { sample, source_label: `当前小说正文（${chapters.length}章）`, chapter_count: chapters.length, chapters }
    })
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
      for (const item of drafts) {
        const draft = writer.draft(projectRoot, item.chapter)
        const indexedLocation = String(chapters.get(item.chapter)?.location || '')
        const scannedLocation = manuscripts.find(entry => entry.chapter === item.chapter)?.location || ''
        let manuscriptContent = ''
        for (const location of [...new Set([indexedLocation, scannedLocation].filter(Boolean))]) {
          const target = resolve(projectRoot, location)
          if (target !== projectRoot && target.startsWith(`${projectRoot}${sep}`) && existsSync(target)) {
            manuscriptContent = await readFile(target, 'utf8')
            break
          }
        }
        const normalizeText = (value: string) => value.replaceAll('\r\n', '\n').trimEnd()
        const hasUnfinalizedDraft = Boolean(draft.content.trim()) && (!manuscriptContent || normalizeText(draft.content) !== normalizeText(manuscriptContent))
        chapters.set(item.chapter, {
          chapter: item.chapter, title: `第${item.chapter}章`, location: '', summary: '', source: 'draft',
          ...chapters.get(item.chapter),
          has_draft: true,
          has_manuscript: Boolean(manuscriptContent),
          has_unfinalized_draft: hasUnfinalizedDraft,
          revision: item.revision,
          draft_word_count: item.word_count,
          updated_at: item.updated_at,
        })
      }
      for (const item of chapters.values()) {
        if (item.has_unfinalized_draft === undefined) item.has_unfinalized_draft = false
        if (item.has_manuscript === undefined) item.has_manuscript = item.source === 'manuscript'
      }
      return [...chapters.values()].sort((left, right) => Number(left.chapter) - Number(right.chapter))
    })
    app.get('/api/writer/drafts/:chapter', async request => {
      const chapter = Number((request.params as {chapter:string}).chapter)
      const draft = writer.draft(projectRoot, chapter)
      const hasOutline = workflowService!.hasChapterOutline(chapter)
      const latestWrittenChapter = workflowService!.latestWrittenChapter()
      const sequence = { latest_written_chapter: latestWrittenChapter, next_writable_chapter: latestWrittenChapter + 1 }
      if (draft.revision || draft.content) return { ...draft, source: 'draft', has_outline: hasOutline, ...sequence }
      const manuscript = await chapterSource(chapter)
      if (!manuscript) return { ...draft, source: 'empty', has_outline: hasOutline, ...sequence }
      return { ...draft, content: manuscript.content, sha256: createHash('sha256').update(manuscript.content).digest('hex'), source: 'manuscript', location: manuscript.location, has_outline: hasOutline, ...sequence }
    })
    app.get('/api/writer/drafts/:chapter/finalize-preview', async request => {
      const chapter = Number((request.params as { chapter: string }).chapter)
      if (!Number.isInteger(chapter) || chapter < 1) throw app.httpErrors.badRequest('无效的章节号')
      const draft = writer.draft(projectRoot, chapter)
      if (!draft.revision || !draft.content) throw app.httpErrors.conflict('当前章节没有可定稿的已保存草稿')
      const manuscript = await chapterSource(chapter)
      const beforeContent = manuscript?.content || ''
      return {
        chapter,
        revision: draft.revision,
        review_current: Boolean(draft.reviewed_sha256 && draft.reviewed_sha256 === draft.sha256),
        review_blocking_count: draft.reviewed_sha256 === draft.sha256 ? Number(draft.review.blocking_count || 0) : 0,
        location: manuscript?.location || `正文/第${String(chapter).padStart(3, '0')}章.md`,
        before: { exists: Boolean(manuscript), content: beforeContent, sha256: manuscript ? createHash('sha256').update(beforeContent).digest('hex') : null },
        after: { content: draft.content, sha256: draft.sha256 },
      }
    })
    app.put('/api/writer/drafts/:chapter', request => { if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid'); const body = request.body as {content:string;base_revision:number}; return writer.saveDraft(projectRoot, Number((request.params as {chapter:string}).chapter), body.content, body.base_revision) })
    app.delete('/api/writer/drafts/:chapter', async request => {
      if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid')
      const chapter = Number((request.params as { chapter: string }).chapter)
      if (!Number.isInteger(chapter) || chapter < 1) throw app.httpErrors.badRequest('无效的章节号')
      const running = writer.workflows(projectRoot, 200).find(item => {
        const workflowRequest = item.request as Record<string, unknown> | undefined
        return Number(workflowRequest?.chapter || 0) === chapter && ['queued', 'running'].includes(String(item.status || ''))
      })
      if (running) throw app.httpErrors.conflict(`第 ${chapter} 章仍有 Agent 任务正在处理，请等待任务结束或先中止任务`)

      const draft = writer.draft(projectRoot, chapter)
      const manuscript = await chapterSource(chapter)
      if (!draft.revision && !draft.content && !manuscript) throw app.httpErrors.notFound(`第 ${chapter} 章没有可删除的正文`)

      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const backupDirectory = join(webnovelDir, 'backups', `chapter-delete-${String(chapter).padStart(4, '0')}-${stamp}`)
      await mkdir(backupDirectory, { recursive: true })
      let indexedChapter: Record<string, unknown> | undefined
      if (existsSync(dbPath)) {
        const database = new DatabaseSync(dbPath)
        try {
          indexedChapter = database.prepare('SELECT * FROM chapters WHERE chapter=?').get(chapter) as Record<string, unknown> | undefined
          await copyFile(dbPath, join(backupDirectory, 'index.db.bak'))
        } finally { database.close() }
      }
      await writeFile(join(backupDirectory, 'chapter-backup.json'), `${JSON.stringify({
        chapter, project_root: projectRoot, deleted_at: new Date().toISOString(), draft,
        manuscript_location: manuscript?.location || '', indexed_chapter: indexedChapter || null,
      }, null, 2)}\n`, 'utf8')
      if (manuscript) {
        const sourcePath = resolve(projectRoot, manuscript.location)
        const backupPath = join(backupDirectory, `manuscript${sourcePath.slice(sourcePath.lastIndexOf('.')) || '.md'}`)
        await copyFile(sourcePath, backupPath)
        await unlink(sourcePath)
      }
      const draftDeleted = writer.deleteDraft(projectRoot, chapter)
      if (existsSync(dbPath)) {
        const database = new DatabaseSync(dbPath)
        try { database.prepare('DELETE FROM chapters WHERE chapter=?').run(chapter) }
        finally { database.close() }
      }
      const deletion = {
        deleted: true, chapter, draft_deleted: draftDeleted, manuscript_deleted: Boolean(manuscript),
        backup_path: relative(projectRoot, backupDirectory).replaceAll('\\', '/'),
      }
      return deletion
    })
    app.post('/api/writer/drafts/:chapter/finalize', async (request, reply) => {
      if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid')
      const body = (request.body || {}) as { expected_revision?: unknown; expected_manuscript_sha256?: unknown; approval_id?: unknown; missed_node_resolution?: unknown; resolution_reason?: unknown; review_override?: unknown; disambiguation_resolutions?: unknown }
      const chapter = Number((request.params as {chapter:string}).chapter), expectedRevision = Number(body.expected_revision)
      const draft = writer.draft(projectRoot, chapter)
      if (draft.revision !== expectedRevision) throw app.httpErrors.conflict(`草稿版本冲突：当前 revision=${draft.revision}`)
      if (Object.prototype.hasOwnProperty.call(body, 'expected_manuscript_sha256')) {
        const manuscript = await chapterSource(chapter)
        const currentSha256 = manuscript ? createHash('sha256').update(manuscript.content).digest('hex') : null
        const expectedSha256 = body.expected_manuscript_sha256 === null ? null : String(body.expected_manuscript_sha256 || '')
        if (currentSha256 !== expectedSha256) throw app.httpErrors.conflict('预览后正文已被其他任务修改，请重新打开差异预览')
      }
      await memoryRuntime!.log('finalize_analysis_started', 'running', chapter, `开始通过 Pi Agent 提取第 ${chapter} 章定稿记忆`)
      let approval: StoredApproval | undefined
      if (body.approval_id) {
        approval = writer.approval(String(body.approval_id))
        if (!approval || approval.project_root !== projectRoot || approval.operation !== 'draft.finalize' || approval.status !== 'pending' || Number(approval.payload.chapter) !== chapter) {
          throw new AgentError('agent_approval_used', '原定稿提案不存在、已处理或不属于当前章节，请重新发起定稿', 409)
        }
      } else {
        approval = writer.approvals(projectRoot, 'pending').find(item => item.operation === 'draft.finalize'
          && Number(item.payload.chapter) === chapter
          && Number(item.payload.expected_revision) === expectedRevision
          && (!item.payload.sha256 || item.payload.sha256 === draft.sha256))
      }
      if (!approval) {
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
        await agent!.promptAndWait(session.id, `这是第${chapter}章定稿前记忆提取任务。深度审查是推荐步骤而非定稿前置条件；当前审查状态=${draft.reviewed_sha256 === draft.sha256 ? '有效' : '未审查或已过期'}。必须先调用 story_context 读取正文、最近章节记忆和角色关系，再调用 story_search 检索本章涉及的人物、冲突与伏笔。随后分析本章并调用 story_propose_commit，chapter=${chapter}，expected_revision=${expectedRevision}。artifacts 必须完整提供 planned_nodes、covered_nodes、missed_nodes、extra_nodes、pending_disambiguation、accepted_events、state_deltas、entity_deltas、entities_appeared、scenes、chapter_meta、dominant_strand、summary_text；用 open_loop_created/open_loop_closed 表示伏笔变化；chapter_meta 提供 hook_type、hook_strength（weak|medium|strong）、coolpoint_patterns、micropayoffs、hard_violations、soft_suggestions、is_transition、override_count、debt_balance。若存在 missed_nodes，chapter_meta 还必须提供 missed_node_recommendation={"action":"revise_current|accept_deviation|defer_next_chapter","reason":"推荐理由"}。若存在实体歧义，pending_disambiguation 的每一项必须提供 {"mention":"原文称呼","entity_type":"人物|组织|地点|物品|其他","context":"出现位置及上下文摘要","reason":"为什么无法唯一识别","candidates":[{"id":"已有实体ID","name":"实体名","type":"类型","evidence":"支持关联的依据"}],"recommendation":{"action":"link_existing|create_new|ignore","candidate_id":"推荐候选ID或空","reason":"Agent推荐理由"}}；不得只返回实体名称或空泛说明。所有剧情与实体决定都由作者最终选择。不要直接修改正文。`, { approvalPassthrough: true })
        await terminal
        approval = writer.approvals(projectRoot).find(item => item.session_id === session.id && item.operation === 'draft.finalize' && Number(item.payload.chapter) === chapter && Number(item.payload.expected_revision) === expectedRevision)
        if (!approval) throw app.httpErrors.badGateway('Pi Agent 未生成定稿提案，请进入本章 Agent 会话查看原因')
      }
      if (approval.status === 'approved') return { ...approval.result, agent_session_id: approval.session_id }
      if (approval.status === 'rejected') throw new AgentError('agent_approval_used', '本次定稿审批已被拒绝', 409)
      const artifacts = approval.payload.artifacts && typeof approval.payload.artifacts === 'object' ? approval.payload.artifacts as Record<string, unknown> : {}
      const missedNodes = Array.isArray(artifacts.missed_nodes) ? artifacts.missed_nodes : []
      const chapterMeta = artifacts.chapter_meta && typeof artifacts.chapter_meta === 'object' && !Array.isArray(artifacts.chapter_meta) ? artifacts.chapter_meta as Record<string, unknown> : {}
      const agentRecommendation = chapterMeta.missed_node_recommendation && typeof chapterMeta.missed_node_recommendation === 'object'
        ? chapterMeta.missed_node_recommendation as Record<string, unknown>
        : {}
      const allowedResolutions = new Set<MissedNodeResolution>(['accept_deviation', 'defer_next_chapter'])
      const selectedResolution = String(body.missed_node_resolution || '') as MissedNodeResolution
      if (missedNodes.length && !allowedResolutions.has(selectedResolution)) {
        const fallbackAction = Array.isArray(artifacts.extra_nodes) && artifacts.extra_nodes.length ? 'accept_deviation' : 'revise_current'
        const recommendedAction = ['revise_current', 'accept_deviation', 'defer_next_chapter'].includes(String(agentRecommendation.action)) ? String(agentRecommendation.action) : fallbackAction
        return reply.code(409).send({
          error: 'finalize_unfulfilled_nodes',
          detail: `第 ${chapter} 章存在 ${missedNodes.length} 个未履约节点，请选择处理方式`,
          reason: 'Pi Agent 对照当前章纲后发现正文没有覆盖以下计划节点。审查可以通过，但定稿前仍需要作者明确决定是补写、接受偏离还是延后补位。',
          chapter,
          approval_id: approval.id,
          agent_session_id: approval.session_id,
          expected_revision: expectedRevision,
          expected_manuscript_sha256: Object.prototype.hasOwnProperty.call(body, 'expected_manuscript_sha256') ? body.expected_manuscript_sha256 : null,
          missed_nodes: missedNodes,
          extra_nodes: Array.isArray(artifacts.extra_nodes) ? artifacts.extra_nodes : [],
          ai_recommendation: { action: recommendedAction, reason: String(agentRecommendation.reason || (fallbackAction === 'accept_deviation' ? '正文已有更强的替代节点，可登记为合理偏离后定稿。' : '正文没有明确替代节点，建议先补写本章。')) },
          choices: [
            { action: 'revise_current', label: '让 Agent 补写本章', effect: '打开原会话并预填未履约节点，不会自动发送或定稿' },
            { action: 'accept_deviation', label: '接受合理偏离并定稿', effect: '记录作者接受偏离，保留原节点与替代节点审计记录后继续定稿' },
            { action: 'defer_next_chapter', label: '延后到下一章补位并定稿', effect: '记录下一章补位决定后继续定稿' },
          ],
          disambiguation_resolutions: Array.isArray(body.disambiguation_resolutions) ? body.disambiguation_resolutions : [],
        })
      }
      const pendingDisambiguation = Array.isArray(artifacts.pending_disambiguation) ? artifacts.pending_disambiguation : []
      const submittedDisambiguation = Array.isArray(body.disambiguation_resolutions) ? body.disambiguation_resolutions as Array<Record<string, unknown>> : []
      const allowedDisambiguationActions = new Set(['link_existing', 'create_new', 'ignore', 'custom'])
      const validDisambiguation = pendingDisambiguation.length > 0
        && submittedDisambiguation.length === pendingDisambiguation.length
        && submittedDisambiguation.every((item, index) => Number(item.index) === index && allowedDisambiguationActions.has(String(item.action)) && (String(item.action) !== 'custom' || Boolean(String(item.reason || '').trim())))
      if (pendingDisambiguation.length && !validDisambiguation) {
        const ambiguities = pendingDisambiguation.map((raw, index) => {
          const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : { mention: String(raw) }
          const candidateSource = Array.isArray(item.candidates) ? item.candidates : Array.isArray(item.options) ? item.options : []
          const candidates = candidateSource.map((rawCandidate, candidateIndex) => {
            const candidate = rawCandidate && typeof rawCandidate === 'object' && !Array.isArray(rawCandidate) ? rawCandidate as Record<string, unknown> : { name: String(rawCandidate) }
            return {
              id: String(candidate.id || candidate.entity_id || `candidate-${candidateIndex + 1}`),
              name: String(candidate.name || candidate.entity_name || candidate.label || `候选实体 ${candidateIndex + 1}`),
              type: String(candidate.type || candidate.entity_type || item.entity_type || '未标注'),
              evidence: String(candidate.evidence || candidate.reason || 'Agent 未提供候选依据'),
            }
          })
          const recommendationSource = item.recommendation && typeof item.recommendation === 'object' && !Array.isArray(item.recommendation) ? item.recommendation as Record<string, unknown> : {}
          const recommendedAction = allowedDisambiguationActions.has(String(recommendationSource.action)) ? String(recommendationSource.action) : candidates.length ? 'link_existing' : 'create_new'
          const recommendedCandidateId = String(recommendationSource.candidate_id || candidates[0]?.id || '')
          const choices = [
            ...candidates.map(candidate => ({ value: `link_existing:${candidate.id}`, action: 'link_existing', candidate_id: candidate.id, candidate_name: candidate.name, label: `关联已有实体：${candidate.name}`, reason: candidate.evidence })),
            { value: 'create_new:', action: 'create_new', candidate_id: '', candidate_name: String(item.mention || item.name || '新实体'), label: '创建为新实体', reason: '正文中的称呼确实代表一个尚未进入实体库的新对象时选择。' },
            { value: 'ignore:', action: 'ignore', candidate_id: '', candidate_name: '', label: '本次忽略', reason: '该称呼不需要进入人物关系或记忆数据库时选择。' },
            { value: 'custom:', action: 'custom', candidate_id: '', candidate_name: '', label: '其他（自定义说明）', reason: '以上选项都不准确时，填写你的判断；该说明会写入章节记忆和审计记录。' },
          ]
          const recommendedValue = recommendedAction === 'link_existing' ? `link_existing:${recommendedCandidateId}` : `${recommendedAction}:`
          return {
            index,
            mention: String(item.mention || item.name || item.text || `未命名歧义 ${index + 1}`),
            entity_type: String(item.entity_type || item.type || '未标注'),
            context: String(item.context || item.location || item.evidence || 'Agent 未提供原文位置'),
            reason: String(item.reason || item.ambiguity_reason || '该称呼与现有实体无法唯一匹配，直接写入可能污染人物关系和章节记忆。'),
            choices,
            recommendation: {
              value: choices.some(choice => choice.value === recommendedValue) ? recommendedValue : choices[0]?.value,
              reason: String(recommendationSource.reason || (candidates.length ? `现有实体“${candidates[0]?.name}”与该称呼最接近，但仍需作者确认。` : '没有可靠的已有实体候选，建议创建新实体。')),
            },
          }
        })
        return reply.code(409).send({
          error: 'finalize_disambiguation_required',
          detail: `第 ${chapter} 章存在 ${ambiguities.length} 个待消歧实体，请确认后再定稿`,
          reason: 'Pi Agent 无法把正文称呼唯一对应到实体库。若直接提交，人物状态、关系、事件或伏笔可能写到错误对象，因此需要作者逐项确认。',
          chapter, approval_id: approval.id, agent_session_id: approval.session_id,
          expected_revision: expectedRevision,
          expected_manuscript_sha256: Object.prototype.hasOwnProperty.call(body, 'expected_manuscript_sha256') ? body.expected_manuscript_sha256 : null,
          ambiguities,
          missed_node_resolution: selectedResolution || '',
          resolution_reason: String(body.resolution_reason || ''),
        })
      }
      let executableApproval = missedNodes.length
        ? contextualizeFinalizeApproval(approval, selectedResolution, String(body.resolution_reason || agentRecommendation.reason || '作者已在定稿异常选择界面确认'))
        : approval
      if (pendingDisambiguation.length) executableApproval = contextualizeDisambiguationApproval(executableApproval, submittedDisambiguation as DisambiguationResolution[])
      await memoryRuntime!.log('finalize_analysis_completed', 'success', chapter, `定稿记忆提取完成，准备执行统一投影`, { agent_session_id: approval.session_id, approval_id: approval.id })
      const result = await executeApproval(executableApproval, writer, {
        memoryLog: (targetChapter, phase, status, detail, extra) => memoryRuntime!.log(phase, status, targetChapter, detail, extra),
        vectorProject: (path, targetChapter) => ragRuntime!.indexFile(path, targetChapter),
      })
      const resolvedApproval = writer.resolveApproval(approval.id, 'approved', result)
      agent!.completeApproval(resolvedApproval)
      return { ...result, agent_session_id: approval.session_id }
    })
    app.get('/api/writer/workflows', request => writer.workflows(projectRoot, bounded((request.query as Record<string, unknown>).limit, 20, 100)))
    app.get('/api/writer/workflows/:id', request => {
      const workflow = writer.workflow(projectRoot, (request.params as {id:string}).id)
      if (!workflow) throw app.httpErrors.notFound('工作流记录不存在')
      return workflow
    })
    app.delete('/api/writer/workflows/:id', request => {
      if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid')
      return workflowService!.deleteAwaiting((request.params as { id: string }).id)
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
      if (['md-directory', 'project-directory'].includes(importMode) && !/\.md$/i.test(name)) throw app.httpErrors.badRequest('目录导入只接收 .md 文件')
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
    app.get('/api/writer/projects', async () => {
      const workspaceRoot = dirname(projectRoot)
      const entries = await readdir(workspaceRoot, { withFileTypes: true }).catch(() => [])
      const candidates = new Set<string>([projectRoot])
      for (const entry of entries) if (entry.isDirectory()) candidates.add(resolve(workspaceRoot, entry.name))
      const childEntries = await readdir(projectRoot, { withFileTypes: true }).catch(() => [])
      for (const entry of childEntries) if (entry.isDirectory() && !entry.name.startsWith('.')) candidates.add(resolve(projectRoot, entry.name))
      const projects: Array<Record<string, unknown>> = []
      for (const root of candidates) {
        if (!existsSync(join(root, '.webnovel', 'state.json'))) continue
        const state = await readFile(join(root, '.webnovel', 'state.json'), 'utf8').then(value => JSON.parse(value) as Record<string, any>).catch(() => undefined)
        if (!state) continue
        const info = await stat(join(root, '.webnovel', 'state.json')).catch(() => undefined)
        projects.push({
          project_root: root,
          title: String(state.project_info?.title || state.title || root.split(/[\\/]/).pop() || '未命名小说'),
          current_chapter: Number(state.progress?.current_chapter || 0),
          total_words: Number(state.progress?.total_words || 0),
          active: resolve(root) === projectRoot,
          updated_at: info?.mtime.toISOString() || '',
        })
      }
      return projects.sort((left, right) => Number(right.active) - Number(left.active) || String(right.updated_at).localeCompare(String(left.updated_at)))
    })
    app.get('/api/writer/projects/trash', () => listTrashedProjects(dirname(projectRoot)))
    app.post('/api/writer/projects/trash', async request => {
      if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid')
      const root = resolve(String((request.body as Record<string, unknown>).project_root || '').trim())
      if (root === projectRoot) throw app.httpErrors.conflict('当前正在运行的小说不能删除，请先进入另一部小说')
      try {
        const result = await trashProject(dirname(projectRoot), root, projectRoot)
        return { ...result, backed_up: true }
      } catch (error) {
        throw app.httpErrors.badRequest(error instanceof Error ? error.message : String(error))
      }
    })
    app.post('/api/writer/projects/trash/:id/restore', async request => {
      if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid')
      try {
        return await restoreTrashedProject(dirname(projectRoot), (request.params as { id: string }).id)
      } catch (error) {
        throw app.httpErrors.conflict(error instanceof Error ? error.message : String(error))
      }
    })
    app.post('/api/writer/projects/trash/:id/purge', async request => {
      if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid')
      try {
        const confirmation = String((request.body as Record<string, unknown>).confirmation || '')
        const result = await purgeTrashedProject(dirname(projectRoot), (request.params as { id: string }).id, confirmation)
        return { ...result, permanently_deleted: true }
      } catch (error) {
        throw app.httpErrors.badRequest(error instanceof Error ? error.message : String(error))
      }
    })
    app.post('/api/writer/projects/activate', async request => {
      if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid')
      const root = resolve(String((request.body as Record<string, unknown>).project_root || '').trim())
      const report = await inspectExistingProject(root)
      if (!report.valid_project) throw app.httpErrors.badRequest('目标目录不是有效的小说项目')
      if (root === projectRoot) return { switching: false, active: true, project_root: root, title: report.title }
      if (!options.switchProject) throw app.httpErrors.serviceUnavailable('当前启动方式不支持自动切换项目，请使用统一启动命令')
      await useProject(root, dirname(projectRoot))
      await options.switchProject(root)
      return { switching: true, active: false, project_root: root, title: report.title }
    })
    app.post('/api/writer/projects/import-directory', async (request, reply) => {
      if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid')
      const body = request.body as Record<string, unknown>
      const uploadId = String(body.upload_id || '')
      if (!/^[0-9a-f-]{36}$/i.test(uploadId)) throw app.httpErrors.badRequest('无效的项目上传会话')
      try {
        const dossier = await stageUploadedProject(join(webnovelDir, 'imports'), uploadId, {
          ignoredFileCount: Number(body.ignored_file_count || 0),
          systemMarkers: Array.isArray(body.system_markers) ? body.system_markers.map(String) : [],
        })
        return workflowService!.start({
          type: 'project_import_inspect',
          execution_mode: 'agent',
          payload: {
            upload_id: uploadId,
            workspace_root: String(body.workspace_root || dirname(projectRoot)),
            root_name: dossier.metadata.root_name,
            deterministic_report: dossier.deterministic_report,
          },
        })
      } catch (error) {
        return reply.code(500).send({ detail: `项目目录上传或临时结构恢复失败：${error instanceof Error ? error.message : String(error)}` })
      }
    })
    app.post('/api/writer/projects/use', async (request, reply) => {
      if (request.headers['x-csrf-token'] !== csrf) throw app.httpErrors.forbidden('CSRF token invalid')
      const body = request.body as Record<string, unknown>, root = String(body.project_root || '').trim()
      if (!root) throw app.httpErrors.badRequest('请输入已有项目目录')
      let report
      try {
        report = body.initialize_legacy === true
          ? await initializeLegacyProject(root)
          : body.repair === true
            ? await repairExistingProject(root)
            : await inspectExistingProject(root)
      } catch (error) {
        return reply.code(500).send({ detail: `项目备份、初始化或结构修复失败：${error instanceof Error ? error.message : String(error)}` })
      }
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
      workflowUpdated: workflow => workflowService!.publishWorkflow(workflow),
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
