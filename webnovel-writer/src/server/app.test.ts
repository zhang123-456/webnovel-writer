import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { FakeAgentBackend } from '../agent/testing/fake-agent-backend.js'
import { createApp } from './app.js'
import type { SecretName, SecretStore } from './secret-store.js'

class MemorySecretStore implements SecretStore {
  values = new Map<SecretName, string>()
  async get(name: SecretName): Promise<string> { return this.values.get(name) || '' }
  async set(name: SecretName, value: string): Promise<void> { this.values.set(name, value) }
}

test('serves project state and SQLite chapters from TypeScript runtime', async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'webnovel-server-'))
  const dataDir = join(projectRoot, '.webnovel')
  await mkdir(dataDir)
  await mkdir(join(projectRoot, '正文'))
  await writeFile(join(projectRoot, '正文', '第10章.md'), '10')
  await writeFile(join(projectRoot, '正文', '第2章.md'), '2')
  await writeFile(join(projectRoot, '正文', '第001章.md'), '1')
  await writeFile(join(dataDir, 'state.json'), JSON.stringify({ title: 'TS test' }))
  const db = new DatabaseSync(join(dataDir, 'index.db'))
  db.exec('CREATE TABLE chapters(chapter INTEGER, title TEXT); INSERT INTO chapters VALUES(1, \'Start\')')
  db.close()
  const app = await createApp({ projectRoot, staticDir: join(projectRoot, 'missing'), writer: false })
  const project = await app.inject({ method: 'GET', url: '/api/project/info' })
  assert.equal(project.statusCode, 200)
  assert.equal(project.json().title, 'TS test')
  const chapters = await app.inject({ method: 'GET', url: '/api/chapters' })
  assert.deepEqual(chapters.json(), [{ chapter: 1, title: 'Start' }])
  const files = await app.inject({ method: 'GET', url: '/api/files/tree' })
  const manuscriptDirectory = files.json().items.find((item: { name: string }) => item.name === '正文')
  assert.deepEqual(manuscriptDirectory.children.map((item: { name: string }) => item.name), ['第001章.md', '第2章.md', '第10章.md'])
  const health = await app.inject({ method: 'GET', url: '/api/health' })
  assert.equal(health.statusCode, 200)
  assert.deepEqual(health.json().services, {
    dashboard: 'up', writer_api: 'disabled', agent_sessions: 'disabled', agent_events: 'disabled', sse: 'up', file_watcher: 'up',
  })
  const writerCapabilities = await app.inject({ method: 'GET', url: '/api/writer/capabilities' })
  assert.equal(writerCapabilities.statusCode, 404)
  assert.equal(existsSync(join(dataDir, 'writer.db')), false)
  await app.close()
})

test('allows failed Agent workflow records to be cleaned up', async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'webnovel-failed-workflow-'))
  await mkdir(join(projectRoot, '.webnovel'), { recursive: true })
  await writeFile(join(projectRoot, '.webnovel', 'state.json'), JSON.stringify({ title: 'Failed workflow cleanup' }))
  const app = await createApp({ projectRoot, staticDir: join(projectRoot, 'missing'), writer: true, agentBackend: new FakeAgentBackend(), secretStore: new MemorySecretStore() })
  try {
    const capabilities = await app.inject({ method: 'GET', url: '/api/writer/capabilities' })
    const headers = { 'x-csrf-token': capabilities.json().csrf_token as string }
    const started = await app.inject({ method: 'POST', url: '/api/writer/workflows', headers, payload: { type: 'unsupported_test_workflow' } })
    let workflow = started.json()
    for (let attempt = 0; attempt < 40 && ['queued', 'running'].includes(workflow.status); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
      workflow = (await app.inject({ method: 'GET', url: `/api/writer/workflows/${workflow.id}` })).json()
    }
    assert.equal(workflow.status, 'failed')
    const removed = await app.inject({ method: 'DELETE', url: `/api/writer/workflows/${workflow.id}`, headers })
    assert.equal(removed.statusCode, 200)
    assert.equal(removed.json().status, 'failed')
    assert.equal((await app.inject({ method: 'GET', url: `/api/writer/workflows/${workflow.id}` })).statusCode, 404)

    const completedStart = await app.inject({ method: 'POST', url: '/api/writer/workflows', headers, payload: { type: 'write', chapter: 1, execution_mode: 'agent' } })
    let completed = completedStart.json()
    for (let attempt = 0; attempt < 40 && ['queued', 'running'].includes(completed.status); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
      completed = (await app.inject({ method: 'GET', url: `/api/writer/workflows/${completed.id}` })).json()
    }
    assert.equal(completed.status, 'completed')
    const completedRemoved = await app.inject({ method: 'DELETE', url: `/api/writer/workflows/${completed.id}`, headers })
    assert.equal(completedRemoved.statusCode, 200)
    assert.equal(completedRemoved.json().status, 'completed')
  } finally { await app.close() }
})

test('activates a selected novel through the unified runtime switch callback', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'webnovel-project-switch-'))
  const currentRoot = join(workspace, 'current'), targetRoot = join(workspace, 'target')
  for (const [root, title] of [[currentRoot, 'Current'], [targetRoot, 'Target']] as const) {
    await mkdir(join(root, '.webnovel'), { recursive: true })
    await writeFile(join(root, '.webnovel', 'state.json'), JSON.stringify({ project_info: { title }, progress: {} }))
  }
  let switchedTo = ''
  const app = await createApp({
    projectRoot: currentRoot, staticDir: join(workspace, 'missing'), writer: true,
    agentBackend: new FakeAgentBackend(), secretStore: new MemorySecretStore(),
    switchProject: async root => { switchedTo = root },
  })
  try {
    const capabilities = await app.inject({ method: 'GET', url: '/api/writer/capabilities' })
    const response = await app.inject({
      method: 'POST', url: '/api/writer/projects/activate', headers: { 'x-csrf-token': capabilities.json().csrf_token },
      payload: { project_root: targetRoot },
    })
    assert.equal(response.statusCode, 200)
    assert.equal(response.json().switching, true)
    assert.equal(switchedTo, targetRoot)
  } finally { await app.close() }
})

