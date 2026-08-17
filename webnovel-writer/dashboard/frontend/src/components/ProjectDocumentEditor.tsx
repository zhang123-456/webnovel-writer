import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { createAgentSession, fetchAgentPreferences, fetchAgentSessions, fetchFileContent, saveProjectFile } from '../api.js'

const TYPE_META = {
    manuscript: { label: '正文', tone: 'enabled', prompts: ['讨论选中段落', '检查叙事节奏', '分析人物表现', '提供改写方案'] },
    outline: { label: '大纲', tone: 'fixed', prompts: ['检查剧情结构', '补全章纲', '分析冲突递进', '检查伏笔回收'] },
    relationship: { label: '人物关系', tone: 'enabled', prompts: ['分析人物关系', '检查关系矛盾', '推演关系变化', '检查角色一致性'] },
    setting: { label: '设定', tone: 'fixed', prompts: ['检查设定冲突', '补全规则边界', '分析设定可用性', '检查与正文一致性'] },
    document: { label: '项目文档', tone: 'fixed', prompts: ['讨论这份文档', '检查内容完整性', '提出优化建议'] },
} as const

const documentCacheKey = (path: string) => `webnovel-writer.document.${sessionStorage.getItem('webnovel-writer.selected-project-root') || 'unselected'}.${path}`

function documentType(path: string): keyof typeof TYPE_META {
    const normalized = path.replaceAll('\\', '/')
    if (normalized.startsWith('正文/')) return 'manuscript'
    if (normalized.startsWith('大纲/') || /(?:总纲|卷纲|章纲|outline)/i.test(normalized)) return 'outline'
    if (/(?:人物关系|关系图|relationships?)/i.test(normalized)) return 'relationship'
    if (normalized.startsWith('设定集/') || /(?:角色|人物|世界观|势力|设定)/.test(normalized)) return 'setting'
    return 'document'
}

