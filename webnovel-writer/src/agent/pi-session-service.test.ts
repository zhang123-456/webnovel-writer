import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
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
  const restricted = injectRuntimeFileToolContext('读取文档：第21章正文', ['story_file_read'])
  assert.match(restricted, /当前会话已激活：story_file_read/)
  assert.match(restricted, /当前未激活：story_file_list、story_file_write、story_file_rename/)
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
  const renamed = await service.rename(created.id, '主线创作讨论')
  assert.equal(renamed.title, '主线创作讨论')
  assert.ok(renamed.processing_logs.some(item => item.event_type === 'session.renamed'))
  const modelChanged = await service.setModel(created.id, 'fake', 'writer-v2')
  assert.equal(modelChanged.model_provider, 'fake')
  assert.equal(modelChanged.model_id, 'writer-v2')
  const thinkingChanged = await service.setThinkingLevel(created.id, 'high')
  assert.equal(thinkingChanged.thinking_level, 'high')
  assert.ok(thinkingChanged.processing_logs.some(item => item.event_type === 'session.model_changed'))
  assert.ok(thinkingChanged.processing_logs.some(item => item.event_type === 'session.thinking_changed'))
  assert.equal((await service.setRagEnabled(created.id, true)).rag_enabled, 1)
  assert.deepEqual(created.active_tools.sort(), ['story_backup', 'story_commit_with_approval', 'story_context', 'story_draft', 'story_plan', 'story_propose_commit', 'story_review', 'story_search', 'story_status', 'story_file_list', 'story_file_read', 'story_file_write', 'story_file_rename'].sort())
  const readOnlyTools = created.active_tools.filter(name => ['story_file_list', 'story_file_read', 'story_status', 'story_context', 'story_search'].includes(name))
  const toolsChanged = await service.setTools(created.id, readOnlyTools)
  assert.deepEqual(toolsChanged.active_tools.sort(), readOnlyTools.sort())
  assert.ok(toolsChanged.available_tools.every(tool => ['story_file_list', 'story_file_read', 'story_status', 'story_context', 'story_search'].includes(tool.name) || !tool.active))
  assert.ok(toolsChanged.processing_logs.some(item => item.event_type === 'session.tools_changed'))
  await assert.rejects(service.setTools(created.id, ['bash']), /未知工具/)
  const events: Array<{ type: string; runId: number }> = []
  const unsubscribe = service.subscribe(created.id, event => events.push({ type: event.type, runId: Number(event.data.run_id || 0) }))
  await service.prompt(created.id, '检查故事状态')
  await new Promise(resolve => setImmediate(resolve))
  const state = await service.get(created.id)
  assert.equal(state.status, 'idle')
  assert.equal(state.messages.length, 2)
  assert.equal(ragCalls, 1)
  assert.match(JSON.stringify(state.messages), /AUTO_RAG_CONTEXT/)
  assert.ok(events.some(event => event.type === 'message.delta'))
  assert.ok(events.some(event => event.type === 'run.queued'))
  assert.ok(events.some(event => event.type === 'run.turn_completed'))
  assert.ok(events.some(event => event.type === 'run.completed'))
  const firstRunIds = new Set(events.filter(event => event.type.startsWith('run.') || event.type === 'message.delta').map(event => event.runId))
  assert.deepEqual([...firstRunIds], [1])
  await service.prompt(created.id, '给21章和22章改名')
  await new Promise(resolve => setImmediate(resolve))
  assert.match(backend.promptMessages.at(-1) || '', /RUNTIME_FILE_TOOL_CAPABILITIES/)
  assert.match(backend.promptMessages.at(-1) || '', /当前未激活：story_file_write、story_file_rename/)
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
  assert.deepEqual(restored.active_tools.sort(), readOnlyTools.sort())
  assert.equal(restored.active_tools.includes('bash'), false)
  await restoredService.close(); writer.close()
})

