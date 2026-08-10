import { startTransition, useCallback, useEffect, useState } from 'react'
import { NavLink, Outlet, useLocation, useNavigate, useOutletContext } from 'react-router-dom'
import { fetchFilesTree, fetchProjectInfo, fetchWriterCapabilities, subscribeSSE } from './api.js'
import WriterConsole from './components/WriterConsole.jsx'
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
    { to: '/writer', label: '创作工作台', icon: SlidersIcon, writerOnly: true },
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
    const [projectInfo, setProjectInfo] = useState(null)
    const [refreshToken, setRefreshToken] = useState(0)
    const [connected, setConnected] = useState(false)
    const [writerEnabled, setWriterEnabled] = useState(false)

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

    return (
        <div className="app-layout">
            <aside className="sidebar">
                <div className="sidebar-header">
                    <h1>PIXEL WRITER HUB</h1>
                    <div className="subtitle" title={title}>{title}</div>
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

            <main className={`main-content ${writerEnabled ? 'writer-console-enabled' : ''}`.trim()}>
                <div className="main-route-content">
                    <Outlet context={{ projectInfo, refreshToken, connected, reloadProjectInfo: loadProjectInfo }} />
                </div>
                {writerEnabled ? <WriterConsole /> : null}
            </main>
        </div>
    )
}

export function useDashboardContext() {
    return useOutletContext()
}
