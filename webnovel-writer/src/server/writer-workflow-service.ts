import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { SecretStore } from './secret-store.js'
import type { WriterStore } from './writer-store.js'
import { createNovelProject, initMissingFields, normalizeInitDraft, parseModelJson } from './novel-init-service.js'
import { buildNovelDossier, createImportedNovelProject, loadUploadedNovel } from './novel-import-service.js'
import type { PiSessionService } from '../agent/pi-session-service.js'
import { AgentError } from '../agent/agent-errors.js'
import { contextualizePlanApproval, executeApproval, planApprovalTarget } from '../agent/approval-executor.js'
import type { Draft } from './writer-store.js'
import { formatStyleProfile, normalizeStylePatch, normalizeStyleProfile } from './style-profile.js'
import { buildStagedProjectDossier, promoteStagedProject } from './legacy-project-upload-service.js'
import { useProject } from '../core/project-root.js'

type EventListener = (event: Record<string, unknown>) => void

interface CompletionResult {
  content: string
  model: string
  usage: Record<string, unknown>
  latencyMs: number
}

const MODEL_PRICES: Record<string, { hit: number; miss: number; output: number }> = {
  'deepseek-v4-flash': { hit: 0.0028, miss: 0.14, output: 0.28 },
  'deepseek-v4-pro': { hit: 0.003625, miss: 0.435, output: 0.87 },
}

const INIT_PROTOCOL_PREFIX = `固定初始化协议：先收集故事核与商业定位，再收集主角欲望和缺陷、金手指及不可逆代价、世界规模和力量体系，最后确定一条反套路规则与至少两条硬约束。信息未充分时只讨论，不创建目录、不写入设定集或大纲；参考作品只能提炼结构，禁止复制专名和剧情事实。`

function messageContent(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (!Array.isArray(value)) return ''
  return value.map(part => {
    if (typeof part === 'string') return part
    if (!part || typeof part !== 'object') return ''
    const item = part as { text?: unknown; content?: unknown }
    return typeof item.text === 'string' ? item.text : typeof item.content === 'string' ? item.content : ''
  }).join('').trim()
}

interface ReviewIssue {
  severity: 'high' | 'medium' | 'low'
  category: string
  description: string
  location: string
  fix_hint: string
  blocking: boolean
}

function reviewIssues(value: unknown): ReviewIssue[] {
  if (!Array.isArray(value)) return []
  return value.slice(0, 50).filter(item => item && typeof item === 'object').map(item => {
    const issue = item as Record<string, unknown>
    const severity = ['high', 'medium', 'low'].includes(String(issue.severity)) ? String(issue.severity) as ReviewIssue['severity'] : 'medium'
    return {
      severity,
      category: String(issue.category || '综合').slice(0, 120),
      description: String(issue.description || '').slice(0, 4000),
      location: String(issue.location || '').slice(0, 1000),
      fix_hint: String(issue.fix_hint || '').slice(0, 4000),
      blocking: Boolean(issue.blocking),
    }
  }).filter(issue => issue.description)
}

function parseReviewResult(content: string): { summary: string; issues: ReviewIssue[] } {
  const clean = content.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  const parsed = JSON.parse(clean) as Record<string, unknown>
  return { summary: String(parsed.summary || '').slice(0, 8000), issues: reviewIssues(parsed.issues) }
}

function lastAssistantText(messages: unknown[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message || typeof message !== 'object') continue
    const item = message as { role?: unknown; content?: unknown }
    if (item.role === 'assistant') {
      const content = messageContent(item.content)
      if (content) return content
    }
  }
  return ''
}

export function usablePlanMarkdown(content: string, startChapter: number, endChapter: number): string {
  const markdown = content.replace(/^```(?:markdown|md)?\s*/i, '').replace(/\s*```$/, '').trim()
  if (markdown.length < 300) return ''
  const hasStructure = /^#{1,4}\s+/m.test(markdown) || /(?:核心事件|章节目标|本章目标|伏笔|章末钩子)/.test(markdown)
  const hasRequestedChapter = startChapter !== endChapter || new RegExp(`第\\s*0*${startChapter}\\s*章`).test(markdown)
  return hasStructure && hasRequestedChapter ? markdown : ''
}

export class WriterWorkflowService {
  private readonly listeners = new Set<EventListener>()
  private readonly controllers = new Map<string, AbortController>()
  private closed = false

