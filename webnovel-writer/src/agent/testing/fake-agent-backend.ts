import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { AgentAuthInteraction, AgentBackend, AgentBranchNode, AgentHandle, AgentHandleState, AgentModelInfo, AgentProviderInfo, CreateAgentHandleOptions } from '../pi-types.js'

class FakeHandle implements AgentHandle {
  private listeners = new Set<(event: Record<string, unknown>) => void>()
  private streaming = false
  private messages: unknown[] = []
  private entryIds: string[] = []
  private entries = new Map<string, { id: string; parentId: string | null; message: any }>()
  private leafId: string | null = null
  private model: { provider: string; modelId: string }
  private thinkingLevel: CreateAgentHandleOptions['thinkingLevel']
  private activeTools: string[]

  constructor(private readonly options: CreateAgentHandleOptions, private readonly onPrompt?: (message: string) => Promise<void>, private readonly lifecycle?: { turnEndDelayMs: number; additionalTurnEnds: number }) {
    this.model = options.model || { provider: 'fake', modelId: 'writer' }
    this.thinkingLevel = options.thinkingLevel
    this.activeTools = options.activeTools === undefined ? (options.tools as Array<{ name: string }>).map(tool => tool.name) : [...options.activeTools]
  }
  private branchTree(): AgentBranchNode[] {
    const nodes = new Map<string, AgentBranchNode>()
    for (const entry of this.entries.values()) {
      const content = entry.message?.content
      const preview = typeof content === 'string' ? content : Array.isArray(content) ? content.map((item: any) => item?.text || '').join(' ') : ''
      nodes.set(entry.id, { id: entry.id, parent_id: entry.parentId, type: 'message', role: entry.message?.role || null, preview: preview.slice(0, 100), timestamp: '', children: [] })
    }
    const roots: AgentBranchNode[] = []
    for (const node of nodes.values()) {
      const parent = node.parent_id ? nodes.get(node.parent_id) : undefined
      if (parent) parent.children.push(node); else roots.push(node)
    }
    return roots
  }
  private appendMessage(message: any): string {
    const id = randomUUID()
    this.entries.set(id, { id, parentId: this.leafId, message })
    this.leafId = id
    this.messages.push(message); this.entryIds.push(id)
    return id
  }
  state(): AgentHandleState { const availableTools = (this.options.tools as Array<{name: string; description?: string}>).map(tool => ({ name: tool.name, description: tool.description || '', active: this.activeTools.includes(tool.name) })); return { sessionId: this.options.sessionId, sessionFile: this.options.sessionFile || join(this.options.sessionDir, `${this.options.sessionId}.jsonl`), isStreaming: this.streaming, isCompacting: false, messages: this.messages, entryIds: this.entryIds, activeLeafId: this.leafId, branchTree: this.branchTree(), contextUsage: null, model: this.model, thinkingLevel: this.thinkingLevel, activeTools: [...this.activeTools], availableTools } }
  subscribe(listener: (event: Record<string, unknown>) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  private emit(event: Record<string, unknown>) { for (const listener of this.listeners) listener(event) }
  private async tool(name: string, params: Record<string, unknown>): Promise<void> {
    if (!this.activeTools.includes(name)) return
    const tool = (this.options.tools as Array<{ name: string; execute: (id: string, params: any) => Promise<unknown> }>).find(item => item.name === name)
    if (!tool) return
    const id = `fake-${name}`
    this.emit({ type: 'tool_execution_start', toolCallId: id, toolName: name, args: params })
    const result = await tool.execute(id, params)
    this.emit({ type: 'tool_execution_end', toolCallId: id, toolName: name, result, isError: false })
  }
  async prompt(message: string): Promise<void> {
    this.streaming = true; this.emit({ type: 'agent_start' }); this.appendMessage({ role: 'user', content: message })
    await this.onPrompt?.(message)
    const chapter = Number(message.match(/chapter=(\d+)/)?.[1] || message.match(/第(\d+)章/)?.[1] || 1)
    const revision = Number(message.match(/base_revision=(\d+)/)?.[1] || message.match(/expected_revision=(\d+)/)?.[1] || 0)
    if (message.includes('正文生成任务') || message.includes('工作台改稿任务')) {
      await this.tool('story_context', { chapter })
      await this.tool('story_search', { query: `第${chapter}章 出场人物 未解决冲突 伏笔`, limit: 8 })
    }
    if (message.includes('定稿前记忆提取任务')) {
      await this.tool('story_context', { chapter })
      await this.tool('story_search', { query: `第${chapter}章 人物 冲突 伏笔`, limit: 8 })
      await this.tool('story_propose_commit', {
        chapter, expected_revision: revision, summary: '定稿测试', artifacts: {
          planned_nodes: [], covered_nodes: [], missed_nodes: [], extra_nodes: [], pending_disambiguation: [],
          accepted_events: [{ event_type: 'open_loop_created', subject: '失踪者的录音', payload: { target_chapter: chapter + 10, tier: '核心' } }],
          state_deltas: [], entity_deltas: [], entities_appeared: [], scenes: [],
          chapter_meta: { hook_type: '悬念', hook_strength: 'strong', coolpoint_patterns: [], micropayoffs: [], hard_violations: [], soft_suggestions: [], is_transition: false, override_count: 0, debt_balance: 0 },
          dominant_strand: 'quest', summary_text: '本章推进寻找失踪者的主线',
        },
      })
    }
    if (message.includes('工作台正文生成任务') || message.includes('工作台改稿任务')) await this.tool('story_draft', { chapter, content: 'Pi Agent 生成的测试正文', base_revision: revision })
    if (message.includes('工作台深度审查任务')) await this.tool('story_review', { chapter, expected_revision: revision, summary: 'Pi Agent 审查通过', blocking_count: 0, issues: [] })
    if (message.includes('删除章节正文前的风险评估任务')) {
      await this.tool('story_context', { chapter })
      await this.tool('story_search', { query: `第${chapter}章 后续依赖 人物状态 伏笔`, limit: 8 })
    }
    if (message.includes('审查驱动改稿任务')) {
      await this.tool('story_draft', { chapter, content: 'Pi Agent 根据审查修改后的正文', base_revision: revision })
      await this.tool('story_review', { chapter, expected_revision: revision + 1, summary: 'Pi Agent 复审通过', blocking_count: 0, issues: [] })
    }
    if (message.includes('工作台大纲任务')) await this.tool('story_plan', { volume: Number(message.match(/第(\d+)卷/)?.[1] || 1), markdown: '# Pi Agent 测试卷纲', summary: '测试大纲' })
    let response = '完成'
    if (message.includes('WEBNOVEL_STYLE_LEARNING')) response = JSON.stringify({
      name: '测试学习文风', summary: '克制、紧凑的第三人称叙事', narrative_voice: '第三人称限知，贴近主角感受',
      sentence_rhythm: '短句推进，关键处用中长句放缓', dialogue_style: '对白简短，依靠潜台词制造张力',
      description_style: '使用可感知细节，避免堆砌形容词', emotional_tone: '克制而有暗流', pacing: '场景内持续推进信息差',
      vocabulary: '具体动词优先', avoid_patterns: '避免空泛总结和连续感叹', custom_rules: '章末保留一个未回答的问题',
    })
    if (message.includes('WEBNOVEL_STYLE_DISCUSSION')) response = JSON.stringify({ reply: '建议让对话更克制，并用动作承载潜台词。', patch: { dialogue_style: '对白简短克制，以动作和停顿表达潜台词' } })
    if (message.includes('WEBNOVEL_IMPORT_ANALYSIS')) response = JSON.stringify({ title: '导入测试小说', genre: '玄幻', target_words: 1000, target_chapters: 2, one_liner: '少年寻找师父', core_conflict: '守护与追查冲突', target_reader: '玄幻读者', platform: '测试', protagonist_name: '顾川', protagonist_desire: '找到师父', protagonist_flaw: '独断', antagonist_mirror: '镜像对手', golden_finger_type: '残卷', golden_finger_cost: '遗失记忆', world_scale: '宗门', power_system_type: '灵力', factions: '青崖宗', anti_trope: '力量必有代价', hard_constraints: ['事实不可改写', '使用必须付出代价'], core_selling_points: ['宗门悬疑'], opening_hook: '山门逆响' })
    if (message.includes('WEBNOVEL_PROJECT_IMPORT_INSPECTION') && !message.includes('FORMAT_CORRECTION')) response = '第3章正文已保存至草稿。'
    if (message.includes('WEBNOVEL_PROJECT_IMPORT_INSPECTION_FORMAT_CORRECTION')) response = JSON.stringify({ classification: 'legacy_project', needs_initialization: true, ready_to_import: true, confidence: 0.98, title: '旧项目测试', reasons: ['存在正文目录', '未上传系统状态文件'], recommended_action: '初始化上传副本并保留原始 Markdown' })
    if (message.includes('删除章节正文前的风险评估任务')) response = JSON.stringify({ can_delete: true, risk_level: 'low', summary: '本章为可废弃测试草稿', reasons: ['尚未定稿', '未发现后续引用'], dependencies: [], recommendation: '备份后可以删除' })
    if (message.includes('WEBNOVEL_CHARACTER_ATLAS_ANALYSIS')) response = JSON.stringify({
      entities: [
        { id: 'gu_chuan', type: '角色', canonical_name: '顾川', tier: '核心', desc: '寻找失踪师父的少年', current: { goal: '寻找师父' }, aliases: ['小川'], first_appearance: 1, last_appearance: 1, is_protagonist: true },
        { id: 'qing_ya_zong', type: '势力', canonical_name: '青崖宗', tier: '重要', desc: '顾川所在宗门', current: {}, aliases: [], first_appearance: 1, last_appearance: 1, is_protagonist: false },
      ],
      relationships: [{ from_entity: 'gu_chuan', to_entity: 'qing_ya_zong', type: '隶属', description: '顾川是青崖宗弟子', chapter: 1 }],
    })
    this.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: response } })
    this.appendMessage({ role: 'assistant', content: [{ type: 'text', text: response }] })
    this.emit({ type: 'agent_end', messages: this.messages })
    for (let index = 0; index < (this.lifecycle?.additionalTurnEnds || 0); index += 1) this.emit({ type: 'agent_end', messages: this.messages })
    if ((this.lifecycle?.turnEndDelayMs || 0) > 0) await new Promise(resolve => setTimeout(resolve, this.lifecycle!.turnEndDelayMs))
    this.streaming = false
    this.emit({ type: 'agent_settled' })
  }
  async steer(message: string) { this.messages.push({ role: 'user', content: message }) }
  async followUp(message: string) { this.messages.push({ role: 'user', content: message }) }
  async abort() { this.streaming = false }
  async compact() {}
  async abortCompaction() {}
  async setModel(provider: string, modelId: string) { this.model = { provider, modelId } }
  async setThinkingLevel(level: CreateAgentHandleOptions['thinkingLevel']) { this.thinkingLevel = level }
  async setActiveTools(toolNames: string[]) { this.activeTools = [...new Set(toolNames)] }
  async setSessionName() {}
  async reload() {}
  async navigate(entryId: string) {
    if (!this.entries.has(entryId)) return { cancelled: true }
    const path: string[] = []
    let current: string | null = entryId
    while (current) { path.unshift(current); current = this.entries.get(current)?.parentId || null }
    this.entryIds = path
    this.messages = path.map(id => this.entries.get(id)!.message)
    this.leafId = entryId
    return { cancelled: false }
  }
  async fork(entryId: string) {
    if (!this.entryIds.includes(entryId)) throw new Error('Invalid entry ID')
    return { sessionId: randomUUID(), sessionFile: `fork-${randomUUID()}.jsonl` }
  }
  dispose() { this.listeners.clear() }
}

