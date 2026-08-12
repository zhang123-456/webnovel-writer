import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Draft } from '../../server/writer-store.js'
import { AgentError } from '../agent-errors.js'

export interface CommitArtifacts {
  planned_nodes: unknown[]
  covered_nodes: unknown[]
  missed_nodes: unknown[]
  extra_nodes: unknown[]
  pending_disambiguation: unknown[]
  accepted_events: Array<Record<string, unknown>>
  state_deltas: Array<Record<string, unknown>>
  entity_deltas: Array<Record<string, unknown>>
  entities_appeared: Array<Record<string, unknown>>
  scenes: Array<Record<string, unknown>>
  chapter_meta: Record<string, unknown>
  dominant_strand: string
  summary_text: string
}

const emptyArtifacts = (): CommitArtifacts => ({ planned_nodes: [], covered_nodes: [], missed_nodes: [], extra_nodes: [], pending_disambiguation: [], accepted_events: [], state_deltas: [], entity_deltas: [], entities_appeared: [], scenes: [], chapter_meta: {}, dominant_strand: '', summary_text: '' })

export function normalizeCommitArtifacts(value: unknown): CommitArtifacts {
  const source = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  const defaults = emptyArtifacts(), result = { ...defaults }
  for (const key of ['planned_nodes', 'covered_nodes', 'missed_nodes', 'extra_nodes', 'pending_disambiguation', 'accepted_events', 'state_deltas', 'entity_deltas', 'entities_appeared', 'scenes'] as const) {
    const item = source[key]
    if (item !== undefined && !Array.isArray(item)) throw new AgentError('agent_bad_request', `提交产物 ${key} 必须是数组`)
    if (Array.isArray(item)) (result[key] as unknown[]) = item
  }
  result.chapter_meta = source.chapter_meta && typeof source.chapter_meta === 'object' && !Array.isArray(source.chapter_meta) ? source.chapter_meta as Record<string, unknown> : {}
  result.dominant_strand = String(source.dominant_strand || '')
  result.summary_text = String(source.summary_text || '')
  return result
}