test('shares Embedding and Rerank settings across novels in one workspace', async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'webnovel-shared-rag-'))
  const firstRoot = join(workspaceRoot, 'first'), secondRoot = join(workspaceRoot, 'second')
  for (const root of [firstRoot, secondRoot]) {
    await mkdir(join(root, '.webnovel'), { recursive: true })
    await writeFile(join(root, '.webnovel', 'state.json'), JSON.stringify({ project_info: { title: root === firstRoot ? 'First' : 'Second' } }))
  }
  const firstApp = await createApp({ projectRoot: firstRoot, workspaceRoot, staticDir: join(workspaceRoot, 'missing'), writer: true, agentBackend: new FakeAgentBackend(), secretStore: new MemorySecretStore() })
  const capabilities = await firstApp.inject({ method: 'GET', url: '/api/writer/capabilities' })
  const saved = await firstApp.inject({
    method: 'PUT', url: '/api/writer/settings', headers: { 'x-csrf-token': capabilities.json().csrf_token },
    payload: {
      embedding_provider: 'custom', embedding_base_url: 'https://embedding.shared.test/v1', embedding_model: 'shared-embed', embedding_model_priority: ['shared-embed', 'backup-embed'],
      rerank_provider: 'custom', rerank_base_url: 'https://rerank.shared.test/v1', rerank_model: 'shared-rerank', rerank_model_priority: ['shared-rerank'], rerank_uses_embedding_key: true,
    },
  })
  assert.equal(saved.json().rag_settings_scope, 'workspace')
  await firstApp.close()

  const secondApp = await createApp({ projectRoot: secondRoot, workspaceRoot, staticDir: join(workspaceRoot, 'missing'), writer: true, agentBackend: new FakeAgentBackend(), secretStore: new MemorySecretStore() })
  try {
    const settings = (await secondApp.inject({ method: 'GET', url: '/api/writer/settings' })).json()
    assert.equal(settings.embedding_model, 'shared-embed')
    assert.deepEqual(settings.embedding_model_priority, ['shared-embed', 'backup-embed'])
    assert.equal(settings.rerank_model, 'shared-rerank')
    assert.equal(settings.rerank_uses_embedding_key, true)
    assert.equal(existsSync(join(workspaceRoot, '.webnovel-shared', 'rag-settings.json')), true)
    const database = new DatabaseSync(join(secondRoot, '.webnovel', 'writer.db'), { readOnly: true })
    assert.equal(database.prepare("SELECT value FROM settings WHERE key='embedding_model'").get(), undefined)
    database.close()
  } finally { await secondApp.close() }
})

test('moves only inactive novels through trash, restore and confirmed permanent deletion', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'webnovel-project-trash-api-'))
  const currentRoot = join(workspace, 'current'), targetRoot = join(workspace, 'target')
  for (const [root, title] of [[currentRoot, 'Current'], [targetRoot, 'Target']] as const) {
    await mkdir(join(root, '.webnovel'), { recursive: true })
    await writeFile(join(root, '.webnovel', 'state.json'), JSON.stringify({ project_info: { title }, progress: {} }))
    await writeFile(join(root, '正文.md'), `${title} content`)
  }
  const app = await createApp({ projectRoot: currentRoot, staticDir: join(workspace, 'missing'), writer: true, agentBackend: new FakeAgentBackend(), secretStore: new MemorySecretStore() })
  try {
    const capabilities = await app.inject({ method: 'GET', url: '/api/writer/capabilities' })
    const headers = { 'x-csrf-token': capabilities.json().csrf_token as string }
    const activeDelete = await app.inject({ method: 'POST', url: '/api/writer/projects/trash', headers, payload: { project_root: currentRoot } })
    assert.equal(activeDelete.statusCode, 409)

    const moved = await app.inject({ method: 'POST', url: '/api/writer/projects/trash', headers, payload: { project_root: targetRoot } })
    assert.equal(moved.statusCode, 200)
    assert.equal(moved.json().backed_up, true)
    assert.equal(existsSync(targetRoot), false)
    const trashId = moved.json().id as string

    const restored = await app.inject({ method: 'POST', url: `/api/writer/projects/trash/${trashId}/restore`, headers, payload: {} })
    assert.equal(restored.statusCode, 200)
    assert.equal(existsSync(join(targetRoot, '正文.md')), true)

    const movedAgain = await app.inject({ method: 'POST', url: '/api/writer/projects/trash', headers, payload: { project_root: targetRoot } })
    const secondId = movedAgain.json().id as string
    const rejected = await app.inject({ method: 'POST', url: `/api/writer/projects/trash/${secondId}/purge`, headers, payload: { confirmation: 'wrong' } })
    assert.equal(rejected.statusCode, 400)
    const purged = await app.inject({ method: 'POST', url: `/api/writer/projects/trash/${secondId}/purge`, headers, payload: { confirmation: 'Target' } })
    assert.equal(purged.statusCode, 200)
    assert.equal(purged.json().permanently_deleted, true)
  } finally { await app.close() }
})

test('stops chapter generation and requests outline discussion when the chapter outline is missing', async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'webnovel-outline-gate-'))
  await mkdir(join(projectRoot, '.webnovel'), { recursive: true })
  await writeFile(join(projectRoot, '.webnovel', 'state.json'), JSON.stringify({ project_info: { title: 'Outline gate' }, progress: {} }))
  const app = await createApp({ projectRoot, staticDir: join(projectRoot, 'missing'), writer: true, agentBackend: new FakeAgentBackend(), secretStore: new MemorySecretStore() })
  try {
    const capabilities = await app.inject({ method: 'GET', url: '/api/writer/capabilities' })
    const started = await app.inject({
      method: 'POST', url: '/api/writer/workflows', headers: { 'x-csrf-token': capabilities.json().csrf_token },
      payload: { type: 'write', execution_mode: 'agent', chapter: 1, instruction: '生成第1章正文' },
    })
    let workflow = started.json()
    for (let attempt = 0; attempt < 20 && ['queued', 'running'].includes(workflow.status); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
      workflow = (await app.inject({ method: 'GET', url: `/api/writer/workflows/${started.json().id}` })).json()
    }
    assert.equal(workflow.status, 'completed')
    assert.equal(workflow.stage, 'chapter_outline_required')
    assert.equal(workflow.progress, 100)
    assert.equal(workflow.result.generation_stopped, true)
    assert.equal(workflow.result.required_outline_path, '大纲/细纲_第001章.md')
    const untouchedDraft = (await app.inject({ method: 'GET', url: '/api/writer/drafts/1' })).json()
    assert.equal(untouchedDraft.content, '')
    assert.equal(untouchedDraft.revision, 0)
    assert.equal(untouchedDraft.has_outline, false)
    await mkdir(join(projectRoot, '大纲'), { recursive: true })
    await writeFile(join(projectRoot, '大纲', '细纲_第001章.md'), '# 第1章细纲\n\n- 本章目标：推进核心冲突')
    const outlinedDraft = (await app.inject({ method: 'GET', url: '/api/writer/drafts/1' })).json()
    assert.equal(outlinedDraft.has_outline, true)

    await app.inject({ method: 'PUT', url: '/api/writer/drafts/1', headers: { 'x-csrf-token': capabilities.json().csrf_token }, payload: { content: '第一章正文', base_revision: 0 } })
    await writeFile(join(projectRoot, '大纲', '细纲_第003章.md'), '# 第3章细纲\n\n- 本章目标：不应跳章生成')
    const skipped = await app.inject({
      method: 'POST', url: '/api/writer/workflows', headers: { 'x-csrf-token': capabilities.json().csrf_token },
      payload: { type: 'write', execution_mode: 'agent', chapter: 3, instruction: '跳过第2章直接生成第3章' },
    })
    let skippedWorkflow = skipped.json()
    for (let attempt = 0; attempt < 20 && ['queued', 'running'].includes(skippedWorkflow.status); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
      skippedWorkflow = (await app.inject({ method: 'GET', url: `/api/writer/workflows/${skipped.json().id}` })).json()
    }
    assert.equal(skippedWorkflow.stage, 'chapter_sequence_required')
    assert.equal(skippedWorkflow.result.latest_written_chapter, 1)
    assert.equal(skippedWorkflow.result.required_chapter, 2)
    assert.match(skippedWorkflow.result.reason, /不能跳到第 3 章/)
    const skippedDraft = (await app.inject({ method: 'GET', url: '/api/writer/drafts/3' })).json()
    assert.equal(skippedDraft.revision, 0)
    assert.equal(skippedDraft.next_writable_chapter, 2)
  } finally { await app.close() }
})

