import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { WriterStore } from '../server/writer-store.js'
import { AgentError } from './agent-errors.js'
import { executeApproval, type ApprovalRuntime } from './approval-executor.js'
import type { PiSessionService } from './pi-session-service.js'
import { THINKING_LEVELS } from './pi-types.js'

const sessionBody = z.object({
  mode: z.enum(['chat', 'agent']).optional(),
  model: z.object({ provider: z.string().min(1), modelId: z.string().min(1) }).optional(),
  thinkingLevel: z.enum(THINKING_LEVELS).optional(),
  title: z.string().max(120).optional(),
}).strict()
const messageBody = z.object({ message: z.string().min(1).max(100_000) }).strict()
const compactBody = z.object({ instructions: z.string().max(2_000).optional() }).strict()
const approvalBody = z.object({ action: z.enum(['approve', 'reject']) }).strict()
const ragBody = z.object({ enabled: z.boolean() }).strict()

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success) throw new AgentError('agent_bad_request', result.error.issues.map(item => item.message).join('; '), 400)
  return result.data
}

export function registerAgentRoutes(app: FastifyInstance, service: PiSessionService, writer: WriterStore, csrf: string, approvalRuntime: ApprovalRuntime = {}): void {
  const secured = (request: { headers: Record<string, unknown> }) => {
    if (request.headers['x-csrf-token'] !== csrf) throw new AgentError('agent_forbidden', 'CSRF token invalid', 403)
  }

  app.get('/api/agent/capabilities', () => service.capabilities())
  app.get('/api/agent/models', () => service.models())
  app.get('/api/agent/sessions', request => service.list(Number((request.query as Record<string, unknown>).limit || 50)))
  app.post('/api/agent/sessions', async request => { secured(request); return service.create(parse(sessionBody, request.body)) })
  app.get('/api/agent/sessions/:id', request => service.get((request.params as { id: string }).id))
  app.delete('/api/agent/sessions/:id', async request => { secured(request); await service.remove((request.params as { id: string }).id); return { deleted: true } })
  app.post('/api/agent/sessions/:id/messages', async request => { secured(request); return service.prompt((request.params as { id: string }).id, parse(messageBody, request.body).message) })
  app.put('/api/agent/sessions/:id/rag', async request => { secured(request); return service.setRagEnabled((request.params as { id: string }).id, parse(ragBody, request.body).enabled) })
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
    const approval = writer.approval(id)
    if (!approval || !service.ownsProjectRoot(approval.project_root)) throw new AgentError('agent_session_not_found', '待确认操作不存在', 404)
    if (approval.status !== 'pending') throw new AgentError('agent_approval_used', '该确认操作已经处理', 409)
    if (Date.parse(approval.expires_at) <= Date.now()) { writer.resolveApproval(id, 'expired', {}); throw new AgentError('agent_approval_expired', '该确认操作已经过期', 410) }
    if (body.action === 'reject') return writer.resolveApproval(id, 'rejected', { rejected: true })
    const result = await executeApproval(approval, writer, approvalRuntime)
    return writer.resolveApproval(id, 'approved', result)
  })
}
