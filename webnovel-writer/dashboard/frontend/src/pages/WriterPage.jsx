import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
    fetchWriterCapabilities,
    fetchWriterDraft,
    fetchWriterSettings,
    fetchWriterUsage,
    fetchWriterWorkflow,
    finalizeWriterDraft,
    saveWriterDraft,
    saveWriterSettings,
    startWriterWorkflow,
    subscribeWriterEvents,
    testWriterRagSettings,
    testWriterSettings,
    writerWorkflowAction,
} from '../api.js'

const EMPTY_SETTINGS = {
    base_url: 'https://api.deepseek.com',
    fast_model: 'deepseek-v4-flash',
    deep_model: 'deepseek-v4-pro',
    timeout_seconds: 180,
    api_key: '',
    provider_transport: 'direct',
    bridge_base_url: 'https://api.deepseek.com/anthropic',
    bridge_available: false,
    embedding_provider: 'modelscope',
    embedding_base_url: 'https://api-inference.modelscope.cn/v1',
    embedding_model: 'Qwen/Qwen3-Embedding-8B',
    embedding_api_key: '',
    rerank_provider: 'jina',
    rerank_base_url: 'https://api.jina.ai/v1',
    rerank_model: 'jina-reranker-v3',
    rerank_api_key: '',
    rerank_uses_embedding_key: false,
}

const RAG_PRESETS = {
    embedding: {
        siliconflow: {
            label: '硅基流动', base_url: 'https://api.siliconflow.cn/v1',
            models: ['BAAI/bge-m3', 'Qwen/Qwen3-Embedding-0.6B', 'Qwen/Qwen3-Embedding-4B', 'Qwen/Qwen3-Embedding-8B'],
        },
        modelscope: {
            label: 'ModelScope 魔搭', base_url: 'https://api-inference.modelscope.cn/v1',
            models: ['Qwen/Qwen3-Embedding-8B', 'Qwen/Qwen3-Embedding-4B', 'Qwen/Qwen3-Embedding-0.6B'],
        },
        jina: {
            label: 'Jina AI', base_url: 'https://api.jina.ai/v1',
            models: ['jina-embeddings-v3'],
        },
        custom: { label: '自定义兼容接口', base_url: '', models: [] },
    },
    rerank: {
        siliconflow: {
            label: '硅基流动', base_url: 'https://api.siliconflow.cn/v1',
            models: ['BAAI/bge-reranker-v2-m3', 'Qwen/Qwen3-Reranker-0.6B', 'Qwen/Qwen3-Reranker-4B', 'Qwen/Qwen3-Reranker-8B'],
        },
        jina: {
            label: 'Jina AI', base_url: 'https://api.jina.ai/v1',
            models: ['jina-reranker-v3'],
        },
        dashscope: {
            label: '阿里云百炼', base_url: 'https://dashscope.aliyuncs.com',
            models: ['gte-rerank-v2', 'qwen3-vl-rerank'],
        },
        custom: { label: '自定义兼容接口', base_url: '', models: [] },
    },
}

const NOVEL_LABELS = {
    workspace_root: '保存位置', title: '书名', genre: '题材', protagonist_name: '主角姓名',
    protagonist_desire: '主角欲望', protagonist_flaw: '主角缺陷', target_chapters: '目标章节', target_words: '目标字数',
}

const editorCacheKey = chapter => `webnovel-writer.editor.chapter.${chapter}`

function readEditorCache(chapter) {
    try {
        const cached = JSON.parse(sessionStorage.getItem(editorCacheKey(chapter)) || 'null')
        return cached && typeof cached.content === 'string' ? cached : null
    } catch {
        return null
    }
}

function Field({ label, children }) {
    return <label className="writer-field"><span>{label}</span>{children}</label>
}

function Notice({ kind = 'info', children }) {
    return children ? <div className={`writer-notice ${kind}`}>{children}</div> : null
}