test('backs up and deletes chapter content after direct author confirmation', async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'webnovel-chapter-delete-'))
  await mkdir(join(projectRoot, '.webnovel'), { recursive: true })
  await writeFile(join(projectRoot, '.webnovel', 'state.json'), JSON.stringify({ project_info: { title: 'Delete review' }, progress: {} }))
  const app = await createApp({ projectRoot, staticDir: join(projectRoot, 'missing'), writer: true, agentBackend: new FakeAgentBackend(), secretStore: new MemorySecretStore() })
  try {
    const capabilities = await app.inject({ method: 'GET', url: '/api/writer/capabilities' })
    const headers = { 'x-csrf-token': capabilities.json().csrf_token as string }
    await app.inject({ method: 'PUT', url: '/api/writer/drafts/4', headers, payload: { content: '待删除的第四章测试正文', base_revision: 0 } })
    const deleted = await app.inject({ method: 'DELETE', url: '/api/writer/drafts/4', headers })
    assert.equal(deleted.statusCode, 200)
    assert.equal(existsSync(join(projectRoot, deleted.json().backup_path, 'chapter-backup.json')), true)
    assert.equal((await app.inject({ method: 'GET', url: '/api/writer/drafts/4' })).json().content, '')
  } finally { await app.close() }
})

test('lists every manuscript chapter and opens published text as an editable draft', async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'webnovel-chapter-editor-'))
  const dataDir = join(projectRoot, '.webnovel')
  await mkdir(dataDir)
  await mkdir(join(projectRoot, '正文'))
  await writeFile(join(dataDir, 'state.json'), JSON.stringify({ title: '章节编辑测试' }))
  await writeFile(join(projectRoot, '正文', '第0003章-旧正文.md'), '# 第3章 旧正文\n\n这是已经发布的第三章。\n')
  const db = new DatabaseSync(join(dataDir, 'index.db'))
  db.exec("CREATE TABLE chapters(chapter INTEGER PRIMARY KEY,title TEXT,location TEXT,word_count INTEGER,summary TEXT); INSERT INTO chapters VALUES(3,'旧正文','正文/第0003章-旧正文.md',10,'测试摘要')")
  db.close()
  const app = await createApp({ projectRoot, staticDir: join(projectRoot, 'missing'), writer: true, agentBackend: new FakeAgentBackend(), secretStore: new MemorySecretStore() })
  try {
    const capabilities = await app.inject({ method: 'GET', url: '/api/writer/capabilities' })
    const csrf = capabilities.json().csrf_token as string
    const chapters = await app.inject({ method: 'GET', url: '/api/writer/chapters' })
    assert.equal(chapters.statusCode, 200)
    assert.equal(chapters.json()[0].chapter, 3)
    assert.equal(chapters.json()[0].has_draft, undefined)
    assert.equal(chapters.json()[0].has_unfinalized_draft, false)

    const published = await app.inject({ method: 'GET', url: '/api/writer/drafts/3' })
    assert.equal(published.statusCode, 200)
    assert.equal(published.json().source, 'manuscript')
    assert.match(published.json().content, /已经发布的第三章/)
    assert.equal(published.json().revision, 0)

    const saved = await app.inject({ method: 'PUT', url: '/api/writer/drafts/3', headers: { 'x-csrf-token': csrf }, payload: { content: '编辑后的第三章', base_revision: 0 } })
    assert.equal(saved.statusCode, 200)
    assert.equal(saved.json().revision, 1)
    const refreshed = await app.inject({ method: 'GET', url: '/api/writer/chapters' })
    assert.equal(refreshed.json()[0].has_draft, true)
    assert.equal(refreshed.json()[0].has_manuscript, true)
    assert.equal(refreshed.json()[0].has_unfinalized_draft, true)
    const unreviewedPreview = await app.inject({ method: 'GET', url: '/api/writer/drafts/3/finalize-preview' })
    assert.equal(unreviewedPreview.statusCode, 200)
    assert.equal(unreviewedPreview.json().review_current, false)

    const projectFile = await app.inject({ method: 'GET', url: '/api/files/read?path=%E6%AD%A3%E6%96%87%2F%E7%AC%AC0003%E7%AB%A0-%E6%97%A7%E6%AD%A3%E6%96%87.md' })
    assert.equal(projectFile.statusCode, 200)
    const fileSaved = await app.inject({
      method: 'PUT', url: '/api/writer/files', headers: { 'x-csrf-token': csrf },
      payload: { path: '正文/第0003章-旧正文.md', content: '# 第3章 新正文\n\n通用工作台保存。\n', base_hash: projectFile.json().content_hash },
    })
    assert.equal(fileSaved.statusCode, 200)
    assert.equal((await readFile(join(projectRoot, '正文', '第0003章-旧正文.md'), 'utf8')).includes('通用工作台保存'), true)
    const staleSave = await app.inject({
      method: 'PUT', url: '/api/writer/files', headers: { 'x-csrf-token': csrf },
      payload: { path: '正文/第0003章-旧正文.md', content: '覆盖', base_hash: projectFile.json().content_hash },
    })
    assert.equal(staleSave.statusCode, 409)
    const protectedSave = await app.inject({
      method: 'PUT', url: '/api/writer/files', headers: { 'x-csrf-token': csrf },
      payload: { path: '.webnovel/state.json', content: '{}', base_hash: '' },
    })
    assert.equal(protectedSave.statusCode, 403)
    const environmentBefore = await app.inject({ method: 'GET', url: '/api/env-status' })
    assert.equal(environmentBefore.json().vector_db.exists, false)
    assert.match(environmentBefore.json().vector_db.path, /\.webnovel\/vectors\.db$/)
    const vectorRepair = await app.inject({ method: 'POST', url: '/api/system/vector-db/repair', headers: { 'x-csrf-token': csrf }, payload: {} })
    assert.equal(vectorRepair.statusCode, 200)
    assert.equal(vectorRepair.json().vector_db.valid, true)
    const vectorDatabase = new DatabaseSync(join(dataDir, 'vectors.db'), { readOnly: true })
    assert.equal((vectorDatabase.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name IN ('vectors','bm25_index','doc_stats','rag_schema_meta')").get() as { count: number }).count, 4)
    vectorDatabase.close()
    const ragSearch = await app.inject({ method: 'POST', url: '/api/system/rag/search', headers: { 'x-csrf-token': csrf }, payload: { query: '测试正文' } })
    assert.equal(ragSearch.statusCode, 200)
    assert.equal(ragSearch.json().mode, 'lexical_fallback')
    assert.match(ragSearch.json().degraded_reason, /向量库为空/)
    const processLogs = await app.inject({ method: 'GET', url: '/api/system/rag-process-logs' })
    assert.equal(processLogs.json().runtime_logs.some((item: { phase: string }) => item.phase === 'query_received'), true)
  } finally { await app.close() }
})

