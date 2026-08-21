export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type ThinkingLevel = typeof THINKING_LEVELS[number]
export type AgentMode = 'chat' | 'agent'

export interface AgentProviderInfo {
  id: string
  name: string
  configured: boolean
  source?: string
  credential_type?: 'api_key' | 'oauth'
  model_count: number
  supports_api_key: boolean
  supports_oauth: boolean
  oauth_name?: string
}

export type AgentAuthPrompt =
  | { type: 'text' | 'secret' | 'manual_code'; message: string; placeholder?: string }
  | { type: 'select'; message: string; options: readonly { id: string; label: string; description?: string }[] }

export type AgentAuthEvent =
  | { type: 'info' | 'progress'; message: string; links?: readonly { url: string; label?: string }[] }
  | { type: 'auth_url'; url: string; instructions?: string }
  | { type: 'device_code'; userCode: string; verificationUri: string; intervalSeconds?: number; expiresInSeconds?: number }

export interface AgentAuthInteraction {
  signal?: AbortSignal
  prompt(prompt: AgentAuthPrompt): Promise<string>
  notify(event: AgentAuthEvent): void
}

export interface AgentToolInfo {
  name: string
  description: string
  active: boolean
  source?: string
}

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
  active_tools?: string[] | null
}

export interface AgentBranchNode {
  id: string
  parent_id: string | null
  type: string
  role: string | null
  preview: string
  timestamp: string
  children: AgentBranchNode[]
}

export interface AgentSessionState extends AgentSessionRecord {
  is_streaming: boolean
  is_compacting: boolean
  queue_depth: number
  waiting_approval_count: number
  messages: unknown[]
  entry_ids: string[]
  active_leaf_id: string | null
  branch_tree: AgentBranchNode[]
  context_usage: unknown | null
  active_tools: string[]
  available_tools: AgentToolInfo[]
  processing_logs: Array<Record<string, unknown>>
}

export interface StableAgentEvent {
  id: string
  session_id: string
  type:
    | 'session.ready'
    | 'session.branch_changed'
    | 'session.model_changed'
    | 'session.thinking_changed'
    | 'session.tools_changed'
    | 'session.resources_reloaded'
    | 'session.renamed'
    | 'run.queued'
    | 'run.started'
    | 'run.turn_completed'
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
  entryIds: string[]
  activeLeafId: string | null
  branchTree: AgentBranchNode[]
  contextUsage: unknown | null
  model?: { provider: string; modelId: string }
  thinkingLevel: ThinkingLevel
  activeTools: string[]
  availableTools: AgentToolInfo[]
}

export interface AgentHandle {
  state(): AgentHandleState
  subscribe(listener: (event: Record<string, unknown>) => void): () => void
  prompt(message: string): Promise<void>
  steer(message: string): Promise<void>
  followUp(message: string): Promise<void>
  abort(): Promise<void>
  compact(instructions?: string): Promise<void>
  abortCompaction(): Promise<void>
  setModel(provider: string, modelId: string): Promise<void>
  setThinkingLevel(level: ThinkingLevel): Promise<void>
  setActiveTools(toolNames: string[]): Promise<void>
  setSessionName(name: string): Promise<void>
  navigate(entryId: string): Promise<{ cancelled: boolean }>
  fork(entryId: string): Promise<{ sessionId: string; sessionFile: string }>
  reload(): Promise<void>
  dispose(): void
}

export interface CreateAgentHandleOptions {
  sessionId: string
  projectRoot: string
  sessionDir: string
  sessionFile?: string
  model?: { provider: string; modelId: string }
  thinkingLevel: ThinkingLevel
  activeTools?: string[] | undefined
  tools: unknown[]
  systemPrompt: string
}

export interface AgentBackend {
  create(options: CreateAgentHandleOptions): Promise<AgentHandle>
  models(): Promise<AgentModelInfo[]>
  providers?(): Promise<AgentProviderInfo[]>
  setApiKey?(provider: string, apiKey: string): Promise<void>
  loginApiKey?(provider: string, apiKey: string): Promise<void>
  loginOAuth?(provider: string, interaction: AgentAuthInteraction): Promise<void>
  logoutProvider?(provider: string): Promise<void>
  modelsConfig?(): Promise<{ config: Record<string, unknown>; path: string }>
  saveModelsConfig?(config: Record<string, unknown>): Promise<void>
  discoverModels?(provider: string, config: Record<string, unknown>): Promise<{ models: Array<{ id: string; name: string }>; endpoint: string }>
  testModelConfig?(provider: string, providerConfig: Record<string, unknown>, model: Record<string, unknown>): Promise<Record<string, unknown>>
  modelSettings?(): Promise<Record<string, unknown>>
  saveModelSettings?(settings: { enabled_models?: string[] | undefined; default_provider?: string | undefined; default_model?: string | undefined; default_thinking_level?: ThinkingLevel | undefined }): Promise<void>
  modelCatalog?(query: string, provider?: string, baseUrl?: string, limit?: number): Promise<Record<string, unknown>>
  resources?(projectRoot: string): Promise<Record<string, unknown>>
  setSkillEnabled?(projectRoot: string, filePath: string, enabled: boolean): Promise<void>
  plugins?(projectRoot: string): Promise<Record<string, unknown>>
  managePlugin?(projectRoot: string, action: 'install' | 'remove' | 'update' | 'disable' | 'enable', source?: string, scope?: 'global' | 'project'): Promise<Record<string, unknown>>
  exportSessionHtml?(sessionFile: string): Promise<string>
  expandPrompt?(projectRoot: string, text: string): Promise<string>
  close(): Promise<void>
}
