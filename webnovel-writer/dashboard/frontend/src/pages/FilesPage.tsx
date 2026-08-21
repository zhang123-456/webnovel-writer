import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useDashboardContext } from '../App.jsx'
import Badge from '../components/Badge.jsx'
import MarkdownPreview from '../components/MarkdownPreview.jsx'
import { fetchFileContent, fetchFilesTree } from '../api.js'
import { findFirstFilePath } from '../lib/files.js'

function countTreeItems(items) {
    return (items || []).reduce(
        (count, item) => count + (item.type === 'file' ? 1 : countTreeItems(item.children)),
        0,
    )
}

function directoryPaths(items, result = new Set<string>()) {
    for (const item of items || []) {
        const directory = item.type === 'directory' || item.type === 'dir'
        if (!directory) continue
        result.add(String(item.path || item.name))
        directoryPaths(item.children, result)
    }
    return result
}

function readCollapsedPaths(storageKey: string) {
    try {
        const value = JSON.parse(localStorage.getItem(storageKey) || '[]')
        return new Set<string>(Array.isArray(value) ? value.map(String) : [])
    } catch {
        return new Set<string>()
    }
}

function readStringArray(storageKey: string) {
    try {
        const value = JSON.parse(localStorage.getItem(storageKey) || '[]')
        return Array.isArray(value) ? value.map(String).filter(Boolean) : []
    } catch { return [] }
}

function chapterSortNumber(name: string) {
    const value = String(name || '')
    const match = value.match(/第\s*(\d+)\s*章/) || value.match(/(?:^|[^\d])(\d{1,6})(?:[^\d]|$)/)
    return match ? Number(match[1]) : null
}

function sortTreeItems(items, order: 'asc' | 'desc', insideManuscript = false) {
    return [...(items || [])].map(item => ({
        ...item,
        children: Array.isArray(item.children) ? sortTreeItems(item.children, order, insideManuscript || item.name === '正文') : item.children,
    })).sort((left, right) => {
        const leftDirectory = left.type === 'directory' || left.type === 'dir'
        const rightDirectory = right.type === 'directory' || right.type === 'dir'
        if (leftDirectory !== rightDirectory) return leftDirectory ? -1 : 1
        if (insideManuscript) {
            const leftChapter = chapterSortNumber(left.name)
            const rightChapter = chapterSortNumber(right.name)
            if (leftChapter !== null && rightChapter !== null && leftChapter !== rightChapter) return order === 'asc' ? leftChapter - rightChapter : rightChapter - leftChapter
        }
        const result = String(left.name || '').localeCompare(String(right.name || ''), 'zh-CN', { numeric: true })
        return order === 'asc' ? result : -result
    })
}

function FileTreeNode({ item, selectedPath, onSelect, collapsedPaths, onToggle }) {
    const directory = item.type === 'directory' || item.type === 'dir'
    const directoryKey = String(item.path || item.name)
    const open = !collapsedPaths.has(directoryKey)
    if (directory) return <li>
        <button type="button" className={`tree-item tree-dir ${open ? 'open' : ''}`.trim()} onClick={() => onToggle(directoryKey)} aria-expanded={open}>
            <span className="tree-glyph" aria-hidden="true" /><span className="tree-name">{item.name}</span><span aria-hidden="true">{open ? '−' : '+'}</span>
        </button>
        {open && Array.isArray(item.children) ? <ul className="tree-children">{item.children.map(child => <FileTreeNode key={child.path || child.name} item={child} selectedPath={selectedPath} onSelect={onSelect} collapsedPaths={collapsedPaths} onToggle={onToggle} />)}</ul> : null}
    </li>
    return <li><button type="button" title={item.path} className={`tree-item ${selectedPath === item.path ? 'active' : ''}`.trim()} onClick={() => onSelect(item.path)}><span className="tree-glyph file" aria-hidden="true" /><span className="tree-name">{item.name}</span></button></li>
}

