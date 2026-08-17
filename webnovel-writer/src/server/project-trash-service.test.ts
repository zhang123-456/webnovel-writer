import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { listTrashedProjects, purgeTrashedProject, restoreTrashedProject, trashProject } from './project-trash-service.js'

async function fixture() {
  const workspace = await mkdtemp(join(tmpdir(), 'webnovel-trash-'))
  const active = join(workspace, 'active'), target = join(workspace, 'target')
  for (const [root, title] of [[active, 'Active'], [target, 'Target']] as const) {
    await mkdir(join(root, '.webnovel'), { recursive: true })
    await writeFile(join(root, '.webnovel', 'state.json'), JSON.stringify({ project_info: { title }, progress: { current_chapter: 8, total_words: 12345 } }))
    await writeFile(join(root, '正文.md'), '正文内容')
  }
  return { workspace, active, target }
}

test('moves a novel to trash intact and restores it to its original directory', async () => {
  const { workspace, active, target } = await fixture()
  const trashed = await trashProject(workspace, target, active)
  assert.equal(existsSync(target), false)
  const listed = await listTrashedProjects(workspace)
  assert.equal(listed.length, 1)
  assert.equal(listed[0]?.title, 'Target')
  const restored = await restoreTrashedProject(workspace, trashed.id)
  assert.equal(restored.restored_root, target)
  assert.equal(existsSync(join(target, '正文.md')), true)
  assert.equal((await listTrashedProjects(workspace)).length, 0)
})

test('protects the active novel and requires its title before permanent deletion', async () => {
  const { workspace, active, target } = await fixture()
  await assert.rejects(() => trashProject(workspace, active, active), /正在运行/)
  const trashed = await trashProject(workspace, target, active)
  await assert.rejects(() => purgeTrashedProject(workspace, trashed.id, 'wrong'), /完整小说名称/)
  await purgeTrashedProject(workspace, trashed.id, 'Target')
  assert.equal((await listTrashedProjects(workspace)).length, 0)
})
