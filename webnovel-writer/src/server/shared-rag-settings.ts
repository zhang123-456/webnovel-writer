import { existsSync } from 'node:fs'
import { readJson, writeJsonAtomic } from '../core/json.js'

export const RAG_SETTING_KEYS = [
  'embedding_provider', 'embedding_base_url', 'embedding_model', 'embedding_auto_enabled', 'embedding_model_priority',
  'rerank_provider', 'rerank_base_url', 'rerank_model', 'rerank_auto_enabled', 'rerank_model_priority', 'rerank_uses_embedding_key',
] as const

export const DEFAULT_RAG_SETTINGS: Record<string, unknown> = {
  embedding_provider: 'modelscope',
  embedding_base_url: 'https://api-inference.modelscope.cn/v1',
  embedding_model: 'Qwen/Qwen3-Embedding-8B',
  embedding_auto_enabled: true,
  embedding_model_priority: ['Qwen/Qwen3-Embedding-8B'],
  rerank_provider: 'jina',
  rerank_base_url: 'https://api.jina.ai/v1',
  rerank_model: 'jina-reranker-v3',
  rerank_auto_enabled: true,
  rerank_model_priority: ['jina-reranker-v3'],
  rerank_uses_embedding_key: false,
}

export function pickRagSettings(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(RAG_SETTING_KEYS.filter(key => value[key] !== undefined).map(key => [key, value[key]]))
}

export class SharedRagSettingsStore {
  constructor(readonly path: string) {}

  exists(): boolean { return existsSync(this.path) }

  async get(): Promise<Record<string, unknown>> {
    const stored = await readJson<Record<string, unknown>>(this.path, {})
    return { ...DEFAULT_RAG_SETTINGS, ...pickRagSettings(stored) }
  }

  async save(value: Record<string, unknown>): Promise<Record<string, unknown>> {
    const merged = { ...(await this.get()), ...pickRagSettings(value), version: 1, updated_at: new Date().toISOString() }
    await writeJsonAtomic(this.path, merged)
    return merged
  }
}
