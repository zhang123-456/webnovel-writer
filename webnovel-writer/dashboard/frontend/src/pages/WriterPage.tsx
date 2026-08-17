import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import ProjectDocumentEditor from '../components/ProjectDocumentEditor.js'
import FinalizeDiffDialog from '../components/FinalizeDiffDialog.js'
import WriterShortcuts, { type WriterShortcut } from '../components/WriterShortcuts.js'
import {
    createAgentSession,
    deleteAwaitingWriterWorkflow,
    deleteWriterChapter,
    fetchAgentApprovals,
    fetchAgentPreferences,
    fetchAgentSessions,
    fetchEnvStatus,
    fetchWriterCapabilities,
    fetchWriterChapters,
    fetchWriterDraft,
    fetchWriterFinalizePreview,
    fetchWriterSettings,
    fetchWriterStyleProfile,
    fetchWriterUsage,
    fetchWriterWorkflow,
    fetchWriterWorkflows,
    finalizeWriterDraft,
    saveWriterDraft,
    saveWriterSettings,
    startWriterWorkflow,
    subscribeWriterEvents,
    testWriterRagSettings,
    uploadNovelImport,
    uploadLegacyProjectDirectory,
    writerWorkflowAction,
} from '../api.js'

const EMPTY_SETTINGS = {
    embedding_provider: 'modelscope',
    embedding_base_url: 'https://api-inference.modelscope.cn/v1',
    embedding_model: 'Qwen/Qwen3-Embedding-8B',
    embedding_auto_enabled: true,
    embedding_model_priority: ['Qwen/Qwen3-Embedding-8B'],
    embedding_api_key: '',
    rerank_provider: 'jina',
    rerank_base_url: 'https://api.jina.ai/v1',
    rerank_model: 'jina-reranker-v3',
    rerank_auto_enabled: true,
    rerank_model_priority: ['jina-reranker-v3'],
    rerank_api_key: '',
    rerank_uses_embedding_key: false,
}

const EMPTY_STYLE_PROFILE = {
    name: '默认文风', summary: '', narrative_voice: '', sentence_rhythm: '', dialogue_style: '',
    description_style: '', emotional_tone: '', pacing: '', vocabulary: '', avoid_patterns: '',
    custom_rules: '', learned_from: '', updated_at: '',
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
    one_liner: '一句话故事', core_conflict: '核心冲突', target_reader: '目标读者', platform: '目标平台',
    golden_finger_type: '金手指类型', golden_finger_cost: '不可逆代价', world_scale: '世界规模',
    power_system_type: '力量体系', anti_trope: '反套路规则', hard_constraints: '硬约束（每行一条）',
    opening_hook: '开篇钩子', antagonist_mirror: '反派镜像', inspiration_source: '灵感来源',
}

const NOVEL_TEXTAREA_FIELDS = new Set(['one_liner', 'core_conflict', 'protagonist_desire', 'protagonist_flaw', 'golden_finger_cost', 'anti_trope', 'hard_constraints', 'opening_hook', 'antagonist_mirror', 'inspiration_source'])

const editorCacheKey = chapter => `webnovel-writer.editor.${sessionStorage.getItem('webnovel-writer.selected-project-root') || 'unselected'}.chapter.${chapter}`
const workflowCacheKey = workspaceId => `webnovel-writer.workflow.active.${workspaceId}`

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

