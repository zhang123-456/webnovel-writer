import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { buildStagedProjectDossier, promoteStagedProject, stageUploadedProject } from './legacy-project-upload-service.js'

test('restores browser-uploaded Markdown into a temporary project and samples only minimal content', async () => {
  const uploadRoot = await mkdtemp(join(tmpdir(), 'webnovel-project-upload-'))
  const workspace = await mkdtemp(join(tmpdir(), 'webnovel-project-workspace-'))
  const uploadId = '11111111-1111-4111-8111-111111111111'
  const uploadDirectory = join(uploadRoot, uploadId)
  await mkdir(uploadDirectory, { recursive: true })
  const files = [
    { name: '大纲.md', relative_path: '测试旧项目/大纲/大纲.md', content: `# 总纲\n${'纲'.repeat(2_000)}` },
    { name: '第001章.md', relative_path: '测试旧项目/正文/第001章.md', content: `# 第一章\n${'正文'.repeat(2_000)}` },
    { name: '第002章.md', relative_path: '测试旧项目/正文/第002章.md', content: `# 第二章\n${'不能被Agent读取'.repeat(2_000)}` },
    { name: '主角.md', relative_path: '测试旧项目/设定/角色/主角.md', content: '# 主角\n测试角色' },
  ]
  const manifest = { files: [] as Array<Record<string, unknown>> }
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index]!
    const bytes = Buffer.from(file.content, 'utf8')
    await writeFile(join(uploadDirectory, `${String(index).padStart(5, '0')}.bin`), bytes)
    manifest.files.push({ index, total: files.length, name: file.name, relative_path: file.relative_path, size: bytes.length, data_path: '' })
  }
  await writeFile(join(uploadDirectory, 'manifest.json'), JSON.stringify(manifest), 'utf8')

  const staged = await stageUploadedProject(uploadRoot, uploadId, { ignoredFileCount: 2, systemMarkers: ['测试旧项目/.webnovel/state.json'] })
  assert.equal(staged.metadata.root_name, '测试旧项目')
  assert.equal(staged.metadata.file_count, 4)
  assert.equal(staged.metadata.ignored_file_count, 2)
  assert.equal(existsSync(join(staged.metadata.staged_root, '正文', '第002章.md')), true)
  assert.equal(existsSync(join(workspace, '测试旧项目')), false)
  assert.equal(staged.excerpts.length, 2)
  assert.equal(staged.excerpts.every(item => item.content.length <= 800), true)
  assert.equal(staged.excerpts.some(item => item.path.endsWith('第002章.md')), false)

  const dossier = await buildStagedProjectDossier(uploadRoot, uploadId)
  assert.equal(dossier.deterministic_report.legacy_documents.manuscripts, 2)
  assert.equal(dossier.deterministic_report.legacy_documents.outlines, 1)
  assert.equal(await readFile(join(dossier.metadata.staged_root, '设定', '角色', '主角.md'), 'utf8'), '# 主角\n测试角色')

  const promoted = await promoteStagedProject(uploadRoot, uploadId, workspace, true)
  assert.equal(promoted.valid_project, true)
  assert.equal(existsSync(join(workspace, '测试旧项目', '.webnovel', 'state.json')), true)
  assert.equal(existsSync(join(workspace, '测试旧项目', '正文', '第002章.md')), true)
})
