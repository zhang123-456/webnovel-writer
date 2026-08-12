import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { StoredAgentSession, StoredApproval, WriterStore } from '../server/writer-store.js'
import { AgentError } from './agent-errors.js'
import { createWebnovelDomainTools } from './domain-tools/index.js'
import { adaptPiEvent } from './pi-event-adapter.js'
import { SAFE_SYSTEM_PROMPT } from './pi-sdk-backend.js'
import type { AgentBackend, AgentHandle, AgentMode, AgentSessionRecord, AgentSessionState, StableAgentEvent, ThinkingLevel } from './pi-types.js'
import { THINKING_LEVELS } from './pi-types.js'

interface LiveSession {
  handle: AgentHandle
  unsubscribe: () => void
  promptTail: Promise<void>
}

export interface CreateSessionInput {
  mode?: AgentMode | undefined
  model?: { provider: string; modelId: string } | undefined
  thinkingLevel?: ThinkingLevel | undefined
  title?: string | undefined
}

const asRecord = (row: StoredAgentSession): AgentSessionRecord => ({ ...row, rag_enabled: Number(row.rag_enabled || 0), thinking_level: row.thinking_level as ThinkingLevel })

export class PiSessionService {
  private readonly projectRoot: string
  private readonly sessionDir: string
  private readonly live = new Map<string, LiveSession>()
  private readonly listeners = new Map<string, Set<(event: StableAgentEvent) => void>>()
  private readonly buffers = new Map<string, StableAgentEvent[]>()
  private closed = false

  constructor(projectRoot: string, private readonly writer: WriterStore, private readonly backend: AgentBackend, private readonly ragSearch?: (query: string, limit: number, chapter?: number) => Promise<Record<string, unknown>>, private readonly memoryContext?: (chapter: number, windowSize?: number) => Promise<Record<string, unknown>>) {
    this.projectRoot = resolve(projectRoot)
    this.sessionDir = join(this.projectRoot, '.webnovel', 'pi-sessions')
  }

  capabilities(): Record<string, unknown> {
    return {
      enabled: !this.closed,
      modes: ['chat', 'agent'],
      thinking_levels: THINKING_LEVELS,
      tool_profile: 'webnovel-safe',
      tools: ['story_status', 'story_context', 'story_search', 'story_plan', 'story_draft', 'story_review', 'story_propose_commit', 'story_commit_with_approval', 'story_backup'],
      raw_tools_disabled: ['bash', 'edit', 'write', 'read', 'grep', 'find', 'ls'],
      arbitrary_cwd: false,
      approval_required: ['plan.apply', 'draft.finalize', 'project.backup'],
    }
  }

  async models() {
    const models = await this.backend.models()
    return [...models].sort((left, right) => {
      if (left.configured !== right.configured) return left.configured ? -1 : 1
      const providerOrder = left.provider.localeCompare(right.provider)
      return providerOrder || left.model_id.localeCompare(right.model_id)
    })
  }

  ownsProjectRoot(projectRoot: string): boolean { return resolve(projectRoot) === this.projectRoot }

