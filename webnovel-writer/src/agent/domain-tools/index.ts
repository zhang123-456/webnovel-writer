import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Type } from 'typebox'
import type { WriterStore, StoredApproval } from '../../server/writer-store.js'

const commitArtifactsSchema = Type.Object({
  planned_nodes: Type.Array(Type.Any()), covered_nodes: Type.Array(Type.Any()), missed_nodes: Type.Array(Type.Any()), extra_nodes: Type.Array(Type.Any()),
  pending_disambiguation: Type.Array(Type.Any()), accepted_events: Type.Array(Type.Record(Type.String(), Type.Any())),
  state_deltas: Type.Array(Type.Record(Type.String(), Type.Any())), entity_deltas: Type.Array(Type.Record(Type.String(), Type.Any())),
  entities_appeared: Type.Array(Type.Record(Type.String(), Type.Any())), scenes: Type.Array(Type.Record(Type.String(), Type.Any())),
  chapter_meta: Type.Record(Type.String(), Type.Any()), dominant_strand: Type.String(), summary_text: Type.String(),
})

export interface DomainToolOptions {
  projectRoot: string
  sessionId: string
  writer: WriterStore
  onApproval: (approval: StoredApproval) => void
  ragSearch?: (query: string, limit: number, chapter?: number) => Promise<Record<string, unknown>>
  memoryContext?: (chapter: number, windowSize?: number) => Promise<Record<string, unknown>>
}

const textResult = (value: unknown, details: Record<string, unknown> = {}) => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
  details,
})

async function state(projectRoot: string): Promise<Record<string, unknown>> {
  try { return JSON.parse(await readFile(join(projectRoot, '.webnovel', 'state.json'), 'utf8')) as Record<string, unknown> }
  catch { return {} }
}

function propose(options: DomainToolOptions, operation: string, payload: Record<string, unknown>): StoredApproval {
  const approval = options.writer.createApproval(options.sessionId, options.projectRoot, operation, payload)
  options.onApproval(approval)
  return approval
}

