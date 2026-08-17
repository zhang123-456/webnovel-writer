export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type ThinkingLevel = typeof THINKING_LEVELS[number]
export type AgentMode = 'chat' | 'agent'

export interface AgentModelInfo {
  provider: string
  model_id: string
  name: string
  context_window?: number
  configured: boolean
}

export interface AgentSessionRecord {
  id: string
  project_root: string
  session_file: string
  mode: AgentMode
  status: 'idle' | 'running' | 'failed' | 'closed'
  model_provider: string
  model_id: string
  thinking_level: ThinkingLevel
  title: string
  last_error: string
  created_at: string
  updated_at: string
  rag_enabled: number
  auto_approve: number
}

export interface AgentSessionState extends AgentSessionRecord {
  is_streaming: boolean
  is_compacting: boolean
  queue_depth: number
  waiting_approval_count: number
  messages: unknown[]
  context_usage: unknown | null
  active_tools: string[]
  processing_logs: Array<Record<string, unknown>>
}

export interface StableAgentEvent {
  id: string
  session_id: string
  type:
    | 'session.ready'
    | 'run.queued'
    | 'run.started'
    | 'message.started'
    | 'message.delta'
    | 'message.completed'
    | 'thinking.delta'
    | 'tool.started'
    | 'tool.updated'
    | 'tool.completed'
     | 'approval.required'
     | 'approval.auto_started'
     | 'approval.resolved'
    | 'usage.updated'
    | 'context.compaction_started'
    | 'context.compaction_completed'
    | 'run.completed'
    | 'run.failed'
    | 'run.aborted'
    | 'session.closed'
  at: string
  data: Record<string, unknown>
}

export interface AgentHandleState {
  sessionId: string
  sessionFile: string
  isStreaming: boolean
  isCompacting: boolean
  messages: unknown[]
  contextUsage: unknown | null
  model?: { provider: string; modelId: string }
  thinkingLevel: ThinkingLevel
  activeTools: string[]
}

export interface AgentHandle {
  state(): AgentHandleState
  subscribe(listener: (event: Record<string, unknown>) => void): () => void
  prompt(message: string): Promise<void>
  steer(message: string): Promise<void>
  followUp(message: string): Promise<void>
  abort(): Promise<void>
  compact(instructions?: string): Promise<void>
  dispose(): void
}

export interface CreateAgentHandleOptions {
  sessionId: string
  projectRoot: string
  sessionDir: string
  sessionFile?: string
  model?: { provider: string; modelId: string }
  thinkingLevel: ThinkingLevel
  tools: unknown[]
  systemPrompt: string
}

export interface AgentBackend {
  create(options: CreateAgentHandleOptions): Promise<AgentHandle>
  models(): Promise<AgentModelInfo[]>
  setApiKey?(provider: string, apiKey: string): Promise<void>
  close(): Promise<void>
}
