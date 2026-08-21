import { randomUUID } from 'node:crypto'
import type { StableAgentEvent } from './pi-types.js'

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' ? value as Record<string, unknown> : {}

export function adaptPiEvent(sessionId: string, raw: Record<string, unknown>): StableAgentEvent | undefined {
  const sourceType = String(raw.type || '')
  let type: StableAgentEvent['type'] | undefined
  let data: Record<string, unknown> = { source_type: sourceType }

  if (sourceType === 'agent_start') type = 'run.started'
  else if (sourceType === 'agent_end') type = 'run.turn_completed'
  else if (sourceType === 'agent_settled') type = 'run.completed'
  else if (sourceType === 'message_start') { type = 'message.started'; data = { ...data, message: raw.message } }
  else if (sourceType === 'message_end') { type = 'message.completed'; data = { ...data, message: raw.message } }
  else if (sourceType === 'message_update') {
    const update = record(raw.assistantMessageEvent)
    if (update.type === 'text_delta') { type = 'message.delta'; data = { ...data, delta: String(update.delta || '') } }
    else if (update.type === 'thinking_delta') { type = 'thinking.delta'; data = { ...data, delta: String(update.delta || '') } }
    else return undefined
  } else if (sourceType === 'tool_execution_start') {
    type = 'tool.started'; data = { ...data, tool_call_id: raw.toolCallId, tool_name: raw.toolName, arguments: raw.args }
  } else if (sourceType === 'tool_execution_update') {
    type = 'tool.updated'; data = { ...data, tool_call_id: raw.toolCallId, tool_name: raw.toolName, partial_result: raw.partialResult }
  } else if (sourceType === 'tool_execution_end') {
    type = 'tool.completed'; data = { ...data, tool_call_id: raw.toolCallId, tool_name: raw.toolName, result: raw.result, is_error: Boolean(raw.isError) }
  } else if (sourceType === 'compaction_start' || sourceType === 'auto_compaction_start') type = 'context.compaction_started'
  else if (sourceType === 'compaction_end' || sourceType === 'auto_compaction_end') type = 'context.compaction_completed'
  else if (sourceType === 'auto_retry_end' && raw.success === false) { type = 'run.failed'; data = { ...data, error: String(raw.finalError || 'Agent run failed') } }
  else return undefined

  return { id: randomUUID(), session_id: sessionId, type, at: new Date().toISOString(), data }
}

