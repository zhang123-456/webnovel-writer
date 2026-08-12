import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { fetchWriterWorkflows, subscribeWriterEvents } from '../api.js'

const STORAGE_KEY = 'webnovel-writer.console.v1'
const OPEN_KEY = 'webnovel-writer.console.open'
const MAX_ENTRIES = 200
const MAX_CONTENT_LENGTH = 250_000

const CONSOLE_LABELS = {
    request: '请求', response: 'AI 回复', reasoning: '思考内容', reasoning_delta: '思考内容',
    content_delta: '流式回复', usage: '用量', retry: '重试', error: '错误',
    schema_error: 'JSON 校验', workflow: '工作流',
}

function restoreEntries() {
    try {
        const value = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || '[]')
        return Array.isArray(value) ? value.slice(-MAX_ENTRIES) : []
    } catch { return [] }
}

function appendConsoleEntry(entries, event) {
    const mergeable = ['content_delta', 'reasoning_delta'].includes(event.event)
    const last = entries[entries.length - 1]
    if (mergeable && last && last.event === event.event && last.workflow_id === event.workflow_id
        && last.task === event.task && last.model === event.model) {
        const content = `${last.content || ''}${event.content || ''}`.slice(-MAX_CONTENT_LENGTH)
        return [...entries.slice(0, -1), { ...last, content }]
    }
    const next = { ...event, key: event.key || `${event.timestamp || Date.now()}-${crypto.randomUUID()}` }
    if (typeof next.content === 'string') next.content = next.content.slice(-MAX_CONTENT_LENGTH)
    return [...entries, next].slice(-MAX_ENTRIES)
}

function workflowSummary(workflow) {
    const request = workflow.request || {}
    if (workflow.type === 'chat') return request.instruction || 'DeepSeek 对话'
    if (request.instruction) return request.instruction
    const chapter = request.chapter ? `第 ${request.chapter} 章` : ''
    return chapter || workflow.type || '工作流'
}

