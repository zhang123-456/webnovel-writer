import { useCallback, useEffect, useState } from 'react'
import { activateNovelProject, fetchNovelProjects, fetchTrashedNovelProjects, moveNovelProjectToTrash, purgeTrashedNovelProject, restoreTrashedNovelProject } from '../api.js'
import AgentPanel from '../components/AgentPanel.js'
import AgentProviderConfig from '../components/AgentProviderConfig.js'
import WriterPage from './WriterPage.js'

const SELECTED_PROJECT_KEY = 'webnovel-writer.selected-project-root'

export default function ProjectSelectionPage() {
    const [projects, setProjects] = useState<any[]>([])
    const [trashedProjects, setTrashedProjects] = useState<any[]>([])
    const [loading, setLoading] = useState(true)
    const [switching, setSwitching] = useState('')
    const [actionId, setActionId] = useState('')
    const [agentSessionId, setAgentSessionId] = useState('')
    const [providerConfigOpen, setProviderConfigOpen] = useState(false)
    const [view, setView] = useState<'library' | 'create' | 'trash'>('library')
    const [error, setError] = useState('')

    const load = useCallback(() => Promise.all([fetchNovelProjects(), fetchTrashedNovelProjects()])
        .then(([available, trashed]) => { setProjects(available); setTrashedProjects(trashed) })
        .catch(reason => setError(reason.message))
        .finally(() => setLoading(false)), [])
    useEffect(() => {
        load()
        const timer = window.setInterval(load, 3000)
        return () => window.clearInterval(timer)
    }, [load])

    const waitForProject = async (projectRoot: string) => {
        const deadline = Date.now() + 30_000
        let lastError = ''
        while (Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 700))
            try {
                const response = await fetch('/api/health', { cache: 'no-store' })
                if (!response.ok) continue
                const health = await response.json()
                if (health.project_root === projectRoot) return
            } catch (reason) { lastError = reason instanceof Error ? reason.message : String(reason) }
        }
        throw new Error(`服务切换超时${lastError ? `：${lastError}` : ''}`)
    }

    const enterProject = async (project: any) => {
        setSwitching(project.project_root); setError('')
        try {
            const result = await activateNovelProject(project.project_root)
            if (!result.switching) {
                sessionStorage.setItem(SELECTED_PROJECT_KEY, project.project_root)
                window.location.assign('/agent?view=workbench')
                return
            }
            await waitForProject(project.project_root)
            sessionStorage.setItem(SELECTED_PROJECT_KEY, project.project_root)
            window.location.assign('/agent?view=workbench')
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : String(reason))
            setSwitching('')
        }
    }

    const deleteProject = async (project: any) => {
        const fallback = project.active ? projects.find(item => !item.active) : null
        if (project.active && !fallback) {
            window.alert('当前只有这一部小说，服务没有可切换的项目。请先新建或导入另一部小说，再删除当前小说。')
            return
        }
        const switchNotice = project.active ? `\n\n删除前会自动把服务切换到《${fallback.title}》，无需手动操作。` : ''
        if (!window.confirm(`确认将《${project.title}》移入小说回收站？\n\n系统会完整保留项目目录作为备份，可在回收站恢复。${switchNotice}`)) return
        setActionId(project.project_root); setError('')
        try {
            if (project.active) {
                const switched = await activateNovelProject(fallback.project_root)
                if (switched.switching) await waitForProject(fallback.project_root)
                sessionStorage.removeItem(SELECTED_PROJECT_KEY)
            }
            await moveNovelProjectToTrash(project.project_root)
            await load()
            setError('')
        }
        catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
        finally { setActionId('') }
    }

    const restoreProject = async (project: any) => {
        setActionId(project.id); setError('')
        try { await restoreTrashedNovelProject(project.id); await load() }
        catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
        finally { setActionId('') }
    }

    const purgeProject = async (project: any) => {
        const confirmation = window.prompt(`此操作会永久删除小说备份，无法恢复。\n请输入完整小说名称确认：\n${project.title}`)
        if (confirmation === null) return
        setActionId(project.id); setError('')
        try { await purgeTrashedNovelProject(project.id, confirmation); await load() }
        catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
        finally { setActionId('') }
    }

    return <main className="project-library-page">
        <AgentProviderConfig open={providerConfigOpen} onClose={() => setProviderConfigOpen(false)} onChanged={() => {}} />
        <header className="project-library-header">
            <div><div className="section-label">PIXEL WRITER HUB</div><h1>选择一本小说开始创作</h1><p>进入工作台前先确定当前小说。新建和导入只在这个页面进行。</p></div>
            <div className="project-library-header-actions">
                <button type="button" className="secondary project-provider-login" onClick={() => setProviderConfigOpen(true)}>Provider 登录</button>
                {view !== 'library' ? <button type="button" className="secondary" onClick={() => setView('library')}>← 返回小说列表</button> : null}
                {view === 'library' ? <button type="button" className="secondary project-trash-open" onClick={() => setView('trash')}>小说回收站 <span>{trashedProjects.length}</span></button> : null}
                {view === 'library' ? <button type="button" className="primary" onClick={() => setView('create')}>＋ 新建或导入小说</button> : null}
            </div>
        </header>
        {error && <div className="notice error">{error}</div>}
        {view === 'library' ? <section className="project-library-grid">
            {loading && <div className="project-library-empty">正在读取小说列表…</div>}
            {!loading && !projects.length && <div className="project-library-empty"><strong>还没有可用小说</strong><span>请点击“新建或导入小说”。</span></div>}
            {projects.map(project => <article className={`project-library-card ${project.active ? 'active' : ''}`} key={project.project_root}>
                <div><span className="writer-mode-badge">{project.active ? '当前运行项目' : '可进入'}</span><h2>{project.title}</h2><p>第 {project.current_chapter || 0} 章 · {Number(project.total_words || 0).toLocaleString()} 字</p><small>{project.project_root}</small></div>
                <div className="project-card-actions">
                    <button type="button" className="project-enter-button" disabled={Boolean(switching) || Boolean(actionId)} onClick={() => enterProject(project)}>
                        <span>{switching === project.project_root ? '正在进入…' : '进入小说'}</span>
                        <span className="project-enter-arrow" aria-hidden="true">→</span>
                    </button>
                    <button type="button" className="project-delete-button" disabled={Boolean(switching) || Boolean(actionId)} onClick={() => deleteProject(project)}>{actionId === project.project_root ? '正在备份…' : '删除'}</button>
                </div>
            </article>)}
        </section> : null}
        {view === 'trash' ? <section className="project-library-grid">
            {!trashedProjects.length ? <div className="project-library-empty"><strong>小说回收站为空</strong><span>从书架删除的小说会完整备份到这里。</span></div> : null}
            {trashedProjects.map(project => <article className="project-library-card project-trash-card" key={project.id}>
                <div><span className="writer-mode-badge">已完整备份</span><h2>{project.title}</h2><p>第 {project.current_chapter || 0} 章 · {Number(project.total_words || 0).toLocaleString()} 字</p><small>删除时间：{new Date(project.trashed_at).toLocaleString()}</small><small>原位置：{project.original_root}</small></div>
                <div className="project-card-actions">
                    <button type="button" className="project-restore-button" disabled={Boolean(actionId)} onClick={() => restoreProject(project)}>{actionId === project.id ? '正在处理…' : '恢复小说'}</button>
                    <button type="button" className="project-purge-button" disabled={Boolean(actionId)} onClick={() => purgeProject(project)}>永久删除</button>
                </div>
            </article>)}
        </section> : null}
        {view === 'create' ? <section className="project-library-create project-library-create-with-agent">
            <div className="project-library-create-main"><WriterPage embedded initialTab="new" selectionOnly onAgentSessionChange={setAgentSessionId} /></div>
            <aside className="pi-agent-dock project-library-agent" aria-label="项目导入 Agent">
                <header className="pi-agent-dock-header project-library-agent-header"><div><span>PI AGENT</span><h2>项目检查助手</h2></div><small>实时会话</small></header>
                <AgentPanel compact workspaceId="project-import" initialSessionId={agentSessionId} />
            </aside>
        </section> : null}
    </main>
}

export { SELECTED_PROJECT_KEY }
