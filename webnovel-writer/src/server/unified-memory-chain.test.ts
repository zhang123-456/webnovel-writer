import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { FakeAgentBackend } from '../agent/testing/fake-agent-backend.js'
import { createApp } from './app.js'
import { ensureNovelIndexSchema } from './novel-init-service.js'

test('Writer finalize runs Agent extraction then memory, foreshadowing, pacing and vector projections', async () => {
  const root = await mkdtemp(join(tmpdir(), 'webnovel-unified-chain-'))
  await Promise.all([mkdir(join(root, '.webnovel'), { recursive: true }), mkdir(join(root, '.story-system'), { recursive: true }), mkdir(join(root, '正文'), { recursive: true })])
  await writeFile(join(root, '.webnovel', 'state.json'), JSON.stringify({ project_info: { title: '链路测试' }, progress: { current_chapter: 0 }, plot_threads: { foreshadowing: [] }, strand_tracker: { history: [] } }))
  ensureNovelIndexSchema(join(root, '.webnovel', 'index.db'))
  const app = await createApp({ projectRoot: root, staticDir: join(root, 'missing'), writer: true, agentBackend: new FakeAgentBackend() })
  try {
    const csrf = (await app.inject({ method: 'GET', url: '/api/writer/capabilities' })).json().csrf_token as string
    const headers = { 'x-csrf-token': csrf }
    const saved = await app.inject({ method: 'PUT', url: '/api/writer/drafts/1', headers, payload: { content: '# 第一章\n\n顾川在旧录音中听见失踪者的声音。', base_revision: 0 } })
    assert.equal(saved.statusCode, 200)
    const reviewStarted = await app.inject({ method: 'POST', url: '/api/writer/workflows', headers, payload: { type: 'review', execution_mode: 'agent', chapter: 1 } })
    let review = reviewStarted.json()
    for (let attempt = 0; attempt < 50 && ['queued', 'running'].includes(review.status); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
      review = (await app.inject({ method: 'GET', url: `/api/writer/workflows/${review.id}` })).json()
    }
    assert.equal(review.status, 'completed')
    const preview = await app.inject({ method: 'GET', url: '/api/writer/drafts/1/finalize-preview' })
    assert.equal(preview.statusCode, 200)
    assert.equal(preview.json().revision, 1)
    assert.equal(preview.json().before.exists, false)
    assert.equal(preview.json().before.sha256, null)
    assert.match(preview.json().after.content, /顾川/)
    const finalized = await app.inject({ method: 'POST', url: '/api/writer/drafts/1/finalize', headers, payload: { expected_revision: 1, expected_manuscript_sha256: preview.json().before.sha256 } })
    assert.equal(finalized.statusCode, 200, finalized.body)
    assert.equal(finalized.json().projection_status.foreshadowing, 'done')
    assert.equal(finalized.json().projection_status.pacing, 'done')
    assert.equal(finalized.json().projection_status.vector, 'skipped')
    assert.equal(typeof finalized.json().agent_session_id, 'string')

    const state = JSON.parse(await readFile(join(root, '.webnovel', 'state.json'), 'utf8'))
    assert.equal(state.plot_threads.foreshadowing[0].content, '失踪者的录音')
    assert.equal(state.strand_tracker.current_dominant, 'quest')
    const trend = (await app.inject({ method: 'GET', url: '/api/stats/chapter-trend' })).json()
    assert.equal(trend.items[0].hook_strength, 'strong')
    assert.equal(trend.items[0].hook_strength_value, 5)
    assert.equal(trend.items[0].strand, 'quest')
    const processes = (await app.inject({ method: 'GET', url: '/api/system/memory-processes' })).json()
    assert.ok(processes.logs.some((item: {phase:string}) => item.phase === 'memory_read_started'))
    assert.ok(processes.logs.some((item: {phase:string}) => item.phase === 'foreshadow_projection'))
    assert.ok(processes.logs.some((item: {phase:string}) => item.phase === 'vector_projection'))
  } finally { await app.close() }
})