export class FakeAgentBackend implements AgentBackend {
  handles: FakeHandle[] = []
  apiKeys = new Map<string, string>()
  modelConfig: Record<string, unknown> = { providers: {} }
  modelSettingsValue: Record<string, unknown> = { enabled_models: [], default_provider: 'fake', default_model: 'writer', default_thinking_level: 'medium', visible_models: [], warnings: [] }
  promptDelayMs = 0
  createDelayMs = 0
  turnEndDelayMs = 0
  additionalTurnEnds = 0
  promptMessages: string[] = []
  async create(options: CreateAgentHandleOptions): Promise<AgentHandle> {
    if (this.createDelayMs > 0) await new Promise(resolve => setTimeout(resolve, this.createDelayMs))
    const handle = new FakeHandle(options, async message => {
      this.promptMessages.push(message)
      if (this.promptDelayMs > 0) await new Promise(resolve => setTimeout(resolve, this.promptDelayMs))
    }, this)
    this.handles.push(handle)
    return handle
  }
  async models(): Promise<AgentModelInfo[]> { return [{ provider: 'fake', model_id: 'writer', name: 'Fake Writer', configured: this.apiKeys.has('fake') || true }] }
  async providers(): Promise<AgentProviderInfo[]> { return [{ id: 'fake', name: 'Fake Provider', configured: this.apiKeys.has('fake'), ...(this.apiKeys.has('fake') ? { credential_type: this.apiKeys.get('fake') === 'oauth' ? 'oauth' as const : 'api_key' as const } : {}), model_count: 1, supports_api_key: true, supports_oauth: true, oauth_name: 'Fake OAuth' }] }
  async setApiKey(provider: string, apiKey: string): Promise<void> { this.apiKeys.set(provider, apiKey) }
  async loginApiKey(provider: string, apiKey: string): Promise<void> { this.apiKeys.set(provider, apiKey) }
  async loginOAuth(provider: string, interaction: AgentAuthInteraction): Promise<void> {
    interaction.notify({ type: 'auth_url', url: `https://example.test/oauth/${provider}`, instructions: '在浏览器中授权' })
    const code = await interaction.prompt({ type: 'manual_code', message: '粘贴授权回调 URL 或认证码' })
    if (code !== 'fake-oauth-code') throw new Error('OAuth code invalid')
    this.apiKeys.set(provider, 'oauth')
  }
  async logoutProvider(provider: string): Promise<void> { this.apiKeys.delete(provider) }
  async modelsConfig() { return { config: this.modelConfig, path: '/fake/models.json' } }
  async saveModelsConfig(config: Record<string, unknown>) { this.modelConfig = structuredClone(config) }
  async discoverModels(provider: string, config: Record<string, unknown>) { return { models: [{ id: `${provider}-discovered`, name: String(config.name || 'Discovered') }], endpoint: 'https://example.test/v1/models' } }
  async testModelConfig(provider: string, _providerConfig: Record<string, unknown>, model: Record<string, unknown>) { return { ok: true, provider, model_id: model.id, latencyMs: 1, responseText: 'OK' } }
  async modelSettings() { return this.modelSettingsValue }
  async saveModelSettings(settings: Record<string, unknown>) { this.modelSettingsValue = { ...this.modelSettingsValue, ...structuredClone(settings) } }
  async modelCatalog(query: string) { return { models: [{ provider_id: 'fake', provider_name: 'Fake', id: query || 'writer', name: 'Catalog Writer', reasoning: true, input: ['text'], context_window: 200000, max_tokens: 16000, cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 } }], recommendation: null, source: 'https://models.dev/api.json' } }
  async resources() { return { skills: [], prompt_templates: [], themes: [], diagnostics: [] } }
  async setSkillEnabled() {}
  async plugins() { return { packages: [], totals: { extensions: 0, skills: 0, prompts: 0, themes: 0 }, diagnostics: [] } }
  async managePlugin(_projectRoot: string, action: string, source = '', scope = 'global') { if ((action === 'install' || action === 'remove' || action === 'disable' || action === 'enable') && !source) throw new Error('插件来源不能为空'); return { packages: [{ source: source || 'fake-plugin', scope, filtered: false, disabled: action === 'disable', installed_path: action === 'remove' ? '' : '/fake/plugin', package_name: source || 'fake-plugin', version: '1.0.0', counts: { extensions: 1, skills: 1, prompts: 0, themes: 0 }, status: action === 'disable' ? 'disabled' : 'loaded' }], totals: { extensions: 1, skills: 1, prompts: 0, themes: 0 }, diagnostics: [] } }
  async exportSessionHtml(sessionFile: string) { return `<!doctype html><html><body><h1>Exported Session</h1><p>${sessionFile}</p></body></html>` }
  async close() {}
}
