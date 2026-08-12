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
    assert.equal(draftWorkflow.status, 'awaiting_user')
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
    const chapterDiscussionSessions = (await app.inject({ method: 'GET', url: '/api/agent/sessions' })).json().filter((item: { title: string }) => item.title === '正文讨论·第3章')
    assert.equal(chapterDiscussionSessions.length, 1)

    const agentWritten = await app.inject({
      method: 'POST', url: '/api/writer/workflows', headers: { 'x-csrf-token': csrf },
      payload: { type: 'write', execution_mode: 'agent', chapter: 2, instruction: '由 Pi Agent 生成' },
    })
    let agentWriteWorkflow = agentWritten.json()
    for (let attempt = 0; attempt < 30 && ['queued', 'running'].includes(agentWriteWorkflow.status); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
      agentWriteWorkflow = (await app.inject({ method: 'GET', url: `/api/writer/workflows/${agentWritten.json().id}` })).json()
    }
    assert.equal(agentWriteWorkflow.status, 'awaiting_user')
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
