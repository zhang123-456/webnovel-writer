import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { WriterStore } from '../server/writer-store.js'
import { PiSessionService } from './pi-session-service.js'
import { FakeAgentBackend } from './testing/fake-agent-backend.js'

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
  assert.equal(created.rag_enabled, 0)
  assert.equal((await service.setRagEnabled(created.id, true)).rag_enabled, 1)
  assert.deepEqual(created.active_tools.sort(), ['story_backup', 'story_commit_with_approval', 'story_context', 'story_draft', 'story_plan', 'story_propose_commit', 'story_review', 'story_search', 'story_status'].sort())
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
