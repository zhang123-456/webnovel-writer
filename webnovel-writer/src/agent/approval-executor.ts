import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { cp, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { StoredApproval, WriterStore } from '../server/writer-store.js'
import { AgentError } from './agent-errors.js'
import { commitStoryDraft } from './domain-tools/story-commit-runtime.js'

async function atomicText(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${randomUUID()}.tmp`
  await writeFile(temporary, content, { encoding: 'utf8', flag: 'wx' })
  await rename(temporary, path)
}

async function backupFile(projectRoot: string, path: string): Promise<string> {
  if (!existsSync(path)) return ''
  const directory = join(projectRoot, '.webnovel', 'backups', `approval-${new Date().toISOString().replaceAll(':', '-')}`)
  await mkdir(directory, { recursive: true })
  const target = join(directory, basename(path))
  await cp(path, target, { errorOnExist: true })
  return target
}

async function findChapterFile(projectRoot: string, chapter: number): Promise<string> {
  const root = join(projectRoot, '正文')
  if (existsSync(root)) {
    const wanted = new RegExp(`^第0*${chapter}章(?:[-_ ].*)?\\.md$`)
    const visit = async (directory: string): Promise<string | undefined> => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name)
        if (entry.isDirectory()) { const found = await visit(path); if (found) return found }
        else if (wanted.test(entry.name)) return path
      }
      return undefined
    }
    const found = await visit(root)
    if (found) return found
  }
  return join(root, `第${String(chapter).padStart(4, '0')}章.md`)
}

export interface ApprovalRuntime {
  memoryLog?: (chapter: number, phase: string, status: string, detail: string, extra?: Record<string, unknown>) => Promise<void>
  vectorProject?: (path: string, chapter: number) => Promise<Record<string, unknown>>
  workflowUpdated?: (workflow: Record<string, unknown>) => void
}

export function contextualizePlanApproval(approval: StoredApproval, workflowRequest?: Record<string, unknown>): StoredApproval {
  if (approval.operation !== 'plan.apply') return approval
  const requestPayload = workflowRequest?.payload
  const source = requestPayload && typeof requestPayload === 'object' ? requestPayload as Record<string, unknown> : {}
  const startChapter = Number(approval.payload.start_chapter ?? source.start_chapter)
  const endChapter = Number(approval.payload.end_chapter ?? source.end_chapter)
  const isSingleChapter = Number.isInteger(startChapter) && startChapter > 0 && startChapter === endChapter
  return {
    ...approval,
    payload: {
      ...approval.payload,
      ...(Number.isInteger(startChapter) && startChapter > 0 ? { start_chapter: startChapter } : {}),
      ...(Number.isInteger(endChapter) && endChapter > 0 ? { end_chapter: endChapter } : {}),
      ...(isSingleChapter ? { plan_kind: 'chapter', chapter: startChapter } : {}),
    },
  }
}

export type MissedNodeResolution = 'accept_deviation' | 'defer_next_chapter'
export type DisambiguationResolution = {
  index: number
  action: 'link_existing' | 'create_new' | 'ignore' | 'custom'
  candidate_id?: string
  candidate_name?: string
  reason?: string
}

export function contextualizeFinalizeApproval(approval: StoredApproval, resolution: MissedNodeResolution, reason = ''): StoredApproval {
  if (approval.operation !== 'draft.finalize') return approval
  const artifacts = approval.payload.artifacts && typeof approval.payload.artifacts === 'object'
    ? approval.payload.artifacts as Record<string, unknown>
    : {}
  const missedNodes = Array.isArray(artifacts.missed_nodes) ? artifacts.missed_nodes : []
  if (!missedNodes.length) return approval
  const chapterMeta = artifacts.chapter_meta && typeof artifacts.chapter_meta === 'object' && !Array.isArray(artifacts.chapter_meta)
    ? artifacts.chapter_meta as Record<string, unknown>
    : {}
  const resolutionRecord = {
    type: 'author_missed_node_resolution',
    action: resolution,
    nodes: missedNodes,
    reason: reason.trim(),
    resolved_at: new Date().toISOString(),
  }
  return {
    ...approval,
    payload: {
      ...approval.payload,
      artifacts: {
        ...artifacts,
        missed_nodes: [],
        extra_nodes: [...(Array.isArray(artifacts.extra_nodes) ? artifacts.extra_nodes : []), resolutionRecord],
        chapter_meta: {
          ...chapterMeta,
          override_count: Number(chapterMeta.override_count || 0) + 1,
          missed_node_resolution: resolutionRecord,
        },
      },
    },
  }
}

export function contextualizeDisambiguationApproval(approval: StoredApproval, resolutions: DisambiguationResolution[]): StoredApproval {
  if (approval.operation !== 'draft.finalize') return approval
  const artifacts = approval.payload.artifacts && typeof approval.payload.artifacts === 'object'
    ? approval.payload.artifacts as Record<string, unknown>
    : {}
  const pending = Array.isArray(artifacts.pending_disambiguation) ? artifacts.pending_disambiguation : []
  if (!pending.length) return approval
  const chapterMeta = artifacts.chapter_meta && typeof artifacts.chapter_meta === 'object' && !Array.isArray(artifacts.chapter_meta)
    ? artifacts.chapter_meta as Record<string, unknown>
    : {}
  const resolvedAt = new Date().toISOString()
  const records = resolutions.map(resolution => ({
    type: 'author_entity_disambiguation',
    ambiguity: pending[resolution.index],
    action: resolution.action,
    candidate_id: resolution.candidate_id || '',
    candidate_name: resolution.candidate_name || '',
    reason: resolution.reason || '',
    resolved_at: resolvedAt,
  }))
  return {
    ...approval,
    payload: {
      ...approval.payload,
      artifacts: {
        ...artifacts,
        pending_disambiguation: [],
        chapter_meta: { ...chapterMeta, disambiguation_resolutions: records },
        entity_deltas: [...(Array.isArray(artifacts.entity_deltas) ? artifacts.entity_deltas : []), ...records],
      },
    },
  }
}

export function planApprovalTarget(approval: StoredApproval): string {
  const payload = approval.payload
  const chapter = Number(payload.chapter ?? payload.start_chapter)
  if (payload.plan_kind === 'chapter' && Number.isInteger(chapter) && chapter > 0) {
    return join(approval.project_root, '大纲', `细纲_第${String(chapter).padStart(3, '0')}章.md`)
  }
  const volume = Number(payload.volume)
  if (!Number.isInteger(volume) || volume < 1) throw new AgentError('agent_bad_request', '大纲确认参数无效')
  return join(approval.project_root, '大纲', `第${volume}卷大纲.md`)
}

export async function executeApproval(approval: StoredApproval, writer: WriterStore, runtime: ApprovalRuntime = {}): Promise<Record<string, unknown>> {
  const payload = approval.payload
  if (approval.operation === 'plan.apply') {
    const volume = Number(payload.volume), markdown = String(payload.markdown || '').trim()
    if (!Number.isInteger(volume) || volume < 1 || !markdown) throw new AgentError('agent_bad_request', '大纲确认参数无效')
    const target = planApprovalTarget(approval)
    const backup = await backupFile(approval.project_root, target)
    await atomicText(target, `${markdown}\n`)
    return {
      applied: true, operation: approval.operation, path: target, backup,
      plan_kind: payload.plan_kind === 'chapter' ? 'chapter' : 'volume',
      ...(payload.plan_kind === 'chapter' ? { chapter: Number(payload.chapter ?? payload.start_chapter) } : { volume }),
    }
  }

  if (approval.operation === 'draft.finalize') {
    const chapter = Number(payload.chapter), expectedRevision = Number(payload.expected_revision)
    const draft = writer.draft(approval.project_root, chapter)
    if (draft.revision !== expectedRevision) throw new AgentError('agent_bad_request', `草稿版本冲突：当前 revision=${draft.revision}`, 409)
    if (payload.sha256 && payload.sha256 !== draft.sha256) throw new AgentError('agent_bad_request', '草稿内容已变化', 409)
    const reviewCurrent = Boolean(draft.reviewed_sha256 && draft.reviewed_sha256 === draft.sha256)
    const reviewBlockingCount = reviewCurrent ? Number(draft.review.blocking_count || 0) : 0
    const target = await findChapterFile(approval.project_root, chapter)
    const backup = await backupFile(approval.project_root, target)
    const committed = await commitStoryDraft({
      projectRoot: approval.project_root, chapter, draft, chapterPath: target, artifacts: payload.artifacts,
      ...(runtime.memoryLog ? { onLog: (phase: string, status: string, detail: string, extra?: Record<string, unknown>) => runtime.memoryLog!(chapter, phase, status, detail, extra) } : {}),
      ...(runtime.vectorProject ? { vectorProject: runtime.vectorProject } : {}),
    })
    writer.audit(approval.session_id, approval.project_root, 'draft.finalized', {
      chapter, revision: draft.revision, review_current: reviewCurrent,
      review_blocking_count: reviewBlockingCount, review_recommendation_skipped: !reviewCurrent || reviewBlockingCount > 0,
    })
    return {
      finalized: true, chapter, ...committed, backup, backup_ok: true,
      review_current: reviewCurrent, review_blocking_count: reviewBlockingCount,
      review_recommendation_skipped: !reviewCurrent || reviewBlockingCount > 0,
    }
  }

  if (approval.operation === 'project.backup') {
    const directory = join(approval.project_root, '.webnovel', 'backups', `project-${new Date().toISOString().replaceAll(':', '-')}`)
    await mkdir(directory, { recursive: true })
    for (const name of ['正文', '大纲', '设定集', '.story-system']) {
      const source = join(approval.project_root, name)
      if (existsSync(source)) await cp(source, join(directory, name), { recursive: true, errorOnExist: true })
    }
    await atomicText(join(directory, 'approval.json'), `${JSON.stringify({ approval_id: approval.id, reason: payload.reason || '', created_at: new Date().toISOString() }, null, 2)}\n`)
    return { backed_up: true, path: directory }
  }

  throw new AgentError('agent_bad_request', `不支持的确认操作：${approval.operation}`)
}

export async function readApprovalTarget(path: string): Promise<string> {
  return readFile(path, 'utf8')
}
