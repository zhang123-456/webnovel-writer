import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

export interface Draft {
  project_root: string
  chapter: number
  content: string
  revision: number
  sha256: string
  reviewed_sha256: string
  review: Record<string, unknown>
  updated_at: string
}

export interface StoredAgentSession {
  id: string
  project_root: string
  session_file: string
  mode: 'chat' | 'agent'
  status: 'idle' | 'running' | 'failed' | 'closed'
  model_provider: string
  model_id: string
  thinking_level: string
  title: string
  last_error: string
  created_at: string
  updated_at: string
  rag_enabled: number
  auto_approve?: number
  active_tools?: string[] | null
}

export interface StoredApproval {
  id: string
  session_id: string
  project_root: string
  operation: string
  status: 'pending' | 'approved' | 'rejected' | 'expired'
  payload: Record<string, unknown>
  result: Record<string, unknown>
  expires_at: string
  created_at: string
  resolved_at: string
}

export class WriterStore {
  readonly db: DatabaseSync
  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS drafts (
        project_root TEXT NOT NULL, chapter INTEGER NOT NULL, content TEXT NOT NULL,
        revision INTEGER NOT NULL, sha256 TEXT NOT NULL, reviewed_sha256 TEXT NOT NULL DEFAULT '',
        review_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL,
        PRIMARY KEY(project_root, chapter)
      );
      CREATE TABLE IF NOT EXISTS workflows (
        id TEXT PRIMARY KEY, type TEXT NOT NULL, project_root TEXT NOT NULL, status TEXT NOT NULL,
        stage TEXT NOT NULL, progress INTEGER NOT NULL, request_json TEXT NOT NULL,
        result_json TEXT NOT NULL, error TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS llm_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT, workflow_id TEXT, project_root TEXT, task TEXT,
        model TEXT, prefix_id TEXT, hit_tokens INTEGER DEFAULT 0, miss_tokens INTEGER DEFAULT 0,
        completion_tokens INTEGER DEFAULT 0, latency_ms INTEGER DEFAULT 0,
        estimated_cost_usd REAL DEFAULT 0, is_warmup INTEGER DEFAULT 0, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_sessions (
        id TEXT PRIMARY KEY, project_root TEXT NOT NULL, session_file TEXT NOT NULL,
        mode TEXT NOT NULL, status TEXT NOT NULL, model_provider TEXT NOT NULL,
        model_id TEXT NOT NULL, thinking_level TEXT NOT NULL, title TEXT NOT NULL,
        last_error TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_sessions_project_updated
        ON agent_sessions(project_root, updated_at DESC);
      CREATE TABLE IF NOT EXISTS agent_approvals (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, project_root TEXT NOT NULL,
        operation TEXT NOT NULL, status TEXT NOT NULL, payload_json TEXT NOT NULL,
        result_json TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL,
        resolved_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
        project_root TEXT NOT NULL, event_type TEXT NOT NULL, payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `)
    const sessionColumns = new Set((this.db.prepare('PRAGMA table_info(agent_sessions)').all() as Array<{ name: string }>).map(column => column.name))
    if (!sessionColumns.has('rag_enabled')) this.db.exec('ALTER TABLE agent_sessions ADD COLUMN rag_enabled INTEGER NOT NULL DEFAULT 0')
    if (!sessionColumns.has('auto_approve')) this.db.exec('ALTER TABLE agent_sessions ADD COLUMN auto_approve INTEGER NOT NULL DEFAULT 0')
    if (!sessionColumns.has('active_tools_json')) this.db.exec('ALTER TABLE agent_sessions ADD COLUMN active_tools_json TEXT')
  }

  settings(): Record<string, unknown> {
    return Object.fromEntries((this.db.prepare('SELECT key,value FROM settings').all() as Array<{key: string; value: string}>).map(row => {
      try { return [row.key, JSON.parse(row.value)] } catch { return [row.key, row.value] }
    }))
  }

  saveSettings(value: Record<string, unknown>): void {
    const statement = this.db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    this.db.exec('BEGIN')
    try {
      for (const [key, item] of Object.entries(value)) statement.run(key, JSON.stringify(item))
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  deleteSettings(keys: string[]): void {
    const statement = this.db.prepare('DELETE FROM settings WHERE key=?')
    this.db.exec('BEGIN')
    try {
      for (const key of keys) statement.run(key)
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  draft(projectRoot: string, chapter: number): Draft {
    const row = this.db.prepare('SELECT * FROM drafts WHERE project_root=? AND chapter=?').get(projectRoot, chapter) as Record<string, unknown> | undefined
    if (!row) return { project_root: projectRoot, chapter, content: '', revision: 0, sha256: createHash('sha256').update('').digest('hex'), reviewed_sha256: '', review: {}, updated_at: new Date().toISOString() }
    return { project_root: String(row.project_root), chapter: Number(row.chapter), content: String(row.content), revision: Number(row.revision), sha256: String(row.sha256), reviewed_sha256: String(row.reviewed_sha256), review: JSON.parse(String(row.review_json || '{}')), updated_at: String(row.updated_at) }
  }

  draftSummaries(projectRoot: string): Array<{ chapter: number; revision: number; word_count: number; updated_at: string }> {
    return (this.db.prepare('SELECT chapter,revision,length(content) AS word_count,updated_at FROM drafts WHERE project_root=? ORDER BY chapter ASC').all(projectRoot) as Array<Record<string, unknown>>).map(row => ({
      chapter: Number(row.chapter),
      revision: Number(row.revision),
      word_count: Number(row.word_count || 0),
      updated_at: String(row.updated_at || ''),
    }))
  }

  saveDraft(projectRoot: string, chapter: number, content: string, baseRevision: number): Draft {
    const current = this.draft(projectRoot, chapter)
    if (current.revision !== baseRevision) throw new Error(`草稿版本冲突：当前 revision=${current.revision}`)
    const revision = current.revision + 1
    const sha = createHash('sha256').update(content).digest('hex')
    const now = new Date().toISOString()
    this.db.prepare(`INSERT INTO drafts VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(project_root,chapter) DO UPDATE SET content=excluded.content,revision=excluded.revision,sha256=excluded.sha256,reviewed_sha256='',review_json='{}',updated_at=excluded.updated_at`).run(projectRoot, chapter, content, revision, sha, '', '{}', now)
    return this.draft(projectRoot, chapter)
  }

  syncFinalizedDraftContent(projectRoot: string, chapter: number, content: string): Draft {
    const current = this.draft(projectRoot, chapter)
    if (!current.revision) return current
    const sha = createHash('sha256').update(content).digest('hex')
    const reviewedSha = current.reviewed_sha256 === current.sha256 ? sha : current.reviewed_sha256
    this.db.prepare('UPDATE drafts SET content=?,sha256=?,reviewed_sha256=?,updated_at=? WHERE project_root=? AND chapter=?')
      .run(content, sha, reviewedSha, new Date().toISOString(), projectRoot, chapter)
    return this.draft(projectRoot, chapter)
  }

  deleteDraft(projectRoot: string, chapter: number): boolean {
    const result = this.db.prepare('DELETE FROM drafts WHERE project_root=? AND chapter=?').run(projectRoot, chapter)
    return Number(result.changes) > 0
  }

  saveReview(projectRoot: string, chapter: number, review: Record<string, unknown>, expectedRevision: number): Draft {
    const current = this.draft(projectRoot, chapter)
    if (current.revision !== expectedRevision) throw new Error(`草稿版本冲突：当前 revision=${current.revision}`)
    if (!current.content.trim()) throw new Error('空草稿不能审查')
    this.db.prepare('UPDATE drafts SET reviewed_sha256=?,review_json=?,updated_at=? WHERE project_root=? AND chapter=?')
      .run(current.sha256, JSON.stringify(review), new Date().toISOString(), projectRoot, chapter)
    return this.draft(projectRoot, chapter)
  }

  upsertAgentSession(value: StoredAgentSession): void {
    this.db.prepare(`INSERT INTO agent_sessions(id,project_root,session_file,mode,status,model_provider,model_id,thinking_level,title,last_error,created_at,updated_at,rag_enabled,auto_approve,active_tools_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET session_file=excluded.session_file,status=excluded.status,
      model_provider=excluded.model_provider,model_id=excluded.model_id,
      thinking_level=excluded.thinking_level,title=excluded.title,last_error=excluded.last_error,
      updated_at=excluded.updated_at,rag_enabled=excluded.rag_enabled,auto_approve=excluded.auto_approve,active_tools_json=excluded.active_tools_json`).run(
      value.id, value.project_root, value.session_file, value.mode, value.status,
      value.model_provider, value.model_id, value.thinking_level, value.title,
      value.last_error, value.created_at, value.updated_at, value.rag_enabled || 0, value.auto_approve || 0,
      value.active_tools === undefined ? null : JSON.stringify(value.active_tools),
    )
  }

  setAgentSessionRag(id: string, enabled: boolean): void {
    this.db.prepare('UPDATE agent_sessions SET rag_enabled=?,updated_at=? WHERE id=?').run(enabled ? 1 : 0, new Date().toISOString(), id)
  }

  setAgentSessionAutoApprove(id: string, enabled: boolean): void {
    this.db.prepare('UPDATE agent_sessions SET auto_approve=?,updated_at=? WHERE id=?').run(enabled ? 1 : 0, new Date().toISOString(), id)
  }

  setAgentSessionTools(id: string, toolNames: string[]): void {
    this.db.prepare('UPDATE agent_sessions SET active_tools_json=?,updated_at=? WHERE id=?').run(JSON.stringify(toolNames), new Date().toISOString(), id)
  }

  private agentSessionRow(row: Record<string, unknown> | undefined): StoredAgentSession | undefined {
    if (!row) return undefined
    let activeTools: string[] | null = null
    if (typeof row.active_tools_json === 'string' && row.active_tools_json) {
      try { const parsed = JSON.parse(row.active_tools_json); if (Array.isArray(parsed)) activeTools = parsed.map(String) } catch { activeTools = null }
    }
    const value = { ...row, active_tools: activeTools, active_tools_json: undefined } as unknown as StoredAgentSession
    return value
  }

  agentSession(id: string): StoredAgentSession | undefined {
    return this.agentSessionRow(this.db.prepare('SELECT * FROM agent_sessions WHERE id=?').get(id) as Record<string, unknown> | undefined)
  }

  agentSessions(projectRoot: string, limit = 50): StoredAgentSession[] {
    return (this.db.prepare('SELECT * FROM agent_sessions WHERE project_root=? ORDER BY updated_at DESC LIMIT ?')
      .all(projectRoot, limit) as Array<Record<string, unknown>>).map(row => this.agentSessionRow(row)!) as StoredAgentSession[]
  }

  deleteAgentSession(id: string): void {
    this.db.prepare('DELETE FROM agent_sessions WHERE id=?').run(id)
  }

  createApproval(sessionId: string, projectRoot: string, operation: string, payload: Record<string, unknown>, ttlMs = 60 * 60_000): StoredApproval {
    const id = randomUUID(), createdAt = new Date(), expiresAt = new Date(createdAt.getTime() + ttlMs)
    const value: StoredApproval = { id, session_id: sessionId, project_root: projectRoot, operation, status: 'pending', payload, result: {}, expires_at: expiresAt.toISOString(), created_at: createdAt.toISOString(), resolved_at: '' }
    this.db.prepare('INSERT INTO agent_approvals VALUES(?,?,?,?,?,?,?,?,?,?)').run(id, sessionId, projectRoot, operation, 'pending', JSON.stringify(payload), '{}', value.expires_at, value.created_at, '')
    this.audit(sessionId, projectRoot, 'approval.created', { approval_id: id, operation, payload })
    return value
  }

  approval(id: string): StoredApproval | undefined {
    const row = this.db.prepare('SELECT * FROM agent_approvals WHERE id=?').get(id) as Record<string, unknown> | undefined
    if (!row) return undefined
    return { ...row, payload: JSON.parse(String(row.payload_json)), result: JSON.parse(String(row.result_json)), payload_json: undefined, result_json: undefined } as unknown as StoredApproval
  }

  approvals(projectRoot: string, status?: string): StoredApproval[] {
    this.db.prepare("UPDATE agent_approvals SET status='expired',resolved_at=? WHERE project_root=? AND status='pending' AND expires_at<=?")
      .run(new Date().toISOString(), projectRoot, new Date().toISOString())
    const rows = (status
      ? this.db.prepare('SELECT * FROM agent_approvals WHERE project_root=? AND status=? ORDER BY created_at DESC').all(projectRoot, status)
      : this.db.prepare('SELECT * FROM agent_approvals WHERE project_root=? ORDER BY created_at DESC').all(projectRoot)) as Record<string, unknown>[]
    return rows.map(row => ({ ...row, payload: JSON.parse(String(row.payload_json)), result: JSON.parse(String(row.result_json)), payload_json: undefined, result_json: undefined } as unknown as StoredApproval))
  }

  resolveApproval(id: string, status: 'approved' | 'rejected' | 'expired', result: Record<string, unknown>): StoredApproval {
    const current = this.approval(id)
    if (!current) throw new Error('待确认操作不存在')
    const resolvedAt = new Date().toISOString()
    this.db.prepare('UPDATE agent_approvals SET status=?,result_json=?,resolved_at=? WHERE id=?').run(status, JSON.stringify(result), resolvedAt, id)
    this.audit(current.session_id, current.project_root, `approval.${status}`, { approval_id: id, result })
    return this.approval(id)!
  }

  audit(sessionId: string, projectRoot: string, eventType: string, payload: Record<string, unknown>): void {
    this.db.prepare('INSERT INTO agent_audit(session_id,project_root,event_type,payload_json,created_at) VALUES(?,?,?,?,?)')
      .run(sessionId, projectRoot, eventType, JSON.stringify(payload), new Date().toISOString())
  }

  agentAudit(sessionId: string, limit = 100): Array<Record<string, unknown>> {
    const rows = this.db.prepare('SELECT id,event_type,payload_json,created_at FROM agent_audit WHERE session_id=? ORDER BY id DESC LIMIT ?').all(sessionId, Math.max(1, Math.min(500, limit))) as Array<Record<string, unknown>>
    return rows.map(row => {
      let payload: unknown = {}
      try { payload = JSON.parse(String(row.payload_json || '{}')) } catch { /* malformed historical record */ }
      return { id: row.id, event_type: row.event_type, payload, created_at: row.created_at }
    })
  }

  close(): void { this.db.close() }

  createWorkflow(projectRoot: string, request: Record<string, unknown>): Record<string, unknown> {
    const id = randomUUID(), now = new Date().toISOString()
    const row = { id, type: String(request.type || ''), project_root: projectRoot, status: 'queued', stage: 'queued', progress: 0, request, result: {}, error: '', created_at: now, updated_at: now }
    this.db.prepare('INSERT INTO workflows VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id, row.type, projectRoot, row.status, row.stage, row.progress, JSON.stringify(request), '{}', '', now, now)
    return row
  }

  updateWorkflow(projectRoot: string, id: string, changes: {
    status?: string
    stage?: string
    progress?: number
    result?: Record<string, unknown>
    error?: string
  }): Record<string, unknown> {
    const current = this.workflow(projectRoot, id)
    if (!current) throw new Error(`Workflow not found: ${id}`)
    const status = changes.status ?? String(current.status)
    const stage = changes.stage ?? String(current.stage)
    const progress = changes.progress ?? Number(current.progress)
    const result = changes.result ?? current.result as Record<string, unknown>
    const error = changes.error ?? String(current.error || '')
    this.db.prepare('UPDATE workflows SET status=?,stage=?,progress=?,result_json=?,error=?,updated_at=? WHERE project_root=? AND id=?')
      .run(status, stage, progress, JSON.stringify(result), error, new Date().toISOString(), projectRoot, id)
    return this.workflow(projectRoot, id)!
  }

  deleteWorkflow(projectRoot: string, id: string): boolean {
    const result = this.db.prepare('DELETE FROM workflows WHERE project_root=? AND id=?').run(projectRoot, id)
    return Number(result.changes) > 0
  }

  failQueuedWorkflows(projectRoot: string, reason: string): number {
    const result = this.db.prepare("UPDATE workflows SET status='failed',stage='failed',error=?,updated_at=? WHERE project_root=? AND status IN ('queued','running')")
      .run(reason, new Date().toISOString(), projectRoot)
    return Number(result.changes)
  }

  settleNonInteractiveAwaitingWorkflows(projectRoot: string): number {
    const result = this.db.prepare(`UPDATE workflows SET status='completed',progress=100,updated_at=?
      WHERE project_root=? AND status='awaiting_user' AND stage IN ('edit_draft','re_review_failed','chapter_outline_required')`)
      .run(new Date().toISOString(), projectRoot)
    return Number(result.changes)
  }

  recordUsage(value: {
    workflow_id: string
    project_root: string
    task: string
    model: string
    prefix_id?: string
    prompt_cache_hit_tokens?: number
    prompt_cache_miss_tokens?: number
    completion_tokens?: number
    latency_ms?: number
    estimated_cost_usd?: number
    is_warmup?: boolean
  }): void {
    this.db.prepare(`INSERT INTO llm_usage(workflow_id,project_root,task,model,prefix_id,hit_tokens,miss_tokens,
      completion_tokens,latency_ms,estimated_cost_usd,is_warmup,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      value.workflow_id, value.project_root, value.task, value.model, value.prefix_id || '',
      value.prompt_cache_hit_tokens || 0, value.prompt_cache_miss_tokens || 0,
      value.completion_tokens || 0, value.latency_ms || 0, value.estimated_cost_usd || 0,
      value.is_warmup ? 1 : 0, new Date().toISOString(),
    )
  }

  usageSummary(projectRoot: string, limit = 20): Record<string, unknown> {
    const recent = this.db.prepare('SELECT * FROM llm_usage WHERE project_root=? ORDER BY id DESC LIMIT ?')
      .all(projectRoot, Math.max(1, Math.min(200, limit))) as Array<Record<string, unknown>>
    const totals = this.db.prepare(`SELECT COALESCE(SUM(hit_tokens),0) AS hit_tokens,
      COALESCE(SUM(miss_tokens),0) AS miss_tokens,COALESCE(SUM(completion_tokens),0) AS completion_tokens,
      COALESCE(SUM(estimated_cost_usd),0) AS estimated_cost_usd FROM llm_usage WHERE project_root=?`).get(projectRoot) as Record<string, unknown>
    const rates = recent
      .filter(row => !Number(row.is_warmup) && Number(row.hit_tokens) + Number(row.miss_tokens) > 0)
      .map(row => Number(row.hit_tokens) / (Number(row.hit_tokens) + Number(row.miss_tokens)))
      .sort((left, right) => left - right)
    const hit = Number(totals.hit_tokens), miss = Number(totals.miss_tokens)
    return {
      recent,
      totals,
      recent_median_hit_rate: rates.length ? rates[Math.floor(rates.length / 2)] : 0,
      total_hit_tokens: hit,
      total_miss_tokens: miss,
      total_completion_tokens: Number(totals.completion_tokens),
      estimated_cost_usd: Number(totals.estimated_cost_usd),
      total_hit_rate: hit + miss ? hit / (hit + miss) : 0,
      target_hit_rate: 0.6,
    }
  }

  workflows(projectRoot: string, limit = 20): Record<string, unknown>[] {
    const rows = this.db.prepare('SELECT * FROM workflows WHERE project_root=? ORDER BY created_at DESC LIMIT ?').all(projectRoot, limit) as Record<string, unknown>[]
    return rows.map(row => ({ ...row, request: JSON.parse(String(row.request_json)), result: JSON.parse(String(row.result_json)), request_json: undefined, result_json: undefined }))
  }

  workflow(projectRoot: string, id: string): Record<string, unknown> | undefined {
    const row = this.db.prepare('SELECT * FROM workflows WHERE project_root=? AND id=?').get(projectRoot, id) as Record<string, unknown> | undefined
    if (!row) return undefined
    return { ...row, request: JSON.parse(String(row.request_json)), result: JSON.parse(String(row.result_json)), request_json: undefined, result_json: undefined }
  }
}
