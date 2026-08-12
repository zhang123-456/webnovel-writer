export type AgentErrorCode =
  | 'agent_bad_request'
  | 'agent_session_not_found'
  | 'agent_model_unavailable'
  | 'agent_busy'
  | 'agent_forbidden'
  | 'agent_approval_expired'
  | 'agent_approval_used'
  | 'agent_internal_error'

export class AgentError extends Error {
  constructor(readonly code: AgentErrorCode, message: string, readonly statusCode = 400) {
    super(message)
    this.name = 'AgentError'
  }
}

