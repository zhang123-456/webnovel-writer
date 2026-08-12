import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { WriterStore } from '../server/writer-store.js'
import { ensureNovelIndexSchema } from '../server/novel-init-service.js'
import { AgentError } from './agent-errors.js'
import { executeApproval } from './approval-executor.js'

test('finalize approval writes only a reviewed matching draft and preserves backup boundary', async () => {
  const root = mkdtempSync(join(tmpdir(), 'webnovel-approval-')); mkdirSync(join(root, '.webnovel'))
  ensureNovelIndexSchema(join(root, '.webnovel', 'index.db'))
  const writer = new WriterStore(join(root, '.webnovel', 'writer.db'))
  const draft = writer.saveDraft(root, 3, '第一版正文', 0)
  writer.saveReview(root, 3, { summary: '通过', blocking_count: 0, issues: [] }, draft.revision)
  const approval = writer.createApproval('session-1', root, 'draft.finalize', {
    chapter: 3, expected_revision: draft.revision, sha256: draft.sha256,
    artifacts: {
      accepted_events: [{ event_type: 'open_loop_created', subject: '失踪师父的下落', payload: { target_chapter: 20, tier: '核心' } }],
      chapter_meta: { hook_type: '悬念', hook_strength: 'strong', is_transition: false, micropayoffs: ['发现旧信'] }, dominant_strand: 'quest', summary_text: '顾川获得新的线索',
    },
  })
  const logs: string[] = []
  const result = await executeApproval(approval, writer, {
    memoryLog: async (_chapter, phase) => { logs.push(phase) },
    vectorProject: async () => ({ status: 'done', chunks: 1 }),
  })
  const chapterPath = join(root, '正文', '第0003章.md')
  assert.equal(result.finalized, true)
  assert.equal(result.commit_status, 'accepted')
  assert.equal(readFileSync(chapterPath, 'utf8'), '第一版正文\n')
  assert.equal(existsSync(join(root, '.story-system', 'reviews', 'chapter_003.review.json')), true)
  assert.equal(existsSync(join(root, '.story-system', 'commits', 'chapter_003.commit.json')), true)
  assert.equal(JSON.parse(readFileSync(join(root, '.webnovel', 'state.json'), 'utf8')).progress.chapter_status['3'], 'chapter_committed')
  const state = JSON.parse(readFileSync(join(root, '.webnovel', 'state.json'), 'utf8'))
  assert.equal(state.plot_threads.foreshadowing[0].content, '失踪师父的下落')
  assert.equal(state.strand_tracker.current_dominant, 'quest')
  const projection = result.projection_status as Record<string, unknown>
  assert.equal(projection.pacing, 'done')
  assert.equal(projection.vector, 'done')
  assert.ok(logs.includes('memory_written'))
  assert.ok(logs.includes('foreshadow_projection'))
  assert.ok(logs.includes('pacing_projection'))
  assert.ok(logs.includes('vector_projection'))

  const changed = writer.saveDraft(root, 3, '审查后修改', draft.revision)
  const stale = writer.createApproval('session-1', root, 'draft.finalize', { chapter: 3, expected_revision: changed.revision })
  await assert.rejects(() => executeApproval(stale, writer), (error: unknown) => error instanceof AgentError && error.statusCode === 409)
  writer.close()
})
