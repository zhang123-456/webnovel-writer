import { useEffect, useMemo, useState } from 'react'
import { fetchAgentPlugins, fetchAgentResources, manageAgentPlugin, reloadAgentResources, setAgentSkillEnabled } from '../api.js'

const kindLabels: Record<string, string> = { skills: '技能', prompt_templates: '提示模板', themes: '主题', plugins: '插件包' }

export default function AgentResourceConfig({ open, onClose, sessionId = '', onReloaded }) {
    const [tab, setTab] = useState('skills')
    const [resources, setResources] = useState<any>({ skills: [], prompt_templates: [], themes: [], diagnostics: [] })
    const [plugins, setPlugins] = useState<any>({ packages: [], totals: {}, diagnostics: [] })
    const [pluginSource, setPluginSource] = useState('')
    const [pluginScope, setPluginScope] = useState<'global' | 'project'>('global')
    const [busy, setBusy] = useState(false)
    const [message, setMessage] = useState('')
    const [error, setError] = useState('')

    const refresh = async () => {
        const [resourceValue, pluginValue] = await Promise.all([fetchAgentResources(), fetchAgentPlugins()])
        setResources(resourceValue); setPlugins(pluginValue)
    }
    useEffect(() => { if (open) refresh().catch(err => setError(err.message)) }, [open])
    const items = useMemo(() => resources?.[tab] || [], [resources, tab])
    if (!open) return null

    const afterMutation = async text => { await refresh(); setMessage(text); onReloaded?.() }
    const toggle = async item => {
        setBusy(true); setError(''); setMessage('')
        try { await setAgentSkillEnabled(item.file_path, !item.enabled); await afterMutation(`${item.enabled ? '已停用' : '已启用'}技能：${item.name}`) }
        catch (err) { setError(err.message) } finally { setBusy(false) }
    }
    const reload = async () => {
        setBusy(true); setError(''); setMessage('')
        try {
            const result = await reloadAgentResources(sessionId)
            await afterMutation(`已重新加载 ${result.reloaded} 个活跃会话的 Pi 资源`)
        } catch (err) { setError(err.message) } finally { setBusy(false) }
    }
    const managePlugin = async (action: string, source = pluginSource, scope = pluginScope) => {
        setBusy(true); setError(''); setMessage('')
        try {
            await manageAgentPlugin({ action, source: source.trim(), scope })
            if (action === 'install') setPluginSource('')
            await afterMutation(`插件${{ install: '安装', remove: '移除', update: '更新', disable: '停用', enable: '启用' }[action] || action}完成`)
        } catch (err) { setError(err.message) } finally { setBusy(false) }
    }

    return <div className="agent-provider-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget && !busy) onClose() }}>
        <section className="writer-panel agent-provider-dialog agent-resource-dialog" role="dialog" aria-modal="true" aria-label="Pi 资源管理">
            <header>
                <div><h3>Pi 资源</h3><small>Skills、Prompt Templates、Themes 与插件包使用 Pi 的发现/安装规则。Writer 仍会禁用扩展代码和原始主机工具，避免绕过故事提交链路。</small></div>
                <div className="writer-row"><button type="button" disabled={busy} onClick={reload}>重新加载资源</button><button type="button" disabled={busy} onClick={onClose}>关闭</button></div>
            </header>
            <div className="agent-resource-tabs" role="tablist">{Object.entries(kindLabels).map(([key, label]) => <button type="button" role="tab" aria-selected={tab === key} className={tab === key ? 'selected' : ''} key={key} onClick={() => setTab(key)}>{label} · {key === 'plugins' ? (plugins.packages || []).length : (resources?.[key] || []).length}</button>)}</div>
            {[...(resources.diagnostics || []), ...(plugins.diagnostics || [])].length ? <div className="writer-notice error">{[...(resources.diagnostics || []), ...(plugins.diagnostics || [])].map((item, index) => <div key={index}>{item.message}{item.path ? ` · ${item.path}` : ''}</div>)}</div> : null}
            {message ? <div className="writer-notice">{message}</div> : null}
            {error ? <div className="writer-notice error">{error}</div> : null}
            {tab === 'plugins' ? <div className="agent-plugin-manager">
                <div className="agent-plugin-install"><input value={pluginSource} onChange={event => setPluginSource(event.target.value)} placeholder="npm 包、Git 地址或本地包路径" /><select value={pluginScope} onChange={event => setPluginScope(event.target.value as 'global' | 'project')}><option value="global">全局</option><option value="project">项目</option></select><button type="button" className="primary" disabled={busy || !pluginSource.trim()} onClick={() => managePlugin('install')}>安装</button><button type="button" disabled={busy} onClick={() => managePlugin('update', '', 'global')}>全部更新</button></div>
                <div className="agent-resource-list">
                    {!(plugins.packages || []).length ? <p className="muted">当前没有配置插件包。安装后可在 Pi 中提供技能、提示模板、主题或扩展；Writer 会话不会执行扩展代码。</p> : plugins.packages.map(item => <article className="agent-resource-card" key={`${item.scope}:${item.source}`}>
                        <div><strong>{item.package_name || item.source}</strong><small>{item.scope === 'project' ? '项目' : '全局'} · {item.version || '未安装'} · {item.status}</small></div>
                        <small>{item.source}{item.installed_path ? ` · ${item.installed_path}` : ''}</small>
                        <small>资源：扩展 {item.counts?.extensions || 0} · 技能 {item.counts?.skills || 0} · 提示 {item.counts?.prompts || 0} · 主题 {item.counts?.themes || 0}</small>
                        <div className="writer-row"><button type="button" disabled={busy} onClick={() => managePlugin('update', item.source, item.scope)}>更新</button><button type="button" disabled={busy} onClick={() => managePlugin(item.disabled ? 'enable' : 'disable', item.source, item.scope)}>{item.disabled ? '启用' : '停用'}</button><button type="button" disabled={busy} onClick={() => { if (window.confirm(`确定移除插件 ${item.source} 吗？`)) void managePlugin('remove', item.source, item.scope) }}>移除</button></div>
                    </article>)}
                </div>
            </div> : <div className="agent-resource-list">
                {!items.length ? <p className="muted">当前没有发现{kindLabels[tab]}。全局资源位于 Pi Agent 目录，项目资源位于当前小说项目的 .pi / .agents 目录。</p> : items.map(item => <article className="agent-resource-card" key={`${tab}:${item.file_path || item.name}`}>
                    <div><strong>{item.name || item.file_path}</strong><small>{[item.scope, item.source, item.file_path].filter(Boolean).join(' · ')}</small></div>
                    {item.description ? <p>{item.description}</p> : null}
                    {item.argument_hint ? <small>参数：{item.argument_hint}</small> : null}
                    {tab === 'skills' ? <button type="button" disabled={busy} onClick={() => toggle(item)}>{item.enabled ? '停用' : '启用'}</button> : null}
                </article>)}
            </div>}
        </section>
    </div>
}
