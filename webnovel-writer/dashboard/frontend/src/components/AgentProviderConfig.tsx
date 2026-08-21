import { useEffect, useMemo, useRef, useState } from 'react'
import { discoverAgentModels, fetchAgentModelSettings, fetchAgentModels, fetchAgentModelsConfig, fetchAgentProviders, logoutAgentProvider, openAgentProviderOAuth, saveAgentModelSettings, saveAgentModelsConfig, saveAgentProviderApiKey, searchAgentModelCatalog, submitAgentProviderOAuthInput, testAgentModelConfig } from '../api.js'

export default function AgentProviderConfig({ open, onClose, onChanged }) {
    const [providers, setProviders] = useState<any[]>([])
    const [selectedId, setSelectedId] = useState('')
    const [apiKey, setApiKey] = useState('')
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    const [oauth, setOauth] = useState<any>(null)
    const [customOpen, setCustomOpen] = useState<'credentials' | 'custom' | 'scope'>('credentials')
    const closeOauthRef = useRef<null | (() => void)>(null)

    const refresh = async () => {
        const value = await fetchAgentProviders()
        setProviders(value)
        setSelectedId(current => value.some(item => item.id === current) ? current : value[0]?.id || '')
    }
    const stopOauth = () => { closeOauthRef.current?.(); closeOauthRef.current = null; setOauth(null); setBusy(false) }
    useEffect(() => { if (open) refresh().catch(err => setError(err.message)); else stopOauth() }, [open])
    useEffect(() => () => closeOauthRef.current?.(), [])
    const selected = useMemo(() => providers.find(item => item.id === selectedId), [providers, selectedId])
    const companionOauthProvider = useMemo(() => selected?.id === 'openai' ? providers.find(item => item.id === 'openai-codex' && item.supports_oauth) : null, [providers, selected?.id])
    const oauthProvider = selected?.supports_oauth ? selected : companionOauthProvider
    if (!open) return null

    const syncModels = async () => { await Promise.all([refresh(), fetchAgentModels().then(onChanged)]) }
    const save = async () => {
        if (!selected || !apiKey.trim()) return
        setBusy(true); setError('')
        try { await saveAgentProviderApiKey(selected.id, apiKey.trim()); setApiKey(''); await syncModels() }
        catch (err) { setError(err.message) } finally { setBusy(false) }
    }
    const startOauth = async () => {
        if (!oauthProvider) return
        const providerId = oauthProvider.id
        stopOauth(); setBusy(true); setError(''); setOauth({ type: 'progress', providerId, message: '正在启动 OAuth 登录…' })
        try {
            closeOauthRef.current = await openAgentProviderOAuth(providerId, async event => {
                setOauth({ ...event, providerId })
                // OAuth 会话仍在进行不等于界面正在提交。当 Provider 等待作者
                // 选择登录方式或输入认证信息时，必须重新启用交互控件。
                if (['auth', 'device_code', 'prompt_request', 'select_request'].includes(event.type)) setBusy(false)
                else if (event.type === 'progress') setBusy(true)
                if (event.type === 'auth' && event.url) window.open(event.url, '_blank', 'noopener,noreferrer')
                if (event.type === 'success') { stopOauth(); await syncModels() }
                if (event.type === 'error' || event.type === 'cancelled') { closeOauthRef.current?.(); closeOauthRef.current = null; setBusy(false); if (event.type === 'error') setError(event.message || 'OAuth 登录失败') }
            }, () => { setError('OAuth 事件连接已断开'); stopOauth() })
        } catch (err) { setError(err.message); stopOauth() }
    }
    const submitOauth = async (value: string) => {
        const providerId = oauth?.providerId || oauthProvider?.id
        if (!providerId || !oauth?.token || !value.trim()) return
        setBusy(true); setError('')
        try { await submitAgentProviderOAuthInput(providerId, oauth.token, value.trim()); setOauth({ type: 'progress', providerId, message: '已提交，正在验证…' }) }
        catch (err) { setError(err.message); setBusy(false) }
    }
    const logout = async (provider = selected) => {
        if (!provider || !window.confirm(`确定移除 ${provider.name} 的已保存凭据吗？\n\n之后使用该 Provider 的新请求将无法运行，直到重新登录。`)) return
        setBusy(true); setError('')
        try { await logoutAgentProvider(provider.id); await syncModels() }
        catch (err) { setError(err.message) } finally { setBusy(false) }
    }
    const selectProvider = id => { stopOauth(); setSelectedId(id); setApiKey(''); setError('') }
    const credentialLabel = selected?.credential_type === 'oauth' ? 'OAuth' : selected?.credential_type === 'api_key' ? 'API Key' : selected?.source || '环境或外部配置'

    return <div className="agent-provider-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget && !busy) onClose() }}>
        <section className="writer-panel agent-provider-dialog" role="dialog" aria-modal="true" aria-label="模型提供商凭据">
            <header><div><h3>模型与提供商</h3><small>凭据由 Pi AuthStorage 保存；自定义 Provider 写入 Pi models.json。</small></div><div className="writer-row"><button type="button" disabled={busy} onClick={() => setCustomOpen('credentials')}>凭据</button><button type="button" disabled={busy} onClick={() => setCustomOpen('custom')}>自定义 Provider</button><button type="button" disabled={busy} onClick={() => setCustomOpen('scope')}>模型范围</button><button type="button" disabled={busy} onClick={onClose}>关闭</button></div></header>
            {customOpen === 'custom' ? <CustomModelsConfig onChanged={onChanged} /> : customOpen === 'scope' ? <ModelScopeConfig onChanged={onChanged} /> :
            <div className="agent-provider-layout">
                <nav aria-label="Provider 列表">{providers.map(provider => <button type="button" className={provider.id === selectedId ? 'selected' : ''} key={provider.id} onClick={() => selectProvider(provider.id)}><span>{provider.name}</span><small>{provider.configured ? `已配置 · ${provider.credential_type === 'oauth' ? 'OAuth' : provider.credential_type === 'api_key' ? 'API Key' : provider.source || '外部来源'}` : '未配置'} · {provider.model_count} 模型</small></button>)}</nav>
                <main>{selected ? <>
                    <div className="agent-provider-status"><strong>{selected.name}</strong><span className={selected.configured ? 'configured' : ''}>{selected.configured ? `已配置 · ${credentialLabel}` : '未配置'}</span></div>
                    <small>Provider ID：{selected.id} · API Key：{selected.supports_api_key ? '支持' : '不支持'} · OAuth：{oauthProvider ? `支持${oauthProvider.oauth_name ? `（${oauthProvider.oauth_name}）` : ''}${companionOauthProvider ? ' · 认证后使用 openai-codex 模型' : ''}` : '不支持'}</small>
                    {selected.supports_api_key ? <label className="writer-field"><span>{selected.configured ? '保存 API Key（会替换当前凭据）' : 'API Key'}</span><input type="password" autoComplete="new-password" value={apiKey} onChange={event => setApiKey(event.target.value)} placeholder="密钥不会回显" /></label> : null}
                    {oauthProvider ? <div className="agent-oauth-box">{companionOauthProvider ? <div className="writer-notice"><strong>ChatGPT OAuth 使用独立 Provider</strong><p>登录凭据会保存到 <code>openai-codex</code>，可使用 ChatGPT Plus/Pro 的 Codex 模型；普通 <code>openai</code> API 模型仍需要 API Key。</p></div> : null}<div className="writer-row"><button type="button" disabled={busy} onClick={startOauth}>{oauthProvider.credential_type === 'oauth' ? '重新进行 ChatGPT OAuth 登录' : '使用 ChatGPT OAuth 登录'}</button>{companionOauthProvider?.configured ? <button type="button" disabled={busy} onClick={() => logout(companionOauthProvider)}>移除 ChatGPT OAuth</button> : null}</div>{oauth ? <OAuthStep oauth={oauth} busy={busy} onSubmit={submitOauth} /> : null}</div> : null}
                    {!selected.supports_api_key && !selected.supports_oauth ? <div className="writer-notice">该 Provider 使用环境变量、配置文件或其他外部认证来源，无法在此交互登录。</div> : null}
                    {error ? <div className="writer-notice error">{error}</div> : null}
                    <div className="writer-row">{selected.supports_api_key ? <button className="primary" type="button" disabled={busy || !apiKey.trim()} onClick={save}>{busy && !oauth ? '处理中…' : selected.configured ? '保存并替换凭据' : '保存 API Key'}</button> : null}{selected.configured ? <button type="button" disabled={busy} onClick={() => logout()}>移除凭据</button> : null}</div>
                </> : <p className="muted">没有可用的模型提供商。</p>}</main>
            </div>}
        </section>
    </div>
}

