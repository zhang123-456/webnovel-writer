import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { WriterStore } from '../server/writer-store.js'
import { ensureNovelIndexSchema } from '../server/novel-init-service.js'
import { AgentError } from './agent-errors.js'
import { contextualizeDisambiguationApproval, contextualizeFinalizeApproval, executeApproval } from './approval-executor.js'

test('records an explicit author resolution before clearing missed nodes for finalize', () => {
  const approval = {
    id: 'approval-1', session_id: 'session-1', project_root: 'project', operation: 'draft.finalize', status: 'pending' as const,
    payload: { chapter: 22, artifacts: { missed_nodes: ['钟嘉嘉互动未写'], extra_nodes: ['周薄森电话钩子'], chapter_meta: { override_count: 1 } } },
    result: {}, expires_at: '', created_at: '', resolved_at: '',
  }
  const resolved = contextualizeFinalizeApproval(approval, 'defer_next_chapter', '第23章补位')
  const artifacts = resolved.payload.artifacts as Record<string, any>
  assert.deepEqual(artifacts.missed_nodes, [])
  assert.equal(artifacts.chapter_meta.override_count, 2)
  assert.equal(artifacts.chapter_meta.missed_node_resolution.action, 'defer_next_chapter')
  assert.deepEqual(artifacts.chapter_meta.missed_node_resolution.nodes, ['钟嘉嘉互动未写'])
  assert.equal(artifacts.extra_nodes.at(-1).reason, '第23章补位')
})

test('records explicit entity choices before clearing pending disambiguation', () => {
  const approval = {
    id: 'approval-entity', session_id: 'session-1', project_root: 'project', operation: 'draft.finalize', status: 'pending' as const,
    payload: {
      chapter: 22,
      artifacts: {
        pending_disambiguation: [{ mention: '老周', reason: '与两个周姓角色都可能匹配' }],
        entity_deltas: [], chapter_meta: {},
      },
    },
    result: {}, expires_at: '', created_at: '', resolved_at: '',
  }
  const resolved = contextualizeDisambiguationApproval(approval, [{
    index: 0, action: 'link_existing', candidate_id: 'character-zhou-jianjun', candidate_name: '周建军', reason: '本章军旅上下文一致',
  }])
  const artifacts = resolved.payload.artifacts as Record<string, any>
  assert.deepEqual(artifacts.pending_disambiguation, [])
  assert.equal(artifacts.chapter_meta.disambiguation_resolutions[0].candidate_name, '周建军')
  assert.equal(artifacts.entity_deltas[0].action, 'link_existing')
  assert.match(artifacts.entity_deltas[0].reason, /军旅上下文/)
})

test('records an author custom disambiguation explanation', () => {
  const approval = {
    id: 'approval-custom-entity', session_id: 'session-1', project_root: 'project', operation: 'draft.finalize', status: 'pending' as const,
    payload: { chapter: 22, artifacts: { pending_disambiguation: [{ mention: '神秘老人' }], entity_deltas: [], chapter_meta: {} } },
    result: {}, expires_at: '', created_at: '', resolved_at: '',
  }
  const resolved = contextualizeDisambiguationApproval(approval, [{ index: 0, action: 'custom', reason: '不是钟嘉嘉爷爷，暂时作为身份未知的独立人物' }])
  const artifacts = resolved.payload.artifacts as Record<string, any>
  assert.deepEqual(artifacts.pending_disambiguation, [])
  assert.equal(artifacts.chapter_meta.disambiguation_resolutions[0].action, 'custom')
  assert.match(artifacts.entity_deltas[0].reason, /不是钟嘉嘉爷爷/)
})

test('finalize approval recommends review but permits an explicitly committed saved draft', async () => {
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

    const unreviewed = writer.saveDraft(root, 4, '未经深度审查但由作者确认的正文', 0)
    writer.saveReview(root, 4, { summary: '建议修改但不强制', blocking_count: 1, issues: [{ blocking: true, description: '节奏建议' }] }, unreviewed.revision)
    const reviewedWithWarning = writer.draft(root, 4)
    const unreviewedApproval = writer.createApproval('session-1', root, 'draft.finalize', {
      chapter: 4, expected_revision: reviewedWithWarning.revision, sha256: reviewedWithWarning.sha256,
      artifacts: { accepted_events: [], chapter_meta: {}, dominant_strand: 'quest', summary_text: '作者选择跳过深度审查' },
    })
    const unreviewedResult = await executeApproval(unreviewedApproval, writer)
    assert.equal(unreviewedResult.finalized, true)
    assert.equal(unreviewedResult.review_current, true)
    assert.equal(unreviewedResult.review_blocking_count, 1)
    assert.equal(unreviewedResult.review_recommendation_skipped, true)

    writer.saveDraft(root, 3, '审查后修改', draft.revision)
    const stale = writer.createApproval('session-1', root, 'draft.finalize', { chapter: 3, expected_revision: draft.revision })
    await assert.rejects(() => executeApproval(stale, writer), (error: unknown) => error instanceof AgentError && error.statusCode === 409)
  writer.close()
})
