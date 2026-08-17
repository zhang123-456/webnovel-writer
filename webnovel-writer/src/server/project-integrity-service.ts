import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { cp, mkdir, readFile, readdir } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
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
  can_initialize_legacy: boolean
  project_kind: 'initialized' | 'legacy' | 'unrecognized'
  legacy_documents: { manuscripts: number; outlines: number; settings: number; tracking: number }
  backup_path?: string
  repaired?: boolean
  initialized_legacy?: boolean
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

interface ProjectDocument {
  path: string
  name: string
  location: string
}

async function markdownFiles(root: string, directoryName: string): Promise<ProjectDocument[]> {
  const directory = join(root, directoryName)
  if (!existsSync(directory)) return []
  const result: ProjectDocument[] = []
  const visit = async (current: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) await visit(path)
      else if (entry.isFile() && /\.(md|txt|markdown)$/i.test(entry.name)) {
        result.push({ path, name: entry.name, location: relative(root, path).replaceAll('\\', '/') })
      }
    }
  }
  await visit(directory)
  return result.sort((left, right) => left.location.localeCompare(right.location, 'zh-CN', { numeric: true, sensitivity: 'base' }))
}

async function manuscriptFiles(root: string): Promise<ProjectDocument[]> {
  const directory = join(root, '正文')
  if (!existsSync(directory)) return []
  return markdownFiles(root, '正文')
}

async function legacyForeshadowing(root: string): Promise<Array<Record<string, unknown>>> {
  const path = join(root, '追踪', '伏笔.md')
  if (!existsSync(path)) return []
  const content = await readFile(path, 'utf8').catch(() => '')
  const chapter = (value: string): number | undefined => {
    const match = value.match(/(?:第\s*)?(\d+)\s*(?:章)?/)
    const parsed = Number(match?.[1] || 0)
    return parsed > 0 ? parsed : undefined
  }
  const tier = (value: string): string => value.includes('高') ? '核心' : value.includes('低') ? '装饰' : '支线'
  const rows: Array<Record<string, unknown>> = []
  for (const line of content.split(/\r?\n/)) {
    if (!/^\s*\|/.test(line)) continue
    const cells = line.split('|').slice(1, -1).map(cell => cell.trim())
    if (cells.length < 5 || !/^F\d+/i.test(cells[0] || '')) continue
    const plantedChapter = chapter(cells[2] || '')
    const targetChapter = chapter(cells[3] || '')
    const status = cells[4] || '已埋'
    rows.push({
      source_id: cells[0],
      content: cells[1] || cells[0],
      status,
      tier: tier(cells[5] || ''),
      ...(plantedChapter ? { planted_chapter: plantedChapter } : {}),
      ...(targetChapter ? { target_chapter: targetChapter } : {}),
      ...(/(?:已回收|已完成|已解决)/.test(status) && targetChapter ? { resolved_chapter: targetChapter } : {}),
      source: '追踪/伏笔.md',
    })
  }
  return rows
}

function chapterNumber(name: string, fallback: number): number {
  const match = name.match(/第\s*(\d+)\s*章|chapter[_\s-]*(\d+)/i)
  return Number(match?.[1] || match?.[2] || fallback)
}

