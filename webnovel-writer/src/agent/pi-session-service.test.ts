import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { WriterStore } from '../server/writer-store.js'
import { contextCompactionDecision, estimatePromptTokens, injectRuntimeFileToolContext, PiSessionService } from './pi-session-service.js'
import { FakeAgentBackend } from './testing/fake-agent-backend.js'

test('selects context compaction thresholds dynamically and reserves projected capacity', () => {
  assert.equal(estimatePromptTokens('中文abcd'), 3)

  const normal = contextCompactionDecision(820_000, 1_000_000, '继续讨论下一段情节')
  assert.equal(normal.should_compact, false)
  assert.equal(normal.threshold_percent, 85)
  assert.equal(normal.large_task, false)

  const normalThreshold = contextCompactionDecision(850_000, 1_000_000, '继续讨论')
  assert.equal(normalThreshold.should_compact, true)
  assert.equal(normalThreshold.reason, 'threshold_reached')

  const largeTask = contextCompactionDecision(800_000, 1_000_000, 'WEBNOVEL_CHARACTER_ATLAS_ANALYSIS')
  assert.equal(largeTask.should_compact, true)
  assert.equal(largeTask.threshold_percent, 80)
  assert.equal(largeTask.large_task, true)

  const projectedRisk = contextCompactionDecision(790_000, 1_000_000, 'WEBNOVEL_CHARACTER_ATLAS_ANALYSIS')
  assert.equal(projectedRisk.should_compact, true)
  assert.equal(projectedRisk.reason, 'projected_context_risk')
})

test('injects current file tools for file operations and overrides stale session claims', () => {
  const injected = injectRuntimeFileToolContext('给21章和22章改名')
  assert.match(injected, /story_file_rename/)
  assert.match(injected, /不得回答“没有文件重命名功能”/)
  assert.match(injected, /\[AUTHOR_REQUEST\]\n给21章和22章改名/)
  assert.equal(injectRuntimeFileToolContext('讨论第23章情节'), '讨论第23章情节')
})

test('creates safe sessions, streams stable events and persists state', async () => {
  const root = mkdtempSync(join(tmpdir(), 'webnovel-agent-')); mkdirSync(join(root, '.webnovel'))
  const writer = new WriterStore(join(root, '.webnovel', 'writer.db')), backend = new FakeAgentBackend()
  let ragCalls = 0
  const service = new PiSessionService(root, writer, backend, async query => { ragCalls += 1; return { query, mode: 'hybrid', results: [{ content: 'retrieved context' }] } })
  backend.models = async () => [
    { provider: 'zeta', model_id: 'unconfigured', name: 'Unconfigured', configured: false },
    { provider: 'deepseek', model_id: 'pro', name: 'Configured B', configured: true },
    { provider: 'deepseek', model_id: 'flash', name: 'Configured A', configured: true },
  ]
  const orderedModels = await service.models()
  assert.deepEqual(orderedModels.map(model => [model.model_id, model.configured]), [
    ['flash', true], ['pro', true], ['unconfigured', false],
  ])
  const created = await service.create({ model: { provider: 'fake', modelId: 'writer' } })
  const reused = await service.create({ title: '另一个功能会话' })
  assert.equal(reused.id, created.id)
  assert.equal(service.list().length, 1)
  assert.equal(service.list()[0]?.title, '创作主会话')
  const fresh = await service.create({ fresh: true, title: '全新讨论', model: { provider: 'fake', modelId: 'writer' } })
  assert.notEqual(fresh.id, created.id)
  assert.equal(fresh.title, '全新讨论')
  assert.equal(fresh.messages.length, 0)
  assert.equal(fresh.rag_enabled, 0)
  assert.equal(fresh.auto_approve, 0)
  assert.equal(service.list().length, 2)
  assert.equal((created.context_usage as { configured_limit: number }).configured_limit, 1_000_000)
  assert.equal(created.rag_enabled, 0)
  assert.equal((await service.setRagEnabled(created.id, true)).rag_enabled, 1)
  assert.deepEqual(created.active_tools.sort(), ['story_backup', 'story_commit_with_approval', 'story_context', 'story_draft', 'story_plan', 'story_propose_commit', 'story_review', 'story_search', 'story_status', 'story_file_list', 'story_file_read', 'story_file_write', 'story_file_rename'].sort())
  const events: string[] = []
  const unsubscribe = service.subscribe(created.id, event => events.push(event.type))
  await service.prompt(created.id, '检查故事状态')
  await new Promise(resolve => setImmediate(resolve))
  const state = await service.get(created.id)
  assert.equal(state.status, 'idle')
  assert.equal(state.messages.length, 2)
  assert.equal(ragCalls, 1)
  assert.match(JSON.stringify(state.messages), /AUTO_RAG_CONTEXT/)
  assert.ok(events.includes('message.delta'))
  assert.ok(events.includes('run.queued'))
  await service.prompt(created.id, '给21章和22章改名')
  await new Promise(resolve => setImmediate(resolve))
  assert.match(backend.promptMessages.at(-1) || '', /RUNTIME_FILE_TOOL_CAPABILITIES/)
  assert.match(backend.promptMessages.at(-1) || '', /story_file_rename/)
  assert.equal(state.queue_depth, 0)
  assert.equal(service.list()[0]?.id, created.id)
  const persisted = writer.agentSession(created.id)!
  writer.upsertAgentSession({ ...persisted, status: 'running' })
  await assert.rejects(service.remove(created.id), /不能删除/)
  writer.upsertAgentSession({ ...persisted, status: 'idle' })
  unsubscribe(); await service.close()
  const restoredService = new PiSessionService(root, writer, new FakeAgentBackend())
  const restored = await restoredService.get(created.id)
  assert.equal(restored.id, created.id)
  assert.equal(restored.rag_enabled, 1)
  assert.equal(restored.active_tools.includes('bash'), false)
  await restoredService.close(); writer.close()
})

