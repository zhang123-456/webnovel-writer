import WriterPage from './WriterPage.js'
import CharactersPage from './CharactersPage.js'
import FilesPage from './FilesPage.js'
import StyleProfilePanel from '../components/StyleProfilePanel.js'
import { useSearchParams } from 'react-router-dom'

export default function AgentPage() {
    const [searchParams, setSearchParams] = useSearchParams()
    const requestedView = searchParams.get('view')
    const workspaceId = searchParams.get('workspace') || 'main'
    const view = ['style', 'characters', 'documents'].includes(requestedView || '') ? requestedView! : 'workbench'

    const switchView = (nextView: 'workbench' | 'style' | 'characters' | 'documents') => {
        const next = new URLSearchParams(searchParams)
        next.set('view', nextView)
        if (nextView === 'workbench') {
            next.delete('file')
            next.delete('restore')
        }
        setSearchParams(next, { replace: true })
    }

    return (
        <section className="writer-page agent-page dashboard-page">
            <header className="page-header">
                <div>
                    <div className="section-label">PI AGENT AUTHOR STUDIO</div>
                    <h2>Pi Agent 创作中心</h2>
                    <p className="muted">左侧专注正文与文风，右侧 Pi Agent 常驻处理讨论、工具调用和人工审批</p>
                </div>
            </header>
            <nav className="agent-center-tabs" aria-label="创作中心视图">
                <button type="button" className={view === 'workbench' ? 'active' : ''} onClick={() => switchView('workbench')}>⌂ 工作台主页</button>
                <button type="button" className={view === 'documents' ? 'active' : ''} onClick={() => switchView('documents')}>文档浏览</button>
                <button type="button" className={view === 'style' ? 'active' : ''} onClick={() => switchView('style')}>当前小说文风档案</button>
                <button type="button" className={view === 'characters' ? 'active' : ''} onClick={() => switchView('characters')}>角色图鉴任务</button>
            </nav>
            <div hidden={view !== 'workbench'}>
                <WriterPage key={workspaceId} embedded initialTab="write" />
            </div>
            <div hidden={view !== 'style'}>
                <StyleProfilePanel />
            </div>
            <div hidden={view !== 'characters'}>
                <CharactersPage />
            </div>
            <div hidden={view !== 'documents'}>
                <FilesPage key={workspaceId} />
            </div>
        </section>
    )
}
