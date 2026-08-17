import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'

export type InitDraft = Record<string, unknown>

const stringFields = [
  'title', 'genre', 'one_liner', 'core_conflict', 'target_reader', 'platform',
  'protagonist_name', 'protagonist_desire', 'protagonist_flaw', 'protagonist_structure',
  'heroine_config', 'antagonist_mirror', 'golden_finger_type', 'golden_finger_name',
  'golden_finger_cost', 'golden_finger_growth', 'world_scale', 'power_system_type',
  'factions', 'social_class', 'resource_distribution', 'anti_trope', 'opening_hook',
  'inspiration_source',
] as const

export function normalizeInitDraft(input: unknown, sparse = false): InitDraft {
  const source = input && typeof input === 'object' ? input as Record<string, unknown> : {}
  const result: InitDraft = {}
  for (const field of stringFields) if (source[field] !== undefined) result[field] = String(source[field] || '').trim().slice(0, 12_000)
  for (const field of ['target_words', 'target_chapters'] as const) {
    if (sparse && source[field] === undefined) continue
    const value = Number(source[field] || 0)
    result[field] = Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0
  }
  const constraints = source.hard_constraints
  if (!sparse || constraints !== undefined) {
    result.hard_constraints = Array.isArray(constraints)
      ? constraints.map(String).map(item => item.trim()).filter(Boolean).slice(0, 5)
      : String(constraints || '').split(/[\n；;]/).map(item => item.trim()).filter(Boolean).slice(0, 5)
  }
  const sellingPoints = source.core_selling_points
  if (!sparse || sellingPoints !== undefined) {
    result.core_selling_points = Array.isArray(sellingPoints)
      ? sellingPoints.map(String).map(item => item.trim()).filter(Boolean).slice(0, 5)
      : String(sellingPoints || '').split(/[\n；;]/).map(item => item.trim()).filter(Boolean).slice(0, 5)
  }
  if (source.score && typeof source.score === 'object') result.score = source.score
  return result
}

export function initMissingFields(value: InitDraft): string[] {
  const missing: string[] = []
  const required: Array<[string, string]> = [
    ['title', '书名'], ['genre', '题材'], ['protagonist_name', '主角姓名'],
    ['protagonist_desire', '主角欲望'], ['protagonist_flaw', '主角缺陷'],
    ['world_scale', '世界规模'], ['power_system_type', '力量体系'],
    ['golden_finger_type', '金手指类型'], ['anti_trope', '反套路规则'],
  ]
  for (const [field, label] of required) if (!String(value[field] || '').trim()) missing.push(label)
  if (!(Number(value.target_words) > 0 || Number(value.target_chapters) > 0)) missing.push('目标字数或章节数')
  if (!Array.isArray(value.hard_constraints) || value.hard_constraints.length < 2) missing.push('至少两条硬约束')
  return missing
}

export function parseModelJson(content: string): Record<string, unknown> {
  const clean = content.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  let candidate = clean
  const start = candidate.indexOf('{')
  if (start >= 0) {
    let depth = 0, quoted = false, escaped = false, end = -1
    for (let index = start; index < candidate.length; index += 1) {
      const character = candidate[index]!
      if (escaped) { escaped = false; continue }
      if (quoted && character === '\\') { escaped = true; continue }
      if (character === '"') { quoted = !quoted; continue }
      if (quoted) continue
      if (character === '{') depth += 1
      if (character === '}' && --depth === 0) { end = index + 1; break }
    }
    if (end > start) candidate = candidate.slice(start, end)
  }
  const value = JSON.parse(candidate) as unknown
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('DeepSeek 返回的初始化结果不是 JSON 对象')
  return value as Record<string, unknown>
}

function safeSlug(title: string): string {
  const cleaned = title.trim().replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, '-').replace(/^-+|-+$/g, '')
  return !cleaned || cleaned.startsWith('.') ? `proj-${cleaned.replace(/^\.+/, '') || 'novel'}` : cleaned
}

function text(value: unknown, fallback = '待补充'): string {
  return String(value || fallback).trim()
}

