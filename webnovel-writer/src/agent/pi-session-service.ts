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
  pending: number
  running: boolean
  queueGeneration: number
  currentAutoApprove: boolean
  currentApprovalPassthrough: boolean
}

interface ApprovalWaiter {
  sessionId: string
  resolve: (approval: StoredApproval) => void
  reject: (error: Error) => void
}

interface ApprovalBarrier { sessionId: string; promise: Promise<void>; resolve: () => void; reject: (error: Error) => void }

export interface CreateSessionInput {
  mode?: AgentMode | undefined
  model?: { provider: string; modelId: string } | undefined
  thinkingLevel?: ThinkingLevel | undefined
  title?: string | undefined
  fresh?: boolean | undefined
}

const asRecord = (row: StoredAgentSession): AgentSessionRecord => ({ ...row, rag_enabled: Number(row.rag_enabled || 0), auto_approve: Number(row.auto_approve || 0), thinking_level: row.thinking_level as ThinkingLevel })
const MAIN_SESSION_TITLE = '创作主会话'
const DEFAULT_CONTEXT_LIMIT = 1_000_000
const NORMAL_COMPACT_PERCENT = 85
const LARGE_TASK_COMPACT_PERCENT = 80
const PROJECTED_SAFETY_PERCENT = 90

const LARGE_TASK_MARKERS = ['WEBNOVEL_CHARACTER_ATLAS_ANALYSIS', 'WEBNOVEL_IMPORT_ANALYSIS', '整本小说', '项目完整性', '角色图鉴重建']
const FILE_OPERATION_MARKERS = ['重命名', '改名', '移动文件', '移动文档', '读取文件', '读取文档', '写入文件', '写入文档', '修改文件', '修改文档', '新建文件', '新建文档', '浏览目录', '列出文件']
const RUNTIME_FILE_TOOL_CONTEXT = `[RUNTIME_FILE_TOOL_CAPABILITIES]
这是服务端实时能力声明，优先于历史对话中的旧结论：当前会话已经激活 story_file_list、story_file_read、story_file_write、story_file_rename。
如需确定现有文件名，先调用 story_file_list；读取内容调用 story_file_read；创建或更新项目文档调用 story_file_write；重命名或移动项目文档必须调用 story_file_rename。
不得回答“没有文件重命名功能”“无法操作文件”或要求作者手动操作。仅当工具实际返回错误时，才解释该次调用的具体错误。
[/RUNTIME_FILE_TOOL_CAPABILITIES]`

export function injectRuntimeFileToolContext(prompt: string): string {
  if (!FILE_OPERATION_MARKERS.some(marker => prompt.includes(marker))) return prompt
  if (prompt.includes('[RUNTIME_FILE_TOOL_CAPABILITIES]')) return prompt
  return `${RUNTIME_FILE_TOOL_CONTEXT}\n\n[AUTHOR_REQUEST]\n${prompt}\n[/AUTHOR_REQUEST]`
}

export function estimatePromptTokens(value: string): number {
  const cjk = (value.match(/[\u3400-\u9fff\uf900-\ufaff]/g) || []).length
  return cjk + Math.ceil((value.length - cjk) / 4)
}

