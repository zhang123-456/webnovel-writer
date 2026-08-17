import assert from 'node:assert/strict'
import test from 'node:test'
import { parseModelJson } from './novel-init-service.js'

test('extracts a JSON object from an Agent explanation or Markdown fence', () => {
  assert.deepEqual(parseModelJson('检查结果如下：\n```json\n{"classification":"legacy_project","nested":{"text":"括号 } 不应截断"}}\n```\n请确认。'), {
    classification: 'legacy_project', nested: { text: '括号 } 不应截断' },
  })
  assert.deepEqual(parseModelJson('{"ready":true}\n额外说明'), { ready: true })
})
