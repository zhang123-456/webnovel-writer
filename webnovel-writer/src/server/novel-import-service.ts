import { DatabaseSync } from 'node:sqlite'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { createNovelProject, normalizeInitDraft, type InitDraft } from './novel-init-service.js'

export interface ImportedChapter {
  chapter: number
  title: string
  content: string
  source: string
}

export interface ImportUploadFile {
  index: number
  total: number
  name: string
  relative_path: string
  size: number
  data_path: string
}

const chapterHeading = /^\s*(?:第\s*([0-9０-９一二三四五六七八九十百千万零〇两]+)\s*[章回]|chapter\s*([0-9]+))\s*[:：、.．\-—]?\s*(.*)$/i

function decode(bytes: Uint8Array): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  catch { return new TextDecoder('gb18030').decode(bytes) }
}

function cleanTitle(value: string, fallback: string): string {
  return value.trim().replace(/[\\/:*?"<>|]+/g, '').slice(0, 80) || fallback
}

export function parseNovelText(raw: string, source: string): ImportedChapter[] {
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim()
  if (!text) return []
  const lines = text.split('\n')
  const chapters: ImportedChapter[] = []
  let title = '', body: string[] = [], foundHeading = false
  const flush = () => {
    const content = body.join('\n').trim()
    if (!content && !title) return
    chapters.push({ chapter: chapters.length + 1, title: cleanTitle(title, `第${chapters.length + 1}章`), content, source })
  }
  for (const line of lines) {
    const match = line.match(chapterHeading)
    if (match) {
      if (foundHeading) flush()
      else if (body.some(item => item.trim())) body = [] // discard title-page/front-matter before first chapter
      foundHeading = true
      title = match[3]?.trim() || line.trim()
      body = []
    } else body.push(line)
  }
  if (foundHeading) flush()
  if (!chapters.length) chapters.push({ chapter: 1, title: cleanTitle(basename(source).replace(/\.(txt|md|markdown)$/i, ''), '第1章'), content: text, source })
  return chapters.filter(chapter => chapter.content.trim())
}

export async function loadUploadedNovel(uploadRoot: string, uploadId: string): Promise<{ chapters: ImportedChapter[]; files: ImportUploadFile[] }> {
  const manifest = JSON.parse(await readFile(join(uploadRoot, uploadId, 'manifest.json'), 'utf8')) as { files?: ImportUploadFile[] }
  const files = [...(manifest.files || [])].sort((left, right) => left.index - right.index)
  if (!files.length || files.length !== files[0]?.total) throw new Error('导入文件未上传完整')
  if (files.some((file, index) => file.index !== index || file.total !== files.length)) throw new Error('导入文件清单不一致，请重新选择文件')
  if (files.reduce((total, file) => total + Number(file.size || 0), 0) > 250 * 1024 * 1024) throw new Error('导入内容超过 250MB 限制')
  const chapters: ImportedChapter[] = []
  for (const file of files) {
    const decoded = decode(await readFile(join(uploadRoot, uploadId, `${String(file.index).padStart(5, '0')}.bin`)))
    const parsed = parseNovelText(decoded, file.relative_path || file.name)
    if (files.length > 1 && parsed.length === 1) parsed[0]!.title = cleanTitle(file.name.replace(/\.(txt|md|markdown)$/i, ''), parsed[0]!.title)
    chapters.push(...parsed)
  }
  chapters.forEach((chapter, index) => { chapter.chapter = index + 1 })
  if (!chapters.length) throw new Error('没有识别到可导入的正文内容')
  return { chapters, files }
}

export function buildNovelDossier(chapters: ImportedChapter[], titleHint: string): string {
  // Keep room for the Pi Agent task envelope (session messages are capped at 100k).
  const maxChars = 85_000
  const compactHeadings = chapters.length > 2000
  const heading = (chapter: ImportedChapter) => compactHeadings ? `#${chapter.chapter}` : `## 第${chapter.chapter}章 ${chapter.title.slice(0, 30)}`
  const headingChars = chapters.reduce((total, chapter) => total + heading(chapter).length + 2, 0)
  const perChapter = Math.max(4, Math.min(1600, Math.floor((maxChars - headingChars - 200) / chapters.length)))
  const samples = chapters.map(chapter => {
    const content = chapter.content.trim()
    const headSize = Math.ceil(perChapter * 0.7), tailSize = perChapter - headSize
    const sample = content.length <= perChapter ? content : `${content.slice(0, headSize)}\n…\n${content.slice(-tailSize)}`
    return `${heading(chapter)}\n${sample}`
  })
  const totalCharacters = chapters.reduce((total, chapter) => total + chapter.content.length, 0)
  return `待导入书名提示：${titleHint || '无'}\n章节数：${chapters.length}\n正文字符数：${totalCharacters}\n以下档案覆盖每一章的首尾内容：\n\n${samples.join('\n\n')}`
}

function safeFileTitle(value: string, chapter: number): string {
  return cleanTitle(value, `第${chapter}章`).replace(/\s+/g, '-')
}

export async function createImportedNovelProject(
  workspaceRoot: string,
  analysis: InitDraft,
  chapters: ImportedChapter[],
  sourceFiles: ImportUploadFile[],
): Promise<Record<string, unknown>> {
  const totalWords = chapters.reduce((total, chapter) => total + chapter.content.replace(/\s/g, '').length, 0)
  const draft = normalizeInitDraft({ ...analysis, target_chapters: chapters.length, target_words: Math.max(totalWords, Number(analysis.target_words || 0)) })
  const created = await createNovelProject(workspaceRoot, draft)
  const projectRoot = String(created.project_root)
  await Promise.all([
    mkdir(join(projectRoot, '.webnovel', 'summaries'), { recursive: true }),
    mkdir(join(projectRoot, '.story-system', 'chapters'), { recursive: true }),
    mkdir(join(projectRoot, '.story-system', 'volumes'), { recursive: true }),
  ])
  const db = new DatabaseSync(join(projectRoot, '.webnovel', 'index.db'))
  const insert = db.prepare('INSERT INTO chapters(chapter,title,location,word_count,characters,summary) VALUES(?,?,?,?,?,?)')
  db.exec('BEGIN')
  try {
    for (const chapter of chapters) {
      const wordCount = chapter.content.replace(/\s/g, '').length
      const summary = chapter.content.replace(/\s+/g, ' ').slice(0, 180)
      insert.run(chapter.chapter, chapter.title, `正文/第${String(chapter.chapter).padStart(4, '0')}章-${safeFileTitle(chapter.title, chapter.chapter)}.md`, wordCount, '[]', summary)
    }
    db.exec('COMMIT')
  } catch (error) { db.exec('ROLLBACK'); throw error }
  finally { db.close() }

  await Promise.all(chapters.flatMap(chapter => {
    const number = String(chapter.chapter).padStart(4, '0')
    const contractNumber = String(chapter.chapter).padStart(3, '0')
    const wordCount = chapter.content.replace(/\s/g, '').length
    return [
      writeFile(join(projectRoot, '正文', `第${number}章-${safeFileTitle(chapter.title, chapter.chapter)}.md`), `# 第${chapter.chapter}章 ${chapter.title}\n\n${chapter.content.trim()}\n`, 'utf8'),
      writeFile(join(projectRoot, '.webnovel', 'summaries', `ch${number}.md`), `# 第${chapter.chapter}章 ${chapter.title}\n\n${chapter.content.replace(/\s+/g, ' ').slice(0, 500)}\n`, 'utf8'),
      writeFile(join(projectRoot, '.story-system', 'chapters', `chapter_${contractNumber}.json`), `${JSON.stringify({ chapter: chapter.chapter, title: chapter.title, status: 'imported', word_count: wordCount, source: chapter.source }, null, 2)}\n`, 'utf8'),
    ]
  }))
  const volumeCount = Math.ceil(chapters.length / 50)
  await Promise.all(Array.from({ length: volumeCount }, (_, index) => writeFile(
    join(projectRoot, '.story-system', 'volumes', `volume_${String(index + 1).padStart(3, '0')}.json`),
    `${JSON.stringify({ volume: index + 1, start_chapter: index * 50 + 1, end_chapter: Math.min(chapters.length, (index + 1) * 50), status: 'imported' }, null, 2)}\n`, 'utf8',
  )))
  const statePath = join(projectRoot, '.webnovel', 'state.json')
  const state = JSON.parse(await readFile(statePath, 'utf8')) as Record<string, unknown>
  state.progress = { current_chapter: chapters.length, total_words: totalWords, current_volume: volumeCount }
  state.import_info = { imported_at: new Date().toISOString(), source_files: sourceFiles.map(file => file.relative_path || file.name), chapter_count: chapters.length, total_words: totalWords }
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  await writeFile(join(projectRoot, '.webnovel', 'import_manifest.json'), `${JSON.stringify(state.import_info, null, 2)}\n`, 'utf8')
  return { ...created, imported: true, chapter_count: chapters.length, total_words: totalWords, source_file_count: sourceFiles.length }
}