export function contextCompactionDecision(tokens: number, effectiveLimit: number, prompt: string): Record<string, unknown> & { should_compact: boolean } {
  const estimatedInputTokens = estimatePromptTokens(prompt)
  const largeTask = estimatedInputTokens >= 50_000 || LARGE_TASK_MARKERS.some(marker => prompt.includes(marker))
  const thresholdPercent = largeTask ? LARGE_TASK_COMPACT_PERCENT : NORMAL_COMPACT_PERCENT
  const reserveTokens = largeTask
    ? Math.min(120_000, Math.max(32_000, Math.round(effectiveLimit * 0.12)))
    : Math.min(64_000, Math.max(16_000, Math.round(effectiveLimit * 0.08)))
  const currentPercent = tokens / effectiveLimit * 100
  const projectedTokens = tokens + estimatedInputTokens + reserveTokens
  const thresholdReached = currentPercent >= thresholdPercent
  const projectedRisk = projectedTokens >= effectiveLimit * PROJECTED_SAFETY_PERCENT / 100
  return {
    should_compact: thresholdReached || projectedRisk,
    reason: thresholdReached ? 'threshold_reached' : projectedRisk ? 'projected_context_risk' : 'capacity_sufficient',
    large_task: largeTask,
    current_tokens: tokens,
    current_percent: Math.round(currentPercent * 100) / 100,
    estimated_input_tokens: estimatedInputTokens,
    reserve_tokens: reserveTokens,
    projected_tokens: projectedTokens,
    effective_limit: effectiveLimit,
    threshold_percent: thresholdPercent,
    projected_safety_percent: PROJECTED_SAFETY_PERCENT,
  }
}