export default function WriterPage() {
    const [tab, setTab] = useState('write')
    const [capabilities, setCapabilities] = useState(null)
    const [settings, setSettings] = useState(EMPTY_SETTINGS)
    const [chapter, setChapter] = useState(1)
    const [instruction, setInstruction] = useState('按照章纲完成本章，强化开篇钩子和章末悬念。')
    const [draft, setDraft] = useState(null)
    const [editorContent, setEditorContent] = useState('')
    const [editorDirty, setEditorDirty] = useState(false)
    const [selectedText, setSelectedText] = useState('')
    const [selectionLength, setSelectionLength] = useState(0)
    const [chatMessage, setChatMessage] = useState('')
    const [chatHistory, setChatHistory] = useState([])
    const [chatStreaming, setChatStreaming] = useState('')
    const [workflow, setWorkflow] = useState(null)
    const [streamed, setStreamed] = useState('')
    const [usage, setUsage] = useState(null)
    const [busy, setBusy] = useState(false)
    const [message, setMessage] = useState('')
    const [error, setError] = useState('')
    const [plan, setPlan] = useState({ volume: 1, start: 1, end: 10, instruction: '规划第一卷主线、爽点循环和章末钩子。' })
    const [novel, setNovel] = useState({ workspace_root: '', title: '', genre: '都市', protagonist_name: '', protagonist_desire: '', protagonist_flaw: '', target_chapters: 300, target_words: 900000 })
    const draftLoadSequence = useRef(0)
    const editorRef = useRef(null)
    const chatWorkflowId = useRef('')
    const completedChatIds = useRef(new Set())

    const loadUsage = useCallback(() => fetchWriterUsage().then(setUsage).catch(() => {}), [])
    const loadDraft = useCallback(async value => {
        const sequence = ++draftLoadSequence.current
        try {
            const loaded = await fetchWriterDraft(value)
            if (sequence !== draftLoadSequence.current) return
            const cached = readEditorCache(value)
            setDraft(loaded)
            if (cached && Number(cached.baseRevision) === Number(loaded.revision)) {
                setEditorContent(cached.content)
                setEditorDirty(true)
            } else {
                setEditorContent(loaded.content || '')
                setEditorDirty(false)
            }
        } catch {
            if (sequence !== draftLoadSequence.current) return
            const cached = readEditorCache(value)
            setDraft(null)
            setEditorContent(cached?.content || '')
            setEditorDirty(Boolean(cached))
        }
    }, [])

    useEffect(() => {
        if (!editorDirty) return
        try {
            sessionStorage.setItem(editorCacheKey(chapter), JSON.stringify({
                content: editorContent,
                baseRevision: draft?.revision || 0,
            }))
        } catch { /* storage quota/private mode */ }
    }, [chapter, draft?.revision, editorContent, editorDirty])

    useEffect(() => {
        const warnUnsaved = event => {
            if (!editorDirty) return
            event.preventDefault()
            event.returnValue = ''
        }
        window.addEventListener('beforeunload', warnUnsaved)
        return () => window.removeEventListener('beforeunload', warnUnsaved)
    }, [editorDirty])

    useEffect(() => {
        fetchWriterCapabilities().then(value => {
            setCapabilities(value)
            setNovel(current => ({ ...current, workspace_root: current.workspace_root || value.workspace_root || '' }))
        }).catch(err => setError(err.message))
        fetchWriterSettings().then(value => setSettings({ ...EMPTY_SETTINGS, ...value, api_key: '' })).catch(err => setError(err.message))
        loadDraft(chapter)
        loadUsage()
    }, [])

    useEffect(() => subscribeWriterEvents(event => {
        if (event.type === 'text_delta' && event.workflow_id === workflow?.id) {
            if (event.workflow_id === chatWorkflowId.current) {
                setChatStreaming(current => current + event.delta)
            } else {
                setStreamed(current => current + event.delta)
            }
        }
        if (event.type === 'workflow' && event.workflow?.id === workflow?.id) {
            setWorkflow(event.workflow)
            if (event.workflow.type === 'chat' && event.workflow.status === 'completed'
                && event.workflow.result?.reply && !completedChatIds.current.has(event.workflow.id)) {
                completedChatIds.current.add(event.workflow.id)
                setChatHistory(current => [...current, {
                    role: 'assistant', content: event.workflow.result.reply, id: `${event.workflow.id}-reply`,
                }])
                setChatStreaming('')
            }
            if (event.workflow.status === 'awaiting_user' || event.workflow.status === 'completed') {
                loadDraft(chapter)
                loadUsage()
            }
        }
    }), [workflow?.id, chapter, loadDraft, loadUsage])

    useEffect(() => {
        if (!workflow?.id || !['queued', 'running'].includes(workflow.status)) return undefined
        const timer = setInterval(() => fetchWriterWorkflow(workflow.id).then(setWorkflow).catch(() => {}), 1500)
        return () => clearInterval(timer)
    }, [workflow?.id, workflow?.status])

    useEffect(() => {
        if (workflow?.type !== 'chat' || workflow.status !== 'completed' || !workflow.result?.reply
            || completedChatIds.current.has(workflow.id)) return
        completedChatIds.current.add(workflow.id)
        setChatHistory(current => [...current, {
            role: 'assistant', content: workflow.result.reply, id: `${workflow.id}-reply`,
        }])
        setChatStreaming('')
    }, [workflow])

    const run = async body => {
        setBusy(true); setError(''); setMessage(''); setStreamed('')
        try { setWorkflow(await startWriterWorkflow(body)) }
        catch (err) { setError(err.message) }
        finally { setBusy(false) }
    }

    const saveDraft = async () => {
        setBusy(true); setError('')
        try {
            const updated = await saveWriterDraft(chapter, editorContent, draft?.revision || 0)
            setDraft(updated)
            setEditorContent(updated.content || '')
            setEditorDirty(false)
            sessionStorage.removeItem(editorCacheKey(chapter))
            setMessage(`第 ${chapter} 章草稿已保存，版本 ${updated.revision}`)
        } catch (err) { setError(err.message) }
        finally { setBusy(false) }
    }

    const changeChapter = value => {
        if (editorDirty && !window.confirm('当前章节有未保存修改，确定放弃并切换章节吗？')) return
        sessionStorage.removeItem(editorCacheKey(chapter))
        setEditorDirty(false)
        setChapter(value)
        setStreamed('')
        loadDraft(value)
    }

    const quoteSelection = () => {
        const editor = editorRef.current
        if (!editor || editor.selectionEnd <= editor.selectionStart) {
            setError('请先在正文编辑器中选择一段或多行文字')
            return
        }
        const quoted = editor.value.slice(editor.selectionStart, editor.selectionEnd).trim()
        if (!quoted) {
            setError('选择内容为空')
            return
        }
        setSelectedText(quoted)
        setError('')
        setMessage(`已引用 ${quoted.length} 个字符，可以继续输入问题后发送`)
    }

    const sendChat = async () => {
        const question = chatMessage.trim()
        if (!question && !selectedText) return
        setBusy(true); setError(''); setMessage(''); setChatStreaming('')
        const userEntry = {
            role: 'user', content: question || '请分析引用内容并给出具体建议。',
            selected_text: selectedText,
            history_content: selectedText
                ? `[引用正文]\n${selectedText}\n\n[作者消息]\n${question || '请分析引用内容并给出具体建议。'}`
                : question,
            id: `user-${Date.now()}`,
        }
        const historyPayload = chatHistory.slice(-8).map(item => ({
            role: item.role, content: item.history_content || item.content,
        }))
        setChatHistory(current => [...current, userEntry])
        try {
            const record = await startWriterWorkflow({
                type: 'chat', chapter, instruction: question,
                payload: { selected_text: selectedText, history: historyPayload },
            })
            chatWorkflowId.current = record.id
            setWorkflow(record)
            setChatMessage('')
            setSelectedText('')
            setSelectionLength(0)
        } catch (err) { setError(err.message) }
        finally { setBusy(false) }
    }

    const finalize = async () => {
        if (!draft) return
        setBusy(true); setError(''); setMessage('')
        try {
            const result = await finalizeWriterDraft(chapter, draft.revision)
            setMessage(`第 ${chapter} 章已定稿：${result.commit_status}；备份 ${result.backup_ok ? '完成' : '未完成'}`)
            loadUsage()
        } catch (err) { setError(err.message) }
        finally { setBusy(false) }
    }

    const approveWorkflow = async payload => {
        if (!workflow) return
        setBusy(true); setError('')
        try { setWorkflow(await writerWorkflowAction(workflow.id, 'confirm', payload)) }
        catch (err) { setError(err.message) }
        finally { setBusy(false) }
    }

    const cacheRate = useMemo(() => `${((usage?.recent_median_hit_rate || 0) * 100).toFixed(1)}%`, [usage])
    const review = draft?.review || workflow?.result?.review || {}
    const switchRagProvider = (kind, provider) => {
        const preset = RAG_PRESETS[kind][provider]
        const prefix = kind === 'embedding' ? 'embedding' : 'rerank'
        setSettings(current => ({
            ...current,
            [`${prefix}_provider`]: provider,
            [`${prefix}_base_url`]: preset.base_url,
            [`${prefix}_model`]: preset.models[0] || '',
        }))
    }

    const ragModelOptions = kind => {
        const provider = settings[`${kind}_provider`]
        return RAG_PRESETS[kind][provider]?.models || []
    }

    const saveAllSettings = async () => {
        setError('')
        try {
            const payload = { ...settings }
            delete payload.api_key_present
            delete payload.embedding_api_key_present
            delete payload.rerank_api_key_present
            delete payload.bridge_available
            const value = await saveWriterSettings(payload)
            setSettings({ ...EMPTY_SETTINGS, ...value, api_key: '', embedding_api_key: '', rerank_api_key: '' })
            setMessage('DeepSeek、Bridge 与 RAG 配置已保存到本机')
        } catch (err) {
            setError(err.message)
        }
    }

    return (
        <section className="dashboard-page writer-page">
            <header className="page-header">
                <div><div className="section-label">DEEPSEEK AUTHOR STUDIO</div><h2>创作工作台</h2></div>
                <div className="writer-cache-card"><span>近 20 次缓存命中中位数</span><strong>{cacheRate}</strong><small>目标 ≥ 60%</small></div>
            </header>

            <div className="writer-studio-main">
            <div className="writer-tabs">
                {['write', 'plan', 'new', 'settings'].map(name => <button key={name} className={tab === name ? 'active' : ''} onClick={() => setTab(name)}>{({ write: '写作', plan: '大纲', new: '创建小说', settings: '模型与 RAG 设置' })[name]}</button>)}
            </div>
            <Notice kind="error">{error}</Notice><Notice kind="success">{message}</Notice>

            {tab === 'write' && <div className="writer-grid">
                <div className="writer-panel">
                    <h3>章节任务</h3>
                    <div className="writer-row">
                        <Field label="章节"><input type="number" min="1" value={chapter} onChange={event => changeChapter(Number(event.target.value))} /></Field>
                        <button disabled={busy || editorDirty} onClick={() => run({ type: 'write', chapter, instruction })}>生成正文</button>
                        <button disabled={busy || !draft || editorDirty} onClick={() => run({ type: 'review', chapter })}>深度审查</button>
                    </div>
                    <Field label="写作/改稿要求"><textarea rows="3" value={instruction} onChange={event => setInstruction(event.target.value)} /></Field>
                    <div className="writer-row"><button disabled={busy || !draft || editorDirty} onClick={() => run({ type: 'revise', chapter, instruction })}>按要求改稿</button><button className={editorDirty ? 'primary' : ''} disabled={busy || !editorDirty} onClick={saveDraft}>保存草稿</button><button className="primary" disabled={busy || !draft || editorDirty} onClick={finalize}>人工确认并定稿</button></div>
                    {editorDirty ? <Notice>正文有未保存修改。保存后才能运行 AI 改稿、深度审查或定稿。</Notice> : null}
                    {workflow && <div className="writer-progress"><div style={{ width: `${workflow.progress || 0}%` }} /><span>{workflow.stage} · {workflow.status}</span></div>}
                </div>
                <div className="writer-panel writer-editor-panel">
                    <div className="writer-editor-heading">
                        <h3>正文草稿 <small>{draft ? `revision ${draft.revision}` : '可手工新建'} · {editorDirty ? '未保存' : '已保存'}</small></h3>
                        <button type="button" disabled={!selectionLength} onClick={quoteSelection}>引用选中内容（{selectionLength}）</button>
                    </div>
                    <textarea
                        ref={editorRef}
                        className={`writer-editor ${editorDirty ? 'dirty' : ''}`.trim()}
                        value={(workflow?.status === 'running' && ['write', 'revise'].includes(workflow.type) && streamed) ? streamed : editorContent}
                        readOnly={workflow?.status === 'running' && ['write', 'revise'].includes(workflow.type)}
                        onChange={event => { setEditorContent(event.target.value); setEditorDirty(true) }}
                        onSelect={event => setSelectionLength(Math.max(0, event.currentTarget.selectionEnd - event.currentTarget.selectionStart))}
                        onKeyDown={event => {
                            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
                                event.preventDefault()
                                if (!busy && editorDirty) saveDraft()
                            }
                        }}
                        placeholder="可以直接输入正文，也可以先让 DeepSeek 生成；修改后按 Ctrl+S 或点击“保存草稿”。"
                    />
                </div>
                <div className="writer-panel writer-chat-panel">
                    <h3>DeepSeek 助手 <small>分析与问答，不直接覆盖正文</small></h3>
                    {selectedText ? <div className="writer-chat-quote">
                        <div><strong>已引用正文</strong><button type="button" onClick={() => setSelectedText('')}>移除引用</button></div>
                        <pre>{selectedText}</pre>
                    </div> : null}
                    <div className="writer-chat-history">
                        {!chatHistory.length && !chatStreaming ? <p className="muted">选择正文中的多行文字并引用，或直接输入任意写作问题。</p> : null}
                        {chatHistory.map(item => <article className={`writer-chat-message ${item.role}`} key={item.id}>
                            <strong>{item.role === 'assistant' ? 'DeepSeek' : '你'}</strong>
                            {item.selected_text ? <small>引用了 {item.selected_text.length} 个字符</small> : null}
                            <pre>{item.content}</pre>
                        </article>)}
                        {chatStreaming ? <article className="writer-chat-message assistant streaming"><strong>DeepSeek · 回复中</strong><pre>{chatStreaming}</pre></article> : null}
                    </div>
                    <Field label="发送消息"><textarea rows="3" value={chatMessage} onChange={event => setChatMessage(event.target.value)} onKeyDown={event => {
                        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); sendChat() }
                    }} placeholder="例如：分析这段节奏、提供三种改写思路，或询问角色和剧情问题……" /></Field>
                    <div className="writer-row"><button className="primary" disabled={busy || workflow?.status === 'running' || (!chatMessage.trim() && !selectedText)} onClick={sendChat}>发送给 DeepSeek</button><small className="muted">Ctrl+Enter 发送</small></div>
                </div>
                <div className="writer-panel">
                    <h3>审查结果</h3>
                    <p>{review.summary || '完成正文后运行“深度审查”。审查后再修改正文会自动要求重新审查。'}</p>
                    {(review.issues || []).map((issue, index) => <article className={`review-issue ${issue.blocking ? 'blocking' : ''}`} key={index}><strong>{issue.severity} · {issue.category}</strong><p>{issue.description}</p><small>{issue.location} {issue.fix_hint}</small></article>)}
                </div>
            </div>}

            {tab === 'plan' && <div className="writer-panel">
                <h3>卷纲与章纲</h3>
                <div className="writer-row"><Field label="卷"><input type="number" min="1" value={plan.volume} onChange={e => setPlan({ ...plan, volume: Number(e.target.value) })} /></Field><Field label="起始章"><input type="number" min="1" value={plan.start} onChange={e => setPlan({ ...plan, start: Number(e.target.value) })} /></Field><Field label="结束章"><input type="number" min="1" value={plan.end} onChange={e => setPlan({ ...plan, end: Number(e.target.value) })} /></Field></div>
                <Field label="规划要求"><textarea rows="5" value={plan.instruction} onChange={e => setPlan({ ...plan, instruction: e.target.value })} /></Field>
                <div className="writer-row"><button disabled={busy} onClick={() => run({ type: 'plan', volume: plan.volume, instruction: plan.instruction, payload: { start_chapter: plan.start, end_chapter: plan.end } })}>生成规划</button>{workflow?.type === 'plan' && workflow.status === 'awaiting_user' && <button className="primary" onClick={() => approveWorkflow({})}>确认并写入大纲</button>}</div>
                {workflow?.type === 'plan' && workflow.result?.volume_outline_markdown && <pre className="writer-preview">{workflow.result.volume_outline_markdown}</pre>}
            </div>}

            {tab === 'new' && <div className="writer-panel">
                <h3>创建小说</h3>
                <div className="writer-form-grid">{Object.entries(novel).map(([key, value]) => <Field key={key} label={NOVEL_LABELS[key] || key}><input type={typeof value === 'number' ? 'number' : 'text'} value={value} onChange={e => setNovel({ ...novel, [key]: typeof value === 'number' ? Number(e.target.value) : e.target.value })} /></Field>)}</div>
                <div className="writer-row"><button disabled={busy} onClick={() => run({ type: 'init', project_root: novel.workspace_root, payload: novel })}>生成创意候选</button>{workflow?.type === 'init' && workflow.status === 'awaiting_user' && (workflow.result?.candidates || []).map((candidate, index) => <button key={index} onClick={() => approveWorkflow({ candidate_index: index })}>采用《{candidate.title}》</button>)}</div>
                {(workflow?.result?.candidates || []).map((candidate, index) => <article className="idea-card" key={index}><h4>{candidate.title}</h4><p>{candidate.one_liner}</p><small>{candidate.anti_trope}</small></article>)}
            </div>}

            {tab === 'settings' && <div className="writer-panel">
                <h3>DeepSeek 配置</h3>
                <div className="writer-form-grid"><Field label="传输方式"><select value={settings.provider_transport} onChange={e => setSettings({ ...settings, provider_transport: e.target.value })}><option value="direct">Python 直连（推荐）</option><option value="claude_sdk_bridge">Claude SDK Bridge</option></select></Field><Field label="Bridge 状态"><input readOnly value={settings.bridge_available ? '已安装 · 无工具权限' : '未安装 Node Bridge'} /></Field><Field label="Base URL"><input value={settings.base_url} onChange={e => setSettings({ ...settings, base_url: e.target.value })} /></Field>{settings.provider_transport === 'claude_sdk_bridge' && <Field label="Anthropic Bridge URL"><input value={settings.bridge_base_url} onChange={e => setSettings({ ...settings, bridge_base_url: e.target.value })} /></Field>}<Field label="快速模型"><input value={settings.fast_model} onChange={e => setSettings({ ...settings, fast_model: e.target.value })} /></Field><Field label="深度模型"><input value={settings.deep_model} onChange={e => setSettings({ ...settings, deep_model: e.target.value })} /></Field><Field label="API Key"><input type="password" value={settings.api_key} placeholder={settings.api_key_present ? '已保存在系统凭据库' : '输入后保存'} onChange={e => setSettings({ ...settings, api_key: e.target.value })} /></Field></div>
                {settings.provider_transport === 'claude_sdk_bridge' ? <Notice>Bridge 使用官方 Anthropic TypeScript SDK；未注册文件、Shell、MCP 或其他工具，正式写入仍由 Python runtime 执行。</Notice> : null}
                <h3>RAG 检索配置</h3>
                <p className="muted">Embedding 与 Rerank 可独立选择平台和模型；选择硅基流动时可共用同一个 API Key。</p>
                <div className="writer-rag-grid">
                    <section className="writer-rag-card">
                        <h4>Embedding · 初次召回</h4>
                        <Field label="平台"><select value={settings.embedding_provider} onChange={e => switchRagProvider('embedding', e.target.value)}>{Object.entries(RAG_PRESETS.embedding).map(([value, preset]) => <option key={value} value={value}>{preset.label}</option>)}</select></Field>
                        <Field label="Base URL"><input value={settings.embedding_base_url} onChange={e => setSettings({ ...settings, embedding_base_url: e.target.value })} /></Field>
                        <Field label="模型">{ragModelOptions('embedding').length ? <select value={settings.embedding_model} onChange={e => setSettings({ ...settings, embedding_model: e.target.value })}>{ragModelOptions('embedding').map(model => <option key={model} value={model}>{model}</option>)}</select> : <input value={settings.embedding_model} onChange={e => setSettings({ ...settings, embedding_model: e.target.value })} />}</Field>
                        <Field label="API Key"><input type="password" value={settings.embedding_api_key} placeholder={settings.embedding_api_key_present ? '已保存在系统凭据库' : '输入后保存'} onChange={e => setSettings({ ...settings, embedding_api_key: e.target.value })} /></Field>
                    </section>
                    <section className="writer-rag-card">
                        <h4>Rerank · 精排</h4>
                        <Field label="平台"><select value={settings.rerank_provider} onChange={e => switchRagProvider('rerank', e.target.value)}>{Object.entries(RAG_PRESETS.rerank).map(([value, preset]) => <option key={value} value={value}>{preset.label}</option>)}</select></Field>
                        <Field label="Base URL"><input value={settings.rerank_base_url} onChange={e => setSettings({ ...settings, rerank_base_url: e.target.value })} /></Field>
                        <Field label="模型">{ragModelOptions('rerank').length ? <select value={settings.rerank_model} onChange={e => setSettings({ ...settings, rerank_model: e.target.value })}>{ragModelOptions('rerank').map(model => <option key={model} value={model}>{model}</option>)}</select> : <input value={settings.rerank_model} onChange={e => setSettings({ ...settings, rerank_model: e.target.value })} />}</Field>
                        <label className="writer-check"><input type="checkbox" checked={settings.rerank_uses_embedding_key} onChange={e => setSettings({ ...settings, rerank_uses_embedding_key: e.target.checked })} />使用 Embedding API Key</label>
                        {!settings.rerank_uses_embedding_key && <Field label="API Key"><input type="password" value={settings.rerank_api_key} placeholder={settings.rerank_api_key_present ? '已保存在系统凭据库' : '输入后保存'} onChange={e => setSettings({ ...settings, rerank_api_key: e.target.value })} /></Field>}
                    </section>
                </div>
                <div className="writer-row"><button onClick={saveAllSettings}>保存全部设置</button><button onClick={async () => { try { const value = await testWriterSettings(); setMessage(`DeepSeek 连接成功，${value.latency_ms} ms`) } catch (err) { setError(err.message) } }}>测试 DeepSeek</button><button onClick={async () => { try { const value = await testWriterRagSettings('embedding'); setMessage(`Embedding 连接成功，向量维度 ${value.dimensions}`) } catch (err) { setError(err.message) } }}>测试 Embedding</button><button onClick={async () => { try { const value = await testWriterRagSettings('rerank'); setMessage(`Rerank 连接成功，返回 ${value.results} 条结果`) } catch (err) { setError(err.message) } }}>测试 Rerank</button></div>
                <p className="muted">项目：{capabilities?.project_root}</p>
            </div>}
            </div>
        </section>
    )
}
