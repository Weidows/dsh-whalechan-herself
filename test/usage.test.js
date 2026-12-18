import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { analyzeSessionEvents, collectUsage, parseSessionText, summarizeUsage } from '../lib/usage.js'

function assistant(prompt, cache = 0) {
  return { type: 'assistant/message', data: { usage: { inputTokens: prompt - cache, cacheReadTokens: cache } } }
}

function whaleEvents({ preset = 'whalechan', prompt = 1000 } = {}) {
  return [
    { type: 'session', id: 'session-a', agentPreset: preset, createdAt: 1797580000000 },
    {
      type: 'request/header',
      data: { header: { tools: [{ name: 'read' }, { name: 'mcp__magpie-browser__browser' }, { name: 'list_mcp_resources' }] } },
    },
    { type: 'request/context', data: { model: 'deepseek-flash', contextWindow: 1048576 } },
    { type: 'system/message', data: { message: { content: [{ type: 'text', text: 'x'.repeat(1200) }] } } },
    { type: 'user/message', data: { source: { kind: 'skill-catalog' }, content: [{ type: 'text', text: 's'.repeat(300) }] } },
    assistant(prompt, 100),
    assistant(prompt + 300, 100),
    assistant(prompt + 500, 100),
  ]
}

test('analyzeSessionEvents 提取启动 prompt、每步差值、工具拆分和字符数', () => {
  const sample = analyzeSessionEvents(whaleEvents())
  assert.ok(sample)
  assert.equal(sample.firstPromptTokens, 1000)
  assert.deepEqual(sample.stepDeltas, [300, 200])
  assert.equal(sample.steps, 3)
  assert.equal(sample.totalTools, 3)
  assert.equal(sample.baseTools, 1)
  assert.equal(sample.mcpTools, 1)
  assert.equal(sample.resourceTools, 1)
  assert.equal(sample.model, 'deepseek-flash')
  assert.equal(sample.contextWindow, 1048576)
  assert.equal(sample.systemChars, 1200)
  assert.equal(sample.skillCatalogChars, 300)
})

test('analyzeSessionEvents 忽略非鲸鱼娘会话、无 usage 或空会话', () => {
  assert.equal(analyzeSessionEvents(whaleEvents({ preset: 'standard' })), null)
  assert.equal(analyzeSessionEvents([]), null)
  assert.equal(analyzeSessionEvents([{ type: 'session', agentPreset: 'whalechan' }]), null)
})

test('parseSessionText 跳过坏行，不影响其他事件', () => {
  const text = [
    JSON.stringify({ type: 'session', agentPreset: 'whalechan' }),
    '{ bad json',
    JSON.stringify({ type: 'assistant/message', data: { usage: { inputTokens: 10 } } }),
  ].join('\n')
  assert.equal(parseSessionText(text).length, 2)
})

test('summarizeUsage 取中位数并汇总工具/窗口/模型', () => {
  const a = analyzeSessionEvents(whaleEvents({ prompt: 1000 }))
  const b = analyzeSessionEvents(whaleEvents({ prompt: 1400 }))
  const summary = summarizeUsage([a, b], { scanned: 2 })
  assert.equal(summary.available, true)
  assert.equal(summary.sessions, 2)
  assert.equal(summary.startupTokens.median, 1200)
  assert.equal(summary.startupTokens.min, 1000)
  assert.equal(summary.startupTokens.max, 1400)
  assert.equal(summary.stepTokens.median, 250)
  assert.equal(summary.stepTokens.p90, 300)
  assert.equal(summary.tools.median, 3)
  assert.equal(summary.tools.base, 1)
  assert.equal(summary.tools.mcp, 1)
  assert.equal(summary.tools.resource, 1)
  assert.equal(summary.schemaKB, 0.1)
  assert.equal(summary.contextWindow, 1048576)
  assert.equal(summary.models[0], 'deepseek-flash')
  assert.equal(summarizeUsage([]).available, false)
})

test('collectUsage 只读目标预设的最近会话，坏文件和别的预设跳过', async () => {
  const home = await mkdtemp(join(tmpdir(), 'whalechan-usage-'))
  const writeSession = async (ws, id, events) => {
    const dir = join(home, 'sessions', ws, id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'session.v4.jsonl'), events.map((event) => JSON.stringify(event)).join('\n'), 'utf8')
  }
  try {
    await writeSession('ws', 'session-bad', whaleEvents({ preset: 'ptc' }))
    await writeSession('ws', 'session-good', whaleEvents({ prompt: 1000 }))
    const result = await collectUsage({ home, limit: 5 })
    assert.equal(result.available, true)
    assert.equal(result.sessions, 1)
    assert.equal(result.startupTokens.median, 1000)
    assert.ok(result.scanned >= 1)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
