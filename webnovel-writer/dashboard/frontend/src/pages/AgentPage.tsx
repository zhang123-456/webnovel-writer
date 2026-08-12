import WriterPage from './WriterPage.js'
import StyleProfilePanel from '../components/StyleProfilePanel.js'
import { useSearchParams } from 'react-router-dom'

export default function AgentPage() {
    const [searchParams, setSearchParams] = useSearchParams()
    const requestedView = searchParams.get('view')
    const view = ['style', 'create'].includes(requestedView || '') ? requestedView! : 'workbench'

    const switchView = (nextView: 'workbench' | 'style') => {
        const next = new URLSearchParams(searchParams)
        next.set('view', nextView)
        if (nextView === 'workbench') next.delete('session')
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
                <button type="button" className={view === 'workbench' ? 'active' : ''} onClick={() => switchView('workbench')}>写作工作台</button>
                <button type="button" className={view === 'style' ? 'active' : ''} onClick={() => switchView('style')}>当前小说文风档案</button>
            </nav>
            <div hidden={!['workbench', 'create'].includes(view)}>
                <WriterPage embedded initialTab={view === 'create' ? 'new' : 'write'} />
            </div>
            <div hidden={view !== 'style'}>
                <StyleProfilePanel />
            </div>
        </section>
    )
}
