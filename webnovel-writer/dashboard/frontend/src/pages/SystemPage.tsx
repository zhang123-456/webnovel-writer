import { useEffect, useMemo, useState } from 'react'
import { useDashboardContext } from '../App.jsx'
import Badge from '../components/Badge.jsx'
import DataTable from '../components/DataTable.jsx'
import WriterPage from './WriterPage.jsx'
import {
    fetchCommits,
    fetchContractsSummary,
    fetchEnvStatus,
    fetchMemoryProcesses,
    fetchRagProcessLogs,
    fetchRuntimeHealth,
    fetchStoryRuntimeHealth,
    probeEnvStatus,
    repairVectorDb,
    runRagSearch,
    rebuildRagIndex,
} from '../api.js'
import { formatChapterLabel, formatDateTime, formatNumber } from '../lib/format.js'

function statusTone(status) {
    const text = String(status || '').toLowerCase()
    if (text === 'accepted' || text === 'done' || text === 'ok' || text === 'full') return 'green'
    if (text === 'rejected' || text === 'failed' || text === 'error') return 'red'
    if (text === 'skipped' || text === 'missing' || text === 'bm25_only') return 'amber'
    return 'blue'
}

function projectionSummary(projectionStatus) {
    const values = Object.values(projectionStatus || {})
    if (!values.length) return '无投影'
    if (values.every(value => value === 'done')) return '5 路 projection OK'
    return values.join(' / ')
}

function StatCard({ label, value, sub, tone = 'plain' }) {
    return (
        <article className="card stat-card">
            <span className="stat-label">{label}</span>
            <span className={`stat-value ${tone === 'plain' ? 'plain' : ''}`.trim()}>{value}</span>
            <span className="stat-sub">{sub}</span>
        </article>
    )
}

