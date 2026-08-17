import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
    abortAgentSession,
    compactAgentSession,
    createAgentSession,
    fetchAgentApprovals,
    fetchAgentCapabilities,
    fetchAgentModels,
    fetchAgentPreferences,
    fetchAgentSession,
    fetchAgentSessions,
    fetchWriterWorkflows,
    deleteAwaitingWriterWorkflow,
    resolveAgentApproval,
    saveAgentPreferences,
    sendAgentMessage,
    setAgentSessionAutoApprove,
    setAgentSessionRag,
    subscribeAgentEvents,
    subscribeWriterEvents,
} from '../api.js'

function messageParts(message, index) {
    const source = message?.message || message || {}
    const content = source.content
    const blocks = Array.isArray(content) ? content : [{ type: 'text', text: typeof content === 'string' ? content : '' }]
    const rawText = blocks.filter(item => item?.type === 'text').map(item => item.text || '').join('')
    const text = source.role === 'user'
        ? rawText.replace(/\[RUNTIME_FILE_TOOL_CAPABILITIES\][\s\S]*?\[\/RUNTIME_FILE_TOOL_CAPABILITIES\]\s*/g, '').replace(/\[AUTHOR_REQUEST\]\n?([\s\S]*?)\n?\[\/AUTHOR_REQUEST\]/g, '$1').replace(/\n*\[AGENT_REFERENCE_CONTEXT\][\s\S]*?\[\/AGENT_REFERENCE_CONTEXT\]/g, '\n\n[引用正文已附带给 Agent，界面已隐藏]').replace(/\n*\[AUTO_RAG_CONTEXT\][\s\S]*?\[\/AUTO_RAG_CONTEXT\]/g, '\n\n[自动 RAG 检索结果已注入，详细过程请查看系统状态日志]')
        : rawText
    return {
        id: source.id || `${source.timestamp || 'message'}-${index}`,
        role: source.role || 'assistant',
        text,
        thinking: blocks.filter(item => item?.type === 'thinking').map(item => item.thinking || item.text || '').join('\n'),
        tools: blocks.filter(item => item?.type === 'toolCall').map(item => ({ name: item.name || 'unknown', arguments: item.arguments || {} })),
        toolName: source.toolName || '',
    }
}

function preview(value, length = 56) {
    const normalized = String(value || '').replace(/\s+/g, ' ').trim()
    return normalized.length > length ? `${normalized.slice(0, length)}…` : normalized
}

