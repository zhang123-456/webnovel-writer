import type { FastifyInstance } from 'fastify'
import { randomUUID } from 'node:crypto'
import { isAbsolute, resolve, sep } from 'node:path'
import { z } from 'zod'
import type { WriterStore } from '../server/writer-store.js'
import { AgentError } from './agent-errors.js'
import { contextualizeDisambiguationApproval, contextualizeFinalizeApproval, contextualizePlanApproval, executeApproval, type ApprovalRuntime, type DisambiguationResolution, type MissedNodeResolution } from './approval-executor.js'
import type { PiSessionService } from './pi-session-service.js'
import { THINKING_LEVELS } from './pi-types.js'

const sessionBody = z.object({
  mode: z.enum(['chat', 'agent']).optional(),
  model: z.object({ provider: z.string().min(1), modelId: z.string().min(1) }).optional(),
  thinkingLevel: z.enum(THINKING_LEVELS).optional(),
  title: z.string().max(120).optional(),
  fresh: z.boolean().optional(),
  active_tools: z.array(z.string().min(1).max(120)).max(100).optional(),
}).strict()
const messageBody = z.object({ message: z.string().min(1).max(100_000) }).strict()
const renameBody = z.object({ title: z.string().min(1).max(120) }).strict()
const compactBody = z.object({ instructions: z.string().max(2_000).optional() }).strict()
const branchBody = z.object({ entry_id: z.string().min(1).max(200) }).strict()
const approvalBody = z.object({
  action: z.enum(['approve', 'reject']),
  missed_node_resolution: z.enum(['accept_deviation', 'defer_next_chapter']).optional(),
  resolution_reason: z.string().max(2_000).optional(),
  disambiguation_resolutions: z.array(z.object({
    index: z.number().int().min(0),
    action: z.enum(['link_existing', 'create_new', 'ignore', 'custom']),
    candidate_id: z.string().max(200).optional(),
    candidate_name: z.string().max(500).optional(),
    reason: z.string().max(2_000).optional(),
  }).strict()).max(100).optional(),
}).strict()
const providerApiKeyBody = z.object({ api_key: z.string().min(1).max(20_000) }).strict()
const oauthInputBody = z.object({ token: z.string().uuid(), value: z.string().min(1).max(20_000) }).strict()
const modelsConfigBody = z.record(z.string(), z.unknown())
const modelSettingsBody = z.object({ enabled_models: z.array(z.string().max(300)).max(200).optional(), default_provider: z.string().max(120).optional(), default_model: z.string().max(300).optional(), default_thinking_level: z.enum(THINKING_LEVELS).optional() }).strict()
const modelConfigOperationBody = z.object({ provider_name: z.string().min(1).max(120), provider: z.record(z.string(), z.unknown()), model: z.record(z.string(), z.unknown()).optional() }).strict()
const skillBody = z.object({ file_path: z.string().min(1).max(2_000), enabled: z.boolean() }).strict()
const pluginBody = z.object({ action: z.enum(['install', 'remove', 'update', 'disable', 'enable']), source: z.string().max(500).optional(), scope: z.enum(['global', 'project']).optional() }).strict()
const resourceReloadBody = z.object({ session_id: z.string().max(200).optional() }).strict()
const modelBody = z.object({ provider: z.string().min(1).max(100), model_id: z.string().min(1).max(300) }).strict()
const thinkingBody = z.object({ thinking_level: z.enum(THINKING_LEVELS) }).strict()
const toolsBody = z.object({ active_tools: z.array(z.string().min(1).max(120)).max(100) }).strict()
const ragBody = z.object({ enabled: z.boolean() }).strict()
const autoApproveBody = z.object({ enabled: z.boolean() }).strict()

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success) {
    const detail = result.error.issues.map(item => {
      const field = item.path.length ? item.path.join('.') : '请求体'
      if (item.code === 'invalid_type') return `${field} 类型不正确或缺失`
      if (item.code === 'too_small') return `${field} 不能为空`
      if (item.code === 'too_big') return `${field} 超过允许长度`
      if (item.code === 'unrecognized_keys') return `请求体包含不支持的字段`
      return `${field}: ${item.message}`
    }).join('；')
    throw new AgentError('agent_bad_request', detail, 400)
  }
  return result.data
}

