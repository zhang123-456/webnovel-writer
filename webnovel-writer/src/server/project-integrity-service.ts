import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { cp, mkdir, readFile, readdir } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { writeJsonAtomic } from '../core/json.js'
import { ensureNovelIndexSchema } from './novel-init-service.js'

type FeatureStatus = 'ready' | 'partial' | 'missing'

export interface ProjectFeatureCheck {
  key: string
  label: string
  status: FeatureStatus
  detail: string
  count?: number
}

export interface ProjectIntegrityReport {
  project_root: string
  recognized: boolean
  valid_project: boolean
  title: string
  completeness: number
  features: ProjectFeatureCheck[]
  issues: string[]
  can_repair: boolean
  backup_path?: string
  repaired?: boolean
}

const tableNames = [
  'chapters', 'entities', 'aliases', 'relationships', 'relationship_events', 'state_changes',
  'scenes', 'chapter_reading_power', 'review_metrics', 'override_contracts', 'chase_debt',
  'debt_events', 'invalid_facts', 'rag_query_log', 'tool_call_stats', 'writing_checklist_scores', 'story_events',
]

async function jsonFile(path: string): Promise<Record<string, any> | undefined> {
  try {
    const value = JSON.parse(await readFile(path, 'utf8')) as unknown
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : undefined
  } catch { return undefined }
}

async function manuscriptFiles(root: string): Promise<Array<{ path: string; name: string }>> {
  const directory = join(root, '正文')
  if (!existsSync(directory)) return []
  const entries = await readdir(directory, { withFileTypes: true })
  return entries.filter(entry => entry.isFile() && /\.(md|txt|markdown)$/i.test(entry.name))
    .map(entry => ({ path: join(directory, entry.name), name: entry.name }))
}

function tableCounts(path: string): { tables: Set<string>; counts: Record<string, number>; error: string } {
  if (!existsSync(path)) return { tables: new Set(), counts: {}, error: 'index.db 不存在' }
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(path, { readOnly: true })
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(row => row.name))
    const counts: Record<string, number> = {}
    for (const table of tableNames) if (tables.has(table)) counts[table] = Number((db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count)
    return { tables, counts, error: '' }
  } catch (error) { return { tables: new Set(), counts: {}, error: error instanceof Error ? error.message : String(error) } }
  finally { db?.close() }
}

export async function inspectExistingProject(inputPath: string): Promise<ProjectIntegrityReport> {
  const root = resolve(inputPath)
  const statePath = join(root, '.webnovel', 'state.json')
  const state = await jsonFile(statePath)
  const manuscripts = await manuscriptFiles(root).catch(() => [])
  const database = tableCounts(join(root, '.webnovel', 'index.db'))
  const hasStorySystem = existsSync(join(root, '.story-system'))
  const recognized = Boolean(state || manuscripts.length || hasStorySystem)
  const validProject = Boolean(state)
  const missingTables = tableNames.filter(table => !database.tables.has(table))
  const foreshadowing = Array.isArray(state?.plot_threads?.foreshadowing) ? state.plot_threads.foreshadowing.length : 0
  const features: ProjectFeatureCheck[] = [
    { key: 'skeleton', label: '项目骨架', status: validProject && hasStorySystem ? 'ready' : recognized ? 'partial' : 'missing', detail: validProject ? (hasStorySystem ? '状态文件与 Story System 均存在' : '缺少 .story-system') : '缺少 .webnovel/state.json' },
    { key: 'overview', label: '总览', status: state && database.tables.has('chapters') ? 'ready' : state ? 'partial' : 'missing', detail: state && database.tables.has('chapters') ? `已索引 ${database.counts.chapters || 0} 章` : '需要状态文件和章节索引', count: database.counts.chapters || 0 },
    { key: 'characters', label: '角色图鉴', status: database.tables.has('entities') && database.tables.has('relationships') ? (database.counts.entities ? 'ready' : 'partial') : 'missing', detail: database.tables.has('entities') ? `角色/实体 ${database.counts.entities || 0} 个，关系 ${database.counts.relationships || 0} 条` : '缺少实体与关系表', count: database.counts.entities || 0 },
    { key: 'pacing', label: '节奏雷达', status: database.tables.has('chapters') ? (database.counts.chapters ? 'ready' : 'partial') : 'missing', detail: database.tables.has('chapters') ? `可分析 ${database.counts.chapters || 0} 章` : '缺少章节趋势数据', count: database.counts.chapters || 0 },
    { key: 'foreshadowing', label: '伏笔追踪', status: state?.plot_threads ? (foreshadowing ? 'ready' : 'partial') : 'missing', detail: state?.plot_threads ? `已记录 ${foreshadowing} 条伏笔` : '状态文件缺少 plot_threads', count: foreshadowing },
    { key: 'manuscripts', label: '正文文件', status: manuscripts.length ? 'ready' : 'missing', detail: `识别到 ${manuscripts.length} 个正文文件`, count: manuscripts.length },
  ]
  const score = { ready: 1, partial: 0.5, missing: 0 }
  const completeness = Math.round(features.reduce((total, feature) => total + score[feature.status], 0) / features.length * 100)
  const issues = [
    ...(!recognized ? ['目录中没有识别到小说项目结构'] : []),
    ...(!state ? ['缺少或无法解析 .webnovel/state.json'] : []),
    ...(database.error ? [database.error] : []),
    ...(missingTables.length ? [`索引缺少数据表：${missingTables.join('、')}`] : []),
    ...(manuscripts.length && database.tables.has('chapters') && manuscripts.length !== (database.counts.chapters || 0) ? [`正文文件 ${manuscripts.length} 个，但索引章节 ${(database.counts.chapters || 0)} 条`] : []),
  ]
  return { project_root: root, recognized, valid_project: validProject, title: String(state?.project_info?.title || state?.title || basename(root)), completeness, features, issues, can_repair: validProject }
}