function ModelScopeConfig({ onChanged }) {
    const [settings, setSettings] = useState<any>({ enabled_models: [], default_provider: '', default_model: '', default_thinking_level: 'medium', visible_models: [], warnings: [] })
    const [models, setModels] = useState<any[]>([])
    const [patterns, setPatterns] = useState('')
    const [busy, setBusy] = useState(false)
    const [message, setMessage] = useState('')
    useEffect(() => { Promise.all([fetchAgentModelSettings(), fetchAgentModels()]).then(([value, available]) => { setSettings(value); setModels(available); setPatterns((value.enabled_models || []).join('\n')) }).catch(err => setMessage(err.message)) }, [])
    const save = async () => { setBusy(true); setMessage(''); try { const payload = { enabled_models: patterns.split('\n').map(item => item.trim()).filter(Boolean), default_provider: settings.default_provider, default_model: settings.default_model, default_thinking_level: settings.default_thinking_level }; await saveAgentModelSettings(payload); const [next, available] = await Promise.all([fetchAgentModelSettings(), fetchAgentModels()]); setSettings(next); setModels(available); onChanged(available); setMessage('模型范围和默认值已保存') } catch (err) { setMessage(err.message) } finally { setBusy(false) } }
    const key = `${settings.default_provider}/${settings.default_model}`
    return <div className="agent-scope-config"><label className="writer-field"><span>enabledModels 范围（每行一个，支持 glob、模糊匹配和 :thinkingLevel）</span><textarea rows={7} value={patterns} onChange={event => setPatterns(event.target.value)} placeholder={'anthropic/*:high\nopenai-codex/gpt-5*\nmy-gateway/writer'} /></label><small>空列表表示显示全部模型。无法匹配的模式会产生警告，但不会让模型选择器变空。</small><div className="writer-grid two"><label className="writer-field"><span>默认模型</span><select value={key} onChange={event => { const [provider, ...parts] = event.target.value.split('/'); setSettings({ ...settings, default_provider: provider, default_model: parts.join('/') }) }}>{models.map(model => <option key={`${model.provider}/${model.model_id}`} value={`${model.provider}/${model.model_id}`}>{model.name} · {model.provider}</option>)}</select></label><label className="writer-field"><span>默认思考等级</span><select value={settings.default_thinking_level || 'medium'} onChange={event => setSettings({ ...settings, default_thinking_level: event.target.value })}>{['off','minimal','low','medium','high','xhigh','max'].map(level => <option key={level}>{level}</option>)}</select></label></div>{settings.warnings?.length ? <div className="writer-notice error">{settings.warnings.map((warning, index) => <div key={index}>{warning}</div>)}</div> : null}<div className="writer-notice">当前范围解析出 {settings.visible_models?.length || models.length} 个模型。</div>{message ? <div className="writer-notice">{message}</div> : null}<button className="primary" type="button" disabled={busy} onClick={save}>{busy ? '保存中…' : '保存模型范围'}</button></div>
}

