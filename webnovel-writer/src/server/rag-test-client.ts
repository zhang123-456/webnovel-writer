export type RagTestTarget = 'embedding' | 'rerank'

export interface RagTestConfig {
  provider: string
  baseUrl: string
  model: string
}

function endpoint(target: RagTestTarget, config: RagTestConfig): string {
  const base = config.baseUrl.trim().replace(/\/+$/, '')
  if (target === 'embedding') {
    if (base.endsWith('/embeddings')) return base
    return base.endsWith('/v1') ? `${base}/embeddings` : `${base}/v1/embeddings`
  }
  const dashscope = /dashscope\.aliyuncs\.com/i.test(base)
  const nativeDashscopeModel = ['gte-rerank-v2', 'qwen3-vl-rerank'].includes(config.model.toLowerCase())
  if (dashscope && nativeDashscopeModel) {
    const root = base.replace(/\/(compatible-api\/v1|api\/v1\/services\/rerank(?:\/text-rerank(?:\/text-rerank)?)?|v1\/reranks?)$/i, '')
    return `${root}/api/v1/services/rerank/text-rerank/text-rerank`
  }
  if (/\/reranks?$/i.test(base)) return base
  return base.endsWith('/v1') ? `${base}/rerank` : `${base}/v1/rerank`
}

function payload(target: RagTestTarget, config: RagTestConfig): Record<string, unknown> {
  if (target === 'embedding') return { input: ['网文人物关系检索连接测试'], model: config.model, encoding_format: 'float' }
  const query = '谁是主角的调查搭档？', documents = ['苏晚是调查搭档。', '雾港今天下雨。']
  const nativeDashscope = /dashscope\.aliyuncs\.com/i.test(config.baseUrl) && ['gte-rerank-v2', 'qwen3-vl-rerank'].includes(config.model.toLowerCase())
  if (nativeDashscope) {
    const visual = config.model.toLowerCase() === 'qwen3-vl-rerank'
    return {
      model: config.model,
      input: { query: visual ? { text: query } : query, documents: visual ? documents.map(text => ({ text })) : documents },
      parameters: { return_documents: true, top_n: 1 },
    }
  }
  return { query, documents, model: config.model, top_n: 1, return_documents: false }
}

function errorDetail(status: number, text: string): string {
  try {
    const value = JSON.parse(text) as { error?: { message?: string }; message?: string; detail?: string }
    return value.error?.message || value.message || value.detail || `HTTP ${status}`
  } catch { return `HTTP ${status}` }
}

export async function testRagConnection(
  target: RagTestTarget,
  config: RagTestConfig,
  apiKey: string,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<Record<string, unknown>> {
  const startedAt = Date.now()
  const response = await fetchImpl(endpoint(target, config), {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(payload(target, config)),
    signal: AbortSignal.timeout(20_000),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`${config.provider} ${target} 测试失败：${errorDetail(response.status, text)}`)
  const data = JSON.parse(text) as { data?: Array<{ embedding?: unknown[] }>; results?: unknown[]; output?: { results?: unknown[] } }
  if (target === 'embedding') {
    const dimensions = data.data?.[0]?.embedding?.length || 0
    if (!dimensions) throw new Error('Embedding 服务未返回有效向量')
    return { ok: true, target, provider: config.provider, model: config.model, dimensions, latency_ms: Date.now() - startedAt }
  }
  const results = data.results || data.output?.results || []
  if (!results.length) throw new Error('Rerank 服务未返回排序结果')
  return { ok: true, target, provider: config.provider, model: config.model, results: results.length, latency_ms: Date.now() - startedAt }
}

export const ragTestEndpoint = endpoint
