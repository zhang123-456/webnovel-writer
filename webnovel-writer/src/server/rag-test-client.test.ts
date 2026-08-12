import assert from 'node:assert/strict'
import test from 'node:test'
import { ragTestEndpoint, testRagConnection } from './rag-test-client.js'

test('tests SiliconFlow embedding and rerank with compatible endpoints', async () => {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = []
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input), body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
    requests.push({ url, body })
    return url.endsWith('/embeddings')
      ? new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }] }), { status: 200 })
      : new Response(JSON.stringify({ results: [{ index: 0, relevance_score: 0.9 }] }), { status: 200 })
  }
  const embedding = await testRagConnection('embedding', { provider: 'siliconflow', baseUrl: 'https://api.siliconflow.cn/v1', model: 'BAAI/bge-m3' }, 'secret', fetchImpl)
  const rerank = await testRagConnection('rerank', { provider: 'siliconflow', baseUrl: 'https://api.siliconflow.cn/v1', model: 'BAAI/bge-reranker-v2-m3' }, 'secret', fetchImpl)
  assert.equal(embedding.dimensions, 3)
  assert.equal(rerank.results, 1)
  assert.equal(requests[0]?.url, 'https://api.siliconflow.cn/v1/embeddings')
  assert.equal(requests[1]?.url, 'https://api.siliconflow.cn/v1/rerank')
})

test('builds DashScope native rerank endpoint', () => {
  assert.equal(ragTestEndpoint('rerank', {
    provider: 'dashscope', baseUrl: 'https://dashscope.aliyuncs.com/compatible-api/v1', model: 'gte-rerank-v2',
  }), 'https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank')
})