function chapterTitle(name: string, content: string): string {
  const heading = content.match(/^#\s*(?:第\s*\d+\s*章\s*)?(.+)$/m)?.[1]?.trim()
  return heading || name.replace(/\.(md|txt|markdown)$/i, '').replace(/^第\s*\d+\s*章[_\s-]*/, '')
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
  const [outlines, settings, tracking] = await Promise.all([
    markdownFiles(root, '大纲').catch(() => []),
    Promise.all(['设定', '设定集'].map(directory => markdownFiles(root, directory).catch(() => []))).then(groups => groups.flat()),
    markdownFiles(root, '追踪').catch(() => []),
  ])
  const database = tableCounts(join(root, '.webnovel', 'index.db'))
  const hasStorySystem = existsSync(join(root, '.story-system'))
  const recognized = Boolean(state || manuscripts.length || hasStorySystem)
  const validProject = Boolean(state)
  const legacyDocuments = { manuscripts: manuscripts.length, outlines: outlines.length, settings: settings.length, tracking: tracking.length }
  const canInitializeLegacy = !validProject && manuscripts.length > 0
  const projectKind = validProject ? 'initialized' : canInitializeLegacy ? 'legacy' : 'unrecognized'
  const missingTables = tableNames.filter(table => !database.tables.has(table))
  const foreshadowing = Array.isArray(state?.plot_threads?.foreshadowing) ? state.plot_threads.foreshadowing.length : 0
  const features: ProjectFeatureCheck[] = [
    { key: 'skeleton', label: '项目骨架', status: validProject && hasStorySystem ? 'ready' : recognized ? 'partial' : 'missing', detail: validProject ? (hasStorySystem ? '状态文件与 Story System 均存在' : '缺少 .story-system') : '缺少 .webnovel/state.json' },
    { key: 'overview', label: '总览', status: state && database.tables.has('chapters') ? 'ready' : state ? 'partial' : 'missing', detail: state && database.tables.has('chapters') ? `已索引 ${database.counts.chapters || 0} 章` : '需要状态文件和章节索引', count: database.counts.chapters || 0 },
    { key: 'characters', label: '角色图鉴', status: database.tables.has('entities') && database.tables.has('relationships') ? (database.counts.entities ? 'ready' : 'partial') : 'missing', detail: database.tables.has('entities') ? `角色/实体 ${database.counts.entities || 0} 个，关系 ${database.counts.relationships || 0} 条` : '缺少实体与关系表', count: database.counts.entities || 0 },
    { key: 'pacing', label: '节奏雷达', status: database.tables.has('chapter_reading_power') ? (database.counts.chapter_reading_power ? 'ready' : 'partial') : 'missing', detail: database.tables.has('chapter_reading_power') ? (database.counts.chapter_reading_power ? `已生成 ${database.counts.chapter_reading_power} 章节奏投影` : `已索引 ${database.counts.chapters || 0} 章，尚未生成节奏投影；后续章节定稿时会自动补充`) : '缺少节奏投影数据表', count: database.counts.chapter_reading_power || 0 },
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
  return {
    project_root: root,
    recognized,
    valid_project: validProject,
    title: String(state?.project_info?.title || state?.title || basename(root)),
    completeness,
    features,
    issues,
    can_repair: validProject,
    can_initialize_legacy: canInitializeLegacy,
    project_kind: projectKind,
    legacy_documents: legacyDocuments,
  }
}

export async function initializeLegacyProject(inputPath: string, options: { createBackup?: boolean } = {}): Promise<ProjectIntegrityReport> {
  const root = resolve(inputPath)
  const before = await inspectExistingProject(root)
  if (before.valid_project) throw new Error('该目录已经是有效项目，请使用“修复已初始化项目”')
  if (!before.can_initialize_legacy) throw new Error('未找到“正文”目录中的小说章节，无法按旧项目初始化')

  const now = new Date()
  const createBackup = options.createBackup !== false
  const backupPath = createBackup
    ? join(dirname(root), `${basename(root)}.webnovel-backup-${now.toISOString().replace(/[:.]/g, '-')}`)
    : undefined
  if (backupPath) {
    await cp(root, backupPath, { recursive: true, errorOnExist: true, force: false })
    await writeJsonAtomic(join(backupPath, 'backup-manifest.json'), {
      project_root: root,
      created_at: now.toISOString(),
      reason: 'legacy-project-initialization',
      documents: before.legacy_documents,
    })
  }

  const webnovelDirectory = join(root, '.webnovel')
  const storySystemDirectory = join(root, '.story-system')
  const chapterContractsDirectory = join(storySystemDirectory, 'chapters')
  await Promise.all([
    mkdir(webnovelDirectory, { recursive: true }),
    mkdir(chapterContractsDirectory, { recursive: true }),
  ])

  const manuscripts = await manuscriptFiles(root)
  const indexed: Array<{ chapter: number; title: string; location: string; wordCount: number; summary: string }> = []
  for (let index = 0; index < manuscripts.length; index += 1) {
    const file = manuscripts[index]!
    const content = await readFile(file.path, 'utf8')
    indexed.push({
      chapter: chapterNumber(file.name, index + 1),
      title: chapterTitle(file.name, content),
      location: file.location,
      wordCount: content.replace(/\s/g, '').length,
      summary: content.replace(/[#\s]+/g, ' ').trim().slice(0, 180),
    })
  }

  const databasePath = join(webnovelDirectory, 'index.db')
  ensureNovelIndexSchema(databasePath)
  const db = new DatabaseSync(databasePath)
  try {
    const insert = db.prepare('INSERT OR REPLACE INTO chapters(chapter,title,location,word_count,characters,summary) VALUES(?,?,?,?,?,?)')
    db.exec('BEGIN')
    for (const chapter of indexed) insert.run(chapter.chapter, chapter.title, chapter.location, chapter.wordCount, '[]', chapter.summary)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  } finally { db.close() }

  await Promise.all(indexed.map(chapter => writeJsonAtomic(
    join(chapterContractsDirectory, `chapter_${String(chapter.chapter).padStart(3, '0')}.json`),
    { chapter: chapter.chapter, title: chapter.title, status: 'legacy-imported', word_count: chapter.wordCount, source: chapter.location },
  )))

  const title = before.title || basename(root)
  const totalWords = indexed.reduce((total, chapter) => total + chapter.wordCount, 0)
  const currentChapter = indexed.reduce((maximum, chapter) => Math.max(maximum, chapter.chapter), 0)
  const importedForeshadowing = await legacyForeshadowing(root)
  const state = {
    project_info: { title, genre: '待分析', target_words: 0, target_chapters: 0 },
    progress: { current_chapter: currentChapter, total_words: totalWords, current_volume: 1 },
    protagonist_state: {},
    world_settings: {},
    plot_threads: { active_threads: [], foreshadowing: importedForeshadowing },
    strand_tracker: { history: [] },
    created_at: now.toISOString(),
    _migrated_to_sqlite: true,
    legacy_import: {
      initialized_at: now.toISOString(),
      original_layout_preserved: true,
      documents: before.legacy_documents,
      ...(backupPath ? { backup_path: backupPath } : {}),
    },
  }
  await Promise.all([
    writeJsonAtomic(join(storySystemDirectory, 'MASTER_SETTING.json'), {
      version: 1,
      route: { primary_genre: '待分析' },
      project: { title },
      promise: { one_liner: '', core_selling_points: [] },
      constraints: { anti_trope: '', hard_constraints: [] },
      created_at: now.toISOString(),
      source: 'legacy-project-initialization',
    }),
    writeJsonAtomic(join(webnovelDirectory, 'legacy_import.json'), {
      initialized_at: now.toISOString(),
      ...(backupPath ? { backup_path: backupPath } : {}),
      documents: before.legacy_documents,
      indexed_chapters: indexed.map(chapter => ({ chapter: chapter.chapter, title: chapter.title, location: chapter.location, word_count: chapter.wordCount })),
    }),
  ])
  // state.json is intentionally written last: a failed initialization must not be mistaken for a valid project.
  await writeJsonAtomic(join(webnovelDirectory, 'state.json'), state)
  return { ...(await inspectExistingProject(root)), ...(backupPath ? { backup_path: backupPath } : {}), initialized_legacy: true }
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
      const chapter = chapterNumber(file.name, index + 1)
      const content = await readFile(file.path, 'utf8')
      insert.run(chapter, chapterTitle(file.name, content), file.location, content.replace(/\s/g, '').length, '[]', content.replace(/[#\s]+/g, ' ').trim().slice(0, 180))
    }
    db.exec('COMMIT')
  } catch (error) { db.exec('ROLLBACK'); throw error }
  finally { db.close() }
  if (!state.progress || typeof state.progress !== 'object' || Array.isArray(state.progress)) state.progress = { current_chapter: 0, total_words: 0, current_volume: 1 }
  if (!state.plot_threads || typeof state.plot_threads !== 'object' || Array.isArray(state.plot_threads)) state.plot_threads = { active_threads: [], foreshadowing: [] }
  state.plot_threads.active_threads ||= []
  state.plot_threads.foreshadowing ||= []
  if (!state.plot_threads.foreshadowing.length) state.plot_threads.foreshadowing = await legacyForeshadowing(root)
  if (!state.strand_tracker || typeof state.strand_tracker !== 'object' || Array.isArray(state.strand_tracker)) state.strand_tracker = { history: [] }
  state.strand_tracker.history ||= []
  await writeJsonAtomic(statePath, state)
  return { ...(await inspectExistingProject(root)), backup_path: fullBackup, repaired: true }
}
