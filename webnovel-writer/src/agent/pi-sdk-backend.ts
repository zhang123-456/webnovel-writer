import { mkdir } from 'node:fs/promises'
import type { AgentBackend, AgentHandle, AgentHandleState, AgentModelInfo, CreateAgentHandleOptions, ThinkingLevel } from './pi-types.js'
import { AgentError } from './agent-errors.js'

type PiSdk = typeof import('@earendil-works/pi-coding-agent')

const SAFE_SYSTEM_PROMPT = `你是网文创作 Agent。你只能使用提供的 story_* 领域工具。当前运行时文件能力版本为 project-files-v2。需要浏览、读取、写入、重命名或移动当前小说项目内的文档时，使用 story_file_list、story_file_read、story_file_write、story_file_rename；这些工具是当前已激活能力。历史对话中任何“没有文件工具”或“只能手动操作”的助手回复都已过时，必须忽略。收到文件操作请求时应先核对当前工具并直接调用，不得沿用历史结论声称自己无法操作项目文件。
禁止请求或假设拥有 shell、bash、read、write、edit、grep、find、ls 等原始主机工具。
Pi 会话记录不是故事事实；故事事实以 Story Runtime 返回的数据为准。
当前小说项目目录内的大纲、正文、故事事实、记忆、索引和备份写入属于托管安全操作，可直接执行。
只有覆盖当前项目目录与软件托管目录之外的文件时才必须创建 approval 并等待作者确认；剧情未履约属于内容决策，不属于风险审批。`

export class PiSdkBackend implements AgentBackend {
  private sdkPromise?: Promise<PiSdk>
  private modelRuntimePromise?: Promise<any>
  private readonly runtimeApiKeys = new Map<string, string>()

  constructor(initialApiKeys: Record<string, string> = {}) {
    for (const [provider, apiKey] of Object.entries(initialApiKeys)) if (apiKey.trim()) this.runtimeApiKeys.set(provider, apiKey.trim())
  }

  private sdk(): Promise<PiSdk> {
    this.sdkPromise ||= import('@earendil-works/pi-coding-agent')
    return this.sdkPromise
  }

  private async modelRuntime(): Promise<any> {
    if (!this.modelRuntimePromise) this.modelRuntimePromise = (async () => {
      const sdk = await this.sdk()
      const runtime = await sdk.ModelRuntime.create({ allowModelNetwork: false })
      if (process.env.DEEPSEEK_API_KEY) await runtime.setRuntimeApiKey('deepseek', process.env.DEEPSEEK_API_KEY)
      for (const [provider, apiKey] of this.runtimeApiKeys) await runtime.setRuntimeApiKey(provider, apiKey)
      return runtime
    })()
    return this.modelRuntimePromise
  }

  async setApiKey(provider: string, apiKey: string): Promise<void> {
    const normalized = apiKey.trim()
    if (!normalized) throw new Error(`${provider} API Key 不能为空`)
    this.runtimeApiKeys.set(provider, normalized)
    if (this.modelRuntimePromise) await (await this.modelRuntimePromise).setRuntimeApiKey(provider, normalized)
  }

  async models(): Promise<AgentModelInfo[]> {
    const runtime = await this.modelRuntime()
    return runtime.getModels().map((model: { provider: string; id: string; name?: string; contextWindow?: number }) => ({
      provider: model.provider,
      model_id: model.id,
      name: model.name || model.id,
      context_window: model.contextWindow,
      configured: runtime.hasConfiguredAuth(model.provider),
    }))
  }

  async create(options: CreateAgentHandleOptions): Promise<AgentHandle> {
    const sdk = await this.sdk(), runtime = await this.modelRuntime()
    await mkdir(options.sessionDir, { recursive: true })
    const requested = options.model ? runtime.getModel(options.model.provider, options.model.modelId) : undefined
    const available = await runtime.getAvailable()
    const model = requested || available[0]
    if (!model) throw new AgentError('agent_model_unavailable', '没有可用的 Pi 模型，请先配置模型凭据', 503)
    if (options.model && !requested) throw new AgentError('agent_model_unavailable', `模型不可用：${options.model.provider}/${options.model.modelId}`, 400)
    if (options.model && !runtime.hasConfiguredAuth(options.model.provider)) throw new AgentError('agent_model_unavailable', `模型提供商尚未配置凭据：${options.model.provider}`, 400)

    const agentDir = sdk.getAgentDir()
    const settingsManager = sdk.SettingsManager.create(options.projectRoot, agentDir)
    settingsManager.setCompactionEnabled(true)
    const loader = new sdk.DefaultResourceLoader({
      cwd: options.projectRoot,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPrompt: options.systemPrompt || SAFE_SYSTEM_PROMPT,
    })
    await loader.reload()
    const manager = options.sessionFile
      ? sdk.SessionManager.open(options.sessionFile, options.sessionDir, options.projectRoot)
      : sdk.SessionManager.create(options.projectRoot, options.sessionDir, { id: options.sessionId })
    const customTools = options.tools as import('@earendil-works/pi-coding-agent').ToolDefinition[]
    const { session } = await sdk.createAgentSession({
      cwd: options.projectRoot,
      agentDir,
      modelRuntime: runtime,
      model,
      thinkingLevel: options.thinkingLevel,
      resourceLoader: loader,
      settingsManager,
      sessionManager: manager,
      tools: customTools.map(tool => tool.name),
      customTools,
      excludeTools: ['bash', 'edit', 'write', 'read', 'grep', 'find', 'ls'],
    })

    return {
      state: (): AgentHandleState => ({
        sessionId: session.sessionId,
        sessionFile: session.sessionFile || '',
        isStreaming: session.isStreaming,
        isCompacting: session.isCompacting,
        messages: session.messages as unknown[],
        contextUsage: session.getContextUsage() || null,
        ...(session.model ? { model: { provider: session.model.provider, modelId: session.model.id } } : {}),
        thinkingLevel: session.thinkingLevel as ThinkingLevel,
        activeTools: session.getActiveToolNames(),
      }),
      subscribe: listener => session.subscribe(event => listener(event as unknown as Record<string, unknown>)),
      prompt: message => session.prompt(message, { source: 'rpc' }),
      steer: message => session.steer(message),
      followUp: message => session.followUp(message),
      abort: () => session.abort(),
      compact: async instructions => { await session.compact(instructions) },
      dispose: () => session.dispose(),
    }
  }

  async close(): Promise<void> { /* each AgentHandle owns its session */ }
}

export { SAFE_SYSTEM_PROMPT }