test('aborting a session invalidates prompts that are still queued', async () => {
  const root = mkdtempSync(join(tmpdir(), 'webnovel-agent-abort-')); mkdirSync(join(root, '.webnovel'))
  const writer = new WriterStore(join(root, '.webnovel', 'writer.db'))
  const backend = new FakeAgentBackend(); backend.promptDelayMs = 30
  const service = new PiSessionService(root, writer, backend)
  const session = await service.create()

  await service.prompt(session.id, 'first task')
  await new Promise(resolve => setImmediate(resolve))
  await service.prompt(session.id, 'queued task that must be cancelled')
  assert.equal((await service.get(session.id)).queue_depth, 1)

  await service.abort(session.id)
  await new Promise(resolve => setTimeout(resolve, 60))
  const state = await service.get(session.id)
  assert.deepEqual(backend.promptMessages, ['first task'])
  assert.equal(state.queue_depth, 0)
  assert.equal(state.status, 'idle')

  await service.close(); writer.close()
})

test('approval is a session barrier and auto mode approves before the next task', async () => {
  const root = mkdtempSync(join(tmpdir(), 'webnovel-agent-approval-barrier-')); mkdirSync(join(root, '.webnovel'))
  const writer = new WriterStore(join(root, '.webnovel', 'writer.db')), backend = new FakeAgentBackend()
  const service = new PiSessionService(root, writer, backend)
  const session = await service.create()
  const draft = writer.saveDraft(root, 1, '已审查正文', 0)
  writer.saveReview(root, 1, { blocking_count: 0, issues: [] }, draft.revision)

  await service.prompt(session.id, '这是第1章定稿前记忆提取任务 chapter=1 expected_revision=1')
  let pending = writer.approvals(root, 'pending')[0]
  for (let attempt = 0; !pending && attempt < 20; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
    pending = writer.approvals(root, 'pending')[0]
  }
  assert.ok(pending)
  await service.prompt(session.id, '审批完成以后才能执行的第二个任务')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(backend.promptMessages.length, 1)
  assert.equal((await service.get(session.id)).queue_depth, 1)

  const approved = writer.resolveApproval(pending.id, 'approved', { applied: true })
  service.completeApproval(approved)
  for (let attempt = 0; attempt < 20 && (await service.get(session.id)).status !== 'idle'; attempt += 1) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(backend.promptMessages.length, 2)

  service.setAutoApprovalHandler(async approval => writer.resolveApproval(approval.id, 'approved', { automatic: true }))
  const enabled = await service.setAutoApprove(session.id, true)
  assert.equal(enabled.auto_approve, 1)
  await service.promptAndWait(session.id, '这是第1章定稿前记忆提取任务 chapter=1 expected_revision=1')
  assert.equal(writer.approvals(root)[0]?.status, 'approved')
  assert.equal(writer.agentSession(session.id)?.auto_approve, 1)

  await service.close(); writer.close()
})
