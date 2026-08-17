import { startTransition, useCallback, useEffect, useState } from 'react'
import { NavLink, Outlet, useLocation, useNavigate, useOutletContext } from 'react-router-dom'
import { fetchAgentSessions, fetchCharacterAtlasJob, fetchProjectInfo, fetchWriterCapabilities, fetchWriterWorkflows, subscribeSSE } from './api.js'
import AgentPanel from './components/AgentPanel.jsx'
import {
    BookmarkIcon,
    ChartBarIcon,
    SlidersIcon,
    TrendingUpIcon,
    UsersIcon,
    WifiIcon,
    WifiOffIcon,
} from './icons.jsx'

type WorkbenchItem = { to?: string; label?: string; icon?: any; writerOnly?: boolean; end?: boolean }
type WorkbenchGroup = { title: string; items: WorkbenchItem[] }
type CreativeWorkbench = { id: string; name: string; createdAt: string }

const WORKBENCH_STORAGE_KEY = 'webnovel-writer.creative-workbenches'
const DEFAULT_WORKBENCH: CreativeWorkbench = { id: 'main', name: '主 AI 工作台', createdAt: '2026-01-01T00:00:00.000Z' }
const availableAgentWidth = () => Math.max(340, window.innerWidth - 250)

function loadCreativeWorkbenches(): CreativeWorkbench[] {
    try {
        const parsed = JSON.parse(localStorage.getItem(WORKBENCH_STORAGE_KEY) || '[]')
        if (Array.isArray(parsed) && parsed.length) return parsed.filter(item => item?.id && item?.name).map(item => ({
            ...item,
            name: ['主创作工作台', '主写作与 Pi Agent'].includes(item.name)
                ? '主 AI 工作台'
                : String(item.name).replace(/^(?:创作工作台|写作与 Pi Agent)(?=\s|$)/, 'AI 工作台'),
        }))
    } catch { /* 使用默认工作台 */ }
    return [DEFAULT_WORKBENCH]
}

const WORKBENCH_GROUPS: WorkbenchGroup[] = [
    { title: '故事管理', items: [
        { to: '/', label: '小说总览', icon: ChartBarIcon, end: true },
        { to: '/characters', label: '角色图鉴', icon: UsersIcon },
        { to: '/pacing', label: '节奏雷达', icon: TrendingUpIcon },
        { to: '/foreshadowing', label: '伏笔追踪', icon: BookmarkIcon },
    ] },
    { title: '系统工具', items: [
        { to: '/system', label: '系统状态与模型', icon: SlidersIcon },
    ] },
]