function CustomModelsConfig({ onChanged }) {
    const [config, setConfig] = useState<any>({ providers: {} })
    const [providerName, setProviderName] = useState('custom')
    const [provider, setProvider] = useState<any>({ name: 'Custom Provider', baseUrl: '', api: 'openai-completions', models: [] })
    const [busy, setBusy] = useState(false)
    const [message, setMessage] = useState('')
    const [catalogQuery, setCatalogQuery] = useState('')
    useEffect(() => { fetchAgentModelsConfig().then(value => setConfig(value.config || { providers: {} })).catch(err => setMessage(err.message)) }, [])
    const loadProvider = name => { setProviderName(name); setProvider(structuredClone(config.providers?.[name] || { name, baseUrl: '', api: 'openai-completions', models: [] })); setMessage('') }
    const updateModel = (index, key, value) => setProvider(current => ({ ...current, models: (current.models || []).map((model, position) => position === index ? { ...model, [key]: value } : model) }))
    const discover = async () => { setBusy(true); setMessage(''); try { const result = await discoverAgentModels(providerName, provider); setProvider(current => ({ ...current, models: result.models.map(model => ({ id: model.id, name: model.name, reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192 })) })); setMessage(`已从 ${result.endpoint} 发现 ${result.models.length} 个模型`) } catch (err) { setMessage(err.message) } finally { setBusy(false) } }
    const applyCatalog = async () => { setBusy(true); setMessage(''); try { const result = await searchAgentModelCatalog(catalogQuery || provider.models?.[0]?.id || '', providerName, provider.baseUrl || ''); const item = result.models?.[0]; if (!item) throw new Error('models.dev 没有匹配结果'); const model = { id: item.id, name: item.name, reasoning: item.reasoning, input: item.input || ['text'], contextWindow: item.context_window || 128000, maxTokens: item.max_tokens || 8192, cost: item.cost || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }; setProvider(current => ({ ...current, models: [...(current.models || []), model] })); setMessage(`已从 models.dev 填充 ${item.provider_name}/${item.id}`) } catch (err) { setMessage(err.message) } finally { setBusy(false) } }
    const test = async index => { setBusy(true); setMessage(''); try { const result = await testAgentModelConfig(providerName, provider, provider.models[index]); setMessage(result.ok ? `连接成功，耗时 ${result.latencyMs}ms，响应：${result.responseText || 'OK'}` : `连接失败：${result.error}`) } catch (err) { setMessage(err.message) } finally { setBusy(false) } }
    const save = async () => {
        const name = providerName.trim()
        if (!name || !provider.baseUrl?.trim()) { setMessage('Provider ID 和 Base URL 不能为空'); return }
        setBusy(true); setMessage('')
        try { const next = { ...config, providers: { ...(config.providers || {}), [name]: provider } }; await saveAgentModelsConfig(next); setConfig(next); setMessage('models.json 已保存并重新加载'); onChanged(await fetchAgentModels()) } catch (err) { setMessage(err.message) } finally { setBusy(false) }
    }
    const remove = async name => { if (!window.confirm(`删除自定义 Provider ${name}？`)) return; const providers = { ...(config.providers || {}) }; delete providers[name]; const next = { ...config, providers }; setBusy(true); try { await saveAgentModelsConfig(next); setConfig(next); loadProvider('custom'); onChanged(await fetchAgentModels()) } catch (err) { setMessage(err.message) } finally { setBusy(false) } }
    return <div className="agent-model-config">
        <aside><strong>models.json Providers</strong>{Object.keys(config.providers || {}).map(name => <div className="writer-row" key={name}><button type="button" className={name === providerName ? 'selected' : ''} onClick={() => loadProvider(name)}>{name}</button><button type="button" disabled={busy} onClick={() => remove(name)}>×</button></div>)}<button type="button" onClick={() => loadProvider('custom')}>＋ 新 Provider</button></aside>
        <main><div className="writer-grid two"><label className="writer-field"><span>Provider ID</span><input value={providerName} onChange={event => setProviderName(event.target.value)} /></label><label className="writer-field"><span>显示名称</span><input value={provider.name || ''} onChange={event => setProvider({ ...provider, name: event.target.value })} /></label></div><label className="writer-field"><span>Base URL</span><input value={provider.baseUrl || ''} placeholder="https://api.example.com/v1" onChange={event => setProvider({ ...provider, baseUrl: event.target.value })} /></label><label className="writer-field"><span>API 协议</span><select value={provider.api || 'openai-completions'} onChange={event => setProvider({ ...provider, api: event.target.value })}><option value="openai-completions">OpenAI Completions</option><option value="openai-responses">OpenAI Responses</option><option value="anthropic-messages">Anthropic Messages</option><option value="google-generative-ai">Google Generative AI</option></select></label><div className="writer-row"><button type="button" disabled={busy || !provider.baseUrl} onClick={discover}>发现上游模型</button><input value={catalogQuery} onChange={event => setCatalogQuery(event.target.value)} placeholder="models.dev 模型名称" /><button type="button" disabled={busy} onClick={applyCatalog}>目录预设</button><button type="button" onClick={() => setProvider(current => ({ ...current, models: [...(current.models || []), { id: '', name: '', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192 }] }))}>＋ 手动模型</button></div>
        <div className="agent-custom-models">{(provider.models || []).map((model, index) => <div className="agent-custom-model-card" key={`${index}-${model.id}`}><div className="agent-custom-model"><input value={model.id || ''} placeholder="Model ID" onChange={event => updateModel(index, 'id', event.target.value)} /><input value={model.name || ''} placeholder="显示名称" onChange={event => updateModel(index, 'name', event.target.value)} /><input type="number" value={model.contextWindow || 0} title="Context Window" onChange={event => updateModel(index, 'contextWindow', Number(event.target.value))} /><button type="button" disabled={busy || !model.id} onClick={() => test(index)}>测试</button><button type="button" onClick={() => setProvider(current => ({ ...current, models: current.models.filter((_, position) => position !== index) }))}>×</button></div><div className="agent-model-advanced"><label><input type="checkbox" checked={Boolean(model.reasoning)} onChange={event => updateModel(index, 'reasoning', event.target.checked)} /> Reasoning</label><label>Max Tokens <input type="number" value={model.maxTokens || 0} onChange={event => updateModel(index, 'maxTokens', Number(event.target.value))} /></label>{['input','output','cacheRead','cacheWrite'].map(key => <label key={key}>{key} $/M <input type="number" step="0.01" value={model.cost?.[key] || 0} onChange={event => updateModel(index, 'cost', { ...(model.cost || {}), [key]: Number(event.target.value) })} /></label>)}</div></div>)}</div>
        {message ? <div className="writer-notice">{message}</div> : null}<button className="primary" type="button" disabled={busy} onClick={save}>{busy ? '处理中…' : '保存 models.json'}</button></main>
    </div>
}