test('stores DeepSeek key outside SQLite, updates agent auth and tests configured models', async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'webnovel-deepseek-'))
  const dataDir = join(projectRoot, '.webnovel')
  await mkdir(dataDir)
  await mkdir(join(projectRoot, '.story-system'))
  await mkdir(join(projectRoot, '大纲'))
  await writeFile(join(projectRoot, '大纲', '细纲_第001章.md'), '# 第1章细纲\n推进测试剧情。')
  await writeFile(join(projectRoot, '大纲', '细纲_第002章.md'), '# 第2章细纲\n由 Pi Agent 推进测试剧情。')
  await writeFile(join(dataDir, 'state.json'), JSON.stringify({ title: 'DeepSeek test' }))
  const secrets = new MemorySecretStore()
  const backend = new FakeAgentBackend()
  let discussionAttempts = 0
  const app = await createApp({
    projectRoot,
    staticDir: join(projectRoot, 'missing'),
    writer: true,
    agentBackend: backend,
    secretStore: secrets,
    fetchImpl: async (input, init) => {
      const url = String(input)
      if (url.endsWith('/embeddings')) return new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }] }), { status: 200 })
      if (url.endsWith('/rerank')) return new Response(JSON.stringify({ results: [{ index: 0, relevance_score: 0.9 }] }), { status: 200 })
      if (url.endsWith('/chat/completions')) {
        const request = JSON.parse(String(init?.body || '{}')) as { messages?: Array<{ content?: string }> }
        const marker = request.messages?.[0]?.content || ''
        let content = '测试回复'
        if (marker.includes('WEBNOVEL_INIT_DISCUSSION')) {
          discussionAttempts += 1
          content = discussionAttempts === 1 ? '' : JSON.stringify({
            reply: '先确认主角最大的欲望。', patch: { one_liner: '档案员从旧录音中听见未来' },
            missing_fields: ['主角欲望'], sufficiency: { passed: false, reasons: ['主角欲望缺失'] }, summary: '都市悬疑方向',
          })
        }
        if (marker.includes('WEBNOVEL_INIT_CANDIDATES')) {
          const candidate = {
            title: '未来旧录音', genre: '悬疑', target_words: 600000, target_chapters: 200,
            one_liner: '档案员从旧录音中听见未来并阻止灾难', core_conflict: '救人会改写自己的记忆',
            target_reader: '悬疑读者', platform: '测试平台', protagonist_name: '林默', protagonist_desire: '找回妹妹',
            protagonist_flaw: '过度执着', protagonist_structure: '单主角', heroine_config: '无', antagonist_mirror: '反派同样想改写过去但选择牺牲他人',
            golden_finger_type: '异常听觉', golden_finger_name: '回声', golden_finger_cost: '每次使用遗忘一段亲情记忆',
            golden_finger_growth: '逐卷扩大可听时间', world_scale: '单城', power_system_type: '规则异能', factions: '档案局与雾港会',
            social_class: '普通人与知情者', resource_distribution: '旧录音稀缺', anti_trope: '预知未来不能直接改变未来',
            hard_constraints: ['录音只能播放一次', '每次救人都会失去记忆'], core_selling_points: ['记忆换未来', '档案悬疑'], opening_hook: '失踪妹妹的声音出现在明天的录音里',
            score: { novelty: 4, market_fit: 4, writability: 4, cool_point_density: 4, long_term_potential: 4, total: 40 },
          }
          content = JSON.stringify({ candidates: [candidate, { ...candidate, title: '雾港回声' }, { ...candidate, title: '明日档案' }] })
        }
        if (marker.includes('WEBNOVEL_IMPORT_ANALYSIS')) {
          content = JSON.stringify({
            title: '导入测试小说', genre: '玄幻', target_words: 1000, target_chapters: 2,
            one_liner: '少年在山门危机中寻找失踪的师父', core_conflict: '守住山门与追查真相相互冲突',
            target_reader: '玄幻读者', platform: '已出版正文', protagonist_name: '顾川', protagonist_desire: '找到师父',
            protagonist_flaw: '过度独断', protagonist_structure: '单主角', heroine_config: '未明确',
            antagonist_mirror: '对手为了宗门选择牺牲个体', golden_finger_type: '残卷', golden_finger_name: '照影卷',
            golden_finger_cost: '使用后会遗失一段记忆', golden_finger_growth: '随真相逐步解锁', world_scale: '宗门与王朝',
            power_system_type: '灵力修行', factions: '青崖宗与王朝司天监', social_class: '修士与凡人',
            resource_distribution: '灵脉由宗门控制', anti_trope: '力量提升不能绕过代价',
            hard_constraints: ['已发生剧情不可改写', '残卷每次使用必须付出代价'],
            core_selling_points: ['宗门悬疑', '记忆代价'], opening_hook: '师父失踪当夜山门钟声逆响',
          })
        }
        if (marker.includes('WEBNOVEL_REVIEW_REVISE')) content = 'AI 修改后的测试正文，节奏更紧凑，结尾保留悬念。'
        if (marker.includes('WEBNOVEL_CHAPTER_REVIEW')) {
          content = JSON.stringify({ summary: '当前正文结构完整。', issues: [] })
        }
        return new Response(JSON.stringify({ model: 'deepseek-v4-flash', choices: [{ message: { content } }], usage: { prompt_tokens: 12, prompt_cache_hit_tokens: 8, prompt_cache_miss_tokens: 4, completion_tokens: 4 } }), { status: 200 })
      }
      return new Response(JSON.stringify({ data: [{ id: 'deepseek-v4-flash' }, { id: 'deepseek-v4-pro' }] }), { status: 200 })
    },
  })
  try {
    const capabilities = await app.inject({ method: 'GET', url: '/api/writer/capabilities' })
    const csrf = capabilities.json().csrf_token as string
    const saved = await app.inject({
      method: 'PUT', url: '/api/writer/settings', headers: { 'x-csrf-token': csrf },
      payload: {
        base_url: 'https://api.deepseek.com', fast_model: 'deepseek-v4-flash', deep_model: 'deepseek-v4-pro', deep_model_thinking_enabled: false, api_key: 'sk-secret',
        embedding_provider: 'siliconflow', embedding_base_url: 'https://api.siliconflow.cn/v1', embedding_model: 'BAAI/bge-m3', embedding_api_key: 'embed-secret',
        rerank_provider: 'siliconflow', rerank_base_url: 'https://api.siliconflow.cn/v1', rerank_model: 'BAAI/bge-reranker-v2-m3', rerank_api_key: 'rerank-secret',
      },
    })
    assert.equal(saved.statusCode, 200)
    assert.equal(saved.json().api_key_present, true)
    assert.equal(saved.json().deep_model_thinking_enabled, false)
    assert.equal('api_key' in saved.json(), false)
    assert.equal(secrets.values.get('deepseek'), 'sk-secret')
    assert.equal(backend.apiKeys.get('deepseek'), 'sk-secret')

    const manualStyle = await app.inject({
      method: 'PUT', url: '/api/writer/style-profile', headers: { 'x-csrf-token': csrf },
      payload: { name: '手动文风', narrative_voice: '第一人称', custom_rules: '避免旁白解释' },
    })
    assert.equal(manualStyle.statusCode, 200)
    assert.equal(manualStyle.json().name, '手动文风')
    assert.equal((await app.inject({ method: 'GET', url: '/api/writer/style-profile' })).json().custom_rules, '避免旁白解释')

    const styleLearning = await app.inject({
      method: 'POST', url: '/api/writer/workflows', headers: { 'x-csrf-token': csrf },
      payload: { type: 'style_learn', execution_mode: 'agent', payload: { sample: '这是一段用于学习文风的测试正文。'.repeat(10), source_label: '测试样本' } },
    })
    let styleWorkflow = styleLearning.json()
    for (let attempt = 0; attempt < 30 && ['queued', 'running'].includes(styleWorkflow.status); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
      styleWorkflow = (await app.inject({ method: 'GET', url: `/api/writer/workflows/${styleLearning.json().id}` })).json()
    }
    assert.equal(styleWorkflow.status, 'completed')
    assert.equal(styleWorkflow.result.profile.name, '测试学习文风')
    assert.equal((await app.inject({ method: 'GET', url: '/api/writer/style-profile' })).json().learned_from, '测试样本')

    const tested = await app.inject({ method: 'POST', url: '/api/writer/settings/test', headers: { 'x-csrf-token': csrf }, payload: {} })
    assert.equal(tested.statusCode, 200)
    assert.equal(tested.json().ok, true)

    const testedEmbedding = await app.inject({ method: 'POST', url: '/api/writer/settings/rag/test', headers: { 'x-csrf-token': csrf }, payload: { target: 'embedding' } })
    assert.equal(testedEmbedding.statusCode, 200)
    assert.equal(testedEmbedding.json().dimensions, 3)
    const testedRerank = await app.inject({ method: 'POST', url: '/api/writer/settings/rag/test', headers: { 'x-csrf-token': csrf }, payload: { target: 'rerank' } })
    assert.equal(testedRerank.statusCode, 200)
    assert.equal(testedRerank.json().results, 1)
    const ragLogs = await app.inject({ method: 'GET', url: '/api/system/rag-process-logs' })
    assert.equal(ragLogs.statusCode, 200)
    assert.equal(ragLogs.json().runtime_logs.length, 2)
    assert.deepEqual(ragLogs.json().runtime_logs.map((item: { target: string }) => item.target).sort(), ['embedding', 'rerank'])
    const memoryProcesses = await app.inject({ method: 'GET', url: '/api/system/memory-processes' })
    assert.equal(memoryProcesses.statusCode, 200)
    assert.equal(Array.isArray(memoryProcesses.json().items), true)

    const createdWorkflow = await app.inject({
      method: 'POST', url: '/api/writer/workflows', headers: { 'x-csrf-token': csrf },
      payload: { type: 'chat', chapter: 3, instruction: '恢复测试', payload: { history: [] } },
    })
    assert.equal(createdWorkflow.statusCode, 200)
    const restoredWorkflow = await app.inject({ method: 'GET', url: `/api/writer/workflows/${createdWorkflow.json().id}` })
    assert.equal(restoredWorkflow.statusCode, 200)
    assert.equal(restoredWorkflow.json().request.instruction, '恢复测试')
    let finishedWorkflow = restoredWorkflow.json()
    for (let attempt = 0; attempt < 20 && ['queued', 'running'].includes(finishedWorkflow.status); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
      finishedWorkflow = (await app.inject({ method: 'GET', url: `/api/writer/workflows/${createdWorkflow.json().id}` })).json()
    }
    assert.equal(finishedWorkflow.status, 'completed')
    assert.equal(typeof finishedWorkflow.result.reply, 'string')
    const createdDraft = await app.inject({
      method: 'POST', url: '/api/writer/workflows', headers: { 'x-csrf-token': csrf },
      payload: { type: 'write', chapter: 1, instruction: '生成测试正文' },
    })
    let draftWorkflow = createdDraft.json()
    for (let attempt = 0; attempt < 20 && ['queued', 'running'].includes(draftWorkflow.status); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
      draftWorkflow = (await app.inject({ method: 'GET', url: `/api/writer/workflows/${createdDraft.json().id}` })).json()
    }
    assert.equal(draftWorkflow.status, 'completed')
    assert.equal(draftWorkflow.progress, 100)
    const generatedDraft = await app.inject({ method: 'GET', url: '/api/writer/drafts/1' })
    assert.equal(generatedDraft.json().content, '测试回复')
    assert.equal(generatedDraft.json().revision, 1)
    const usage = await app.inject({ method: 'GET', url: '/api/writer/usage' })
    assert.equal(usage.statusCode, 200)
    assert.equal(usage.json().recent.length >= 2, true)
    assert.equal(usage.json().total_hit_tokens > 0, true)
    assert.equal(usage.json().recent_median_hit_rate > 0, true)

    const discussionSessionIds: string[] = []
    for (const instruction of ['Agent 讨论第三章', '继续讨论第三章']) {
      const started = await app.inject({ method: 'POST', url: '/api/writer/workflows', headers: { 'x-csrf-token': csrf }, payload: { type: 'chat', execution_mode: 'agent', chapter: 3, instruction, payload: { history: [] } } })
      let record = started.json()
      for (let attempt = 0; attempt < 20 && ['queued', 'running'].includes(record.status); attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 10))
        record = (await app.inject({ method: 'GET', url: `/api/writer/workflows/${started.json().id}` })).json()
      }
      assert.equal(record.status, 'completed')
      discussionSessionIds.push(record.result.agent_session_id)
    }
    assert.equal(discussionSessionIds[0], discussionSessionIds[1])
    const unifiedSessions = (await app.inject({ method: 'GET', url: '/api/agent/sessions' })).json()
    assert.equal(unifiedSessions.length, 1)
    assert.equal(unifiedSessions[0].title, '创作主会话')
    assert.equal(unifiedSessions[0].id, discussionSessionIds[0])

    const agentWritten = await app.inject({
      method: 'POST', url: '/api/writer/workflows', headers: { 'x-csrf-token': csrf },
      payload: { type: 'write', execution_mode: 'agent', chapter: 2, instruction: '由 Pi Agent 生成' },
    })
    let agentWriteWorkflow = agentWritten.json()
    for (let attempt = 0; attempt < 30 && ['queued', 'running'].includes(agentWriteWorkflow.status); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
      agentWriteWorkflow = (await app.inject({ method: 'GET', url: `/api/writer/workflows/${agentWritten.json().id}` })).json()
    }
    assert.equal(agentWriteWorkflow.status, 'completed')
    assert.equal(agentWriteWorkflow.progress, 100)
    assert.equal(agentWriteWorkflow.result.execution_mode, 'pi-agent')
    assert.equal(typeof agentWriteWorkflow.result.agent_session_id, 'string')
    assert.match((await app.inject({ method: 'GET', url: '/api/writer/drafts/2' })).json().content, /Pi Agent 生成/)

    const reviewed = await app.inject({
      method: 'POST', url: '/api/writer/workflows', headers: { 'x-csrf-token': csrf },
      payload: { type: 'review', chapter: 1 },
    })
    let reviewWorkflow = reviewed.json()
    for (let attempt = 0; attempt < 20 && ['queued', 'running'].includes(reviewWorkflow.status); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
      reviewWorkflow = (await app.inject({ method: 'GET', url: `/api/writer/workflows/${reviewed.json().id}` })).json()
    }
    assert.equal(reviewWorkflow.status, 'completed')
    const reviewedDraft = (await app.inject({ method: 'GET', url: '/api/writer/drafts/1' })).json()
    assert.equal(reviewedDraft.reviewed_sha256, reviewedDraft.sha256)
    // Inject one actionable issue to exercise the review -> revise -> re-review chain.
    const writerDatabase = new DatabaseSync(join(dataDir, 'writer.db'))
    writerDatabase.prepare('UPDATE drafts SET review_json=? WHERE project_root=? AND chapter=1').run(JSON.stringify({
      summary: '章末缺少悬念', issues: [{ severity: 'high', category: '节奏', description: '结尾过于平直', location: '章末', fix_hint: '增加未解决的信息差', blocking: true }],
    }), projectRoot)
    writerDatabase.close()
    const repairStarted = await app.inject({
      method: 'POST', url: '/api/writer/workflows', headers: { 'x-csrf-token': csrf },
      payload: { type: 'review_revise', execution_mode: 'agent', chapter: 1, payload: { expected_revision: reviewedDraft.revision, issue_indices: [0] } },
    })
    let repairWorkflow = repairStarted.json()
    for (let attempt = 0; attempt < 30 && ['queued', 'running'].includes(repairWorkflow.status); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
      repairWorkflow = (await app.inject({ method: 'GET', url: `/api/writer/workflows/${repairStarted.json().id}` })).json()
    }
    assert.equal(repairWorkflow.status, 'completed')
    assert.equal(repairWorkflow.result.applied_issues.length, 1)
    const repairedDraft = (await app.inject({ method: 'GET', url: '/api/writer/drafts/1' })).json()
    assert.equal(repairedDraft.revision, reviewedDraft.revision + 1)
    assert.match(repairedDraft.content, /Pi Agent 根据审查修改/)
    assert.equal(repairedDraft.reviewed_sha256, repairedDraft.sha256)
    assert.deepEqual(repairedDraft.review.issues, [])

    const discussed = await app.inject({
      method: 'POST', url: '/api/writer/workflows', headers: { 'x-csrf-token': csrf },
      payload: { type: 'init_discuss', instruction: '我想写都市悬疑', payload: { draft: { genre: '悬疑', target_chapters: 200, target_words: 600000 }, history: [] } },
    })
    let discussionWorkflow = discussed.json()
    for (let attempt = 0; attempt < 20 && ['queued', 'running'].includes(discussionWorkflow.status); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
      discussionWorkflow = (await app.inject({ method: 'GET', url: `/api/writer/workflows/${discussed.json().id}` })).json()
    }
    assert.equal(discussionWorkflow.status, 'completed')
    assert.equal(discussionWorkflow.result.patch.one_liner, '档案员从旧录音中听见未来')
    assert.equal(discussionWorkflow.result.collected.target_chapters, 200)
    assert.equal(discussionWorkflow.result.collected.target_words, 600000)
    assert.equal(discussionAttempts, 2)

    const initDraft = {
      workspace_root: projectRoot, title: '未来旧录音', genre: '悬疑', target_words: 600000, target_chapters: 200,
      protagonist_name: '林默', protagonist_desire: '找回妹妹', protagonist_flaw: '过度执着',
      world_scale: '单城', power_system_type: '规则异能', golden_finger_type: '异常听觉',
      anti_trope: '预知未来不能直接改变未来', hard_constraints: ['录音只能播放一次', '每次救人都会失去记忆'],
    }
    const initialized = await app.inject({
      method: 'POST', url: '/api/writer/workflows', headers: { 'x-csrf-token': csrf },
      payload: { type: 'init', project_root: projectRoot, payload: initDraft },
    })
    let initWorkflow = initialized.json()
    for (let attempt = 0; attempt < 20 && ['queued', 'running'].includes(initWorkflow.status); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
      initWorkflow = (await app.inject({ method: 'GET', url: `/api/writer/workflows/${initialized.json().id}` })).json()
    }
    assert.equal(initWorkflow.status, 'awaiting_user')
    const confirmed = await app.inject({
      method: 'POST', url: `/api/writer/workflows/${initialized.json().id}/actions`, headers: { 'x-csrf-token': csrf },
      payload: { action: 'confirm', payload: { candidate_index: 0 } },
    })
    assert.equal(confirmed.statusCode, 200)
    assert.equal(confirmed.json().status, 'completed')
    assert.equal(existsSync(join(projectRoot, '未来旧录音', '.webnovel', 'state.json')), true)
    assert.equal(existsSync(join(projectRoot, '未来旧录音', '.story-system', 'MASTER_SETTING.json')), true)

    const waitingPlanStarted = await app.inject({
      method: 'POST', url: '/api/writer/workflows', headers: { 'x-csrf-token': csrf },
      payload: { type: 'plan', execution_mode: 'agent', volume: 2, instruction: '生成第二卷大纲', payload: { start_chapter: 23, end_chapter: 30 } },
    })
    let waitingPlan = waitingPlanStarted.json()
    for (let attempt = 0; attempt < 30 && ['queued', 'running'].includes(waitingPlan.status); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
      waitingPlan = (await app.inject({ method: 'GET', url: `/api/writer/workflows/${waitingPlanStarted.json().id}` })).json()
    }
    assert.equal(waitingPlan.status, 'completed')
    assert.equal((await app.inject({ method: 'GET', url: '/api/agent/approvals?status=pending' })).json().length, 0)
    const deletedWaitingPlan = await app.inject({ method: 'DELETE', url: `/api/writer/workflows/${waitingPlan.id}`, headers: { 'x-csrf-token': csrf } })
    assert.equal(deletedWaitingPlan.statusCode, 200)
    assert.equal((await app.inject({ method: 'GET', url: `/api/writer/workflows/${waitingPlan.id}` })).statusCode, 404)
    assert.equal((await app.inject({ method: 'GET', url: '/api/agent/approvals?status=pending' })).json().length, 0)
    const deleteCompleted = await app.inject({ method: 'DELETE', url: `/api/writer/workflows/${initialized.json().id}`, headers: { 'x-csrf-token': csrf } })
    assert.equal(deleteCompleted.statusCode, 200)

    const uploadId = '12345678-1234-4234-9234-123456789abc'
    const importedText = '书名：旧山门\n\n第一章 逆响\n山门钟声在午夜逆向响起，顾川发现师父失踪。\n\n第二章 残卷\n顾川打开照影卷，看见师父留下的警告。'
    const rejectedDirectoryText = await app.inject({
      method: 'POST',
      url: '/api/writer/imports/files?upload_id=22345678-1234-4234-9234-123456789abc&index=0&total=1&name=ignore.txt&relative_path=book/ignore.txt&import_mode=md-directory',
      headers: { 'x-csrf-token': csrf, 'content-type': 'application/octet-stream' },
      payload: Buffer.from('目录模式不能导入 TXT', 'utf8'),
    })
    assert.equal(rejectedDirectoryText.statusCode, 400)
    assert.match(rejectedDirectoryText.json().detail, /只接收 \.md/)
    const uploaded = await app.inject({
      method: 'POST',
      url: `/api/writer/imports/files?upload_id=${uploadId}&index=0&total=1&name=old-novel.txt&relative_path=old-novel.txt`,
      headers: { 'x-csrf-token': csrf, 'content-type': 'application/octet-stream' },
      payload: Buffer.from(importedText, 'utf8'),
    })
    assert.equal(uploaded.statusCode, 200)
    assert.equal(uploaded.json().uploaded, 1)
    const importStarted = await app.inject({
      method: 'POST', url: '/api/writer/imports/start', headers: { 'x-csrf-token': csrf },
      payload: { upload_id: uploadId, workspace_root: projectRoot, title_hint: '导入测试小说' },
    })
    assert.equal(importStarted.statusCode, 200)
    let importWorkflow = importStarted.json()
    for (let attempt = 0; attempt < 40 && ['queued', 'running'].includes(importWorkflow.status); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
      importWorkflow = (await app.inject({ method: 'GET', url: `/api/writer/workflows/${importStarted.json().id}` })).json()
    }
    assert.equal(importWorkflow.status, 'completed')
    assert.equal(importWorkflow.result.chapter_count, 2)
    const importedRoot = join(projectRoot, '导入测试小说')
    assert.equal(existsSync(join(importedRoot, '正文', '第0001章-逆响.md')), true)
    assert.equal(existsSync(join(importedRoot, '正文', '第0002章-残卷.md')), true)
    assert.equal(existsSync(join(importedRoot, '.story-system', 'chapters', 'chapter_001.json')), true)
    const importedState = JSON.parse(await readFile(join(importedRoot, '.webnovel', 'state.json'), 'utf8'))
    assert.equal(importedState.progress.current_chapter, 2)
    assert.equal(importedState.import_info.source_files[0], 'old-novel.txt')
    const importedDatabase = new DatabaseSync(join(importedRoot, '.webnovel', 'index.db'), { readOnly: true })
    assert.equal((importedDatabase.prepare('SELECT COUNT(*) AS count FROM chapters').get() as { count: number }).count, 2)
    importedDatabase.close()

    const projectUploadId = '32345678-1234-4234-9234-123456789abc'
    const projectFiles = [
      { name: 'outline.md', relativePath: 'legacy-browser/大纲/outline.md', content: '# Outline\nMinimal project outline.' },
      { name: 'chapter-001.md', relativePath: 'legacy-browser/正文/chapter-001.md', content: '# Chapter 1\nLegacy manuscript body.' },
    ]
    for (let index = 0; index < projectFiles.length; index += 1) {
      const file = projectFiles[index]!
      const response = await app.inject({
        method: 'POST',
        url: `/api/writer/imports/files?upload_id=${projectUploadId}&index=${index}&total=${projectFiles.length}&name=${file.name}&relative_path=${encodeURIComponent(file.relativePath)}&import_mode=project-directory`,
        headers: { 'x-csrf-token': csrf, 'content-type': 'application/octet-stream' },
        payload: Buffer.from(file.content, 'utf8'),
      })
      assert.equal(response.statusCode, 200)
    }
    const projectInspectionStarted = await app.inject({
      method: 'POST', url: '/api/writer/projects/import-directory', headers: { 'x-csrf-token': csrf },
      payload: { upload_id: projectUploadId, workspace_root: projectRoot, ignored_file_count: 1, system_markers: [] },
    })
    assert.equal(projectInspectionStarted.statusCode, 200)
    let projectInspection = projectInspectionStarted.json()
    for (let attempt = 0; attempt < 40 && ['queued', 'running'].includes(projectInspection.status); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
      projectInspection = (await app.inject({ method: 'GET', url: `/api/writer/workflows/${projectInspectionStarted.json().id}` })).json()
    }
    assert.equal(projectInspection.status, 'awaiting_user')
    assert.equal(projectInspection.result.analysis.classification, 'legacy_project')
    assert.equal(projectInspection.result.analysis.needs_initialization, true)
    assert.equal(projectInspection.result.analysis.source, 'agent_format_corrected')
    assert.equal(existsSync(join(dataDir, 'imports', projectUploadId, 'project', '正文', 'chapter-001.md')), true)
    assert.equal(existsSync(join(projectRoot, 'legacy-browser')), false)
    const confirmedProjectImport = await app.inject({
      method: 'POST', url: `/api/writer/workflows/${projectInspection.id}/actions`, headers: { 'x-csrf-token': csrf },
      payload: { action: 'confirm', payload: { initialize: true } },
    })
    assert.equal(confirmedProjectImport.statusCode, 200)
    assert.equal(confirmedProjectImport.json().status, 'completed')
    assert.equal(existsSync(join(projectRoot, 'legacy-browser', '.webnovel', 'state.json')), true)
    assert.equal(existsSync(join(projectRoot, 'legacy-browser', '大纲', 'outline.md')), true)
    const listedProjects = await app.inject({ method: 'GET', url: '/api/writer/projects' })
    assert.equal(listedProjects.statusCode, 200)
    assert.equal(listedProjects.json().some((item: { project_root: string; active: boolean }) => item.project_root === join(projectRoot, 'legacy-browser') && item.active === false), true)

    const inspectedProject = await app.inject({
      method: 'POST', url: '/api/writer/projects/inspect', headers: { 'x-csrf-token': csrf }, payload: { project_root: projectRoot },
    })
    assert.equal(inspectedProject.statusCode, 200)
    assert.equal(inspectedProject.json().recognized, true)
    assert.equal(inspectedProject.json().valid_project, true)
    assert.equal(inspectedProject.json().features.some((feature: { key: string }) => feature.key === 'characters'), true)
    const previousClaudeHome = process.env.WEBNOVEL_CLAUDE_HOME
    process.env.WEBNOVEL_CLAUDE_HOME = join(projectRoot, 'test-claude-home')
    const connectedProject = await app.inject({
      method: 'POST', url: '/api/writer/projects/use', headers: { 'x-csrf-token': csrf }, payload: { project_root: projectRoot, repair: true },
    })
    if (previousClaudeHome === undefined) delete process.env.WEBNOVEL_CLAUDE_HOME
    else process.env.WEBNOVEL_CLAUDE_HOME = previousClaudeHome
    assert.equal(connectedProject.statusCode, 200)
    assert.equal(connectedProject.json().registered, true)
    assert.equal(connectedProject.json().active, true)
    assert.equal(connectedProject.json().repaired, true)
    assert.equal(existsSync(connectedProject.json().backup_path), true)
    assert.equal(existsSync(join(connectedProject.json().backup_path, 'backup-manifest.json')), true)
    assert.equal(existsSync(join(connectedProject.json().backup_path, '.webnovel', 'state.json')), true)
    assert.equal(existsSync(join(projectRoot, '.webnovel', 'index.db')), true)
    assert.equal((await readdir(join(projectRoot, '.webnovel', 'backups'))).some(file => file.startsWith('integrity-state-')), true)

    const database = new DatabaseSync(join(dataDir, 'writer.db'), { readOnly: true })
    const keyRow = database.prepare("SELECT value FROM settings WHERE key='api_key'").get()
    database.close()
    assert.equal(keyRow, undefined)
  } finally { await app.close() }
})