async function atomic(path: string, value: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${randomUUID()}.tmp`
  await writeFile(temporary, value, { encoding: 'utf8', flag: 'wx' })
  await rename(temporary, path)
}

async function readJson(path: string): Promise<Record<string, unknown>> {
  try { return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown> } catch { return {} }
}

function titleOf(content: string, chapter: number): string {
  const match = /^#\s*(?:第\s*\d+\s*章[：:\s-]*)?(.+)$/m.exec(content)
  return match?.[1]?.trim() || `第${chapter}章`
}

function projectIndex(projectRoot: string, chapter: number, chapterPath: string, content: string, artifacts: CommitArtifacts): 'done' | 'skipped' | `failed:${string}` {
  const dbPath = join(projectRoot, '.webnovel', 'index.db')
  if (!existsSync(dbPath)) return 'skipped'
  const db = new DatabaseSync(dbPath)
  try {
    const columns = new Set((db.prepare('PRAGMA table_info(chapters)').all() as Array<{ name: string }>).map(row => row.name))
    if (!columns.has('chapter')) return 'skipped'
    const values: Record<string, unknown> = {
      chapter,
      title: titleOf(content, chapter),
      location: chapterPath,
      word_count: content.replace(/\s/g, '').length,
      characters: JSON.stringify(artifacts.entities_appeared),
      summary: artifacts.summary_text,
    }
    const selected = Object.keys(values).filter(key => columns.has(key))
    db.exec('BEGIN')
    db.prepare('DELETE FROM chapters WHERE chapter=?').run(chapter)
    db.prepare(`INSERT INTO chapters(${selected.join(',')}) VALUES(${selected.map(() => '?').join(',')})`).run(...selected.map(key => values[key] as string | number))
    db.exec('COMMIT')
    return 'done'
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* no active transaction */ }
    return `failed:${error instanceof Error ? error.message.slice(0, 120) : 'index_error'}`
  } finally { db.close() }
}

function projectReadingPower(projectRoot: string, chapter: number, artifacts: CommitArtifacts): 'done' | 'skipped' | `failed:${string}` {
  const dbPath = join(projectRoot, '.webnovel', 'index.db')
  if (!existsSync(dbPath)) return 'skipped'
  const meta = artifacts.chapter_meta || {}, db = new DatabaseSync(dbPath)
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS chapter_reading_power(chapter INTEGER PRIMARY KEY,total_score REAL DEFAULT 0)`)
    const columns = new Set((db.prepare('PRAGMA table_info(chapter_reading_power)').all() as Array<{name:string}>).map(item => item.name))
    const required: Array<[string, string]> = [
      ['hook_type', "TEXT DEFAULT ''"], ['hook_strength', "TEXT DEFAULT 'medium'"], ['coolpoint_patterns', "TEXT DEFAULT '[]'"],
      ['micropayoffs', "TEXT DEFAULT '[]'"], ['hard_violations', "TEXT DEFAULT '[]'"], ['soft_suggestions', "TEXT DEFAULT '[]'"],
      ['is_transition', 'INTEGER DEFAULT 0'], ['override_count', 'INTEGER DEFAULT 0'], ['debt_balance', 'REAL DEFAULT 0'],
      ['created_at', 'TEXT'], ['updated_at', 'TEXT'],
    ]
    for (const [name, definition] of required) if (!columns.has(name)) db.exec(`ALTER TABLE chapter_reading_power ADD COLUMN ${name} ${definition}`)
    const list = (value: unknown) => JSON.stringify(Array.isArray(value) ? value : [])
    const now = new Date().toISOString()
    db.prepare(`INSERT INTO chapter_reading_power(chapter,hook_type,hook_strength,coolpoint_patterns,micropayoffs,hard_violations,soft_suggestions,is_transition,override_count,debt_balance,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(chapter) DO UPDATE SET hook_type=excluded.hook_type,hook_strength=excluded.hook_strength,coolpoint_patterns=excluded.coolpoint_patterns,micropayoffs=excluded.micropayoffs,hard_violations=excluded.hard_violations,soft_suggestions=excluded.soft_suggestions,is_transition=excluded.is_transition,override_count=excluded.override_count,debt_balance=excluded.debt_balance,updated_at=excluded.updated_at`)
      .run(chapter, String(meta.hook_type || ''), String(meta.hook_strength || 'medium'), list(meta.coolpoint_patterns), list(meta.micropayoffs), list(meta.hard_violations), list(meta.soft_suggestions), meta.is_transition ? 1 : 0, Number(meta.override_count || 0), Number(meta.debt_balance || 0), now, now)
    return 'done'
  } catch (error) { return `failed:${error instanceof Error ? error.message.slice(0, 120) : 'reading_power_error'}` }
  finally { db.close() }
}

function projectPlotMemory(state: Record<string, unknown>, chapter: number, artifacts: CommitArtifacts): { foreshadowing: number; strand: boolean } {
  const threads = state.plot_threads && typeof state.plot_threads === 'object' && !Array.isArray(state.plot_threads) ? state.plot_threads as Record<string, unknown> : {}
  const rows = Array.isArray(threads.foreshadowing) ? threads.foreshadowing as Array<Record<string, unknown>> : []
  let applied = 0
  for (const event of artifacts.accepted_events) {
    const eventType = String(event.event_type || ''), payload = event.payload && typeof event.payload === 'object' ? event.payload as Record<string, unknown> : {}
    if (!['open_loop_created', 'open_loop_closed'].includes(eventType)) continue
    const content = String(payload.content || payload.description || event.subject || '').trim()
    if (!content) continue
    const existing = rows.find(item => String(item.content || '').trim() === content)
    if (eventType === 'open_loop_created') {
      if (existing) { if (!existing.planted_chapter) existing.planted_chapter = chapter; continue }
      rows.push({ content, status: 'active', planted_chapter: chapter, ...(Number(payload.target_chapter || payload.due_chapter) > 0 ? { target_chapter: Number(payload.target_chapter || payload.due_chapter) } : {}), ...(payload.tier ? { tier: String(payload.tier) } : {}) }); applied += 1
    } else if (!existing) { rows.push({ content, status: 'resolved', resolved_chapter: chapter }); applied += 1 }
    else if (String(existing.status) !== 'resolved') { existing.status = 'resolved'; existing.resolved_chapter = chapter; applied += 1 }
  }
  threads.foreshadowing = rows; if (!Array.isArray(threads.active_threads)) threads.active_threads = []; state.plot_threads = threads
  const strand = String(artifacts.dominant_strand || artifacts.chapter_meta.dominant_strand || artifacts.chapter_meta.strand || '').toLowerCase()
  let strandApplied = false
  if (['quest', 'fire', 'constellation'].includes(strand)) {
    const tracker = state.strand_tracker && typeof state.strand_tracker === 'object' && !Array.isArray(state.strand_tracker) ? state.strand_tracker as Record<string, unknown> : {}
    const history = (Array.isArray(tracker.history) ? tracker.history : []).filter(item => Number((item as Record<string, unknown>).chapter) !== chapter) as Array<Record<string, unknown>>
    history.push({ chapter, dominant: strand }); history.sort((left, right) => Number(left.chapter) - Number(right.chapter)); tracker.history = history.slice(-50)
    tracker.current_dominant = strand; tracker[`last_${strand}_chapter`] = chapter
    let streak = 0; for (const item of [...history].reverse()) { if (item.dominant !== strand) break; streak += 1 }
    tracker.chapters_since_switch = streak; state.strand_tracker = tracker; strandApplied = true
  }
  return { foreshadowing: applied, strand: strandApplied }
}