export function createWebnovelDomainTools(options: DomainToolOptions): unknown[] {
  return [
    {
      name: 'story_status', label: '故事状态', description: '读取当前书项目的标题、题材、章节进度和运行状态。只读。',
      parameters: Type.Object({}), executionMode: 'parallel',
      execute: async () => {
        const payload = await state(options.projectRoot)
        return textResult({ project: payload.project_info || payload.project || {}, progress: payload.progress || {}, source: 'story-runtime' })
      },
    },
    {
      name: 'story_context', label: '章节上下文', description: '读取指定章节的草稿、审查结果和项目状态，用于规划、写作和复审。只读。',
      parameters: Type.Object({ chapter: Type.Integer({ minimum: 1 }) }), executionMode: 'parallel',
      execute: async (_id: string, params: { chapter: number }) => {
        const memory = options.memoryContext ? await options.memoryContext(params.chapter, 3) : { status: 'memory_runtime_unavailable' }
        const summary = memory as { memories?: unknown[]; entities?: unknown[]; relationships?: unknown[]; chapter_summaries?: unknown[]; trace?: unknown[] }
        options.writer.audit(options.sessionId, options.projectRoot, 'memory.context_loaded', { chapter: params.chapter, memories: summary.memories?.length || 0, entities: summary.entities?.length || 0, relationships: summary.relationships?.length || 0, summaries: summary.chapter_summaries?.length || 0, trace: summary.trace || [] })
        return textResult({ chapter: params.chapter, phase: 'memory_read_completed', state: await state(options.projectRoot), memory, draft: options.writer.draft(options.projectRoot, params.chapter) })
      },
    },
    {
      name: 'story_search', label: '故事检索', description: '在故事索引的章节与实体中检索关键词。只读，不允许访问任意文件。',
      parameters: Type.Object({ query: Type.String({ minLength: 1, maxLength: 200 }), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })) }), executionMode: 'parallel',
      execute: async (_id: string, params: { query: string; limit?: number }) => {
        if (options.ragSearch) {
          const result = await options.ragSearch(params.query, params.limit || 8)
          options.writer.audit(options.sessionId, options.projectRoot, 'rag.search_completed', { query: params.query, mode: result.mode, results: Array.isArray(result.results) ? result.results.length : 0, degraded_reason: result.degraded_reason || '' })
          return textResult(result)
        }
        const dbPath = join(options.projectRoot, '.webnovel', 'index.db')
        if (!existsSync(dbPath)) return textResult({ query: params.query, results: [], fallback: 'index.db missing' })
        const db = new DatabaseSync(dbPath, { readOnly: true })
        try {
          const pattern = `%${params.query.replaceAll('%', '\\%').replaceAll('_', '\\_')}%`, limit = params.limit || 8
          const chapters = db.prepare("SELECT chapter,title,summary FROM chapters WHERE title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' ORDER BY chapter DESC LIMIT ?").all(pattern, pattern, limit)
          const columns = new Set((db.prepare('PRAGMA table_info(entities)').all() as Array<{name:string}>).map(item => item.name))
          const descriptionColumn = columns.has('desc') ? 'desc' : 'description'
          const entities = db.prepare(`SELECT id,canonical_name,type,${descriptionColumn} AS description FROM entities WHERE canonical_name LIKE ? ESCAPE '\\' OR ${descriptionColumn} LIKE ? ESCAPE '\\' ORDER BY tier LIMIT ?`).all(pattern, pattern, limit)
          return textResult({ query: params.query, chapters, entities })
        } finally { db.close() }
      },
    },
    {
      name: 'story_draft', label: '保存故事草稿', description: '将完整章节正文保存到 Writer 草稿区。只修改草稿，不会定稿或提交事实。',
      parameters: Type.Object({ chapter: Type.Integer({ minimum: 1 }), content: Type.String({ minLength: 1 }), base_revision: Type.Integer({ minimum: 0 }) }), executionMode: 'sequential',
      execute: async (_id: string, params: { chapter: number; content: string; base_revision: number }) => {
        const draft = options.writer.saveDraft(options.projectRoot, params.chapter, params.content, params.base_revision)
        options.writer.audit(options.sessionId, options.projectRoot, 'draft.saved', { chapter: params.chapter, revision: draft.revision, sha256: draft.sha256 })
        return textResult({ saved: true, chapter: params.chapter, revision: draft.revision, sha256: draft.sha256 })
      },
    },
    {
      name: 'story_review', label: '保存审查结果', description: '保存对指定草稿版本的结构化审查结果。草稿修改后审查自动失效。',
      parameters: Type.Object({ chapter: Type.Integer({ minimum: 1 }), expected_revision: Type.Integer({ minimum: 0 }), summary: Type.String(), blocking_count: Type.Integer({ minimum: 0 }), issues: Type.Array(Type.Object({ severity: Type.String(), category: Type.String(), description: Type.String(), location: Type.Optional(Type.String()), fix_hint: Type.Optional(Type.String()), blocking: Type.Optional(Type.Boolean()) })) }), executionMode: 'sequential',
      execute: async (_id: string, params: { chapter: number; expected_revision: number; summary: string; blocking_count: number; issues: unknown[] }) => {
        const draft = options.writer.saveReview(options.projectRoot, params.chapter, { summary: params.summary, blocking_count: params.blocking_count, issues: params.issues }, params.expected_revision)
        options.writer.audit(options.sessionId, options.projectRoot, 'review.saved', { chapter: params.chapter, revision: draft.revision, blocking_count: params.blocking_count })
        return textResult({ saved: true, chapter: params.chapter, revision: draft.revision, blocking_count: params.blocking_count })
      },
    },
    {
      name: 'story_plan', label: '提交大纲方案', description: '提交大纲写入建议并请求作者确认；不会直接写入大纲。',
      parameters: Type.Object({ volume: Type.Integer({ minimum: 1 }), markdown: Type.String({ minLength: 1 }), summary: Type.String() }), executionMode: 'sequential',
      execute: async (_id: string, params: { volume: number; markdown: string; summary: string }) => {
        const approval = propose(options, 'plan.apply', params)
        return textResult({ approval_required: true, approval_id: approval.id, expires_at: approval.expires_at, summary: params.summary })
      },
    },
    {
      name: 'story_propose_commit', label: '申请定稿', description: '为已经审查的草稿创建定稿申请。只有作者在 Writer 页面确认后才会执行。',
      parameters: Type.Object({ chapter: Type.Integer({ minimum: 1 }), expected_revision: Type.Integer({ minimum: 1 }), summary: Type.String(), artifacts: commitArtifactsSchema }), executionMode: 'sequential',
      execute: async (_id: string, params: { chapter: number; expected_revision: number; summary: string; artifacts: Record<string, unknown> }) => {
        const draft = options.writer.draft(options.projectRoot, params.chapter)
        if (draft.revision !== params.expected_revision) throw new Error(`草稿版本冲突：当前 revision=${draft.revision}`)
        if (draft.reviewed_sha256 !== draft.sha256) throw new Error('当前草稿尚未审查或审查已经失效')
        const approval = propose(options, 'draft.finalize', { ...params, sha256: draft.sha256 })
        return textResult({ approval_required: true, approval_id: approval.id, expires_at: approval.expires_at, summary: params.summary })
      },
    },
    {
      name: 'story_commit_with_approval', label: '请求人工确认提交', description: '创建定稿确认请求。模型不能自行批准请求，也不能直接提交 Story Runtime。',
      parameters: Type.Object({ chapter: Type.Integer({ minimum: 1 }), expected_revision: Type.Integer({ minimum: 1 }), summary: Type.String(), artifacts: commitArtifactsSchema }), executionMode: 'sequential',
      execute: async (_id: string, params: { chapter: number; expected_revision: number; summary: string; artifacts: Record<string, unknown> }) => {
        const approval = propose(options, 'draft.finalize', params)
        return textResult({ approval_required: true, approval_id: approval.id, expires_at: approval.expires_at })
      },
    },
    {
      name: 'story_backup', label: '请求备份', description: '创建项目备份请求，必须由作者确认后执行。',
      parameters: Type.Object({ chapter: Type.Optional(Type.Integer({ minimum: 1 })), reason: Type.String() }), executionMode: 'sequential',
      execute: async (_id: string, params: { chapter?: number; reason: string }) => {
        const approval = propose(options, 'project.backup', params)
        return textResult({ approval_required: true, approval_id: approval.id, expires_at: approval.expires_at })
      },
    },
  ]
}