test('deleting a persisted session removes its JSONL and reparents direct children', async () => {
  const root = mkdtempSync(join(tmpdir(), 'webnovel-agent-delete-')); mkdirSync(join(root, '.webnovel'))
  const sessionDir = join(root, '.webnovel', 'pi-sessions'); mkdirSync(sessionDir, { recursive: true })
  const writer = new WriterStore(join(root, '.webnovel', 'writer.db'))
  const service = new PiSessionService(root, writer, new FakeAgentBackend())
  const now = new Date().toISOString(), grandParentFile = join(sessionDir, 'grand.jsonl'), parentFile = join(sessionDir, 'parent.jsonl'), childFile = join(sessionDir, 'child.jsonl')
  writeFileSync(grandParentFile, `${JSON.stringify({ type: 'session', id: 'grand', timestamp: now, cwd: root })}\n`)
  writeFileSync(parentFile, `${JSON.stringify({ type: 'session', id: 'parent', timestamp: now, cwd: root, parentSession: grandParentFile })}\n`)
  writeFileSync(childFile, `${JSON.stringify({ type: 'session', id: 'child', timestamp: now, cwd: root, parentSession: parentFile })}\n`)
  for (const [id, file] of [['parent', parentFile], ['child', childFile]] as const) writer.upsertAgentSession({ id, project_root: root, session_file: file, mode: 'agent', status: 'idle', model_provider: '', model_id: '', thinking_level: 'medium', title: id, last_error: '', created_at: now, updated_at: now, rag_enabled: 0, auto_approve: 0 })

  await service.remove('parent')

  assert.equal(existsSync(parentFile), false)
  const childHeader = JSON.parse(readFileSync(childFile, 'utf8').split('\n')[0]!) as { parentSession?: string }
  assert.equal(childHeader.parentSession, grandParentFile)
  assert.equal(writer.agentSession('parent'), undefined)
  assert.ok(writer.agentSession('child'))
  await service.close(); writer.close()
})

test('keeps a run active across multiple turn boundaries until agent_settled', async () => {
  const root = mkdtempSync(join(tmpdir(), 'webnovel-agent-settled-')); mkdirSync(join(root, '.webnovel'))
  const writer = new WriterStore(join(root, '.webnovel', 'writer.db'))
  const backend = new FakeAgentBackend(); backend.additionalTurnEnds = 2; backend.turnEndDelayMs = 30
  const service = new PiSessionService(root, writer, backend)
  const session = await service.create()
  const events: Array<{ type: string; runId: number }> = []
  service.subscribe(session.id, event => events.push({ type: event.type, runId: Number(event.data.run_id || 0) }))

  await service.prompt(session.id, '包含多轮边界的任务')
  for (let attempt = 0; attempt < 20 && events.filter(event => event.type === 'run.turn_completed').length < 3; attempt += 1) await new Promise(resolve => setTimeout(resolve, 2))
  const betweenTurns = await service.get(session.id)
  assert.equal(events.filter(event => event.type === 'run.turn_completed').length, 3)
  assert.equal(events.some(event => event.type === 'run.completed'), false)
  assert.equal(betweenTurns.status, 'running')
  assert.equal(betweenTurns.is_streaming, true)

  await new Promise(resolve => setTimeout(resolve, 40))
  const settled = await service.get(session.id)
  assert.equal(events.filter(event => event.type === 'run.completed').length, 1)
  assert.deepEqual([...new Set(events.filter(event => event.type.startsWith('run.') || event.type === 'message.delta').map(event => event.runId))], [1])
  assert.equal(settled.status, 'idle')

  await service.close(); writer.close()
})