export default function SystemPage() {
    const { refreshToken } = useDashboardContext()
    const [runtimeHealth, setRuntimeHealth] = useState(null)
    const [serviceHealth, setServiceHealth] = useState<any>(null)
    const [contractsSummary, setContractsSummary] = useState(null)
    const [commits, setCommits] = useState([])
    const [envStatus, setEnvStatus] = useState(null)
    const [probeResult, setProbeResult] = useState(null)
    const [probing, setProbing] = useState(false)
    const [repairingVector, setRepairingVector] = useState(false)
    const [vectorMessage, setVectorMessage] = useState('')
    const [ragQuery, setRagQuery] = useState('主角当前的目标和未解决冲突')
    const [ragSearching, setRagSearching] = useState(false)
    const [ragSearchResult, setRagSearchResult] = useState(null)
    const [ragIndexing, setRagIndexing] = useState(false)
    const [ragLogs, setRagLogs] = useState<any>({ runtime_logs: [], query_logs: [], total: 0 })
    const [memoryProcesses, setMemoryProcesses] = useState<any>({ items: [], total: 0 })

    useEffect(() => {
        let cancelled = false

        Promise.allSettled([
            fetchStoryRuntimeHealth(),
            fetchRuntimeHealth(),
            fetchContractsSummary(),
            fetchCommits({ limit: 12 }),
            fetchEnvStatus(),
            fetchRagProcessLogs(100),
            fetchMemoryProcesses(100),
        ]).then(results => {
            if (cancelled) return

            setRuntimeHealth(results[0].status === 'fulfilled' ? results[0].value : null)
            setServiceHealth(results[1].status === 'fulfilled' ? results[1].value : null)
            setContractsSummary(results[2].status === 'fulfilled' ? results[2].value : null)
            setCommits(results[3].status === 'fulfilled' ? (results[3].value.items || []) : [])
            setEnvStatus(results[4].status === 'fulfilled' ? results[4].value : null)
            setRagLogs(results[5].status === 'fulfilled' ? results[5].value : { runtime_logs: [], query_logs: [], total: 0 })
            setMemoryProcesses(results[6].status === 'fulfilled' ? results[6].value : { items: [], total: 0 })
        })

        return () => {
            cancelled = true
        }
    }, [refreshToken])

    const latestCommit = commits[0] || null
    const contractRows = useMemo(() => {
        if (!contractsSummary) return []
        return [
            {
                type: 'MASTER_SETTING',
                count: contractsSummary.master?.exists ? 1 : 0,
                desc: [contractsSummary.master?.primary_genre, contractsSummary.master?.core_tone].filter(Boolean).join(' · ') || '未检测到主合同',
            },
            {
                type: 'VOLUME_BRIEF',
                count: contractsSummary.counts?.volumes || 0,
                desc: `当前卷 ${contractsSummary.current_volume || '—'} · ${contractsSummary.current_contracts?.volume ? '存在' : '缺失'}`,
            },
            {
                type: 'CHAPTER_BRIEF',
                count: contractsSummary.counts?.chapters || 0,
                desc: `${formatChapterLabel(contractsSummary.chapter)} · ${contractsSummary.current_contracts?.chapter ? '存在' : '缺失'}`,
            },
            {
                type: 'REVIEW_CONTRACT',
                count: contractsSummary.counts?.reviews || 0,
                desc: `${contractsSummary.current_contracts?.review ? '当前章已生成审查合同' : '当前章缺少审查合同'}`,
            },
            {
                type: 'COMMIT',
                count: contractsSummary.counts?.commits || 0,
                desc: `${contractsSummary.current_contracts?.commit ? '当前章已有 commit' : '当前章无 commit'}`,
            },
        ]
    }, [contractsSummary])

    const envRows = useMemo(() => {
        if (probeResult?.checks?.length) {
            return probeResult.checks.map(item => ({
                name: item.name,
                ok: item.ok,
                status: item.status || (item.ok ? 'ok' : 'error'),
                detail: item.detail,
            }))
        }
        if (!envStatus) return []

        return [
            {
                name: 'embed',
                ok: envStatus.embed?.api_key_present,
                detail: `${envStatus.embed?.model || 'unknown'} · ${envStatus.embed?.base_url || 'no base url'}`,
            },
            {
                name: 'rerank',
                ok: envStatus.rerank?.api_key_present,
                detail: `${envStatus.rerank?.model || 'unknown'} · ${envStatus.rerank?.base_url || 'no base url'}`,
            },
            {
                name: 'vector_db',
                ok: envStatus.vector_db?.exists && !envStatus.vector_db?.error,
                detail: `${envStatus.vector_db?.record_count || 0} records · ${envStatus.vector_db?.size_bytes || 0} bytes`,
            },
            {
                name: 'rag_mode',
                ok: Boolean(envStatus.rag_mode),
                detail: envStatus.rag_mode,
            },
        ]
    }, [envStatus, probeResult])

    const proxy = serviceHealth?.proxy
    const proxySourceLabel = proxy?.source === 'windows' ? 'Windows 系统代理' : proxy?.source === 'environment' ? '环境变量' : '未检测到代理'

    return (
        <section className="dashboard-page">
            <header className="page-header">
                <h2>系统状态</h2>
            </header>

            <div className="stat-grid">
                <StatCard
                    label="Story Runtime"
                    value={runtimeHealth?.mainline_ready ? 'Mainline' : 'Fallback'}
                    sub={`fallback: ${(runtimeHealth?.fallback_sources || []).join(', ') || 'none'}`}
                />
                <StatCard
                    label="Latest Commit"
                    value={latestCommit?.status || runtimeHealth?.latest_commit_status || 'missing'}
                    sub={latestCommit ? `${formatChapterLabel(latestCommit.chapter)} · ${projectionSummary(latestCommit.projection_status)}` : '暂无 commit 数据'}
                />
                <StatCard
                    label="RAG Mode"
                    value={envStatus?.rag_mode || 'unknown'}
                    sub={`${envStatus?.embed?.api_key_present ? 'embed ready' : 'embed missing'} · ${envStatus?.rerank?.api_key_present ? 'rerank ready' : 'rerank missing'}`}
                />
                <StatCard
                    label="Vector DB"
                    value={formatNumber(envStatus?.vector_db?.record_count || 0)}
                    sub={`${envStatus?.vector_db?.size_bytes || 0} bytes`}
                />
            </div>

            <article className="card">
                <div className="card-header">
                    <div>
                        <div className="section-label">CONTRACT TREE</div>
                        <div className="card-title">合同树概览</div>
                    </div>
                    {contractsSummary ? <Badge tone="purple">{formatChapterLabel(contractsSummary.chapter)}</Badge> : null}
                </div>
                <DataTable
                    columns={[
                        { key: 'type', label: '类型' },
                        {
                            key: 'count',
                            label: '数量',
                            render: row => <Badge tone={row.count > 0 ? 'green' : 'red'}>{row.count}</Badge>,
                        },
                        { key: 'desc', label: '说明' },
                    ]}
                    rows={contractRows}
                    rowKey="type"
                    pageSize={6}
                    emptyText="暂无合同树数据"
                    minWidth={680}
                />
            </article>

            <article className="card">
                <div className="card-header">
                    <div>
                        <div className="section-label">RECENT COMMITS</div>
                        <div className="card-title">最近 Commit 历史</div>
                    </div>
                    <Badge tone="amber">{commits.length} 条</Badge>
                </div>
                <DataTable
                    columns={[
                        {
                            key: 'chapter',
                            label: '章节',
                            render: row => formatChapterLabel(row.chapter),
                        },
                        {
                            key: 'status',
                            label: '状态',
                            render: row => <Badge tone={statusTone(row.status)}>{row.status}</Badge>,
                        },
                        {
                            key: 'state',
                            label: 'state',
                            render: row => <Badge tone={statusTone(row.projection_status?.state)}>{row.projection_status?.state || '—'}</Badge>,
                        },
                        {
                            key: 'index',
                            label: 'index',
                            render: row => <Badge tone={statusTone(row.projection_status?.index)}>{row.projection_status?.index || '—'}</Badge>,
                        },
                        {
                            key: 'summary',
                            label: 'summary',
                            render: row => <Badge tone={statusTone(row.projection_status?.summary)}>{row.projection_status?.summary || '—'}</Badge>,
                        },
                        {
                            key: 'memory',
                            label: 'memory',
                            render: row => <Badge tone={statusTone(row.projection_status?.memory)}>{row.projection_status?.memory || '—'}</Badge>,
                        },
                        {
                            key: 'foreshadowing',
                            label: '伏笔',
                            render: row => <Badge tone={statusTone(row.projection_status?.foreshadowing)}>{row.projection_status?.foreshadowing || '—'}</Badge>,
                        },
                        {
                            key: 'pacing',
                            label: '节奏',
                            render: row => <Badge tone={statusTone(row.projection_status?.pacing)}>{row.projection_status?.pacing || '—'}</Badge>,
                        },
                        {
                            key: 'vector',
                            label: 'vector',
                            render: row => <Badge tone={statusTone(row.projection_status?.vector)}>{row.projection_status?.vector || '—'}</Badge>,
                        },
                        {
                            key: 'updated_at',
                            label: '更新时间',
                            render: row => formatDateTime(row.updated_at),
                        },
                    ]}
                    rows={commits}
                    rowKey={(row, index) => `${row.chapter || 0}-${index}`}
                    pageSize={8}
                    emptyText="暂无 commit 记录"
                    minWidth={980}
                />
            </article>

            <article className="card">
                <div className="card-header">
                    <div>
                        <div className="section-label">RAG DIAGNOSIS</div>
                        <div className="card-title">RAG 环境</div>
                    </div>
                    <button
                        type="button"
                        className="page-btn"
                        disabled={probing}
                        onClick={() => {
                            setProbing(true)
                            probeEnvStatus()
                                .then(payload => setProbeResult(payload))
                                .finally(() => setProbing(false))
                        }}
                    >
                        {probing ? '诊断中…' : '运行诊断'}
                    </button>
                </div>
                {probeResult?.checked_at ? (
                    <div className="diagnosis-meta">
                        上次诊断：{formatDateTime(probeResult.checked_at)} · {probeResult.ok ? '全部通过' : '存在缺项'}
                    </div>
                ) : null}
                <DataTable
                    columns={[
                        { key: 'name', label: '组件' },
                        {
                            key: 'ok',
                            label: '状态',
                            render: row => {
                                const status = row.status || (row.ok ? 'ok' : 'error')
                                const label = status === 'ok' ? 'OK' : (status === 'pending' ? '待生成' : '异常')
                                return <Badge tone={status === 'ok' ? 'green' : (status === 'pending' ? 'amber' : 'red')}>{label}</Badge>
                            },
                        },
                        { key: 'detail', label: '详情' },
                    ]}
                    rows={envRows}
                    rowKey="name"
                    pageSize={6}
                    emptyText="暂无环境信息"
                    minWidth={680}
                />
                {envStatus?.vector_db && (!envStatus.vector_db.valid || envStatus.vector_db.record_count === 0) ? (
                    <div className="vector-repair-panel">
                        <div>
                            <strong>{envStatus.vector_db.valid ? 'Vector DB 尚无向量数据' : 'Vector DB 需要处理'}</strong>
                            <p>{envStatus.vector_db.error || envStatus.vector_db.solution}</p>
                            <small>标准位置：{envStatus.vector_db.path}{envStatus.vector_db.legacy_path ? ` · 检测到旧库 ${envStatus.vector_db.legacy_path}` : ''}</small>
                        </div>
                        <div className="writer-row"><button type="button" className="page-btn" disabled={repairingVector} onClick={async () => {
                            setRepairingVector(true); setVectorMessage('')
                            try {
                                const payload = await repairVectorDb()
                                setEnvStatus(current => ({ ...current, vector_db: payload.vector_db }))
                                setProbeResult(null)
                                setVectorMessage(payload.backup_path ? `修复完成，原库已备份到 ${payload.backup_path}` : 'Vector DB 初始化完成')
                            } catch (error) { setVectorMessage(error.message) }
                            finally { setRepairingVector(false) }
                        }}>{repairingVector ? '处理中…' : (envStatus.vector_db.exists ? '修复 Vector DB' : '初始化 Vector DB')}</button>
                        {envStatus.vector_db.valid ? <button type="button" className="page-btn" disabled={ragIndexing} onClick={async () => {
                            setRagIndexing(true); setVectorMessage('')
                            try { const result = await rebuildRagIndex(); setVectorMessage(`索引完成：${result.files} 个文件，${result.chunks} 个向量块`); setEnvStatus(await fetchEnvStatus()); setRagLogs(await fetchRagProcessLogs(100)) }
                            catch (error) { setVectorMessage(error.message) }
                            finally { setRagIndexing(false) }
                        }}>{ragIndexing ? '索引处理中…' : '重建向量索引'}</button> : null}</div>
                    </div>
                ) : null}
                {vectorMessage ? <div className="diagnosis-meta">{vectorMessage}</div> : null}
            </article>
            <article className="card system-process-card">
                <div className="card-header"><div><div className="section-label">RAG PROCESS TRACE</div><div className="card-title">RAG 处理日志</div></div><div className="writer-row"><button className="page-btn" onClick={() => fetchRagProcessLogs(100).then(setRagLogs)}>刷新日志</button><Badge tone="blue">{ragLogs.total || 0} 条</Badge></div></div>
                {!(ragLogs.total || 0) ? <div className="vector-repair-panel"><div><strong>尚未发生 RAG 检索</strong><p>日志只会在 Agent 调用“故事检索”或测试 Embedding/Rerank 后产生。普通对话不会强制检索；创作任务读取章节上下文后，只有需要跨章节查找时才调用故事检索。</p></div></div> : null}
                <div className="rag-manual-search"><input value={ragQuery} onChange={event => setRagQuery(event.target.value)} placeholder="输入检索问题" /><button className="page-btn" disabled={ragSearching || !ragQuery.trim()} onClick={async () => {
                    setRagSearching(true)
                    try { const result = await runRagSearch(ragQuery); setRagSearchResult(result); setRagLogs(await fetchRagProcessLogs(100)) }
                    catch (error) { setRagSearchResult({ error: error.message }) }
                    finally { setRagSearching(false) }
                }}>{ragSearching ? '检索中…' : '执行一次 RAG 检索'}</button></div>
                {ragSearchResult ? <div className="diagnosis-meta">模式：{ragSearchResult.mode || '失败'} · 命中：{ragSearchResult.results?.length || 0}{ragSearchResult.degraded_reason ? ` · 降级原因：${ragSearchResult.degraded_reason}` : ''}{ragSearchResult.error ? ` · ${ragSearchResult.error}` : ''}</div> : null}
                <p className="muted">展示检索请求，以及 Embedding、Rerank 的连接、耗时、结果和错误过程。</p>
                <DataTable
                    columns={[
                        { key: 'created_at', label: '时间', render: row => formatDateTime(row.created_at) },
                        { key: 'target', label: '阶段', render: row => <Badge tone={row.status === 'failed' ? 'red' : 'green'}>{row.target || row.query_type || row.phase || 'retrieve'}</Badge> },
                        { key: 'model', label: '模型 / 查询', render: row => row.model || row.query || '—' },
                        { key: 'result', label: '结果', render: row => row.detail || (row.results_count !== undefined ? `${row.results_count} 个命中` : JSON.stringify(row.result || {})) },
                        { key: 'latency_ms', label: '耗时', render: row => `${Number(row.latency_ms || 0)} ms` },
                    ]}
                    rows={[...(ragLogs.runtime_logs || []), ...(ragLogs.query_logs || [])].sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))}
                    rowKey={(row, index) => row.id || `${row.created_at}-${index}`}
                    pageSize={10}
                    emptyText="暂无 RAG 处理记录；运行 Embedding/Rerank 测试或执行检索后会显示在这里"
                    minWidth={900}
                />
            </article>

            <article className="card system-process-card">
                <div className="card-header"><div><div className="section-label">MEMORY PIPELINE</div><div className="card-title">记忆系统详细过程</div></div><div className="writer-row"><button className="page-btn" onClick={() => fetchMemoryProcesses(100).then(setMemoryProcesses)}>刷新日志</button><Badge tone="purple">{memoryProcesses.total || 0} 章 · {memoryProcesses.log_total || 0} 条日志</Badge></div></div>
                <p className="muted">按章节展示状态增量、实体关系、场景记忆、摘要、索引及向量投影过程。</p>
                <DataTable
                    columns={[
                        { key: 'created_at', label: '时间', render: row => formatDateTime(row.created_at) },
                        { key: 'chapter', label: '章节', render: row => formatChapterLabel(row.chapter) },
                        { key: 'phase', label: '处理阶段', render: row => <Badge tone={statusTone(row.status)}>{row.phase}</Badge> },
                        { key: 'detail', label: '关键日志' },
                        { key: 'status', label: '状态', render: row => <Badge tone={statusTone(row.status)}>{row.status}</Badge> },
                    ]}
                    rows={memoryProcesses.logs || []}
                    rowKey={(row, index) => row.id || `${row.created_at}-${index}`}
                    pageSize={10}
                    emptyText="暂无真实处理日志；生成正文或定稿后会出现‘开始读取记忆’等记录"
                    minWidth={900}
                />
                <div className="memory-process-list">
                    {(memoryProcesses.items || []).map(item => <details className="memory-process-item" key={item.chapter}>
                        <summary><strong>第 {item.chapter} 章</strong><span>{item.commit_status}</span><small>{formatDateTime(item.updated_at)} · {item.memory_file}</small></summary>
                        <div className="memory-stage-grid">{(item.stages || []).map(stage => <div className={`memory-stage status-${String(stage.status).split(':')[0]}`} key={stage.stage}><strong>{stage.stage}</strong><Badge tone={statusTone(stage.status)}>{stage.status}</Badge><small>{stage.detail}</small></div>)}</div>
                        <dl className="memory-detail-grid"><dt>主导故事线</dt><dd>{item.dominant_strand || '未标记'}</dd><dt>状态增量</dt><dd>{item.counts?.state_deltas || 0}</dd><dt>实体变更</dt><dd>{item.counts?.entity_deltas || 0}</dd><dt>出场实体</dt><dd>{item.counts?.entities_appeared || 0}</dd><dt>场景</dt><dd>{item.counts?.scenes || 0}</dd><dt>章节元数据</dt><dd><code>{JSON.stringify(item.chapter_meta || {})}</code></dd></dl>
                    </details>)}
                    {!(memoryProcesses.items || []).length && <div className="empty-state"><p>暂无记忆产物；章节定稿并完成投影后会显示详细过程。</p></div>}
                </div>
            </article>

            <div className="system-writer-settings">
                <div className="section-heading"><div><div className="section-label">AI RUNTIME</div><h3>模型、代理与 RAG 配置</h3></div></div>
                <article className="card system-proxy-settings">
                    <div className="card-header"><div><div className="section-label">NETWORK PROXY</div><div className="card-title">Agent 网络代理</div></div><div className="writer-row"><Badge tone={proxy?.enabled ? 'green' : 'blue'}>{proxy?.enabled ? '已启用' : '直连'}</Badge><button type="button" className="page-btn" onClick={() => fetchRuntimeHealth().then(setServiceHealth)}>刷新</button></div></div>
                    <p>服务启动时自动检测环境变量和 Windows 系统代理，Pi Agent、OAuth、模型发现及后端 AI 请求会统一使用该代理。本地 Dashboard/API 地址始终绕过代理。</p>
                    <dl className="system-proxy-grid">
                        <div><dt>当前状态</dt><dd>{proxy?.enabled ? '通过代理转发' : '未发现代理，使用直连'}</dd></div>
                        <div><dt>检测来源</dt><dd>{proxySourceLabel}</dd></div>
                        <div><dt>代理地址</dt><dd><code>{proxy?.proxy || '—'}</code></dd></div>
                        <div><dt>本地绕过</dt><dd><code>{proxy?.no_proxy || 'localhost,127.0.0.1,::1'}</code></dd></div>
                    </dl>
                    <small className="muted">代理凭据会自动脱敏。修改系统代理后需要重启 Writer 服务，代理地址才会重新检测并应用到 Agent。</small>
                </article>
                <WriterPage embedded initialTab="settings" />
            </div>
        </section>
    )
}
