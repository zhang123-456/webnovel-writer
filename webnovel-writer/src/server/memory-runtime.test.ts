import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ensureNovelIndexSchema } from './novel-init-service.js'
import { MemoryRuntime } from './memory-runtime.js'

test('loads recent chapter memory and writes real processing logs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'webnovel-memory-')), memoryDir = join(root, '.webnovel', 'memory')
  await mkdir(memoryDir, { recursive: true })
  ensureNovelIndexSchema(join(root, '.webnovel', 'index.db'))
  for (const chapter of [1, 2, 3, 4]) await writeFile(join(memoryDir, `ch${String(chapter).padStart(4, '0')}.json`), JSON.stringify({ chapter, dominant_strand: 'quest', scenes: [{ title: `scene-${chapter}` }] }))
  const runtime = new MemoryRuntime(root), context = await runtime.loadContext(5, 3) as { memories: Array<{chapter:number}> }
  assert.deepEqual(context.memories.map(item => item.chapter), [2, 3, 4])
  const logs = await runtime.recentLogs(20)
  assert.equal(logs[0]?.phase, 'memory_read_completed')
  assert.ok(logs.some(item => item.phase === 'memory_read_started' && item.detail.includes('开始读取')))
  assert.equal(logs.filter(item => item.phase === 'memory_file_loaded').length, 3)
})
