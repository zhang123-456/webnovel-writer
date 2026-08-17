import assert from 'node:assert/strict'
import test from 'node:test'
import { usablePlanMarkdown } from './writer-workflow-service.js'

test('recovers a structured chapter outline when Agent omits story_plan', () => {
  const markdown = `# 第22章细纲

## 本章目标
推进老兵登门与离别主题，明确本章冲突和人物动机。

## 核心事件
${'江晨倾听老兵讲述旧友故事，并从一封未写完的家书中找到创作锚点。'.repeat(12)}

## 伏笔处理
回收登门之约，推进开放日与新歌任务。

## 章末钩子
家书成为下一章歌曲创作的核心意象。`
  assert.equal(usablePlanMarkdown(markdown, 22, 22), markdown)
  assert.equal(usablePlanMarkdown('# 第21章细纲\n内容不足', 22, 22), '')
  assert.equal(usablePlanMarkdown('任务完成', 22, 22), '')
})
