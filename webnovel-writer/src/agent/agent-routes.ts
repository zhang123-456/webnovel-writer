import type { FastifyInstance } from 'fastify'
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
}).strict()
const messageBody = z.object({ message: z.string().min(1).max(100_000) }).strict()
const compactBody = z.object({ instructions: z.string().max(2_000).optional() }).strict()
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

export function registerAgentRoutes(app: FastifyInstance, service: PiSessionService, writer: WriterStore, csrf: string, approvalRuntime: ApprovalRuntime = {}): void {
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
  app.get('/api/agent/sessions', request => service.list(Number((request.query as Record<string, unknown>).limit || 50)))
  app.post('/api/agent/sessions', async request => { secured(request); return service.create(parse(sessionBody, request.body)) })
  app.get('/api/agent/sessions/:id', request => service.get((request.params as { id: string }).id))
  app.delete('/api/agent/sessions/:id', async request => { secured(request); await service.remove((request.params as { id: string }).id); return { deleted: true } })
  app.post('/api/agent/sessions/:id/messages', async request => { secured(request); return service.prompt((request.params as { id: string }).id, parse(messageBody, request.body).message) })
  app.put('/api/agent/sessions/:id/rag', async request => { secured(request); return service.setRagEnabled((request.params as { id: string }).id, parse(ragBody, request.body).enabled) })
  app.put('/api/agent/sessions/:id/auto-approve', async request => { secured(request); return service.setAutoApprove((request.params as { id: string }).id, parse(autoApproveBody, request.body).enabled) })
  app.post('/api/agent/sessions/:id/steer', async request => { secured(request); await service.steer((request.params as { id: string }).id, parse(messageBody, request.body).message); return { accepted: true } })
  app.post('/api/agent/sessions/:id/follow-up', async request => { secured(request); await service.followUp((request.params as { id: string }).id, parse(messageBody, request.body).message); return { accepted: true } })
  app.post('/api/agent/sessions/:id/abort', async request => { secured(request); await service.abort((request.params as { id: string }).id); return { aborted: true } })
  app.post('/api/agent/sessions/:id/compact', async request => { secured(request); await service.compact((request.params as { id: string }).id, parse(compactBody, request.body).instructions); return { compacted: true } })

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
