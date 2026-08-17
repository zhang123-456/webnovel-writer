import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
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
  onApproval: (approval: StoredApproval) => Promise<StoredApproval>
  ragSearch?: (query: string, limit: number, chapter?: number) => Promise<Record<string, unknown>>
  memoryContext?: (chapter: number, windowSize?: number) => Promise<Record<string, unknown>>
}

const textResult = (value: unknown, details: Record<string, unknown> = {}) => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
  details,
})

const PROJECT_TEXT_EXTENSIONS = new Set(['.md', '.markdown', '.txt', '.json', '.yaml', '.yml'])

function projectDocumentPath(projectRoot: string, requested: string, allowDirectory = false): { path: string; relativePath: string } {
  const normalized = requested.trim().replaceAll('\\', '/')
  if (!normalized || normalized.startsWith('/') || /^[a-z]:/i.test(normalized)) throw new Error('必须提供当前小说目录内的相对路径')
  const segments = normalized.split('/').filter(Boolean)
  if (segments.some(segment => segment === '..' || segment.startsWith('.'))) throw new Error('禁止访问隐藏目录、系统目录或上级目录')
  const path = resolve(projectRoot, ...segments)
  if (path === projectRoot || !path.startsWith(`${projectRoot}${sep}`)) throw new Error('文件路径越界')
  if (!allowDirectory && !PROJECT_TEXT_EXTENSIONS.has(extname(path).toLowerCase())) throw new Error('仅支持 Markdown、TXT、JSON 和 YAML 项目文档')
  return { path, relativePath: relative(projectRoot, path).replaceAll(sep, '/') }
}

function manuscriptChapter(path: string): { chapter: number; title: string } | undefined {
  if (!path.replaceAll('\\', '/').startsWith('正文/')) return undefined
  const match = /^第0*(\d+)章(?:[-_ ](.*?))?\.(?:md|txt|markdown)$/i.exec(basename(path))
  if (!match) return undefined
  return { chapter: Number(match[1]), title: String(match[2] || `第${Number(match[1])}章`) }
}

function normalizedText(value: string): string {
  return value.replaceAll('\r\n', '\n').trimEnd()
}

function differsOnlyByTitle(left: string, right: string): boolean {
  const leftLines = normalizedText(left).split('\n'), rightLines = normalizedText(right).split('\n')
  return leftLines[0] !== rightLines[0] && leftLines.slice(1).join('\n') === rightLines.slice(1).join('\n')
}

function synchronizeFinalizedTitle(options: DomainToolOptions, path: string, content: string): boolean {
  const chapter = manuscriptChapter(path)?.chapter
  if (!chapter) return false
  const draft = options.writer.draft(options.projectRoot, chapter)
  if (!draft.revision || !differsOnlyByTitle(draft.content, content)) return false
  options.writer.syncFinalizedDraftContent(options.projectRoot, chapter, content)
  options.writer.audit(options.sessionId, options.projectRoot, 'project_file.finalized_draft_title_synced', { chapter, path })
  return true
}

async function projectFileList(projectRoot: string, requested: string, recursive: boolean): Promise<Array<Record<string, unknown>>> {
  const base = requested.trim() ? projectDocumentPath(projectRoot, requested, true) : { path: projectRoot, relativePath: '' }
  const info = await stat(base.path)
  if (!info.isDirectory()) throw new Error('列目录目标不是文件夹')
  const results: Array<Record<string, unknown>> = []
  const visit = async (directory: string, depth: number): Promise<void> => {
    const entries = (await readdir(directory, { withFileTypes: true }))
      .filter(entry => !entry.name.startsWith('.'))
      .sort((left, right) => left.name.localeCompare(right.name, 'zh-CN', { numeric: true, sensitivity: 'base' }))
    for (const entry of entries) {
      if (results.length >= 300) return
      const path = join(directory, entry.name), relativePath = relative(projectRoot, path).replaceAll(sep, '/')
      results.push({ path: relativePath, type: entry.isDirectory() ? 'directory' : 'file' })
      if (recursive && entry.isDirectory() && depth < 3) await visit(path, depth + 1)
    }
  }
  await visit(base.path, 0)
  return results
}

async function backupProjectFile(projectRoot: string, path: string): Promise<string> {
  if (!existsSync(path)) return ''
  const backupRoot = join(projectRoot, '.webnovel', 'backups', `agent-file-${new Date().toISOString().replaceAll(':', '-')}`)
  const target = join(backupRoot, relative(projectRoot, path))
  await mkdir(dirname(target), { recursive: true })
  await copyFile(path, target)
  return relative(projectRoot, target).replaceAll(sep, '/')
}

async function state(projectRoot: string): Promise<Record<string, unknown>> {
  try { return JSON.parse(await readFile(join(projectRoot, '.webnovel', 'state.json'), 'utf8')) as Record<string, unknown> }
  catch { return {} }
}

async function propose(options: DomainToolOptions, operation: string, payload: Record<string, unknown>): Promise<StoredApproval> {
  const approval = options.writer.createApproval(options.sessionId, options.projectRoot, operation, payload)
  return options.onApproval(approval)
}

