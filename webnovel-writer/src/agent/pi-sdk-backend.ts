import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import type { AgentAuthInteraction, AgentBackend, AgentBranchNode, AgentHandle, AgentHandleState, AgentModelInfo, AgentProviderInfo, CreateAgentHandleOptions, ThinkingLevel } from './pi-types.js'
import { AgentError } from './agent-errors.js'

const execFileAsync = promisify(execFile)

type PiSdk = typeof import('@earendil-works/pi-coding-agent')

const SAFE_SYSTEM_PROMPT = `你是网文创作 Agent。你只能使用当前会话已激活的 story_* 领域工具。当前运行时文件能力版本为 project-files-v2；可用工具集合以会话运行时状态为准。历史对话中任何“没有文件工具”或“只能手动操作”的助手回复都可能已经过时，必须忽略；收到文件操作请求时应先核对当前工具，不得沿用历史结论。
禁止请求或假设拥有 shell、bash、read、write、edit、grep、find、ls 等原始主机工具。
Pi 会话记录不是故事事实；故事事实以 Story Runtime 返回的数据为准。
当前小说项目目录内的大纲、正文、故事事实、记忆、索引和备份写入属于托管安全操作，可直接执行。
只有覆盖当前项目目录与软件托管目录之外的文件时才必须创建 approval 并等待作者确认；剧情未履约属于内容决策，不属于风险审批。`

const entryPreview = (entry: any): { role: string | null; preview: string } => {
  if (entry?.type === 'message') {
    const message = entry.message || {}, content = message.content
    const text = typeof content === 'string' ? content : Array.isArray(content)
      ? content.filter((item: any) => item?.type === 'text').map((item: any) => String(item.text || '')).join(' ')
      : ''
    return { role: String(message.role || '') || null, preview: text.replace(/\s+/g, ' ').trim().slice(0, 100) }
  }
  if (entry?.type === 'branch_summary' || entry?.type === 'compaction') return { role: null, preview: String(entry.summary || '').replace(/\s+/g, ' ').trim().slice(0, 100) }
  if (entry?.type === 'custom_message') {
    const content = entry.content
    const text = typeof content === 'string' ? content : Array.isArray(content) ? content.filter((item: any) => item?.type === 'text').map((item: any) => String(item.text || '')).join(' ') : ''
    return { role: 'user', preview: text.replace(/\s+/g, ' ').trim().slice(0, 100) }
  }
  return { role: null, preview: String(entry?.type || '') }
}

const mapBranchTree = (nodes: any[]): AgentBranchNode[] => nodes.map(node => {
  const label = entryPreview(node.entry)
  return {
    id: String(node.entry.id), parent_id: node.entry.parentId ? String(node.entry.parentId) : null,
    type: String(node.entry.type || 'unknown'), role: label.role, preview: label.preview,
    timestamp: String(node.entry.timestamp || ''), children: mapBranchTree(Array.isArray(node.children) ? node.children : []),
  }
})

type PluginScope = 'global' | 'project'
const packageSource = (entry: any): string => typeof entry === 'string' ? entry : String(entry?.source || '')
const emptyPluginCounts = () => ({ extensions: 0, skills: 0, prompts: 0, themes: 0 })
const isDisabledPlugin = (entry: any): boolean => Boolean(entry && typeof entry === 'object' && ['extensions', 'skills', 'prompts', 'themes'].every(key => Array.isArray(entry[key]) && entry[key].length === 0))
const pluginKey = (source: string, scope: PluginScope) => `${scope}\0${source}`

function setPluginDisabled(settingsManager: any, source: string, scope: PluginScope, disabled: boolean): boolean {
  const current = (scope === 'project' ? settingsManager.getProjectSettings().packages : settingsManager.getGlobalSettings().packages) || []
  let changed = false
  const next = current.map((entry: any) => {
    if (packageSource(entry) !== source) return entry
    changed = true
    return disabled
      ? { ...(typeof entry === 'string' ? { source: entry } : entry), extensions: [], skills: [], prompts: [], themes: [] }
      : packageSource(entry)
  })
  if (!changed) return false
  if (scope === 'project') settingsManager.setProjectPackages(next)
  else settingsManager.setPackages(next)
  return true
}

