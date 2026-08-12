import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import ProjectDocumentEditor from '../components/ProjectDocumentEditor.js'
import {
    createAgentSession,
    fetchAgentApprovals,
    fetchAgentPreferences,
    fetchAgentSessions,
    fetchWriterCapabilities,
    fetchWriterChapters,
    fetchWriterDraft,
    fetchWriterSettings,
    fetchWriterStyleProfile,
    fetchWriterUsage,
    fetchWriterWorkflow,
    finalizeWriterDraft,
    inspectExistingNovelProject,
    saveWriterDraft,
    saveWriterSettings,
    startWriterWorkflow,
    subscribeWriterEvents,
    testWriterRagSettings,
    testWriterSettings,
    uploadNovelImport,
    useExistingNovelProject,
    writerWorkflowAction,
} from '../api.js'

const EMPTY_SETTINGS = {
    base_url: 'https://api.deepseek.com',
    fast_model: 'deepseek-v4-flash',
    deep_model: 'deepseek-v4-pro',
    deep_model_thinking_enabled: true,
    timeout_seconds: 180,
    api_key: '',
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

export default function WriterPage({ embedded = false, initialTab = 'write' }: { embedded?: boolean; initialTab?: string }) {
    const [searchParams] = useSearchParams()
    const navigate = useNavigate()
    const restoreWorkflowId = searchParams.get('restore') || ''
    const filePath = searchParams.get('file') || ''
    const [tab, setTab] = useState(initialTab)
    const [capabilities, setCapabilities] = useState(null)
    const [settings, setSettings] = useState<any>(EMPTY_SETTINGS)
    const [styleProfile, setStyleProfile] = useState<any>(EMPTY_STYLE_PROFILE)
    const [chapter, setChapter] = useState(1)
    const [chapters, setChapters] = useState<any[]>([])
    const [chapterSearch, setChapterSearch] = useState('')
    const [pendingApprovals, setPendingApprovals] = useState<any[]>([])
    const [instruction, setInstruction] = useState('按照章纲完成本章，强化开篇钩子和章末悬念。')
    const [draft, setDraft] = useState(null)
    const [editorContent, setEditorContent] = useState('')
    const [editorDirty, setEditorDirty] = useState(false)
    const [selectedText, setSelectedText] = useState('')
    const [selectionLength, setSelectionLength] = useState(0)
    const [selectedRange, setSelectedRange] = useState({ start: 0, end: 0 })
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
    const [existingProjectPath, setExistingProjectPath] = useState('')
    const [existingProjectReport, setExistingProjectReport] = useState(null)
    const [showProjectIntegrity, setShowProjectIntegrity] = useState(false)
    const draftLoadSequence = useRef(0)
    const editorRef = useRef(null)
    const chatWorkflowId = useRef('')
    const completedChatIds = useRef(new Set())
    const completedInitIds = useRef(new Set())

    useEffect(() => { setTab(initialTab) }, [initialTab])

    const loadUsage = useCallback(() => fetchWriterUsage().then(setUsage).catch(() => {}), [])
    const loadChapters = useCallback(() => fetchWriterChapters().then(setChapters).catch(() => {}), [])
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
                setEditorDirty(true)
            } else {
                setEditorContent(loaded.content || '')
                // Published manuscripts are opened as revision-0 working copies.
                // Mark them dirty so the author explicitly creates a protected draft
                // before review/revise/finalize operations can run.
                setEditorDirty(loaded.source === 'manuscript' && Boolean(loaded.content))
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
        fetchWriterCapabilities().then(value => {
            setCapabilities(value)
            setNovel(current => ({ ...current, workspace_root: current.workspace_root || value.workspace_root || '' }))
            setExistingProjectPath(current => current || value.project_root || '')
        }).catch(err => setError(err.message))
        fetchWriterSettings().then(value => setSettings({ ...EMPTY_SETTINGS, ...value, api_key: '' })).catch(err => setError(err.message))
        fetchWriterStyleProfile().then(value => setStyleProfile({ ...EMPTY_STYLE_PROFILE, ...value })).catch(err => setError(err.message))
        loadDraft(chapter)
        loadChapters()
        loadUsage()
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
                const previous = Array.isArray(request.payload?.history) ? request.payload.history : []
                const restored = previous.map((item, index) => ({
                    id: `${record.id}-history-${index}`,
                    role: item.role || 'user',
                    content: typeof item.content === 'string' ? item.content : JSON.stringify(item.content),
                }))
                if (request.instruction) restored.push({ id: `${record.id}-question`, role: 'user', content: request.instruction })
                if (record.result?.reply) restored.push({ id: `${record.id}-reply`, role: 'assistant', content: record.result.reply })
                completedChatIds.current.add(record.id)
                chatWorkflowId.current = record.id
                setChatHistory(restored)
                setChatStreaming('')
                setTab('write')
            } else if (record.type === 'plan') setTab('plan')
            else if (record.type === 'style_learn' || record.type === 'style_discuss') navigate('/agent?view=style', { replace: true })
            else if (record.type === 'init' || record.type === 'init_discuss' || record.type === 'import_novel') setTab('new')
            else setTab('write')
            setMessage(`已恢复 ${record.type || 'Pi Agent'} 历史记录`)
        }).catch(error => { if (!cancelled) setError(error.message) })
        return () => { cancelled = true }
    }, [restoreWorkflowId, loadDraft])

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
                loadChapters()
                loadUsage()
            }
        }
    }), [workflow?.id, chapter, loadChapters, loadDraft, loadUsage])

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
        if (workflow?.type !== 'review_revise') return
        if (workflow.status === 'completed') setMessage(`AI 已根据审查修改第 ${workflow.result?.draft?.chapter || chapter} 章，并完成新版本复审`)
        if (workflow.status === 'awaiting_user' && workflow.stage === 're_review_failed') {
            setMessage('AI 改稿已经保存为新草稿，但自动复审失败，请检查正文后重新点击“深度审查”')
        }
    }, [workflow, chapter])

    const run = async body => {
        setBusy(true); setError(''); setMessage(''); setStreamed('')
        try { setWorkflow(await startWriterWorkflow({ ...body, execution_mode: 'agent' })) }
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
            loadChapters()
        } catch (err) { setError(err.message) }
        finally { setBusy(false) }
    }

    const changeChapter = value => {
        if (editorDirty && !window.confirm('当前章节有未保存修改，确定放弃并切换章节吗？')) return
        sessionStorage.removeItem(editorCacheKey(chapter))
        setEditorDirty(false)
        setChapter(value)
        setStreamed('')
        setSelectedText('')
        setSelectedRange({ start: 0, end: 0 })
        setSelectionLength(0)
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
        setSelectedRange({ start: editor.selectionStart, end: editor.selectionEnd })
        setError('')
        setMessage(`已引用 ${quoted.length} 个字符，可以继续输入问题后发送`)
    }

    const discussSelectionInAgent = async () => {
        const editor = editorRef.current
        const hasLiveSelection = editor && editor.selectionEnd > editor.selectionStart
        const discussionText = hasLiveSelection
            ? editor.value.slice(editor.selectionStart, editor.selectionEnd).trim()
            : selectedText
        const discussionRange = hasLiveSelection
            ? { start: editor.selectionStart, end: editor.selectionEnd }
            : selectedRange
        if (!discussionText) {
            setError('请先在正文编辑器中选择并引用一段文字')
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
            const composerDraft = `[引用位置] 第 ${chapter} 章 · 字符 ${discussionRange.start}-${discussionRange.end}\n\n[我的问题]\n${chatMessage.trim()}`
            sessionStorage.setItem(`webnovel-writer.agent.composer.${session.id}`, composerDraft)
            sessionStorage.setItem(`webnovel-writer.agent.reference.${session.id}`, JSON.stringify({
                chapter,
                start: discussionRange.start,
                end: discussionRange.end,
                selectedText: discussionText.slice(0, 30_000),
                nearbyContext: nearbyContext.slice(0, 5_000),
                styleProfile,
            }))
            setChatMessage('')
            navigate(`/agent?view=sessions&session=${encodeURIComponent(session.id)}`)
        } catch (err) { setError(err.message); setMessage('') }
        finally { setBusy(false) }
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
                type: 'chat', execution_mode: 'agent', chapter, instruction: question,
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

    const detectExistingProject = async () => {
        if (!existingProjectPath.trim()) return
        setBusy(true); setError(''); setMessage(''); setExistingProjectReport(null); setShowProjectIntegrity(false)
        try {
            const report = await inspectExistingNovelProject(existingProjectPath.trim())
            setExistingProjectReport(report)
            setMessage(report.recognized ? `已识别项目：${report.title}` : '目录存在，但没有识别到小说项目结构')
        } catch (err) { setError(err.message) }
        finally { setBusy(false) }
    }

    const connectExistingProject = async repair => {
        if (!existingProjectReport?.valid_project) return
        setBusy(true); setError(''); setMessage('')
        try {
            const report = await useExistingNovelProject(existingProjectReport.project_root, repair)
            setExistingProjectReport(report)
            setShowProjectIntegrity(true)
            const backupNotice = report.backup_path ? `；完整备份：${report.backup_path}` : ''
            setMessage(report.active
                ? `项目 ${report.title} 已接入当前系统，所有看板可以直接使用${backupNotice}`
                : `项目 ${report.title} 已登记；切换到该项目需要重新启动服务：${report.restart_command}${backupNotice}`)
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
    const visibleChapters = useMemo(() => {
        const keyword = chapterSearch.trim().toLowerCase()
        if (!keyword) return chapters
        return chapters.filter(item => String(item.chapter).includes(keyword) || String(item.title || '').toLowerCase().includes(keyword))
    }, [chapters, chapterSearch])
    const review = draft?.review || workflow?.result?.review || {}
    const currentReviewIssues = Array.isArray(review.issues) ? review.issues : []
    const reviewIsCurrent = Boolean(draft?.reviewed_sha256 && draft.reviewed_sha256 === draft.sha256)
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
            const payload = { ...settings }
            delete payload.api_key_present
            delete payload.embedding_api_key_present
            delete payload.rerank_api_key_present
            const value = await saveWriterSettings(payload)
            setSettings({ ...EMPTY_SETTINGS, ...value, api_key: '', embedding_api_key: '', rerank_api_key: '' })
            setMessage('DeepSeek 与 RAG 配置已保存到本机')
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
            {!embedded && <div className="writer-tabs">
                {['write', 'plan', 'new', 'settings'].map(name => <button key={name} className={tab === name ? 'active' : ''} onClick={() => setTab(name)}>{({ write: '写作', plan: '大纲', new: '创建小说', settings: '模型与 RAG 设置' })[name]}</button>)}
            </div>}
            <Notice kind="error">{error || (workflow?.status === 'failed' ? workflow.error || '任务执行失败，请重试。' : '')}</Notice><Notice kind="success">{message}</Notice>
            {pendingApprovals.length > 0 && <div className="writer-approval-alert" role="status" aria-live="assertive">
                <div><strong>Agent 正在等待你的审批</strong><span>{pendingApprovals.length} 项待处理 · {pendingApprovals[0]?.operation || '受控写入操作'}</span></div>
                <Link to={`/agent?view=workbench${pendingApprovals[0]?.session_id ? `&session=${encodeURIComponent(pendingApprovals[0].session_id)}` : ''}`}>立即前往审批</Link>
            </div>}

            {workflow?.result?.agent_session_id && <div className="writer-agent-task-link"><span>当前任务由 Pi Agent 会话执行：{workflow.result.agent_model || '正在选择模型'}</span><Link to={`/agent?view=workbench&session=${encodeURIComponent(workflow.result.agent_session_id)}`}>查看思考、工具调用与完整会话</Link></div>}

            {tab === 'write' && filePath && <ProjectDocumentEditor path={filePath} />}
            {tab === 'write' && !filePath && <div className="writer-writing-layout">
                <aside className="writer-panel writer-chapter-browser">
                    <div className="agent-panel-title"><h3>正文目录</h3><span>{chapters.length}</span></div>
                    <input className="writer-chapter-search" value={chapterSearch} onChange={event => setChapterSearch(event.target.value)} placeholder="搜索章节号或标题" />
                    <div className="writer-chapter-list">
                        {visibleChapters.map(item => <button type="button" className={Number(item.chapter) === chapter ? 'active' : ''} key={item.chapter} onClick={() => changeChapter(Number(item.chapter))}>
                            <strong>第 {item.chapter} 章</strong>
                            <span>{item.title || '未命名章节'}</span>
                            <small>{item.has_draft ? `草稿 revision ${item.revision}` : '正式正文'} · {Number(item.draft_word_count || item.word_count || 0).toLocaleString()} 字</small>
                        </button>)}
                        {!visibleChapters.length && <p className="muted">暂无已索引章节，可在右侧输入章节号新建。</p>}
                    </div>
                </aside>
                <div className="writer-grid">
                <div className="writer-panel writer-task-panel">
                    <h3>章节任务</h3>
                    <div className="writer-row">
                        <Field label="章节"><input type="number" min="1" value={chapter} onChange={event => changeChapter(Number(event.target.value))} /></Field>
                        <button disabled={busy || editorDirty} onClick={() => run({ type: 'write', chapter, instruction })}>生成正文</button>
                        <button disabled={busy || !draft || editorDirty} onClick={() => run({ type: 'review', chapter })}>深度审查</button>
                    </div>
                    <Field label="写作/改稿要求"><textarea rows={3} value={instruction} onChange={event => setInstruction(event.target.value)} /></Field>
                    <div className="writer-row"><button disabled={busy || !draft || editorDirty} onClick={() => run({ type: 'revise', chapter, instruction })}>按要求改稿</button><button className={editorDirty ? 'primary' : ''} disabled={busy || !editorDirty} onClick={saveDraft}>保存草稿</button><button className="primary" disabled={busy || !draft || editorDirty} onClick={finalize}>人工确认并定稿</button></div>
                    {editorDirty ? <Notice>正文有未保存修改。保存后才能运行 AI 改稿、深度审查或定稿。</Notice> : null}
                    {workflow && <div className="writer-progress"><div style={{ width: `${workflow.progress || 0}%` }} /><span>{workflow.stage} · {workflow.status}</span></div>}
                </div>
                <div className="writer-panel writer-editor-panel">
                    <div className="writer-editor-heading">
                        <h3>正文草稿 <small>{draft ? `revision ${draft.revision}` : '可手工新建'} · {editorDirty ? '未保存' : '已保存'}</small></h3>
                        <div className="writer-selection-actions"><button type="button" disabled={!selectionLength} onClick={quoteSelection}>引用选中内容（{selectionLength}）</button><button type="button" className="primary" disabled={busy || !selectionLength} onClick={discussSelectionInAgent}>引用到 Agent 深聊</button></div>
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
                        placeholder="可以直接输入正文，也可以先让 Pi Agent 生成；修改后按 Ctrl+S 或点击“保存草稿”。"
                    />
                </div>
                <div className="writer-panel writer-chat-panel">
                    <h3>Pi Agent 助手 <small>分析与问答，不直接覆盖正文</small></h3>
                    {selectedText ? <div className="writer-chat-quote">
                        <div><strong>第 {chapter} 章 · 已引用正文</strong><button type="button" onClick={() => { setSelectedText(''); setSelectedRange({ start: 0, end: 0 }) }}>移除引用</button></div>
                        <pre>{selectedText}</pre>
                    </div> : null}
                    <div className="writer-chat-history">
                        {!chatHistory.length && !chatStreaming ? <p className="muted">选择正文中的多行文字并引用，或直接输入任意写作问题。</p> : null}
                        {chatHistory.map(item => <article className={`writer-chat-message ${item.role}`} key={item.id}>
                            <strong>{item.role === 'assistant' ? 'Pi Agent' : '你'}</strong>
                            {item.selected_text ? <small>引用了 {item.selected_text.length} 个字符</small> : null}
                            <pre>{item.content}</pre>
                        </article>)}
                        {chatStreaming ? <article className="writer-chat-message assistant streaming"><strong>Pi Agent · 回复中</strong><pre>{chatStreaming}</pre></article> : null}
                    </div>
                    <Field label="发送消息"><textarea rows={3} value={chatMessage} onChange={event => setChatMessage(event.target.value)} onKeyDown={event => {
                        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); sendChat() }
                    }} placeholder="例如：分析这段节奏、提供三种改写思路，或询问角色和剧情问题……" /></Field>
                    <div className="writer-row"><button className="primary" disabled={busy || workflow?.status === 'running' || (!chatMessage.trim() && !selectedText)} onClick={sendChat}>工作台内讨论</button><button disabled={busy || !selectedText} onClick={discussSelectionInAgent}>引用到 Agent 深聊</button><small className="muted">只填入引用，补充问题并手动发送后才开始</small></div>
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
                <div className="writer-row"><button disabled={busy} onClick={() => run({ type: 'plan', volume: plan.volume, instruction: plan.instruction, payload: { start_chapter: plan.start, end_chapter: plan.end } })}>生成规划</button>{workflow?.type === 'plan' && workflow.status === 'awaiting_user' && <button className="primary" onClick={() => approveWorkflow({})}>确认并写入大纲</button>}</div>
                {workflow?.type === 'plan' && workflow.result?.volume_outline_markdown && <pre className="writer-preview">{workflow.result.volume_outline_markdown}</pre>}
            </div>}

            {tab === 'new' && <div className="writer-init-layout">
                <section className="writer-panel writer-existing-project-panel">
                    <div className="writer-editor-heading"><div><h3>接入已有小说项目</h3><small className="muted">适用于 demo 或已经包含 .webnovel / 正文 / Story System 的本地项目</small></div><span className="writer-mode-badge fixed">先检测，后修复</span></div>
                    <div className="writer-existing-project-input">
                        <Field label="已有项目目录"><input value={existingProjectPath} onChange={event => { setExistingProjectPath(event.target.value); setExistingProjectReport(null); setShowProjectIntegrity(false) }} placeholder="例如 D:\\Tools\\aiwrite\\demo" /></Field>
                        <button className="primary" disabled={busy || !existingProjectPath.trim()} onClick={detectExistingProject}>识别已有项目</button>
                    </div>
                    {existingProjectReport && !showProjectIntegrity && <div className="writer-project-detected">
                        <div><strong>{existingProjectReport.recognized ? `已识别：${existingProjectReport.title}` : '未识别为小说项目'}</strong><small>{existingProjectReport.project_root}</small></div>
                        {existingProjectReport.recognized && <button className="primary" onClick={() => setShowProjectIntegrity(true)}>检测项目完整性</button>}
                    </div>}
                    {existingProjectReport && showProjectIntegrity && <div className="writer-integrity-report">
                        <div className="writer-editor-heading"><div><h4>完整性 {existingProjectReport.completeness}%</h4><small className="muted">检查结果决定总览与各数据看板能否正常读取</small></div><span className={`writer-mode-badge ${existingProjectReport.completeness === 100 ? 'enabled' : 'fixed'}`}>{existingProjectReport.valid_project ? '有效项目' : '结构不完整'}</span></div>
                        <div className="writer-feature-grid">{(existingProjectReport.features || []).map(feature => <article className={`writer-feature-status ${feature.status}`} key={feature.key}><strong>{feature.label}</strong><span>{({ ready: '可用', partial: '部分可用', missing: '缺失' })[feature.status]}</span><small>{feature.detail}</small></article>)}</div>
                        {existingProjectReport.issues?.length > 0 && <Notice>发现：{existingProjectReport.issues.join('；')}</Notice>}
                        <div className="writer-row">
                            <button disabled={busy || !existingProjectReport.valid_project} onClick={() => connectExistingProject(false)}>保持原样并接入</button>
                            {existingProjectReport.can_repair && existingProjectReport.completeness < 100 && <button className="primary" disabled={busy} onClick={() => connectExistingProject(true)}>备份并修复基础结构后接入</button>}
                        </div>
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
                <h3>DeepSeek 配置</h3>
                <div className="writer-form-grid"><Field label="Base URL"><input value={settings.base_url} onChange={e => setSettings({ ...settings, base_url: e.target.value })} /></Field><Field label="API Key"><input type="password" value={settings.api_key} placeholder={settings.api_key_present ? '已保存在系统凭据库' : '输入后保存'} onChange={e => setSettings({ ...settings, api_key: e.target.value })} /></Field></div>
                <div className="writer-model-grid">
                    <section className="writer-model-card">
                        <div className="writer-model-heading"><h4>快速模型</h4><span className="writer-mode-badge fixed">思考固定关闭</span></div>
                        <Field label="模型 ID"><input value={settings.fast_model} onChange={e => setSettings({ ...settings, fast_model: e.target.value })} /></Field>
                        <p className="muted">用于正文生成、改稿和普通对话，始终以关闭思考模式调用。</p>
                    </section>
                    <section className="writer-model-card deep">
                        <div className="writer-model-heading"><h4>深度模型</h4><span className={`writer-mode-badge ${settings.deep_model_thinking_enabled ? 'enabled' : ''}`}>{settings.deep_model_thinking_enabled ? '思考已开启' : '思考已关闭'}</span></div>
                        <Field label="模型 ID"><input value={settings.deep_model} onChange={e => setSettings({ ...settings, deep_model: e.target.value })} /></Field>
                        <label className="writer-thinking-switch"><input type="checkbox" checked={Boolean(settings.deep_model_thinking_enabled)} onChange={e => setSettings({ ...settings, deep_model_thinking_enabled: e.target.checked })} /><span aria-hidden="true" /><strong>启用思考模式</strong></label>
                        <p className="muted">用于深度审查等复杂任务；关闭后仍使用深度模型，但不产生推理过程。</p>
                    </section>
                </div>
                <h3>RAG 检索配置</h3>
                <p className="muted">Embedding 与 Rerank 可独立选择平台和模型；选择硅基流动时可共用同一个 API Key。</p>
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
                <div className="writer-row"><button onClick={saveAllSettings}>保存全部设置</button><button onClick={async () => { try { const value = await testWriterSettings(); setMessage(`DeepSeek 连接成功，${value.latency_ms} ms`) } catch (err) { setError(err.message) } }}>测试 DeepSeek</button><button onClick={async () => { try { const value = await testWriterRagSettings('embedding'); setMessage(`Embedding 连接成功，向量维度 ${value.dimensions}`) } catch (err) { setError(err.message) } }}>测试 Embedding</button><button onClick={async () => { try { const value = await testWriterRagSettings('rerank'); setMessage(`Rerank 连接成功，返回 ${value.results} 条结果`) } catch (err) { setError(err.message) } }}>测试 Rerank</button></div>
                <p className="muted">项目：{capabilities?.project_root}</p>
            </div>}
            </div>
        </section>
    )
}