export default function ProjectDocumentEditor({ path }: { path: string }) {
    const navigate = useNavigate()
    const [searchParams] = useSearchParams()
    const workspaceId = searchParams.get('workspace') || 'main'
    const editorRef = useRef<HTMLTextAreaElement | null>(null)
    const [content, setContent] = useState('')
    const [baseHash, setBaseHash] = useState('')
    const [dirty, setDirty] = useState(false)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    const [message, setMessage] = useState('')
    const [selectionLength, setSelectionLength] = useState(0)
    const type = useMemo(() => documentType(path), [path])
    const meta = TYPE_META[type]
    const discussionTitle = useMemo(() => {
        if (type === 'outline') return '大纲讨论'
        if (type === 'relationship') return '人物关系讨论'
        if (type === 'manuscript') {
            const chapter = path.match(/第0*(\d+)章/)?.[1]
            return chapter ? `正文讨论·第${Number(chapter)}章` : `正文讨论·${path.split('/').at(-1)}`
        }
        if (type === 'setting') return `设定讨论·${path.split('/').at(-1)}`
        return `文档讨论·${path.split('/').at(-1)}`
    }, [path, type])

    const load = (discardCache = false) => {
        setBusy(true); setError(''); setMessage('')
        fetchFileContent(path).then(value => {
            let cached: { content?: string; baseHash?: string } | null = null
            if (discardCache) sessionStorage.removeItem(documentCacheKey(path))
            else try { cached = JSON.parse(sessionStorage.getItem(documentCacheKey(path)) || 'null') } catch { /* ignore malformed cache */ }
            if (cached && typeof cached.content === 'string') {
                setContent(cached.content)
                setBaseHash(String(cached.baseHash || value.content_hash || ''))
                setDirty(cached.content !== (value.content || ''))
                setMessage(cached.baseHash && cached.baseHash !== value.content_hash
                    ? '已恢复未保存内容，但磁盘文件在此期间发生变化；保存前请核对，冲突时可重新载入磁盘版本。'
                    : '已恢复这个文件的未保存内容')
            } else {
                setContent(value.content || ''); setBaseHash(value.content_hash || ''); setDirty(false)
            }
            setSelectionLength(0)
        }).catch(err => setError(err.message)).finally(() => setBusy(false))
    }

    useEffect(() => load(false), [path])
    useEffect(() => {
        if (!dirty) return
        try { sessionStorage.setItem(documentCacheKey(path), JSON.stringify({ content, baseHash })) }
        catch { /* storage quota/private mode */ }
    }, [baseHash, content, dirty, path])
    useEffect(() => {
        const warn = event => { if (dirty) { event.preventDefault(); event.returnValue = '' } }
        window.addEventListener('beforeunload', warn)
        return () => window.removeEventListener('beforeunload', warn)
    }, [dirty])

    const save = async () => {
        setBusy(true); setError(''); setMessage('')
        try {
            const result = await saveProjectFile(path, content, baseHash)
            setBaseHash(result.content_hash); setDirty(false); sessionStorage.removeItem(documentCacheKey(path)); setMessage('文件已保存')
        } catch (err) { setError(err.message) } finally { setBusy(false) }
    }

    const discuss = async (prompt: string) => {
        const editor = editorRef.current
        const selectedText = editor && editor.selectionEnd > editor.selectionStart ? content.slice(editor.selectionStart, editor.selectionEnd) : ''
        setBusy(true); setError(''); setMessage('正在准备右侧 Pi Agent 会话…')
        try {
            const [preferences, sessions] = await Promise.all([fetchAgentPreferences(), fetchAgentSessions()])
            const hasModel = preferences.model_provider && preferences.model_id
            const existing = sessions.find(item => item.title === discussionTitle)
            const session = existing || await createAgentSession({
                mode: 'agent', title: discussionTitle,
                thinkingLevel: preferences.thinking_level || 'medium',
                ...(hasModel ? { model: { provider: preferences.model_provider, modelId: preferences.model_id } } : {}),
            })
            const composerInput = `[引用文件] ${path}\n[文档类型] ${meta.label}\n${selectedText ? `[选区] ${editor!.selectionStart}-${editor!.selectionEnd}\n` : ''}\n[我的问题]\n${prompt}`
            sessionStorage.setItem(`webnovel-writer.agent.composer.${session.id}.${workspaceId}`, composerInput)
            sessionStorage.setItem(`webnovel-writer.agent.reference.${session.id}`, JSON.stringify({
                filePath: path, fileType: meta.label, selectedText: selectedText.slice(0, 30_000),
                fileContent: content.slice(0, 80_000), start: editor?.selectionStart || 0, end: editor?.selectionEnd || 0,
            }))
            window.dispatchEvent(new CustomEvent('webnovel-agent-handoff', { detail: { sessionId: session.id, input: composerInput } }))
            navigate(`/agent?view=workbench&workspace=${encodeURIComponent(workspaceId)}&file=${encodeURIComponent(path)}&session=${encodeURIComponent(session.id)}`, { replace: true })
            setMessage('已在右侧打开 Pi Agent；可修改问题后手动发送')
        } catch (err) { setError(err.message); setMessage('') } finally { setBusy(false) }
    }

    return <section className="project-document-workbench">
        <div className="writer-panel document-context-bar">
            <div><span className={`writer-mode-badge ${meta.tone}`}>{meta.label}</span><strong>{path}</strong><small>{dirty ? '有未保存修改' : '已与磁盘同步'}</small></div>
            <div className="writer-row"><button type="button" disabled={busy || !dirty} className={dirty ? 'primary' : ''} onClick={save}>保存文件</button><button type="button" disabled={busy} onClick={() => { if (!dirty || window.confirm('确认放弃这个文件的未保存修改并重新载入磁盘内容？')) load(true) }}>重新载入</button></div>
        </div>
        {error && <div className="writer-notice error">{error}</div>}
        {message && <div className="writer-notice success">{message}</div>}
        <div className={`writer-panel document-action-menu type-${type}`}>
            <div><h3>{meta.label}操作</h3><small>菜单根据当前文件类型自动切换</small></div>
            <div className="writer-row">{meta.prompts.map(prompt => <button type="button" key={prompt} disabled={busy} className={selectionLength && prompt.includes('选中') ? 'primary' : ''} onClick={() => discuss(prompt)}>{prompt}</button>)}</div>
        </div>
        <div className="writer-panel writer-editor-panel">
            <div className="writer-editor-heading"><h3>文档编辑器 <small>{content.length.toLocaleString()} 字符</small></h3><span className="muted">{selectionLength ? `已选择 ${selectionLength} 字符` : '选择文本后可针对选区讨论'}</span></div>
            <textarea ref={editorRef} className={`writer-editor project-file-editor ${dirty ? 'dirty' : ''}`} value={content} readOnly={busy && !content} onChange={event => { setContent(event.target.value); setDirty(true) }} onSelect={event => setSelectionLength(Math.max(0, event.currentTarget.selectionEnd - event.currentTarget.selectionStart))} onKeyDown={event => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); if (!busy && dirty) save() } }} />
        </div>
    </section>
}
