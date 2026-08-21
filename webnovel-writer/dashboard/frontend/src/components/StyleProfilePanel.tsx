import { useEffect, useRef, useState } from 'react'
import { fetchWriterChapters, fetchWriterStyleProfile, fetchWriterStyleSample, fetchWriterWorkflow, fetchWriterWorkflows, saveWriterStyleProfile, startWriterWorkflow } from '../api.js'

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

function defaultStyleChapters(chapters) {
    const values = chapters.map(item => Number(item.chapter)).filter(value => Number.isInteger(value) && value > 0).sort((left, right) => left - right)
    if (values.length <= 5) return values
    return [...new Set([values[0], values[1], values[Math.floor(values.length / 2)], values[values.length - 2], values[values.length - 1]])].filter(Boolean).sort((left, right) => left - right)
}

function Field({ label, children }) {
    return <label className="writer-field"><span>{label}</span>{children}</label>
}

export default function StyleProfilePanel() {
    const [profile, setProfile] = useState<any>(EMPTY_PROFILE)
    const [sample, setSample] = useState('')
    const [chapters, setChapters] = useState<any[]>([])
    const [selectedChapters, setSelectedChapters] = useState<number[]>([])
    const [workflow, setWorkflow] = useState<any>(null)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    const [message, setMessage] = useState('')
    const handled = useRef(new Set<string>())

    useEffect(() => {
        let cancelled = false
        fetchWriterStyleProfile().then(value => { if (!cancelled) setProfile({ ...EMPTY_PROFILE, ...value }) }).catch(err => { if (!cancelled) setError(err.message) })
        fetchWriterChapters().then(value => {
            if (cancelled) return
            const manuscriptChapters = value.filter(item => item.has_manuscript === true || item.source === 'manuscript')
            setChapters(manuscriptChapters)
            setSelectedChapters(defaultStyleChapters(manuscriptChapters))
        }).catch(() => {})
        const restore = async () => {
            const cachedId = sessionStorage.getItem(STYLE_WORKFLOW_KEY) || ''
            let record: any = null
            if (cachedId) {
                try { record = await fetchWriterWorkflow(cachedId) } catch { /* fall through to server history */ }
            }
            if (!record) {
                const records = await fetchWriterWorkflows(100)
                record = records.find(item => item.type === 'style_learn' && ['queued', 'running', 'awaiting_user'].includes(item.status)) || null
            }
            if (cancelled || !record || record.type !== 'style_learn') return
            setWorkflow(record)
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

    const learnCurrentNovel = async () => {
        if (!selectedChapters.length) { setError('请先选择至少一章已定稿正文'); return }
        setBusy(true); setError(''); setMessage('')
        try {
            const source = await fetchWriterStyleSample(selectedChapters)
            setSample(source.sample)
            setWorkflow(await startWriterWorkflow({
                type: 'style_learn',
                execution_mode: 'agent',
                payload: { sample: source.sample, source_label: source.source_label },
            }))
            setMessage(`已提取 ${source.chapter_count} 章当前小说正文，正在学习文风…`)
        } catch (err) { setError(err.message) }
        finally { setBusy(false) }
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

    const toggleChapter = chapter => {
        setSelectedChapters(current => current.includes(chapter)
            ? current.filter(item => item !== chapter)
            : [...current, chapter].sort((left, right) => left - right))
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
                    <div className="style-chapter-picker">
                        <div className="style-chapter-picker-header"><strong>选择学习章节</strong><small>已选 {selectedChapters.length}/{chapters.length} 章 · 仅使用已定稿正文</small></div>
                        <div className="writer-row"><button type="button" disabled={busy || running || !chapters.length} onClick={() => setSelectedChapters(defaultStyleChapters(chapters))}>自动选择</button><button type="button" disabled={busy || running || !chapters.length} onClick={() => setSelectedChapters(chapters.map(item => Number(item.chapter)))}>全选</button><button type="button" disabled={busy || running || !selectedChapters.length} onClick={() => setSelectedChapters([])}>清空</button></div>
                        {chapters.length ? <div className="style-chapter-list">{chapters.map(item => { const chapter = Number(item.chapter); return <label key={chapter} className={selectedChapters.includes(chapter) ? 'selected' : ''}><input type="checkbox" checked={selectedChapters.includes(chapter)} disabled={busy || running} onChange={() => toggleChapter(chapter)} /><span>第 {chapter} 章</span><small>{item.title || item.location || ''}</small></label> })}</div> : <div className="writer-notice">当前项目还没有可用于学习文风的已定稿正文。</div>}
                    </div>
                    <div className="writer-row"><button className="primary" disabled={busy || running || sample.trim().length < 80} onClick={learn}>分析并学习文风</button><button type="button" disabled={busy || running || !selectedChapters.length} onClick={learnCurrentNovel} title="使用所选章节的已定稿正文作为样本">学习当前小说文风</button><button type="button" disabled={busy || running || !sample} onClick={() => { setSample(''); setError(''); setMessage('文风样本内容已清空') }}>清空内容</button></div>
                    {workflow?.type === 'style_learn' && running && <div className="writer-progress"><div style={{ width: `${workflow.progress || 0}%` }} /><span>{workflow.stage} · {workflow.status}</span></div>}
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
