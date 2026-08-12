import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApp } from '../server/app.js'
import { FakeAgentBackend } from './testing/fake-agent-backend.js'

test('Agent API enforces CSRF, fixed cwd and approval execution', async () => {
  const root = mkdtempSync(join(tmpdir(), 'webnovel-agent-api-'))
  mkdirSync(join(root, '.webnovel')); mkdirSync(join(root, '.story-system'))
  writeFileSync(join(root, '.webnovel', 'state.json'), JSON.stringify({ project_info: { title: '测试书' }, progress: { current_chapter: 1 } }))
  const app = await createApp({ projectRoot: root, staticDir: join(root, 'missing'), writer: true, agentBackend: new FakeAgentBackend() })
  try {
    const capabilities = await app.inject({ method: 'GET', url: '/api/writer/capabilities' })
    const csrf = capabilities.json().csrf_token as string
    const rejected = await app.inject({ method: 'POST', url: '/api/agent/sessions', payload: { cwd: tmpdir() } })
    assert.equal(rejected.statusCode, 403)
    const invalidCwd = await app.inject({ method: 'POST', url: '/api/agent/sessions', headers: { 'x-csrf-token': csrf }, payload: { cwd: tmpdir() } })
    assert.equal(invalidCwd.statusCode, 400)

    const createdResponse = await app.inject({ method: 'POST', url: '/api/agent/sessions', headers: { 'x-csrf-token': csrf }, payload: { model: { provider: 'fake', modelId: 'writer' } } })
    assert.equal(createdResponse.statusCode, 200)
    const session = createdResponse.json()
    const prompt = await app.inject({ method: 'POST', url: `/api/agent/sessions/${session.id}/messages`, headers: { 'x-csrf-token': csrf }, payload: { message: '查询状态' } })
    assert.equal(prompt.statusCode, 200)
    await new Promise(resolve => setImmediate(resolve))
    const state = await app.inject({ method: 'GET', url: `/api/agent/sessions/${session.id}` })
    assert.equal(state.json().messages.length, 2)

    const db = new (await import('node:sqlite')).DatabaseSync(join(root, '.webnovel', 'writer.db'))
    const approvalId = randomUUID(), now = new Date(), expires = new Date(now.getTime() + 60_000)
    db.prepare('INSERT INTO agent_approvals VALUES(?,?,?,?,?,?,?,?,?,?)').run(approvalId, session.id, root, 'plan.apply', 'pending', JSON.stringify({ volume: 1, markdown: '# 第一卷', summary: '测试' }), '{}', expires.toISOString(), now.toISOString(), '')
    db.close()
    const approved = await app.inject({ method: 'POST', url: `/api/agent/approvals/${approvalId}/actions`, headers: { 'x-csrf-token': csrf }, payload: { action: 'approve' } })
    assert.equal(approved.statusCode, 200)
    const duplicate = await app.inject({ method: 'POST', url: `/api/agent/approvals/${approvalId}/actions`, headers: { 'x-csrf-token': csrf }, payload: { action: 'approve' } })
    assert.equal(duplicate.statusCode, 409)
    const outline = join(root, '大纲', '第1卷大纲.md')
    assert.equal(existsSync(outline), true)
    assert.equal(readFileSync(outline, 'utf8'), '# 第一卷\n')

    const health = await app.inject({ method: 'GET', url: '/api/health' })
    assert.equal(health.json().services.agent_sessions, 'up')
  } finally { await app.close() }
})