async function pluginMetadata(installedPath?: string): Promise<Record<string, unknown>> {
  if (!installedPath) return {}
  try {
    const parsed = JSON.parse(await readFile(join(installedPath, 'package.json'), 'utf8'))
    return { package_name: parsed.name || '', version: parsed.version || '' }
  } catch { return {} }
}

function patchExportHtml(html: string): string {
  const normalize = (value: string) => value.replace(/\r\n/g, '\n')
  const replaceRequired = (source: string, name: string, search: string, replacement: string) => {
    const normalizedSearch = normalize(search), matches = source.split(normalizedSearch).length - 1
    if (matches !== 1) throw new AgentError('agent_internal_error', `导出 HTML 补丁失败：${name}`, 500)
    return source.replace(normalizedSearch, normalize(replacement))
  }
  html = normalize(html)
  html = replaceRequired(html, 'sortChildren', `        function sortChildren(node) {
          node.children.sort((a, b) =>
            new Date(a.entry.timestamp).getTime() - new Date(b.entry.timestamp).getTime()
          );
          node.children.forEach(sortChildren);
        }`, `        function sortChildren(root) {
          const stack = [root];
          while (stack.length) {
            const node = stack.pop();
            node.children.sort((a, b) =>
              new Date(a.entry.timestamp).getTime() - new Date(b.entry.timestamp).getTime()
            );
            for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
          }
        }`)
  html = replaceRequired(html, 'mapNodes', `          function mapNodes(node) {
            treeNodeMap.set(node.entry.id, node);
            node.children.forEach(mapNodes);
          }
          tree.forEach(mapNodes);`, `          const stack = [...tree].reverse();
          while (stack.length) {
            const node = stack.pop();
            treeNodeMap.set(node.entry.id, node);
            for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
          }`)
  return replaceRequired(html, 'markActive', `        function markActive(node) {
          let has = activePathIds.has(node.entry.id);
          for (const child of node.children) {
            if (markActive(child)) has = true;
          }
          containsActive.set(node, has);
          return has;
        }`, `        function markActive(root) {
          const stack1 = [root], stack2 = [];
          while (stack1.length) {
            const node = stack1.pop(); stack2.push(node);
            for (const child of node.children) stack1.push(child);
          }
          while (stack2.length) {
            const node = stack2.pop();
            let has = activePathIds.has(node.entry.id);
            for (const child of node.children) if (containsActive.get(child)) has = true;
            containsActive.set(node, has);
          }
        }`)
}

export class PiSdkBackend implements AgentBackend {
  private sdkPromise?: Promise<PiSdk>
  private modelRuntimePromise: Promise<any> | undefined
  private modelsPath?: string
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
      this.modelsPath ||= join(sdk.getAgentDir(), 'models.json')
      const runtime = await sdk.ModelRuntime.create({ allowModelNetwork: false, modelsPath: this.modelsPath })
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

  async providers(): Promise<AgentProviderInfo[]> {
    const runtime = await this.modelRuntime()
    const credentialTypes = new Map<string, 'api_key' | 'oauth'>((await runtime.listCredentials()).map((item: any) => [String(item.providerId), item.type]))
    const seen = new Set<string>()
    return runtime.getProviders().filter((provider: any) => {
      if (seen.has(String(provider.id))) return false
      seen.add(String(provider.id)); return true
    }).map((provider: any) => {
      const status = runtime.getProviderAuthStatus(provider.id), credentialType = credentialTypes.get(String(provider.id))
      return {
        id: String(provider.id), name: String(provider.name || provider.id), configured: Boolean(status.configured),
        ...(status.source ? { source: String(status.source) } : {}), ...(credentialType ? { credential_type: credentialType } : {}),
        model_count: runtime.getModels(provider.id).length, supports_api_key: Boolean(provider.auth?.apiKey?.login),
        supports_oauth: Boolean(provider.auth?.oauth?.login), ...(provider.auth?.oauth?.name ? { oauth_name: String(provider.auth.oauth.name) } : {}),
      }
    }).sort((left: AgentProviderInfo, right: AgentProviderInfo) => Number(right.configured) - Number(left.configured) || left.name.localeCompare(right.name))
  }