export class PiSessionService {
  private readonly projectRoot: string
  private readonly sessionDir: string
  private readonly live = new Map<string, LiveSession>()
  private readonly listeners = new Map<string, Set<(event: StableAgentEvent) => void>>()
  private readonly buffers = new Map<string, StableAgentEvent[]>()
  private readonly approvalWaiters = new Map<string, ApprovalWaiter>()
  private readonly approvalBarriers = new Map<string, ApprovalBarrier>()
  private autoApprovalHandler?: (approval: StoredApproval) => Promise<StoredApproval>
  private approvalRequiresConfirmation: (approval: StoredApproval) => boolean = () => true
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
      tools: ['story_status', 'story_context', 'story_search', 'story_plan', 'story_draft', 'story_review', 'story_propose_commit', 'story_commit_with_approval', 'story_backup', 'story_file_list', 'story_file_read', 'story_file_write', 'story_file_rename'],
      raw_tools_disabled: ['bash', 'edit', 'write', 'read', 'grep', 'find', 'ls'],
      arbitrary_cwd: false,
      approval_required: ['external.file.overwrite'],
      auto_executed_inside_project: ['plan.apply', 'draft.finalize', 'project.backup'],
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
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(500, Math.floor(limit))) : 50
    const records = this.writer.agentSessions(this.projectRoot, safeLimit)
    for (const record of records) {
      if (record.status === 'running' && !this.live.has(record.id)) {
        record.status = 'idle'
        record.last_error = '上次运行因服务重启而结束；可继续发送新任务'
        record.updated_at = new Date().toISOString()
        this.writer.upsertAgentSession(record)
      }
    }
    return records.map(asRecord)
  }

  approvals(status?: string): StoredApproval[] { return this.writer.approvals(this.projectRoot, status).filter(item => this.approvalRequiresConfirmation(item)) }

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

  setAutoApprovalHandler(handler: (approval: StoredApproval) => Promise<StoredApproval>): void { this.autoApprovalHandler = handler }
  setApprovalConfirmationPolicy(policy: (approval: StoredApproval) => boolean): void { this.approvalRequiresConfirmation = policy }

  private approvalNeedsStoryDecision(approval: StoredApproval): boolean {
    if (approval.operation !== 'draft.finalize') return false
    const artifacts = approval.payload.artifacts && typeof approval.payload.artifacts === 'object'
      ? approval.payload.artifacts as Record<string, unknown>
      : {}
    return (Array.isArray(artifacts.missed_nodes) && artifacts.missed_nodes.length > 0)
      || (Array.isArray(artifacts.pending_disambiguation) && artifacts.pending_disambiguation.length > 0)
  }

  private ensureApprovalBarrier(approval: StoredApproval): void {
    if (this.approvalBarriers.has(approval.id)) return
    let resolveBarrier!: () => void, rejectBarrier!: (error: Error) => void
    const promise = new Promise<void>((resolve, reject) => { resolveBarrier = resolve; rejectBarrier = reject })
    this.approvalBarriers.set(approval.id, { sessionId: approval.session_id, promise, resolve: resolveBarrier, reject: rejectBarrier })
  }

  private waitForApproval(record: StoredAgentSession, approval: StoredApproval): Promise<StoredApproval> {
    if (!this.approvalRequiresConfirmation(approval)) {
      if (this.approvalNeedsStoryDecision(approval)) {
        this.writer.audit(record.id, record.project_root, 'story.decision_required', { approval_id: approval.id, operation: approval.operation, popup: false })
        return Promise.resolve(approval)
      }
      if (!this.autoApprovalHandler) return Promise.reject(new Error('项目内安全操作执行器尚未初始化'))
      this.writer.audit(record.id, record.project_root, 'approval.internal_auto_execute', { approval_id: approval.id, operation: approval.operation })
      return this.autoApprovalHandler(approval)
    }
    const passthrough = Boolean(this.live.get(record.id)?.currentApprovalPassthrough)
    if (passthrough) {
      this.ensureApprovalBarrier(approval)
      this.approvalEvent(record.id, approval)
      this.writer.audit(record.id, record.project_root, 'approval.wait_started', { approval_id: approval.id, operation: approval.operation, passthrough: true })
      return Promise.resolve(approval)
    }
    return new Promise((resolveApproval, rejectApproval) => {
      this.approvalWaiters.set(approval.id, { sessionId: record.id, resolve: resolveApproval, reject: rejectApproval })
      this.approvalEvent(record.id, approval)
      const autoApprove = Boolean(this.requireRecord(record.id).auto_approve) || Boolean(this.live.get(record.id)?.currentAutoApprove)
      this.writer.audit(record.id, record.project_root, 'approval.wait_started', { approval_id: approval.id, operation: approval.operation, auto_approve: autoApprove })
      if (autoApprove && this.autoApprovalHandler) {
        this.emit({ id: randomUUID(), session_id: record.id, type: 'approval.auto_started', at: new Date().toISOString(), data: { approval_id: approval.id, operation: approval.operation } })
        this.autoApprovalHandler(approval).then(resolved => this.completeApproval(resolved)).catch(error => this.failApproval(approval.id, error))
      }
    })
  }

  completeApproval(approval: StoredApproval): void {
    const barrier = this.approvalBarriers.get(approval.id)
    if (barrier) { this.approvalBarriers.delete(approval.id); barrier.resolve() }
    const waiter = this.approvalWaiters.get(approval.id)
    if (!waiter) return
    this.approvalWaiters.delete(approval.id)
    this.writer.audit(waiter.sessionId, approval.project_root, 'approval.wait_completed', { approval_id: approval.id, status: approval.status })
    this.emit({ id: randomUUID(), session_id: waiter.sessionId, type: 'approval.resolved', at: new Date().toISOString(), data: { approval_id: approval.id, status: approval.status, result: approval.result } })
    waiter.resolve(approval)
  }

  failApproval(id: string, error: unknown): void {
    const waiter = this.approvalWaiters.get(id)
    if (!waiter) return
    this.approvalWaiters.delete(id)
    const detail = error instanceof Error ? error.message : String(error)
    this.writer.audit(waiter.sessionId, this.projectRoot, 'approval.wait_failed', { approval_id: id, error: detail })
    waiter.reject(error instanceof Error ? error : new Error(detail))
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
    // Runtime events may arrive from a handle created before a user changes a
    // persistent session option. Preserve the latest stored switches instead
    // of writing the stale record snapshot back over them.
    const latest = this.writer.agentSession(record.id) || record
    const value: StoredAgentSession = {
      ...latest,
      session_file: state.sessionFile,
      status: status || (state.isStreaming ? 'running' : 'idle'),
      model_provider: state.model?.provider || latest.model_provider,
      model_id: state.model?.modelId || latest.model_id,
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
    const live = { handle, unsubscribe, promptTail: Promise.resolve(), pending: 0, running: false, queueGeneration: 0, currentAutoApprove: false, currentApprovalPassthrough: false }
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
    const tools = createWebnovelDomainTools({ projectRoot: this.projectRoot, sessionId: record.id, writer: this.writer, onApproval: approval => this.waitForApproval(record, approval), ...(this.ragSearch ? { ragSearch: this.ragSearch } : {}), ...(this.memoryContext ? { memoryContext: this.memoryContext } : {}) })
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
    const existing = this.list(1)[0]
    if (existing && !input.fresh) return this.get(existing.id)
    const thinking = input.thinkingLevel || 'medium'
    if (!THINKING_LEVELS.includes(thinking)) throw new AgentError('agent_bad_request', '无效 thinking level')
    const id = randomUUID(), now = new Date().toISOString()
    const record: StoredAgentSession = {
      id, project_root: this.projectRoot, session_file: '', mode: input.mode || 'agent', status: 'idle',
      model_provider: input.model?.provider || '', model_id: input.model?.modelId || '', thinking_level: thinking,
      title: input.fresh ? input.title?.trim() || `全新创作会话 ${this.writer.agentSessions(this.projectRoot, 500).length + 1}` : MAIN_SESSION_TITLE, last_error: '', created_at: now, updated_at: now,
      rag_enabled: 0, auto_approve: 0,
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
    const rawUsage = state.contextUsage && typeof state.contextUsage === 'object' ? state.contextUsage as Record<string, unknown> : {}
    const tokens = typeof rawUsage.tokens === 'number' ? rawUsage.tokens : null
    const modelLimit = typeof rawUsage.contextWindow === 'number' && rawUsage.contextWindow > 0 ? rawUsage.contextWindow : DEFAULT_CONTEXT_LIMIT
    const effectiveLimit = Math.min(DEFAULT_CONTEXT_LIMIT, modelLimit)
    return {
      ...asRecord(this.persistFromHandle(record, live.handle, state.isStreaming || live.running || live.pending > 0 ? 'running' : record.status === 'failed' ? 'failed' : 'idle')),
      is_streaming: state.isStreaming,
      is_compacting: state.isCompacting,
      queue_depth: live.pending,
      waiting_approval_count: this.approvals('pending').filter(item => item.session_id === id).length,
      messages: state.messages,
      context_usage: {
        tokens,
        percent: tokens === null ? null : Math.round(tokens / effectiveLimit * 10_000) / 100,
        context_window: modelLimit,
        configured_limit: DEFAULT_CONTEXT_LIMIT,
        effective_limit: effectiveLimit,
        auto_compact_percent: NORMAL_COMPACT_PERCENT,
        large_task_compact_percent: LARGE_TASK_COMPACT_PERCENT,
        projected_safety_percent: PROJECTED_SAFETY_PERCENT,
        compaction_strategy: 'dynamic',
      },
      active_tools: state.activeTools,
      processing_logs: this.writer.agentAudit(id, 100),
    }
  }

  async prompt(id: string, message: string, options: { autoApprove?: boolean; approvalPassthrough?: boolean } = {}): Promise<{ accepted: true; session_id: string }> {
    const clean = message.trim()
    if (!clean || clean.length > 100_000) throw new AgentError('agent_bad_request', '消息为空或超过 100000 字符')
    const record = this.requireRecord(id), live = await this.open(record)
    const queueGeneration = live.queueGeneration
    live.pending += 1
    this.persistFromHandle(record, live.handle, 'running')
    this.emit({ id: randomUUID(), session_id: id, type: 'run.queued', at: new Date().toISOString(), data: { queue_depth: live.pending } })
    const run = async () => {
      if (queueGeneration !== live.queueGeneration) return
      const allPendingApprovals = this.writer.approvals(this.projectRoot, 'pending').filter(item => item.session_id === id).sort((left, right) => left.created_at.localeCompare(right.created_at))
      if (this.autoApprovalHandler) {
        for (const approval of allPendingApprovals.filter(item => !this.approvalRequiresConfirmation(item) && !this.approvalNeedsStoryDecision(item))) {
          this.completeApproval(await this.autoApprovalHandler(approval))
        }
      }
      const pendingApprovals = allPendingApprovals.filter(item => this.approvalRequiresConfirmation(item))
      // A normally running tool already blocks handle.prompt through its
      // approval waiter. Barriers are only needed for approvals restored from
      // storage (for example after restart) or explicit passthrough flows.
      for (const approval of pendingApprovals) {
        if (!this.approvalWaiters.has(approval.id)) this.ensureApprovalBarrier(approval)
      }
      if (this.requireRecord(id).auto_approve && this.autoApprovalHandler) {
        for (const approval of pendingApprovals) {
          this.emit({ id: randomUUID(), session_id: id, type: 'approval.auto_started', at: new Date().toISOString(), data: { approval_id: approval.id, operation: approval.operation } })
          this.completeApproval(await this.autoApprovalHandler(approval))
        }
      }
      const barriers = [...this.approvalBarriers.values()].filter(item => item.sessionId === id).map(item => item.promise)
      if (barriers.length) await Promise.all(barriers)
      live.pending = Math.max(0, live.pending - 1)
      live.running = true
      live.currentAutoApprove = Boolean(options.autoApprove)
      live.currentApprovalPassthrough = Boolean(options.approvalPassthrough)
      this.persistFromHandle(record, live.handle, 'running')
      try {
        let prompt = injectRuntimeFileToolContext(clean)
        if (prompt !== clean) this.writer.audit(id, record.project_root, 'agent.file_capability_injected', { tools: ['story_file_list', 'story_file_read', 'story_file_write', 'story_file_rename'] })
        if (record.rag_enabled && this.ragSearch) {
          const query = clean.replace(/\[AGENT_REFERENCE_CONTEXT\][\s\S]*?\[\/AGENT_REFERENCE_CONTEXT\]/g, '').slice(0, 200).trim() || clean.slice(0, 200)
          const context = await this.ragSearch(query, 8)
          prompt = `${prompt}\n\n[AUTO_RAG_CONTEXT]\n本会话已开启自动故事检索。以下是 story_search 的实际检索结果，请优先依据结果回答；若发生降级请明确说明。\n${JSON.stringify(context)}\n[/AUTO_RAG_CONTEXT]`
        }
        const usage = live.handle.state().contextUsage as Record<string, unknown> | null
        const tokens = typeof usage?.tokens === 'number' ? usage.tokens : null
        const modelLimit = typeof usage?.contextWindow === 'number' && usage.contextWindow > 0 ? usage.contextWindow : DEFAULT_CONTEXT_LIMIT
        const effectiveLimit = Math.min(DEFAULT_CONTEXT_LIMIT, modelLimit)
        if (tokens !== null) {
          const decision = contextCompactionDecision(tokens, effectiveLimit, prompt)
          this.writer.audit(id, record.project_root, 'context.compaction_evaluated', decision)
          if (decision.should_compact) {
            this.writer.audit(id, record.project_root, 'context.auto_compact_started', { ...decision, configured_limit: DEFAULT_CONTEXT_LIMIT, model_limit: modelLimit })
            await live.handle.compact('保留小说事实、作者明确要求、未完成任务、审批状态、关键创作决策和最近对话；压缩重复讨论与已完成过程。')
            this.writer.audit(id, record.project_root, 'context.auto_compact_completed', { ...decision, before_tokens: tokens })
          }
        }
        await live.handle.prompt(prompt); this.persistFromHandle(record, live.handle, live.pending > 0 ? 'running' : 'idle')
      }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.persistFromHandle(record, live.handle, 'failed', message)
        this.emit({ id: randomUUID(), session_id: id, type: 'run.failed', at: new Date().toISOString(), data: { error: message } })
      }
      finally { live.running = false; live.currentAutoApprove = false; live.currentApprovalPassthrough = false }
    }
    live.promptTail = live.promptTail.then(run, run)
    return { accepted: true, session_id: id }
  }

  async promptAndWait(id: string, message: string, options: { autoApprove?: boolean; approvalPassthrough?: boolean } = {}): Promise<AgentSessionState> {
    const live = await this.open(this.requireRecord(id))
    await this.prompt(id, message, options)
    await live.promptTail
    const record = this.requireRecord(id)
    if (record.status === 'failed') throw new AgentError('agent_internal_error', record.last_error || 'Agent run failed', 502)
    return this.get(id)
  }

  async setRagEnabled(id: string, enabled: boolean): Promise<AgentSessionState> {
    const record = this.requireRecord(id)
    this.writer.setAgentSessionRag(id, enabled)
    this.writer.audit(id, record.project_root, 'session.rag_changed', { enabled })
    return this.get(id)
  }

  async setAutoApprove(id: string, enabled: boolean): Promise<AgentSessionState> {
    const record = this.requireRecord(id)
    this.writer.setAgentSessionAutoApprove(id, enabled)
    this.writer.audit(id, record.project_root, 'session.auto_approve_changed', { enabled })
    if (enabled && this.autoApprovalHandler) {
      const pending = this.approvals('pending').filter(item => item.session_id === id).sort((left, right) => left.created_at.localeCompare(right.created_at))
      for (const approval of pending) {
        this.emit({ id: randomUUID(), session_id: id, type: 'approval.auto_started', at: new Date().toISOString(), data: { approval_id: approval.id, operation: approval.operation } })
        try { this.completeApproval(await this.autoApprovalHandler(approval)) }
        catch (error) { this.failApproval(approval.id, error); throw error }
      }
    }
    return this.get(id)
  }

  async steer(id: string, message: string): Promise<void> { await (await this.open(this.requireRecord(id))).handle.steer(message.trim()) }
  async followUp(id: string, message: string): Promise<void> { await (await this.open(this.requireRecord(id))).handle.followUp(message.trim()) }
  async abort(id: string): Promise<void> {
    const live = await this.open(this.requireRecord(id))
    // Invalidate every closure already chained onto promptTail. Merely aborting the
    // current Pi run used to leave queued prompts alive, so an old task could start
    // again immediately after the UI reported that it had been stopped.
    live.queueGeneration += 1
    live.pending = 0
    await live.handle.abort()
    this.persistFromHandle(this.requireRecord(id), live.handle, 'idle')
    this.emit({ id: randomUUID(), session_id: id, type: 'run.aborted', at: new Date().toISOString(), data: { queue_depth: 0 } })
  }
  async compact(id: string, instructions?: string): Promise<void> {
    const record = this.requireRecord(id), live = await this.open(record)
    this.writer.audit(id, record.project_root, 'context.manual_compact_started', {})
    await live.handle.compact(instructions || '保留小说事实、作者要求、未完成任务、审批状态和关键创作决策，压缩重复内容。')
    this.writer.audit(id, record.project_root, 'context.manual_compact_completed', {})
  }

  async remove(id: string): Promise<void> {
    const record = this.requireRecord(id), live = this.live.get(id)
    if (record.status === 'running' || live?.handle.state().isStreaming) throw new AgentError('agent_busy', '正在对话或排队执行的会话不能删除，请等待完成或先中止', 409)
    live?.unsubscribe(); live?.handle.dispose(); this.live.delete(id); this.writer.deleteAgentSession(id)
    this.emit({ id: randomUUID(), session_id: id, type: 'session.closed', at: new Date().toISOString(), data: {} })
    this.writer.audit(id, record.project_root, 'session.deleted', {})
  }

  async close(): Promise<void> {
    this.closed = true
    for (const [id, waiter] of this.approvalWaiters) { waiter.reject(new Error('Agent 服务关闭，审批等待已中止')); this.approvalWaiters.delete(id) }
    for (const [id, barrier] of this.approvalBarriers) { barrier.resolve(); this.approvalBarriers.delete(id) }
    for (const [id, live] of this.live) {
      if (live.handle.state().isStreaming) await live.handle.abort().catch(() => {})
      live.unsubscribe(); live.handle.dispose(); this.live.delete(id)
    }
    await this.backend.close()
  }
}
