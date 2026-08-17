import { useEffect, useRef, useState } from 'react'
import { fetchWriterStyleProfile, fetchWriterWorkflow, fetchWriterWorkflows, saveWriterStyleProfile, startWriterWorkflow } from '../api.js'

const EMPTY_PROFILE = {
    name: '默认文风', summary: '', narrative_voice: '', sentence_rhythm: '', dialogue_style: '',
    description_style: '', emotional_tone: '', pacing: '', vocabulary: '', avoid_patterns: '',
    custom_rules: '', learned_from: '', updated_at: '',
}

const FIELDS = {
    name: '文风名称', summary: '整体摘要', narrative_voice: '叙事视角与距离', sentence_rhythm: '句式与节奏',
    dialogue_style: '对话风格', description_style: '描写方式', emotional_tone: '情绪基调', pacing: '剧情推进速度',
    vocabulary: '词汇与措辞偏好', avoid_patterns: '避免的表达模式', custom_rules: '自定义规则',
}

const STYLE_WORKFLOW_KEY = 'webnovel-writer.workflow.style-profile'

function Field({ label, children }) {
    return <label className="writer-field"><span>{label}</span>{children}</label>
}

export default function StyleProfilePanel() {
    const [profile, setProfile] = useState<any>(EMPTY_PROFILE)
    const [sample, setSample] = useState('')
    const [question, setQuestion] = useState('')
    const [history, setHistory] = useState<any[]>([])
    const [workflow, setWorkflow] = useState<any>(null)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    const [message, setMessage] = useState('')
    const handled = useRef(new Set<string>())

    useEffect(() => {
        let cancelled = false
        fetchWriterStyleProfile().then(value => { if (!cancelled) setProfile({ ...EMPTY_PROFILE, ...value }) }).catch(err => { if (!cancelled) setError(err.message) })
        const restore = async () => {
            const cachedId = sessionStorage.getItem(STYLE_WORKFLOW_KEY) || ''
            let record: any = null
            if (cachedId) {
                try { record = await fetchWriterWorkflow(cachedId) } catch { /* fall through to server history */ }
            }
            if (!record) {
                const records = await fetchWriterWorkflows(100)
                record = records.find(item => ['style_learn', 'style_discuss'].includes(item.type) && ['queued', 'running', 'awaiting_user'].includes(item.status)) || null
            }
            if (cancelled || !record) return
            setWorkflow(record)
            if (record.type === 'style_discuss') {
                const restored: any[] = []
                if (record.request?.instruction) restored.push({ role: 'user', content: record.request.instruction, id: `${record.id}-question` })
                if (record.result?.reply) restored.push({ role: 'assistant', content: record.result.reply, id: `${record.id}-reply` })
                if (restored.length) setHistory(restored)
                if (record.status === 'completed') handled.current.add(record.id)
            }
        }
        restore().catch(() => {})
        return () => { cancelled = true }
    }, [])

    useEffect(() => {
        if (workflow?.id) sessionStorage.setItem(STYLE_WORKFLOW_KEY, workflow.id)
    }, [workflow?.id])

    useEffect(() => {
        if (!workflow?.id || !['queued', 'running'].includes(workflow.status)) return undefined
        const timer = window.setInterval(() => fetchWriterWorkflow(workflow.id).then(setWorkflow).catch(() => {}), 1200)
        return () => window.clearInterval(timer)
    }, [workflow?.id, workflow?.status])

    useEffect(() => {
        if (!workflow?.id || workflow.status !== 'completed' || handled.current.has(workflow.id)) return
        handled.current.add(workflow.id)
        if (workflow.type === 'style_learn' && workflow.result?.profile) {
            setProfile({ ...EMPTY_PROFILE, ...workflow.result.profile })
            setMessage(`文风学习完成：${workflow.result.profile.name || '当前文风'}`)
        }
        if (workflow.type === 'style_discuss' && workflow.result?.reply) {
            setHistory(current => [...current, { role: 'assistant', content: workflow.result.reply, id: `${workflow.id}-reply` }])
        }
    }, [workflow])

    const start = async body => {
        setBusy(true); setError(''); setMessage('')
        try { setWorkflow(await startWriterWorkflow({ ...body, execution_mode: 'agent' })) }
        catch (err) { setError(err.message) }
        finally { setBusy(false) }
    }

    const learn = () => {
        if (sample.trim().length < 80) { setError('文风样本至少需要 80 个字符'); return }
        start({ type: 'style_learn', payload: { sample: sample.trim().slice(0, 60_000), source_label: '文风档案分页样本' } })
    }

    const discuss = () => {
        const content = question.trim()
        if (!content) return
        const entry = { role: 'user', content, id: `style-user-${Date.now()}` }
        setHistory(current => [...current, entry])
        setQuestion('')
        start({ type: 'style_discuss', instruction: content, payload: { history: [...history, entry].slice(-10).map(item => ({ role: item.role, content: item.content })) } })
    }

    const save = async () => {
        setBusy(true); setError(''); setMessage('')
        try {
            const saved = await saveWriterStyleProfile(profile)
            setProfile({ ...EMPTY_PROFILE, ...saved })
            setMessage('文风档案已保存，后续生成、改稿和讨论会自动采用')
        } catch (err) { setError(err.message) }
        finally { setBusy(false) }
    }

    const applyPatch = () => {
        setProfile(current => ({ ...current, ...(workflow?.result?.patch || {}) }))
        setMessage('Agent 建议已填入档案，请检查后点击“保存文风档案”')
    }

    const running = ['queued', 'running'].includes(workflow?.status)
    return <div className="style-profile-page">
        {error && <div className="writer-notice error">{error}</div>}
        {message && <div className="writer-notice success">{message}</div>}
        {workflow?.result?.agent_session_id && <div className="writer-agent-task-link"><span>本次文风任务正在右侧统一 Pi Agent 会话中执行</span></div>}
        <div className="writer-style-layout">
            <div>
                <section className="writer-panel writer-style-learn">
                    <div className="writer-editor-heading"><div><h3>学习文风</h3><small className="muted">粘贴当前小说或目标文风样本，提炼可复用规则</small></div><span className="writer-mode-badge enabled">Pi Agent</span></div>
                    <Field label="文风样本"><textarea rows={10} value={sample} onChange={event => setSample(event.target.value)} placeholder="至少 80 个字符；只学习表达规律，不复制情节和原句。" /></Field>
                    <button className="primary" disabled={busy || running || sample.trim().length < 80} onClick={learn}>分析并学习文风</button>
                    {workflow?.type === 'style_learn' && running && <div className="writer-progress"><div style={{ width: `${workflow.progress || 0}%` }} /><span>{workflow.stage} · {workflow.status}</span></div>}
                </section>
                <section className="writer-panel writer-style-discussion">
                    <div className="writer-editor-heading"><div><h3>与 Agent 讨论文风</h3><small className="muted">建议先预览，确认后再应用到档案</small></div></div>
                    <div className="writer-chat-history style-discussion-history">
                        {!history.length && <p className="muted">例如：当前文风是否太啰嗦？怎样让对白更克制？如何保持爽点密度但减少模板感？</p>}
                        {history.map(item => <article className={`writer-chat-message ${item.role}`} key={item.id}><strong>{item.role === 'assistant' ? 'Pi Agent' : '你'}</strong><pre>{item.content}</pre></article>)}
                        {workflow?.type === 'style_discuss' && running && <article className="writer-chat-message assistant streaming"><strong>Pi Agent · 分析中</strong></article>}
                    </div>
                    <Field label="讨论内容"><textarea rows={4} value={question} onChange={event => setQuestion(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); discuss() } }} /></Field>
                    <div className="writer-row"><button className="primary" disabled={busy || running || !question.trim()} onClick={discuss}>发送给 Agent</button><small className="muted">Ctrl+Enter 发送</small></div>
                    {workflow?.type === 'style_discuss' && workflow.status === 'completed' && Object.keys(workflow.result?.patch || {}).length > 0 && <div className="writer-style-patch"><strong>Agent 建议修改</strong><pre>{JSON.stringify(workflow.result.patch, null, 2)}</pre><button onClick={applyPatch}>应用到编辑区</button></div>}
                </section>
            </div>
            <section className="writer-panel writer-style-editor">
                <div className="writer-editor-heading"><div><h3>当前小说文风档案</h3><small className="muted">{profile.learned_from ? `最近学习：${profile.learned_from}` : '可直接手动编辑'}{profile.updated_at ? ` · ${new Date(profile.updated_at).toLocaleString()}` : ''}</small></div></div>
                <div className="writer-form-grid">{Object.entries(FIELDS).map(([key, label]) => <Field key={key} label={label}>{key === 'name' ? <input value={profile[key] || ''} onChange={event => setProfile({ ...profile, [key]: event.target.value })} /> : <textarea rows={key === 'custom_rules' ? 6 : 3} value={profile[key] || ''} onChange={event => setProfile({ ...profile, [key]: event.target.value })} />}</Field>)}</div>
                <div className="writer-row"><button className="primary" disabled={busy} onClick={save}>保存文风档案</button><button disabled={busy} onClick={() => setProfile({ ...EMPTY_PROFILE })}>恢复为空白档案</button></div>
            </section>
        </div>
    </div>
}