function list(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String).filter(Boolean) : []
}

export function ensureNovelIndexSchema(path: string): void {
  const db = new DatabaseSync(path)
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS chapters(chapter INTEGER PRIMARY KEY,title TEXT DEFAULT '',location TEXT DEFAULT '',word_count INTEGER DEFAULT 0,characters TEXT DEFAULT '[]',summary TEXT DEFAULT '');
      CREATE TABLE IF NOT EXISTS entities(id TEXT PRIMARY KEY,type TEXT NOT NULL,canonical_name TEXT NOT NULL,tier TEXT DEFAULT '装饰',desc TEXT DEFAULT '',current_json TEXT DEFAULT '{}',first_appearance INTEGER DEFAULT 0,last_appearance INTEGER DEFAULT 0,is_protagonist INTEGER DEFAULT 0,is_archived INTEGER DEFAULT 0,created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS aliases(alias TEXT NOT NULL,entity_id TEXT NOT NULL,entity_type TEXT DEFAULT '',PRIMARY KEY(alias,entity_id));
      CREATE TABLE IF NOT EXISTS state_changes(id INTEGER PRIMARY KEY AUTOINCREMENT,entity_id TEXT,field TEXT,old_value TEXT,new_value TEXT,reason TEXT,chapter INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS relationships(id INTEGER PRIMARY KEY AUTOINCREMENT,from_entity TEXT,to_entity TEXT,type TEXT,description TEXT,chapter INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS relationship_events(id INTEGER PRIMARY KEY AUTOINCREMENT,from_entity TEXT,to_entity TEXT,event_type TEXT,description TEXT,chapter INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS scenes(id INTEGER PRIMARY KEY AUTOINCREMENT,chapter INTEGER DEFAULT 0,scene_index INTEGER DEFAULT 0,title TEXT DEFAULT '',summary TEXT DEFAULT '');
      CREATE TABLE IF NOT EXISTS chapter_reading_power(chapter INTEGER PRIMARY KEY,total_score REAL DEFAULT 0,hook_type TEXT DEFAULT '',hook_strength TEXT DEFAULT 'medium',coolpoint_patterns TEXT DEFAULT '[]',micropayoffs TEXT DEFAULT '[]',hard_violations TEXT DEFAULT '[]',soft_suggestions TEXT DEFAULT '[]',is_transition INTEGER DEFAULT 0,override_count INTEGER DEFAULT 0,debt_balance REAL DEFAULT 0,created_at TEXT,updated_at TEXT);
      CREATE TABLE IF NOT EXISTS review_metrics(id INTEGER PRIMARY KEY AUTOINCREMENT,start_chapter INTEGER DEFAULT 0,end_chapter INTEGER DEFAULT 0,total_score REAL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS override_contracts(id INTEGER PRIMARY KEY AUTOINCREMENT,chapter INTEGER DEFAULT 0,status TEXT DEFAULT 'active');
      CREATE TABLE IF NOT EXISTS chase_debt(id INTEGER PRIMARY KEY AUTOINCREMENT,status TEXT DEFAULT 'open',updated_at TEXT DEFAULT '');
      CREATE TABLE IF NOT EXISTS debt_events(id INTEGER PRIMARY KEY AUTOINCREMENT,debt_id INTEGER,chapter INTEGER DEFAULT 0,event TEXT DEFAULT '');
      CREATE TABLE IF NOT EXISTS invalid_facts(id INTEGER PRIMARY KEY AUTOINCREMENT,status TEXT DEFAULT 'active',marked_at TEXT DEFAULT '');
      CREATE TABLE IF NOT EXISTS rag_query_log(id INTEGER PRIMARY KEY AUTOINCREMENT,query_type TEXT DEFAULT '',created_at TEXT DEFAULT '');
      CREATE TABLE IF NOT EXISTS tool_call_stats(id INTEGER PRIMARY KEY AUTOINCREMENT,tool_name TEXT DEFAULT '',created_at TEXT DEFAULT '');
      CREATE TABLE IF NOT EXISTS writing_checklist_scores(id INTEGER PRIMARY KEY AUTOINCREMENT,chapter INTEGER DEFAULT 0,total_score REAL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS story_events(id INTEGER PRIMARY KEY AUTOINCREMENT,chapter INTEGER DEFAULT 0,event_type TEXT DEFAULT '',created_at TEXT DEFAULT '');
    `)
    const chapterColumns = new Set((db.prepare('PRAGMA table_info(chapters)').all() as Array<{ name: string }>).map(column => column.name))
    const missingChapterColumns: Array<[string, string]> = [
      ['title', "TEXT DEFAULT ''"], ['location', "TEXT DEFAULT ''"], ['word_count', 'INTEGER DEFAULT 0'],
      ['characters', "TEXT DEFAULT '[]'"], ['summary', "TEXT DEFAULT ''"],
    ]
    for (const [name, definition] of missingChapterColumns) if (!chapterColumns.has(name)) db.exec(`ALTER TABLE chapters ADD COLUMN ${name} ${definition}`)
  } finally { db.close() }
}

export async function createNovelProject(workspaceRoot: string, raw: InitDraft): Promise<Record<string, unknown>> {
  const draft = normalizeInitDraft(raw)
  const missing = initMissingFields(draft)
  if (missing.length) throw new Error(`初始化信息不足：${missing.join('、')}`)
  const workspace = resolve(workspaceRoot)
  const workspaceInfo = await stat(workspace).catch(() => undefined)
  if (!workspaceInfo?.isDirectory()) throw new Error('保存位置不存在或不是目录')
  const runtimeRoot = resolve(process.cwd())
  if (workspace === runtimeRoot || workspace.startsWith(`${runtimeRoot}${sep}`)) throw new Error('不能在应用程序目录内创建小说项目')
  const slug = safeSlug(text(draft.title))
  const projectRoot = resolve(workspace, slug)
  const relativeTarget = relative(workspace, projectRoot)
  if (!relativeTarget || relativeTarget.startsWith('..') || projectRoot.includes(`${sep}.webnovel${sep}`)) throw new Error('项目目录不安全')
  if (existsSync(projectRoot)) {
    const files = await readdir(projectRoot)
    if (files.length) throw new Error(`目标目录已存在且非空：${projectRoot}`)
    throw new Error(`目标目录已存在：${projectRoot}`)
  }

  const hardConstraints = list(draft.hard_constraints)
  const sellingPoints = list(draft.core_selling_points)
  const now = new Date().toISOString()
  await Promise.all([
    mkdir(join(projectRoot, '.webnovel'), { recursive: true }),
    mkdir(join(projectRoot, '.story-system'), { recursive: true }),
    mkdir(join(projectRoot, '设定集'), { recursive: true }),
    mkdir(join(projectRoot, '大纲'), { recursive: true }),
    mkdir(join(projectRoot, '正文'), { recursive: true }),
  ])

  const state = {
    project_info: {
      title: draft.title, genre: draft.genre, target_words: draft.target_words,
      target_chapters: draft.target_chapters, one_liner: draft.one_liner,
      core_conflict: draft.core_conflict, target_reader: draft.target_reader, platform: draft.platform,
    },
    progress: { current_chapter: 0, total_words: 0, current_volume: 1 },
    protagonist_state: { name: draft.protagonist_name, desire: draft.protagonist_desire, flaw: draft.protagonist_flaw },
    world_settings: { scale: draft.world_scale, power_system: draft.power_system_type, factions: draft.factions },
    plot_threads: { active_threads: [], foreshadowing: [] }, strand_tracker: { history: [] },
    created_at: now, _migrated_to_sqlite: true,
  }
  const selectedIdea = {
    title: draft.title, one_liner: draft.one_liner, genre: draft.genre,
    anti_trope: draft.anti_trope, hard_constraints: hardConstraints,
    score: draft.score || {}, opening_hook: draft.opening_hook,
  }
  const ideaBank = {
    selected_idea: selectedIdea,
    constraints_inherited: {
      anti_trope: draft.anti_trope, hard_constraints: hardConstraints,
      protagonist_flaw: draft.protagonist_flaw, antagonist_mirror: draft.antagonist_mirror,
      opening_hook: draft.opening_hook,
    },
  }
  const world = `# 世界观\n\n- 世界规模：${text(draft.world_scale)}\n- 势力格局：${text(draft.factions)}\n- 社会阶层：${text(draft.social_class)}\n- 资源分配：${text(draft.resource_distribution)}\n\n## 不可违背规则\n${hardConstraints.map(item => `- ${item}`).join('\n')}\n`
  const power = `# 力量体系\n\n- 类型：${text(draft.power_system_type)}\n- 金手指：${text(draft.golden_finger_type, '无金手指')} ${text(draft.golden_finger_name, '')}\n- 不可逆代价：${text(draft.golden_finger_cost)}\n- 成长节奏：${text(draft.golden_finger_growth)}\n`
  const protagonist = `# 主角卡\n\n- 姓名：${text(draft.protagonist_name)}\n- 核心欲望：${text(draft.protagonist_desire)}\n- 致命缺陷：${text(draft.protagonist_flaw)}\n- 主角结构：${text(draft.protagonist_structure, '单主角')}\n- 感情线：${text(draft.heroine_config, '待定')}\n`
  const antagonist = `# 反派设计\n\n- 镜像对抗：${text(draft.antagonist_mirror)}\n- 核心冲突：${text(draft.core_conflict)}\n`
  const outline = `# ${text(draft.title)}·总纲\n\n## 故事一句话\n${text(draft.one_liner)}\n\n## 核心主线\n${text(draft.core_conflict)}\n\n## 核心卖点\n${sellingPoints.map(item => `- ${item}`).join('\n') || '- 待补充'}\n\n## 创意约束\n- 反套路：${text(draft.anti_trope)}\n${hardConstraints.map(item => `- 硬约束：${item}`).join('\n')}\n- 主角缺陷：${text(draft.protagonist_flaw)}\n- 反派镜像：${text(draft.antagonist_mirror)}\n- 开篇钩子：${text(draft.opening_hook)}\n`
  const master = {
    version: 1, route: { primary_genre: draft.genre }, project: { title: draft.title },
    promise: { one_liner: draft.one_liner, core_selling_points: sellingPoints },
    constraints: { anti_trope: draft.anti_trope, hard_constraints: hardConstraints }, created_at: now,
  }
  await Promise.all([
    writeFile(join(projectRoot, '.webnovel', 'state.json'), `${JSON.stringify(state, null, 2)}\n`, 'utf8'),
    writeFile(join(projectRoot, '.webnovel', 'idea_bank.json'), `${JSON.stringify(ideaBank, null, 2)}\n`, 'utf8'),
    writeFile(join(projectRoot, '设定集', '世界观.md'), world, 'utf8'),
    writeFile(join(projectRoot, '设定集', '力量体系.md'), power, 'utf8'),
    writeFile(join(projectRoot, '设定集', '主角卡.md'), protagonist, 'utf8'),
    writeFile(join(projectRoot, '设定集', '反派设计.md'), antagonist, 'utf8'),
    writeFile(join(projectRoot, '大纲', '总纲.md'), outline, 'utf8'),
    writeFile(join(projectRoot, '.story-system', 'MASTER_SETTING.json'), `${JSON.stringify(master, null, 2)}\n`, 'utf8'),
    writeFile(join(projectRoot, '.story-system', 'anti_patterns.json'), `${JSON.stringify({ anti_trope: draft.anti_trope, hard_constraints: hardConstraints }, null, 2)}\n`, 'utf8'),
  ])
  ensureNovelIndexSchema(join(projectRoot, '.webnovel', 'index.db'))
  return { project_root: projectRoot, project_slug: slug, created: true, files: ['.webnovel/state.json', '.webnovel/idea_bank.json', '设定集/世界观.md', '设定集/力量体系.md', '设定集/主角卡.md', '设定集/反派设计.md', '大纲/总纲.md', '.story-system/MASTER_SETTING.json'] }
}
