import { AgentError } from './agent-errors.js'

export const WEBNOVEL_SAFE_TOOLS = [
  'story_status',
  'story_context',
  'story_search',
  'story_plan',
  'story_draft',
  'story_review',
  'story_propose_commit',
  'story_commit_with_approval',
  'story_backup',
  'story_file_list',
  'story_file_read',
  'story_file_write',
  'story_file_rename',
] as const

export const FORBIDDEN_RAW_TOOLS = ['bash', 'edit', 'write', 'read', 'grep', 'find', 'ls'] as const

export function assertSafeToolNames(names: string[]): void {
  const allowed = new Set<string>(WEBNOVEL_SAFE_TOOLS)
  const invalid = names.filter(name => !allowed.has(name))
  if (invalid.length) throw new AgentError('agent_forbidden', `禁止启用工具：${invalid.join(', ')}`, 403)
}