  constructor(
    private readonly projectRoot: string,
    private readonly store: WriterStore,
    private readonly secrets: SecretStore,
    private readonly fetchImpl: typeof globalThis.fetch = globalThis.fetch,
    private readonly agent?: PiSessionService,
  ) {
    this.store.failQueuedWorkflows(projectRoot, '服务升级前创建的任务未被执行器接管，请重新点击生成。')
    this.store.settleNonInteractiveAwaitingWorkflows(projectRoot)
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  publishWorkflow(workflow: Record<string, unknown>): void {
    this.publish({ type: 'workflow', workflow })
  }

  start(request: Record<string, unknown>): Record<string, unknown> {
    const type = String(request.type || '')
    const requestPayload = request.payload && typeof request.payload === 'object' ? request.payload as Record<string, unknown> : {}
    const duplicate = this.store.workflows(this.projectRoot, 200).find(item => {
      if (String(item.type) !== type || !['queued', 'running', 'awaiting_user'].includes(String(item.status))) return false
      const previous = item.request as Record<string, any>
      if (['write', 'revise', 'review', 'review_revise'].includes(type)) return Number(previous.chapter) === Number(request.chapter)
      if (type === 'plan') return Number(previous.volume || 1) === Number(request.volume || 1)
        && Number(previous.payload?.start_chapter || 1) === Number(requestPayload.start_chapter || 1)
        && Number(previous.payload?.end_chapter || previous.payload?.start_chapter || 1) === Number(requestPayload.end_chapter || requestPayload.start_chapter || 1)
      if (['init', 'project_import_inspect'].includes(type)) return true
      return false
    })
    if (duplicate) {
      this.publish({ type: 'workflow', workflow: duplicate, reused: true })
      return duplicate
    }
    const workflow = this.store.createWorkflow(this.projectRoot, request)
    this.publish({ type: 'workflow', workflow })
    setImmediate(() => void this.execute(String(workflow.id)))
    return workflow
  }

  async action(id: string, action: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const workflow = this.store.workflow(this.projectRoot, id)
    if (!workflow) throw new Error('工作流记录不存在')
    if (action !== 'confirm') throw new Error(`不支持的工作流操作：${action}`)
    const workflowResult = workflow.result as Record<string, unknown>
    if (workflow.type === 'plan' && workflow.status === 'awaiting_user' && workflowResult.agent_approval_id) {
      const approval = this.store.approval(String(workflowResult.agent_approval_id))
      if (!approval) throw new AgentError('agent_session_not_found', '大纲确认请求不存在', 404)
      if (approval.status === 'rejected') throw new AgentError('agent_approval_used', '这份大纲已被拒绝，请重新发起讨论', 409)
      let effectiveApproval = approval
      if (approval.status === 'expired') {
        effectiveApproval = this.store.createApproval(approval.session_id, approval.project_root, approval.operation, approval.payload)
      }
      const contextualApproval = contextualizePlanApproval(effectiveApproval, workflow.request as Record<string, unknown>)
      let applied = approval.result
      const expectedPath = planApprovalTarget(contextualApproval)
      if (effectiveApproval.status === 'pending' || String(applied.path || '') !== expectedPath) {
        applied = await executeApproval(contextualApproval, this.store)
        this.store.resolveApproval(effectiveApproval.id, 'approved', applied)
      }
      return this.update(id, { status: 'completed', stage: 'completed', progress: 100, result: { ...workflowResult, agent_approval_id: effectiveApproval.id, approval_result: applied } })
    }
    if (workflow.type === 'project_import_inspect' && workflow.status === 'awaiting_user') {
      const request = workflow.request as { payload?: Record<string, unknown> }
      const uploadId = String(request.payload?.upload_id || '')
      const workspaceRoot = String(request.payload?.workspace_root || dirname(this.projectRoot))
      const analysis = workflowResult.analysis as Record<string, unknown> | undefined
      if (!analysis || analysis.ready_to_import === false) throw new Error('Agent 判断当前目录还不能作为已有小说项目导入')
      const initialize = payload.initialize === undefined ? Boolean(analysis.needs_initialization) : Boolean(payload.initialize)
      this.update(id, { status: 'running', stage: 'promoting_project', progress: 82, result: workflowResult })
      const report = await promoteStagedProject(join(this.projectRoot, '.webnovel', 'imports'), uploadId, workspaceRoot, initialize)
      await useProject(report.project_root, dirname(this.projectRoot))
      const isCurrent = resolve(report.project_root) === resolve(this.projectRoot)
      return this.update(id, {
        status: 'completed', stage: 'completed', progress: 100,
        result: {
          ...workflowResult,
          ...report,
          registered: true,
          active: isCurrent,
          restart_required: !isCurrent,
          restart_command: !isCurrent ? `webnovel --project-root "${report.project_root}" start` : '',
        },
      })
    }
    if (workflow.type !== 'init' || workflow.status !== 'awaiting_user') throw new Error('当前工作流不能执行该确认操作')
    const result = workflow.result as { candidates?: unknown[] }
    const request = workflow.request as { payload?: Record<string, unknown>; project_root?: unknown }
    const index = Number(payload.candidate_index)
    const candidate = Array.isArray(result.candidates) ? result.candidates[index] : undefined
    if (!candidate || typeof candidate !== 'object') throw new Error('请选择有效的创意候选')
    const base = normalizeInitDraft(request.payload)
    const selected = normalizeInitDraft({ ...base, ...candidate as Record<string, unknown> })
    const workspaceRoot = String(request.project_root || request.payload?.workspace_root || this.projectRoot)
    this.update(id, { status: 'running', stage: 'creating_project', progress: 85, result: { ...result, selected_candidate_index: index } })
    try {
      const created = await createNovelProject(workspaceRoot, selected)
      return this.update(id, { status: 'completed', stage: 'completed', progress: 100, result: { ...result, selected_candidate_index: index, selected_candidate: selected, ...created } })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      this.update(id, { status: 'failed', stage: 'failed', error: detail })
      throw error
    }
  }

  deleteAwaiting(id: string): Record<string, unknown> {
    const workflow = this.store.workflow(this.projectRoot, id)
    if (!workflow) throw new AgentError('agent_session_not_found', '工作流记录不存在', 404)
    if (!['awaiting_user', 'failed', 'completed'].includes(String(workflow.status))) {
      throw new AgentError('agent_busy', '只能清理等待确认、执行失败或已完成的任务；排队中或执行中的任务请先等待结束', 409)
    }
    const result = workflow.result as Record<string, unknown>
    const approvalId = String(result.agent_approval_id || '')
    if (approvalId) {
      const approval = this.store.approval(approvalId)
      if (approval?.status === 'pending') this.agent?.completeApproval(this.store.resolveApproval(approvalId, 'rejected', { rejected: true, reason: 'workflow_deleted' }))
    }
    if (!this.store.deleteWorkflow(this.projectRoot, id)) throw new AgentError('agent_session_not_found', '工作流记录不存在', 404)
    const deleted = { deleted: true, id, type: workflow.type, status: workflow.status }
    this.publish({ type: 'workflow_deleted', workflow_id: id, workflow: deleted })
    return deleted
  }

  close(): void {
    this.closed = true
    for (const controller of this.controllers.values()) controller.abort()
    this.controllers.clear()
    this.listeners.clear()
  }

  private publish(event: Record<string, unknown>): void {
    for (const listener of this.listeners) {
      try { listener(event) } catch { /* disconnected listener */ }
    }
  }

  private update(id: string, changes: Parameters<WriterStore['updateWorkflow']>[2]): Record<string, unknown> {
    const workflow = this.store.updateWorkflow(this.projectRoot, id, changes)
    this.publish({ type: 'workflow', workflow })
    return workflow
  }

  private console(id: string, event: string, fields: Record<string, unknown> = {}): void {
    this.publish({ type: 'llm_console', event, workflow_id: id, timestamp: new Date().toISOString(), ...fields })
  }

  private async projectContext(chapter: number): Promise<string> {
    const candidates = [
      join(this.projectRoot, '.webnovel', 'state.json'),
      join(this.projectRoot, '大纲', '总纲.md'),
      join(this.projectRoot, '大纲', '第1卷-详细大纲.md'),
      join(this.projectRoot, '.story-system', 'chapters', `chapter_${String(chapter).padStart(3, '0')}.json`),
      join(this.projectRoot, '.story-system', 'chapters', `chapter_${String(chapter).padStart(3, '0')}.md`),
    ]
    const parts: string[] = []
    for (const path of candidates) {
      if (!existsSync(path)) continue
      const content = await readFile(path, 'utf8')
      parts.push(`### ${path.slice(this.projectRoot.length + 1)}\n${content}`)
    }
    return parts.join('\n\n').slice(0, 80_000)
  }

  private chapterOutlinePath(chapter: number): string | undefined {
    const outlineRoot = join(this.projectRoot, '大纲')
    const padded = String(chapter).padStart(3, '0')
    const canonical = [
      join(outlineRoot, `细纲_第${padded}章.md`),
      join(outlineRoot, `细纲_第${chapter}章.md`),
      join(outlineRoot, `第${padded}章_细纲.md`),
      join(outlineRoot, `第${chapter}章_细纲.md`),
    ]
    for (const path of canonical) {
      if (existsSync(path) && readFileSync(path, 'utf8').trim()) return path
    }
    if (!existsSync(outlineRoot)) return undefined
    const pending = [outlineRoot]
    while (pending.length) {
      const directory = pending.pop()!
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name)
        if (entry.isDirectory()) { pending.push(path); continue }
        if (!entry.isFile() || !/\.md$/i.test(entry.name) || !/(?:细纲|章纲)/.test(entry.name)) continue
        const numbers = [...entry.name.matchAll(/\d+/g)].map(match => Number(match[0]))
        if (numbers.includes(chapter) && readFileSync(path, 'utf8').trim()) return path
      }
    }
    return undefined
  }

  hasChapterOutline(chapter: number): boolean {
    return Number.isInteger(chapter) && chapter > 0 && Boolean(this.chapterOutlinePath(chapter))
  }

  latestWrittenChapter(): number {
    let latest = this.store.draftSummaries(this.projectRoot)
      .filter(item => item.word_count > 0)
      .reduce((maximum, item) => Math.max(maximum, item.chapter), 0)
    const manuscriptRoot = join(this.projectRoot, '正文')
    if (!existsSync(manuscriptRoot)) return latest
    const pending = [manuscriptRoot]
    while (pending.length) {
      const directory = pending.pop()!
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name)
        if (entry.isDirectory()) { pending.push(path); continue }
        if (!entry.isFile()) continue
        const match = /^第0*(\d+)章(?:[-_ ].*?)?\.(?:md|txt|markdown)$/i.exec(entry.name)
        if (match && readFileSync(path, 'utf8').trim()) latest = Math.max(latest, Number(match[1]))
      }
    }
    return latest
  }

  nextWritableChapter(): number { return this.latestWrittenChapter() + 1 }

  private async executeWithAgent(
    id: string,
    type: string,
    request: Record<string, any>,
    chapter: number,
    instruction: string,
    context: string,
    current: Draft | undefined,
  ): Promise<void> {
    if (!this.agent) throw new Error('Pi Agent 服务未启用')
    const settings = this.store.settings()
    const provider = String(settings.agent_model_provider || '')
    const modelId = String(settings.agent_model_id || '')
    const configuredThinking = String(settings.agent_thinking_level || '')
    const thinkingLevel = (['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(configuredThinking)
      ? configuredThinking : ['review', 'review_revise', 'init', 'import_novel', 'project_import_inspect', 'style_learn'].includes(type) ? 'high' : 'medium') as any
    let prompt = ''
    const styleProfile = normalizeStyleProfile(settings.style_profile)
    const styleRules = formatStyleProfile(styleProfile)
    let imported: Awaited<ReturnType<typeof loadUploadedNovel>> | undefined
    let selectedReviewIssues: Array<Record<string, unknown>> = []
    if (type === 'write') {
      prompt = `这是工作台正文生成任务。必须先调用 story_context 读取第${chapter}章上下文和最近章节记忆，再调用 story_search 检索与本章目标、出场人物、未解决冲突和伏笔相关的事实，然后创作完整正文。作者要求：${instruction || '按照章纲完成本章'}。${styleRules}必须调用 story_draft 保存完整正文，chapter=${chapter}，base_revision=${current?.revision || 0}。保存后简短汇报，不要申请定稿。`
    } else if (type === 'revise') {
      if (!current?.content.trim()) throw new Error('当前章节没有可供改写的草稿')
      prompt = `这是工作台改稿任务。必须调用 story_context 读取第${chapter}章及最近章节记忆，并调用 story_search 检索人物、冲突和伏笔，再根据作者要求改写：${instruction || '改善节奏、文笔与连贯性'}。${styleRules}必须调用 story_draft 保存修改后的完整正文，chapter=${chapter}，base_revision=${current.revision}。不要申请定稿。`
    } else if (type === 'review') {
      if (!current?.content.trim()) throw new Error('当前章节没有可供审查的草稿')
      prompt = `这是工作台深度审查任务。调用 story_context 读取第${chapter}章，按剧情一致性、人物动机、节奏、文笔、章末钩子进行结构化审查。必须调用 story_review 保存结论，chapter=${chapter}，expected_revision=${current.revision}；issues包含 severity/category/description/location/fix_hint/blocking。不要修改正文。`
    } else if (type === 'review_revise') {
      if (!current?.content.trim() || current.reviewed_sha256 !== current.sha256) throw new Error('审查结论已过期，请先重新运行深度审查')
      const indices: number[] | undefined = Array.isArray(request.payload?.issue_indices) ? request.payload.issue_indices.map(Number) : undefined
      const issues = reviewIssues(current.review?.issues)
      const selected = indices?.length ? indices.filter(index => Number.isInteger(index) && issues[index]).map(index => ({ index, ...issues[index]! })) : issues.map((issue, index) => ({ index, ...issue }))
      if (!selected.length) throw new Error('当前审查没有可执行的修改项')
      selectedReviewIssues = selected
      prompt = `这是审查驱动改稿任务。调用 story_context 读取第${chapter}章，只修复以下审查问题：${JSON.stringify(selected)}。${styleRules}先调用 story_draft 保存修改后的完整正文，chapter=${chapter}，base_revision=${current.revision}；然后对新 revision=${current.revision + 1} 重新审查并调用 story_review 保存结果。不要申请定稿。`
    } else if (type === 'chat') {
      const payload = request.payload || {}, selected = String(payload.selected_text || '')
      prompt = `这是工作台创作问答。${chapter ? `先调用 story_context 读取第${chapter}章。` : ''}${selected ? `作者引用正文：\n${selected}\n` : ''}作者问题：${instruction || '请分析并给出建议'}。${styleRules}只回答和建议，不要保存草稿、写入大纲或申请定稿。`
    } else if (type === 'style_learn') {
      const sample = String(request.payload?.sample || '').trim().slice(0, 60_000)
      if (sample.length < 80) throw new Error('文风样本至少需要 80 个字符')
      prompt = `WEBNOVEL_STYLE_LEARNING\n分析下面的中文小说样本，只提炼可复用的表达规律，不复制情节、专名或原句。只输出严格 JSON 对象，字段为 name,summary,narrative_voice,sentence_rhythm,dialogue_style,description_style,emotional_tone,pacing,vocabulary,avoid_patterns,custom_rules。每项给出具体可执行规则，不要调用工具。已有文风档案：${JSON.stringify(styleProfile)}\n\n[样本]\n${sample}`
    } else if (type === 'style_discuss') {
      const history = Array.isArray(request.payload?.history) ? request.payload.history.slice(-10) : []
      prompt = `WEBNOVEL_STYLE_DISCUSSION\n你是当前小说的文风编辑，与作者讨论文风档案。依据当前档案 ${JSON.stringify(styleProfile)} 和历史 ${JSON.stringify(history)} 回答作者问题“${instruction || '请评价当前文风档案'}”。只输出严格 JSON：{"reply":"讨论回复","patch":{}}。patch只放你明确建议修改的文风字段，可用字段：name,summary,narrative_voice,sentence_rhythm,dialogue_style,description_style,emotional_tone,pacing,vocabulary,avoid_patterns,custom_rules。不要自动保存，不要调用工具。`
    } else if (type === 'plan') {
      const start = Number(request.payload?.start_chapter || 1), end = Number(request.payload?.end_chapter || start + 9), volume = Number(request.volume || 1)
      prompt = `这是工作台大纲任务。读取故事状态与必要上下文，为第${volume}卷第${start}-${end}章生成可执行大纲。要求：${instruction || '规划主线、爽点循环和章末钩子'}。必须调用 story_plan 提交完整 Markdown 大纲并创建作者确认请求，volume=${volume}，plan_kind=${start === end ? 'chapter' : 'volume'}，start_chapter=${start}，end_chapter=${end}。`
    } else if (type === 'init_discuss') {
      const payload = request.payload || {}
      prompt = `WEBNOVEL_INIT_DISCUSSION\n这是创建小说讨论任务。根据当前草案 ${JSON.stringify(normalizeInitDraft(payload.draft))}、历史 ${JSON.stringify(Array.isArray(payload.history) ? payload.history.slice(-10) : [])} 和作者本轮输入“${instruction}”，只输出严格 JSON：{"reply":"面向作者的回复","patch":{},"missing_fields":[],"summary":"方向摘要"}。patch只使用小说初始化扁平字段，hard_constraints和core_selling_points为数组。不要调用写入工具。`
    } else if (type === 'init') {
      const draft = normalizeInitDraft(request.payload)
      const missing = initMissingFields(draft)
      if (missing.length) throw new Error(`请先通过讨论或表单补齐：${missing.join('、')}`)
      prompt = `WEBNOVEL_INIT_CANDIDATES\n根据已确认信息 ${JSON.stringify(draft)} 生成3套差异化中文网文创意。只输出严格 JSON：{"candidates":[候选]}。每个候选必须保留所有初始化扁平字段，含反套路、至少两条硬约束、开篇钩子和 score。不要调用写入工具。`
    } else if (type === 'import_novel') {
      const payload = request.payload || {}, uploadId = String(payload.upload_id || '')
      if (!/^[0-9a-f-]{36}$/i.test(uploadId)) throw new Error('无效的导入会话')
      this.update(id, { stage: 'agent_parsing_novel', progress: 12, result: { execution_mode: 'pi-agent' } })
      imported = await loadUploadedNovel(join(this.projectRoot, '.webnovel', 'imports'), uploadId)
      prompt = `WEBNOVEL_IMPORT_ANALYSIS\n根据覆盖每章首尾的整书档案还原已有小说事实。只输出严格 JSON，包含 title,genre,target_words,target_chapters,one_liner,core_conflict,target_reader,platform,protagonist_name,protagonist_desire,protagonist_flaw,antagonist_mirror,golden_finger_type,golden_finger_cost,world_scale,power_system_type,factions,anti_trope,hard_constraints,core_selling_points,opening_hook。hard_constraints至少2条；不确定用“未明确”。不要调用写入工具。\n\n${buildNovelDossier(imported.chapters, String(payload.title_hint || ''))}`
    } else if (type === 'project_import_inspect') {
      const payload = request.payload || {}, uploadId = String(payload.upload_id || '')
      if (!/^[0-9a-f-]{36}$/i.test(uploadId)) throw new Error('无效的项目上传会话')
      this.update(id, { stage: 'agent_inspecting_project', progress: 20, result: { execution_mode: 'pi-agent' } })
      const dossier = await buildStagedProjectDossier(join(this.projectRoot, '.webnovel', 'imports'), uploadId)
      prompt = `WEBNOVEL_PROJECT_IMPORT_INSPECTION
这是一个独立的结构分类任务。忽略当前创作主会话此前的正文生成、改稿和讨论内容，只处理下面提供的项目元数据。
你只负责判断上传目录是什么项目，以及是否需要初始化，禁止分析完整剧情、角色、文风或逐章内容，禁止调用任何工具。
只输出严格 JSON：{"classification":"new_project|legacy_project|initialized_project","needs_initialization":true,"ready_to_import":true,"confidence":0.0,"title":"项目名","reasons":["依据"],"recommended_action":"建议"}。
判定规则：存在可解析 state.json 标记属于 initialized_project；有正文但没有系统状态属于 legacy_project；没有正文的资料目录属于 new_project 且 ready_to_import=false。系统标记只用于识别，不代表其内容已上传。不得根据节选推断剧情完整性。
目录元数据：${JSON.stringify(dossier.metadata)}
确定性结构检查：${JSON.stringify(dossier.deterministic_report)}
最小节选（最多总纲与第一章各前800字符）：${JSON.stringify(dossier.excerpts)}`
    } else throw new Error(`Pi Agent 尚未接入工作台任务：${type}`)

    const reusableTitle = type === 'chat' && chapter ? `正文讨论·第${chapter}章`
      : ['write', 'revise', 'review', 'review_revise'].includes(type) && chapter ? `正文创作·第${chapter}章`
      : type === 'plan' ? '大纲讨论'
        : type === 'style_discuss' || type === 'style_learn' ? '文风讨论'
          : type === 'init_discuss' ? '小说创建讨论' : ''
    const projectInspectTitle = type === 'project_import_inspect' ? `项目接入检查·${String(request.payload?.root_name || '未命名')}` : ''
    const effectiveTitle = projectInspectTitle || reusableTitle
    const existing = effectiveTitle ? this.agent.list(200).find(item => item.title === effectiveTitle && item.status !== 'running') : undefined
    const session = existing ? await this.agent.get(existing.id) : await this.agent.create({
      mode: 'agent',
      ...(provider && modelId ? { model: { provider, modelId } } : {}),
      thinkingLevel,
      title: effectiveTitle || `工作台·${type}${chapter ? `·第${chapter}章` : ''}`,
    })
    const baseResult = { agent_session_id: session.id, execution_mode: 'pi-agent' }
    this.update(id, { status: 'running', stage: 'agent_preparing', progress: type === 'import_novel' ? 18 : 10, result: baseResult })

    let thinkingObserved = false
    const startedTools = new Set<string>()
    const terminal = new Promise<void>((resolve, reject) => {
      const unsubscribe = this.agent!.subscribe(session.id, event => {
        this.publish({ type: 'agent_event', workflow_id: id, session_id: session.id, event })
        if (type === 'chat' && event.type === 'message.delta') this.publish({ type: 'text_delta', workflow_id: id, delta: String(event.data.delta || '') })
        if (event.type === 'thinking.delta' && !thinkingObserved) { thinkingObserved = true; this.update(id, { stage: 'agent_thinking', progress: 28 }) }
        if (event.type === 'tool.started') {
          const toolName = String(event.data.tool_name || 'unknown')
          if (!startedTools.has(toolName)) { startedTools.add(toolName); this.update(id, { stage: `agent_tool:${toolName}`, progress: 52 }) }
        }
        if (event.type === 'approval.required') {
          const approval = event.data.approval && typeof event.data.approval === 'object' ? event.data.approval as Record<string, unknown> : {}
          const currentWorkflow = this.store.workflow(this.projectRoot, id)
          this.update(id, { status: 'awaiting_user', stage: 'agent_waiting_approval', progress: 72, result: { ...(currentWorkflow?.result as Record<string, unknown> || {}), agent_session_id: session.id, agent_approval_id: String(approval.id || '') } })
        }
        if (event.type === 'approval.resolved') this.update(id, { status: 'running', stage: 'agent_resuming_after_approval', progress: 78 })
        if (event.type === 'run.completed') { unsubscribe(); resolve() }
        if (event.type === 'run.failed') { unsubscribe(); reject(new Error(String(event.data.error || 'Pi Agent 任务失败'))) }
      })
    })
    const approvalIdsBeforeRun = type === 'plan'
      ? new Set(this.store.approvals(this.projectRoot).filter(item => item.operation === 'plan.apply').map(item => item.id))
      : new Set<string>()
    await this.agent.promptAndWait(session.id, prompt)
    await terminal
    const finalSession = await this.agent.get(session.id)
    const agentMeta = { ...baseResult, agent_model: `${finalSession.model_provider}/${finalSession.model_id}`, context_usage: finalSession.context_usage }

    if (['write', 'revise'].includes(type)) {
      const draft = this.store.draft(this.projectRoot, chapter)
      if (draft.revision <= (current?.revision || 0)) throw new Error('Pi Agent 未调用 story_draft 保存新草稿')
      this.update(id, { status: 'completed', stage: 'edit_draft', progress: 100, result: { ...agentMeta, chapter, draft } })
    } else if (type === 'review') {
      const draft = this.store.draft(this.projectRoot, chapter)
      if (draft.reviewed_sha256 !== draft.sha256) throw new Error('Pi Agent 未调用 story_review 保存审查结论')
      this.update(id, { status: 'completed', stage: 'completed', progress: 100, result: { ...agentMeta, review: draft.review, draft } })
    } else if (type === 'review_revise') {
      const draft = this.store.draft(this.projectRoot, chapter)
      if (draft.revision <= (current?.revision || 0)) throw new Error('Pi Agent 未调用 story_draft 保存改稿')
      if (draft.reviewed_sha256 === draft.sha256) this.update(id, { status: 'completed', stage: 'completed', progress: 100, result: { ...agentMeta, draft, review: draft.review, applied_issues: selectedReviewIssues } })
      else this.update(id, { status: 'completed', stage: 're_review_failed', progress: 100, result: { ...agentMeta, draft, applied_issues: selectedReviewIssues, review_error: 'Pi Agent 已保存改稿，但没有完成 story_review，请手动深度审查' } })
    } else if (type === 'chat') {
      const reply = lastAssistantText(finalSession.messages)
      this.update(id, { status: 'completed', stage: 'completed', progress: 100, result: { ...agentMeta, reply } })
    } else if (type === 'style_learn') {
      const learned = normalizeStyleProfile({
        ...styleProfile,
        ...parseModelJson(lastAssistantText(finalSession.messages)),
        learned_from: String(request.payload?.source_label || '正文样本'),
        updated_at: new Date().toISOString(),
      })
      this.store.saveSettings({ style_profile: learned })
      this.update(id, { status: 'completed', stage: 'style_learned', progress: 100, result: { ...agentMeta, profile: learned } })
    } else if (type === 'style_discuss') {
      const parsed = parseModelJson(lastAssistantText(finalSession.messages))
      this.update(id, { status: 'completed', stage: 'style_discussed', progress: 100, result: { ...agentMeta, reply: String(parsed.reply || ''), patch: normalizeStylePatch(parsed.patch) } })
    } else if (type === 'plan') {
      const start = Number(request.payload?.start_chapter || 1), end = Number(request.payload?.end_chapter || start + 9), volume = Number(request.volume || 1)
      let approval = this.store.approvals(this.projectRoot).find(item => item.session_id === session.id && item.operation === 'plan.apply' && !approvalIdsBeforeRun.has(item.id))
      if (!approval) {
        const markdown = usablePlanMarkdown(lastAssistantText(finalSession.messages), start, end)
        if (!markdown) throw new Error('Pi Agent 未调用 story_plan，也未返回可恢复的完整大纲')
        approval = this.store.createApproval(session.id, this.projectRoot, 'plan.apply', {
          volume,
          plan_kind: start === end ? 'chapter' : 'volume',
          start_chapter: start,
          end_chapter: end,
          markdown,
          summary: `Pi Agent 返回了完整大纲但漏调 story_plan，系统已自动补建确认请求（第${start}-${end}章）`,
        })
        this.console(id, 'approval_recovered', { task: type, approval_id: approval.id, reason: 'agent_returned_markdown_without_story_plan' })
      }
      if (approval.status === 'approved') this.update(id, { status: 'completed', stage: 'completed', progress: 100, result: { ...agentMeta, agent_approval_id: approval.id, approval_result: approval.result, volume_outline_markdown: String(approval.payload.markdown || ''), summary: approval.payload.summary } })
      else if (approval.status === 'rejected') this.update(id, { status: 'completed', stage: 'plan_rejected', progress: 100, result: { ...agentMeta, agent_approval_id: approval.id, rejected: true, summary: approval.payload.summary } })
      else this.update(id, { status: 'awaiting_user', stage: 'approve_plan', progress: 75, result: { ...agentMeta, agent_approval_id: approval.id, volume_outline_markdown: String(approval.payload.markdown || ''), summary: approval.payload.summary } })
    } else if (type === 'init_discuss') {
      const parsed = parseModelJson(lastAssistantText(finalSession.messages)), patch = normalizeInitDraft(parsed.patch, true)
      const collected = normalizeInitDraft({ ...normalizeInitDraft(request.payload?.draft), ...patch }), missingFields = initMissingFields(collected)
      this.update(id, { status: 'completed', stage: 'discussed', progress: 100, result: { ...agentMeta, reply: String(parsed.reply || ''), patch, collected, missing_fields: missingFields, ready: missingFields.length === 0, summary: String(parsed.summary || '') } })
    } else if (type === 'init') {
      const parsed = parseModelJson(lastAssistantText(finalSession.messages)), draft = normalizeInitDraft(request.payload)
      const candidates = Array.isArray(parsed.candidates) ? parsed.candidates.slice(0, 3).map(item => normalizeInitDraft({ ...draft, ...(item as Record<string, unknown>) })) : []
      if (candidates.length < 2) throw new Error('Pi Agent 未返回足够的创意候选')
      this.update(id, { status: 'awaiting_user', stage: 'choose_candidate', progress: 70, result: { ...agentMeta, candidates } })
    } else if (type === 'import_novel' && imported) {
      const payload = request.payload || {}, parsed = parseModelJson(lastAssistantText(finalSession.messages))
      const fallbackTitle = String(payload.title_hint || imported.files[0]?.name || '导入小说').replace(/\.(txt|md|markdown)$/i, '')
      const constraints = Array.isArray(parsed.hard_constraints) && parsed.hard_constraints.length >= 2 ? parsed.hard_constraints : ['以导入正文为唯一事实基准', '不得擅自改写已经发生的剧情事实']
      const analysis = normalizeInitDraft({ ...parsed, title: String(payload.title_hint || parsed.title || fallbackTitle), target_chapters: imported.chapters.length, hard_constraints: constraints })
      const created = await createImportedNovelProject(String(payload.workspace_root || this.projectRoot), analysis, imported.chapters, imported.files)
      this.update(id, { status: 'completed', stage: 'completed', progress: 100, result: { ...agentMeta, analysis, ...created } })
    } else if (type === 'project_import_inspect') {
      let parsed: Record<string, unknown>
      let analysisSource = 'agent'
      try {
        parsed = parseModelJson(lastAssistantText(finalSession.messages))
      } catch {
        this.update(id, { stage: 'agent_correcting_format', progress: 60, result: agentMeta })
        const corrected = await this.agent.promptAndWait(session.id, `WEBNOVEL_PROJECT_IMPORT_INSPECTION_FORMAT_CORRECTION
你上一条回复不是可解析的 JSON。不要解释、不要继续正文创作、不要使用 Markdown 代码块，只输出一个 JSON 对象，字段必须为 classification、needs_initialization、ready_to_import、confidence、title、reasons、recommended_action。仍然只依据上一轮已给出的目录结构信息。`)
        try {
          parsed = parseModelJson(lastAssistantText(corrected.messages))
          analysisSource = 'agent_format_corrected'
        } catch {
          const report = request.payload?.deterministic_report as Record<string, unknown> | undefined
          const validProject = Boolean(report?.valid_project)
          const canInitialize = Boolean(report?.can_initialize_legacy)
          parsed = {
            classification: validProject ? 'initialized_project' : canInitialize ? 'legacy_project' : 'new_project',
            needs_initialization: !validProject && canInitialize,
            ready_to_import: validProject || canInitialize,
            confidence: 0.95,
            title: String(report?.title || request.payload?.root_name || ''),
            reasons: validProject ? ['检测到有效项目状态'] : canInitialize ? ['检测到正文目录但缺少有效系统状态'] : ['未检测到可接入的正文项目结构'],
            recommended_action: validProject ? '直接导入已初始化项目' : canInitialize ? '初始化上传副本后导入' : '补充正文目录后重新检查',
          }
          analysisSource = 'deterministic_fallback'
        }
      }
      const classification = ['new_project', 'legacy_project', 'initialized_project'].includes(String(parsed.classification)) ? String(parsed.classification) : 'legacy_project'
      const analysis = {
        classification,
        needs_initialization: Boolean(parsed.needs_initialization),
        ready_to_import: Boolean(parsed.ready_to_import),
        confidence: Math.max(0, Math.min(1, Number(parsed.confidence || 0))),
        title: String(parsed.title || request.payload?.root_name || ''),
        reasons: Array.isArray(parsed.reasons) ? parsed.reasons.map(String).slice(0, 8) : [],
        recommended_action: String(parsed.recommended_action || ''),
        source: analysisSource,
      }
      this.update(id, { status: 'awaiting_user', stage: 'confirm_project_import', progress: 70, result: { ...agentMeta, analysis } })
    }
  }

  private async complete(
    id: string,
    task: string,
    messages: Array<{role: string; content: string}>,
    options: { deepModel?: boolean; jsonMode?: boolean } = {},
  ): Promise<CompletionResult> {
    const key = await this.secrets.get('deepseek')
    if (!key) throw new Error('DeepSeek API Key 尚未配置')
    const settings = this.store.settings()
    const baseUrl = String(settings.base_url || 'https://api.deepseek.com').replace(/\/+$/, '')
    const model = String(options.deepModel ? settings.deep_model || 'deepseek-v4-pro' : settings.fast_model || 'deepseek-v4-flash')
    // Fast models never receive a thinking toggle. Deep-model calls alone honor
    // the persisted switch, which defaults to enabled for existing projects.
    const thinking = Boolean(options.deepModel && (settings.deep_model_thinking_enabled ?? true))
    const timeoutMs = Math.max(10, Number(settings.timeout_seconds || 180)) * 1000
    const controller = new AbortController()
    this.controllers.set(id, controller)
    const timeout = setTimeout(() => controller.abort(new Error(`DeepSeek 请求超过 ${timeoutMs / 1000} 秒`)), timeoutMs)
    const started = Date.now()
    try {
      const body: Record<string, unknown> = {
        model,
        messages,
        max_tokens: thinking ? 16_384 : 8192,
        stream: false,
        thinking: { type: thinking ? 'enabled' : 'disabled' },
      }
      if (thinking) body.reasoning_effort = 'high'
      else body.temperature = options.jsonMode ? 0.2 : 0.8
      if (options.jsonMode) body.response_format = { type: 'json_object' }
      let lastError: Error | undefined
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        this.console(id, 'request', { task, model, attempt, transport: 'direct', stream: false, thinking, json_mode: Boolean(options.jsonMode) })
        try {
          const response = await this.fetchImpl(`${baseUrl}/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(body),
            signal: controller.signal,
          })
          const raw = await response.text()
          if (!response.ok) {
            let detail = `HTTP ${response.status}`
            try {
              const errorPayload = JSON.parse(raw) as { error?: { message?: string }; message?: string }
              detail = errorPayload.error?.message || errorPayload.message || detail
            } catch { /* status is sufficient */ }
            const failure = new Error(`DeepSeek 调用失败：${detail}`) as Error & { nonRetryable?: boolean }
            failure.nonRetryable = response.status >= 400 && response.status < 500 && response.status !== 429
            throw failure
          }
          const payload = JSON.parse(raw) as {
            model?: string
            choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown; reasoning_content?: string } }>
            usage?: Record<string, unknown>
          }
          const choice = payload.choices?.[0]
          const message = choice?.message
          const content = messageContent(message?.content)
          if (!content) {
            const completionTokens = payload.usage?.completion_tokens
            throw new Error(`DeepSeek 返回了空正文（finish_reason=${String(choice?.finish_reason || 'unknown')}，completion_tokens=${String(completionTokens || 0)}）`)
          }
          if (message?.reasoning_content) this.console(id, 'reasoning', { task, model, content: message.reasoning_content })
          const rawUsage = payload.usage || {}
          const hitTokens = Number(rawUsage.prompt_cache_hit_tokens || 0)
          const promptTokens = Number(rawUsage.prompt_tokens || 0)
          const missTokens = Number(rawUsage.prompt_cache_miss_tokens ?? Math.max(0, promptTokens - hitTokens))
          const completionTokens = Number(rawUsage.completion_tokens || 0)
          const price = MODEL_PRICES[model] || { hit: 0.003625, miss: 0.435, output: 0.87 }
          const estimatedCost = (hitTokens * price.hit + missTokens * price.miss + completionTokens * price.output) / 1_000_000
          this.store.recordUsage({
            workflow_id: id, project_root: this.projectRoot, task, model,
            prefix_id: createHash('sha256').update(`${model}\n${messages[0]?.content || ''}\n${messages[1]?.content || ''}`).digest('hex').slice(0, 24),
            prompt_cache_hit_tokens: hitTokens, prompt_cache_miss_tokens: missTokens,
            completion_tokens: completionTokens, latency_ms: Date.now() - started,
            estimated_cost_usd: estimatedCost,
          })
          this.console(id, 'response', { task, model, content })
          this.console(id, 'usage', { task, model, latency_ms: Date.now() - started, ...(payload.usage || {}) })
          return { content, model: payload.model || model, usage: payload.usage || {}, latencyMs: Date.now() - started }
        } catch (error) {
          lastError = error instanceof Error ? error : new Error(String(error))
          const nonRetryable = Boolean((lastError as Error & { nonRetryable?: boolean }).nonRetryable)
          const willRetry = attempt < 3 && !nonRetryable && !controller.signal.aborted
          this.console(id, willRetry ? 'retry' : 'error', { task, model, attempt, content: lastError.message })
          if (!willRetry) break
          await new Promise(resolveDelay => setTimeout(resolveDelay, attempt * 250))
        }
      }
      throw lastError || new Error('DeepSeek 请求失败')
    } finally {
      clearTimeout(timeout)
      this.controllers.delete(id)
    }
  }

  private async execute(id: string): Promise<void> {
    if (this.closed) return
    const workflow = this.store.workflow(this.projectRoot, id)
    if (!workflow) return
    const request = workflow.request as Record<string, unknown>
    const type = String(workflow.type)
    try {
      this.update(id, { status: 'running', stage: 'preparing', progress: 5, error: '' })
      const chapter = Number(request.chapter || 0)
      if (['write', 'revise', 'review', 'review_revise'].includes(type) && (!Number.isInteger(chapter) || chapter < 1)) throw new Error('章节号必须是大于 0 的整数')
      const latestWrittenChapter = type === 'write' ? this.latestWrittenChapter() : 0
      if (type === 'write' && chapter !== latestWrittenChapter + 1) {
        const requiredChapter = latestWrittenChapter + 1
        this.update(id, {
          status: 'completed', stage: 'chapter_sequence_required', progress: 100,
          result: {
            chapter,
            generation_stopped: true,
            latest_written_chapter: latestWrittenChapter,
            required_chapter: requiredChapter,
            reason: `必须按顺序创作正文：当前最新正文是第 ${latestWrittenChapter} 章，请先完成第 ${requiredChapter} 章，不能跳到第 ${chapter} 章。`,
          },
        })
        return
      }
      if (type === 'write' && !this.chapterOutlinePath(chapter)) {
        const requiredOutlinePath = `大纲/细纲_第${String(chapter).padStart(3, '0')}章.md`
        this.update(id, {
          status: 'completed', stage: 'chapter_outline_required', progress: 100,
          result: {
            chapter,
            generation_stopped: true,
            required_outline_path: requiredOutlinePath,
            suggested_prompt: `第 ${chapter} 章还没有细纲，正文生成已停止。请先和我讨论本章目标、冲突推进、出场人物、伏笔处理、爽点和章末钩子；确认后将细纲保存到 ${requiredOutlinePath}，再生成正文。\n\n[我的问题]\n`,
          },
        })
        return
      }
      const context = chapter > 0 ? await this.projectContext(chapter) : ''
      const instruction = String(request.instruction || '').trim()
      const current = chapter > 0 ? this.store.draft(this.projectRoot, chapter) : undefined
      if (request.execution_mode === 'agent') {
        await this.executeWithAgent(id, type, request, chapter, instruction, context, current)
        return
      }
      let prompt = ''
      const styleRules = formatStyleProfile(this.store.settings().style_profile)
      let system = `你是专业的中文网络小说创作助手。严格依据项目资料工作，不要编造与设定冲突的信息。${styleRules}`
      if (type === 'import_novel') {
        const payload = request.payload as { upload_id?: unknown; workspace_root?: unknown; title_hint?: unknown } | undefined
        const uploadId = String(payload?.upload_id || '')
        if (!/^[0-9a-f-]{36}$/i.test(uploadId)) throw new Error('无效的导入会话')
        this.update(id, { stage: 'parsing_novel', progress: 12 })
        const uploadRoot = join(this.projectRoot, '.webnovel', 'imports')
        const imported = await loadUploadedNovel(uploadRoot, uploadId)
        const dossier = buildNovelDossier(imported.chapters, String(payload?.title_hint || ''))
        system = `WEBNOVEL_IMPORT_ANALYSIS\n你是中文网文整书初始化分析器。根据覆盖每章首尾的整书档案，还原已存在小说的事实，不要把它改造成新创意。只返回JSON对象，使用扁平字段：title,genre,target_words,target_chapters,one_liner,core_conflict,target_reader,platform,protagonist_name,protagonist_desire,protagonist_flaw,protagonist_structure,heroine_config,antagonist_mirror,golden_finger_type,golden_finger_name,golden_finger_cost,golden_finger_growth,world_scale,power_system_type,factions,social_class,resource_distribution,anti_trope,hard_constraints,core_selling_points,opening_hook。hard_constraints至少2条，core_selling_points为数组；无法确定时用“未明确”而不是留空。题材使用中文 canonical 类别，可用A+B复合。`
        this.update(id, { stage: 'analyzing_whole_novel', progress: 30 })
        const completion = await this.complete(id, type, [{ role: 'system', content: system }, { role: 'user', content: dossier }], { deepModel: true, jsonMode: true })
        const parsedAnalysis = parseModelJson(completion.content)
        const fallbackTitle = String(payload?.title_hint || imported.files[0]?.name || '导入小说').replace(/\.(txt|md|markdown)$/i, '')
        const providedConstraints = Array.isArray(parsedAnalysis.hard_constraints) ? parsedAnalysis.hard_constraints : []
        const analysis = normalizeInitDraft({
          ...parsedAnalysis,
          title: String(payload?.title_hint || parsedAnalysis.title || fallbackTitle),
          target_chapters: imported.chapters.length,
          hard_constraints: providedConstraints.length >= 2 ? providedConstraints : ['以导入正文为唯一事实基准', '不得擅自改写已经发生的剧情事实'],
        })
        this.update(id, { stage: 'initializing_imported_novel', progress: 68, result: { analysis, chapter_count: imported.chapters.length, source_file_count: imported.files.length } })
        const created = await createImportedNovelProject(String(payload?.workspace_root || this.projectRoot), analysis, imported.chapters, imported.files)
        this.update(id, { status: 'completed', stage: 'completed', progress: 100, result: { analysis, model: completion.model, usage: completion.usage, ...created } })
        return
      } else if (type === 'init_discuss') {
        const payload = request.payload as { history?: Array<{role?: unknown; content?: unknown}>; draft?: unknown } | undefined
        const draft = normalizeInitDraft(payload?.draft)
        const history = Array.isArray(payload?.history) ? payload.history.slice(-10).map(item => ({ role: String(item.role || 'user'), content: String(item.content || '').slice(0, 4000) })) : []
        system = `WEBNOVEL_INIT_DISCUSSION\n你是中文网文项目初始化策划。遵循分阶段采集：故事核与商业定位、角色与关系、金手指及代价、世界规则、创意约束。每轮只追问当前最关键的1-2项，不重复询问已有信息，不把参考作品内容直接复制进新书。当前信息不足时帮助作者给2-3个有限方向。只返回JSON对象：{"reply":"面向作者的讨论回复","patch":{},"missing_fields":[],"sufficiency":{"passed":false,"reasons":[]},"summary":"当前方向摘要"}。patch只使用这些扁平字段：title,genre,target_words,target_chapters,one_liner,core_conflict,target_reader,platform,protagonist_name,protagonist_desire,protagonist_flaw,protagonist_structure,heroine_config,antagonist_mirror,golden_finger_type,golden_finger_name,golden_finger_cost,golden_finger_growth,world_scale,power_system_type,factions,social_class,resource_distribution,anti_trope,hard_constraints,core_selling_points,opening_hook,inspiration_source。hard_constraints和core_selling_points必须是数组。`
        prompt = `作者本轮输入：${instruction || '请检查当前方向，并提出下一轮最关键的问题。'}\n\n当前已收集信息：${JSON.stringify(draft)}`
        this.update(id, { stage: 'discussing', progress: 25 })
        const completion = await this.complete(id, type, [{ role: 'system', content: system }, { role: 'user', content: INIT_PROTOCOL_PREFIX }, { role: 'assistant', content: '已加载初始化协议，将继续收集而不提前写入项目。' }, ...history, { role: 'user', content: prompt }], { jsonMode: true })
        const parsed = parseModelJson(completion.content)
        const patch = normalizeInitDraft(parsed.patch, true)
        const collected = normalizeInitDraft({ ...draft, ...patch })
        const missingFields = initMissingFields(collected)
        const reply = String(parsed.reply || '已记录当前方向，请继续补充。')
        this.update(id, { status: 'completed', stage: 'discussed', progress: 100, result: { reply, patch, collected, missing_fields: missingFields, ready: missingFields.length === 0, summary: String(parsed.summary || ''), model: completion.model, usage: completion.usage } })
        return
      } else if (type === 'init') {
        const draft = normalizeInitDraft(request.payload)
        const missingFields = initMissingFields(draft)
        if (missingFields.length) throw new Error(`请先通过讨论或表单补齐：${missingFields.join('、')}`)
        system = `WEBNOVEL_INIT_CANDIDATES\n你是中文网文创意总监。依据作者已确认的初始化信息生成3套差异化创意包，不复制参考作品专名、角色、组织、地点或剧情事实。每套必须包含反套路1条、硬约束2-3条、主角缺陷驱动、反派镜像、开篇钩子和五维评分。只返回JSON对象：{"candidates":[候选]}。每个候选使用扁平字段：title,genre,target_words,target_chapters,one_liner,core_conflict,target_reader,platform,protagonist_name,protagonist_desire,protagonist_flaw,protagonist_structure,heroine_config,antagonist_mirror,golden_finger_type,golden_finger_name,golden_finger_cost,golden_finger_growth,world_scale,power_system_type,factions,social_class,resource_distribution,anti_trope,hard_constraints,core_selling_points,opening_hook,novelty_axes,three_questions,score。score含novelty,market_fit,writability,cool_point_density,long_term_potential（各1-5）及total（满分50）。`
        prompt = `已确认的创作信息：${JSON.stringify(draft)}\n\n三问筛选：为什么这个题材必须这样写；换成常规主角是否会塌；卖点能否一句话讲清且不撞模板。`
        this.update(id, { stage: 'generating_candidates', progress: 25 })
        const completion = await this.complete(id, type, [{ role: 'system', content: system }, { role: 'user', content: INIT_PROTOCOL_PREFIX }, { role: 'assistant', content: '已加载初始化协议与创意评分规则。' }, { role: 'user', content: prompt }], { deepModel: true, jsonMode: true })
        const parsed = parseModelJson(completion.content)
        const candidates = Array.isArray(parsed.candidates) ? parsed.candidates.slice(0, 3).map(item => normalizeInitDraft({ ...draft, ...(item && typeof item === 'object' ? item : {}) })) : []
        if (candidates.length < 2) throw new Error('DeepSeek 未返回足够的创意候选，请重试')
        for (const candidate of candidates) {
          const missing = initMissingFields(candidate)
          if (missing.length) throw new Error(`候选创意信息不完整：${missing.join('、')}`)
        }
        this.update(id, { status: 'awaiting_user', stage: 'choose_candidate', progress: 70, result: { candidates, model: completion.model, usage: completion.usage } })
        return
      } else if (type === 'write') {
        prompt = `请创作第 ${chapter} 章完整正文。${instruction ? `\n作者要求：${instruction}` : ''}\n\n只输出正文，不要解释，不要使用 Markdown 代码块。`
      } else if (type === 'revise') {
        if (!current?.content.trim()) throw new Error('当前章节没有可供改写的草稿')
        prompt = `请改写第 ${chapter} 章正文。\n作者要求：${instruction || '改善节奏、文笔与连贯性'}\n\n当前草稿：\n${current.content}\n\n只输出改写后的完整正文，不要解释。`
      } else if (type === 'chat') {
        const payload = request.payload as { history?: Array<{role?: unknown; content?: unknown}>; selected_text?: unknown } | undefined
        const history = Array.isArray(payload?.history) ? payload.history.slice(-8).map(item => ({ role: String(item.role || 'user'), content: String(item.content || '') })) : []
        const selected = String(payload?.selected_text || '')
        prompt = `${selected ? `引用正文：\n${selected}\n\n` : ''}${instruction || '请分析当前章节并给出建议。'}`
        this.update(id, { stage: 'generating', progress: 20 })
        const result = await this.complete(id, type, [{ role: 'system', content: system }, { role: 'user', content: `固定项目资料：\n${context}` }, { role: 'assistant', content: '已读取固定项目资料。' }, ...history, { role: 'user', content: prompt }])
        this.publish({ type: 'text_delta', workflow_id: id, delta: result.content })
        this.update(id, { status: 'completed', stage: 'completed', progress: 100, result: { reply: result.content, model: result.model, usage: result.usage } })
        return
      } else if (type === 'review_revise') {
        if (!current?.content.trim()) throw new Error('当前章节没有可供修改的草稿')
        if (!current.reviewed_sha256 || current.reviewed_sha256 !== current.sha256) throw new Error('审查结论已过期，请先重新运行深度审查')
        const payload = request.payload as { expected_revision?: unknown; issue_indices?: unknown } | undefined
        const expectedRevision = Number(payload?.expected_revision)
        if (!Number.isInteger(expectedRevision) || expectedRevision !== current.revision) throw new Error(`草稿版本冲突：当前 revision=${current.revision}`)
        const allIssues = reviewIssues(current.review?.issues)
        if (!allIssues.length) throw new Error('当前审查没有可执行的修改项')
        const requestedIndices = Array.isArray(payload?.issue_indices)
          ? [...new Set(payload.issue_indices.map(Number).filter(index => Number.isInteger(index) && index >= 0 && index < allIssues.length))]
          : allIssues.map((_issue, index) => index)
        if (!requestedIndices.length) throw new Error('请选择至少一条有效的审查问题')
        const selectedIssues = requestedIndices.map(index => ({ index, ...allIssues[index]! }))
        system = 'WEBNOVEL_REVIEW_REVISE\n你是中文网文资深改稿编辑。严格修复给定审查问题，保留无关内容、人物口吻、剧情事实和作者风格。只输出修改后的完整正文，不要解释，不要使用 Markdown 代码块。'
        prompt = `修改第 ${chapter} 章。以下问题来自当前正文的有效审查：\n${JSON.stringify(selectedIssues)}\n\n当前完整正文：\n${current.content}`
        this.update(id, { stage: 'repairing_review_issues', progress: 18, result: { based_on_revision: current.revision, selected_issue_indices: requestedIndices, applied_issues: selectedIssues } })
        const revised = await this.complete(id, `${type}:rewrite`, [{ role: 'system', content: system }, { role: 'user', content: `固定项目资料：\n${context}` }, { role: 'assistant', content: '已读取固定项目资料。' }, { role: 'user', content: prompt }], { deepModel: true })
        this.publish({ type: 'text_delta', workflow_id: id, delta: revised.content })
        const saved = this.store.saveDraft(this.projectRoot, chapter, revised.content, current.revision)
        this.update(id, { stage: 're_reviewing', progress: 68, result: { based_on_revision: current.revision, selected_issue_indices: requestedIndices, applied_issues: selectedIssues, draft: saved, rewrite_model: revised.model, rewrite_usage: revised.usage } })
        try {
          const reviewSystem = 'WEBNOVEL_CHAPTER_REVIEW\n你是专业中文网文审稿编辑。返回严格 JSON，不要使用 Markdown 代码块。'
          const reviewPrompt = `重新审查第 ${chapter} 章修改后的草稿，返回 JSON：{"summary":"总结","issues":[{"severity":"high|medium|low","category":"类别","description":"问题","location":"位置","fix_hint":"建议","blocking":false}]}。只报告仍然存在的问题，不要重复已经修复的问题。\n\n草稿：\n${saved.content}`
          const checked = await this.complete(id, `${type}:review`, [{ role: 'system', content: reviewSystem }, { role: 'user', content: `固定项目资料：\n${context}` }, { role: 'assistant', content: '已读取固定项目资料。' }, { role: 'user', content: reviewPrompt }], { deepModel: true, jsonMode: true })
          const review = parseReviewResult(checked.content)
          const reviewedDraft = this.store.saveReview(this.projectRoot, chapter, review, saved.revision)
          this.update(id, { status: 'completed', stage: 'completed', progress: 100, result: { based_on_revision: current.revision, selected_issue_indices: requestedIndices, applied_issues: selectedIssues, draft: reviewedDraft, review, rewrite_model: revised.model, rewrite_usage: revised.usage, review_model: checked.model, review_usage: checked.usage } })
        } catch (reviewError) {
          const reviewErrorText = reviewError instanceof Error ? reviewError.message : String(reviewError)
          this.console(id, 'warning', { task: `${type}:review`, content: reviewErrorText })
          this.update(id, { status: 'completed', stage: 're_review_failed', progress: 100, result: { based_on_revision: current.revision, selected_issue_indices: requestedIndices, applied_issues: selectedIssues, draft: saved, rewrite_model: revised.model, rewrite_usage: revised.usage, review_error: reviewErrorText } })
        }
        return
      } else if (type === 'review') {
        if (!current?.content.trim()) throw new Error('当前章节没有可供审查的草稿')
        system = 'WEBNOVEL_CHAPTER_REVIEW\n你是专业中文网文审稿编辑。返回严格 JSON，不要使用 Markdown 代码块。'
        prompt = `审查第 ${chapter} 章草稿，返回 JSON：{"summary":"总结","issues":[{"severity":"high|medium|low","category":"类别","description":"问题","location":"位置","fix_hint":"建议","blocking":false}]}。\n\n草稿：\n${current.content}`
        this.update(id, { stage: 'reviewing', progress: 20 })
        const result = await this.complete(id, type, [{ role: 'system', content: system }, { role: 'user', content: `固定项目资料：\n${context}` }, { role: 'assistant', content: '已读取固定项目资料。' }, { role: 'user', content: prompt }], { deepModel: true, jsonMode: true })
        const review = parseReviewResult(result.content)
        this.store.saveReview(this.projectRoot, chapter, review, current.revision)
        this.update(id, { status: 'completed', stage: 'completed', progress: 100, result: { review, model: result.model, usage: result.usage } })
        return
      } else {
        throw new Error(`工作流类型 ${type || '(empty)'} 尚未接入 TypeScript 执行器`)
      }
      this.update(id, { stage: 'generating', progress: 20 })
      const result = await this.complete(id, type, [{ role: 'system', content: system }, { role: 'user', content: `固定项目资料：\n${context}` }, { role: 'assistant', content: '已读取固定项目资料。' }, { role: 'user', content: prompt }])
      this.publish({ type: 'text_delta', workflow_id: id, delta: result.content })
      const saved = this.store.saveDraft(this.projectRoot, chapter, result.content, current!.revision)
      this.update(id, { status: 'completed', stage: 'edit_draft', progress: 100, result: { chapter, draft: saved, model: result.model, usage: result.usage } })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      this.console(id, 'error', { task: type, content: detail })
      // An awaiting workflow may be deleted while its Agent approval barrier is
      // being released. In that case the background executor must end quietly
      // instead of recreating/updating a record the user explicitly removed.
      if (this.store.workflow(this.projectRoot, id)) this.update(id, { status: 'failed', stage: 'failed', error: detail })
    }
  }
}