export function createWebnovelDomainTools(options: DomainToolOptions): unknown[] {
  return [
    {
      name: 'story_file_list', label: '浏览项目文件', description: '列出当前小说项目内的可见文件和目录；不允许访问隐藏系统目录或项目外路径。',
      parameters: Type.Object({ directory: Type.Optional(Type.String({ maxLength: 500 })), recursive: Type.Optional(Type.Boolean()) }), executionMode: 'parallel',
      execute: async (_id: string, params: { directory?: string; recursive?: boolean }) => textResult({ directory: params.directory || '', items: await projectFileList(options.projectRoot, params.directory || '', Boolean(params.recursive)) }),
    },
    {
      name: 'story_file_read', label: '读取项目文档', description: '读取当前小说项目内的 Markdown、TXT、JSON 或 YAML 文档。',
      parameters: Type.Object({ path: Type.String({ minLength: 1, maxLength: 500 }) }), executionMode: 'parallel',
      execute: async (_id: string, params: { path: string }) => {
        const target = projectDocumentPath(options.projectRoot, params.path)
        const info = await stat(target.path)
        if (!info.isFile() || info.size > 2_000_000) throw new Error('文件不存在、不是普通文件或超过 2MB')
        options.writer.audit(options.sessionId, options.projectRoot, 'project_file.read', { path: target.relativePath, size: info.size })
        return textResult({ path: target.relativePath, content: await readFile(target.path, 'utf8') })
      },
    },
    {
      name: 'story_file_write', label: '写入项目文档', description: '在当前小说项目内创建或更新文本文件；覆盖前自动备份。正文创作应优先使用 story_draft 和定稿流程。',
      parameters: Type.Object({ path: Type.String({ minLength: 1, maxLength: 500 }), content: Type.String({ maxLength: 500_000 }) }), executionMode: 'sequential',
      execute: async (_id: string, params: { path: string; content: string }) => {
        const target = projectDocumentPath(options.projectRoot, params.path)
        const backup = await backupProjectFile(options.projectRoot, target.path)
        await mkdir(dirname(target.path), { recursive: true })
        const temporary = `${target.path}.${randomUUID()}.tmp`
        await writeFile(temporary, params.content, { encoding: 'utf8', flag: 'wx' })
        await rename(temporary, target.path)
        const finalizedDraftTitleSynced = synchronizeFinalizedTitle(options, target.relativePath, params.content)
        options.writer.audit(options.sessionId, options.projectRoot, 'project_file.written', { path: target.relativePath, backup, characters: params.content.length, finalized_draft_title_synced: finalizedDraftTitleSynced })
        return textResult({ written: true, path: target.relativePath, backup, characters: params.content.length, finalized_draft_title_synced: finalizedDraftTitleSynced })
      },
    },
    {
      name: 'story_file_rename', label: '重命名项目文件', description: '重命名或移动当前小说项目内的文档；不会覆盖已有目标，正文文件变更会同步章节索引。',
      parameters: Type.Object({ source: Type.String({ minLength: 1, maxLength: 500 }), target: Type.String({ minLength: 1, maxLength: 500 }) }), executionMode: 'sequential',
      execute: async (_id: string, params: { source: string; target: string }) => {
        const source = projectDocumentPath(options.projectRoot, params.source), target = projectDocumentPath(options.projectRoot, params.target)
        const sourceInfo = await stat(source.path)
        if (!sourceInfo.isFile()) throw new Error('源路径不是普通文件')
        if (existsSync(target.path)) throw new Error(`目标文件已存在：${target.relativePath}`)
        const content = await readFile(source.path, 'utf8')
        await mkdir(dirname(target.path), { recursive: true })
        await rename(source.path, target.path)
        let chapterIndexUpdated = false
        const dbPath = join(options.projectRoot, '.webnovel', 'index.db')
        if (existsSync(dbPath)) {
          const db = new DatabaseSync(dbPath)
          try {
            const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(row => row.name))
            if (tables.has('chapters')) {
              const targetMeta = manuscriptChapter(target.relativePath), sourceMeta = manuscriptChapter(source.relativePath)
              const columns = new Set((db.prepare('PRAGMA table_info(chapters)').all() as Array<{ name: string }>).map(row => row.name))
              let changes = 0
              if (sourceMeta && targetMeta && sourceMeta.chapter === targetMeta.chapter) {
                const result = columns.has('title')
                  ? db.prepare('UPDATE chapters SET location=?,title=? WHERE chapter=?').run(target.relativePath, targetMeta.title, sourceMeta.chapter)
                  : db.prepare('UPDATE chapters SET location=? WHERE chapter=?').run(target.relativePath, sourceMeta.chapter)
                changes = Number(result.changes)
              } else {
                const sourceAbsolute = resolve(options.projectRoot, source.relativePath)
                const result = db.prepare('UPDATE chapters SET location=? WHERE REPLACE(location, ?, ?) IN (?,?)')
                  .run(target.relativePath, '\\', '/', source.relativePath, sourceAbsolute.replaceAll('\\', '/'))
                changes = Number(result.changes)
              }
              chapterIndexUpdated = changes > 0
            }
          } finally { db.close() }
        }
        const finalizedDraftTitleSynced = synchronizeFinalizedTitle(options, target.relativePath, content)
        options.writer.audit(options.sessionId, options.projectRoot, 'project_file.renamed', { source: source.relativePath, target: target.relativePath, chapter_index_updated: chapterIndexUpdated, finalized_draft_title_synced: finalizedDraftTitleSynced })
        return textResult({ renamed: true, source: source.relativePath, target: target.relativePath, chapter_index_updated: chapterIndexUpdated, finalized_draft_title_synced: finalizedDraftTitleSynced })
      },
    },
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
      name: 'story_plan', label: '写入大纲方案', description: '将大纲写入当前托管小说项目；项目目录内直接执行。',
      parameters: Type.Object({
        volume: Type.Integer({ minimum: 1 }),
        plan_kind: Type.Optional(Type.Union([Type.Literal('volume'), Type.Literal('chapter')])),
        start_chapter: Type.Optional(Type.Integer({ minimum: 1 })),
        end_chapter: Type.Optional(Type.Integer({ minimum: 1 })),
        markdown: Type.String({ minLength: 1 }),
        summary: Type.String(),
      }), executionMode: 'sequential',
      execute: async (_id: string, params: { volume: number; plan_kind?: 'volume' | 'chapter'; start_chapter?: number; end_chapter?: number; markdown: string; summary: string }) => {
        const approval = await propose(options, 'plan.apply', params)
        return textResult({ approval_required: approval.status === 'pending', approval_id: approval.id, approval_status: approval.status, result: approval.result, summary: params.summary })
      },
    },
    {
      name: 'story_propose_commit', label: '执行定稿', description: '将已保存草稿定稿到当前托管小说项目；深度审查仅作推荐，项目内直接执行，剧情分歧则返回处理建议。',
      parameters: Type.Object({ chapter: Type.Integer({ minimum: 1 }), expected_revision: Type.Integer({ minimum: 1 }), summary: Type.String(), artifacts: commitArtifactsSchema }), executionMode: 'sequential',
      execute: async (_id: string, params: { chapter: number; expected_revision: number; summary: string; artifacts: Record<string, unknown> }) => {
        const draft = options.writer.draft(options.projectRoot, params.chapter)
        if (draft.revision !== params.expected_revision) throw new Error(`草稿版本冲突：当前 revision=${draft.revision}`)
        const reviewCurrent = Boolean(draft.reviewed_sha256 && draft.reviewed_sha256 === draft.sha256)
        const approval = await propose(options, 'draft.finalize', {
          ...params, sha256: draft.sha256, review_current: reviewCurrent,
          review_blocking_count: reviewCurrent ? Number(draft.review.blocking_count || 0) : 0,
        })
        const artifacts = params.artifacts || {}
        const storyDecisionRequired = approval.status === 'pending' && ((Array.isArray(artifacts.missed_nodes) && artifacts.missed_nodes.length > 0) || (Array.isArray(artifacts.pending_disambiguation) && artifacts.pending_disambiguation.length > 0))
        return textResult({ approval_required: approval.status === 'pending' && !storyDecisionRequired, story_decision_required: storyDecisionRequired, proposal_id: approval.id, operation_status: approval.status, result: approval.result, summary: params.summary })
      },
    },
    {
      name: 'story_commit_with_approval', label: '兼容定稿提交', description: '兼容旧会话的定稿工具；当前项目目录内直接执行，只有外部文件覆盖才审批。',
      parameters: Type.Object({ chapter: Type.Integer({ minimum: 1 }), expected_revision: Type.Integer({ minimum: 1 }), summary: Type.String(), artifacts: commitArtifactsSchema }), executionMode: 'sequential',
      execute: async (_id: string, params: { chapter: number; expected_revision: number; summary: string; artifacts: Record<string, unknown> }) => {
        const approval = await propose(options, 'draft.finalize', params)
        const artifacts = params.artifacts || {}
        const storyDecisionRequired = approval.status === 'pending' && ((Array.isArray(artifacts.missed_nodes) && artifacts.missed_nodes.length > 0) || (Array.isArray(artifacts.pending_disambiguation) && artifacts.pending_disambiguation.length > 0))
        return textResult({ approval_required: approval.status === 'pending' && !storyDecisionRequired, story_decision_required: storyDecisionRequired, proposal_id: approval.id, operation_status: approval.status, result: approval.result })
      },
    },
    {
      name: 'story_backup', label: '备份项目', description: '在当前托管小说项目内创建备份；项目目录内直接执行。',
      parameters: Type.Object({ chapter: Type.Optional(Type.Integer({ minimum: 1 })), reason: Type.String() }), executionMode: 'sequential',
      execute: async (_id: string, params: { chapter?: number; reason: string }) => {
        const approval = await propose(options, 'project.backup', params)
        return textResult({ approval_required: approval.status === 'pending', approval_id: approval.id, approval_status: approval.status, result: approval.result })
      },
    },
  ]
}
