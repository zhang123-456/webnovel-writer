import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import type { StoredAgentSession, StoredApproval, WriterStore } from '../server/writer-store.js'
import { AgentError } from './agent-errors.js'
import { createWebnovelDomainTools } from './domain-tools/index.js'
import { adaptPiEvent } from './pi-event-adapter.js'
import { SAFE_SYSTEM_PROMPT } from './pi-sdk-backend.js'
import type { AgentAuthInteraction, AgentBackend, AgentHandle, AgentMode, AgentSessionRecord, AgentSessionState, StableAgentEvent, ThinkingLevel } from './pi-types.js'
import { THINKING_LEVELS } from './pi-types.js'

interface LiveSession {
  handle: AgentHandle
  unsubscribe: () => void
  promptTail: Promise<void>
  pending: number
  running: boolean
  queueGeneration: number
  nextRunId: number
  activeRunId: number
  currentAutoApprove: boolean
  currentApprovalPassthrough: boolean
  idleTimer?: ReturnType<typeof setTimeout>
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
  activeTools?: string[] | undefined
  active_tools?: string[] | undefined
}

const asRecord = (row: StoredAgentSession): AgentSessionRecord => ({ ...row, active_tools: row.active_tools ?? null, rag_enabled: Number(row.rag_enabled || 0), auto_approve: Number(row.auto_approve || 0), thinking_level: row.thinking_level as ThinkingLevel })
const MAIN_SESSION_TITLE = '创作主会话'
const DEFAULT_CONTEXT_LIMIT = 1_000_000
const NORMAL_COMPACT_PERCENT = 85
const LARGE_TASK_COMPACT_PERCENT = 80
const PROJECTED_SAFETY_PERCENT = 90
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1_000
const DOMAIN_TOOL_NAMES = ['story_status', 'story_context', 'story_search', 'story_plan', 'story_draft', 'story_review', 'story_propose_commit', 'story_commit_with_approval', 'story_backup', 'story_file_list', 'story_file_read', 'story_file_write', 'story_file_rename'] as const

const LARGE_TASK_MARKERS = ['WEBNOVEL_CHARACTER_ATLAS_ANALYSIS', 'WEBNOVEL_IMPORT_ANALYSIS', '整本小说', '项目完整性', '角色图鉴重建']
const FILE_OPERATION_MARKERS = ['重命名', '改名', '移动文件', '移动文档', '读取文件', '读取文档', '写入文件', '写入文档', '修改文件', '修改文档', '新建文件', '新建文档', '浏览目录', '列出文件']
const FILE_TOOL_NAMES = ['story_file_list', 'story_file_read', 'story_file_write', 'story_file_rename'] as const