export default function WriterPage({ embedded = false, initialTab = 'write', selectionOnly = false, onAgentSessionChange }: { embedded?: boolean; initialTab?: string; selectionOnly?: boolean; onAgentSessionChange?: (sessionId: string) => void }) {
    const [searchParams, setSearchParams] = useSearchParams()
    const navigate = useNavigate()
    const restoreWorkflowId = searchParams.get('restore') || ''
    const filePath = searchParams.get('file') || ''
    const workspaceId = searchParams.get('workspace') || 'main'
    const [tab, setTab] = useState(initialTab)
    const [capabilities, setCapabilities] = useState(null)
    const [settings, setSettings] = useState<any>(EMPTY_SETTINGS)
    const [styleProfile, setStyleProfile] = useState<any>(EMPTY_STYLE_PROFILE)
    const [chapter, setChapter] = useState(1)
    const [chapters, setChapters] = useState<any[]>([])
    const [chapterSearch, setChapterSearch] = useState('')
    const [draftHistoryExpanded, setDraftHistoryExpanded] = useState(false)
    const [writerHistory, setWriterHistory] = useState<any[]>([])
    const [writerHistoryLoading, setWriterHistoryLoading] = useState(false)
    const [writerHistoryError, setWriterHistoryError] = useState('')
    const [pendingApprovals, setPendingApprovals] = useState<any[]>([])
    const [instruction, setInstruction] = useState('按照章纲完成本章，强化开篇钩子和章末悬念。')
    const [draft, setDraft] = useState(null)
    const [editorContent, setEditorContent] = useState('')
    const [editorDirty, setEditorDirty] = useState(false)
    const [pendingEditorJump, setPendingEditorJump] = useState<number | null>(null)
    const [selectionLength, setSelectionLength] = useState(0)
    const [workflow, setWorkflow] = useState(null)
    const [streamed, setStreamed] = useState('')
    const [usage, setUsage] = useState(null)
    const [envStatus, setEnvStatus] = useState<any>(null)
    const [busy, setBusy] = useState(false)
    const [message, setMessage] = useState('')
    const [error, setError] = useState('')
    const [finalizePreview, setFinalizePreview] = useState<any>(null)
    const [finalizeGuidance, setFinalizeGuidance] = useState<any>(null)
    const [disambiguationSelections, setDisambiguationSelections] = useState<Record<number, string>>({})
    const [disambiguationCustomInputs, setDisambiguationCustomInputs] = useState<Record<number, string>>({})
    const [disambiguationFinalizeConfirmed, setDisambiguationFinalizeConfirmed] = useState(false)
    const [plan, setPlan] = useState({ volume: 1, start: 1, end: 10, instruction: '规划第一卷主线、爽点循环和章末钩子。' })
    const [novel, setNovel] = useState({
        workspace_root: '', title: '', genre: '都市', target_chapters: 300, target_words: 900000,
        one_liner: '', core_conflict: '', target_reader: '', platform: '', protagonist_name: '',
        protagonist_desire: '', protagonist_flaw: '', golden_finger_type: '', golden_finger_cost: '',
        world_scale: '', power_system_type: '', anti_trope: '', hard_constraints: '', opening_hook: '',
        antagonist_mirror: '', inspiration_source: '', core_selling_points: [],
    })
    const [initMessage, setInitMessage] = useState('')
    const [initHistory, setInitHistory] = useState([])
    const [selectedIdeaIndex, setSelectedIdeaIndex] = useState(-1)
    const [importFiles, setImportFiles] = useState<File[]>([])
    const [importSelection, setImportSelection] = useState({ mode: 'files', scanned: 0, ignored: 0 })
    const [importTitleHint, setImportTitleHint] = useState('')
    const [importProgress, setImportProgress] = useState({ uploaded: 0, total: 0, bytes: 0, totalBytes: 0 })
    const [existingProjectFiles, setExistingProjectFiles] = useState<File[]>([])
    const [existingProjectSelection, setExistingProjectSelection] = useState(null)
    const [existingProjectReport, setExistingProjectReport] = useState(null)
    const draftLoadSequence = useRef(0)
    const chapterLoadSequence = useRef(0)
    const editorRef = useRef(null)
    const completedInitIds = useRef(new Set())
    const outlineHandoffIds = useRef(new Set<string>())
    const previousFilePath = useRef(filePath)
    const historySectionRef = useRef<HTMLElement | null>(null)

    useEffect(() => { setTab(initialTab) }, [initialTab])

    useEffect(() => {
        if (!workflow?.id) return
        try {
            sessionStorage.setItem(workflowCacheKey(workspaceId), JSON.stringify({
                id: workflow.id,
                project_root: workflow.project_root || capabilities?.project_root || '',
            }))
        } catch { /* storage quota/private mode */ }
    }, [workflow?.id, workflow?.project_root, workspaceId, capabilities?.project_root])

    useEffect(() => {
        let cancelled = false
        const restore = async () => {
            let cached: { id?: string; project_root?: string } | null = null
            try { cached = JSON.parse(sessionStorage.getItem(workflowCacheKey(workspaceId)) || 'null') }
            catch { sessionStorage.removeItem(workflowCacheKey(workspaceId)) }
            const currentCapabilities = await fetchWriterCapabilities()
            let record: any = null
            if (cached?.id && (!cached.project_root || cached.project_root === currentCapabilities.project_root)) {
                try { record = await fetchWriterWorkflow(cached.id) } catch { /* fall through to active workflow lookup */ }
            }
            if (!record || ['completed', 'failed'].includes(record.status)) {
                const records = await fetchWriterWorkflows(100)
                record = records.find(item => ['queued', 'running', 'awaiting_user'].includes(item.status)) || record
            }
            if (cancelled || !record) return
            setWorkflow(current => current?.id ? current : record)
            if (!filePath && record.type === 'plan' && ['queued', 'running', 'awaiting_user'].includes(record.status)) setTab('plan')
        }
        restore().catch(() => {})
        return () => { cancelled = true }
    }, [workspaceId])

    useEffect(() => {
        const returnedFromFile = Boolean(previousFilePath.current) && !filePath
        previousFilePath.current = filePath
        if (filePath) {
            setTab('write')
            return
        }
        if (returnedFromFile && workflow?.type === 'plan' && ['queued', 'running', 'awaiting_user'].includes(workflow.status)) setTab('plan')
    }, [filePath, workflow?.id, workflow?.status, workflow?.type])

    const loadUsage = useCallback(() => fetchWriterUsage().then(setUsage).catch(() => {}), [])
    const loadWriterHistory = useCallback(async () => {
        setWriterHistoryLoading(true)
        try {
            const records = await fetchWriterWorkflows(100)
            setWriterHistory(records.filter(item => ['write', 'revise', 'review', 'chapter_delete_review'].includes(item.type)))
            setWriterHistoryError('')
        } catch (loadError) {
            setWriterHistoryError(loadError instanceof Error ? loadError.message : String(loadError))
        } finally {
            setWriterHistoryLoading(false)
        }
    }, [])
    const loadChapters = useCallback(async () => {
        const sequence = ++chapterLoadSequence.current
        try {
            const loaded = await fetchWriterChapters()
            if (sequence === chapterLoadSequence.current) setChapters(loaded)
        } catch { /* keep the last successfully loaded directory */ }
    }, [])
    const loadPendingApprovals = useCallback(() => fetchAgentApprovals('pending').then(setPendingApprovals).catch(() => {}), [])
    const loadDraft = useCallback(async value => {
        const sequence = ++draftLoadSequence.current
        try {
            const loaded = await fetchWriterDraft(value)
            if (sequence !== draftLoadSequence.current) return
            const cached = readEditorCache(value)
            setDraft(loaded)
            if (cached && Number(cached.baseRevision) === Number(loaded.revision)) {
                setEditorContent(cached.content)
                const hasActualChanges = cached.content !== (loaded.content || '')
                setEditorDirty(hasActualChanges)
                if (!hasActualChanges) sessionStorage.removeItem(editorCacheKey(value))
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
        loadPendingApprovals()
        const timer = window.setInterval(loadPendingApprovals, 2500)
        return () => window.clearInterval(timer)
    }, [loadPendingApprovals])

    useEffect(() => {
        if (tab !== 'write' || filePath) return undefined
        const refreshWhenVisible = () => {
            if (document.visibilityState === 'visible') {
                loadChapters()
                loadWriterHistory()
            }
        }
        const timer = window.setInterval(refreshWhenVisible, 5000)
        window.addEventListener('focus', refreshWhenVisible)
        document.addEventListener('visibilitychange', refreshWhenVisible)
        return () => {
            window.clearInterval(timer)
            window.removeEventListener('focus', refreshWhenVisible)
            document.removeEventListener('visibilitychange', refreshWhenVisible)
        }
    }, [tab, filePath, loadChapters, loadWriterHistory])

    useEffect(() => {
        fetchWriterCapabilities().then(value => {
            setCapabilities(value)
            setNovel(current => ({ ...current, workspace_root: current.workspace_root || value.workspace_root || '' }))
        }).catch(err => setError(err.message))
        fetchWriterSettings().then(value => setSettings({ ...EMPTY_SETTINGS, ...value, api_key: '' })).catch(err => setError(err.message))
        fetchWriterStyleProfile().then(value => setStyleProfile({ ...EMPTY_STYLE_PROFILE, ...value })).catch(err => setError(err.message))
        loadDraft(chapter)
        loadChapters()
        loadWriterHistory()
        loadUsage()
        fetchEnvStatus().then(setEnvStatus).catch(() => {})
    }, [])

    useEffect(() => {
        if (!restoreWorkflowId) return
        let cancelled = false
        fetchWriterWorkflow(restoreWorkflowId).then(record => {
            if (cancelled) return
            const request = record.request || {}
            setWorkflow(record)
            if (Number(request.chapter) > 0) {
                const restoredChapter = Number(request.chapter)
                setChapter(restoredChapter)
                loadDraft(restoredChapter)
            }
            if (record.type === 'chat') {
                setTab('write')
                setMessage('这是旧版工作台内问答记录。当前问答已统一迁移到右侧 Pi Agent，会话数据仍保留在历史工作流中。')
            } else if (record.type === 'plan') setTab('plan')
            else if (record.type === 'style_learn' || record.type === 'style_discuss') navigate('/agent?view=style', { replace: true })
            else if (record.type === 'init' || record.type === 'init_discuss' || record.type === 'import_novel') setTab('new')
            else setTab('write')
            setMessage(`已恢复 ${record.type || 'Pi Agent'} 历史记录`)
        }).catch(error => { if (!cancelled) setError(error.message) })
        return () => { cancelled = true }
    }, [restoreWorkflowId, loadDraft])

    useEffect(() => subscribeWriterEvents(event => {
        if (event.type === 'workflow_deleted' && event.workflow_id === workflow?.id) {
            sessionStorage.removeItem(workflowCacheKey(workspaceId))
            setWorkflow(null)
            loadPendingApprovals()
            return
        }
        if (event.type === 'text_delta' && event.workflow_id === workflow?.id) {
            setStreamed(current => current + event.delta)
        }
        if (event.type === 'workflow' && event.workflow?.id === workflow?.id) {
            setWorkflow(event.workflow)
            if (event.workflow.status === 'awaiting_user' || event.workflow.status === 'completed') {
                loadDraft(chapter)
                loadChapters()
                loadWriterHistory()
                loadUsage()
            }
        }
    }), [workflow?.id, workspaceId, chapter, loadChapters, loadDraft, loadPendingApprovals, loadUsage, loadWriterHistory])

    useEffect(() => {
        if (!workflow?.id || !['queued', 'running'].includes(workflow.status)) return undefined
        const timer = setInterval(() => fetchWriterWorkflow(workflow.id).then(setWorkflow).catch(() => {}), 1500)
        return () => clearInterval(timer)
    }, [workflow?.id, workflow?.status])

    useEffect(() => {
        if (workflow?.type !== 'init_discuss' || workflow.status !== 'completed' || completedInitIds.current.has(workflow.id)) return
        completedInitIds.current.add(workflow.id)
        const patch = workflow.result?.patch || {}
        setNovel(current => ({
            ...current, ...patch,
            hard_constraints: Array.isArray(patch.hard_constraints) ? patch.hard_constraints.join('\n') : (patch.hard_constraints ?? current.hard_constraints),
            core_selling_points: Array.isArray(patch.core_selling_points) ? patch.core_selling_points : current.core_selling_points,
        }))
        if (workflow.result?.reply) setInitHistory(current => [...current, { role: 'assistant', content: workflow.result.reply, id: `${workflow.id}-reply` }])
    }, [workflow])

    useEffect(() => {
        if ((workflow?.type === 'init' || workflow?.type === 'import_novel') && workflow.status === 'completed' && workflow.result?.project_root) {
            setMessage(workflow.type === 'import_novel'
                ? `小说已导入并完成初始化：${workflow.result.project_root}`
                : `小说项目已创建：${workflow.result.project_root}`)
        }
    }, [workflow])

    useEffect(() => {
        if (workflow?.type !== 'project_import_inspect' || workflow.status !== 'completed' || !workflow.result?.project_root) return
        setExistingProjectReport(workflow.result)
        setMessage(`项目已确认导入并初始化：${workflow.result.project_root}`)
    }, [workflow])

    useEffect(() => {
        const sessionId = String(workflow?.result?.agent_session_id || '')
        if (sessionId) onAgentSessionChange?.(sessionId)
    }, [workflow?.result?.agent_session_id, onAgentSessionChange])

    useEffect(() => {
        if (workflow?.type !== 'review_revise') return
        if (workflow.status === 'completed' && workflow.stage !== 're_review_failed') setMessage(`AI 已根据审查修改第 ${workflow.result?.draft?.chapter || chapter} 章，并完成新版本复审`)
        if (workflow.stage === 're_review_failed') {
            setMessage('AI 改稿已经保存为新草稿，但自动复审失败，请检查正文后重新点击“深度审查”')
        }
    }, [workflow, chapter])

    const run = async body => {
        setBusy(true); setError(''); setMessage(''); setStreamed('')
        try { setWorkflow(await startWriterWorkflow({ ...body, execution_mode: 'agent' })) }
        catch (err) { setError(err.message) }
        finally { setBusy(false) }
    }

    const revealWorkflow = () => {
        const next = new URLSearchParams(searchParams)
        next.set('view', 'workbench')
        next.delete('file')
        next.delete('path')
        setSearchParams(next, { replace: true })
        if (workflow?.type === 'plan') setTab('plan')
        else {
            setTab('write')
            const targetChapter = Number(workflow?.request?.chapter || workflow?.result?.chapter || 0)
            if (targetChapter > 0 && targetChapter !== chapter) {
                setChapter(targetChapter)
                setStreamed('')
                loadDraft(targetChapter)
            }
        }
    }

    useEffect(() => {
        if (workflow?.stage !== 'chapter_outline_required' || outlineHandoffIds.current.has(workflow.id)) return
        outlineHandoffIds.current.add(workflow.id)
        const targetChapter = Number(workflow.result?.chapter || chapter)
        const composerDraft = String(workflow.result?.suggested_prompt || `第 ${targetChapter} 章缺少细纲，请先讨论本章安排。\n\n[我的问题]\n`)
        setTab('plan')
        setPlan(current => ({
            ...current,
            start: targetChapter,
            end: targetChapter,
            instruction: `讨论并制定第 ${targetChapter} 章细纲：明确本章目标、冲突推进、出场人物、伏笔处理、爽点和章末钩子。`,
        }))
        setMessage(`第 ${targetChapter} 章没有对应细纲，已停止生成正文并转到细纲讨论。请在右侧 Pi Agent 补充你的问题后发送。`)
        Promise.all([fetchAgentPreferences(), fetchAgentSessions()]).then(async ([preferences, sessions]) => {
            const title = `细纲讨论·第${targetChapter}章`
            const existing = sessions.find(item => item.title === title)
            const hasModel = preferences.model_provider && preferences.model_id
            const session = existing || await createAgentSession({
                mode: 'agent', title, thinkingLevel: preferences.thinking_level || 'medium',
                ...(hasModel ? { model: { provider: preferences.model_provider, modelId: preferences.model_id } } : {}),
            })
            sessionStorage.setItem(`webnovel-writer.agent.composer.${session.id}.${workspaceId}`, composerDraft)
            navigate(`/agent?view=workbench&workspace=${encodeURIComponent(workspaceId)}&session=${encodeURIComponent(session.id)}`, { replace: true })
            window.setTimeout(() => window.dispatchEvent(new CustomEvent('webnovel-agent-handoff', { detail: { sessionId: session.id, input: composerDraft } })), 0)
        }).catch(err => setError(`正文已停止，但准备细纲讨论会话失败：${err.message}`))
    }, [workflow, chapter, navigate, workspaceId])

    const saveDraft = async () => {
        setBusy(true); setError('')
        try {
            const updated = await saveWriterDraft(chapter, editorContent, draft?.revision || 0)
            setDraft(updated)
            setEditorContent(updated.content || '')
            setEditorDirty(false)
            sessionStorage.removeItem(editorCacheKey(chapter))
            setMessage(`第 ${chapter} 章草稿已保存，版本 ${updated.revision}`)
            loadChapters()
        } catch (err) { setError(err.message) }
        finally { setBusy(false) }
    }

    const confirmChapterDeletion = async () => {
        if (!editorContent.trim()) { setError(`第 ${chapter} 章当前没有可删除的正文`); return }
        if (editorDirty) { setError('正文有未保存修改，请先保存或放弃修改后再删除'); return }
        const confirmed = window.confirm(
            `确定删除第 ${chapter} 章正文吗？\n\n系统会先备份正文、草稿、审查结果和章节索引，再执行删除。此操作不会调用 Agent 评估。`,
        )
        if (!confirmed) return
        setBusy(true); setError(''); setMessage('')
        try {
            const result = await deleteWriterChapter(chapter)
            sessionStorage.removeItem(editorCacheKey(chapter))
            setDraft(null)
            setEditorContent('')
            setEditorDirty(false)
            setSelectionLength(0)
            setWorkflow(null)
            await loadChapters()
            setMessage(`第 ${chapter} 章正文已删除，备份位于 ${result.backup_path}`)
        } catch (err) { setError(err.message) }
        finally { setBusy(false) }
    }

    const changeChapter = value => {
        if (editorDirty && !window.confirm('当前章节有未保存修改，确定放弃并切换章节吗？')) return false
        sessionStorage.removeItem(editorCacheKey(chapter))
        setEditorDirty(false)
        setChapter(value)
        setStreamed('')
        setSelectionLength(0)
        setFinalizePreview(null)
        setFinalizeGuidance(null)
        loadDraft(value)
        return true
    }

    const revealChapterEditor = (targetChapter: number) => {
        setTab('write')
        setPendingEditorJump(targetChapter)
        const next = new URLSearchParams(searchParams)
        next.set('view', 'workbench')
        next.delete('file')
        next.delete('path')
        next.delete('restore')
        setSearchParams(next, { replace: true })
    }

    const goToChapterBody = (targetChapter: number) => {
        if (!changeChapter(targetChapter)) return
        setInstruction(`按照第 ${targetChapter} 章细纲完成正文，严格履约细纲节点，并强化开篇钩子和章末悬念。`)
        revealChapterEditor(targetChapter)
        setMessage(`第 ${targetChapter} 章细纲已写入，现在可以生成正文。`)
    }

    useEffect(() => {
        if (pendingEditorJump !== chapter || filePath || tab !== 'write') return
        const frame = window.requestAnimationFrame(() => {
            editorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
            editorRef.current?.focus({ preventScroll: true })
            setPendingEditorJump(null)
        })
        return () => window.cancelAnimationFrame(frame)
    }, [pendingEditorJump, chapter, filePath, tab])

    const createChapterOutline = async (targetChapter: number, requestedInstruction = '') => {
        const outlineInstruction = requestedInstruction || `为第 ${targetChapter} 章快速创建可执行细纲，明确本章目标、核心冲突、出场人物、伏笔处理、爽点和章末钩子，不要生成正文。`
        setPlan(current => ({ ...current, start: targetChapter, end: targetChapter, instruction: outlineInstruction }))
        setTab('plan')
        const next = new URLSearchParams(searchParams)
        next.set('view', 'workbench')
        next.delete('file')
        next.delete('path')
        setSearchParams(next, { replace: true })
        await run({ type: 'plan', volume: plan.volume, instruction: outlineInstruction, payload: { start_chapter: targetChapter, end_chapter: targetChapter } })
    }

    const executeShortcut = async (shortcut: WriterShortcut) => {
        const nextChapter = Math.max(chapter, ...chapters.map(item => Number(item.chapter) || 0)) + 1
        const prompt = shortcut.prompt
            .replaceAll('{chapter}', String(chapter))
            .replaceAll('{nextChapter}', String(nextChapter))
        setBusy(true); setError(''); setMessage('正在准备 Agent 输入框…')
        try {
            const [preferences, sessions] = await Promise.all([fetchAgentPreferences(), fetchAgentSessions()])
            const existing = sessions[0]
            const hasModel = preferences.model_provider && preferences.model_id
            const session = existing || await createAgentSession({
                mode: 'agent', title: '创作主会话', thinkingLevel: preferences.thinking_level || 'medium',
                ...(hasModel ? { model: { provider: preferences.model_provider, modelId: preferences.model_id } } : {}),
            })
            const composerDraft = prompt || `请协助处理第 ${chapter} 章。`
            const composerKey = `webnovel-writer.agent.composer.${session.id}.${workspaceId}`
            const referenceKey = `webnovel-writer.agent.reference.${session.id}`
            sessionStorage.removeItem(composerKey)
            sessionStorage.removeItem(referenceKey)
            sessionStorage.setItem(composerKey, composerDraft)
            sessionStorage.setItem(`webnovel-writer.agent.active-session.${workspaceId}`, session.id)
            window.dispatchEvent(new CustomEvent('webnovel-agent-handoff', { detail: { sessionId: session.id, input: '' } }))
            window.dispatchEvent(new CustomEvent('webnovel-agent-handoff', { detail: { sessionId: session.id, input: composerDraft } }))
            navigate(`/agent?view=workbench&workspace=${encodeURIComponent(workspaceId)}&session=${encodeURIComponent(session.id)}`, { replace: true })
            setMessage(`快捷方式“${shortcut.name}”已覆盖预填到 Pi Agent，请确认后手动发送`)
        } catch (err) { setError(err.message); setMessage('') }
        finally { setBusy(false) }
    }

    const discussSelectionInAgent = async () => {
        const editor = editorRef.current
        const hasLiveSelection = editor && editor.selectionEnd > editor.selectionStart
        const discussionText = hasLiveSelection ? editor.value.slice(editor.selectionStart, editor.selectionEnd).trim() : ''
        const discussionRange = hasLiveSelection ? { start: editor.selectionStart, end: editor.selectionEnd } : { start: 0, end: 0 }
        if (!discussionText) {
            setError('请先在正文编辑器中选择一段文字，再进入 Agent 深聊')
            return
        }
        setBusy(true); setError(''); setMessage('正在准备选段讨论会话…')
        try {
            const [preferences, sessions] = await Promise.all([fetchAgentPreferences(), fetchAgentSessions()])
            const hasPreferredModel = preferences.model_provider && preferences.model_id
            const discussionTitle = `正文讨论·第${chapter}章`
            const existing = sessions.find(item => item.title === discussionTitle || item.title === `第${chapter}章选段讨论`)
            const session = existing || await createAgentSession({
                mode: 'agent',
                title: discussionTitle,
                thinkingLevel: preferences.thinking_level || 'medium',
                ...(hasPreferredModel ? { model: { provider: preferences.model_provider, modelId: preferences.model_id } } : {}),
            })
            const contextStart = Math.max(0, discussionRange.start - 800)
            const contextEnd = Math.min(editorContent.length, discussionRange.end + 800)
            const nearbyContext = editorContent.slice(contextStart, contextEnd)
            const composerDraft = `[引用位置] 第 ${chapter} 章 · 字符 ${discussionRange.start}-${discussionRange.end}\n\n[我的问题]\n`
            sessionStorage.setItem(`webnovel-writer.agent.composer.${session.id}.${workspaceId}`, composerDraft)
            sessionStorage.setItem(`webnovel-writer.agent.reference.${session.id}`, JSON.stringify({
                chapter,
                start: discussionRange.start,
                end: discussionRange.end,
                selectedText: discussionText.slice(0, 30_000),
                nearbyContext: nearbyContext.slice(0, 5_000),
                styleProfile,
            }))
            window.dispatchEvent(new CustomEvent('webnovel-agent-handoff', { detail: { sessionId: session.id, input: composerDraft } }))
            navigate(`/agent?view=workbench&workspace=${encodeURIComponent(workspaceId)}&session=${encodeURIComponent(session.id)}`)
        } catch (err) { setError(err.message); setMessage('') }
        finally { setBusy(false) }
    }

    const discussNovel = async () => {
        const content = initMessage.trim() || (initHistory.length ? '请检查当前信息，并继续询问下一项关键问题。' : '我想创建一本新小说，请先根据当前表单和灵感与我讨论基本方向。')
        setBusy(true); setError(''); setMessage('')
        const userEntry = { role: 'user', content, id: `init-user-${Date.now()}` }
        setInitHistory(current => [...current, userEntry])
        try {
            const record = await startWriterWorkflow({ type: 'init_discuss', execution_mode: 'agent', instruction: content, payload: { draft: novel, history: initHistory.slice(-10).map(item => ({ role: item.role, content: item.content })) } })
            setWorkflow(record)
            setInitMessage('')
        } catch (err) { setError(err.message) }
        finally { setBusy(false) }
    }

    const generateNovelIdeas = async () => {
        setSelectedIdeaIndex(-1)
        await run({ type: 'init', project_root: novel.workspace_root, payload: novel })
    }


    const confirmNovelIdea = async () => {
        if (workflow?.type !== 'init' || selectedIdeaIndex < 0) return
        setBusy(true); setError(''); setMessage('')
        try { setWorkflow(await writerWorkflowAction(workflow.id, 'confirm', { candidate_index: selectedIdeaIndex })) }
        catch (err) { setError(err.message) }
        finally { setBusy(false) }
    }

    const importExistingNovel = async () => {
        if (!importFiles.length) return
        setBusy(true); setError(''); setMessage(''); setImportProgress({ uploaded: 0, total: importFiles.length, bytes: 0, totalBytes: importFiles.reduce((sum, file) => sum + file.size, 0) })
        try {
            const record = await uploadNovelImport(importFiles, {
                workspace_root: novel.workspace_root,
                title_hint: importTitleHint.trim(),
                mode: importSelection.mode as 'files' | 'md-directory',
            }, setImportProgress)
            setWorkflow(record)
            setMessage('文件上传完成，正在分析整本小说并初始化项目')
        } catch (err) { setError(err.message) }
        finally { setBusy(false) }
    }

    const selectImportFiles = (fileList: FileList | null) => {
        const files = Array.from(fileList || []).filter(file => /\.(txt|md|markdown)$/i.test(file.name))
        setImportFiles(files)
        setImportSelection({ mode: 'files', scanned: fileList?.length || 0, ignored: (fileList?.length || 0) - files.length })
    }

    const selectMarkdownDirectory = (fileList: FileList | null) => {
        const scanned = Array.from(fileList || [])
        const markdownFiles = scanned.filter(file => /\.md$/i.test(file.name))
        setImportFiles(markdownFiles)
        setImportSelection({ mode: 'md-directory', scanned: scanned.length, ignored: scanned.length - markdownFiles.length })
        setError(markdownFiles.length ? '' : '所选目录及其子目录中没有找到 .md 文件')
        setMessage(markdownFiles.length ? `目录扫描完成：找到 ${markdownFiles.length} 个 .md 文件，忽略 ${scanned.length - markdownFiles.length} 个其他文件` : '')
    }

    const selectExistingProjectDirectory = (fileList: FileList | null) => {
        const scanned = Array.from(fileList || [])
        const markdownFiles = scanned.filter(file => /\.md$/i.test(file.name))
        const allPaths = scanned.map(file => (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name)
        const paths = markdownFiles.map(file => (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name)
        const firstParts = paths[0]?.replaceAll('\\', '/').split('/').filter(Boolean) || []
        const rootName = firstParts.length > 1 ? firstParts[0] : ''
        const count = directory => paths.filter(path => path.replaceAll('\\', '/').split('/').filter(Boolean)[1] === directory).length
        const selection = {
            title: rootName,
            scanned: scanned.length,
            ignored: scanned.length - markdownFiles.length,
            manuscripts: count('正文'),
            outlines: count('大纲'),
            settings: count('设定') + count('设定集'),
            tracking: count('追踪'),
            systemMarkers: allPaths.filter(path => /(?:^|\/)(?:\.webnovel\/(?:state\.json|index\.db)|\.story-system\/MASTER_SETTING\.json)$/i.test(path.replaceAll('\\', '/'))),
        }
        setExistingProjectFiles(markdownFiles)
        setExistingProjectSelection(selection)
        setExistingProjectReport(null)
        setError(selection.manuscripts > 0 ? '' : '所选目录中没有找到“正文”子目录及 Markdown 章节')
        setMessage(markdownFiles.length ? `前端已读取 ${markdownFiles.length} 个 Markdown 文件；后端尚未写入任何内容。` : '')
    }

    const uploadExistingProjectDirectory = async () => {
        if (!existingProjectFiles.length || !existingProjectSelection?.manuscripts) return
        setBusy(true); setError(''); setMessage('')
        setImportProgress({ uploaded: 0, total: existingProjectFiles.length, bytes: 0, totalBytes: existingProjectFiles.reduce((sum, file) => sum + file.size, 0) })
        try {
            const record = await uploadLegacyProjectDirectory(existingProjectFiles, {
                workspace_root: novel.workspace_root,
                ignored_file_count: existingProjectSelection.ignored,
                system_markers: existingProjectSelection.systemMarkers,
            }, setImportProgress)
            setWorkflow(record)
            setMessage('目录结构已保存到后端临时区，Pi Agent 正在进行最小化项目检查')
        } catch (err) { setError(err.message) }
        finally { setBusy(false) }
    }

    const openFinalizePreview = async () => {
        if (!draft) return
        setBusy(true); setError(''); setMessage('')
        try {
            setFinalizePreview(await fetchWriterFinalizePreview(chapter))
        } catch (err) { setError(err.message) }
        finally { setBusy(false) }
    }

    const finishFinalize = async (preview, resolution: any = {}) => {
        const result = await finalizeWriterDraft(chapter, preview.revision, preview.before?.sha256 ?? null, {
            review_override: !reviewIsCurrent || Number(review?.blocking_count || 0) > 0,
            ...resolution,
        })
        setFinalizePreview(null)
        setFinalizeGuidance(null)
        setMessage(`第 ${chapter} 章已定稿并写入文件：${result.chapter_file || `正文/第${String(chapter).padStart(4, '0')}章.md`}；备份 ${result.backup_ok ? '完成' : '未完成'}`)
        window.dispatchEvent(new CustomEvent('webnovel-files-changed', { detail: { chapter, path: result.chapter_file || '' } }))
        await Promise.all([loadDraft(chapter), loadChapters(), loadUsage()])
    }

    const handleFinalizeError = err => {
        if (err?.payload?.error === 'finalize_disambiguation_required') {
            const defaults = Object.fromEntries((err.payload.ambiguities || []).map(item => [item.index, item.recommendation?.value || item.choices?.[0]?.value || 'ignore:']))
            setFinalizePreview(null)
            setFinalizeGuidance(err.payload)
            setDisambiguationSelections(defaults)
            setDisambiguationCustomInputs({})
            setDisambiguationFinalizeConfirmed(false)
            setError('')
            setMessage('Pi Agent 发现实体称呼无法唯一匹配。请查看具体原因并逐项确认，确认后会继续定稿。')
            return
        }
        if (err?.payload?.error !== 'finalize_unfulfilled_nodes') {
            setError(err.message)
            return
        }
        setFinalizePreview(null)
        setFinalizeGuidance(err.payload)
        setError('')
        setMessage('Pi Agent 发现章纲节点尚未履约，请查看原因并选择处理方式。')
    }

    const resolveFinalizeGuidance = async action => {
        if (!finalizeGuidance) return
        if (action === 'revise_current') {
            const nodes = (finalizeGuidance.missed_nodes || []).map(item => `- ${typeof item === 'string' ? item : JSON.stringify(item)}`).join('\n')
            const composerDraft = `第 ${chapter} 章定稿时发现以下章纲节点没有履约：\n${nodes}\n\n请先结合现有正文讨论应如何补写，不要立即改动文件。\n\n[我的要求]\n`
            sessionStorage.setItem(`webnovel-writer.agent.composer.${finalizeGuidance.agent_session_id}.${workspaceId}`, composerDraft)
            window.dispatchEvent(new CustomEvent('webnovel-agent-handoff', { detail: { sessionId: finalizeGuidance.agent_session_id, input: composerDraft } }))
            navigate(`/agent?view=workbench&workspace=${encodeURIComponent(workspaceId)}&session=${encodeURIComponent(finalizeGuidance.agent_session_id)}`)
            return
        }
        const choice = (finalizeGuidance.choices || []).find(item => item.action === action)
        if (!window.confirm(`确认选择“${choice?.label || action}”吗？\n\n${choice?.effect || '系统会记录你的选择并继续定稿。'}`)) return
        setBusy(true); setError(''); setMessage('正在记录处理选择并继续定稿…')
        try {
            await finishFinalize({ revision: finalizeGuidance.expected_revision, before: { sha256: finalizeGuidance.expected_manuscript_sha256 } }, {
                approval_id: finalizeGuidance.approval_id,
                missed_node_resolution: action,
                resolution_reason: finalizeGuidance.ai_recommendation?.reason || '',
                disambiguation_resolutions: finalizeGuidance.disambiguation_resolutions || [],
            })
        } catch (err) { handleFinalizeError(err) }
        finally { setBusy(false) }
    }

    const resolveDisambiguationGuidance = async () => {
        if (!finalizeGuidance || finalizeGuidance.error !== 'finalize_disambiguation_required') return
        const resolutions = (finalizeGuidance.ambiguities || []).map(item => {
            const value = disambiguationSelections[item.index] || item.recommendation?.value || item.choices?.[0]?.value || 'ignore:'
            const choice = (item.choices || []).find(candidate => candidate.value === value) || {}
            const [action, candidateId = ''] = value.split(':', 2)
            const customReason = (disambiguationCustomInputs[item.index] || '').trim()
            return {
                index: item.index,
                action,
                candidate_id: candidateId,
                candidate_name: choice.candidate_name || '',
                reason: action === 'custom' ? customReason : value === item.recommendation?.value ? item.recommendation?.reason : choice.reason,
            }
        })
        if (!disambiguationFinalizeConfirmed) { setError('请先勾选“我已确认以上选择，并批准本次定稿”'); return }
        if (resolutions.some(item => item.action === 'custom' && !item.reason)) { setError('选择“其他”时必须填写自定义判断'); return }
        if (!window.confirm(`确认提交 ${resolutions.length} 项实体消歧选择并继续定稿吗？\n\n这些决定会写入章节记忆和审计记录。`)) return
        setBusy(true); setError(''); setMessage('正在记录实体消歧选择并继续定稿…')
        try {
            await finishFinalize({ revision: finalizeGuidance.expected_revision, before: { sha256: finalizeGuidance.expected_manuscript_sha256 } }, {
                approval_id: finalizeGuidance.approval_id,
                disambiguation_resolutions: resolutions,
                missed_node_resolution: finalizeGuidance.missed_node_resolution || undefined,
                resolution_reason: finalizeGuidance.resolution_reason || '',
            })
        } catch (err) { handleFinalizeError(err) }
        finally { setBusy(false) }
    }

    const directFinalize = async () => {
        if (!draft) return
        const reviewWarning = !reviewIsCurrent
            ? '\n\n当前草稿尚未完成有效的深度审查。建议先审查；如果继续，系统会记录本次主动跳过。'
            : Number(review?.blocking_count || 0) > 0
                ? `\n\n深度审查仍有 ${review.blocking_count} 个阻断级问题。建议先修复；如果继续，系统会记录本次主动跳过。`
                : ''
        if (!window.confirm(`确认直接定稿第 ${chapter} 章吗？\n\n本次将跳过差异预览，但仍会校验草稿版本、备份现有正文并更新记忆与索引。${reviewWarning}`)) return
        setBusy(true); setError(''); setMessage('')
        try {
            const preview = await fetchWriterFinalizePreview(chapter)
            await finishFinalize(preview)
        } catch (err) { handleFinalizeError(err) }
        finally { setBusy(false) }
    }

    const confirmFinalize = async () => {
        if (!finalizePreview) return
        setBusy(true); setError(''); setMessage('')
        try {
            await finishFinalize(finalizePreview)
        } catch (err) { handleFinalizeError(err) }
        finally { setBusy(false) }
    }

    const approveWorkflow = async payload => {
        if (!workflow) return
        setBusy(true); setError('')
        try { setWorkflow(await writerWorkflowAction(workflow.id, 'confirm', payload)) }
        catch (err) { setError(err.message) }
        finally { setBusy(false) }
    }

    const deleteAwaitingWorkflow = async () => {
        if (!workflow || workflow.status !== 'awaiting_user') return
        const label = workflow.type === 'plan' ? '大纲确认任务' : workflowChapter > 0 ? `第 ${workflowChapter} 章等待任务` : '当前等待任务'
        if (!window.confirm(`确认删除“${label}”吗？\n\n关联审批会同时作废，已生成但尚未确认的内容不会写入项目。`)) return
        setBusy(true); setError(''); setMessage('')
        try {
            await deleteAwaitingWriterWorkflow(workflow.id)
            sessionStorage.removeItem(workflowCacheKey(workspaceId))
            setWorkflow(null)
            await loadPendingApprovals()
            setMessage(`${label}已删除，可以重新发起任务。`)
        } catch (err) { setError(err.message) }
        finally { setBusy(false) }
    }

    const deleteHistoryRecord = async item => {
        if (['queued', 'running'].includes(item.status)) { setError('任务仍在处理中，暂时不能删除历史记录'); return }
        const historyChapter = Number(item.request?.chapter || item.result?.chapter || 0)
        const label = `${historyChapter > 0 ? `第 ${historyChapter} 章` : '章节任务'}历史记录`
        if (!window.confirm(`确定删除“${label}”吗？\n\n只删除任务历史记录，不会删除正文、草稿或 Agent 会话。`)) return
        setBusy(true); setError(''); setMessage('')
        try {
            await deleteAwaitingWriterWorkflow(item.id)
            if (workflow?.id === item.id) setWorkflow(null)
            await loadWriterHistory()
            setMessage(`${label}已删除`)
        } catch (err) { setError(err.message) }
        finally { setBusy(false) }
    }

    const goToWorkbenchHome = async () => {
        const next = new URLSearchParams(searchParams)
        next.set('view', 'workbench')
        next.delete('file')
        next.delete('restore')
        setTab('write')
        setChapterSearch('')
        setDraftHistoryExpanded(true)
        setSearchParams(next, { replace: true })
        await Promise.all([loadWriterHistory(), loadChapters()])
        setMessage('已返回工作台主页并刷新历史处理记录')
        window.requestAnimationFrame(() => historySectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }))
    }

    const cacheRate = useMemo(() => `${((usage?.recent_median_hit_rate || 0) * 100).toFixed(1)}%`, [usage])
    const pendingDraftChapters = useMemo(() => chapters.filter(item => item.has_unfinalized_draft), [chapters])
    const visibleChapters = useMemo(() => {
        const keyword = chapterSearch.trim().toLowerCase()
        if (!keyword) return pendingDraftChapters
        return pendingDraftChapters.filter(item => String(item.chapter).includes(keyword) || String(item.title || '').toLowerCase().includes(keyword))
    }, [pendingDraftChapters, chapterSearch])
    const visibleWriterHistory = useMemo(() => {
        const keyword = chapterSearch.trim().toLowerCase()
        if (!keyword) return writerHistory
        return writerHistory.filter(item => {
            const historyChapter = Number(item.request?.chapter || item.result?.chapter || 0)
            return String(historyChapter || '').includes(keyword) || String(item.type || '').toLowerCase().includes(keyword)
        })
    }, [writerHistory, chapterSearch])
    const review = draft?.review || workflow?.result?.review || {}
    const currentReviewIssues = Array.isArray(review.issues) ? review.issues : []
    const reviewIsCurrent = Boolean(draft?.reviewed_sha256 && draft.reviewed_sha256 === draft.sha256)
    const workflowChapter = Number(workflow?.request?.chapter || workflow?.result?.chapter || 0)
    const workflowActive = Boolean(workflow && ['queued', 'running', 'awaiting_user'].includes(workflow.status))
    const workflowDisplaced = Boolean(workflow && (
        filePath
        || (workflow.type === 'plan' && tab !== 'plan')
        || (workflowChapter > 0 && workflowChapter !== chapter)
    ))
    const aiEditingCurrentChapter = Boolean(
        workflow?.status === 'running'
        && ['write', 'revise'].includes(workflow.type)
        && workflowChapter === chapter,
    )
    const manuscriptNeedsDraft = draft?.source === 'manuscript' && Number(draft?.revision || 0) === 0 && Boolean(editorContent)
    const hasPersistedDraft = Number(draft?.revision || 0) > 0 && draft?.source !== 'manuscript'
    const hasChapterOutline = Boolean(draft?.has_outline)
    const nextWritableChapter = Number(draft?.next_writable_chapter || 1)
    const canGenerateCurrentChapter = hasChapterOutline && chapter === nextWritableChapter
    const currentChapterAlreadyWritten = Boolean(editorContent.trim()) && chapter < nextWritableChapter
    const currentChapterSkipsAhead = chapter > nextWritableChapter
    const planStartChapter = Number(workflow?.request?.payload?.start_chapter || 0)
    const planEndChapter = Number(workflow?.request?.payload?.end_chapter || 0)
    const completedSingleChapterPlan = Boolean(workflow?.type === 'plan' && workflow.status === 'completed' && workflow.stage === 'completed' && planStartChapter > 0 && planStartChapter === planEndChapter)
    const shortcutProjectScope = capabilities?.project_root || sessionStorage.getItem('webnovel-writer.selected-project-root') || `workspace-${workspaceId}`
    const blockingReviewIndices = currentReviewIssues.map((issue, index) => issue.blocking ? index : -1).filter(index => index >= 0)
    const repairReview = issueIndices => run({
        type: 'review_revise', chapter,
        payload: { expected_revision: draft?.revision, issue_indices: issueIndices },
    })
    const switchRagProvider = (kind, provider) => {
        const preset = RAG_PRESETS[kind][provider]
        const prefix = kind === 'embedding' ? 'embedding' : 'rerank'
        setSettings(current => ({
            ...current,
            [`${prefix}_provider`]: provider,
            [`${prefix}_base_url`]: preset.base_url,
            [`${prefix}_model`]: preset.models[0] || '',
            [`${prefix}_model_priority`]: preset.models,
        }))
    }

    const ragModelOptions = kind => {
        const provider = settings[`${kind}_provider`]
        return RAG_PRESETS[kind][provider]?.models || []
    }

    const ragPriority = kind => [...new Set([...(Array.isArray(settings[`${kind}_model_priority`]) ? settings[`${kind}_model_priority`] : []), settings[`${kind}_model`]].map(String).filter(Boolean))]
    const setRagPriority = (kind, values) => {
        const list = [...new Set(values.map(String).map(value => value.trim()).filter(Boolean))].slice(0, 20)
        setSettings(current => ({ ...current, [`${kind}_model_priority`]: list, ...(list[0] ? { [`${kind}_model`]: list[0] } : {}) }))
    }
    const selectRagModel = (kind, model) => setRagPriority(kind, [model, ...ragPriority(kind).filter(item => item !== model)])
    const moveRagModel = (kind, index, delta) => {
        const list = ragPriority(kind), target = index + delta
        if (target < 0 || target >= list.length) return
        ;[list[index], list[target]] = [list[target], list[index]]
        setRagPriority(kind, list)
    }
    const renderRagPriority = kind => <div className="writer-rag-priority">
        <label className="writer-check"><input type="checkbox" checked={Boolean(settings[`${kind}_auto_enabled`])} onChange={event => setSettings({ ...settings, [`${kind}_auto_enabled`]: event.target.checked })} />自动按优先级故障切换</label>
        <strong>模型消耗顺序</strong>
        <div className="writer-rag-priority-list">{ragPriority(kind).map((model, index, list) => <div key={model}><b>{index + 1}</b><span>{model}</span><button type="button" disabled={index === 0} onClick={() => moveRagModel(kind, index, -1)}>↑</button><button type="button" disabled={index === list.length - 1} onClick={() => moveRagModel(kind, index, 1)}>↓</button><button type="button" disabled={list.length === 1} onClick={() => setRagPriority(kind, list.filter(item => item !== model))}>移除</button></div>)}</div>
        <small className="muted">第一个为首选；失败后自动尝试下一项，所有尝试都会写入 RAG 日志。</small>
    </div>

    const saveAllSettings = async () => {
        setError('')
        try {
            const payload = Object.fromEntries(Object.entries(settings).filter(([key]) => key.startsWith('embedding_') || key.startsWith('rerank_')))
            delete payload.embedding_api_key_present
            delete payload.rerank_api_key_present
            delete payload.rag_settings_scope
            delete payload.rag_settings_path
            const value = await saveWriterSettings(payload)
            setSettings({ ...EMPTY_SETTINGS, ...value, embedding_api_key: '', rerank_api_key: '' })
            setMessage('Embedding 与 Rerank 共享配置已保存，切换其他小说后会继续使用')
        } catch (err) {
            setError(err.message)
        }
    }

    return (
        <section className={`${embedded ? 'writer-page-embedded' : 'dashboard-page'} writer-page`.trim()}>
            {!embedded && <header className="page-header">
                <div><div className="section-label">PI AGENT AUTHOR STUDIO</div><h2>创作工作台</h2></div>
                <div className="writer-header-status"><span className="writer-mode-badge enabled">Pi Agent 统一编排</span><div className="writer-cache-card"><span>近 20 次直连缓存命中中位数</span><strong>{cacheRate}</strong><small>Agent 任务单独记录上下文</small></div></div>
            </header>}

            <div className="writer-studio-main">
            {!selectionOnly && <div className="writer-workbench-homebar">
                <button type="button" className={!filePath && tab === 'write' ? 'active' : ''} aria-current={!filePath && tab === 'write' ? 'page' : undefined} disabled={writerHistoryLoading} onClick={goToWorkbenchHome}>⌂ 工作台主页</button>
                <span>{filePath ? '当前正在编辑项目文档' : tab === 'plan' ? '当前位于大纲任务' : `历史处理记录 ${writerHistory.length} 条`}</span>
            </div>}
            {!embedded && !selectionOnly && <div className="writer-tabs">
                {['write', 'plan', 'new', 'settings'].map(name => <button key={name} className={tab === name ? 'active' : ''} onClick={() => setTab(name)}>{({ write: '写作', plan: '大纲', new: '创建小说', settings: '共享 RAG 设置' })[name]}</button>)}
            </div>}
            <Notice kind="error">{error || (workflow?.status === 'failed' ? workflow.error || '任务执行失败，请重试。' : '')}</Notice><Notice kind="success">{message}</Notice>
            {pendingApprovals.length > 0 && <div className="writer-approval-alert" role="status" aria-live="assertive">
                <div><strong>Agent 正在等待你的审批</strong><span>{pendingApprovals.length} 项待处理 · {pendingApprovals[0]?.operation || '受控写入操作'}</span></div>
                <Link to={`/agent?view=workbench${pendingApprovals[0]?.session_id ? `&session=${encodeURIComponent(pendingApprovals[0].session_id)}` : ''}`}>立即前往审批</Link>
            </div>}

            {workflow && (workflowActive || workflowDisplaced) && <div className={`writer-active-workflow status-${workflow.status}`} role="status" aria-live="polite">
                <div>
                    <strong>{workflow.type === 'plan' ? '大纲生成任务' : workflowChapter > 0 ? `第 ${workflowChapter} 章 AI 任务` : 'AI 写作任务'} · {workflow.status === 'awaiting_user' ? '等待确认' : workflow.status === 'queued' ? '排队中' : workflow.status === 'running' ? '处理中' : workflow.status === 'completed' ? '已完成' : '执行失败'}</strong>
                    <span>{workflow.stage || 'queued'} · {Number(workflow.progress || 0)}%</span>
                </div>
                <div className="writer-active-workflow-progress"><i style={{ width: `${Number(workflow.progress || 0)}%` }} /></div>
                <div className="writer-active-workflow-actions">
                    {workflowDisplaced && <button type="button" className="primary" onClick={revealWorkflow}>{workflow.type === 'plan' ? '返回大纲任务' : workflowChapter > 0 ? `返回第 ${workflowChapter} 章任务` : '返回任务'}</button>}
                    {workflow.status === 'awaiting_user' && <button type="button" className="writer-delete-waiting" disabled={busy} onClick={deleteAwaitingWorkflow}>删除等待任务</button>}
                </div>
            </div>}

            {workflow?.result?.agent_session_id && <div className="writer-agent-task-link"><span>当前任务正在右侧统一 Pi Agent 会话中执行：{workflow.result.agent_model || '正在选择模型'}</span></div>}

            {tab === 'write' && envStatus?.vector_db && (!envStatus.vector_db.valid || Number(envStatus.vector_db.record_count || 0) === 0) ? <div className="writer-rag-warning" role="status">
                <div><strong>当前小说尚未建立可用的向量索引</strong><p>Pi Agent 只能降级为关键词检索，可能漏掉跨章节的人物、冲突和伏笔。请先初始化 Vector DB，再重建 RAG 索引；完成后返回写作区即可。</p><small>{envStatus.vector_db.error || envStatus.vector_db.solution || '向量记录为空'}</small></div>
                <Link to="/system">前往系统状态处理</Link>
            </div> : null}

            {['write', 'plan'].includes(tab) ? <WriterShortcuts
                storageScope={shortcutProjectScope}
                disabled={busy}
                onExecute={executeShortcut}
            /> : null}
            {tab === 'write' && filePath && <ProjectDocumentEditor key={filePath} path={filePath} />}
            {tab === 'write' && !filePath && <div className="writer-writing-layout">
                <aside className="writer-panel writer-chapter-browser">
                    <div className="agent-panel-title"><h3>待入正文草稿</h3><span>{pendingDraftChapters.length}</span></div>
                    <input className="writer-chapter-search" value={chapterSearch} onChange={event => setChapterSearch(event.target.value)} placeholder="搜索待定稿章节" />
                    <div className="writer-chapter-list">
                        {visibleChapters.map(item => <button type="button" className={Number(item.chapter) === chapter ? 'active' : ''} key={item.chapter} onClick={() => changeChapter(Number(item.chapter))}>
                            <strong>第 {item.chapter} 章</strong>
                            <span>{item.title || '未命名章节'}</span>
                            <small>草稿 revision {item.revision} · {Number(item.draft_word_count || 0).toLocaleString()} 字 · 尚未写入正文</small>
                        </button>)}
                        {!visibleChapters.length && <p className="muted">当前没有等待写入正式正文的草稿。</p>}
                    </div>
                    <section className="writer-draft-history" ref={historySectionRef}>
                        <button type="button" className="writer-draft-history-toggle" aria-expanded={draftHistoryExpanded} onClick={() => setDraftHistoryExpanded(value => !value)}>
                            <span>{draftHistoryExpanded ? '▾' : '▸'} 历史处理记录</span><b>{writerHistoryLoading ? '…' : writerHistory.length}</b>
                        </button>
                        {writerHistoryError ? <div className="writer-history-error"><span>历史记录加载失败：{writerHistoryError}</span><button type="button" disabled={writerHistoryLoading} onClick={loadWriterHistory}>重新加载</button></div> : null}
                        {draftHistoryExpanded && <div className="writer-chapter-list writer-draft-history-list">
                            {visibleWriterHistory.map(item => {
                                const historyChapter = Number(item.request?.chapter || item.result?.chapter || 0)
                                const typeLabel = ({ write: '生成正文', revise: '修改草稿', review: '深度审查', chapter_delete_review: '删除评估' })[item.type] || item.type
                                const processing = ['queued', 'running'].includes(item.status)
                                return <article className={`writer-history-card ${historyChapter === chapter ? 'active' : ''}`} key={`history-${item.id}`}>
                                    <button type="button" className="writer-history-open" onClick={() => {
                                        if (historyChapter > 0) changeChapter(historyChapter)
                                        setWorkflow(item)
                                    }}>
                                        <strong>{historyChapter > 0 ? `第 ${historyChapter} 章` : '章节任务'} · {typeLabel}</strong>
                                        <span>{item.status === 'completed' ? '处理完成' : item.status === 'failed' ? '处理失败' : item.status === 'awaiting_user' ? '等待确认' : '处理中'} · {item.stage || '未记录阶段'}</span>
                                        <small>{item.updated_at ? new Date(item.updated_at).toLocaleString() : '未记录时间'}</small>
                                    </button>
                                    <button type="button" className="writer-history-delete" disabled={busy || processing} title={processing ? '任务处理中，不能删除' : '只删除这条任务历史记录'} onClick={() => deleteHistoryRecord(item)}>删除</button>
                                </article>
                            })}
                            {!visibleWriterHistory.length && <p className="muted">{writerHistoryLoading ? '正在加载历史处理记录…' : '没有匹配的历史处理记录。'}</p>}
                        </div>}
                    </section>
                </aside>
                <div className="writer-grid">
                <div className="writer-panel writer-task-panel">
                    <h3>章节任务</h3>
                    <div className="writer-row">
                        <Field label="章节"><input type="number" min="1" value={chapter} onChange={event => changeChapter(Number(event.target.value))} /></Field>
                        {canGenerateCurrentChapter
                            ? <button disabled={busy || editorDirty} onClick={() => run({ type: 'write', chapter, instruction })}>生成正文</button>
                            : currentChapterAlreadyWritten
                                ? <button disabled title="本章已经有正文，请直接编辑或使用下方的按要求改稿">本章已有正文</button>
                            : !hasChapterOutline && chapter === nextWritableChapter
                                ? <button className="primary" disabled={busy || editorDirty} onClick={() => createChapterOutline(chapter)}>快速创建本章细纲</button>
                                : currentChapterSkipsAhead
                                    ? <button disabled title={`正文必须按顺序创作，请先完成第 ${nextWritableChapter} 章`}>请先写第 {nextWritableChapter} 章</button>
                                    : <button disabled title="该章节正文缺失，请先检查章节结构">本章正文缺失</button>}
                        <button disabled={busy || !hasPersistedDraft || editorDirty} onClick={() => run({ type: 'review', chapter })}>深度审查</button>
                    </div>
                    {!hasChapterOutline && chapter === nextWritableChapter ? <Notice>当前章节还没有细纲。必须先快速创建并确认细纲，确认写入后才能生成正文。</Notice> : null}
                    {currentChapterSkipsAhead ? <Notice>正文必须连续创作。当前最新正文为第 {nextWritableChapter - 1} 章，只能继续写第 {nextWritableChapter} 章，不能跳到第 {chapter} 章。</Notice> : null}
                    {workflow?.stage === 'chapter_sequence_required' ? <Notice kind="error">{workflow.result?.reason}</Notice> : null}
                    <Field label="写作/改稿要求"><textarea rows={3} value={instruction} onChange={event => setInstruction(event.target.value)} /></Field>
                    <div className="writer-row"><button disabled={busy || !hasPersistedDraft || editorDirty} onClick={() => run({ type: 'revise', chapter, instruction })}>按要求改稿</button><button className={editorDirty || manuscriptNeedsDraft ? 'primary' : ''} disabled={busy || (!editorDirty && !manuscriptNeedsDraft)} onClick={saveDraft}>{manuscriptNeedsDraft && !editorDirty ? '建立编辑草稿' : '保存草稿'}</button><button disabled={busy || !hasPersistedDraft || editorDirty} onClick={directFinalize} title="跳过差异预览，确认后直接定稿">直接定稿</button><button className="primary" disabled={busy || !hasPersistedDraft || editorDirty} onClick={openFinalizePreview}>预览差异并定稿</button><button className="writer-delete-chapter" disabled={busy || editorDirty || !editorContent.trim()} onClick={confirmChapterDeletion}>备份并删除正文</button></div>
                    {hasPersistedDraft && !editorDirty && !reviewIsCurrent ? <Notice>建议定稿前运行“深度审查”，以检查剧情一致性、人物动机、节奏和伏笔；这不是强制步骤，你仍可直接定稿或预览差异后定稿。</Notice> : null}
                    {finalizeGuidance?.error === 'finalize_disambiguation_required' ? <section className="writer-finalize-guidance writer-disambiguation-guidance" role="alert">
                        <div className="writer-editor-heading"><div><h4>实体消歧确认</h4><small>{finalizeGuidance.reason}</small></div><span className="writer-mode-badge fixed">发现 {finalizeGuidance.ambiguities?.length || 0} 项</span></div>
                        <div className="writer-disambiguation-list">{(finalizeGuidance.ambiguities || []).map(item => <article key={item.index}>
                            <div><strong>“{item.mention}” · {item.entity_type}</strong><small>{item.context}</small></div>
                            <p><b>不能自动确定的原因：</b>{item.reason}</p>
                            <label><span>请选择处理方式</span><select value={disambiguationSelections[item.index] || ''} onChange={event => setDisambiguationSelections(current => ({ ...current, [item.index]: event.target.value }))}>
                                {(item.choices || []).map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
                            </select></label>
                            {(disambiguationSelections[item.index] || '').startsWith('custom:') ? <label><span>其他判断（必填）</span><textarea rows={3} value={disambiguationCustomInputs[item.index] || ''} placeholder="例如：不是钟嘉嘉爷爷，而是另一位尚未命名的老人；暂不建立亲属关系。" onChange={event => setDisambiguationCustomInputs(current => ({ ...current, [item.index]: event.target.value }))} /></label> : null}
                            {(item.choices || []).filter(choice => choice.value === disambiguationSelections[item.index]).map(choice => <small className="writer-disambiguation-choice-reason" key={choice.value}>选项说明：{choice.reason}</small>)}
                            <div className="writer-finalize-ai-recommendation"><strong>Pi Agent 推荐</strong><p>{item.recommendation?.reason}</p></div>
                        </article>)}</div>
                        <label className="writer-disambiguation-finalize-confirm"><input type="checkbox" checked={disambiguationFinalizeConfirmed} onChange={event => setDisambiguationFinalizeConfirmed(event.target.checked)} /><span>我已确认以上实体选择，并批准本次定稿</span></label>
                        <div className="writer-row"><button type="button" className="primary" disabled={busy || !disambiguationFinalizeConfirmed || (finalizeGuidance.ambiguities || []).some(item => (disambiguationSelections[item.index] || '').startsWith('custom:') && !(disambiguationCustomInputs[item.index] || '').trim())} onClick={resolveDisambiguationGuidance}>确认选择并继续定稿</button><button type="button" disabled={busy} onClick={() => setFinalizeGuidance(null)}>暂不处理</button></div>
                    </section> : finalizeGuidance ? <section className="writer-finalize-guidance" role="alert">
                        <div className="writer-editor-heading"><div><h4>为什么暂时不能定稿</h4><small>{finalizeGuidance.reason}</small></div><span className="writer-mode-badge fixed">发现 {finalizeGuidance.missed_nodes?.length || 0} 项</span></div>
                        <ul>{(finalizeGuidance.missed_nodes || []).map((item, index) => <li key={index}>{typeof item === 'string' ? item : JSON.stringify(item)}</li>)}</ul>
                        {finalizeGuidance.extra_nodes?.length ? <details><summary>查看正文中的替代/新增节点</summary><ul>{finalizeGuidance.extra_nodes.map((item, index) => <li key={index}>{typeof item === 'string' ? item : JSON.stringify(item)}</li>)}</ul></details> : null}
                        <div className="writer-finalize-ai-recommendation"><strong>Pi Agent 推荐</strong><p>{finalizeGuidance.ai_recommendation?.reason}</p></div>
                        <div className="writer-finalize-choice-grid">{(finalizeGuidance.choices || []).map(choice => <button type="button" className={choice.action === finalizeGuidance.ai_recommendation?.action ? 'recommended' : ''} disabled={busy} key={choice.action} onClick={() => resolveFinalizeGuidance(choice.action)}><strong>{choice.label}{choice.action === finalizeGuidance.ai_recommendation?.action ? ' · AI 推荐' : ''}</strong><small>{choice.effect}</small></button>)}</div>
                        <button type="button" className="writer-finalize-dismiss" disabled={busy} onClick={() => setFinalizeGuidance(null)}>暂不处理</button>
                    </section> : null}
                    {editorDirty ? <Notice>正文有未保存修改。保存后才能运行 AI 改稿、深度审查或定稿。</Notice> : null}
                    {manuscriptNeedsDraft && !editorDirty ? <Notice>当前显示的是已保存的正式正文，没有未保存修改。如需编辑、AI 改稿或审查，请先建立编辑草稿。</Notice> : null}
                    {workflow && <div className="writer-progress"><div style={{ width: `${workflow.progress || 0}%` }} /><span>{workflow.stage} · {workflow.status}</span></div>}
                </div>
                <div className="writer-panel writer-editor-panel">
                    <div className="writer-editor-heading">
                        <h3>正文草稿 <small>{manuscriptNeedsDraft && !editorDirty ? '正式正文 · 未建立草稿' : `${draft ? `revision ${draft.revision}` : '可手工新建'} · ${editorDirty ? '未保存' : '已保存'}`}</small></h3>
                        <div className="writer-selection-actions"><button type="button" className="primary" disabled={busy || !selectionLength} onClick={discussSelectionInAgent}>引用到 Agent 深聊（{selectionLength}）</button></div>
                    </div>
                    {aiEditingCurrentChapter ? <Notice>Pi Agent 正在生成第 {chapter} 章，为避免覆盖生成结果，当前章暂时只读；其他章节仍可正常编辑。</Notice> : null}
                    <textarea
                        ref={editorRef}
                        className={`writer-editor ${editorDirty ? 'dirty' : ''}`.trim()}
                        value={(aiEditingCurrentChapter && streamed) ? streamed : editorContent}
                        readOnly={aiEditingCurrentChapter}
                        onChange={event => { setEditorContent(event.target.value); setEditorDirty(true) }}
                        onSelect={event => setSelectionLength(Math.max(0, event.currentTarget.selectionEnd - event.currentTarget.selectionStart))}
                        onKeyDown={event => {
                            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
                                event.preventDefault()
                                if (!busy && (editorDirty || manuscriptNeedsDraft)) saveDraft()
                            }
                        }}
                        placeholder="可以直接输入正文，也可以先让 Pi Agent 生成；修改后按 Ctrl+S 或点击“保存草稿”。"
                    />
                </div>
                <div className="writer-panel writer-review-panel">
                    <div className="writer-editor-heading"><div><h3>审查结果</h3><small className="muted">审查绑定当前草稿版本，AI 改稿后会自动复审</small></div>{reviewIsCurrent && <span className="writer-mode-badge enabled">revision {draft?.revision} 有效</span>}</div>
                    <p>{review.summary || '完成正文后运行“深度审查”。审查后再修改正文会自动要求重新审查。'}</p>
                    {reviewIsCurrent && currentReviewIssues.length > 0 && <div className="writer-review-actions">
                        <button className="primary" disabled={busy || editorDirty || ['queued', 'running'].includes(workflow?.status)} onClick={() => repairReview(undefined)}>AI 修复全部并复审</button>
                        {blockingReviewIndices.length > 0 && <button disabled={busy || editorDirty || ['queued', 'running'].includes(workflow?.status)} onClick={() => repairReview(blockingReviewIndices)}>只修复 {blockingReviewIndices.length} 个阻断问题</button>}
                    </div>}
                    {currentReviewIssues.map((issue, index) => <article className={`review-issue ${issue.blocking ? 'blocking' : ''}`} key={index}>
                        <div className="writer-review-issue-heading"><strong>{issue.severity} · {issue.category}</strong>{reviewIsCurrent && <button disabled={busy || editorDirty || ['queued', 'running'].includes(workflow?.status)} onClick={() => repairReview([index])}>AI 修复此问题</button>}</div>
                        <p>{issue.description}</p><small>{issue.location} {issue.fix_hint}</small>
                    </article>)}
                    {workflow?.type === 'review_revise' && ['queued', 'running'].includes(workflow.status) && <div className="writer-progress"><div style={{ width: `${workflow.progress || 0}%` }} /><span>{workflow.stage} · {workflow.status}</span></div>}
                    {workflow?.type === 'review_revise' && workflow.stage === 're_review_failed' && <Notice>新草稿已保留；自动复审失败：{workflow.result?.review_error}</Notice>}
                    {reviewIsCurrent && currentReviewIssues.length === 0 && <Notice kind="success">当前版本复审没有发现需要处理的问题，可以人工确认并定稿。</Notice>}
                </div>
                </div>
            </div>}

            {tab === 'plan' && <div className="writer-panel">
                <h3>卷纲与章纲</h3>
                <div className="writer-row"><Field label="卷"><input type="number" min="1" value={plan.volume} onChange={e => setPlan({ ...plan, volume: Number(e.target.value) })} /></Field><Field label="起始章"><input type="number" min="1" value={plan.start} onChange={e => setPlan({ ...plan, start: Number(e.target.value) })} /></Field><Field label="结束章"><input type="number" min="1" value={plan.end} onChange={e => setPlan({ ...plan, end: Number(e.target.value) })} /></Field></div>
                <Field label="规划要求"><textarea rows={5} value={plan.instruction} onChange={e => setPlan({ ...plan, instruction: e.target.value })} /></Field>
                <div className="writer-row"><button disabled={busy} onClick={() => run({ type: 'plan', volume: plan.volume, instruction: plan.instruction, payload: { start_chapter: plan.start, end_chapter: plan.end } })}>生成规划</button>{workflow?.type === 'plan' && workflow.status === 'awaiting_user' && <button className="primary" onClick={() => approveWorkflow({})}>确认并写入大纲</button>}{completedSingleChapterPlan && <button className="primary" disabled={planStartChapter > nextWritableChapter} title={planStartChapter > nextWritableChapter ? `正文必须按顺序创作，请先完成第 ${nextWritableChapter} 章` : '前往对应章节正文工作区'} onClick={() => goToChapterBody(planStartChapter)}>{planStartChapter < nextWritableChapter ? `查看第 ${planStartChapter} 章正文` : planStartChapter === nextWritableChapter ? `去写第 ${planStartChapter} 章正文` : `需先写第 ${nextWritableChapter} 章`}</button>}</div>
                {workflow?.type === 'plan' && workflow.result?.volume_outline_markdown && <pre className="writer-preview">{workflow.result.volume_outline_markdown}</pre>}
            </div>}

            {tab === 'new' && <div className="writer-init-layout">
                <section className="writer-panel writer-existing-project-panel">
                    <div className="writer-editor-heading"><div><h3>导入已有小说项目</h3><small className="muted">由当前浏览器选择本机目录，上传 Markdown 和相对目录结构，再由后端建立托管项目</small></div><span className="writer-mode-badge enabled">前端选择</span></div>
                    <Notice>浏览器出于安全限制不会提供 D:\ 等绝对路径。这里会复制所选目录中的 Markdown 到后端保存位置，原目录不会被修改。</Notice>
                    <div className="writer-existing-project-input">
                        <Field label="后端保存位置"><input value={novel.workspace_root} onChange={event => setNovel({ ...novel, workspace_root: event.target.value })} placeholder="例如 D:\\Tools\\aiwrite" /></Field>
                        <label className="writer-file-button">选择项目文件夹<input type="file" multiple {...({ webkitdirectory: '', directory: '' } as any)} onChange={event => selectExistingProjectDirectory(event.target.files)} /></label>
                        <button className="primary" disabled={busy || !existingProjectFiles.length || !novel.workspace_root.trim()} onClick={uploadExistingProjectDirectory}>{busy ? '正在上传…' : '上传并让 Agent 检查'}</button>
                    </div>
                    {existingProjectSelection && <div className="writer-project-detected">
                        <div><strong>{existingProjectSelection.title || '未识别目录名称'}</strong><small>正文 {existingProjectSelection.manuscripts} · 大纲 {existingProjectSelection.outlines} · 设定 {existingProjectSelection.settings} · 追踪 {existingProjectSelection.tracking} · 忽略非 MD {existingProjectSelection.ignored}</small></div>
                    </div>}
                    {busy && importProgress.total > 0 && existingProjectFiles.length > 0 && <Notice>上传进度：{importProgress.uploaded}/{importProgress.total}（{(importProgress.bytes / 1024 / 1024).toFixed(1)} / {(importProgress.totalBytes / 1024 / 1024).toFixed(1)} MB）</Notice>}
                    {workflow?.type === 'project_import_inspect' && <div className="writer-import-workflow">
                        {['queued', 'running'].includes(workflow.status) && <div className="writer-progress"><div style={{ width: `${workflow.progress || 0}%` }} /><span>{workflow.stage} · {workflow.status}</span></div>}
                        {workflow.result?.agent_session_id && (selectionOnly
                            ? <span className="writer-agent-inline-status">Agent 项目检查会话已在右侧自动打开</span>
                            : <Link to={`/agent?view=workbench&session=${encodeURIComponent(workflow.result.agent_session_id)}`}>查看 Agent 项目检查会话</Link>)}
                        {workflow.status === 'failed' && <Notice kind="error">项目检查失败：{workflow.error || workflow.stage}</Notice>}
                        {workflow.status === 'awaiting_user' && workflow.result?.analysis && <div className="writer-project-detected">
                            <div><strong>{({ new_project: '新项目/资料目录', legacy_project: '旧格式小说项目', initialized_project: '已初始化项目' })[workflow.result.analysis.classification] || workflow.result.analysis.classification}</strong><small>{(workflow.result.analysis.reasons || []).join('；')} · 置信度 {Math.round(Number(workflow.result.analysis.confidence || 0) * 100)}%</small><small>{workflow.result.analysis.recommended_action}</small></div>
                            <button className="primary" disabled={busy || workflow.result.analysis.ready_to_import === false} onClick={() => approveWorkflow({ initialize: workflow.result.analysis.needs_initialization })}>按 Agent 建议确认导入</button>
                        </div>}
                    </div>}
                    {existingProjectReport && <div className="writer-integrity-report">
                        <div className="writer-editor-heading"><div><h4>完整性 {existingProjectReport.completeness}%</h4><small className="muted">项目已在后端保存并完成基础初始化</small></div><span className={`writer-mode-badge ${existingProjectReport.valid_project ? 'enabled' : 'fixed'}`}>{existingProjectReport.valid_project ? '有效项目' : '结构不完整'}</span></div>
                        <div className="writer-feature-grid">{(existingProjectReport.features || []).map(feature => <article className={`writer-feature-status ${feature.status}`} key={feature.key}><strong>{feature.label}</strong><span>{({ ready: '可用', partial: '部分可用', missing: '缺失' })[feature.status]}</span><small>{feature.detail}</small></article>)}</div>
                        {existingProjectReport.issues?.length > 0 && <Notice>发现：{existingProjectReport.issues.join('；')}</Notice>}
                        {existingProjectReport.registered && existingProjectReport.restart_required && <Notice>项目已登记，但当前服务仍在使用 {capabilities?.project_root}。请执行：{existingProjectReport.restart_command}</Notice>}
                    </div>}
                </section>
                <section className="writer-panel writer-import-panel">
                    <div className="writer-editor-heading"><div><h3>导入已有小说</h3><small className="muted">导入 TXT / Markdown 整本文件或章节目录，自动拆章并初始化整本小说</small></div><span className="writer-mode-badge enabled">不会覆盖现有项目</span></div>
                    <div className="writer-import-grid">
                        <div className="writer-import-picker">
                            <strong>选择小说来源</strong>
                            <p className="muted">选择文件支持 TXT / MD / Markdown；选择章节目录时会递归导入全部 .md 文件，其他格式一律忽略。</p>
                            <div className="writer-row">
                                <label className="writer-file-button">选择文件<input type="file" accept=".txt,.md,.markdown,text/plain,text/markdown" multiple onChange={event => selectImportFiles(event.target.files)} /></label>
                                <label className="writer-file-button">选择 MD 目录<input type="file" accept=".md,text/markdown" multiple {...({ webkitdirectory: '', directory: '' } as any)} onChange={event => selectMarkdownDirectory(event.target.files)} /></label>
                                {importFiles.length > 0 && <button type="button" onClick={() => { setImportFiles([]); setImportSelection({ mode: 'files', scanned: 0, ignored: 0 }) }}>清空</button>}
                            </div>
                            {importFiles.length > 0 ? <div className="writer-import-summary"><strong>{importSelection.mode === 'md-directory' ? `目录内 ${importFiles.length} 个 .md 文件` : `已选择 ${importFiles.length} 个文件`} · {(importFiles.reduce((sum, file) => sum + file.size, 0) / 1024 / 1024).toFixed(2)} MB</strong>{importSelection.mode === 'md-directory' && <small>扫描 {importSelection.scanned} 个文件，忽略 {importSelection.ignored} 个非 .md 文件</small>}<small>{importFiles.slice(0, 4).map(file => (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name).join('、')}{importFiles.length > 4 ? ` 等 ${importFiles.length} 个文件` : ''}</small></div> : <div className="writer-import-empty">尚未选择文件或目录</div>}
                        </div>
                        <div>
                            <Field label="书名提示（可选）"><input value={importTitleHint} onChange={event => setImportTitleHint(event.target.value)} placeholder="留空时由 Pi Agent 从全文识别" /></Field>
                            <Field label="保存位置"><input value={novel.workspace_root} onChange={event => setNovel({ ...novel, workspace_root: event.target.value })} placeholder="新小说项目的父目录" /></Field>
                            <button className="primary" disabled={busy || !importFiles.length || !novel.workspace_root || ['queued', 'running'].includes(workflow?.status)} onClick={importExistingNovel}>导入并自动初始化整本小说</button>
                        </div>
                    </div>
                    {importProgress.total > 0 && importProgress.uploaded < importProgress.total && <div className="writer-progress"><div style={{ width: `${Math.round(importProgress.uploaded / importProgress.total * 100)}%` }} /><span>上传 {importProgress.uploaded}/{importProgress.total} · {(importProgress.bytes / 1024 / 1024).toFixed(1)}/{(importProgress.totalBytes / 1024 / 1024).toFixed(1)} MB</span></div>}
                    {workflow?.type === 'import_novel' && <div className="writer-import-workflow">
                        {['queued', 'running'].includes(workflow.status) && <div className="writer-progress"><div style={{ width: `${workflow.progress || 0}%` }} /><span>{workflow.stage} · {workflow.status}</span></div>}
                        {workflow.status === 'failed' && <Notice kind="error">导入失败：{workflow.error || workflow.stage}</Notice>}
                        {workflow.status === 'completed' && <Notice kind="success">已完成：{workflow.result?.chapter_count} 章、{Number(workflow.result?.total_words || 0).toLocaleString()} 字。项目位置：{workflow.result?.project_root}</Notice>}
                    </div>}
                </section>
                <section className="writer-panel writer-init-discussion">
                    <div className="writer-editor-heading"><div><h3>与 Pi Agent 讨论创作方向</h3><small className="muted">先讨论、再生成候选；确认候选前不会写入项目文件</small></div></div>
                    <div className="writer-init-history">
                        {!initHistory.length && <p className="muted">可以从原创脑洞、参考作品方向、目标平台或一句模糊灵感开始。Pi Agent 每轮只追问最关键的 1–2 项。</p>}
                        {initHistory.map(item => <article className={`writer-chat-message ${item.role}`} key={item.id}><strong>{item.role === 'assistant' ? 'Pi Agent 策划' : '你'}</strong><pre>{item.content}</pre></article>)}
                        {workflow?.type === 'init_discuss' && ['queued', 'running'].includes(workflow.status) && <article className="writer-chat-message assistant streaming"><strong>Pi Agent 策划中…</strong><pre>正在梳理当前信息并寻找下一项关键问题。</pre></article>}
                    </div>
                    <Field label="本轮想法或回答"><textarea rows={4} value={initMessage} onChange={event => setInitMessage(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); discussNovel() } }} placeholder="例如：我想写都市悬疑，主角能听见旧录音里的未来，但每次使用都会忘记一个重要的人……" /></Field>
                    <div className="writer-row"><button className="primary" disabled={busy || workflow?.status === 'running'} onClick={discussNovel}>{initHistory.length ? '继续讨论' : '开始讨论'}</button><small className="muted">Ctrl+Enter 发送</small></div>
                </section>

                <section className="writer-panel writer-init-form">
                    <div className="writer-editor-heading"><div><h3>初始化方向草案</h3><small className="muted">讨论结果会自动回填，也可以手动修改</small></div>{workflow?.type === 'init_discuss' && workflow.status === 'completed' && <span className={`writer-mode-badge ${workflow.result?.ready ? 'enabled' : ''}`}>{workflow.result?.ready ? '信息已充分' : `还缺 ${(workflow.result?.missing_fields || []).length} 项`}</span>}</div>
                    <div className="writer-form-grid">{Object.entries(novel).filter(([key]) => key !== 'core_selling_points').map(([key, value]) => <Field key={key} label={NOVEL_LABELS[key] || key}>{NOVEL_TEXTAREA_FIELDS.has(key) ? <textarea rows={key === 'hard_constraints' ? 3 : 2} value={String(value ?? '')} onChange={e => setNovel({ ...novel, [key]: e.target.value })} /> : <input type={typeof value === 'number' ? 'number' : 'text'} value={String(value ?? '')} onChange={e => setNovel({ ...novel, [key]: typeof value === 'number' ? Number(e.target.value) : e.target.value })} />}</Field>)}</div>
                    {workflow?.type === 'init_discuss' && workflow.result?.missing_fields?.length ? <Notice>充分性闸门还缺：{workflow.result.missing_fields.join('、')}</Notice> : null}
                    <div className="writer-row"><button disabled={busy || workflow?.status === 'running'} onClick={generateNovelIdeas}>生成 3 套创意候选</button><small className="muted">候选会经过反套路、硬约束和五维评分筛选</small></div>
                </section>

                {workflow?.type === 'init' && <section className="writer-panel writer-init-candidates">
                    <h3>创意候选</h3>
                    <div className="writer-idea-grid">{(workflow.result?.candidates || []).map((candidate, index) => <article className={`idea-card ${selectedIdeaIndex === index ? 'selected' : ''}`} key={index}>
                        <div className="writer-model-heading"><h4>{candidate.title}</h4><span className="writer-mode-badge enabled">{candidate.score?.total || 0}/50</span></div>
                        <p>{candidate.one_liner}</p>
                        <dl><dt>反套路</dt><dd>{candidate.anti_trope}</dd><dt>硬约束</dt><dd>{(candidate.hard_constraints || []).join('；')}</dd><dt>开篇钩子</dt><dd>{candidate.opening_hook}</dd><dt>主角缺陷</dt><dd>{candidate.protagonist_flaw}</dd></dl>
                        <button className={selectedIdeaIndex === index ? 'primary' : ''} onClick={() => setSelectedIdeaIndex(index)}>{selectedIdeaIndex === index ? '已选择' : '选择这个方向'}</button>
                    </article>)}</div>
                    {workflow.status === 'awaiting_user' && <div className="writer-init-confirm"><div><strong>最终确认后才会创建项目</strong><small>目标位置：{novel.workspace_root || '未设置'} / 候选书名</small></div><button className="primary" disabled={busy || selectedIdeaIndex < 0} onClick={confirmNovelIdea}>确认并创建小说</button></div>}
                    {workflow.status === 'completed' && <Notice kind="success">项目已创建：{workflow.result?.project_root}</Notice>}
                </section>}
            </div>}

            {tab === 'settings' && <div className="writer-panel">
                <h3>共享 RAG 检索配置</h3>
                <p className="muted">Embedding 与 Rerank 的平台、模型优先级和 API Key 按小说工作区共享，切换或新建小说无需重复配置。正文创作模型统一由右侧 Pi Agent 管理。</p>
                <div className="writer-rag-grid">
                    <section className="writer-rag-card">
                        <h4>Embedding · 初次召回</h4>
                        <Field label="平台"><select value={settings.embedding_provider} onChange={e => switchRagProvider('embedding', e.target.value)}>{Object.entries(RAG_PRESETS.embedding).map(([value, preset]) => <option key={value} value={value}>{preset.label}</option>)}</select></Field>
                        <Field label="Base URL"><input value={settings.embedding_base_url} onChange={e => setSettings({ ...settings, embedding_base_url: e.target.value })} /></Field>
                        <Field label="模型">{ragModelOptions('embedding').length ? <select value={settings.embedding_model} onChange={e => selectRagModel('embedding', e.target.value)}>{ragModelOptions('embedding').map(model => <option key={model} value={model}>{model}</option>)}</select> : <input value={settings.embedding_model} onChange={e => selectRagModel('embedding', e.target.value)} />}</Field>
                        <Field label="API Key"><input type="password" value={settings.embedding_api_key} placeholder={settings.embedding_api_key_present ? '已保存在系统凭据库' : '输入后保存'} onChange={e => setSettings({ ...settings, embedding_api_key: e.target.value })} /></Field>
                        {renderRagPriority('embedding')}
                    </section>
                    <section className="writer-rag-card">
                        <h4>Rerank · 精排</h4>
                        <Field label="平台"><select value={settings.rerank_provider} onChange={e => switchRagProvider('rerank', e.target.value)}>{Object.entries(RAG_PRESETS.rerank).map(([value, preset]) => <option key={value} value={value}>{preset.label}</option>)}</select></Field>
                        <Field label="Base URL"><input value={settings.rerank_base_url} onChange={e => setSettings({ ...settings, rerank_base_url: e.target.value })} /></Field>
                        <Field label="模型">{ragModelOptions('rerank').length ? <select value={settings.rerank_model} onChange={e => selectRagModel('rerank', e.target.value)}>{ragModelOptions('rerank').map(model => <option key={model} value={model}>{model}</option>)}</select> : <input value={settings.rerank_model} onChange={e => selectRagModel('rerank', e.target.value)} />}</Field>
                        <label className="writer-check"><input type="checkbox" checked={settings.rerank_uses_embedding_key} onChange={e => setSettings({ ...settings, rerank_uses_embedding_key: e.target.checked })} />使用 Embedding API Key</label>
                        {!settings.rerank_uses_embedding_key && <Field label="API Key"><input type="password" value={settings.rerank_api_key} placeholder={settings.rerank_api_key_present ? '已保存在系统凭据库' : '输入后保存'} onChange={e => setSettings({ ...settings, rerank_api_key: e.target.value })} /></Field>}
                        {renderRagPriority('rerank')}
                    </section>
                </div>
                <div className="writer-row"><button onClick={saveAllSettings}>保存共享 RAG 设置</button><button onClick={async () => { try { const value = await testWriterRagSettings('embedding'); setMessage(`Embedding 连接成功，向量维度 ${value.dimensions}`) } catch (err) { setError(err.message) } }}>测试 Embedding</button><button onClick={async () => { try { const value = await testWriterRagSettings('rerank'); setMessage(`Rerank 连接成功，返回 ${value.results} 条结果`) } catch (err) { setError(err.message) } }}>测试 Rerank</button></div>
                <p className="muted">共享范围：当前小说工作区 · 配置文件：{settings.rag_settings_path || '.webnovel-shared/rag-settings.json'}</p>
            </div>}
            </div>
            {finalizePreview ? <FinalizeDiffDialog preview={finalizePreview} busy={busy} onCancel={() => setFinalizePreview(null)} onConfirm={confirmFinalize} /> : null}
        </section>
    )
}