export default function WriterConsole({ open, onOpenChange }) {
    const navigate = useNavigate()
    const [entries, setEntries] = useState(restoreEntries)
    const [view, setView] = useState('live')
    const [history, setHistory] = useState([])
    const [query, setQuery] = useState('')
    const [historyLoading, setHistoryLoading] = useState(false)
    const [historyError, setHistoryError] = useState('')
    const endRef = useRef(null)

    const loadHistory = () => {
        setHistoryLoading(true); setHistoryError('')
        fetchWriterWorkflows(100).then(setHistory).catch(error => setHistoryError(error.message)).finally(() => setHistoryLoading(false))
    }

    useEffect(() => subscribeWriterEvents(event => {
        if (event.type === 'llm_console') {
            setEntries(current => appendConsoleEntry(current, event))
        } else if (event.type === 'workflow' && event.workflow) {
            setEntries(current => appendConsoleEntry(current, {
                event: 'workflow', timestamp: new Date().toISOString(), workflow_id: event.workflow.id,
                task: event.workflow.type, content: `${event.workflow.stage} · ${event.workflow.status} · ${event.workflow.progress}%`,
            }))
            setHistory(current => current.some(item => item.id === event.workflow.id)
                ? current.map(item => item.id === event.workflow.id ? event.workflow : item)
                : [event.workflow, ...current])
        }
    }), [])

    useEffect(() => {
        const timer = window.setTimeout(() => {
            try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(entries)) } catch { /* storage quota/private mode */ }
        }, 250)
        return () => window.clearTimeout(timer)
    }, [entries])

    useEffect(() => {
        sessionStorage.setItem(OPEN_KEY, String(open))
        if (open && view === 'live') endRef.current?.scrollIntoView({ block: 'nearest' })
    }, [entries, open, view])

    useEffect(() => { if (open && view === 'history' && !history.length) loadHistory() }, [open, view])

    const filteredHistory = useMemo(() => {
        const keyword = query.trim().toLowerCase()
        if (!keyword) return history
        return history.filter(item => JSON.stringify({ id: item.id, type: item.type, status: item.status, request: item.request, result: item.result }).toLowerCase().includes(keyword))
    }, [history, query])

    const clear = () => { setEntries([]); sessionStorage.removeItem(STORAGE_KEY) }
    const copyAll = async () => {
        const text = entries.map(item => {
            const head = `[${item.timestamp || ''}] ${CONSOLE_LABELS[item.event] || item.event} ${item.model || ''} ${item.task || ''}`
            return `${head}\n${item.content || ''}`.trim()
        }).join('\n\n')
        await navigator.clipboard.writeText(text)
    }
    const restoreWorkflow = workflow => {
        navigate(`/agent?view=workbench&restore=${encodeURIComponent(workflow.id)}`)
    }

    return (
        <section className={`writer-console ${open ? 'open' : 'collapsed'}`}>
            <header className="writer-console-header">
                <button type="button" className="writer-console-toggle" title={open ? '向右折叠 DeepSeek 控制台' : '展开 DeepSeek 控制台'} onClick={() => onOpenChange(!open)} aria-expanded={open}>
                    <span className="writer-console-chevron">{open ? '▶' : '◀'}</span>
                    <span className="writer-console-dot" />
                    <span className="writer-console-title">DeepSeek 控制台</span>
                    <small>{view === 'live' ? `${entries.length} 条事件` : `${history.length} 条历史`}</small>
                </button>
                {open && <div className="writer-console-actions">
                    {view === 'live' ? <><button type="button" disabled={!entries.length} onClick={copyAll}>复制</button><button type="button" disabled={!entries.length} onClick={clear}>清空</button></> : <button type="button" disabled={historyLoading} onClick={loadHistory}>刷新</button>}
                </div>}
            </header>
            {open && <>
                <nav className="writer-console-tabs">
                    <button className={view === 'live' ? 'active' : ''} onClick={() => setView('live')}>实时调用</button>
                    <button className={view === 'history' ? 'active' : ''} onClick={() => setView('history')}>历史与恢复</button>
                </nav>
                {view === 'live' ? <div className="writer-console-body">
                    {!entries.length && <div className="writer-console-empty">DeepSeek 调用事件会保留在当前浏览器会话中。</div>}
                    {entries.map(item => {
                        const isContent = ['response', 'reasoning', 'reasoning_delta', 'content_delta'].includes(item.event)
                        const usageText = item.event === 'usage' ? `cache hit ${item.prompt_cache_hit_tokens || 0} · miss ${item.prompt_cache_miss_tokens || 0} · output ${item.completion_tokens || 0} · ${item.latency_ms || 0} ms · $${Number(item.estimated_cost_usd || 0).toFixed(6)}` : ''
                        const requestText = item.event === 'request' ? `attempt ${item.attempt || 1} · ${item.transport || 'direct'} · ${item.thinking ? '思考模式' : '非思考模式'}${item.stream ? ' · stream' : ''}${item.json_mode ? ' · JSON' : ''}` : ''
                        return <article className={`writer-console-entry event-${item.event}`} key={item.key}>
                            <div className="writer-console-meta"><span>{CONSOLE_LABELS[item.event] || item.event}</span><b>{item.model || 'runtime'}</b><code>{item.task || '—'}</code><time>{item.timestamp ? new Date(item.timestamp).toLocaleTimeString() : ''}</time></div>
                            {isContent && <details open><summary>查看完整内容 · {(item.content || '').length} 字符</summary><pre>{item.content}</pre></details>}
                            {!isContent && (usageText || requestText || item.content) && <pre className="writer-console-line">{usageText || requestText || item.content}</pre>}
                        </article>
                    })}
                    <div ref={endRef} />
                </div> : <div className="writer-console-body writer-console-history">
                    <label className="writer-console-search"><span>查询历史</span><input value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索类型、章节、内容或状态" /></label>
                    {historyError && <div className="writer-console-empty error">{historyError}</div>}
                    {historyLoading && <div className="writer-console-empty">正在读取历史记录…</div>}
                    {!historyLoading && !filteredHistory.length && <div className="writer-console-empty">没有匹配的历史工作流。</div>}
                    {filteredHistory.map(item => <article className="writer-console-history-item" key={item.id}>
                        <div><strong>{item.type || 'workflow'}</strong><span className={`status-${item.status}`}>{item.status}</span></div>
                        <p>{workflowSummary(item)}</p>
                        <small>{new Date(item.updated_at || item.created_at).toLocaleString()} · {item.stage || '—'} · {item.progress || 0}%</small>
                        <button type="button" onClick={() => restoreWorkflow(item)}>恢复到创作工作台</button>
                    </article>)}
                </div>}
            </>}
        </section>
    )
}