export function injectRuntimeFileToolContext(prompt: string, activeTools: readonly string[] = FILE_TOOL_NAMES): string {
  if (!FILE_OPERATION_MARKERS.some(marker => prompt.includes(marker))) return prompt
  if (prompt.includes('[RUNTIME_FILE_TOOL_CAPABILITIES]')) return prompt
  const active = new Set(activeTools), enabled = FILE_TOOL_NAMES.filter(name => active.has(name)), disabled = FILE_TOOL_NAMES.filter(name => !active.has(name))
  const capability = enabled.length
    ? `当前会话已激活：${enabled.join('、')}。需要确定文件名先调用 story_file_list；读取、写入和重命名只能调用当前已激活的对应 story_file_* 工具。`
    : '当前会话没有激活任何 story_file_* 项目文件工具；不要声称可以操作文件，应明确说明需要在会话工具设置中启用相应工具。'
  const unavailable = disabled.length ? `\n当前未激活：${disabled.join('、')}。禁止调用未激活工具。` : ''
  return `[RUNTIME_FILE_TOOL_CAPABILITIES]\n这是服务端实时能力声明，优先于历史对话中的旧结论。${capability}${unavailable}\n不得回答“没有文件重命名功能”“无法操作文件”或要求作者手动操作，除非对应工具确实未激活或实际调用返回错误。\n[/RUNTIME_FILE_TOOL_CAPABILITIES]\n\n[AUTHOR_REQUEST]\n${prompt}\n[/AUTHOR_REQUEST]`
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
  private readonly openLocks = new Map<string, Promise<LiveSession>>()
  private readonly listeners = new Map<string, Set<(event: StableAgentEvent) => void>>()
  private readonly buffers = new Map<string, StableAgentEvent[]>()
  private readonly approvalWaiters = new Map<string, ApprovalWaiter>()
  private readonly approvalBarriers = new Map<string, ApprovalBarrier>()
  private autoApprovalHandler?: (approval: StoredApproval) => Promise<StoredApproval>
  private approvalRequiresConfirmation: (approval: StoredApproval) => boolean = () => true
  private closed = false
  private readonly idleTimeoutMs: number

  constructor(projectRoot: string, private readonly writer: WriterStore, private readonly backend: AgentBackend, private readonly ragSearch?: (query: string, limit: number, chapter?: number) => Promise<Record<string, unknown>>, private readonly memoryContext?: (chapter: number, windowSize?: number) => Promise<Record<string, unknown>>, lifecycle: { idleTimeoutMs?: number } = {}) {
    this.projectRoot = resolve(projectRoot)
    this.sessionDir = join(this.projectRoot, '.webnovel', 'pi-sessions')
    this.idleTimeoutMs = lifecycle.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  }

  capabilities(): Record<string, unknown> {
    return {
      enabled: !this.closed,
      modes: ['chat', 'agent'],
      thinking_levels: THINKING_LEVELS,
      tool_profile: 'webnovel-safe',
      tools: [...DOMAIN_TOOL_NAMES],
      raw_tools_disabled: ['bash', 'edit', 'write', 'read', 'grep', 'find', 'ls'],
      arbitrary_cwd: false,
      approval_required: ['external.file.overwrite'],
      auto_executed_inside_project: ['plan.apply', 'draft.finalize', 'project.backup'],
    }
  }

  async providers() {
    if (!this.backend.providers) return []
    return this.backend.providers()
  }

  async configureProviderApiKey(provider: string, apiKey: string): Promise<Record<string, unknown>> {
    if (!this.backend.loginApiKey) throw new AgentError('agent_bad_request', '当前 Agent 后端不支持持久化 Provider 凭据', 400)
    await this.backend.loginApiKey(provider, apiKey)
    return { success: true, provider }
  }

  async loginProviderOAuth(provider: string, interaction: AgentAuthInteraction): Promise<void> {
    if (!this.backend.loginOAuth) throw new AgentError('agent_bad_request', '当前 Agent 后端不支持 OAuth 登录', 400)
    await this.backend.loginOAuth(provider, interaction)
  }

  async logoutProvider(provider: string): Promise<Record<string, unknown>> {
    if (!this.backend.logoutProvider) throw new AgentError('agent_bad_request', '当前 Agent 后端不支持 Provider 登出', 400)
    const inUse = this.list(500).filter(item => item.model_provider === provider && (item.status === 'running' || this.live.get(item.id)?.handle.state().isStreaming))
    if (inUse.length) throw new AgentError('agent_busy', '该 Provider 正被运行中的会话使用，不能登出', 409)
    await this.backend.logoutProvider(provider)
    return { success: true, provider }
  }

  async modelsConfig() {
    if (!this.backend.modelsConfig) throw new AgentError('agent_bad_request', '当前 Agent 后端不支持 models.json 管理', 400)
    return this.backend.modelsConfig()
  }

  async saveModelsConfig(config: Record<string, unknown>) {
    if (!this.backend.saveModelsConfig) throw new AgentError('agent_bad_request', '当前 Agent 后端不支持 models.json 管理', 400)
    const active = [...this.live.values()].some(item => item.handle.state().isStreaming)
    if (active) throw new AgentError('agent_busy', 'Agent 运行期间不能修改 models.json', 409)
    await this.backend.saveModelsConfig(config)
    return { success: true }
  }

  async discoverModels(provider: string, config: Record<string, unknown>) {
    if (!this.backend.discoverModels) throw new AgentError('agent_bad_request', '当前 Agent 后端不支持模型发现', 400)
    return this.backend.discoverModels(provider, config)
  }

  async testModelConfig(provider: string, providerConfig: Record<string, unknown>, model: Record<string, unknown>) {
    if (!this.backend.testModelConfig) throw new AgentError('agent_bad_request', '当前 Agent 后端不支持模型测试', 400)
    return this.backend.testModelConfig(provider, providerConfig, model)
  }

  async modelSettings() {
    if (!this.backend.modelSettings) throw new AgentError('agent_bad_request', '当前 Agent 后端不支持模型范围设置', 400)
    return this.backend.modelSettings()
  }

  async saveModelSettings(settings: { enabled_models?: string[] | undefined; default_provider?: string | undefined; default_model?: string | undefined; default_thinking_level?: ThinkingLevel | undefined }) {
    if (!this.backend.saveModelSettings) throw new AgentError('agent_bad_request', '当前 Agent 后端不支持模型范围设置', 400)
    if ([...this.live.values()].some(item => item.handle.state().isStreaming)) throw new AgentError('agent_busy', 'Agent 运行期间不能修改模型范围设置', 409)
    await this.backend.saveModelSettings(settings)
    return { success: true }
  }

  async modelCatalog(query: string, provider?: string, baseUrl?: string, limit?: number) {
    if (!this.backend.modelCatalog) throw new AgentError('agent_bad_request', '当前 Agent 后端不支持 models.dev 目录', 400)
    return this.backend.modelCatalog(query, provider, baseUrl, limit)
  }

  async resources() {
    if (!this.backend.resources) throw new AgentError('agent_bad_request', '当前 Agent 后端不支持资源管理', 400)
    return this.backend.resources(this.projectRoot)
  }

  async setSkillEnabled(filePath: string, enabled: boolean) {
    if (!this.backend.setSkillEnabled) throw new AgentError('agent_bad_request', '当前 Agent 后端不支持技能管理', 400)
    if ([...this.live.values()].some(item => item.running || item.pending > 0 || item.handle.state().isStreaming)) throw new AgentError('agent_busy', 'Agent 运行期间不能修改技能资源', 409)
    await this.backend.setSkillEnabled(this.projectRoot, filePath, enabled)
    await this.reloadResources()
    return { success: true, enabled }
  }

  async reloadResources(sessionId?: string) {
    const targets = sessionId ? [this.live.get(sessionId)].filter((item): item is LiveSession => Boolean(item)) : [...this.live.values()]
    if (targets.some(item => item.running || item.pending > 0 || item.handle.state().isStreaming)) throw new AgentError('agent_busy', 'Agent 运行期间不能重新加载资源', 409)
    for (const target of targets) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          target.handle.reload(),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new AgentError('agent_internal_error', '资源重新加载超时，请重试或重启 Agent 会话', 500)), 20_000) }),
        ])
      } finally { if (timer) clearTimeout(timer) }
    }
    for (const target of targets) {
      const session = target.handle.state()
      this.emit({ id: randomUUID(), session_id: session.sessionId, type: 'session.resources_reloaded', at: new Date().toISOString(), data: { active_tools: session.activeTools } })
    }
    return { reloaded: targets.length }
  }

  async plugins() {
    if (!this.backend.plugins) throw new AgentError('agent_bad_request', '当前 Agent 后端不支持插件管理', 400)
    return this.backend.plugins(this.projectRoot)
  }

  async managePlugin(action: 'install' | 'remove' | 'update' | 'disable' | 'enable', source?: string, scope: 'global' | 'project' = 'global') {
    if (!this.backend.managePlugin) throw new AgentError('agent_bad_request', '当前 Agent 后端不支持插件管理', 400)
    if ([...this.live.values()].some(item => item.running || item.pending > 0 || item.handle.state().isStreaming)) throw new AgentError('agent_busy', 'Agent 运行期间不能修改插件', 409)
    const result = await this.backend.managePlugin(this.projectRoot, action, source, scope)
    await this.reloadResources()
    return result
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

  private touch(record: StoredAgentSession, live: LiveSession): void {
    if (live.idleTimer) clearTimeout(live.idleTimer)
    if (this.idleTimeoutMs <= 0 || this.closed) return
    live.idleTimer = setTimeout(() => {
      if (this.live.get(record.id) !== live) return
      const hasApproval = [...this.approvalWaiters.values()].some(item => item.sessionId === record.id)
        || [...this.approvalBarriers.values()].some(item => item.sessionId === record.id)
      if (live.running || live.pending > 0 || live.handle.state().isStreaming || hasApproval) {
        this.touch(record, live)
        return
      }
      live.unsubscribe()
      live.handle.dispose()
      this.live.delete(record.id)
    }, this.idleTimeoutMs)
    live.idleTimer.unref?.()
  }

  private attach(record: StoredAgentSession, handle: AgentHandle): LiveSession {
    let live!: LiveSession
    const unsubscribe = handle.subscribe(raw => {
      if (live) this.touch(record, live)
      const event = adaptPiEvent(record.id, raw)
      if (event) {
        const runId = live?.activeRunId || 0
        event.data = { ...event.data, run_id: runId }
        if (event.type === 'run.started') this.persistFromHandle(record, handle, 'running')
        // agent_end is only a turn boundary. Retries, compaction or extension
        // handlers may start another turn before agent_settled is emitted.
        if (event.type === 'run.completed') this.persistFromHandle(record, handle, (live?.pending ?? 0) > 0 ? 'running' : 'idle')
        if (event.type === 'run.failed') this.persistFromHandle(record, handle, 'failed', String(event.data.error || 'Agent run failed'))
        this.emit(event)
      }
    })
    live = { handle, unsubscribe, promptTail: Promise.resolve(), pending: 0, running: false, queueGeneration: 0, nextRunId: 0, activeRunId: 0, currentAutoApprove: false, currentApprovalPassthrough: false }
    this.live.set(record.id, live)
    this.touch(record, live)
    return live
  }

  private async open(record: StoredAgentSession): Promise<LiveSession> {
    const current = this.live.get(record.id)
    if (current) { this.touch(record, current); return current }
    const opening = this.openLocks.get(record.id)
    if (opening) return opening
    const promise = (async () => {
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
        ...(record.active_tools !== null && record.active_tools !== undefined ? { activeTools: record.active_tools } : {}),
        tools,
        systemPrompt: SAFE_SYSTEM_PROMPT,
      })
      if (this.closed) { handle.dispose(); throw new AgentError('agent_internal_error', 'Agent 服务已经关闭', 503) }
      this.persistFromHandle(record, handle)
      return this.attach(record, handle)
    })().finally(() => this.openLocks.delete(record.id))
    this.openLocks.set(record.id, promise)
    return promise
  }

  async create(input: CreateSessionInput = {}): Promise<AgentSessionState> {
    if (this.closed) throw new AgentError('agent_internal_error', 'Agent 服务已经关闭', 503)
    const existing = this.list(1)[0]
    if (existing && !input.fresh) return this.get(existing.id)
    const thinking = input.thinkingLevel || 'medium'
    if (!THINKING_LEVELS.includes(thinking)) throw new AgentError('agent_bad_request', '无效 thinking level')
    const requestedTools = input.activeTools ?? input.active_tools
    if (requestedTools) {
      const allowed = new Set<string>(DOMAIN_TOOL_NAMES), unknown = requestedTools.filter(name => !allowed.has(name))
      if (unknown.length) throw new AgentError('agent_bad_request', `未知工具：${unknown.join('、')}`, 400)
    }
    const id = randomUUID(), now = new Date().toISOString()
    const record: StoredAgentSession = {
      id, project_root: this.projectRoot, session_file: '', mode: input.mode || 'agent', status: 'idle',
      model_provider: input.model?.provider || '', model_id: input.model?.modelId || '', thinking_level: thinking,
      title: input.fresh ? input.title?.trim() || `全新创作会话 ${this.writer.agentSessions(this.projectRoot, 500).length + 1}` : MAIN_SESSION_TITLE, last_error: '', created_at: now, updated_at: now,
      rag_enabled: 0, auto_approve: 0, active_tools: requestedTools ? [...new Set(requestedTools)] : null,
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
      entry_ids: state.entryIds,
      active_leaf_id: state.activeLeafId,
      branch_tree: state.branchTree,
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
      available_tools: state.availableTools,
      processing_logs: this.writer.agentAudit(id, 100),
    }
  }

  async prompt(id: string, message: string, options: { autoApprove?: boolean; approvalPassthrough?: boolean } = {}): Promise<{ accepted: true; session_id: string }> {
    let clean = message.trim()
    if (!clean || clean.length > 100_000) throw new AgentError('agent_bad_request', '消息为空或超过 100000 字符')
    const record = this.requireRecord(id)
    if (this.backend.expandPrompt) {
      const expanded = await this.backend.expandPrompt(this.projectRoot, clean)
      if (expanded !== clean) {
        this.writer.audit(id, record.project_root, 'prompt.template_expanded', { template: clean.slice(0, 200), expanded_length: expanded.length })
        clean = expanded
      }
    }
    const live = await this.open(record)
    const queueGeneration = live.queueGeneration
    live.pending += 1
    const runId = ++live.nextRunId
    this.persistFromHandle(record, live.handle, 'running')
    this.emit({ id: randomUUID(), session_id: id, type: 'run.queued', at: new Date().toISOString(), data: { queue_depth: live.pending, run_id: runId } })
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
      live.activeRunId = runId
      live.currentAutoApprove = Boolean(options.autoApprove)
      live.currentApprovalPassthrough = Boolean(options.approvalPassthrough)
      this.persistFromHandle(record, live.handle, 'running')
      try {
        let prompt = injectRuntimeFileToolContext(clean, live.handle.state().activeTools)
        if (prompt !== clean) this.writer.audit(id, record.project_root, 'agent.file_capability_injected', { tools: live.handle.state().activeTools.filter(name => FILE_TOOL_NAMES.includes(name as typeof FILE_TOOL_NAMES[number])) })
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
        this.emit({ id: randomUUID(), session_id: id, type: 'run.failed', at: new Date().toISOString(), data: { error: message, run_id: runId } })
      }
      finally {
        live.running = false
        if (live.activeRunId === runId) live.activeRunId = 0
        live.currentAutoApprove = false
        live.currentApprovalPassthrough = false
        this.touch(record, live)
      }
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

  async rename(id: string, title: string): Promise<AgentSessionState> {
    const clean = title.trim()
    if (!clean) throw new AgentError('agent_bad_request', '会话名称不能为空')
    const record = this.requireRecord(id), live = await this.open(record)
    if (live.running || live.pending > 0 || live.handle.state().isStreaming) throw new AgentError('agent_busy', '会话运行或排队期间不能重命名', 409)
    await live.handle.setSessionName(clean)
    this.writer.upsertAgentSession({ ...this.requireRecord(id), title: clean, updated_at: new Date().toISOString() })
    this.writer.audit(id, record.project_root, 'session.renamed', { title: clean })
    this.emit({ id: randomUUID(), session_id: id, type: 'session.renamed', at: new Date().toISOString(), data: { title: clean } })
    return this.get(id)
  }

  async setModel(id: string, provider: string, modelId: string): Promise<AgentSessionState> {
    const record = this.requireRecord(id), live = await this.open(record)
    if (live.running || live.pending > 0 || live.handle.state().isStreaming) throw new AgentError('agent_busy', '会话运行或排队期间不能切换模型', 409)
    await live.handle.setModel(provider, modelId)
    const state = live.handle.state()
    const value: StoredAgentSession = {
      ...this.requireRecord(id),
      model_provider: state.model?.provider || provider,
      model_id: state.model?.modelId || modelId,
      thinking_level: state.thinkingLevel,
      updated_at: new Date().toISOString(),
    }
    this.writer.upsertAgentSession(value)
    this.writer.audit(id, record.project_root, 'session.model_changed', { provider: value.model_provider, model_id: value.model_id, thinking_level: value.thinking_level })
    this.emit({ id: randomUUID(), session_id: id, type: 'session.model_changed', at: new Date().toISOString(), data: { provider: value.model_provider, model_id: value.model_id, thinking_level: value.thinking_level } })
    return this.get(id)
  }

  async setThinkingLevel(id: string, level: ThinkingLevel): Promise<AgentSessionState> {
    if (!THINKING_LEVELS.includes(level)) throw new AgentError('agent_bad_request', '无效 thinking level')
    const record = this.requireRecord(id), live = await this.open(record)
    if (live.running || live.pending > 0 || live.handle.state().isStreaming) throw new AgentError('agent_busy', '会话运行或排队期间不能切换思考等级', 409)
    await live.handle.setThinkingLevel(level)
    const effectiveLevel = live.handle.state().thinkingLevel
    this.writer.upsertAgentSession({ ...this.requireRecord(id), thinking_level: effectiveLevel, updated_at: new Date().toISOString() })
    this.writer.audit(id, record.project_root, 'session.thinking_changed', { requested_level: level, thinking_level: effectiveLevel })
    this.emit({ id: randomUUID(), session_id: id, type: 'session.thinking_changed', at: new Date().toISOString(), data: { requested_level: level, thinking_level: effectiveLevel } })
    return this.get(id)
  }

  async setTools(id: string, toolNames: string[]): Promise<AgentSessionState> {
    const record = this.requireRecord(id), live = await this.open(record)
    if (live.running || live.pending > 0 || live.handle.state().isStreaming) throw new AgentError('agent_busy', '会话运行或排队期间不能切换工具', 409)
    const state = live.handle.state(), available = new Set(state.availableTools.map(tool => tool.name)), requested = [...new Set(toolNames.map(name => name.trim()).filter(Boolean))]
    const unknown = requested.filter(name => !available.has(name))
    if (unknown.length) throw new AgentError('agent_bad_request', `未知工具：${unknown.join('、')}`, 400)
    await live.handle.setActiveTools(requested)
    const effective = live.handle.state().activeTools
    this.writer.setAgentSessionTools(id, effective)
    this.writer.audit(id, record.project_root, 'session.tools_changed', { active_tools: effective })
    this.emit({ id: randomUUID(), session_id: id, type: 'session.tools_changed', at: new Date().toISOString(), data: { active_tools: effective } })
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

  async steer(id: string, message: string): Promise<void> {
    const clean = message.trim()
    if (!clean) throw new AgentError('agent_bad_request', '引导消息不能为空')
    const record = this.requireRecord(id), live = await this.open(record)
    if (!live.running && !live.handle.state().isStreaming) throw new AgentError('agent_busy', '当前没有可引导的运行', 409)
    await live.handle.steer(clean)
    this.writer.audit(id, record.project_root, 'run.steered', { message: clean.slice(0, 500) })
    this.touch(record, live)
  }
  async followUp(id: string, message: string): Promise<void> {
    const clean = message.trim()
    if (!clean) throw new AgentError('agent_bad_request', '后续消息不能为空')
    const record = this.requireRecord(id), live = await this.open(record)
    if (!live.running && !live.handle.state().isStreaming) throw new AgentError('agent_busy', '当前没有可追加后续消息的运行', 409)
    await live.handle.followUp(clean)
    this.writer.audit(id, record.project_root, 'run.follow_up_queued', { message: clean.slice(0, 500) })
    this.touch(record, live)
  }

  async navigate(id: string, entryId: string): Promise<AgentSessionState> {
    const record = this.requireRecord(id), live = await this.open(record)
    if (live.running || live.pending > 0 || live.handle.state().isStreaming) throw new AgentError('agent_busy', '会话运行或排队期间不能切换分支', 409)
    const result = await live.handle.navigate(entryId)
    if (result.cancelled) throw new AgentError('agent_bad_request', '无效的会话分支节点', 400)
    this.persistFromHandle(record, live.handle, 'idle')
    this.writer.audit(id, record.project_root, 'session.branch_navigated', { entry_id: entryId })
    this.emit({ id: randomUUID(), session_id: id, type: 'session.branch_changed', at: new Date().toISOString(), data: { entry_id: entryId } })
    return this.get(id)
  }

  async fork(id: string, entryId: string): Promise<AgentSessionState> {
    const record = this.requireRecord(id), live = await this.open(record)
    if (live.running || live.pending > 0 || live.handle.state().isStreaming) throw new AgentError('agent_busy', '会话运行或排队期间不能创建分支会话', 409)
    const forked = await live.handle.fork(entryId)
    const now = new Date().toISOString()
    const next: StoredAgentSession = {
      ...record,
      id: forked.sessionId,
      session_file: forked.sessionFile,
      status: 'idle',
      title: `${record.title} · 分支`,
      last_error: '',
      created_at: now,
      updated_at: now,
    }
    this.writer.upsertAgentSession(next)
    this.writer.audit(id, record.project_root, 'session.forked', { entry_id: entryId, new_session_id: next.id })
    return this.get(next.id)
  }

  async abort(id: string): Promise<void> {
    const live = await this.open(this.requireRecord(id))
    // Invalidate every closure already chained onto promptTail. Merely aborting the
    // current Pi run used to leave queued prompts alive, so an old task could start
    // again immediately after the UI reported that it had been stopped.
    live.queueGeneration += 1
    live.pending = 0
    const runId = live.activeRunId
    live.activeRunId = 0
    await live.handle.abort()
    this.persistFromHandle(this.requireRecord(id), live.handle, 'idle')
    this.emit({ id: randomUUID(), session_id: id, type: 'run.aborted', at: new Date().toISOString(), data: { queue_depth: 0, run_id: runId } })
  }
  async compact(id: string, instructions?: string): Promise<void> {
    const record = this.requireRecord(id), live = await this.open(record)
    this.writer.audit(id, record.project_root, 'context.manual_compact_started', {})
    await live.handle.compact(instructions || '保留小说事实、作者要求、未完成任务、审批状态和关键创作决策，压缩重复内容。')
    this.writer.audit(id, record.project_root, 'context.manual_compact_completed', {})
  }

  async abortCompaction(id: string): Promise<void> {
    const record = this.requireRecord(id), live = await this.open(record)
    if (!live.handle.state().isCompacting) throw new AgentError('agent_bad_request', '当前没有正在进行的上下文压缩', 409)
    await live.handle.abortCompaction()
    this.writer.audit(id, record.project_root, 'context.manual_compact_aborted', {})
  }

  async exportSession(id: string, format: 'html' | 'jsonl'): Promise<{ content: string; file_name: string; content_type: string }> {
    const record = this.requireRecord(id), sessionFile = record.session_file ? resolve(record.session_file) : ''
    const sessionRoot = resolve(this.sessionDir)
    if (!sessionFile || (sessionFile !== sessionRoot && !sessionFile.startsWith(`${sessionRoot}${sep}`))) throw new AgentError('agent_forbidden', '会话文件不在当前项目的 Agent 会话目录内', 403)
    if (!existsSync(sessionFile)) throw new AgentError('agent_bad_request', '会话还没有可导出的持久化内容', 409)
    const safeTitle = record.title.replace(/[\\/:*?"<>|\r\n]+/g, '-').slice(0, 80) || id
    if (format === 'jsonl') return { content: await readFile(sessionFile, 'utf8'), file_name: `${safeTitle}.jsonl`, content_type: 'application/x-ndjson; charset=utf-8' }
    if (!this.backend.exportSessionHtml) throw new AgentError('agent_bad_request', '当前 Agent 后端不支持 HTML 导出', 400)
    return { content: await this.backend.exportSessionHtml(sessionFile), file_name: `${safeTitle}.html`, content_type: 'text/html; charset=utf-8' }
  }

  async remove(id: string): Promise<void> {
    const record = this.requireRecord(id), live = this.live.get(id)
    if (record.status === 'running' || live?.handle.state().isStreaming) throw new AgentError('agent_busy', '正在对话或排队执行的会话不能删除，请等待完成或先中止', 409)
    if (live?.idleTimer) clearTimeout(live.idleTimer)
    const sessionFile = record.session_file ? resolve(record.session_file) : '', sessionRoot = resolve(this.sessionDir)
    if (sessionFile && sessionFile !== sessionRoot && !sessionFile.startsWith(`${sessionRoot}${sep}`)) throw new AgentError('agent_forbidden', '会话文件不在当前项目的 Agent 会话目录内', 403)
    let parentSession: string | undefined
    const targetKey = sessionFile.replaceAll('\\', '/').toLowerCase()
    if (sessionFile && existsSync(sessionFile)) {
      try {
        const firstLine = (await readFile(sessionFile, 'utf8')).split(/\r?\n/, 1)[0] || ''
        const header = JSON.parse(firstLine) as { type?: string; parentSession?: string }
        parentSession = header.type === 'session' ? header.parentSession : undefined
      } catch { parentSession = undefined }
      for (const child of this.writer.agentSessions(this.projectRoot, 10_000)) {
        if (child.id === id || !child.session_file) continue
        const childFile = resolve(child.session_file)
        if (childFile !== sessionRoot && !childFile.startsWith(`${sessionRoot}${sep}`)) continue
        try {
          const content = await readFile(childFile, 'utf8'), lines = content.split(/\r?\n/), header = JSON.parse(lines[0] || '{}') as { type?: string; parentSession?: string }
          if (header.type === 'session' && header.parentSession?.replaceAll('\\', '/').toLowerCase() === targetKey) {
            if (parentSession) header.parentSession = parentSession
            else delete header.parentSession
            lines[0] = JSON.stringify(header)
            await writeFile(childFile, lines.join('\n'), 'utf8')
          }
        } catch { /* skip malformed child sessions */ }
      }
    }
    live?.unsubscribe(); live?.handle.dispose(); this.live.delete(id); this.writer.deleteAgentSession(id)
    if (sessionFile) await rm(sessionFile, { force: true })
    this.emit({ id: randomUUID(), session_id: id, type: 'session.closed', at: new Date().toISOString(), data: {} })
    this.writer.audit(id, record.project_root, 'session.deleted', {})
  }

  async close(): Promise<void> {
    this.closed = true
    for (const [id, waiter] of this.approvalWaiters) { waiter.reject(new Error('Agent 服务关闭，审批等待已中止')); this.approvalWaiters.delete(id) }
    for (const [id, barrier] of this.approvalBarriers) { barrier.resolve(); this.approvalBarriers.delete(id) }
    await Promise.allSettled(this.openLocks.values())
    for (const [id, live] of this.live) {
      if (live.idleTimer) clearTimeout(live.idleTimer)
      if (live.handle.state().isStreaming) await live.handle.abort().catch(() => {})
      live.unsubscribe(); live.handle.dispose(); this.live.delete(id)
    }
    await this.backend.close()
  }
}