test('builds a bounded style sample from the current finalized novel manuscript', async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'webnovel-style-sample-'))
  const dataDir = join(projectRoot, '.webnovel')
  await mkdir(dataDir); await mkdir(join(projectRoot, '.story-system')); await mkdir(join(projectRoot, '正文'))
  await writeFile(join(dataDir, 'state.json'), JSON.stringify({ title: 'Style sample test' }))
  const app = await createApp({ projectRoot, staticDir: join(projectRoot, 'missing'), writer: true, agentBackend: new FakeAgentBackend(), secretStore: new MemorySecretStore() })
  try {
    const empty = await app.inject({ method: 'GET', url: '/api/writer/style-sample' })
    assert.equal(empty.statusCode, 409)
    const chapterOne = '# 第1章 山门逆响\n\n山门外的钟声逆着夜风响起。顾川停下脚步，指尖按住怀中残卷，听见黑暗里传来第二声钟鸣。他压低呼吸，没有立刻推门，只将目光落向石阶尽头那盏忽明忽暗的灯。'.repeat(3)
    const chapterTwo = '# 第2章 残卷代价\n\n残卷展开时，顾川先闻到旧纸受潮后的苦味。下一瞬，昨日同师父对坐的画面从记忆里淡去，他攥紧拳心，把突如其来的空落压回胸口，继续沿着血迹追向后山。'.repeat(3)
    await writeFile(join(projectRoot, '正文', '第001章_山门逆响.md'), chapterOne)
    await writeFile(join(projectRoot, '正文', '第002章_残卷代价.md'), chapterTwo)
    const response = await app.inject({ method: 'GET', url: '/api/writer/style-sample' })
    assert.equal(response.statusCode, 200)
    assert.equal(response.json().chapter_count, 2)
    assert.equal(response.json().source_label, '当前小说正文（2章）')
    assert.match(response.json().sample, /山门逆响/)
    assert.match(response.json().sample, /残卷代价/)
    assert.equal(response.json().sample.length <= 58_000, true)
    const selected = await app.inject({ method: 'GET', url: '/api/writer/style-sample?chapters=2' })
    assert.equal(selected.statusCode, 200)
    assert.equal(selected.json().chapter_count, 1)
    assert.match(selected.json().sample, /残卷代价/)
    assert.equal(selected.json().sample.includes('山门逆响'), false)
    const missing = await app.inject({ method: 'GET', url: '/api/writer/style-sample?chapters=99' })
    assert.equal(missing.statusCode, 409)
    const invalid = await app.inject({ method: 'GET', url: '/api/writer/style-sample?chapters=bad' })
    assert.equal(invalid.statusCode, 400)
  } finally { await app.close() }
})

