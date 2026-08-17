import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { WriterStore } from '../../server/writer-store.js'
import { createWebnovelDomainTools } from './index.js'

type TestTool = { name: string; execute: (id: string, params: any) => Promise<any> }

test('project file tools stay inside the novel and keep chapter locations synchronized', async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'webnovel-file-tools-'))
  await mkdir(join(projectRoot, '.webnovel'))
  await mkdir(join(projectRoot, '正文'))
  await writeFile(join(projectRoot, '正文', '第0021章.md'), '第21章 旧标题\n\n旧正文\n')
  const index = new DatabaseSync(join(projectRoot, '.webnovel', 'index.db'))
  index.exec('CREATE TABLE chapters(chapter INTEGER PRIMARY KEY,title TEXT,location TEXT)')
  index.prepare('INSERT INTO chapters VALUES(?,?,?)').run(21, '旧标题', join(projectRoot, '正文', '第0021章.md'))
  index.close()
  const writer = new WriterStore(join(projectRoot, '.webnovel', 'writer.db'))
  const originalDraft = writer.saveDraft(projectRoot, 21, '第21章 旧标题\n\n旧正文\n', 0)
  writer.saveReview(projectRoot, 21, { summary: '标题修改前已审查' }, originalDraft.revision)
  const tools = createWebnovelDomainTools({ projectRoot, sessionId: 'test-session', writer, onApproval: async approval => approval }) as TestTool[]
  const find = (name: string) => tools.find(tool => tool.name === name)!

  const readResult = await find('story_file_read').execute('read', { path: '正文/第0021章.md' })
  assert.match(readResult.content[0].text, /旧正文/)
  await find('story_file_write').execute('write-title', { path: '正文/第0021章.md', content: '第21章 新任务：离别开出花\n\n旧正文\n' })
  const synchronizedDraft = writer.draft(projectRoot, 21)
  assert.match(synchronizedDraft.content, /新任务：离别开出花/)
  assert.equal(synchronizedDraft.reviewed_sha256, synchronizedDraft.sha256)
  await find('story_file_write').execute('write', { path: '设定/补充.md', content: '新增设定' })
  assert.equal(await readFile(join(projectRoot, '设定', '补充.md'), 'utf8'), '新增设定')
  await find('story_file_rename').execute('rename', { source: '正文/第0021章.md', target: '正文/第021章_新任务：离别开出花.md' })
  assert.equal(existsSync(join(projectRoot, '正文', '第0021章.md')), false)
  assert.equal(existsSync(join(projectRoot, '正文', '第021章_新任务：离别开出花.md')), true)
  const verify = new DatabaseSync(join(projectRoot, '.webnovel', 'index.db'), { readOnly: true })
  const indexed = verify.prepare('SELECT title,location FROM chapters WHERE chapter=21').get() as { title: string; location: string }
  assert.equal(indexed.location, '正文/第021章_新任务：离别开出花.md')
  assert.equal(indexed.title, '新任务：离别开出花')
  verify.close()
  await assert.rejects(() => find('story_file_read').execute('escape', { path: '../outside.md' }), /禁止访问|越界/)
  writer.close()
})
