import { AgentError } from './agent-errors.js'

export class ProjectSessionLock {
  private readonly active = new Set<string>()

  async run<T>(projectRoot: string, operation: () => Promise<T>): Promise<T> {
    const key = projectRoot.toLowerCase()
    if (this.active.has(key)) throw new AgentError('agent_busy', '当前书项目已有写任务运行', 409)
    this.active.add(key)
    try { return await operation() } finally { this.active.delete(key) }
  }

  isLocked(projectRoot: string): boolean { return this.active.has(projectRoot.toLowerCase()) }
}
