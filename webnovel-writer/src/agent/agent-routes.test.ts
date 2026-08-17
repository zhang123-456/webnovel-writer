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
    const freshResponse = await app.inject({ method: 'POST', url: '/api/agent/sessions', headers: { 'x-csrf-token': csrf }, payload: { fresh: true, title: '独立新会话', model: { provider: 'fake', modelId: 'writer' } } })
    assert.equal(freshResponse.statusCode, 200)
    assert.notEqual(freshResponse.json().id, session.id)
    assert.equal(freshResponse.json().messages.length, 0)
    const sessionList = await app.inject({ method: 'GET', url: '/api/agent/sessions' })
    assert.equal(sessionList.json().length, 2)
    const prompt = await app.inject({ method: 'POST', url: `/api/agent/sessions/${session.id}/messages`, headers: { 'x-csrf-token': csrf }, payload: { message: '查询状态' } })
    assert.equal(prompt.statusCode, 200)
    await new Promise(resolve => setImmediate(resolve))
    const state = await app.inject({ method: 'GET', url: `/api/agent/sessions/${session.id}` })
    assert.equal(state.json().messages.length, 2)

    const db = new (await import('node:sqlite')).DatabaseSync(join(root, '.webnovel', 'writer.db'))
    const approvalId = randomUUID(), now = new Date(), expires = new Date(now.getTime() + 60_000)
    db.prepare('INSERT INTO agent_approvals VALUES(?,?,?,?,?,?,?,?,?,?)').run(approvalId, session.id, root, 'plan.apply', 'pending', JSON.stringify({ volume: 1, markdown: '# 第一卷', summary: '测试' }), '{}', expires.toISOString(), now.toISOString(), '')
    const chapterApprovalId = randomUUID(), workflowId = randomUUID(), recoveredApprovalId = randomUUID(), recoveredWorkflowId = randomUUID(), expiredApprovalId = randomUUID(), expiredWorkflowId = randomUUID(), externalOverwriteId = randomUUID()
    db.prepare('INSERT INTO agent_approvals VALUES(?,?,?,?,?,?,?,?,?,?)').run(externalOverwriteId, session.id, root, 'external.file.overwrite', 'pending', JSON.stringify({ overwrite: true, target_path: join(tmpdir(), 'outside-managed-project.md') }), '{}', expires.toISOString(), now.toISOString(), '')
    db.prepare('INSERT INTO agent_approvals VALUES(?,?,?,?,?,?,?,?,?,?)').run(chapterApprovalId, session.id, root, 'plan.apply', 'pending', JSON.stringify({ volume: 1, markdown: '# 第21章细纲', summary: '测试细纲' }), '{}', expires.toISOString(), now.toISOString(), '')
    db.prepare('INSERT INTO workflows VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
      workflowId, 'plan', root, 'awaiting_user', 'approve_plan', 90,
      JSON.stringify({ type: 'plan', payload: { start_chapter: 21, end_chapter: 21 } }),
      JSON.stringify({ agent_approval_id: chapterApprovalId }), '', now.toISOString(), now.toISOString(),
    )
    db.prepare('INSERT INTO agent_approvals VALUES(?,?,?,?,?,?,?,?,?,?)').run(recoveredApprovalId, session.id, root, 'plan.apply', 'approved', JSON.stringify({ volume: 1, markdown: '# 第22章细纲', summary: '恢复重复确认' }), JSON.stringify({ applied: true, path: join(root, '大纲', '第1卷大纲.md'), backup: '' }), expires.toISOString(), now.toISOString(), now.toISOString())
    db.prepare('INSERT INTO workflows VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
      recoveredWorkflowId, 'plan', root, 'awaiting_user', 'approve_plan', 90,
      JSON.stringify({ type: 'plan', payload: { start_chapter: 22, end_chapter: 22 } }),
      JSON.stringify({ agent_approval_id: recoveredApprovalId }), '', now.toISOString(), now.toISOString(),
    )
    db.prepare('INSERT INTO agent_approvals VALUES(?,?,?,?,?,?,?,?,?,?)').run(expiredApprovalId, session.id, root, 'plan.apply', 'expired', JSON.stringify({ volume: 1, markdown: '# 第23章细纲\n\n## 本章目标\n推进测试情节并留下章末钩子。', summary: '过期确认恢复' }), '{}', new Date(now.getTime() - 1_000).toISOString(), now.toISOString(), now.toISOString())
    db.prepare('INSERT INTO workflows VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
      expiredWorkflowId, 'plan', root, 'awaiting_user', 'approve_plan', 75,
      JSON.stringify({ type: 'plan', volume: 1, payload: { start_chapter: 23, end_chapter: 23 } }),
      JSON.stringify({ agent_approval_id: expiredApprovalId }), '', now.toISOString(), now.toISOString(),
    )
    db.close()
    const visibleApprovals = (await app.inject({ method: 'GET', url: '/api/agent/approvals?status=pending' })).json()
    assert.deepEqual(visibleApprovals.map((item: { id: string }) => item.id), [externalOverwriteId])
    const rejectedExternal = await app.inject({ method: 'POST', url: `/api/agent/approvals/${externalOverwriteId}/actions`, headers: { 'x-csrf-token': csrf }, payload: { action: 'reject' } })
    assert.equal(rejectedExternal.statusCode, 200)
    const approved = await app.inject({ method: 'POST', url: `/api/agent/approvals/${approvalId}/actions`, headers: { 'x-csrf-token': csrf }, payload: { action: 'approve' } })
    assert.equal(approved.statusCode, 200)
    const duplicate = await app.inject({ method: 'POST', url: `/api/agent/approvals/${approvalId}/actions`, headers: { 'x-csrf-token': csrf }, payload: { action: 'approve' } })
    assert.equal(duplicate.statusCode, 409)
    const outline = join(root, '大纲', '第1卷大纲.md')
    assert.equal(existsSync(outline), true)
    assert.equal(readFileSync(outline, 'utf8'), '# 第一卷\n')

    const approvedChapter = await app.inject({ method: 'POST', url: `/api/agent/approvals/${chapterApprovalId}/actions`, headers: { 'x-csrf-token': csrf }, payload: { action: 'approve' } })
    assert.equal(approvedChapter.statusCode, 200)
    assert.equal(readFileSync(join(root, '大纲', '细纲_第021章.md'), 'utf8'), '# 第21章细纲\n')
    const completedWorkflow = await app.inject({ method: 'GET', url: `/api/writer/workflows/${workflowId}` })
    assert.equal(completedWorkflow.json().status, 'completed')
    assert.equal(completedWorkflow.json().result.approval_result.plan_kind, 'chapter')

    const recovered = await app.inject({ method: 'POST', url: `/api/writer/workflows/${recoveredWorkflowId}/actions`, headers: { 'x-csrf-token': csrf }, payload: { action: 'confirm', payload: {} } })
    assert.equal(recovered.statusCode, 200)
    assert.equal(recovered.json().status, 'completed')
    assert.equal(readFileSync(join(root, '大纲', '细纲_第022章.md'), 'utf8'), '# 第22章细纲\n')

    const renewed = await app.inject({ method: 'POST', url: `/api/writer/workflows/${expiredWorkflowId}/actions`, headers: { 'x-csrf-token': csrf }, payload: { action: 'confirm', payload: {} } })
    assert.equal(renewed.statusCode, 200)
    assert.equal(renewed.json().status, 'completed')
    assert.notEqual(renewed.json().result.agent_approval_id, expiredApprovalId)
    assert.equal(readFileSync(join(root, '大纲', '细纲_第023章.md'), 'utf8').includes('第23章细纲'), true)

    const health = await app.inject({ method: 'GET', url: '/api/health' })
    assert.equal(health.json().services.agent_sessions, 'up')
  } finally { await app.close() }
})