  async loginApiKey(provider: string, apiKey: string): Promise<void> {
    const normalized = apiKey.trim()
    if (!normalized) throw new AgentError('agent_bad_request', 'API Key 不能为空', 400)
    const runtime = await this.modelRuntime()
    const definition = runtime.getProvider(provider)
    if (!definition) throw new AgentError('agent_bad_request', `未知模型提供商：${provider}`, 404)
    if (!definition.auth?.apiKey?.login) throw new AgentError('agent_bad_request', `${definition.name || provider} 不支持 API Key 登录`, 400)
    let submitted = false
    await runtime.login(provider, 'api_key', {
      notify: () => {},
      prompt: async (prompt: any) => {
        if (prompt.type === 'select') {
          const option = prompt.options.find((item: any) => item.id === 'api-key' || item.id === 'bearer-token')
          if (option) return option.id
          throw new AgentError('agent_bad_request', `${definition.name || provider} 需要额外的交互式认证配置`, 400)
        }
        if (!submitted && prompt.type === 'secret') { submitted = true; return normalized }
        throw new AgentError('agent_bad_request', `${definition.name || provider} 需要额外的认证字段，当前界面暂不支持`, 400)
      },
    })
  }

  async loginOAuth(provider: string, interaction: AgentAuthInteraction): Promise<void> {
    const runtime = await this.modelRuntime()
    const definition = runtime.getProvider(provider)
    if (!definition) throw new AgentError('agent_bad_request', `未知模型提供商：${provider}`, 404)
    if (!definition.auth?.oauth?.login) throw new AgentError('agent_bad_request', `${definition.name || provider} 不支持 OAuth 登录`, 400)
    await runtime.login(provider, 'oauth', interaction)
  }

  async logoutProvider(provider: string): Promise<void> {
    const runtime = await this.modelRuntime()
    if (!runtime.getProvider(provider)) throw new AgentError('agent_bad_request', `未知模型提供商：${provider}`, 404)
    this.runtimeApiKeys.delete(provider)
    await runtime.logout(provider)
  }

  async modelsConfig(): Promise<{ config: Record<string, unknown>; path: string }> {
    await this.modelRuntime()
    try {
      const raw = await readFile(this.modelsPath!, 'utf8'), parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('models.json 顶层必须是对象')
      return { config: parsed, path: this.modelsPath! }
    } catch (error: any) {
      if (error?.code === 'ENOENT') return { config: { providers: {} }, path: this.modelsPath! }
      throw new AgentError('agent_bad_request', `无法读取 models.json：${error instanceof Error ? error.message : String(error)}`, 400)
    }
  }

  async saveModelsConfig(config: Record<string, unknown>): Promise<void> {
    await this.modelRuntime()
    const providers = config.providers
    if (providers !== undefined && (!providers || typeof providers !== 'object' || Array.isArray(providers))) throw new AgentError('agent_bad_request', 'models.json providers 必须是对象', 400)
    const temporary = `${this.modelsPath!}.${process.pid}.${Date.now()}.tmp`
    await mkdir(dirname(this.modelsPath!), { recursive: true })
    try {
      await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      const sdk = await this.sdk(), testRuntime = await sdk.ModelRuntime.create({ allowModelNetwork: false, modelsPath: temporary })
      const error = testRuntime.getError()
      if (error) throw new AgentError('agent_bad_request', error, 400)
      await rename(temporary, this.modelsPath!)
      this.modelRuntimePromise = undefined
      await this.modelRuntime()
    } finally { await rm(temporary, { force: true }).catch(() => {}) }
  }

