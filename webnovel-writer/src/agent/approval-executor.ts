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
}

export async function executeApproval(approval: StoredApproval, writer: WriterStore, runtime: ApprovalRuntime = {}): Promise<Record<string, unknown>> {
  const payload = approval.payload
  if (approval.operation === 'plan.apply') {
    const volume = Number(payload.volume), markdown = String(payload.markdown || '').trim()
    if (!Number.isInteger(volume) || volume < 1 || !markdown) throw new AgentError('agent_bad_request', '大纲确认参数无效')
    const target = join(approval.project_root, '大纲', `第${volume}卷大纲.md`)
    const backup = await backupFile(approval.project_root, target)
    await atomicText(target, `${markdown}\n`)
    return { applied: true, operation: approval.operation, path: target, backup }
  }

  if (approval.operation === 'draft.finalize') {
    const chapter = Number(payload.chapter), expectedRevision = Number(payload.expected_revision)
    const draft = writer.draft(approval.project_root, chapter)
    if (draft.revision !== expectedRevision) throw new AgentError('agent_bad_request', `草稿版本冲突：当前 revision=${draft.revision}`, 409)
    if (payload.sha256 && payload.sha256 !== draft.sha256) throw new AgentError('agent_bad_request', '草稿内容已变化', 409)
    if (draft.reviewed_sha256 !== draft.sha256) throw new AgentError('agent_bad_request', '当前草稿尚未审查或审查已经失效', 409)
    if (Number(draft.review.blocking_count || 0) > 0) throw new AgentError('agent_bad_request', '审查仍有 blocking issue，不能定稿', 409)
    const target = await findChapterFile(approval.project_root, chapter)
    const backup = await backupFile(approval.project_root, target)
    const committed = await commitStoryDraft({
      projectRoot: approval.project_root, chapter, draft, chapterPath: target, artifacts: payload.artifacts,
      ...(runtime.memoryLog ? { onLog: (phase: string, status: string, detail: string, extra?: Record<string, unknown>) => runtime.memoryLog!(chapter, phase, status, detail, extra) } : {}),
      ...(runtime.vectorProject ? { vectorProject: runtime.vectorProject } : {}),
    })
    return { finalized: true, chapter, ...committed, backup, backup_ok: true }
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
