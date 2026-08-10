import { useEffect, useRef, useState } from 'react'
import { subscribeWriterEvents } from '../api.js'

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
    } catch {
        return []
    }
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

export default function WriterConsole() {
    const [entries, setEntries] = useState(restoreEntries)
    const [open, setOpen] = useState(() => sessionStorage.getItem(OPEN_KEY) !== 'false')
    const endRef = useRef(null)

    useEffect(() => subscribeWriterEvents(event => {
        if (event.type === 'llm_console') {
            setEntries(current => appendConsoleEntry(current, event))
        } else if (event.type === 'workflow' && event.workflow) {
            setEntries(current => appendConsoleEntry(current, {
                event: 'workflow',
                timestamp: new Date().toISOString(),
                workflow_id: event.workflow.id,
                task: event.workflow.type,
                content: `${event.workflow.stage} · ${event.workflow.status} · ${event.workflow.progress}%`,
            }))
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
        if (open) endRef.current?.scrollIntoView({ block: 'nearest' })
    }, [entries, open])

    const clear = () => {
        setEntries([])
        sessionStorage.removeItem(STORAGE_KEY)
    }

    const copyAll = async () => {
        const text = entries.map(item => {
            const head = `[${item.timestamp || ''}] ${CONSOLE_LABELS[item.event] || item.event} ${item.model || ''} ${item.task || ''}`
            return `${head}\n${item.content || ''}`.trim()
        }).join('\n\n')
        await navigator.clipboard.writeText(text)
    }

    return (
        <section className={`writer-console ${open ? 'open' : ''}`.trim()}>
            <header className="writer-console-header">
                <button type="button" className="writer-console-toggle" onClick={() => setOpen(current => !current)} aria-expanded={open}>
                    <span className="writer-console-dot" />
                    DeepSeek 调用控制台
                    <small>{entries.length} 条事件</small>
                    <span className="writer-console-chevron">{open ? '▼' : '▲'}</span>
                </button>
                <div className="writer-console-actions">
                    <button type="button" disabled={!entries.length} onClick={copyAll}>复制全部</button>
                    <button type="button" disabled={!entries.length} onClick={clear}>清空</button>
                </div>
            </header>
            {open ? <div className="writer-console-body">
                {!entries.length ? <div className="writer-console-empty">控制台会常驻在客户端中，切换页面或刷新不会清空当前会话记录。</div> : null}
                {entries.map(item => {
                    const isContent = ['response', 'reasoning', 'reasoning_delta', 'content_delta'].includes(item.event)
                    const usageText = item.event === 'usage'
                        ? `cache hit ${item.prompt_cache_hit_tokens || 0} · miss ${item.prompt_cache_miss_tokens || 0} · output ${item.completion_tokens || 0} · ${item.latency_ms || 0} ms · $${Number(item.estimated_cost_usd || 0).toFixed(6)}`
                        : ''
                    const requestText = item.event === 'request'
                        ? `attempt ${item.attempt || 1} · ${item.transport || 'python_direct'} · ${item.thinking ? '思考模式' : '非思考模式'}${item.stream ? ' · stream' : ''}${item.json_mode ? ' · JSON' : ''}${item.warmup ? ' · cache warmup' : ''}`
                        : ''
                    return <article className={`writer-console-entry event-${item.event}`} key={item.key}>
                        <div className="writer-console-meta">
                            <span>{CONSOLE_LABELS[item.event] || item.event}</span>
                            <b>{item.model || 'runtime'}</b>
                            <code>{item.task || item.workflow?.type || '—'}</code>
                            <time>{item.timestamp ? new Date(item.timestamp).toLocaleTimeString() : ''}</time>
                        </div>
                        {isContent ? <details open><summary>查看完整内容 · {(item.content || '').length} 字符</summary><pre>{item.content}</pre></details> : null}
                        {!isContent && (usageText || requestText || item.content) ? <pre className="writer-console-line">{usageText || requestText || item.content}</pre> : null}
                    </article>
                })}
                <div ref={endRef} />
            </div> : null}
        </section>
    )
}