export async function commitStoryDraft(options: { projectRoot: string; chapter: number; draft: Draft; chapterPath: string; artifacts?: unknown; onLog?: (phase: string, status: string, detail: string, extra?: Record<string, unknown>) => Promise<void>; vectorProject?: (path: string, chapter: number) => Promise<Record<string, unknown>> }): Promise<Record<string, unknown>> {
  const { projectRoot, chapter, draft, chapterPath } = options, artifacts = normalizeCommitArtifacts(options.artifacts)
  if (Number(draft.review.blocking_count || 0) > 0) throw new AgentError('agent_bad_request', '审查仍有 blocking issue，不能提交', 409)
  if (artifacts.missed_nodes.length) throw new AgentError('agent_bad_request', '存在未履约节点，不能提交', 409)
  if (artifacts.pending_disambiguation.length) throw new AgentError('agent_bad_request', '存在待消歧实体，不能提交', 409)

  const storyRoot = join(projectRoot, '.story-system'), webnovelRoot = join(projectRoot, '.webnovel')
  const commitPath = join(storyRoot, 'commits', `chapter_${String(chapter).padStart(3, '0')}.commit.json`)
  const reviewPath = join(storyRoot, 'reviews', `chapter_${String(chapter).padStart(3, '0')}.review.json`)
  const eventPath = join(storyRoot, 'events', `chapter_${String(chapter).padStart(3, '0')}.events.json`)
  const summaryPath = join(webnovelRoot, 'summaries', `ch${String(chapter).padStart(4, '0')}.md`)
  const memoryPath = join(webnovelRoot, 'memory', `ch${String(chapter).padStart(4, '0')}.json`)
  const statePath = join(webnovelRoot, 'state.json')
  const normalizedEvents = artifacts.accepted_events.map((event, index) => ({ ...event, event_id: String(event.event_id || `ch${String(chapter).padStart(4, '0')}-event-${index + 1}`), chapter }))

  await options.onLog?.('commit_started', 'running', `开始定稿第 ${chapter} 章`)
  await atomic(chapterPath, `${draft.content.trim()}\n`)
  await options.onLog?.('manuscript_written', 'success', `第 ${chapter} 章正文已写入`)
  await atomic(reviewPath, `${JSON.stringify({ meta: { schema_version: 'story-system/v1', contract_type: 'REVIEW_CONTRACT', chapter }, ...draft.review }, null, 2)}\n`)
  await atomic(eventPath, `${JSON.stringify({ chapter, events: normalizedEvents }, null, 2)}\n`)
  await atomic(summaryPath, `${artifacts.summary_text || titleOf(draft.content, chapter)}\n`)
  await atomic(memoryPath, `${JSON.stringify({ chapter, state_deltas: artifacts.state_deltas, entity_deltas: artifacts.entity_deltas, entities_appeared: artifacts.entities_appeared, scenes: artifacts.scenes, chapter_meta: artifacts.chapter_meta, dominant_strand: artifacts.dominant_strand }, null, 2)}\n`)
  await options.onLog?.('memory_written', 'success', `章节记忆已写入：${artifacts.state_deltas.length} 条状态、${artifacts.entity_deltas.length} 条实体变更、${artifacts.scenes.length} 个场景`)

  const state = await readJson(statePath), progress = state.progress && typeof state.progress === 'object' ? state.progress as Record<string, unknown> : {}
  const plotProjection = projectPlotMemory(state, chapter, artifacts)
  const wordCounts = progress.chapter_word_counts && typeof progress.chapter_word_counts === 'object' ? progress.chapter_word_counts as Record<string, unknown> : {}
  const words = draft.content.replace(/\s/g, '').length, previousWords = Number(wordCounts[String(chapter)] || 0)
  wordCounts[String(chapter)] = words
  const chapterStatus = progress.chapter_status && typeof progress.chapter_status === 'object' ? progress.chapter_status as Record<string, unknown> : {}
  chapterStatus[String(chapter)] = 'chapter_committed'
  state.progress = { ...progress, current_chapter: Math.max(Number(progress.current_chapter || 0), chapter), total_words: Math.max(0, Number(progress.total_words || 0) - previousWords + words), chapter_word_counts: wordCounts, chapter_status: chapterStatus, status: 'ready' }
  await atomic(statePath, `${JSON.stringify(state, null, 2)}\n`)
  await options.onLog?.('foreshadow_projection', 'success', `伏笔投影完成：更新 ${plotProjection.foreshadowing} 条记录`)
  await options.onLog?.('strand_projection', plotProjection.strand ? 'success' : 'skipped', plotProjection.strand ? `主导故事线已更新为 ${artifacts.dominant_strand || artifacts.chapter_meta.dominant_strand || artifacts.chapter_meta.strand}` : '本章未提供主导故事线')

  const indexStatus = projectIndex(projectRoot, chapter, chapterPath, draft.content, artifacts)
  const pacingStatus = projectReadingPower(projectRoot, chapter, artifacts)
  await options.onLog?.('pacing_projection', pacingStatus.startsWith('failed:') ? 'failed' : pacingStatus, `节奏与阅读力投影：${pacingStatus}`)
  const vectorResult = options.vectorProject ? await options.vectorProject(chapterPath, chapter) : { status: 'skipped' }
  const vectorStatus = String(vectorResult.status || 'skipped')
  await options.onLog?.('vector_projection', vectorStatus.startsWith('failed:') ? 'failed' : vectorStatus, `RAG 增量索引：${vectorStatus}`, { vector_result: vectorResult })
  const projectionStatus = { state: 'done', index: indexStatus, summary: 'done', memory: 'done', foreshadowing: 'done', pacing: pacingStatus, vector: vectorStatus }
  const commit = {
    meta: { schema_version: 'story-system/v1', chapter, status: 'accepted', committed_at: new Date().toISOString(), content_sha256: createHash('sha256').update(draft.content).digest('hex') },
    contract_refs: { master: 'MASTER_SETTING.json', volume: 'volume_001.json', chapter: `chapter_${String(chapter).padStart(3, '0')}.json`, review: `chapter_${String(chapter).padStart(3, '0')}.review.json` },
    provenance: { write_fact_role: 'chapter_commit', projection_role: 'derived_read_models', legacy_state_role: 'projection_only', runtime: 'typescript' },
    outline_snapshot: { planned_nodes: artifacts.planned_nodes, covered_nodes: artifacts.covered_nodes, missed_nodes: artifacts.missed_nodes, extra_nodes: artifacts.extra_nodes },
    review_result: draft.review,
    fulfillment_result: { planned_nodes: artifacts.planned_nodes, covered_nodes: artifacts.covered_nodes, missed_nodes: artifacts.missed_nodes, extra_nodes: artifacts.extra_nodes },
    disambiguation_result: { pending: artifacts.pending_disambiguation },
    extraction_result: { accepted_events: normalizedEvents, state_deltas: artifacts.state_deltas, entity_deltas: artifacts.entity_deltas, entities_appeared: artifacts.entities_appeared, scenes: artifacts.scenes, chapter_meta: artifacts.chapter_meta, dominant_strand: artifacts.dominant_strand, summary_text: artifacts.summary_text },
    projection_status: projectionStatus,
  }
  await atomic(commitPath, `${JSON.stringify(commit, null, 2)}\n`)
  await options.onLog?.('commit_completed', 'success', `第 ${chapter} 章统一投影链完成`, { projection_status: projectionStatus })
  return { chapter_file: chapterPath, commit_file: commitPath, commit_status: 'accepted', projection_status: projectionStatus, postcommit: { ok: !Object.values(projectionStatus).some(value => String(value).startsWith('failed:')) } }
}
