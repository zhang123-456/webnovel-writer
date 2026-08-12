import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
    abortAgentSession,
    compactAgentSession,
    createAgentSession,
    deleteAgentSession,
    fetchAgentApprovals,
    fetchAgentCapabilities,
    fetchAgentModels,
    fetchAgentPreferences,
    fetchAgentSession,
    fetchAgentSessions,
    resolveAgentApproval,
    saveAgentPreferences,
    sendAgentMessage,
    setAgentSessionRag,
    subscribeAgentEvents,
} from '../api.js'

function messageParts(message, index) {
    const source = message?.message || message || {}
    const content = source.content
    const blocks = Array.isArray(content) ? content : [{ type: 'text', text: typeof content === 'string' ? content : '' }]
    const rawText = blocks.filter(item => item?.type === 'text').map(item => item.text || '').join('')
    const text = source.role === 'user'
        ? rawText.replace(/\n*\[AGENT_REFERENCE_CONTEXT\][\s\S]*?\[\/AGENT_REFERENCE_CONTEXT\]/g, '\n\n[引用正文已附带给 Agent，界面已隐藏]').replace(/\n*\[AUTO_RAG_CONTEXT\][\s\S]*?\[\/AUTO_RAG_CONTEXT\]/g, '\n\n[自动 RAG 检索结果已注入，详细过程请查看系统状态日志]')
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

const composerStorageKey = sessionId => `webnovel-writer.agent.composer.${sessionId}`
const referenceStorageKey = sessionId => `webnovel-writer.agent.reference.${sessionId}`
const composerReady = value => {
    const marker = '[我的问题]'
    if (!value.trim()) return false
    if (!value.includes(marker)) return true
    return value.slice(value.lastIndexOf(marker) + marker.length).trim().length > 0
}

export default function AgentPanel({ initialSessionId = '', compact = false }) {
    const [capabilities, setCapabilities] = useState<any>(null)
    const [models, setModels] = useState<any[]>([])
    const [sessions, setSessions] = useState<any[]>([])
    const [session, setSession] = useState<any>(null)
    const [approvals, setApprovals] = useState<any[]>([])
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

    const sortSessions = records => [...records].sort((left, right) => String(right.updated_at || right.created_at || '').localeCompare(String(left.updated_at || left.created_at || '')))
    const refreshSessions = useCallback(() => fetchAgentSessions().then(records => setSessions(sortSessions(records))), [])
    const refreshApprovals = useCallback(() => fetchAgentApprovals('pending').then(setApprovals), [])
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
        return refreshSession(id)
    }, [refreshSession])

    useEffect(() => {
        Promise.all([fetchAgentCapabilities(), fetchAgentModels(), fetchAgentSessions(), fetchAgentApprovals('pending'), fetchAgentPreferences()])
            .then(([caps, availableModels, records, pending, preferences]) => {
                const sortedModels = [...availableModels].sort((left, right) => {
                    if (left.configured !== right.configured) return left.configured ? -1 : 1
                    return `${left.provider}/${left.model_id}`.localeCompare(`${right.provider}/${right.model_id}`)
                })
                const sortedSessions = sortSessions(records)
                setCapabilities(caps); setModels(sortedModels); setSessions(sortedSessions); setApprovals(pending)
                const preferred = sortedModels.find(model => model.configured && model.provider === preferences.model_provider && model.model_id === preferences.model_id)
                const first = preferred || sortedModels[0]
                if (first) setProviderModel(`${first.provider}/${first.model_id}`)
                if ((caps.thinking_levels || []).includes(preferences.thinking_level)) setThinkingLevel(preferences.thinking_level)
                const initial = sortedSessions.find(record => record.id === initialSessionId) || sortedSessions[0]
                if (initial) selectSession(initial.id).catch(() => {})
            }).catch(err => setError(err.message))
    }, [selectSession, initialSessionId])

    useEffect(() => {
        if (!session?.id) return undefined
        setConnection('connecting')
        return subscribeAgentEvents(session.id, event => {
            setConnection('connected')
            setEvents(current => [...current.slice(-99), event])
            if (event.type === 'message.delta') setStreaming(current => current + (event.data?.delta || ''))
            if (event.type === 'thinking.delta') setThinkingStreaming(current => current + (event.data?.delta || ''))
            if (['message.completed', 'run.completed', 'run.failed', 'run.aborted'].includes(event.type)) {
                refreshSession(session.id).catch(() => {})
                refreshSessions().catch(() => {})
            }
            if (event.type === 'approval.required') refreshApprovals().catch(() => {})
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

    useEffect(() => {
        if (!session?.id) return
        setInput(sessionStorage.getItem(composerStorageKey(session.id)) || '')
        setComposerSessionId(session.id)
    }, [session?.id])

    useEffect(() => {
        if (!session?.id || composerSessionId !== session.id) return
        const key = composerStorageKey(session.id)
        if (input) sessionStorage.setItem(key, input)
        else sessionStorage.removeItem(key)
    }, [session?.id, composerSessionId, input])

    useEffect(() => {
        if (!session?.id) return undefined
        const interval = session.is_streaming || session.status === 'running' ? 2500 : 10_000
        const timer = window.setInterval(() => refreshSession(session.id).catch(() => {}), interval)
        return () => window.clearInterval(timer)
    }, [session?.id, session?.is_streaming, session?.status, refreshSession])

    useEffect(() => {
        const refreshOverview = () => {
            refreshSessions().catch(() => {})
            refreshApprovals().catch(() => {})
            if (activeSessionIdRef.current) refreshSession(activeSessionIdRef.current).catch(() => {})
        }
        const timer = window.setInterval(refreshOverview, 5000)
        const onVisibilityChange = () => { if (document.visibilityState === 'visible') refreshOverview() }
        window.addEventListener('focus', refreshOverview)
        document.addEventListener('visibilitychange', onVisibilityChange)
        return () => {
            window.clearInterval(timer)
            window.removeEventListener('focus', refreshOverview)
            document.removeEventListener('visibilitychange', onVisibilityChange)
        }
    }, [refreshApprovals, refreshSession, refreshSessions])

    const create = async () => {
        setBusy(true); setError(''); setEvents([]); setStreaming(''); setThinkingStreaming('')
        try {
            const separator = providerModel.indexOf('/')
            const model = separator > 0 ? { provider: providerModel.slice(0, separator), modelId: providerModel.slice(separator + 1) } : undefined
            if (model) await saveAgentPreferences({ model_provider: model.provider, model_id: model.modelId, thinking_level: thinkingLevel })
            const value = await createAgentSession({ mode: 'agent', thinkingLevel, ...(model ? { model } : {}) })
            activeSessionIdRef.current = value.id
            sessionRequestRef.current += 1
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

    const resolveApproval = async (id, action) => {
        setBusy(true); setError('')
        try { await resolveAgentApproval(id, action); await refreshApprovals(); if (session) await refreshSession(session.id) }
        catch (err) { setError(err.message) } finally { setBusy(false) }
    }

    const messages = useMemo(() => (session?.messages || []).map(messageParts).filter(item => item.text || item.thinking || item.tools.length), [session?.messages])
    const selectedModel = models.find(model => `${model.provider}/${model.model_id}` === providerModel)
    const approvalCounts = useMemo(() => approvals.reduce((counts, item) => {
        counts[item.session_id] = (counts[item.session_id] || 0) + 1
        return counts
    }, {}), [approvals])
    const currentApprovals = approvals.filter(item => item.session_id === session?.id)
    const persistPreferences = (modelValue, levelValue) => {
        const separator = modelValue.indexOf('/')
        if (separator < 1) return
        saveAgentPreferences({ model_provider: modelValue.slice(0, separator), model_id: modelValue.slice(separator + 1), thinking_level: levelValue }).catch(err => setError(err.message))
    }

    return <div className={`agent-page-layout ${compact ? 'compact' : ''}`.trim()}>
        <section className="agent-toolbar writer-panel">
            <label className="writer-field"><span>模型</span><select value={providerModel} onChange={event => { const value = event.target.value; setProviderModel(value); persistPreferences(value, thinkingLevel) }}>{models.map(model => <option disabled={!model.configured} key={`${model.provider}/${model.model_id}`} value={`${model.provider}/${model.model_id}`}>{model.provider}/{model.model_id}{model.configured ? ' · 已配置' : ' · 未配置'}</option>)}</select></label>
            <label className="writer-field agent-thinking-select"><span>思考等级</span><select value={thinkingLevel} onChange={event => { const value = event.target.value; setThinkingLevel(value); persistPreferences(providerModel, value) }}>{(capabilities?.thinking_levels || ['medium']).map(value => <option value={value} key={value}>{value}</option>)}</select></label>
            <div className="agent-toolbar-action"><button className="primary" disabled={busy || !selectedModel?.configured} onClick={create}>新建 Agent 会话</button><small>{selectedModel?.configured ? '凭据已配置' : '当前模型未配置凭据'}</small></div>
        </section>

        <div className="agent-workspace">
            <aside className="agent-sidebar writer-panel">
                <div className="agent-panel-title"><h3>会话记录</h3><span>{sessions.length}</span></div>
                <div className="agent-session-list">{sessions.map(item => <button className={`${session?.id === item.id ? 'active' : ''} ${approvalCounts[item.id] ? 'has-approval' : ''}`.trim()} key={item.id} onClick={() => selectSession(item.id).catch(err => setError(err.message))}><span className="agent-session-heading"><strong>{item.title || '未命名会话'}</strong>{approvalCounts[item.id] ? <b>{approvalCounts[item.id]} 项待审批</b> : null}</span><small>{item.model_provider}/{item.model_id || '自动'} · {item.status}{item.rag_enabled ? ' · 自动 RAG' : ''}</small><small>最近处理：{item.updated_at ? new Date(item.updated_at).toLocaleString() : '—'}</small></button>)}</div>
                {session && <div className="agent-delete-session"><button disabled={busy || session.is_streaming || session.status === 'running'} title={session.is_streaming || session.status === 'running' ? '正在对话或排队执行的会话不能删除，请先中止或等待完成' : '删除当前会话'} onClick={async () => {
                    if (!window.confirm('删除这个会话记录？删除后无法恢复。')) return
                    setBusy(true); setError('')
                    try {
                        const deletedId = session.id
                        await deleteAgentSession(deletedId)
                        const records = sortSessions(await fetchAgentSessions())
                        setSessions(records)
                        const next = records.find(item => item.id !== deletedId)
                        if (next) await selectSession(next.id)
                        else { activeSessionIdRef.current = ''; sessionRequestRef.current += 1; setSession(null) }
                    } catch (err) { setError(err.message) }
                    finally { setBusy(false) }
                }}>删除当前会话</button>{session.is_streaming || session.status === 'running' ? <small>会话处理中，暂时不能删除</small> : null}</div>}
            </aside>

            <main className="agent-chat writer-panel">
                <div className="agent-chat-header"><div><h3>创作会话</h3><small>{connection} · {session?.status || '未创建'} · {session?.model_provider || selectedModel?.provider || '—'}/{session?.model_id || selectedModel?.model_id || '—'}</small></div>{session && <div className="writer-row"><label className={`agent-rag-switch ${session.rag_enabled ? 'enabled' : ''}`} title="开启后，每条消息发送前都会自动执行故事检索"><input type="checkbox" checked={Boolean(session.rag_enabled)} disabled={busy || session.is_streaming} onChange={async event => { const enabled = event.target.checked; setBusy(true); try { setSession(await setAgentSessionRag(session.id, enabled)); await refreshSessions() } catch (err) { setError(err.message) } finally { setBusy(false) } }} /><span aria-hidden="true" /><strong>本会话自动 RAG</strong></label><button disabled={!session.is_streaming} onClick={() => abortAgentSession(session.id)}>中止</button><button disabled={session.is_streaming} onClick={() => compactAgentSession(session.id)}>压缩上下文</button></div>}</div>
                {currentApprovals.length > 0 && <section className="agent-inline-approvals" aria-label="当前会话待审批">
                    <div className="agent-panel-title"><h3>当前会话等待审批</h3><span>{currentApprovals.length}</span></div>
                    {currentApprovals.map(item => <article className="agent-approval" key={item.id}><strong>{item.operation}</strong><small>有效至 {new Date(item.expires_at).toLocaleString()}</small><pre>{JSON.stringify(item.payload, null, 2)}</pre><div className="writer-row"><button disabled={busy} onClick={() => resolveApproval(item.id, 'reject')}>拒绝</button><button className="primary" disabled={busy} onClick={() => resolveApproval(item.id, 'approve')}>确认执行</button></div></article>)}
                </section>}
                {error && <div className="writer-notice error">{error}</div>}
                <div className="agent-messages">
                    {!messages.length && !streaming && <p className="muted">创建会话后，可以让 Agent 查询故事状态、检索设定、规划、起草和审查。定稿与写入大纲始终需要人工确认。</p>}
                    {messages.map(item => {
                        if (item.role === 'user') return <details className="agent-message-fold agent-user-input" key={item.id}><summary><span>你的输入</span><small>{preview(item.text)}</small></summary><pre>{item.text}</pre></details>
                        if (item.role === 'toolResult') return <details className="agent-message-fold agent-tool-fold" key={item.id}><summary><span>工具输出 · {item.toolName || 'unknown'}</span><small>{preview(item.text)} · 点击展开</small></summary><pre>{item.text}</pre></details>
                        return <div className={`agent-message-group role-${item.role}`} key={item.id}>
                            {item.thinking && <details className="agent-message-fold agent-thinking"><summary><span>思考过程</span><small>{item.thinking.length} 字符 · 点击展开</small></summary><pre>{item.thinking}</pre></details>}
                            {item.text && <article className="writer-chat-message agent-output assistant"><strong>Pi Agent</strong><pre>{item.text}</pre></article>}
                            {item.tools.map((tool, toolIndex) => <details className="agent-message-fold agent-tool-fold" key={`${item.id}-tool-${toolIndex}`}><summary><span>工具调用 · {tool.name}</span><small>点击查看参数</small></summary><pre>{JSON.stringify(tool.arguments, null, 2)}</pre></details>)}
                        </div>
                    })}
                    {thinkingStreaming && <details className="agent-message-fold agent-thinking streaming"><summary><span>正在思考</span><small>{thinkingStreaming.length} 字符 · 点击展开</small></summary><pre>{thinkingStreaming}</pre></details>}
                    {streaming && <article className="writer-chat-message agent-output assistant streaming"><strong>Pi Agent · 回复中</strong><pre>{streaming}</pre></article>}
                </div>
                {(session?.processing_logs || []).length ? <details className="agent-events"><summary>持久化关键处理日志（{session.processing_logs.length}）</summary>{session.processing_logs.map(item => <details className="agent-message-fold agent-tool-fold" key={item.id}><summary><span>{item.event_type}</span><small>{item.created_at ? new Date(item.created_at).toLocaleString() : ''} · 点击展开</small></summary><pre>{JSON.stringify(item.payload || {}, null, 2)}</pre></details>)}</details> : null}
                <label className="writer-field agent-composer"><span>发送任务</span><textarea rows={7} value={input} onChange={event => setInput(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); send() } }} placeholder="引用正文会先放在这里。请在 [我的问题] 下补充想讨论的细节，确认后再发送。" /></label>
                <div className="writer-row"><button className="primary" disabled={busy || !session || !composerReady(input)} onClick={send}>发送给 Agent</button><small className="muted">{input.includes('[我的问题]') && !composerReady(input) ? '请先在 [我的问题] 下补充内容' : 'Ctrl+Enter 发送；运行中再次发送会排队'}</small></div>
                <details className="agent-events"><summary>运行事件与关键处理日志（{events.length}）</summary>{events.slice(-30).map(event => {
                    const label = `${event.type} ${event.data?.tool_name || event.data?.error || ''}`.trim()
                    if (event.type === 'tool.completed' || event.type === 'tool.updated') return <details className="agent-message-fold agent-tool-fold" key={event.id}><summary><span>{label}</span><small>点击查看工具输出与记忆处理日志</small></summary><pre>{JSON.stringify(event.data?.result || event.data?.partial_result || event.data, null, 2)}</pre></details>
                    return <pre key={event.id}>{label}</pre>
                })}</details>
            </main>

        </div>
    </div>
}
