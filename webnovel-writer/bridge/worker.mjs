import Anthropic from '@anthropic-ai/sdk'
import process from 'node:process'

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

export function normalizeUsage(usage = {}) {
  const hit = Number(usage.prompt_cache_hit_tokens ?? usage.cache_read_input_tokens ?? 0)
  const explicitMiss = usage.prompt_cache_miss_tokens
  const input = Number(usage.input_tokens ?? usage.prompt_tokens ?? 0)
  const created = Number(usage.cache_creation_input_tokens ?? 0)
  return {
    prompt_cache_hit_tokens: hit,
    // Anthropic usage excludes cache-read tokens from input_tokens. DeepSeek's
    // explicit prompt_cache_miss_tokens takes precedence when it is present.
    prompt_cache_miss_tokens: Number(explicitMiss ?? Math.max(0, input + created)),
    completion_tokens: Number(usage.output_tokens ?? usage.completion_tokens ?? 0),
  }
}

function normalizeMessages(input, jsonMode) {
  const system = input.filter(item => item.role === 'system').map(item => String(item.content || '')).join('\n\n')
  const messages = input.filter(item => item.role !== 'system').map(item => ({
    role: item.role === 'assistant' ? 'assistant' : 'user',
    content: String(item.content || ''),
  }))
  if (jsonMode && messages.length) {
    const last = messages.length - 1
    if (messages[last].role === 'user') {
      messages[last] = { ...messages[last], content: `${messages[last].content}\n\n只返回一个合法 JSON 对象，不要 Markdown 代码块。` }
    }
  }
  return { system, messages }
}

async function main() {
  const raw = await new Promise((resolve, reject) => {
    let data = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', chunk => { data += chunk })
    process.stdin.on('end', () => resolve(data.trim()))
    process.stdin.on('error', reject)
  })
  const request = JSON.parse(raw)
  if (!request.api_key) throw new Error('API Key 为空')
  if (!/^https:\/\//i.test(request.base_url || '')) throw new Error('Bridge Base URL 必须使用 HTTPS')

  const client = new Anthropic({ apiKey: request.api_key, baseURL: request.base_url })
  const normalized = normalizeMessages(request.messages || [], Boolean(request.json_mode))
  const params = {
    model: request.model,
    max_tokens: request.max_tokens || 8192,
    messages: normalized.messages,
    stream: true,
    thinking: request.thinking
      ? { type: 'enabled', budget_tokens: Math.min(32768, Math.max(1024, (request.max_tokens || 8192) - 1)) }
      : { type: 'disabled' },
  }
  if (normalized.system) params.system = normalized.system

  const content = []
  const reasoning = []
  let usage = {}
  const stream = await client.messages.create(params)
  for await (const event of stream) {
    if (event.type === 'message_start') usage = { ...usage, ...(event.message?.usage || {}) }
    if (event.type === 'message_delta') usage = { ...usage, ...(event.usage || {}) }
    if (event.type !== 'content_block_delta') continue
    if (event.delta?.type === 'text_delta') {
      content.push(event.delta.text)
      emit({ type: 'content_delta', content: event.delta.text })
    } else if (event.delta?.type === 'thinking_delta') {
      reasoning.push(event.delta.thinking)
      emit({ type: 'reasoning_delta', content: event.delta.thinking })
    }
  }
  emit({ type: 'complete', content: content.join(''), reasoning: reasoning.join(''), usage: normalizeUsage(usage) })
}

if (process.argv.includes('--self-test')) {
  const result = normalizeUsage({ input_tokens: 40, cache_read_input_tokens: 60, output_tokens: 8 })
  if (result.prompt_cache_hit_tokens !== 60 || result.prompt_cache_miss_tokens !== 40 || result.completion_tokens !== 8) process.exit(1)
  process.stdout.write('bridge self-test ok\n')
} else {
  main().catch(error => {
    emit({ type: 'error', content: String(error?.message || error).slice(0, 500) })
    process.exitCode = 1
  })
}