test('restores Pi Agent model and thinking preferences after server restart', async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'webnovel-agent-preferences-'))
  const dataDir = join(projectRoot, '.webnovel')
  await mkdir(dataDir); await mkdir(join(projectRoot, '.story-system'))
  await writeFile(join(dataDir, 'state.json'), JSON.stringify({ title: 'Preferences test' }))
  const secrets = new MemorySecretStore()
  const firstApp = await createApp({ projectRoot, staticDir: join(projectRoot, 'missing'), writer: true, agentBackend: new FakeAgentBackend(), secretStore: secrets })
  const capabilities = await firstApp.inject({ method: 'GET', url: '/api/writer/capabilities' })
  const saved = await firstApp.inject({
    method: 'PUT', url: '/api/agent/preferences', headers: { 'x-csrf-token': capabilities.json().csrf_token },
    payload: { model_provider: 'fake', model_id: 'writer', thinking_level: 'high' },
  })
  assert.equal(saved.statusCode, 200)
  await firstApp.close()

  const restartedApp = await createApp({ projectRoot, staticDir: join(projectRoot, 'missing'), writer: true, agentBackend: new FakeAgentBackend(), secretStore: secrets })
  try {
    const restored = await restartedApp.inject({ method: 'GET', url: '/api/agent/preferences' })
    assert.deepEqual(restored.json(), { model_provider: 'fake', model_id: 'writer', thinking_level: 'high' })
  } finally { await restartedApp.close() }
})