export async function repairExistingProject(inputPath: string): Promise<ProjectIntegrityReport> {
  const root = resolve(inputPath)
  const before = await inspectExistingProject(root)
  if (!before.valid_project) throw new Error('不是有效的小说项目：缺少可解析的 .webnovel/state.json')
  const statePath = join(root, '.webnovel', 'state.json')
  const state = (await jsonFile(statePath))!
  const backupDirectory = join(root, '.webnovel', 'backups')
  await mkdir(backupDirectory, { recursive: true })
  await writeJsonAtomic(join(backupDirectory, `integrity-state-${Date.now()}.json`), state)
  const fullBackup = join(backupDirectory, `integrity-project-${new Date().toISOString().replaceAll(':', '-')}`)
  await mkdir(fullBackup, { recursive: true })
  for (const relativePath of ['.webnovel/state.json', '.webnovel/index.db', '.webnovel/index.db-wal', '.webnovel/index.db-shm', '正文', '大纲', '设定集', '.story-system']) {
    const source = join(root, relativePath)
    if (!existsSync(source)) continue
    const target = join(fullBackup, relativePath)
    await mkdir(dirname(target), { recursive: true })
    try {
      await cp(source, target, { recursive: true, errorOnExist: true })
    } catch (error) {
      // SQLite may remove transient WAL/SHM files between the existence check and copy.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  await writeJsonAtomic(join(fullBackup, 'backup-manifest.json'), { project_root: root, created_at: new Date().toISOString(), reason: 'integrity-repair' })
  await mkdir(join(root, '.story-system'), { recursive: true })
  ensureNovelIndexSchema(join(root, '.webnovel', 'index.db'))
  const manuscripts = await manuscriptFiles(root)
  const db = new DatabaseSync(join(root, '.webnovel', 'index.db'))
  try {
    const insert = db.prepare('INSERT OR IGNORE INTO chapters(chapter,title,location,word_count,characters,summary) VALUES(?,?,?,?,?,?)')
    db.exec('BEGIN')
    for (let index = 0; index < manuscripts.length; index += 1) {
      const file = manuscripts[index]!
      const match = file.name.match(/第\s*(\d+)\s*章|chapter[_\s-]*(\d+)/i)
      const chapter = Number(match?.[1] || match?.[2] || index + 1)
      const content = await readFile(file.path, 'utf8')
      const heading = content.match(/^#\s*(?:第\s*\d+\s*章\s*)?(.+)$/m)?.[1]?.trim()
      insert.run(chapter, heading || file.name.replace(/\.(md|txt|markdown)$/i, ''), `正文/${file.name}`, content.replace(/\s/g, '').length, '[]', content.replace(/[#\s]+/g, ' ').trim().slice(0, 180))
    }
    db.exec('COMMIT')
  } catch (error) { db.exec('ROLLBACK'); throw error }
  finally { db.close() }
  if (!state.progress || typeof state.progress !== 'object' || Array.isArray(state.progress)) state.progress = { current_chapter: 0, total_words: 0, current_volume: 1 }
  if (!state.plot_threads || typeof state.plot_threads !== 'object' || Array.isArray(state.plot_threads)) state.plot_threads = { active_threads: [], foreshadowing: [] }
  state.plot_threads.active_threads ||= []
  state.plot_threads.foreshadowing ||= []
  if (!state.strand_tracker || typeof state.strand_tracker !== 'object' || Array.isArray(state.strand_tracker)) state.strand_tracker = { history: [] }
  state.strand_tracker.history ||= []
  await writeJsonAtomic(statePath, state)
  return { ...(await inspectExistingProject(root)), backup_path: fullBackup, repaired: true }
}