function OAuthStep({ oauth, busy, onSubmit }) {
    const [value, setValue] = useState('')
    useEffect(() => setValue(''), [oauth?.token])
    if (oauth.type === 'auth') return <div className="writer-notice"><strong>浏览器授权页已打开</strong><p>{oauth.instructions || '完成授权后，将回调 URL 或认证码粘贴到下方。'}</p><a href={oauth.url} target="_blank" rel="noreferrer">重新打开授权页</a><OAuthInput value={value} setValue={setValue} busy={busy} placeholder="粘贴回调 URL 或认证码" onSubmit={() => onSubmit(value)} /></div>
    if (oauth.type === 'device_code') return <div className="writer-notice"><strong>设备登录码：<code>{oauth.userCode}</code></strong><p><a href={oauth.verificationUri} target="_blank" rel="noreferrer">打开设备授权页面</a>，输入以上代码并完成授权。</p></div>
    if (oauth.type === 'prompt_request') return <div className="writer-notice"><strong>{oauth.message}</strong><OAuthInput value={value} setValue={setValue} busy={busy} placeholder={oauth.placeholder || '输入认证信息'} secret={oauth.prompt_type === 'secret'} onSubmit={() => onSubmit(value)} /></div>
    if (oauth.type === 'select_request') return <div className="writer-notice"><strong>{oauth.message}</strong><div className="writer-row">{(oauth.options || []).map(option => <button type="button" disabled={busy} key={option.id} title={option.description || ''} onClick={() => onSubmit(option.id)}>{option.label}</button>)}</div></div>
    return <div className="writer-notice">{oauth.message || '正在等待 Provider 完成认证…'}</div>
}
function OAuthInput({ value, setValue, busy, placeholder, secret = false, onSubmit }) {
    return <div className="writer-row agent-oauth-input"><input type={secret ? 'password' : 'text'} value={value} onChange={event => setValue(event.target.value)} placeholder={placeholder} onKeyDown={event => { if (event.key === 'Enter') onSubmit() }} /><button type="button" disabled={busy || !value.trim()} onClick={onSubmit}>提交</button></div>
}
