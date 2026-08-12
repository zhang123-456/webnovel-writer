import assert from 'node:assert/strict'
import test from 'node:test'
import { AgentError } from './agent-errors.js'
import { assertSafeToolNames, WEBNOVEL_SAFE_TOOLS } from './tool-policy.js'

test('safe policy accepts only webnovel domain tools', () => {
  assert.doesNotThrow(() => assertSafeToolNames([...WEBNOVEL_SAFE_TOOLS]))
  assert.throws(() => assertSafeToolNames(['story_status', 'bash']), (error: unknown) => error instanceof AgentError && error.code === 'agent_forbidden')
})