  async discoverModels(provider: string, config: Record<string, unknown>): Promise<{ models: Array<{ id: string; name: string }>; endpoint: string }> {
    const baseUrl = typeof config.baseUrl === 'string' ? config.baseUrl.trim() : ''
    if (!baseUrl) throw new AgentError('agent_bad_request', 'Base URL 不能为空', 400)
    let endpoint: URL
    try {
      const base = new URL(baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`)
      endpoint = new URL(base.pathname.endsWith('/v1/') || base.pathname.endsWith('/v1') ? 'models' : 'v1/models', base)
    } catch { throw new AgentError('agent_bad_request', 'Base URL 无效', 400) }
    const api = typeof config.api === 'string' ? config.api : 'openai-completions'
    const runtime = await this.modelRuntime(), auth = await runtime.getAuth(provider).catch(() => undefined)
    const headers = new Headers(config.headers && typeof config.headers === 'object' ? config.headers as Record<string, string> : {})
    headers.set('Accept', 'application/json')
    const key = auth?.auth?.apiKey
    if (key && !headers.has('Authorization')) {
      if (api === 'anthropic-messages') { headers.set('x-api-key', key); headers.set('anthropic-version', '2023-06-01') }
      else if (api === 'google-generative-ai') headers.set('x-goog-api-key', key)
      else headers.set('Authorization', `Bearer ${key}`)
    }
    const response = await fetch(endpoint, { headers, signal: AbortSignal.timeout(20_000) }), text = await response.text()
    if (!response.ok) throw new AgentError('agent_internal_error', text.slice(0, 500) || `上游返回 HTTP ${response.status}`, 502)
    let payload: any
    try { payload = JSON.parse(text) } catch { throw new AgentError('agent_internal_error', '上游模型列表不是有效 JSON', 502) }
    const rows = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : []
    const models = rows.map((item: any) => typeof item === 'string' ? { id: item, name: item } : { id: String(item?.id || item?.name || ''), name: String(item?.name || item?.display_name || item?.id || '') }).filter((item: any) => item.id)
    if (!models.length) throw new AgentError('agent_internal_error', '上游响应中没有发现模型', 502)
    return { models, endpoint: endpoint.toString() }
  }

  async testModelConfig(provider: string, providerConfig: Record<string, unknown>, model: Record<string, unknown>): Promise<Record<string, unknown>> {
    const modelId = typeof model.id === 'string' ? model.id.trim() : ''
    if (!modelId) throw new AgentError('agent_bad_request', 'Model ID 不能为空', 400)
    const sdk = await this.sdk(), temporary = join((await import('node:os')).tmpdir(), `writer-model-test-${process.pid}-${Date.now()}.json`)
    try {
      await writeFile(temporary, JSON.stringify({ providers: { [provider]: { ...providerConfig, models: [{ ...model, id: modelId }] } } }))
      const runtime = await sdk.ModelRuntime.create({ modelsPath: temporary }), error = runtime.getError(), candidate = runtime.getModel(provider, modelId)
      if (error) return { ok: false, error }
      if (!candidate) return { ok: false, error: `模型不存在：${provider}/${modelId}` }
      const startedAt = Date.now(), resolved = await runtime.getAuth(candidate)
      if (!resolved) return { ok: false, error: `没有找到 ${provider} 的认证配置` }
      const message = await runtime.completeSimple(candidate, { messages: [{ role: 'user', content: 'Reply with OK only.', timestamp: Date.now() }] }, { maxTokens: 16, maxRetries: 0, timeoutMs: 20_000, signal: AbortSignal.timeout(20_000) })
      const responseText = Array.isArray(message.content) ? message.content.filter((part: any) => part.type === 'text').map((part: any) => part.text).join('').slice(0, 300) : ''
      return message.stopReason === 'error' || message.stopReason === 'aborted' ? { ok: false, error: message.errorMessage || '模型测试失败', latencyMs: Date.now() - startedAt } : { ok: true, latencyMs: Date.now() - startedAt, responseText }
    } finally { await rm(temporary, { force: true }).catch(() => {}) }
  }

  async modelSettings(): Promise<Record<string, unknown>> {
    const sdk = await this.sdk(), runtime = await this.modelRuntime(), settings = sdk.SettingsManager.create(process.cwd(), sdk.getAgentDir())
    const patterns = settings.getEnabledModels() || [], resolved = patterns.length ? await sdk.resolveModelScopeWithDiagnostics(patterns, runtime) : { scopedModels: [], diagnostics: [] }
    const visible = resolved.scopedModels.length ? resolved.scopedModels : runtime.getModels().map((model: any) => ({ model }))
    return {
      enabled_models: patterns, default_provider: settings.getDefaultProvider() || '', default_model: settings.getDefaultModel() || '',
      default_thinking_level: settings.getDefaultThinkingLevel() || 'medium',
      visible_models: visible.map((item: any) => ({ provider: item.model.provider, model_id: item.model.id, name: item.model.name || item.model.id, ...(item.thinkingLevel ? { thinking_level: item.thinkingLevel } : {}) })),
      warnings: resolved.diagnostics.map((item: any) => item.message),
    }
  }

  async saveModelSettings(input: { enabled_models?: string[]; default_provider?: string; default_model?: string; default_thinking_level?: ThinkingLevel }): Promise<void> {
    const sdk = await this.sdk(), runtime = await this.modelRuntime(), settings = sdk.SettingsManager.create(process.cwd(), sdk.getAgentDir())
    const patterns = input.enabled_models?.map(item => item.trim()).filter(Boolean)
    if (patterns?.length) await sdk.resolveModelScopeWithDiagnostics(patterns, runtime)
    settings.setEnabledModels(patterns?.length ? patterns : undefined)
    if (input.default_provider && input.default_model) {
      if (!runtime.getModel(input.default_provider, input.default_model)) throw new AgentError('agent_model_unavailable', `默认模型不存在：${input.default_provider}/${input.default_model}`, 400)
      settings.setDefaultModelAndProvider(input.default_provider, input.default_model)
    }
    if (input.default_thinking_level) settings.setDefaultThinkingLevel(input.default_thinking_level)
  }

  async modelCatalog(query: string, provider = '', baseUrl = '', limit = 30): Promise<Record<string, unknown>> {
    const response = await fetch('https://models.dev/api.json', { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(15_000) })
    if (!response.ok) throw new AgentError('agent_internal_error', `models.dev 返回 HTTP ${response.status}`, 502)
    const payload: any = await response.json(), needle = query.trim().toLowerCase(), rows: any[] = []
    for (const [providerId, definition] of Object.entries(payload || {}) as Array<[string, any]>) {
      const providerName = String(definition?.name || providerId), providerBaseUrl = String(definition?.api || definition?.baseUrl || '')
      for (const [id, model] of Object.entries(definition?.models || {}) as Array<[string, any]>) {
        if (needle && !`${id} ${model?.name || ''} ${providerId} ${providerName}`.toLowerCase().includes(needle)) continue
        rows.push({ provider_id: providerId, provider_name: providerName, provider_base_url: providerBaseUrl, id, name: String(model?.name || id), reasoning: Boolean(model?.reasoning), input: Array.isArray(model?.modalities?.input) ? model.modalities.input : ['text'], context_window: Number(model?.limit?.context || 0) || undefined, max_tokens: Number(model?.limit?.output || 0) || undefined, cost: { input: Number(model?.cost?.input || 0), output: Number(model?.cost?.output || 0), cacheRead: Number(model?.cost?.cache_read || 0), cacheWrite: Number(model?.cost?.cache_write || 0) } })
        if (rows.length >= Math.min(Math.max(limit, 1), 100)) break
      }
      if (rows.length >= Math.min(Math.max(limit, 1), 100)) break
    }
    const preferred = rows.find(item => (provider && item.provider_id === provider) || (baseUrl && item.provider_base_url && item.provider_base_url.replace(/\/$/, '') === baseUrl.replace(/\/$/, ''))) || rows[0]
    return { models: rows, recommendation: preferred || null, source: 'https://models.dev/api.json' }
  }

  async models(): Promise<AgentModelInfo[]> {
    const runtime = await this.modelRuntime()
    const sdk = await this.sdk(), settings = sdk.SettingsManager.create(process.cwd(), sdk.getAgentDir()), patterns = settings.getEnabledModels() || []
    const resolved = patterns.length ? await sdk.resolveModelScopeWithDiagnostics(patterns, runtime) : undefined
    const source = resolved?.scopedModels.length ? resolved.scopedModels.map((item: any) => item.model) : runtime.getModels()
    return source.map((model: { provider: string; id: string; name?: string; contextWindow?: number }) => ({
      provider: model.provider, model_id: model.id, name: model.name || model.id, context_window: model.contextWindow,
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
      noContextFiles: true,
      systemPrompt: options.systemPrompt || SAFE_SYSTEM_PROMPT,
    })
    await loader.reload()
    const manager = options.sessionFile
      ? sdk.SessionManager.open(options.sessionFile, options.sessionDir, options.projectRoot)
      : sdk.SessionManager.create(options.projectRoot, options.sessionDir, { id: options.sessionId })
    const customTools = options.tools as import('@earendil-works/pi-coding-agent').ToolDefinition[]
    const registeredToolNames = new Set(customTools.map(tool => tool.name))
    const activeTools = options.activeTools === undefined ? [...registeredToolNames] : options.activeTools.filter(name => registeredToolNames.has(name))
    const { session } = await sdk.createAgentSession({
      cwd: options.projectRoot,
      agentDir,
      modelRuntime: runtime,
      model,
      thinkingLevel: options.thinkingLevel,
      resourceLoader: loader,
      settingsManager,
      sessionManager: manager,
      tools: activeTools,
      customTools,
      excludeTools: ['bash', 'edit', 'write', 'read', 'grep', 'find', 'ls'],
    })
    const toolState = () => {
      const active = new Set(session.getActiveToolNames())
      return session.getAllTools().map((tool: any) => ({ name: String(tool.name), description: String(tool.description || ''), active: active.has(String(tool.name)), ...(tool.sourceInfo?.source ? { source: String(tool.sourceInfo.source) } : {}) }))
    }

    return {
      state: (): AgentHandleState => ({
        sessionId: session.sessionId,
        sessionFile: session.sessionFile || '',
        isStreaming: session.isStreaming,
        isCompacting: session.isCompacting,
        messages: session.messages as unknown[],
        entryIds: session.sessionManager.buildContextEntries().flatMap((entry: { type: string; id: string; retainedTail?: unknown[] }) => {
          if (entry.type === 'message' || entry.type === 'branch_summary' || entry.type === 'custom_message') return [entry.id]
          if (entry.type === 'compaction') return Array(1 + (Array.isArray(entry.retainedTail) ? entry.retainedTail.length : 0)).fill(entry.id)
          return []
        }),
        activeLeafId: session.sessionManager.getLeafId() || null,
        branchTree: mapBranchTree(session.sessionManager.getTree()),
        contextUsage: session.getContextUsage() || null,
        ...(session.model ? { model: { provider: session.model.provider, modelId: session.model.id } } : {}),
        thinkingLevel: session.thinkingLevel as ThinkingLevel,
        activeTools: session.getActiveToolNames(),
        availableTools: toolState(),
      }),
      subscribe: listener => session.subscribe(event => listener(event as unknown as Record<string, unknown>)),
      prompt: message => session.prompt(message, { source: 'rpc' }),
      steer: message => session.steer(message),
      followUp: message => session.followUp(message),
      abort: () => session.abort(),
      compact: async instructions => { await session.compact(instructions) },
      abortCompaction: async () => { session.abortCompaction() },
      setModel: async (provider, modelId) => {
        const next = runtime.getModel(provider, modelId)
        if (!next) throw new AgentError('agent_model_unavailable', `模型不可用：${provider}/${modelId}`, 400)
        if (!runtime.hasConfiguredAuth(provider)) throw new AgentError('agent_model_unavailable', `模型提供商尚未配置凭据：${provider}`, 400)
        await session.setModel(next)
      },
      setThinkingLevel: async level => { session.setThinkingLevel(level) },
      setActiveTools: async toolNames => { session.setActiveToolsByName(toolNames) },
      setSessionName: async name => { session.setSessionName(name) },
      navigate: entryId => session.navigateTree(entryId, {}).then(result => ({ cancelled: result.cancelled })),
      reload: () => session.reload(),
      fork: async entryId => {
        const sessionManager = session.sessionManager
        const currentSessionFile = session.sessionFile
        if (!sessionManager.isPersisted() || !currentSessionFile) throw new AgentError('agent_bad_request', '当前会话尚未持久化，不能创建分支会话', 409)
        const entry = sessionManager.getEntry(entryId)
        if (!entry) throw new AgentError('agent_bad_request', '无效的会话消息节点', 400)
        let sessionFile: string
        if (!entry.parentId) {
          const forked = sdk.SessionManager.create(sessionManager.getCwd(), sessionManager.getSessionDir())
          forked.newSession({ parentSession: currentSessionFile })
          sessionFile = forked.getSessionFile() || ''
        } else {
          const source = sdk.SessionManager.open(currentSessionFile, sessionManager.getSessionDir(), sessionManager.getCwd())
          sessionFile = source.createBranchedSession(entry.parentId) || ''
        }
        if (!sessionFile) throw new AgentError('agent_internal_error', '创建分支会话失败', 500)
        const forked = sdk.SessionManager.open(sessionFile, sessionManager.getSessionDir(), sessionManager.getCwd())
        return { sessionId: forked.getSessionId(), sessionFile }
      },
      dispose: () => session.dispose(),
    }
  }

  async resources(projectRoot: string): Promise<Record<string, unknown>> {
    const sdk = await this.sdk(), agentDir = sdk.getAgentDir(), settingsManager = sdk.SettingsManager.create(projectRoot, agentDir)
    const loader = new sdk.DefaultResourceLoader({ cwd: projectRoot, agentDir, settingsManager, noExtensions: true, noContextFiles: true })
    await loader.reload()
    const skills = loader.getSkills(), prompts = loader.getPrompts(), themes = loader.getThemes()
    return {
      skills: skills.skills.map((skill: any) => ({ name: skill.name, description: skill.description, file_path: skill.filePath, base_dir: skill.baseDir, source: skill.sourceInfo?.source || '', scope: skill.sourceInfo?.scope || '', enabled: !skill.disableModelInvocation })),
      prompt_templates: prompts.prompts.map((prompt: any) => ({ name: prompt.name, description: prompt.description, argument_hint: prompt.argumentHint || '', file_path: prompt.filePath, source: prompt.sourceInfo?.source || '', scope: prompt.sourceInfo?.scope || '' })),
      themes: themes.themes.map((theme: any) => ({ name: theme.name || theme.id || '', file_path: theme.filePath || '', source: theme.sourceInfo?.source || '', scope: theme.sourceInfo?.scope || '' })),
      diagnostics: [...skills.diagnostics, ...prompts.diagnostics, ...themes.diagnostics].map((item: any) => ({ type: item.type || 'warning', message: item.message || String(item), path: item.path || '' })),
    }
  }

  async setSkillEnabled(projectRoot: string, filePath: string, enabled: boolean): Promise<void> {
    const sdk = await this.sdk(), requested = resolve(filePath)
    if (!existsSync(requested)) throw new AgentError('agent_session_not_found', '技能文件不存在', 404)
    const allowedRoots = [projectRoot, sdk.getAgentDir(), join(homedir(), '.agents', 'skills')].filter(root => existsSync(root)).map(root => realpathSync(root))
    const realTarget = realpathSync(requested)
    if (!allowedRoots.some(root => realTarget === root || realTarget.startsWith(`${root}${sep}`))) throw new AgentError('agent_forbidden', '技能文件不在允许的项目或 Pi 资源目录内', 403)
    if (!realTarget.toLowerCase().endsWith('.md')) throw new AgentError('agent_bad_request', '技能文件必须是 Markdown 文件', 400)
    const content = await readFile(realTarget, 'utf8'), key = 'disable-model-invocation'
    const { frontmatter } = sdk.parseFrontmatter<Record<string, unknown>>(content)
    const alreadySet = Boolean(frontmatter[key])
    let updated = content
    if (!enabled && !alreadySet) {
      updated = content.replace(/^---\r?\n/, `---\n${key}: true\n`)
      if (updated === content) updated = `---\n${key}: true\n---\n${content}`
    } else if (enabled && alreadySet) updated = content.replace(new RegExp(`^${key}\\s*:.*\\r?\\n`, 'm'), '')
    await writeFile(realTarget, updated, 'utf8')
  }

  async plugins(projectRoot: string): Promise<Record<string, unknown>> {
    const sdk = await this.sdk(), agentDir = sdk.getAgentDir(), settingsManager = sdk.SettingsManager.create(projectRoot, agentDir)
    const packageManager = new sdk.DefaultPackageManager({ cwd: projectRoot, agentDir, settingsManager })
    const disabled = new Map<string, boolean>()
    for (const entry of settingsManager.getGlobalSettings().packages || []) disabled.set(pluginKey(packageSource(entry), 'global'), isDisabledPlugin(entry))
    for (const entry of settingsManager.getProjectSettings().packages || []) disabled.set(pluginKey(packageSource(entry), 'project'), isDisabledPlugin(entry))
    const diagnostics: Array<Record<string, unknown>> = []
    let resolved: any = { extensions: [], skills: [], prompts: [], themes: [] }
    try { resolved = await packageManager.resolve(async (source: string) => { diagnostics.push({ type: 'warning', source, message: '包已配置但尚未安装' }); return 'skip' }) }
    catch (error) { diagnostics.push({ type: 'error', message: error instanceof Error ? error.message : String(error) }) }
    const counts = new Map<string, ReturnType<typeof emptyPluginCounts>>()
    for (const kind of ['extensions', 'skills', 'prompts', 'themes'] as const) {
      for (const resource of resolved[kind] || []) {
        const scope: PluginScope = resource.metadata?.scope === 'project' ? 'project' : 'global'
        const source = String(resource.metadata?.source || '')
        if (!source) continue
        const key = pluginKey(source, scope), value = counts.get(key) || emptyPluginCounts()
        value[kind] = (value[kind] || 0) + 1; counts.set(key, value)
      }
    }
    const packages = await Promise.all(packageManager.listConfiguredPackages().map(async (item: any) => {
      const scope: PluginScope = item.scope === 'project' ? 'project' : 'global', source = String(item.source || ''), key = pluginKey(source, scope)
      const resourceCounts = counts.get(key) || emptyPluginCounts(), disabledNow = disabled.get(key) || false, metadata = await pluginMetadata(item.installedPath)
      const resourceCount = Object.values(resourceCounts).reduce((sum, value) => sum + value, 0)
      return { source, scope, filtered: Boolean(item.filtered), disabled: disabledNow, installed_path: item.installedPath || '', ...metadata, counts: resourceCounts, status: disabledNow ? 'disabled' : resourceCount > 0 ? 'loaded' : item.installedPath ? 'installed' : 'missing' }
    }))
    const totals = packages.reduce((sum: Record<string, number>, item: any) => {
      for (const kind of ['extensions', 'skills', 'prompts', 'themes']) sum[kind] = (sum[kind] || 0) + Number(item.counts[kind] || 0)
      return sum
    }, emptyPluginCounts() as Record<string, number>)
    return { packages, totals, diagnostics }
  }

  async managePlugin(projectRoot: string, action: 'install' | 'remove' | 'update' | 'disable' | 'enable', source = '', scope: PluginScope = 'global'): Promise<Record<string, unknown>> {
    const sdk = await this.sdk(), agentDir = sdk.getAgentDir(), settingsManager = sdk.SettingsManager.create(projectRoot, agentDir)
    const packageManager = new sdk.DefaultPackageManager({ cwd: projectRoot, agentDir, settingsManager })
    if (action === 'install') {
      if (!source.trim()) throw new AgentError('agent_bad_request', '插件来源不能为空', 400)
      await packageManager.installAndPersist(source.trim(), { local: scope === 'project' })
    } else if (action === 'remove') {
      if (!source.trim()) throw new AgentError('agent_bad_request', '插件来源不能为空', 400)
      await packageManager.removeAndPersist(source.trim(), { local: scope === 'project' })
    } else if (action === 'update') await packageManager.update(source.trim() || undefined)
    else {
      if (!source.trim()) throw new AgentError('agent_bad_request', '插件来源不能为空', 400)
      if (!setPluginDisabled(settingsManager, source.trim(), scope, action === 'disable')) throw new AgentError('agent_session_not_found', `插件未配置：${source}`, 404)
      await settingsManager.flush()
    }
    return this.plugins(projectRoot)
  }

  async exportSessionHtml(sessionFile: string): Promise<string> {
    const sdk = await this.sdk(), output = join(tmpdir(), `writer-session-export-${process.pid}-${randomUUID()}.html`)
    try {
      const cliPath = join(sdk.getPackageDir(), 'dist', 'cli.js')
      if (existsSync(cliPath)) await execFileAsync(process.execPath, [cliPath, '--export', sessionFile, output], { cwd: process.cwd(), timeout: 30_000, env: { ...process.env, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1' }, maxBuffer: 1024 * 1024 })
      else {
        const exporter = await import(pathToFileURL(join(sdk.getPackageDir(), 'dist', 'core', 'export-html', 'index.js')).href) as { exportFromFile(input: string, output: string): Promise<string> }
        await exporter.exportFromFile(sessionFile, output)
      }
      return patchExportHtml(await readFile(output, 'utf8'))
    } finally { await rm(output, { force: true }).catch(() => {}) }
  }

  async expandPrompt(projectRoot: string, text: string): Promise<string> {
    if (!text.startsWith('/')) return text
    const sdk = await this.sdk(), agentDir = sdk.getAgentDir(), settingsManager = sdk.SettingsManager.create(projectRoot, agentDir)
    const loader = new sdk.DefaultResourceLoader({ cwd: projectRoot, agentDir, settingsManager, noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true })
    await loader.reload()
    const helper = await import(pathToFileURL(join(sdk.getPackageDir(), 'dist', 'core', 'prompt-templates.js')).href) as { expandPromptTemplate(text: string, templates: unknown[]): string }
    return helper.expandPromptTemplate(text, loader.getPrompts().prompts)
  }

  async close(): Promise<void> { /* each AgentHandle owns its session */ }
}

export { SAFE_SYSTEM_PROMPT }
