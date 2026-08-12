import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { resolveProjectRoot } from './project-root.js'

test('resolves a project from an explicit workspace with one child', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'webnovel-ts-'))
  const project = join(workspace, 'book')
  await mkdir(join(project, '.webnovel'), { recursive: true })
  await writeFile(join(project, '.webnovel', 'state.json'), '{}')
  assert.equal(await resolveProjectRoot(workspace), project)
})