function formatTokens(value) {
    if (typeof value !== 'number') return '等待模型返回用量'
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}m`
    if (value >= 1_000) return `${Math.round(value / 1_000)}k`
    return String(value)
}

function approvalAmbiguityChoices(item) {
    const candidates = Array.isArray(item?.candidates) ? item.candidates : Array.isArray(item?.options) ? item.options : []
    return [
        ...candidates.map((candidate, index) => ({
            value: `link_existing:${candidate.id || candidate.entity_id || `candidate-${index + 1}`}`,
            action: 'link_existing',
            candidate_id: candidate.id || candidate.entity_id || `candidate-${index + 1}`,
            candidate_name: candidate.name || candidate.entity_name || candidate.label || `候选实体 ${index + 1}`,
            label: `关联已有实体：${candidate.name || candidate.entity_name || candidate.label || `候选实体 ${index + 1}`}`,
            reason: candidate.evidence || candidate.reason || '',
        })),
        { value: 'create_new:', action: 'create_new', candidate_id: '', candidate_name: item?.mention || item?.name || '新实体', label: '作为新的独立实体', reason: '不与已有实体建立同一身份关联。' },
        { value: 'ignore:', action: 'ignore', candidate_id: '', candidate_name: '', label: '本次忽略，不写入实体关系', reason: '仅保留正文称呼，不形成实体记忆。' },
        { value: 'custom:', action: 'custom', candidate_id: '', candidate_name: '', label: '其他（自定义输入）', reason: '填写以上选项未覆盖的判断。' },
    ]
}

const circledQuestionMarkers = ['①', '②', '③', '④', '⑤', '⑥']

function quickReplyPrompt(text) {
    const value = String(text || '').trim()
    if (!value || !/(请确认|请选择|请决定)/.test(value)) return null
    const markerPattern = circledQuestionMarkers.join('')
    const matches = [...value.matchAll(new RegExp(`([${markerPattern}])\\s*([^${markerPattern}]+?)(?=(?:[；;]\\s*)?[${markerPattern}]|$)`, 'g'))]
    if (!matches.length) return null
    const questions = matches.map((match, index) => {
        const prompt = String(match[2] || '').replace(/[；;。\s]+$/g, '').trim()
        let options = [
            { value: 'yes', label: '是，确认' },
            { value: 'no', label: '否，不确认' },
            { value: 'uncertain', label: '暂不确定' },
        ]
        if (/批准.*定稿|是否批准|确认定稿/.test(prompt)) options = [
            { value: 'approve', label: '批准本次定稿' },
            { value: 'reject', label: '暂不批准' },
        ]
        else if (/关联|同一人物|同一实体|身份/.test(prompt)) options = [
            { value: 'link', label: '确认关联' },
            { value: 'unlink', label: '确认不关联' },
            { value: 'uncertain', label: '暂不确定' },
        ]
        return { id: `${index}`, marker: match[1], prompt, options: [...options, { value: 'custom', label: '其他（自定义）' }] }
    })
    return questions.length > 1 ? { questions } : null
}

const composerStorageKey = (sessionId, workspaceId) => `webnovel-writer.agent.composer.${sessionId}.${workspaceId}`
const referenceStorageKey = sessionId => `webnovel-writer.agent.reference.${sessionId}`
const activeSessionStorageKey = workspaceId => `webnovel-writer.agent.active-session.${workspaceId}`
const toolbarStorageKey = workspaceId => `webnovel-writer.agent.model-toolbar-collapsed.${workspaceId}`
const workflowTypeLabel = type => ({
    plan: '大纲生成任务',
    write: '正文生成任务',
    revise: '正文修订任务',
    review: '正文审查任务',
    review_revise: '审查修订任务',
    style_learn: '文风学习任务',
    style_discuss: '文风讨论任务',
    chapter_delete_review: '章节删除评估任务',
    project_import_inspect: '项目检查任务',
    init_discuss: '小说创建讨论任务',
}[type] || 'Agent 工作流任务')
const composerReady = value => {
    const marker = '[我的问题]'
    if (!value.trim()) return false
    if (!value.includes(marker)) return true
    return value.slice(value.lastIndexOf(marker) + marker.length).trim().length > 0
}

export default function AgentPanel({ initialSessionId = '', compact = false, workspaceId = 'main' }) {
    const [capabilities, setCapabilities] = useState<any>(null)
    const [models, setModels] = useState<any[]>([])
    const [sessions, setSessions] = useState<any[]>([])
    const [session, setSession] = useState<any>(null)
    const [approvals, setApprovals] = useState<any[]>([])
    const [failedWorkflows, setFailedWorkflows] = useState<any[]>([])
    const [providerModel, setProviderModel] = useState('')
    const [thinkingLevel, setThinkingLevel] = useState('medium')
    const [input, setInput] = useState('')
    const [composerSessionId, setComposerSessionId] = useState('')
    const [streaming, setStreaming] = useState('')
    const [thinkingStreaming, setThinkingStreaming] = useState('')
    const [events, setEvents] = useState<any[]>([])
    const [busy, setBusy] = useState(false)
    const [connection, setConnection] = useState('idle')
    const [error, setError] = useState('')
    const activeSessionIdRef = useRef('')
    const sessionRequestRef = useRef(0)
    const messagesRef = useRef<HTMLDivElement | null>(null)
    const followLatestRef = useRef(true)
    const [showJumpToLatest, setShowJumpToLatest] = useState(false)
    const [approvalEntitySelections, setApprovalEntitySelections] = useState<Record<string, string>>({})
    const [approvalCustomInputs, setApprovalCustomInputs] = useState<Record<string, string>>({})
    const [approvalFinalizeConfirmed, setApprovalFinalizeConfirmed] = useState<Record<string, boolean>>({})
    const [approvalMissedResolution, setApprovalMissedResolution] = useState<Record<string, string>>({})
    const [quickReplySelections, setQuickReplySelections] = useState<Record<string, string>>({})
    const [quickReplyCustomInputs, setQuickReplyCustomInputs] = useState<Record<string, string>>({})
    const [modelToolbarCollapsed, setModelToolbarCollapsed] = useState(() => localStorage.getItem(toolbarStorageKey(workspaceId)) !== 'false')

    useEffect(() => {
        setModelToolbarCollapsed(localStorage.getItem(toolbarStorageKey(workspaceId)) !== 'false')
    }, [workspaceId])

    const sortSessions = records => [...records].sort((left, right) => String(right.updated_at || right.created_at || '').localeCompare(String(left.updated_at || left.created_at || '')))
    const refreshSessions = useCallback(() => fetchAgentSessions().then(records => setSessions(sortSessions(records))), [])
    const refreshApprovals = useCallback(() => fetchAgentApprovals('pending').then(setApprovals), [])
    const refreshFailedWorkflows = useCallback(() => fetchWriterWorkflows(100).then(records => {
        setFailedWorkflows(records.filter(item => item.status === 'failed').sort((left, right) => String(right.updated_at || right.created_at || '').localeCompare(String(left.updated_at || left.created_at || ''))))
    }), [])
    const refreshSession = useCallback(async id => {
        if (!id) return
        const request = ++sessionRequestRef.current
        const value = await fetchAgentSession(id)
        if (activeSessionIdRef.current !== id || sessionRequestRef.current !== request) return value
        setSession(value)
        if (!value.is_streaming) { setStreaming(''); setThinkingStreaming('') }
        return value
    }, [])
    const selectSession = useCallback(async id => {
        if (!id) return
        activeSessionIdRef.current = id
        sessionRequestRef.current += 1
        sessionStorage.setItem(activeSessionStorageKey(workspaceId), id)
        return refreshSession(id)
    }, [refreshSession, workspaceId])

    useEffect(() => {
        Promise.all([fetchAgentCapabilities(), fetchAgentModels(), fetchAgentSessions(), fetchAgentApprovals('pending'), fetchAgentPreferences(), fetchWriterWorkflows(100)])
            .then(([caps, availableModels, records, pending, preferences, workflows]) => {
                const sortedModels = [...availableModels].sort((left, right) => {
                    if (left.configured !== right.configured) return left.configured ? -1 : 1
                    return `${left.provider}/${left.model_id}`.localeCompare(`${right.provider}/${right.model_id}`)
                })
                const sortedSessions = sortSessions(records)
                setCapabilities(caps); setModels(sortedModels); setSessions(sortedSessions); setApprovals(pending)
                setFailedWorkflows(workflows.filter(item => item.status === 'failed').sort((left, right) => String(right.updated_at || right.created_at || '').localeCompare(String(left.updated_at || left.created_at || ''))))
                const preferred = sortedModels.find(model => model.configured && model.provider === preferences.model_provider && model.model_id === preferences.model_id)
                const first = preferred || sortedModels[0]
                if (first) setProviderModel(`${first.provider}/${first.model_id}`)
                if ((caps.thinking_levels || []).includes(preferences.thinking_level)) setThinkingLevel(preferences.thinking_level)
                const rememberedSessionId = sessionStorage.getItem(activeSessionStorageKey(workspaceId)) || ''
                const initial = sortedSessions.find(record => record.id === initialSessionId)
                    || sortedSessions.find(record => record.id === rememberedSessionId)
                    || sortedSessions.find(record => record.status === 'running' || Number(record.queue_depth || 0) > 0 || record.is_streaming)
                    || sortedSessions[0]
                if (initial) selectSession(initial.id).catch(() => {})
            }).catch(err => setError(err.message))
    }, [selectSession, initialSessionId, workspaceId])

    useEffect(() => {
        if (!session?.id) return undefined
        setConnection('connecting')
        return subscribeAgentEvents(session.id, event => {
            setConnection('connected')
            setEvents(current => [...current.slice(-99), event])
            if (event.type === 'run.queued') setSession(current => current?.id === event.session_id ? { ...current, status: 'running', queue_depth: Number(event.data?.queue_depth || 1) } : current)
            if (event.type === 'run.started') {
                setStreaming(''); setThinkingStreaming('')
                setSession(current => current?.id === event.session_id ? { ...current, status: 'running', is_streaming: true } : current)
            }
            if (event.type === 'message.delta') setStreaming(current => current + (event.data?.delta || ''))
            if (event.type === 'thinking.delta') setThinkingStreaming(current => current + (event.data?.delta || ''))
            if (['run.queued', 'run.started', 'message.started', 'message.completed', 'tool.started', 'tool.completed', 'approval.required', 'approval.auto_started', 'approval.resolved', 'context.compaction_started', 'context.compaction_completed', 'run.completed', 'run.failed', 'run.aborted'].includes(event.type)) {
                refreshSession(session.id).catch(() => {})
                refreshSessions().catch(() => {})
            }
            if (['approval.required', 'approval.auto_started', 'approval.resolved'].includes(event.type)) refreshApprovals().catch(() => {})
        }, () => {
            setConnection('reconnecting')
            refreshSession(session.id).catch(() => {})
        }, () => {
            setConnection('connected')
            refreshSession(session.id).catch(() => {})
            refreshSessions().catch(() => {})
            refreshApprovals().catch(() => {})
        })
    }, [session?.id, refreshApprovals, refreshSession, refreshSessions])

    useEffect(() => subscribeWriterEvents(event => {
        const activeId = activeSessionIdRef.current
        if (!activeId) return
        if (event?.type === 'workflow' || event?.type === 'workflow_deleted') refreshFailedWorkflows().catch(() => {})
        const eventSessionId = String(event?.session_id || event?.event?.session_id || event?.workflow?.result?.agent_session_id || '')
        if (eventSessionId && eventSessionId !== activeId) return
        if (event?.type === 'agent_event' || (event?.type === 'workflow' && eventSessionId === activeId)) {
            refreshSession(activeId).catch(() => {})
            refreshSessions().catch(() => {})
            refreshApprovals().catch(() => {})
        }
    }), [refreshApprovals, refreshFailedWorkflows, refreshSession, refreshSessions])

    useEffect(() => {
        if (!session?.id) return
        setInput(sessionStorage.getItem(composerStorageKey(session.id, workspaceId)) || '')
        setComposerSessionId(session.id)
    }, [session?.id, workspaceId])

    const scrollToLatest = useCallback((behavior: ScrollBehavior = 'smooth') => {
        const element = messagesRef.current
        if (!element) return
        followLatestRef.current = true
        setShowJumpToLatest(false)
        element.scrollTo({ top: element.scrollHeight, behavior })
    }, [])

    const trackMessageScroll = useCallback(() => {
        const element = messagesRef.current
        if (!element) return
        const distance = element.scrollHeight - element.scrollTop - element.clientHeight
        const nearBottom = distance < 72
        followLatestRef.current = nearBottom
        setShowJumpToLatest(!nearBottom && element.scrollHeight > element.clientHeight)
    }, [])

    useEffect(() => {
        followLatestRef.current = true
        setShowJumpToLatest(false)
        const frame = window.requestAnimationFrame(() => scrollToLatest('auto'))
        return () => window.cancelAnimationFrame(frame)
    }, [session?.id, workspaceId, scrollToLatest])

    useEffect(() => {
        if (!followLatestRef.current) return
        const frame = window.requestAnimationFrame(() => scrollToLatest('auto'))
        return () => window.cancelAnimationFrame(frame)
    }, [session?.messages?.length, streaming, thinkingStreaming, scrollToLatest])

    useEffect(() => {
        const receiveHandoff = (event: Event) => {
            const detail = (event as CustomEvent).detail || {}
            if (!detail.sessionId || detail.sessionId !== activeSessionIdRef.current) return
            setInput(String(detail.input ?? sessionStorage.getItem(composerStorageKey(detail.sessionId, workspaceId)) ?? ''))
            setComposerSessionId(detail.sessionId)
            setError('')
        }
        window.addEventListener('webnovel-agent-handoff', receiveHandoff)
        return () => window.removeEventListener('webnovel-agent-handoff', receiveHandoff)
    }, [workspaceId])

    useEffect(() => {
        if (!session?.id || composerSessionId !== session.id) return
        const key = composerStorageKey(session.id, workspaceId)
        if (input) sessionStorage.setItem(key, input)
        else sessionStorage.removeItem(key)
    }, [session?.id, composerSessionId, input, workspaceId])

    useEffect(() => {
        if (!session?.id) return undefined
        const interval = session.is_streaming || session.status === 'running' || session.queue_depth > 0 ? 1000 : 10_000
        const timer = window.setInterval(() => refreshSession(session.id).catch(() => {}), interval)
        return () => window.clearInterval(timer)
    }, [session?.id, session?.is_streaming, session?.status, refreshSession])

    useEffect(() => {
        const refreshOverview = () => {
            refreshSessions().catch(() => {})
            refreshApprovals().catch(() => {})
            refreshFailedWorkflows().catch(() => {})
            if (activeSessionIdRef.current) refreshSession(activeSessionIdRef.current).catch(() => {})
        }
        const timer = window.setInterval(refreshOverview, 3000)
        const onVisibilityChange = () => { if (document.visibilityState === 'visible') refreshOverview() }
        window.addEventListener('focus', refreshOverview)
        document.addEventListener('visibilitychange', onVisibilityChange)
        return () => {
            window.clearInterval(timer)
            window.removeEventListener('focus', refreshOverview)
            document.removeEventListener('visibilitychange', onVisibilityChange)
        }
    }, [refreshApprovals, refreshFailedWorkflows, refreshSession, refreshSessions])

    const create = async (fresh = false) => {
        if (fresh && !window.confirm('确定新建一个全新的 Pi Agent 会话吗？\n\n新会话不会继承当前会话的上下文、历史消息、压缩摘要、RAG/自动审批开关或未发送草稿。当前会话会完整保留，并可从下拉列表切回。')) return
        setBusy(true); setError(''); setEvents([]); setStreaming(''); setThinkingStreaming('')
        try {
            const separator = providerModel.indexOf('/')
            const model = separator > 0 ? { provider: providerModel.slice(0, separator), modelId: providerModel.slice(separator + 1) } : undefined
            if (model) await saveAgentPreferences({ model_provider: model.provider, model_id: model.modelId, thinking_level: thinkingLevel })
            const value = await createAgentSession({ mode: 'agent', thinkingLevel, ...(fresh ? { fresh: true, title: `全新创作会话 ${sessions.length + 1}` } : {}), ...(model ? { model } : {}) })
            activeSessionIdRef.current = value.id
            sessionRequestRef.current += 1
            sessionStorage.setItem(activeSessionStorageKey(workspaceId), value.id)
            setSession(value); await refreshSessions()
        } catch (err) { setError(err.message) } finally { setBusy(false) }
    }

    const send = async () => {
        const visibleMessage = input.trim()
        if (!composerReady(visibleMessage) || !session) return
        let message = visibleMessage
        const referenceValue = sessionStorage.getItem(referenceStorageKey(session.id))
        if (referenceValue) {
            try {
                const reference = JSON.parse(referenceValue)
                message += reference.filePath
                    ? `\n\n[AGENT_REFERENCE_CONTEXT]\n文件：${reference.filePath}\n文档类型：${reference.fileType || '项目文档'}\n选区：${reference.start}-${reference.end}\n选中文本：\n${reference.selectedText || ''}\n\n文件内容：\n${reference.fileContent || ''}\n[/AGENT_REFERENCE_CONTEXT]`
                    : `\n\n[AGENT_REFERENCE_CONTEXT]\n章节：${reference.chapter}\n选区：${reference.start}-${reference.end}\n选中正文：\n${reference.selectedText || ''}\n\n附近上下文：\n${reference.nearbyContext || ''}\n\n当前文风档案：\n${JSON.stringify(reference.styleProfile || {})}\n[/AGENT_REFERENCE_CONTEXT]`
            } catch { /* ignore malformed local handoff */ }
        }
        setBusy(true); setError(''); setStreaming(''); setThinkingStreaming(''); setInput('')
        try {
            await sendAgentMessage(session.id, message)
            sessionStorage.removeItem(referenceStorageKey(session.id))
            setSession(current => ({ ...current, is_streaming: true, status: 'running' }))
        } catch (err) { setError(err.message); setInput(visibleMessage) } finally { setBusy(false) }
    }

    const sendQuickReply = async (prompt, messageId) => {
        if (!session) return
        const lines = prompt.questions.map(question => {
            const key = `${messageId}:${question.id}`
            const selected = quickReplySelections[key]
            const label = selected === 'custom'
                ? (quickReplyCustomInputs[key] || '').trim()
                : question.options.find(option => option.value === selected)?.label || ''
            return `${question.marker} ${question.prompt}：${label}`
        })
        setBusy(true); setError(''); setStreaming(''); setThinkingStreaming('')
        try {
            for (const approval of storyDecisionApprovals) await resolveAgentApproval(approval.id, 'reject')
            await sendAgentMessage(session.id, `我的确认如下：\n${lines.join('\n')}`)
            setSession(current => current ? ({ ...current, is_streaming: true, status: 'running' }) : current)
            setQuickReplySelections({}); setQuickReplyCustomInputs({})
            await refreshApprovals()
        } catch (err) { setError(err.message) } finally { setBusy(false) }
    }

    const resolveApproval = async (id, action, options = {}) => {
        setBusy(true); setError('')
        try { await resolveAgentApproval(id, action, options); await refreshApprovals(); if (session) await refreshSession(session.id) }
        catch (err) { setError(err.message) } finally { setBusy(false) }
    }

    const clearFailedWorkflow = async item => {
        if (!window.confirm(`确定清理“${workflowTypeLabel(item.type)}”的失败记录吗？\n\n只会删除这条失败任务，不会删除 Agent 会话和聊天内容。`)) return
        setBusy(true); setError('')
        try { await deleteAwaitingWriterWorkflow(item.id); await refreshFailedWorkflows() }
        catch (err) { setError(err.message) } finally { setBusy(false) }
    }

    const approveFinalizeWithChoices = async item => {
        const artifacts = item.payload?.artifacts || {}
        const ambiguities = Array.isArray(artifacts.pending_disambiguation) ? artifacts.pending_disambiguation : []
        const resolutions = ambiguities.map((ambiguity, index) => {
            const key = `${item.id}:${index}`
            const value = approvalEntitySelections[key] || ''
            const choice = approvalAmbiguityChoices(ambiguity).find(option => option.value === value) || {}
            const [action, candidateId = ''] = value.split(':', 2)
            const custom = (approvalCustomInputs[key] || '').trim()
            return { index, action, candidate_id: candidateId, candidate_name: choice.candidate_name || '', reason: action === 'custom' ? custom : choice.reason || '' }
        })
        const options: any = { disambiguation_resolutions: resolutions }
        const missedNodes = Array.isArray(artifacts.missed_nodes) ? artifacts.missed_nodes : []
        if (missedNodes.length) {
            options.missed_node_resolution = approvalMissedResolution[item.id]
            options.resolution_reason = options.missed_node_resolution === 'defer_next_chapter' ? '作者确认将未履约节点顺延到下一章' : '作者确认接受正文与原细纲的偏差'
        }
        await resolveApproval(item.id, 'approve', options)
    }

    const reviseMissedNodes = async item => {
        const artifacts = item.payload?.artifacts || {}
        const missedNodes = Array.isArray(artifacts.missed_nodes) ? artifacts.missed_nodes : []
        setBusy(true); setError('')
        try {
            await resolveAgentApproval(item.id, 'reject')
            await sendAgentMessage(item.session_id, `第 ${item.payload?.chapter || ''} 章定稿申请因存在未履约节点而被退回。请根据以下节点修订当前正文草稿，保留已有内容与文风；完成后重新执行深度审查并重新发起定稿申请：\n${missedNodes.map((node, index) => `${index + 1}. ${typeof node === 'string' ? node : JSON.stringify(node)}`).join('\n')}`)
            setSession(current => current ? ({ ...current, is_streaming: true, status: 'running' }) : current)
            await refreshApprovals()
        } catch (err) { setError(err.message) } finally { setBusy(false) }
    }

    const compactContext = async () => {
        if (!session) return
        setBusy(true); setError('')
        try {
            await compactAgentSession(session.id)
            await refreshSession(session.id)
        } catch (err) { setError(err.message) } finally { setBusy(false) }
    }

    const messages = useMemo(() => (session?.messages || []).map(messageParts).filter(item => item.text || item.thinking || item.tools.length), [session?.messages])
    const latestQuickReply = useMemo(() => {
        const last = [...messages].reverse().find(item => item.role !== 'user' && item.text)
        if (!last || messages[messages.length - 1]?.id !== last.id) return null
        const prompt = quickReplyPrompt(last.text)
        return prompt ? { messageId: last.id, ...prompt } : null
    }, [messages])
    const selectedModel = models.find(model => `${model.provider}/${model.model_id}` === providerModel)
    const contextUsage = session?.context_usage || {}
    const contextPercent = typeof contextUsage.percent === 'number' ? Math.min(100, Math.max(0, contextUsage.percent)) : 0
    const pendingSessionApprovals = approvals.filter(item => item.session_id === session?.id)
    const currentFailedWorkflows = failedWorkflows.filter(item => String(item.result?.agent_session_id || '') === session?.id)
    const storyDecisionApprovals = pendingSessionApprovals.filter(item => {
        if (item.operation !== 'draft.finalize') return false
        const artifacts = item.payload?.artifacts || {}
        return (Array.isArray(artifacts.missed_nodes) && artifacts.missed_nodes.length > 0)
            || (Array.isArray(artifacts.pending_disambiguation) && artifacts.pending_disambiguation.length > 0)
    })
    const currentApprovals = pendingSessionApprovals.filter(item => !storyDecisionApprovals.includes(item))
    const persistPreferences = (modelValue, levelValue) => {
        const separator = modelValue.indexOf('/')
        if (separator < 1) return
        saveAgentPreferences({ model_provider: modelValue.slice(0, separator), model_id: modelValue.slice(separator + 1), thinking_level: levelValue }).catch(err => setError(err.message))
    }
    const toggleModelToolbar = () => {
        setModelToolbarCollapsed(current => {
            const next = !current
            localStorage.setItem(toolbarStorageKey(workspaceId), String(next))
            return next
        })
    }

    return <div className={`agent-page-layout ${compact ? 'compact' : ''}`.trim()}>
        <section className={`agent-toolbar writer-panel ${modelToolbarCollapsed ? 'collapsed' : 'expanded'}`.trim()}>
            <div className="agent-toolbar-heading">
                <button type="button" className="agent-toolbar-toggle" aria-expanded={!modelToolbarCollapsed} onClick={toggleModelToolbar}><span><strong>模型与会话设置</strong><small>{session?.model_provider || selectedModel?.provider || '—'}/{session?.model_id || selectedModel?.model_id || '—'} · 思考 {thinkingLevel}</small></span><b aria-hidden="true">{modelToolbarCollapsed ? '展开 ▾' : '收起 ▴'}</b></button>
                <button type="button" className="primary agent-new-session-button" disabled={busy || session?.is_streaming || !selectedModel?.configured} onClick={() => create(Boolean(session))}>{session ? '＋ 新建全新会话' : '初始化创作会话'}</button>
            </div>
            {!modelToolbarCollapsed ? <>
            <label className="writer-field"><span>模型</span><select value={providerModel} onChange={event => { const value = event.target.value; setProviderModel(value); persistPreferences(value, thinkingLevel) }}>{models.map(model => <option disabled={!model.configured} key={`${model.provider}/${model.model_id}`} value={`${model.provider}/${model.model_id}`}>{model.provider}/{model.model_id}{model.configured ? ' · 已配置' : ' · 未配置'}</option>)}</select></label>
            <label className="writer-field agent-thinking-select"><span>思考等级</span><select value={thinkingLevel} onChange={event => { const value = event.target.value; setThinkingLevel(value); persistPreferences(providerModel, value) }}>{(capabilities?.thinking_levels || ['medium']).map(value => <option value={value} key={value}>{value}</option>)}</select></label>
            <div className="agent-toolbar-action">
                {session ? <div className="agent-session-controls"><label className="writer-field"><span>当前会话</span><select value={session.id} disabled={busy || session.is_streaming} onChange={event => selectSession(event.target.value).catch(err => setError(err.message))}>{sessions.map(item => <option value={item.id} key={item.id}>{item.title} · {new Date(item.updated_at || item.created_at).toLocaleString()}</option>)}</select></label></div> : null}
                <small>{session ? `共 ${sessions.length} 个独立会话；可切换查看，互不继承上下文` : selectedModel?.configured ? '凭据已配置' : '当前模型未配置凭据'}</small>
            </div>
            </> : null}
        </section>

        <div className="agent-workspace unified">
            <main className="agent-chat writer-panel">
                <div className="agent-chat-header"><div><h3>统一创作会话</h3><small>{connection} · {session?.waiting_approval_count > 0 ? `等待外部覆盖审批 ${session.waiting_approval_count} 项` : session?.status || '未创建'}{session?.queue_depth > 0 ? ` · ${session.queue_depth} 项排队` : ''} · {session?.model_provider || selectedModel?.provider || '—'}/{session?.model_id || selectedModel?.model_id || '—'}</small>{session && <div className="agent-context-usage" title={`动态压缩：普通对话 ${contextUsage.auto_compact_percent || 85}%；大型分析 ${contextUsage.large_task_compact_percent || 80}%；预计本轮接近 ${contextUsage.projected_safety_percent || 90}% 时提前压缩`}><span>上下文 {formatTokens(contextUsage.tokens)} / {formatTokens(contextUsage.effective_limit || 1_000_000)} ({typeof contextUsage.percent === 'number' ? `${contextUsage.percent}%` : '—'})</span><i><b style={{ width: `${contextPercent}%` }} /></i><small>动态压缩：普通 {contextUsage.auto_compact_percent || 85}% · 大型任务 {contextUsage.large_task_compact_percent || 80}% · 预计接近 {contextUsage.projected_safety_percent || 90}% 提前处理</small></div>}</div>{session && <div className="writer-row agent-chat-actions"><label className={`agent-rag-switch ${session.rag_enabled ? 'enabled' : ''}`} title="开启后，每条消息发送前都会自动执行故事检索"><input type="checkbox" checked={Boolean(session.rag_enabled)} disabled={busy || session.is_streaming} onChange={async event => { const enabled = event.target.checked; setBusy(true); try { setSession(await setAgentSessionRag(session.id, enabled)); await refreshSessions() } catch (err) { setError(err.message) } finally { setBusy(false) } }} /><span aria-hidden="true" /><strong>本会话自动 RAG</strong></label><label className={`agent-rag-switch agent-auto-approve-switch ${session.auto_approve ? 'enabled' : ''}`} title="仅对项目与软件目录之外的文件覆盖审批生效"><input type="checkbox" checked={Boolean(session.auto_approve)} disabled={busy} onChange={async event => { const enabled = event.target.checked; if (enabled && !window.confirm('开启后，项目与软件目录之外的文件覆盖也会自动确认。\n\n这可能改写外部文件，确认开启吗？')) return; setBusy(true); try { setSession(await setAgentSessionAutoApprove(session.id, enabled)); await Promise.all([refreshSessions(), refreshApprovals()]) } catch (err) { setError(err.message) } finally { setBusy(false) } }} /><span aria-hidden="true" /><strong>自动审批外部覆盖</strong></label><button disabled={!session.is_streaming} onClick={() => abortAgentSession(session.id)}>中止</button><button disabled={busy || session.is_streaming || session.is_compacting} onClick={compactContext}>{session.is_compacting ? '正在压缩…' : '立即压缩上下文'}</button></div>}</div>
                {currentApprovals.length > 0 && <section className="agent-inline-approvals" aria-label="当前会话待审批">
                    <div className="agent-panel-title"><h3>外部文件覆盖审批</h3><span>{currentApprovals.length}</span></div>
                    {currentApprovals.map(item => {
                        const artifacts = item.payload?.artifacts || {}
                        const missedNodes = Array.isArray(artifacts.missed_nodes) ? artifacts.missed_nodes : []
                        const pendingDisambiguation = Array.isArray(artifacts.pending_disambiguation) ? artifacts.pending_disambiguation : []
                        const isFinalize = item.operation === 'draft.finalize'
                        const entityChoicesReady = pendingDisambiguation.every((ambiguity, index) => {
                            const key = `${item.id}:${index}`
                            const value = approvalEntitySelections[key] || ''
                            return Boolean(value) && (!value.startsWith('custom:') || Boolean((approvalCustomInputs[key] || '').trim()))
                        })
                        const finalizeChoiceReady = approvalFinalizeConfirmed[item.id] && entityChoicesReady && (!missedNodes.length || Boolean(approvalMissedResolution[item.id]))
                        return <article className="agent-approval" key={item.id}>
                            <strong>{isFinalize ? `定稿第 ${item.payload?.chapter || '—'} 章` : item.operation}</strong>
                            <small>{isFinalize ? '将写入正式正文，并同步故事事实、记忆、伏笔、节奏和向量索引' : ''} · 有效至 {new Date(item.expires_at).toLocaleString()}</small>
                            {item.payload?.summary ? <p>{item.payload.summary}</p> : null}
                            {missedNodes.length ? <div className="writer-notice error"><strong>发现 {missedNodes.length} 个未履约节点，不能使用普通“确认执行”</strong><ul>{missedNodes.map((node, index) => <li key={index}>{typeof node === 'string' ? node : JSON.stringify(node)}</li>)}</ul><small>这不是权限风险，而是剧情一致性分歧，需要作者明确决定。</small></div> : null}
                            {pendingDisambiguation.length ? <section className="agent-disambiguation-box"><strong>请逐项确认实体关系</strong>{pendingDisambiguation.map((ambiguity, index) => {
                                const key = `${item.id}:${index}`
                                const choices = approvalAmbiguityChoices(ambiguity)
                                const selected = approvalEntitySelections[key] || ''
                                const recommendation = ambiguity?.recommendation || {}
                                return <article key={key}><div><strong>#{index + 1} “{ambiguity?.mention || ambiguity?.name || '未命名称呼'}”是否关联已有实体？</strong><small>{ambiguity?.context || ambiguity?.reason || '请依据正文语境确认。'}</small></div><label><span>快速选择</span><select value={selected} onChange={event => setApprovalEntitySelections(current => ({ ...current, [key]: event.target.value }))}><option value="">请选择…</option>{choices.map(choice => <option value={choice.value} key={choice.value}>{choice.label}{recommendation.candidate_id && choice.candidate_id === recommendation.candidate_id ? ' · AI 推荐' : ''}</option>)}</select></label>{selected.startsWith('custom:') ? <label><span>其他判断（必填）</span><textarea rows={3} value={approvalCustomInputs[key] || ''} placeholder="例如：不是钟嘉嘉爷爷，而是另一位尚未命名的退伍老兵；暂不建立亲属关系。" onChange={event => setApprovalCustomInputs(current => ({ ...current, [key]: event.target.value }))} /></label> : null}{selected ? <small>{choices.find(choice => choice.value === selected)?.reason}</small> : null}{recommendation.reason ? <small className="agent-ai-recommendation">Pi Agent 推荐：{recommendation.reason}</small> : null}</article>
                            })}{missedNodes.length ? <label><span>未履约节点处理</span><select value={approvalMissedResolution[item.id] || ''} onChange={event => setApprovalMissedResolution(current => ({ ...current, [item.id]: event.target.value }))}><option value="">请选择…</option><option value="accept_deviation">接受偏差并定稿</option><option value="defer_next_chapter">顺延到下一章并定稿</option></select></label> : null}<label className="agent-finalize-confirm"><input type="checkbox" checked={Boolean(approvalFinalizeConfirmed[item.id])} onChange={event => setApprovalFinalizeConfirmed(current => ({ ...current, [item.id]: event.target.checked }))} /><span>我已确认以上选择，并批准本次定稿</span></label></section> : null}
                            {!isFinalize ? <pre>{JSON.stringify(item.payload, null, 2)}</pre> : null}
                            <div className="writer-row agent-approval-actions">
                                <button disabled={busy} onClick={() => resolveApproval(item.id, 'reject')}>拒绝</button>
                                {isFinalize && pendingDisambiguation.length ? <button className="primary" disabled={busy || !finalizeChoiceReady} title={!finalizeChoiceReady ? '请完成所有实体选择，并勾选批准本次定稿' : ''} onClick={() => approveFinalizeWithChoices(item)}>确认选择并定稿</button> : isFinalize && missedNodes.length ? <>
                                    <button disabled={busy} onClick={() => reviseMissedNodes(item)}>退回并让 Agent 修订</button>
                                    <button disabled={busy} onClick={() => resolveApproval(item.id, 'approve', { missed_node_resolution: 'defer_next_chapter', resolution_reason: '作者确认将未履约节点顺延到下一章' })}>顺延下章并定稿</button>
                                    <button className="primary" disabled={busy} onClick={() => resolveApproval(item.id, 'approve', { missed_node_resolution: 'accept_deviation', resolution_reason: '作者确认接受正文与原细纲的偏差' })}>接受偏差并定稿</button>
                                </> : <button className="primary" disabled={busy} onClick={() => resolveApproval(item.id, 'approve')}>确认执行</button>}
                            </div>
                        </article>
                    })}
                </section>}
                {currentFailedWorkflows.length > 0 && <section className="agent-workflow-failures" aria-label="当前会话失败任务">
                    <div className="agent-panel-title"><h3>失败任务</h3><span>{currentFailedWorkflows.length}</span></div>
                    {currentFailedWorkflows.map(item => <article key={item.id}>
                        <div><strong>{workflowTypeLabel(item.type)} · 执行失败</strong><small>{item.updated_at ? new Date(item.updated_at).toLocaleString() : ''}</small></div>
                        <p>{item.error || '任务执行失败，但服务端没有返回具体原因。'}</p>
                        <button type="button" disabled={busy} onClick={() => clearFailedWorkflow(item)}>清理失败记录</button>
                    </article>)}
                    <small>清理只删除失败任务记录，不影响当前 Agent 会话与聊天内容。</small>
                </section>}
                {error && <div className="writer-notice error">{error}</div>}
                <div className="agent-messages-shell">
                <div className="agent-messages" ref={messagesRef} onScroll={trackMessageScroll}>
                    {!messages.length && !streaming && <p className="muted">创建会话后，可以让 Agent 查询故事状态、检索设定、规划、起草和审查。手动模式等待你确认；自动审批开启后默认确认全部审批，但仍严格等待每项执行完成后再继续。</p>}
                    {messages.map(item => {
                        if (item.role === 'user') return <details className="agent-message-fold agent-user-input" key={item.id}><summary><span>你的输入</span><small>{preview(item.text)}</small></summary><pre>{item.text}</pre></details>
                        if (item.role === 'toolResult') return <details className="agent-message-fold agent-tool-fold" key={item.id}><summary><span>工具输出 · {item.toolName || 'unknown'}</span><small>{preview(item.text)} · 点击展开</small></summary><pre>{item.text}</pre></details>
                        return <div className={`agent-message-group role-${item.role}`} key={item.id}>
                            {item.thinking && <details className="agent-message-fold agent-thinking"><summary><span>思考过程</span><small>{item.thinking.length} 字符 · 点击展开</small></summary><pre>{item.thinking}</pre></details>}
                            {item.text && <article className="writer-chat-message agent-output assistant"><strong>Pi Agent</strong><pre>{item.text}</pre></article>}
                            {latestQuickReply?.messageId === item.id && !session?.is_streaming ? <section className="agent-quick-reply" aria-label="快捷回复">
                                <div className="agent-quick-reply-title"><strong>快捷回复</strong><small>选择后会作为普通对话发送，不会直接执行操作</small></div>
                                {latestQuickReply.questions.map(question => {
                                    const key = `${item.id}:${question.id}`
                                    const selected = quickReplySelections[key] || ''
                                    return <fieldset key={key}><legend>{question.marker} {question.prompt}</legend><div className="agent-quick-reply-options">{question.options.map(option => <label className={selected === option.value ? 'selected' : ''} key={option.value}><input type="radio" name={`quick-reply-${key}`} value={option.value} checked={selected === option.value} onChange={() => setQuickReplySelections(current => ({ ...current, [key]: option.value }))} /><span>{option.label}</span></label>)}</div>{selected === 'custom' ? <textarea rows={2} value={quickReplyCustomInputs[key] || ''} placeholder="请输入你的自定义回复" onChange={event => setQuickReplyCustomInputs(current => ({ ...current, [key]: event.target.value }))} /> : null}</fieldset>
                                })}
                                <div className="writer-row"><button type="button" className="primary" disabled={busy || latestQuickReply.questions.some(question => { const key = `${item.id}:${question.id}`; const selected = quickReplySelections[key]; return !selected || (selected === 'custom' && !(quickReplyCustomInputs[key] || '').trim()) })} onClick={() => sendQuickReply(latestQuickReply, item.id)}>发送快捷回复</button><button type="button" disabled={busy} onClick={() => { const text = latestQuickReply.questions.map(question => `${question.marker} ${question.prompt}：`).join('\n'); setInput(current => current ? `${current}\n${text}` : text); setComposerSessionId(session.id) }}>转到输入框补充</button></div>
                            </section> : null}
                            {item.tools.map((tool, toolIndex) => <details className="agent-message-fold agent-tool-fold" key={`${item.id}-tool-${toolIndex}`}><summary><span>工具调用 · {tool.name}</span><small>点击查看参数</small></summary><pre>{JSON.stringify(tool.arguments, null, 2)}</pre></details>)}
                        </div>
                    })}
                    {thinkingStreaming && <details className="agent-message-fold agent-thinking streaming"><summary><span>正在思考</span><small>{thinkingStreaming.length} 字符 · 点击展开</small></summary><pre>{thinkingStreaming}</pre></details>}
                    {(streaming || session?.is_streaming) && <article className="writer-chat-message agent-output assistant streaming"><strong><span className="agent-reply-spinner" aria-hidden="true" />Pi Agent · 回复中</strong>{streaming ? <pre>{streaming}</pre> : <small className="agent-reply-waiting">正在等待首段输出…</small>}</article>}
                </div>
                {showJumpToLatest ? <button type="button" className="agent-jump-latest" onClick={() => scrollToLatest('smooth')} aria-label="跳转到会话底部">↓ 回到最新</button> : null}
                </div>
                {(session?.processing_logs || []).length ? <details className="agent-events"><summary>持久化关键处理日志（{session.processing_logs.length}）</summary>{session.processing_logs.map(item => <details className="agent-message-fold agent-tool-fold" key={item.id}><summary><span>{item.event_type}</span><small>{item.created_at ? new Date(item.created_at).toLocaleString() : ''} · 点击展开</small></summary><pre>{JSON.stringify(item.payload || {}, null, 2)}</pre></details>)}</details> : null}
                <label className="writer-field agent-composer"><span>发送任务</span><textarea rows={7} value={input} onChange={event => setInput(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); send() } }} placeholder="引用正文会先放在这里。请在 [我的问题] 下补充想讨论的细节，确认后再发送。" /></label>
                <div className="writer-row agent-composer-actions"><button className="primary" disabled={busy || !session || !composerReady(input)} onClick={send}>发送给 Agent</button><small className="muted">{input.includes('[我的问题]') && !composerReady(input) ? '请先在 [我的问题] 下补充内容' : 'Ctrl+Enter 发送；运行中再次发送会排队'}</small></div>
                <details className="agent-events"><summary>运行事件与关键处理日志（{events.length}）</summary>{events.slice(-30).map(event => {
                    const label = `${event.type} ${event.data?.tool_name || event.data?.error || ''}`.trim()
                    if (event.type === 'tool.completed' || event.type === 'tool.updated') return <details className="agent-message-fold agent-tool-fold" key={event.id}><summary><span>{label}</span><small>点击查看工具输出与记忆处理日志</small></summary><pre>{JSON.stringify(event.data?.result || event.data?.partial_result || event.data, null, 2)}</pre></details>
                    return <pre key={event.id}>{label}</pre>
                })}</details>
            </main>

        </div>
    </div>
}
