import assert from 'node:assert/strict'
import test from 'node:test'
import { adaptPiEvent } from './pi-event-adapter.js'

test('maps Pi streaming and tool events to stable Writer events', () => {
  const delta = adaptPiEvent('session-1', { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '正文' } })
  assert.equal(delta?.type, 'message.delta')
  assert.equal(delta?.data.delta, '正文')

  const tool = adaptPiEvent('session-1', { type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'story_status', args: {} })
  assert.equal(tool?.type, 'tool.started')
  assert.equal(tool?.data.tool_name, 'story_status')
  assert.equal(adaptPiEvent('session-1', { type: 'unknown_future_event' }), undefined)
})

