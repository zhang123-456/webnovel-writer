import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, readFile, readdir } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export interface MemoryProcessLog extends Record<string, unknown> {
  id: string
  phase: string
  status: string
  chapter: number
  detail: string
  created_at: string
}

export class MemoryRuntime {
  private readonly webnovelDir: string
  private readonly logPath: string

  constructor(private readonly projectRoot: string) {
    this.webnovelDir = join(projectRoot, '.webnovel')
    this.logPath = join(this.webnovelDir, 'memory-process-log.jsonl')
  }

  async log(phase: string, status: string, chapter: number, detail: string, extra: Record<string, unknown> = {}): Promise<void> {
    await mkdir(this.webnovelDir, { recursive: true })
    const record: MemoryProcessLog = { id: randomUUID(), phase, status, chapter, detail, ...extra, created_at: new Date().toISOString() }
    await appendFile(this.logPath, `${JSON.stringify(record)}\n`, 'utf8')
  }

  async recentLogs(limit = 100): Promise<MemoryProcessLog[]> {
    if (!existsSync(this.logPath)) return []
    const lines = (await readFile(this.logPath, 'utf8')).split(/\r?\n/).filter(Boolean).slice(-Math.max(1, limit)).reverse()
    const result: MemoryProcessLog[] = []
    for (const line of lines) try { result.push(JSON.parse(line) as MemoryProcessLog) } catch { /* skip partial legacy line */ }
    return result
  }

  async loadContext(chapter: number, windowSize = 3): Promise<Record<string, unknown>> {
    const startedAt = Date.now()
    await this.log('memory_read_started', 'running', chapter, `开始读取第 ${chapter} 章写作记忆，回溯最近 ${windowSize} 章`)
    const memoryDirectory = join(this.webnovelDir, 'memory')
    const memories: Array<Record<string, unknown>> = []
    if (existsSync(memoryDirectory)) {
      const candidates = (await readdir(memoryDirectory))
        .map(file => ({ file, chapter: Number(file.match(/^ch(\d+)\.json$/i)?.[1] || 0) }))
        .filter(item => item.chapter > 0 && item.chapter <= chapter)
        .sort((left, right) => right.chapter - left.chapter)
        .slice(0, Math.max(1, windowSize))
        .reverse()
      for (const item of candidates) {
        try {
          const payload = JSON.parse(await readFile(join(memoryDirectory, item.file), 'utf8')) as Record<string, unknown>
          memories.push({ ...payload, memory_file: relative(this.projectRoot, join(memoryDirectory, item.file)).replaceAll('\\', '/') })
          await this.log('memory_file_loaded', 'success', chapter, `已读取第 ${item.chapter} 章记忆`, { source_chapter: item.chapter, memory_file: item.file })
        } catch (error) {
          await this.log('memory_file_loaded', 'failed', chapter, `第 ${item.chapter} 章记忆读取失败：${error instanceof Error ? error.message : String(error)}`, { source_chapter: item.chapter })
        }
      }
    }

    const entities: Array<Record<string, unknown>> = [], relationships: Array<Record<string, unknown>> = [], chapterSummaries: Array<Record<string, unknown>> = []
    const dbPath = join(this.webnovelDir, 'index.db')
    if (existsSync(dbPath)) {
      const database = new DatabaseSync(dbPath, { readOnly: true })
      try {
        try { entities.push(...database.prepare('SELECT id,type,canonical_name,tier,desc,current_json,first_appearance,last_appearance,is_protagonist FROM entities WHERE COALESCE(is_archived,0)=0 ORDER BY is_protagonist DESC,tier LIMIT 100').all() as Array<Record<string, unknown>>) } catch { /* incomplete schema */ }
        try { relationships.push(...database.prepare('SELECT from_entity,to_entity,type,description,chapter FROM relationships WHERE chapter<=? OR chapter=0 ORDER BY chapter DESC LIMIT 100').all(chapter) as Array<Record<string, unknown>>) } catch { /* incomplete schema */ }
        try { chapterSummaries.push(...database.prepare('SELECT chapter,title,summary FROM chapters WHERE chapter<? ORDER BY chapter DESC LIMIT ?').all(chapter, Math.max(3, windowSize)) as Array<Record<string, unknown>>) } catch { /* incomplete schema */ }
      } finally { database.close() }
    }
    await this.log('memory_read_completed', 'success', chapter, `记忆读取完成：${memories.length} 章记忆、${entities.length} 个实体、${relationships.length} 条关系`, { memories: memories.length, entities: entities.length, relationships: relationships.length, summaries: chapterSummaries.length, latency_ms: Date.now() - startedAt })
    return {
      requested_chapter: chapter, window_size: windowSize, memories, entities, relationships, chapter_summaries: chapterSummaries,
      trace: [
        { phase: 'memory_read_started', status: 'success', detail: `开始读取第 ${chapter} 章写作记忆，回溯最近 ${windowSize} 章` },
        { phase: 'memory_read_completed', status: 'success', detail: `读取完成：${memories.length} 章记忆、${entities.length} 个实体、${relationships.length} 条关系、${chapterSummaries.length} 条摘要` },
      ],
    }
  }
}
