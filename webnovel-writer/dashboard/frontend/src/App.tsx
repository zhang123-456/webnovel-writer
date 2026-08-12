import { startTransition, useCallback, useEffect, useState } from 'react'
import { NavLink, Outlet, useLocation, useNavigate, useOutletContext } from 'react-router-dom'
import { fetchFilesTree, fetchProjectInfo, fetchWriterCapabilities, subscribeSSE } from './api.js'
import AgentPanel from './components/AgentPanel.jsx'
import {
    BookmarkIcon,
    ChartBarIcon,
    FolderIcon,
    SlidersIcon,
    TrendingUpIcon,
    UsersIcon,
    WifiIcon,
    WifiOffIcon,
} from './icons.jsx'

const NAV_ITEMS = [
    { to: '/agent', label: 'Pi Agent 创作中心', icon: SlidersIcon, writerOnly: true },
    { to: '/', label: '总览', icon: ChartBarIcon, end: true },
    { to: '/characters', label: '角色图鉴', icon: UsersIcon },
    { to: '/pacing', label: '节奏雷达', icon: TrendingUpIcon },
    { to: '/foreshadowing', label: '伏笔追踪', icon: BookmarkIcon },
    { key: 'documents', documents: true },
    { to: '/system', label: '系统状态', icon: SlidersIcon },
]

function collectFiles(items) {
    return (items || []).flatMap(item => (
        item.type === 'file' ? [item] : collectFiles(item.children)
    ))
}

function DocumentBrowserToggle({ refreshToken }) {
    const location = useLocation()
    const navigate = useNavigate()
    const [open, setOpen] = useState(false)
    const [tree, setTree] = useState({})
    const [loading, setLoading] = useState(false)

    useEffect(() => {
        if (!open) return undefined

        let cancelled = false
        setLoading(true)
        fetchFilesTree()
            .then(payload => {
                if (!cancelled) setTree(payload || {})
            })
            .catch(() => {
                if (!cancelled) setTree({})
            })
            .finally(() => {
                if (!cancelled) setLoading(false)
            })

        return () => {
            cancelled = true
        }
    }, [open, refreshToken])

    const isActive = location.pathname === '/files'

    return (
        <div className={`nav-document-group ${open ? 'open' : ''}`.trim()}>
            <button
                type="button"
                className={`nav-item nav-toggle ${isActive ? 'active' : ''}`.trim()}
                aria-expanded={open}
                aria-controls="sidebar-document-list"
                onClick={() => setOpen(current => !current)}
            >
                <span className="icon"><FolderIcon /></span>
                <span>文档浏览</span>
                <span className="nav-toggle-glyph" aria-hidden="true" />
            </button>

            {open ? (
                <div id="sidebar-document-list" className="nav-document-list">
                    {loading ? <div className="nav-document-state">读取文件中…</div> : null}
                    {!loading && !Object.keys(tree).length ? (
                        <div className="nav-document-state">暂无可浏览文件</div>
                    ) : null}
                    {!loading ? Object.entries(tree).map(([folder, items]) => {
                        const files = collectFiles(items)
                        if (!files.length) return null
                        return (
                            <div className="nav-document-folder" key={folder}>
                                <div className="nav-document-folder-name">{folder}</div>
                                {files.map(file => {
                                    const target = `/files?path=${encodeURIComponent(file.path)}`
                                    const selected = isActive
                                        && new URLSearchParams(location.search).get('path') === file.path
                                    return (
                                        <button
                                            type="button"
                                            className={`nav-document-file ${selected ? 'active' : ''}`.trim()}
                                            key={file.path}
                                            title={file.path}
                                            onClick={() => navigate(target)}
                                        >
                                            {file.name}
                                        </button>
                                    )
                                })}
                            </div>
                        )
                    }) : null}
                </div>
            ) : null}
        </div>
    )
}

export default function App() {
    const location = useLocation()
    const navigate = useNavigate()
    const [projectInfo, setProjectInfo] = useState(null)
    const [refreshToken, setRefreshToken] = useState(0)
    const [connected, setConnected] = useState(false)
    const [writerEnabled, setWriterEnabled] = useState(false)
    const [projectMenuOpen, setProjectMenuOpen] = useState(false)
    const [agentWidth, setAgentWidth] = useState(() => Math.max(340, Math.min(760, Number(localStorage.getItem('webnovel-writer.agent.width')) || 460)))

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
    const resizeAgent = (startEvent: React.PointerEvent<HTMLDivElement>) => {
        startEvent.preventDefault()
        const startX = startEvent.clientX, startWidth = agentWidth
        let nextWidth = startWidth
        const move = (event: PointerEvent) => {
            nextWidth = Math.max(340, Math.min(760, startWidth + startX - event.clientX))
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
                    <div className={`project-switcher ${projectMenuOpen ? 'open' : ''}`.trim()}>
                        <button type="button" className="project-switcher-current" title={title} aria-expanded={projectMenuOpen} onClick={() => setProjectMenuOpen(current => !current)}>
                            <small>当前小说</small><strong>{title}</strong><span aria-hidden="true">▾</span>
                        </button>
                        {projectMenuOpen ? <div className="project-switcher-menu">
                            <button type="button" onClick={() => { setProjectMenuOpen(false); navigate('/agent?view=workbench') }}><strong>{title}</strong><small>返回当前小说工作台</small></button>
                            <button type="button" className="create" onClick={() => { setProjectMenuOpen(false); navigate('/agent?view=create') }}><strong>＋ 创建 / 切换小说</strong><small>新建、导入或接入已有项目</small></button>
                        </div> : null}
                    </div>
                </div>
                <nav className="sidebar-nav">
                    {NAV_ITEMS.filter(item => !item.writerOnly || writerEnabled).map(item => {
                        if (item.documents) {
                            return <DocumentBrowserToggle key={item.key} refreshToken={refreshToken} />
                        }
                        const Icon = item.icon
                        return (
                            <NavLink
                                key={item.to}
                                to={item.to}
                                end={item.end}
                                className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`.trim()}
                            >
                                <span className="icon">
                                    <Icon />
                                </span>
                                <span>{item.label}</span>
                            </NavLink>
                        )
                    })}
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
            {writerEnabled ? <div className="pi-agent-resizer" role="separator" aria-label="调整 Pi Agent 区域宽度" aria-orientation="vertical" aria-valuemin={340} aria-valuemax={760} aria-valuenow={agentWidth} tabIndex={0} onPointerDown={resizeAgent} onKeyDown={event => {
                if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return
                event.preventDefault()
                const next = Math.max(340, Math.min(760, agentWidth + (event.key === 'ArrowLeft' ? 20 : -20)))
                setAgentWidth(next); localStorage.setItem('webnovel-writer.agent.width', String(next))
            }}><span /></div> : null}
            {writerEnabled ? <aside className="pi-agent-dock" aria-label="Pi Agent 常驻工作区">
                <header className="pi-agent-dock-header"><div><span>PI AGENT</span><h2>创作助手</h2></div><small>常驻右栏</small></header>
                <AgentPanel compact initialSessionId={new URLSearchParams(location.search).get('session') || ''} />
            </aside> : null}
        </div>
    )
}

export function useDashboardContext() {
    return useOutletContext<any>()
}
