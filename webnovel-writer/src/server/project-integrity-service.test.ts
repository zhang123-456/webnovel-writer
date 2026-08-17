import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { initializeLegacyProject, inspectExistingProject } from './project-integrity-service.js'

test('backs up and initializes a legacy Markdown project without rewriting source documents', async () => {
  const root = await mkdtemp(join(tmpdir(), 'webnovel-legacy-project-'))
  await Promise.all([
    mkdir(join(root, '正文'), { recursive: true }),
    mkdir(join(root, '大纲'), { recursive: true }),
    mkdir(join(root, '设定', '角色'), { recursive: true }),
    mkdir(join(root, '追踪'), { recursive: true }),
  ])
  const firstChapter = '# 第001章 开端\n\n这是第一章正文。\n'
  const secondChapter = '# 第002章 转折\n\n这是第二章正文，内容更长。\n'
  await Promise.all([
    writeFile(join(root, '正文', '第001章_开端.md'), firstChapter, 'utf8'),
    writeFile(join(root, '正文', '第002章_转折.md'), secondChapter, 'utf8'),
    writeFile(join(root, '大纲', '总纲.md'), '# 总纲\n\n不能被当成章节。\n', 'utf8'),
    writeFile(join(root, '设定', '角色', '主角.md'), '# 主角\n', 'utf8'),
    writeFile(join(root, '追踪', '伏笔.md'), '# 伏笔\n\n| ID | 伏笔内容 | 埋设章节 | 预计回收章节 | 状态 | 重要度 |\n|---|---|---|---|---|---|\n| F001 | 神秘信件 | 第1章 | 第8章 | 已埋 | 高 |\n', 'utf8'),
  ])

  const before = await inspectExistingProject(root)
  assert.equal(before.project_kind, 'legacy')
  assert.equal(before.can_initialize_legacy, true)
  assert.deepEqual(before.legacy_documents, { manuscripts: 2, outlines: 1, settings: 1, tracking: 1 })

  const initialized = await initializeLegacyProject(root)
  assert.equal(initialized.valid_project, true)
  assert.equal(initialized.project_kind, 'initialized')
  assert.equal(initialized.initialized_legacy, true)
  const pacing = initialized.features.find(feature => feature.key === 'pacing')
  assert.equal(pacing?.status, 'partial')
  assert.equal(pacing?.count, 0)
  assert.match(pacing?.detail || '', /尚未生成节奏投影/)
  assert.ok(initialized.backup_path)
  assert.equal(existsSync(initialized.backup_path), true)
  assert.match(basename(initialized.backup_path), /\.webnovel-backup-/)
  assert.equal(await readFile(join(root, '正文', '第001章_开端.md'), 'utf8'), firstChapter)
  assert.equal(await readFile(join(initialized.backup_path, '正文', '第001章_开端.md'), 'utf8'), firstChapter)
  assert.equal(existsSync(join(initialized.backup_path, 'backup-manifest.json')), true)
  assert.equal(existsSync(join(root, '.story-system', 'MASTER_SETTING.json')), true)
  assert.equal(existsSync(join(root, '.story-system', 'chapters', 'chapter_001.json')), true)

  const state = JSON.parse(await readFile(join(root, '.webnovel', 'state.json'), 'utf8'))
  assert.equal(state.project_info.title, basename(root))
  assert.equal(state.progress.current_chapter, 2)
  assert.equal(state.legacy_import.original_layout_preserved, true)
  assert.equal(state.legacy_import.backup_path, initialized.backup_path)
  assert.equal(state.plot_threads.foreshadowing.length, 1)
  assert.deepEqual(state.plot_threads.foreshadowing[0], {
    source_id: 'F001', content: '神秘信件', status: '已埋', tier: '核心',
    planted_chapter: 1, target_chapter: 8, source: '追踪/伏笔.md',
  })

  const database = new DatabaseSync(join(root, '.webnovel', 'index.db'), { readOnly: true })
  try {
    assert.equal((database.prepare('SELECT COUNT(*) AS count FROM chapters').get() as { count: number }).count, 2)
    assert.equal((database.prepare('SELECT COUNT(*) AS count FROM entities').get() as { count: number }).count, 0)
    const chapters = database.prepare('SELECT chapter,title,location FROM chapters ORDER BY chapter').all().map(row => ({ ...row }))
    assert.deepEqual(chapters, [
      { chapter: 1, title: '开端', location: '正文/第001章_开端.md' },
      { chapter: 2, title: '转折', location: '正文/第002章_转折.md' },
    ])
  } finally { database.close() }
})