export default function FilesPage() {
    const { refreshToken, projectInfo } = useDashboardContext()
    const [searchParams, setSearchParams] = useSearchParams()
    const projectScope = sessionStorage.getItem('webnovel-writer.selected-project-root') || projectInfo?.project_info?.title || 'current-project'
    const treeStateKey = useMemo(() => `webnovel-writer.files.collapsed.${encodeURIComponent(projectScope)}`, [projectScope])
    const tabsStateKey = useMemo(() => `webnovel-writer.files.tabs.${encodeURIComponent(projectScope)}`, [projectScope])
    const sortStateKey = useMemo(() => `webnovel-writer.files.chapter-sort.${encodeURIComponent(projectScope)}`, [projectScope])
    const [tree, setTree] = useState<any>({})
    const [chapterSortOrder, setChapterSortOrder] = useState<'asc' | 'desc'>(() => localStorage.getItem(sortStateKey) === 'desc' ? 'desc' : 'asc')
    const [collapsedPaths, setCollapsedPaths] = useState<Set<string>>(() => readCollapsedPaths(treeStateKey))
    const [openPaths, setOpenPaths] = useState<string[]>(() => readStringArray(tabsStateKey))
    const [selectedPath, setSelectedPath] = useState(null)
    const [displayMode, setDisplayMode] = useState<'source' | 'preview'>('source')
    const [content, setContent] = useState('')
    const [loadingContent, setLoadingContent] = useState(false)
    const [treeLoading, setTreeLoading] = useState(false)
    const [treeUpdatedAt, setTreeUpdatedAt] = useState('')
    const treeLoadSequence = useRef(0)

    useEffect(() => {
        setCollapsedPaths(readCollapsedPaths(treeStateKey))
        setOpenPaths(readStringArray(tabsStateKey))
        setChapterSortOrder(localStorage.getItem(sortStateKey) === 'desc' ? 'desc' : 'asc')
    }, [treeStateKey, tabsStateKey, sortStateKey])

    const loadTree = useCallback(async () => {
        const sequence = ++treeLoadSequence.current
        setTreeLoading(true)
        try {
            const payload = await fetchFilesTree()
            if (sequence !== treeLoadSequence.current) return
            setTree(payload)
            setTreeUpdatedAt(new Date().toLocaleTimeString())
            const initialPath = findFirstFilePath(payload)
            if (initialPath) setSelectedPath(current => current || readStringArray(tabsStateKey)[0] || initialPath)
        } catch {
            // Keep the last successful tree when a temporary request fails.
        } finally {
            if (sequence === treeLoadSequence.current) setTreeLoading(false)
        }
    }, [tabsStateKey])

    useEffect(() => {
        loadTree()
    }, [refreshToken, loadTree])

    useEffect(() => {
        const refreshVisibleTree = () => {
            if (document.visibilityState === 'visible' && searchParams.get('view') === 'documents') loadTree()
        }
        const timer = window.setInterval(refreshVisibleTree, 5000)
        window.addEventListener('focus', refreshVisibleTree)
        window.addEventListener('webnovel-files-changed', refreshVisibleTree)
        document.addEventListener('visibilitychange', refreshVisibleTree)
        return () => {
            window.clearInterval(timer)
            window.removeEventListener('focus', refreshVisibleTree)
            window.removeEventListener('webnovel-files-changed', refreshVisibleTree)
            document.removeEventListener('visibilitychange', refreshVisibleTree)
        }
    }, [searchParams, loadTree])

    useEffect(() => {
        const requestedPath = searchParams.get('path')
        if (requestedPath) {
            setSelectedPath(requestedPath)
            setOpenPaths(current => current.includes(requestedPath) ? current : [...current, requestedPath])
        }
    }, [searchParams])

    useEffect(() => {
        if (!selectedPath) return undefined

        let cancelled = false
        setLoadingContent(true)
        fetchFileContent(selectedPath)
            .then(payload => {
                if (!cancelled) {
                    setContent(payload.content || '')
                }
            })
            .catch(() => {
                if (!cancelled) {
                    setContent('[读取失败]')
                }
            })
            .finally(() => {
                if (!cancelled) {
                    setLoadingContent(false)
                }
            })

        return () => {
            cancelled = true
        }
    }, [selectedPath])

    const totalFiles = useMemo(() => {
        return Object.values(tree).reduce((count, items) => count + countTreeItems(items), 0)
    }, [tree])
    const lineCount = content ? content.split(/\r?\n/).length : 0
    const editable = selectedPath && /\.(?:md|markdown|txt|json|ya?ml)$/i.test(selectedPath) && !selectedPath.split('/').some(part => part.startsWith('.'))
    const markdown = Boolean(selectedPath && /\.(?:md|markdown)$/i.test(selectedPath))
    const rootItems = Array.isArray(tree?.items) ? tree.items : Object.values(tree).flatMap(items => Array.isArray(items) ? items : [])
    const sortedRootItems = useMemo(() => sortTreeItems(rootItems, chapterSortOrder), [rootItems, chapterSortOrder])
    useEffect(() => {
        if (!rootItems.length) return
        const validPaths = directoryPaths(rootItems)
        setCollapsedPaths(current => {
            const next = new Set([...current].filter(path => validPaths.has(path)))
            if (next.size !== current.size) localStorage.setItem(treeStateKey, JSON.stringify([...next]))
            return next.size === current.size ? current : next
        })
    }, [tree, treeStateKey])
    useEffect(() => {
        if (markdown) setDisplayMode('preview')
        else setDisplayMode('source')
    }, [selectedPath, markdown])
    useEffect(() => {
        localStorage.setItem(tabsStateKey, JSON.stringify(openPaths))
    }, [openPaths, tabsStateKey])
    useEffect(() => {
        localStorage.setItem(sortStateKey, chapterSortOrder)
    }, [chapterSortOrder, sortStateKey])
    const toggleDirectory = path => {
        setCollapsedPaths(current => {
            const next = new Set(current)
            if (next.has(path)) next.delete(path)
            else next.add(path)
            localStorage.setItem(treeStateKey, JSON.stringify([...next]))
            return next
        })
    }
    const selectFile = path => {
        setSelectedPath(path)
        setOpenPaths(current => current.includes(path) ? current : [...current, path])
        const next = new URLSearchParams(searchParams)
        next.set('view', 'documents')
        next.set('path', path)
        setSearchParams(next, { replace: true })
    }
    const closeFileTab = path => {
        setOpenPaths(current => {
            const next = current.filter(item => item !== path)
            if (selectedPath === path) {
                const fallback = next[next.length - 1] || ''
                setSelectedPath(fallback)
                const params = new URLSearchParams(searchParams)
                if (fallback) params.set('path', fallback)
                else params.delete('path')
                setSearchParams(params, { replace: true })
            }
            return next
        })
    }

    return (
        <section className="dashboard-page">
            <header className="page-header">
                <h2>文档浏览</h2>
                <Badge tone="blue">{totalFiles} 个文件</Badge>
            </header>

            <div className="content-grid files-layout">
                <aside className="card files-tree-card">
                    <div className="card-header"><div><div className="section-label">PROJECT DOCUMENTS</div><div className="card-title">项目目录</div>{treeUpdatedAt ? <small className="muted">最近同步 {treeUpdatedAt}</small> : null}</div><div className="writer-row"><Badge tone="amber">{totalFiles}</Badge><button type="button" className="page-btn" onClick={() => setChapterSortOrder(current => current === 'asc' ? 'desc' : 'asc')} title="按正文目录中的章节号切换排序">{chapterSortOrder === 'asc' ? '章节正序' : '章节倒序'}</button><button type="button" className="page-btn" disabled={treeLoading} onClick={loadTree}>{treeLoading ? '同步中…' : '刷新目录'}</button></div></div>
                    {sortedRootItems.length ? <ul className="file-tree">{sortedRootItems.map(item => <FileTreeNode key={item.path || item.name} item={item} selectedPath={selectedPath} onSelect={selectFile} collapsedPaths={collapsedPaths} onToggle={toggleDirectory} />)}</ul> : <div className="empty-state"><p>暂无可浏览文件</p></div>}
                </aside>
                <article className="card files-preview-card">
                    <div className="card-header">
                        <div>
                            <div className="section-label">FILE PREVIEW</div>
                            <div className="card-title">内容预览</div>
                        </div>
                        {selectedPath ? (
                            <div className="header-badges">
                                <Badge tone="amber">{lineCount} 行</Badge>
                                <Badge tone="green">{content.length} 字符</Badge>
                                {markdown ? <div className="file-view-toggle" role="group" aria-label="预览模式"><button type="button" className={displayMode === 'source' ? 'active' : ''} onClick={() => setDisplayMode('source')}>源码</button><button type="button" className={displayMode === 'preview' ? 'active' : ''} onClick={() => setDisplayMode('preview')}>Markdown</button></div> : null}
                                {editable ? <Link className="page-btn file-edit-link" to={`/agent?view=workbench${searchParams.get('workspace') ? `&workspace=${encodeURIComponent(searchParams.get('workspace')!)}` : ''}&file=${encodeURIComponent(selectedPath)}`}>到工作台编辑与讨论</Link> : null}
                            </div>
                        ) : null}
                    </div>

                    {openPaths.length ? <div className="file-tabs" role="tablist">{openPaths.map(path => <div className={`file-tab ${selectedPath === path ? 'active' : ''}`.trim()} role="presentation" key={path}><button type="button" role="tab" aria-selected={selectedPath === path} onClick={() => selectFile(path)} title={path}>{path.split('/').pop()}</button><button type="button" aria-label={`关闭 ${path}`} onClick={() => closeFileTab(path)}>×</button></div>)}</div> : null}

                    {selectedPath ? (
                        <>
                            <div className="selected-path">{selectedPath}</div>
                            {loadingContent ? <pre className="file-preview loading">读取中…</pre> : markdown && displayMode === 'preview' ? <MarkdownPreview content={content} /> : <pre className="file-preview">{content}</pre>}
                        </>
                    ) : (
                        <div className="empty-state">
                            <p>选择左侧文件以预览内容</p>
                        </div>
                    )}
                </article>
            </div>
        </section>
    )
}
