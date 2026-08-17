import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { FakeAgentBackend } from '../agent/testing/fake-agent-backend.js'
import { createApp } from './app.js'
import { ensureNovelIndexSchema } from './novel-init-service.js'

test('character atlas analysis reuses a Pi Agent session and persists validated results', async () => {
  const root = await mkdtemp(join(tmpdir(), 'webnovel-character-agent-'))
  await Promise.all([
    mkdir(join(root, '.webnovel'), { recursive: true }),
    mkdir(join(root, '.story-system'), { recursive: true }),
    mkdir(join(root, '正文'), { recursive: true }),
  ])
  await writeFile(join(root, '.webnovel', 'state.json'), JSON.stringify({ project_info: { title: '测试小说' }, progress: { current_chapter: 1 } }))
  await writeFile(join(root, '正文', '第0001章.md'), '# 第一章\n\n顾川回到青崖宗，继续寻找失踪的师父。')
  ensureNovelIndexSchema(join(root, '.webnovel', 'index.db'))

  const app = await createApp({ projectRoot: root, staticDir: join(root, 'missing'), writer: true, agentBackend: new FakeAgentBackend() })
  try {
    const csrf = (await app.inject({ method: 'GET', url: '/api/writer/capabilities' })).json().csrf_token as string
    const started = await app.inject({ method: 'POST', url: '/api/system/characters/rebuild', headers: { 'x-csrf-token': csrf }, payload: {} })
    assert.equal(started.statusCode, 202)

    let job: Record<string, any> = started.json()
    for (let attempt = 0; attempt < 50 && job.status === 'running'; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
      job = (await app.inject({ method: 'GET', url: '/api/system/characters/rebuild/status' })).json()
    }
    assert.equal(job.status, 'completed')
    assert.equal(job.result.characters, 1)
    assert.equal(typeof job.agent_session_id, 'string')
    assert.equal(job.result.agent_session_id, job.agent_session_id)

    const sessions = (await app.inject({ method: 'GET', url: '/api/agent/sessions' })).json()
    assert.equal(sessions.length, 1)
    assert.equal(sessions[0].title, '创作主会话')
    assert.equal(sessions[0].id, job.agent_session_id)
    const entities = (await app.inject({ method: 'GET', url: '/api/entities' })).json()
    assert.ok(entities.some((item: { canonical_name: string }) => item.canonical_name === '顾川'))
  } finally {
    await app.close()
  }
})