function contentDisposition(fileName: string): string {
  const fallback = fileName.replace(/[^\x20-\x7E]|["\\;\r\n]/g, '_') || 'session-export'
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(fileName).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`
}

export function registerAgentRoutes(app: FastifyInstance, service: PiSessionService, writer: WriterStore, csrf: string, approvalRuntime: ApprovalRuntime = {}): void {
  const oauthInputs = new Map<string, { provider: string; resolve: (value: string) => void; reject: (error: Error) => void }>()
  const secured = (request: { headers: Record<string, unknown> }) => {
    if (request.headers['x-csrf-token'] !== csrf) throw new AgentError('agent_forbidden', 'CSRF token invalid', 403)
  }

  const actOnApproval = async (id: string, action: 'approve' | 'reject', options: { missedNodeResolution?: MissedNodeResolution; resolutionReason?: string; disambiguationResolutions?: DisambiguationResolution[] } = {}) => {
    const approval = writer.approval(id)
    if (!approval || !service.ownsProjectRoot(approval.project_root)) throw new AgentError('agent_session_not_found', '待确认操作不存在', 404)
    if (approval.status !== 'pending') throw new AgentError('agent_approval_used', '该确认操作已经处理', 409)
    const linkedWorkflow = approval.operation === 'plan.apply'
      ? writer.workflows(approval.project_root, 200).find(item => (item.result as Record<string, unknown>)?.agent_approval_id === id)
      : undefined
    if (Date.parse(approval.expires_at) <= Date.now()) {
      const expired = writer.resolveApproval(id, 'expired', {})
      service.completeApproval(expired)
      if (linkedWorkflow) approvalRuntime.workflowUpdated?.(writer.updateWorkflow(approval.project_root, String(linkedWorkflow.id), { status: 'awaiting_user', stage: 'approval_expired', progress: 75 }))
      throw new AgentError('agent_approval_expired', '该确认操作已经过期；返回大纲任务后可直接重新确认', 410)
    }
    if (action === 'reject') {
      const resolved = writer.resolveApproval(id, 'rejected', { rejected: true })
      if (linkedWorkflow) approvalRuntime.workflowUpdated?.(writer.updateWorkflow(approval.project_root, String(linkedWorkflow.id), {
        status: 'completed', stage: 'plan_rejected', progress: 100,
        result: { ...(linkedWorkflow.result as Record<string, unknown>), rejected: true },
      }))
      return resolved
    }
    let contextualApproval = contextualizePlanApproval(approval, linkedWorkflow?.request as Record<string, unknown> | undefined)
    if (approval.operation === 'draft.finalize') {
      const artifacts = approval.payload.artifacts && typeof approval.payload.artifacts === 'object'
        ? approval.payload.artifacts as Record<string, unknown>
        : {}
      const missedNodes = Array.isArray(artifacts.missed_nodes) ? artifacts.missed_nodes : []
      if (missedNodes.length && !options.missedNodeResolution) {
        throw new AgentError('agent_bad_request', `第 ${Number(approval.payload.chapter || 0)} 章存在 ${missedNodes.length} 个未履约节点，不能直接定稿。请选择“接受偏差并定稿”“顺延到下一章”或让 Agent 修订正文。`, 409)
      }
      if (options.missedNodeResolution) {
        contextualApproval = contextualizeFinalizeApproval(approval, options.missedNodeResolution, options.resolutionReason || '作者已在 Agent 审批卡确认处理未履约节点')
      }
      const pendingDisambiguation = Array.isArray(artifacts.pending_disambiguation) ? artifacts.pending_disambiguation : []
      if (pendingDisambiguation.length) {
        const resolutions = options.disambiguationResolutions || []
        const valid = resolutions.length === pendingDisambiguation.length
          && resolutions.every((item, index) => item.index === index && ['link_existing', 'create_new', 'ignore', 'custom'].includes(item.action) && (item.action !== 'custom' || Boolean(item.reason?.trim())))
        if (!valid) throw new AgentError('agent_bad_request', `第 ${Number(approval.payload.chapter || 0)} 章存在 ${pendingDisambiguation.length} 个待消歧实体，请逐项选择；选择“其他”时必须填写自定义说明`, 409)
        contextualApproval = contextualizeDisambiguationApproval(contextualApproval, resolutions)
      }
    }
    const result = await executeApproval(contextualApproval, writer, approvalRuntime)
    const resolved = writer.resolveApproval(id, 'approved', result)
    if (linkedWorkflow) {
      approvalRuntime.workflowUpdated?.(writer.updateWorkflow(approval.project_root, String(linkedWorkflow.id), {
        status: 'completed', stage: 'completed', progress: 100,
        result: { ...(linkedWorkflow.result as Record<string, unknown>), approval_result: result },
      }))
    }
    return resolved
  }
  const pathInside = (parent: string, target: string): boolean => {
    const root = resolve(parent), candidate = resolve(target)
    return candidate === root || candidate.startsWith(`${root}${sep}`)
  }
  const requiresExternalOverwriteConfirmation = (approval: { operation: string; project_root: string; payload: Record<string, unknown> }): boolean => {
    if (['plan.apply', 'draft.finalize', 'project.backup'].includes(approval.operation)) return false
    const overwrite = approval.payload.overwrite === true || /(?:overwrite|replace|rewrite)/i.test(approval.operation)
    if (!overwrite) return false
    const targets = Object.entries(approval.payload)
      .filter(([key, value]) => typeof value === 'string' && /(?:path|target|destination|file)/i.test(key) && isAbsolute(value))
      .map(([, value]) => String(value))
    return targets.some(target => !pathInside(approval.project_root, target) && !pathInside(process.cwd(), target))
  }
  service.setApprovalConfirmationPolicy(requiresExternalOverwriteConfirmation)
  service.setAutoApprovalHandler(approval => actOnApproval(approval.id, 'approve'))

  app.get('/api/agent/capabilities', () => service.capabilities())
  app.get('/api/agent/models', () => service.models())
  app.get('/api/agent/providers', () => service.providers())
  app.get('/api/agent/model-settings', () => service.modelSettings())
  app.put('/api/agent/model-settings', async request => { secured(request); return service.saveModelSettings(parse(modelSettingsBody, request.body)) })
  app.get('/api/agent/model-catalog', request => { const query = request.query as Record<string, unknown>; return service.modelCatalog(String(query.q || '').slice(0, 120), String(query.provider || '').slice(0, 120) || undefined, String(query.base_url || '').slice(0, 500) || undefined, Number(query.limit || 30)) })
  app.get('/api/agent/resources', () => service.resources())
  app.get('/api/agent/plugins', () => service.plugins())
  app.post('/api/agent/plugins', async request => { secured(request); const body = parse(pluginBody, request.body); return service.managePlugin(body.action, body.source, body.scope || 'global') })
  app.patch('/api/agent/skills', async request => { secured(request); const body = parse(skillBody, request.body); return service.setSkillEnabled(body.file_path, body.enabled) })
  app.post('/api/agent/resources/reload', async request => { secured(request); const body = parse(resourceReloadBody, request.body); return service.reloadResources(body.session_id) })
  app.get('/api/agent/models-config', () => service.modelsConfig())
  app.put('/api/agent/models-config', async request => { secured(request); return service.saveModelsConfig(parse(modelsConfigBody, request.body)) })
  app.post('/api/agent/models-config/discover', async request => { secured(request); const body = parse(modelConfigOperationBody, request.body); return service.discoverModels(body.provider_name, body.provider) })
  app.post('/api/agent/models-config/test', async request => { secured(request); const body = parse(modelConfigOperationBody, request.body); if (!body.model) throw new AgentError('agent_bad_request', 'model 不能为空', 400); return service.testModelConfig(body.provider_name, body.provider, body.model) })
  app.post('/api/agent/providers/:provider/api-key', async request => { secured(request); return service.configureProviderApiKey((request.params as { provider: string }).provider, parse(providerApiKeyBody, request.body).api_key) })
  app.post('/api/agent/providers/:provider/oauth/input', async request => {
    secured(request)
    const provider = (request.params as { provider: string }).provider, body = parse(oauthInputBody, request.body), pending = oauthInputs.get(body.token)
    if (!pending) throw new AgentError('agent_session_not_found', 'OAuth 登录请求已结束或不存在', 404)
    if (pending.provider !== provider) throw new AgentError('agent_bad_request', 'OAuth 登录令牌与 Provider 不匹配', 400)
    oauthInputs.delete(body.token); pending.resolve(body.value)
    return { success: true, provider }
  })
  app.get('/api/agent/providers/:provider/oauth/events', (request, reply) => {
    const provider = (request.params as { provider: string }).provider
    if ((request.query as Record<string, unknown>).csrf !== csrf) throw new AgentError('agent_forbidden', 'CSRF token invalid', 403)
    reply.hijack()
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
    let closed = false
    const abort = new AbortController(), activeTokens = new Set<string>()
    const send = (data: Record<string, unknown>) => { if (!closed) reply.raw.write(`data: ${JSON.stringify(data)}\n\n`) }
    const requestInput = (prompt: { type: string; message: string; placeholder?: string; options?: readonly { id: string; label: string; description?: string }[] }) => {
      const token = randomUUID(); activeTokens.add(token)
      const promise = new Promise<string>((resolveInput, rejectInput) => oauthInputs.set(token, {
        provider,
        resolve: value => { activeTokens.delete(token); oauthInputs.delete(token); resolveInput(value) },
        reject: error => { activeTokens.delete(token); oauthInputs.delete(token); rejectInput(error) },
      }))
      send(prompt.type === 'select'
        ? { type: 'select_request', message: prompt.message, options: prompt.options || [], token }
        : { type: 'prompt_request', prompt_type: prompt.type, message: prompt.message, placeholder: prompt.placeholder || null, token })
      return { token, promise }
    }
    let pendingManual: { token: string; promise: Promise<string> } | undefined
    const manualInput = () => {
      if (!pendingManual) {
        pendingManual = requestInput({ type: 'manual_code', message: '粘贴授权回调 URL 或认证码' })
        pendingManual.promise.finally(() => { pendingManual = undefined }).catch(() => {})
      }
      return pendingManual
    }
    const cleanup = () => {
      for (const token of activeTokens) { oauthInputs.get(token)?.reject(new Error('Login cancelled')); oauthInputs.delete(token) }
      activeTokens.clear()
    }
    reply.raw.on('close', () => { closed = true; abort.abort(); cleanup() })
    void service.loginProviderOAuth(provider, {
      signal: abort.signal,
      prompt: async prompt => {
        const input = prompt.type === 'manual_code' ? manualInput() : requestInput(prompt)
        return input.promise
      },
      notify: event => {
        if (event.type === 'auth_url') {
          const input = manualInput(); send({ type: 'auth', url: event.url, instructions: event.instructions || null, token: input.token })
        } else if (event.type === 'device_code') send({ type: 'device_code', userCode: event.userCode, verificationUri: event.verificationUri, intervalSeconds: event.intervalSeconds || null, expiresInSeconds: event.expiresInSeconds || null })
        else send({ type: 'progress', message: event.message, ...('links' in event && event.links ? { links: event.links } : {}) })
      },
    }).then(() => send({ type: 'success' })).catch(error => {
      const message = error instanceof Error ? error.message : String(error)
      send(message === 'Login cancelled' ? { type: 'cancelled' } : { type: 'error', message })
    }).finally(() => { cleanup(); if (!closed) { closed = true; reply.raw.end() } })
  })
  app.delete('/api/agent/providers/:provider/credential', async request => { secured(request); return service.logoutProvider((request.params as { provider: string }).provider) })
  app.get('/api/agent/sessions', request => service.list(Number((request.query as Record<string, unknown>).limit || 50)))
  app.post('/api/agent/sessions', async request => { secured(request); return service.create(parse(sessionBody, request.body)) })
  app.get('/api/agent/sessions/:id', request => service.get((request.params as { id: string }).id))
  app.patch('/api/agent/sessions/:id', async request => { secured(request); return service.rename((request.params as { id: string }).id, parse(renameBody, request.body).title) })
  app.delete('/api/agent/sessions/:id', async request => { secured(request); await service.remove((request.params as { id: string }).id); return { deleted: true } })
  app.post('/api/agent/sessions/:id/messages', async request => { secured(request); return service.prompt((request.params as { id: string }).id, parse(messageBody, request.body).message) })
  app.put('/api/agent/sessions/:id/model', async request => { const id = (request.params as { id: string }).id; secured(request); const body = parse(modelBody, request.body); return service.setModel(id, body.provider, body.model_id) })
  app.put('/api/agent/sessions/:id/thinking', async request => { const id = (request.params as { id: string }).id; secured(request); return service.setThinkingLevel(id, parse(thinkingBody, request.body).thinking_level) })
  app.put('/api/agent/sessions/:id/tools', async request => { const id = (request.params as { id: string }).id; secured(request); return service.setTools(id, parse(toolsBody, request.body).active_tools) })
  app.put('/api/agent/sessions/:id/rag', async request => { secured(request); return service.setRagEnabled((request.params as { id: string }).id, parse(ragBody, request.body).enabled) })
  app.put('/api/agent/sessions/:id/auto-approve', async request => { secured(request); return service.setAutoApprove((request.params as { id: string }).id, parse(autoApproveBody, request.body).enabled) })
  app.post('/api/agent/sessions/:id/steer', async request => { secured(request); await service.steer((request.params as { id: string }).id, parse(messageBody, request.body).message); return { accepted: true } })
  app.post('/api/agent/sessions/:id/follow-up', async request => { secured(request); await service.followUp((request.params as { id: string }).id, parse(messageBody, request.body).message); return { accepted: true } })
  app.post('/api/agent/sessions/:id/abort', async request => { secured(request); await service.abort((request.params as { id: string }).id); return { aborted: true } })
  app.post('/api/agent/sessions/:id/compact', async request => { secured(request); await service.compact((request.params as { id: string }).id, parse(compactBody, request.body).instructions); return { compacted: true } })
  app.post('/api/agent/sessions/:id/abort-compaction', async request => { secured(request); await service.abortCompaction((request.params as { id: string }).id); return { aborted: true } })
  app.get('/api/agent/sessions/:id/export', async (request, reply) => {
    const id = (request.params as { id: string }).id, format = String((request.query as Record<string, unknown>).format || 'html') === 'jsonl' ? 'jsonl' as const : 'html' as const
    const exported = await service.exportSession(id, format)
    reply.header('Content-Type', exported.content_type).header('Content-Disposition', contentDisposition(exported.file_name)).header('Cache-Control', 'no-cache').header('X-Content-Type-Options', 'nosniff')
    return reply.send(exported.content)
  })
  app.post('/api/agent/sessions/:id/navigate', async request => { secured(request); return service.navigate((request.params as { id: string }).id, parse(branchBody, request.body).entry_id) })
  app.post('/api/agent/sessions/:id/fork', async request => { secured(request); return service.fork((request.params as { id: string }).id, parse(branchBody, request.body).entry_id) })

  app.get('/api/agent/sessions/:id/events', (request, reply) => {
    const id = (request.params as { id: string }).id
    reply.hijack()
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
    const send = (event: { id: string; type: string }) => reply.raw.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`)
    let unsubscribe: (() => void) | undefined
    try { unsubscribe = service.subscribe(id, send, request.headers['last-event-id'] as string | undefined) }
    catch (error) { reply.raw.write(`event: error\ndata: ${JSON.stringify({ error: error instanceof Error ? error.message : String(error) })}\n\n`); reply.raw.end(); return }
    const heartbeat = setInterval(() => reply.raw.write(': heartbeat\n\n'), 15_000)
    reply.raw.on('close', () => { clearInterval(heartbeat); unsubscribe?.() })
  })

  app.get('/api/agent/approvals', request => service.approvals(String((request.query as Record<string, unknown>).status || '') || undefined))
  app.post('/api/agent/approvals/:id/actions', async request => {
    secured(request)
    const id = (request.params as { id: string }).id, body = parse(approvalBody, request.body)
    const disambiguationResolutions: DisambiguationResolution[] | undefined = body.disambiguation_resolutions?.map(item => ({
      index: item.index,
      action: item.action,
      ...(item.candidate_id !== undefined ? { candidate_id: item.candidate_id } : {}),
      ...(item.candidate_name !== undefined ? { candidate_name: item.candidate_name } : {}),
      ...(item.reason !== undefined ? { reason: item.reason } : {}),
    }))
    const resolved = await actOnApproval(id, body.action, {
      ...(body.missed_node_resolution ? { missedNodeResolution: body.missed_node_resolution } : {}),
      ...(body.resolution_reason ? { resolutionReason: body.resolution_reason } : {}),
      ...(disambiguationResolutions ? { disambiguationResolutions } : {}),
    })
    service.completeApproval(resolved)
    return resolved
  })
}
