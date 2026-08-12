import { useEffect, useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useDashboardContext } from '../App.jsx'
import Badge from '../components/Badge.jsx'
import { fetchFileContent, fetchFilesTree } from '../api.js'
import { findFirstFilePath } from '../lib/files.js'

function countTreeItems(items) {
    return (items || []).reduce(
        (count, item) => count + (item.type === 'file' ? 1 : countTreeItems(item.children)),
        0,
    )
}

export default function FilesPage() {
    const { refreshToken } = useDashboardContext()
    const [searchParams] = useSearchParams()
    const [tree, setTree] = useState({})
    const [selectedPath, setSelectedPath] = useState(null)
    const [content, setContent] = useState('')
    const [loadingContent, setLoadingContent] = useState(false)

    useEffect(() => {
        let cancelled = false
        fetchFilesTree()
            .then(payload => {
                if (!cancelled) {
                    setTree(payload)
                    const initialPath = findFirstFilePath(payload)
                    if (initialPath) {
                        setSelectedPath(current => current || initialPath)
                    }
                }
            })
            .catch(() => {
                if (!cancelled) {
                    setTree({})
                }
            })

        return () => {
            cancelled = true
        }
    }, [refreshToken])

    useEffect(() => {
        const requestedPath = searchParams.get('path')
        if (requestedPath) setSelectedPath(requestedPath)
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

    return (
        <section className="dashboard-page">
            <header className="page-header">
                <h2>文档浏览</h2>
                <Badge tone="blue">{totalFiles} 个文件</Badge>
            </header>

            <div className="content-grid files-layout files-preview-only">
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
                                {editable ? <Link className="page-btn file-edit-link" to={`/agent?view=workbench&file=${encodeURIComponent(selectedPath)}`}>到工作台编辑与讨论</Link> : null}
                            </div>
                        ) : null}
                    </div>

                    {selectedPath ? (
                        <>
                            <div className="selected-path">{selectedPath}</div>
                            <pre className={`file-preview ${loadingContent ? 'loading' : ''}`.trim()}>
                                {loadingContent ? '读取中…' : content}
                            </pre>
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
