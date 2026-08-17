import type { AgentBackend, AgentHandle, AgentHandleState, AgentModelInfo, CreateAgentHandleOptions } from '../pi-types.js'

class FakeHandle implements AgentHandle {
  private listeners = new Set<(event: Record<string, unknown>) => void>()
  private streaming = false
  private messages: unknown[] = []
  constructor(private readonly options: CreateAgentHandleOptions, private readonly onPrompt?: (message: string) => Promise<void>) {}
  state(): AgentHandleState { return { sessionId: this.options.sessionId, sessionFile: '', isStreaming: this.streaming, isCompacting: false, messages: this.messages, contextUsage: null, model: this.options.model || { provider: 'fake', modelId: 'writer' }, thinkingLevel: this.options.thinkingLevel, activeTools: (this.options.tools as Array<{name: string}>).map(tool => tool.name) } }
  subscribe(listener: (event: Record<string, unknown>) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  private emit(event: Record<string, unknown>) { for (const listener of this.listeners) listener(event) }
  private async tool(name: string, params: Record<string, unknown>): Promise<void> {
    const tool = (this.options.tools as Array<{ name: string; execute: (id: string, params: any) => Promise<unknown> }>).find(item => item.name === name)
    if (!tool) return
    const id = `fake-${name}`
    this.emit({ type: 'tool_execution_start', toolCallId: id, toolName: name, args: params })
    const result = await tool.execute(id, params)
    this.emit({ type: 'tool_execution_end', toolCallId: id, toolName: name, result, isError: false })
  }
  async prompt(message: string): Promise<void> {
    this.streaming = true; this.emit({ type: 'agent_start' }); this.messages.push({ role: 'user', content: message })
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
    this.messages.push({ role: 'assistant', content: [{ type: 'text', text: response }] }); this.streaming = false; this.emit({ type: 'agent_end', messages: this.messages })
  }
  async steer(message: string) { this.messages.push({ role: 'user', content: message }) }
  async followUp(message: string) { this.messages.push({ role: 'user', content: message }) }
  async abort() { this.streaming = false }
  async compact() {}
  dispose() { this.listeners.clear() }
}

export class FakeAgentBackend implements AgentBackend {
  handles: FakeHandle[] = []
  apiKeys = new Map<string, string>()
  promptDelayMs = 0
  promptMessages: string[] = []
  async create(options: CreateAgentHandleOptions): Promise<AgentHandle> {
    const handle = new FakeHandle(options, async message => {
      this.promptMessages.push(message)
      if (this.promptDelayMs > 0) await new Promise(resolve => setTimeout(resolve, this.promptDelayMs))
    })
    this.handles.push(handle)
    return handle
  }
  async models(): Promise<AgentModelInfo[]> { return [{ provider: 'fake', model_id: 'writer', name: 'Fake Writer', configured: true }] }
  async setApiKey(provider: string, apiKey: string): Promise<void> { this.apiKeys.set(provider, apiKey) }
  async close() {}
}