test('forks an independent session and navigates the active in-file branch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'webnovel-agent-branch-')); mkdirSync(join(root, '.webnovel'))
  const writer = new WriterStore(join(root, '.webnovel', 'writer.db')), backend = new FakeAgentBackend()
  const service = new PiSessionService(root, writer, backend)
  const session = await service.create()
  await service.promptAndWait(session.id, '第一条创作讨论')
  await service.promptAndWait(session.id, '第二条创作讨论')
  const state = await service.get(session.id)
  assert.equal(state.messages.length, 4)
  assert.equal(state.entry_ids.length, 4)

  const forked = await service.fork(session.id, state.entry_ids[2]!)
  assert.notEqual(forked.id, session.id)
  assert.match(forked.title, /分支/)
  assert.equal(service.list().length, 2)

  const originalLeaf = state.active_leaf_id!
  const branchPoint = state.entry_ids[1]!
  const navigated = await service.navigate(session.id, branchPoint)
  assert.equal(navigated.messages.length, 2)
  assert.equal(navigated.active_leaf_id, branchPoint)
  assert.ok(navigated.processing_logs.some(item => item.event_type === 'session.branch_navigated'))

  await service.promptAndWait(session.id, '改走另一条创作路线')
  const branched = await service.get(session.id)
  const findNode = (nodes: typeof branched.branch_tree, id: string): (typeof branched.branch_tree)[number] | undefined => {
    for (const node of nodes) { if (node.id === id) return node; const found = findNode(node.children, id); if (found) return found }
    return undefined
  }
  assert.equal(findNode(branched.branch_tree, branchPoint)?.children.length, 2)
  assert.match(JSON.stringify(branched.branch_tree), /改走另一条创作路线/)

  const restoredOriginal = await service.navigate(session.id, originalLeaf)
  assert.equal(restoredOriginal.active_leaf_id, originalLeaf)
  assert.equal(restoredOriginal.messages.length, 4)
  assert.match(JSON.stringify(restoredOriginal.messages), /第二条创作讨论/)

  await service.close(); writer.close()
})

test('shares concurrent session opens and recreates an idle live handle on demand', async () => {
  const root = mkdtempSync(join(tmpdir(), 'webnovel-agent-lifecycle-')); mkdirSync(join(root, '.webnovel'))
  const writer = new WriterStore(join(root, '.webnovel', 'writer.db'))
  const backend = new FakeAgentBackend(); backend.createDelayMs = 20
  const now = new Date().toISOString(), id = 'restored-session'
  writer.upsertAgentSession({
    id, project_root: root, session_file: '', mode: 'agent', status: 'idle', model_provider: '', model_id: '',
    thinking_level: 'medium', title: '恢复测试', last_error: '', created_at: now, updated_at: now, rag_enabled: 0, auto_approve: 0,
  })
  const service = new PiSessionService(root, writer, backend, undefined, undefined, { idleTimeoutMs: 15 })

  const [left, right] = await Promise.all([service.get(id), service.get(id)])
  assert.equal(left.id, id)
  assert.equal(right.id, id)
  assert.equal(backend.handles.length, 1)

  await new Promise(resolve => setTimeout(resolve, 30))
  await service.get(id)
  assert.equal(backend.handles.length, 2)

  await service.close(); writer.close()
})

test('steering and follow-up require an active run and are persisted as audit events', async () => {
  const root = mkdtempSync(join(tmpdir(), 'webnovel-agent-steer-')); mkdirSync(join(root, '.webnovel'))
  const writer = new WriterStore(join(root, '.webnovel', 'writer.db'))
  const backend = new FakeAgentBackend(); backend.promptDelayMs = 30
  const service = new PiSessionService(root, writer, backend)
  const session = await service.create()
  await assert.rejects(service.steer(session.id, 'too early'), /当前没有可引导/)
  await assert.rejects(service.followUp(session.id, 'too early'), /当前没有可追加/)

  await service.prompt(session.id, 'active task')
  await new Promise(resolve => setImmediate(resolve))
  await service.steer(session.id, '调整当前方向')
  await service.followUp(session.id, '完成后继续检查一致性')
  await new Promise(resolve => setTimeout(resolve, 40))
  const logs = (await service.get(session.id)).processing_logs
  assert.ok(logs.some(item => item.event_type === 'run.steered'))
  assert.ok(logs.some(item => item.event_type === 'run.follow_up_queued'))

  await service.close(); writer.close()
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