  list(limit = 50): AgentSessionRecord[] {
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.floor(limit))) : 50
    return this.writer.agentSessions(this.projectRoot, safeLimit).map(asRecord)
  }

  approvals(status?: string): StoredApproval[] { return this.writer.approvals(this.projectRoot, status) }

  private emit(event: StableAgentEvent): void {
    const buffer = this.buffers.get(event.session_id) || []
    buffer.push(event)
    if (buffer.length > 200) buffer.splice(0, buffer.length - 200)
    this.buffers.set(event.session_id, buffer)
    for (const listener of this.listeners.get(event.session_id) || []) listener(event)
  }

  private approvalEvent(sessionId: string, approval: StoredApproval): void {
    this.emit({ id: randomUUID(), session_id: sessionId, type: 'approval.required', at: new Date().toISOString(), data: { approval } })
  }

  subscribe(sessionId: string, listener: (event: StableAgentEvent) => void, lastEventId?: string): () => void {
    this.requireRecord(sessionId)
    const listeners = this.listeners.get(sessionId) || new Set()
    listeners.add(listener)
    this.listeners.set(sessionId, listeners)
    const buffered = this.buffers.get(sessionId) || []
    const start = lastEventId ? Math.max(0, buffered.findIndex(item => item.id === lastEventId) + 1) : buffered.length
    for (const event of buffered.slice(start)) listener(event)
    return () => {
      listeners.delete(listener)
      if (!listeners.size) this.listeners.delete(sessionId)
    }
  }

  private requireRecord(id: string): StoredAgentSession {
    const value = this.writer.agentSession(id)
    if (!value || value.project_root !== this.projectRoot) throw new AgentError('agent_session_not_found', 'Agent 会话不存在', 404)
    return value
  }

  private persistFromHandle(record: StoredAgentSession, handle: AgentHandle, status?: StoredAgentSession['status'], error = ''): StoredAgentSession {
    const state = handle.state(), now = new Date().toISOString()
    const value: StoredAgentSession = {
      ...record,
      session_file: state.sessionFile,
      status: status || (state.isStreaming ? 'running' : 'idle'),
      model_provider: state.model?.provider || record.model_provider,
      model_id: state.model?.modelId || record.model_id,
      thinking_level: state.thinkingLevel,
      last_error: error,
      updated_at: now,
    }
    this.writer.upsertAgentSession(value)
    return value
  }

  private attach(record: StoredAgentSession, handle: AgentHandle): LiveSession {
    const unsubscribe = handle.subscribe(raw => {
      const event = adaptPiEvent(record.id, raw)
      if (event) {
        if (event.type === 'run.started') this.persistFromHandle(record, handle, 'running')
        if (event.type === 'run.completed') this.persistFromHandle(record, handle, 'idle')
        if (event.type === 'run.failed') this.persistFromHandle(record, handle, 'failed', String(event.data.error || 'Agent run failed'))
        this.emit(event)
      }
    })
    const live = { handle, unsubscribe, promptTail: Promise.resolve() }
    this.live.set(record.id, live)
    return live
  }

  private async open(record: StoredAgentSession): Promise<LiveSession> {
    const current = this.live.get(record.id)
    if (current) return current
    // Pi delays the first JSONL flush until the session has a persisted turn.
    // A newly-created, still-empty session therefore has a future session_file path
    // that does not exist yet; recreate that empty session with the same id.
    const restorableSessionFile = record.session_file && existsSync(record.session_file) ? record.session_file : ''
    const tools = createWebnovelDomainTools({ projectRoot: this.projectRoot, sessionId: record.id, writer: this.writer, onApproval: approval => this.approvalEvent(record.id, approval), ...(this.ragSearch ? { ragSearch: this.ragSearch } : {}), ...(this.memoryContext ? { memoryContext: this.memoryContext } : {}) })
    const handle = await this.backend.create({
      sessionId: record.id,
      projectRoot: this.projectRoot,
      sessionDir: this.sessionDir,
      ...(restorableSessionFile ? { sessionFile: restorableSessionFile } : {}),
      ...(record.model_provider && record.model_id ? { model: { provider: record.model_provider, modelId: record.model_id } } : {}),
      thinkingLevel: record.thinking_level as ThinkingLevel,
      tools,
      systemPrompt: SAFE_SYSTEM_PROMPT,
    })
    this.persistFromHandle(record, handle)
    return this.attach(record, handle)
  }

  async create(input: CreateSessionInput = {}): Promise<AgentSessionState> {
    if (this.closed) throw new AgentError('agent_internal_error', 'Agent 服务已经关闭', 503)
    const thinking = input.thinkingLevel || 'medium'
    if (!THINKING_LEVELS.includes(thinking)) throw new AgentError('agent_bad_request', '无效 thinking level')
    const id = randomUUID(), now = new Date().toISOString()
    const record: StoredAgentSession = {
      id, project_root: this.projectRoot, session_file: '', mode: input.mode || 'agent', status: 'idle',
      model_provider: input.model?.provider || '', model_id: input.model?.modelId || '', thinking_level: thinking,
      title: String(input.title || '').slice(0, 120), last_error: '', created_at: now, updated_at: now,
      rag_enabled: 0,
    }
    this.writer.upsertAgentSession(record)
    try {
      const live = await this.open(record)
      this.emit({ id: randomUUID(), session_id: id, type: 'session.ready', at: new Date().toISOString(), data: { active_tools: live.handle.state().activeTools } })
      return this.get(id)
    } catch (error) {
      this.writer.deleteAgentSession(id)
      throw error
    }
  }

  async get(id: string): Promise<AgentSessionState> {
    const record = this.requireRecord(id), live = await this.open(record), state = live.handle.state()
    return {
      ...asRecord(this.persistFromHandle(record, live.handle)),
      is_streaming: state.isStreaming,
      is_compacting: state.isCompacting,
      messages: state.messages,
      context_usage: state.contextUsage,
      active_tools: state.activeTools,
      processing_logs: this.writer.agentAudit(id, 100),
    }
  }

  async prompt(id: string, message: string): Promise<{ accepted: true; session_id: string }> {
    const clean = message.trim()
    if (!clean || clean.length > 100_000) throw new AgentError('agent_bad_request', '消息为空或超过 100000 字符')
    const record = this.requireRecord(id), live = await this.open(record)
    const run = async () => {
      this.persistFromHandle(record, live.handle, 'running')
      try {
        let prompt = clean
        if (record.rag_enabled && this.ragSearch) {
          const query = clean.replace(/\[AGENT_REFERENCE_CONTEXT\][\s\S]*?\[\/AGENT_REFERENCE_CONTEXT\]/g, '').slice(0, 200).trim() || clean.slice(0, 200)
          const context = await this.ragSearch(query, 8)
          prompt = `${clean}\n\n[AUTO_RAG_CONTEXT]\n本会话已开启自动故事检索。以下是 story_search 的实际检索结果，请优先依据结果回答；若发生降级请明确说明。\n${JSON.stringify(context)}\n[/AUTO_RAG_CONTEXT]`
        }
        await live.handle.prompt(prompt); this.persistFromHandle(record, live.handle, 'idle')
      }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.persistFromHandle(record, live.handle, 'failed', message)
        this.emit({ id: randomUUID(), session_id: id, type: 'run.failed', at: new Date().toISOString(), data: { error: message } })
      }
    }
    live.promptTail = live.promptTail.then(run, run)
    return { accepted: true, session_id: id }
  }

  async setRagEnabled(id: string, enabled: boolean): Promise<AgentSessionState> {
    const record = this.requireRecord(id)
    this.writer.setAgentSessionRag(id, enabled)
    this.writer.audit(id, record.project_root, 'session.rag_changed', { enabled })
    return this.get(id)
  }

  async steer(id: string, message: string): Promise<void> { await (await this.open(this.requireRecord(id))).handle.steer(message.trim()) }
  async followUp(id: string, message: string): Promise<void> { await (await this.open(this.requireRecord(id))).handle.followUp(message.trim()) }
  async abort(id: string): Promise<void> {
    const live = await this.open(this.requireRecord(id)); await live.handle.abort()
    this.persistFromHandle(this.requireRecord(id), live.handle, 'idle')
    this.emit({ id: randomUUID(), session_id: id, type: 'run.aborted', at: new Date().toISOString(), data: {} })
  }
  async compact(id: string, instructions?: string): Promise<void> { await (await this.open(this.requireRecord(id))).handle.compact(instructions) }

  async remove(id: string): Promise<void> {
    const record = this.requireRecord(id), live = this.live.get(id)
    if (record.status === 'running' || live?.handle.state().isStreaming) throw new AgentError('agent_busy', '正在对话或排队执行的会话不能删除，请等待完成或先中止', 409)
    live?.unsubscribe(); live?.handle.dispose(); this.live.delete(id); this.writer.deleteAgentSession(id)
    this.emit({ id: randomUUID(), session_id: id, type: 'session.closed', at: new Date().toISOString(), data: {} })
    this.writer.audit(id, record.project_root, 'session.deleted', {})
  }

  async close(): Promise<void> {
    this.closed = true
    for (const [id, live] of this.live) {
      if (live.handle.state().isStreaming) await live.handle.abort().catch(() => {})
      live.unsubscribe(); live.handle.dispose(); this.live.delete(id)
    }
    await this.backend.close()
  }
}