export default function App() {
    const location = useLocation()
    const navigate = useNavigate()
    const [projectInfo, setProjectInfo] = useState(null)
    const [refreshToken, setRefreshToken] = useState(0)
    const [connected, setConnected] = useState(false)
    const [writerEnabled, setWriterEnabled] = useState(false)
    const [workbenches, setWorkbenches] = useState<CreativeWorkbench[]>(loadCreativeWorkbenches)
    const [createWorkbenchStep, setCreateWorkbenchStep] = useState<0 | 1 | 2>(0)
    const [newWorkbenchName, setNewWorkbenchName] = useState('')
    const [deletingWorkbenchId, setDeletingWorkbenchId] = useState('')
    const [agentWidth, setAgentWidth] = useState(() => Math.max(340, Math.min(availableAgentWidth(), Number(localStorage.getItem('webnovel-writer.agent.width')) || 460)))

    const loadProjectInfo = useCallback(() => {
        fetchProjectInfo()
            .then(setProjectInfo)
            .catch(() => setProjectInfo(null))
    }, [])

    useEffect(() => {
        loadProjectInfo()
        fetchWriterCapabilities().then(() => setWriterEnabled(true)).catch(() => setWriterEnabled(false))
    }, [loadProjectInfo, refreshToken])

    useEffect(() => {
        const fitAgentToViewport = () => setAgentWidth(current => Math.min(current, availableAgentWidth()))
        window.addEventListener('resize', fitAgentToViewport)
        return () => window.removeEventListener('resize', fitAgentToViewport)
    }, [])

    useEffect(() => {
        const unsubscribe = subscribeSSE(
            () => {
                startTransition(() => {
                    setRefreshToken(current => current + 1)
                })
            },
            {
                onOpen: () => setConnected(true),
                onError: () => setConnected(false),
            },
        )

        return () => {
            unsubscribe()
            setConnected(false)
        }
    }, [])

    const title = projectInfo?.project_info?.title || '未加载项目'
    const requestedWorkspaceId = new URLSearchParams(location.search).get('workspace') || 'main'
    const currentWorkbench = workbenches.find(item => item.id === requestedWorkspaceId) || workbenches[0]

    const returnToLibrary = () => {
        sessionStorage.removeItem('webnovel-writer.selected-project-root')
        navigate('/select')
    }

    const beginCreateWorkbench = () => {
        setNewWorkbenchName(`AI 工作台 ${workbenches.length + 1}`)
        setCreateWorkbenchStep(1)
    }

    const createWorkbench = () => {
        const name = newWorkbenchName.trim()
        if (!name) return
        const id = typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `workspace-${Date.now()}`
        const next = [...workbenches, { id, name, createdAt: new Date().toISOString() }]
        setWorkbenches(next)
        localStorage.setItem(WORKBENCH_STORAGE_KEY, JSON.stringify(next))
        setCreateWorkbenchStep(0)
        navigate(`/agent?view=workbench&workspace=${encodeURIComponent(id)}`)
    }

    const deleteWorkbench = async (workbench: CreativeWorkbench) => {
        if (workbenches.length <= 1) {
            window.alert('至少需要保留一个“AI 工作台”，当前项目无法删除。')
            return
        }
        setDeletingWorkbenchId(workbench.id)
        try {
            const [sessions, workflows, characterJob] = await Promise.all([
                fetchAgentSessions(),
                fetchWriterWorkflows(100),
                fetchCharacterAtlasJob(),
            ])
            const activeSessions = (sessions || []).filter(item => item.status === 'running' || Number(item.queue_depth || 0) > 0 || item.is_streaming)
            const activeWorkflows = (workflows || []).filter(item => ['queued', 'running'].includes(item.status))
            const characterRunning = characterJob?.status === 'running' || characterJob?.status === 'queued'
            const reasons = [
                activeSessions.length ? `Pi Agent 正在运行或排队（${activeSessions.length}）` : '',
                activeWorkflows.length ? `写作任务正在处理（${activeWorkflows.length}）` : '',
                characterRunning ? '角色图鉴任务正在处理' : '',
            ].filter(Boolean)
            if (reasons.length) {
                window.alert(`无法删除“${workbench.name}”：\n${reasons.join('\n')}\n\n请等待全部任务结束后再试。`)
                return
            }
            if (!window.confirm(`确认删除“${workbench.name}”？\n\n仅删除该写作界面和本地草稿，不会删除小说文件或已发送的 Pi Agent 对话。`)) return
            const next = workbenches.filter(item => item.id !== workbench.id)
            setWorkbenches(next)
            localStorage.setItem(WORKBENCH_STORAGE_KEY, JSON.stringify(next))
            for (let index = sessionStorage.length - 1; index >= 0; index -= 1) {
                const key = sessionStorage.key(index)
                if (key?.startsWith('webnovel-writer.agent.composer.') && key.endsWith(`.${workbench.id}`)) sessionStorage.removeItem(key)
            }
            if (currentWorkbench?.id === workbench.id) navigate(`/agent?view=workbench&workspace=${encodeURIComponent(next[0].id)}`)
        } catch (error) {
            window.alert(`无法确认任务状态，因此没有删除工作台：\n${error instanceof Error ? error.message : String(error)}`)
        } finally {
            setDeletingWorkbenchId('')
        }
    }
    const resizeAgent = (startEvent: React.PointerEvent<HTMLDivElement>) => {
        startEvent.preventDefault()
        const startX = startEvent.clientX, startWidth = agentWidth
        let nextWidth = startWidth
        const move = (event: PointerEvent) => {
            nextWidth = Math.max(340, Math.min(availableAgentWidth(), startWidth + startX - event.clientX))
            setAgentWidth(nextWidth)
        }
        const stop = () => {
            localStorage.setItem('webnovel-writer.agent.width', String(nextWidth))
            document.body.classList.remove('resizing-agent-dock')
            window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', stop)
        }
        document.body.classList.add('resizing-agent-dock')
        window.addEventListener('pointermove', move); window.addEventListener('pointerup', stop)
    }

    return (
        <div className={`app-layout ${writerEnabled ? 'pi-agent-enabled' : ''}`.trim()} style={{ '--pi-agent-width': `${agentWidth}px` } as any}>
            <aside className="sidebar">
                <div className="sidebar-header">
                    <h1>PIXEL WRITER HUB</h1>
                    <div className="project-switcher">
                        <button type="button" className="project-switcher-current" title="返回小说选择" onClick={returnToLibrary}>
                            <small>当前小说</small><strong>{title}</strong><span aria-hidden="true">返回书架</span>
                        </button>
                    </div>
                </div>
                <nav className="sidebar-nav">
                    <div className="workbench-list-title"><strong>工作台列表</strong><button type="button" className="workbench-add-button" title="新建 AI 工作台" aria-label="新建 AI 工作台" onClick={beginCreateWorkbench}>＋</button></div>
                    <section className="sidebar-workbench-group creative-workbench-group">
                        <div className="creative-workbench-heading"><strong>AI 工作台</strong><small>{workbenches.length} 个</small></div>
                        <div className="creative-workbench-list">{workbenches.map(workbench => <div className="creative-workbench-item" key={workbench.id}>
                            <NavLink to={`/agent?view=workbench&workspace=${encodeURIComponent(workbench.id)}`} className={() => `creative-workbench-link ${location.pathname === '/agent' && requestedWorkspaceId === workbench.id ? 'active' : ''}`.trim()}><span className="icon"><SlidersIcon /></span><strong>{workbench.name}</strong></NavLink>
                            <button type="button" className="workbench-delete-button" title={workbenches.length <= 1 ? '至少保留一个 AI 工作台' : '删除'} aria-label={`删除${workbench.name}`} disabled={deletingWorkbenchId === workbench.id || workbenches.length <= 1} onClick={() => deleteWorkbench(workbench)}>{deletingWorkbenchId === workbench.id ? '…' : '删除'}</button>
                        </div>)}</div>
                    </section>
                    {WORKBENCH_GROUPS.map(group => <details className="sidebar-workbench-group" key={group.title}>
                        <summary><strong>{group.title}</strong><span className="nav-toggle-glyph" aria-hidden="true" /></summary>
                        <div>{group.items.filter(item => !item.writerOnly || writerEnabled).map(item => {
                            const Icon = item.icon!
                            return <NavLink key={item.to} to={item.to!} end={item.end} className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`.trim()}><span className="icon"><Icon /></span><span>{item.label}</span></NavLink>
                        })}</div>
                    </details>)}
                </nav>
                <div className="live-indicator">
                    <span className="icon">
                        {connected ? <WifiIcon /> : <WifiOffIcon />}
                    </span>
                    {connected ? '实时同步中' : '实时连接断开'}
                </div>
            </aside>

            <main className="main-content">
                <div className="main-route-content">
                    <Outlet context={{ projectInfo, refreshToken, connected, reloadProjectInfo: loadProjectInfo }} />
                </div>
            </main>
            {writerEnabled ? <div className="pi-agent-resizer" role="separator" aria-label="调整 Pi Agent 区域宽度" aria-orientation="vertical" aria-valuemin={340} aria-valuemax={availableAgentWidth()} aria-valuenow={agentWidth} tabIndex={0} onPointerDown={resizeAgent} onKeyDown={event => {
                if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return
                event.preventDefault()
                const next = Math.max(340, Math.min(availableAgentWidth(), agentWidth + (event.key === 'ArrowLeft' ? 20 : -20)))
                setAgentWidth(next); localStorage.setItem('webnovel-writer.agent.width', String(next))
            }}><span /></div> : null}
            {writerEnabled ? <aside className="pi-agent-dock" aria-label="Pi Agent 常驻工作区">
                <header className="pi-agent-dock-header"><div><span>PI AGENT</span><h2>创作助手</h2></div><small>{currentWorkbench?.name || '当前工作台'}</small></header>
                <AgentPanel compact workspaceId={currentWorkbench?.id || 'main'} initialSessionId={new URLSearchParams(location.search).get('session') || ''} />
            </aside> : null}
            {createWorkbenchStep > 0 ? <div className="workbench-modal-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) setCreateWorkbenchStep(0) }}>
                <section className="workbench-confirm-modal" role="dialog" aria-modal="true" aria-labelledby="workbench-confirm-title">
                    <div className="section-label">NEW AI WORKBENCH · {createWorkbenchStep}/2</div>
                    <h2 id="workbench-confirm-title">{createWorkbenchStep === 1 ? '新建 AI 工作台？' : '请再次确认创建'}</h2>
                    {createWorkbenchStep === 1 ? <><p>新界面会拥有独立的写作入口和未发送的 Pi Agent 草稿；文档浏览统一放在创作中心分页中。</p><label className="writer-field"><span>名称</span><input autoFocus value={newWorkbenchName} maxLength={40} onChange={event => setNewWorkbenchName(event.target.value)} /></label></> : <p>即将创建“{newWorkbenchName.trim()}”。已发送的对话仍复用当前小说的统一 Pi Agent 上下文，不会覆盖现有界面。</p>}
                    <div className="writer-row"><button type="button" onClick={() => setCreateWorkbenchStep(0)}>取消</button>{createWorkbenchStep === 1 ? <button type="button" className="primary" disabled={!newWorkbenchName.trim()} onClick={() => setCreateWorkbenchStep(2)}>继续确认</button> : <><button type="button" onClick={() => setCreateWorkbenchStep(1)}>返回修改</button><button type="button" className="primary" onClick={createWorkbench}>确认创建</button></>}</div>
                </section>
            </div> : null}
        </div>
    )
}

export function useDashboardContext() {
    return useOutletContext<any>()
}
