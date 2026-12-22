import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CliRunResult, CliToolCall } from '../src/cli/types.js'
import { pauseForHuman } from '../src/kernel/human-pause.js'
import { HumanStore } from '../src/kernel/human-store.js'
import { workspaceFixture } from './helpers/run-fixture.js'
import { approvalInput } from './helpers/fake-codex.js'

const call = (toolName: string, input: unknown): CliToolCall => ({
  toolUseId: 'call',
  toolName,
  input,
})

const pause = (result: Partial<CliRunResult>) => {
  const { database, store, run } = workspaceFixture()
  try {
    const paused = pauseForHuman({
      store,
      runId: run.id,
      result: { answer: '普通回答', sessionId: 'session', ...result },
    })

    return { paused, requests: new HumanStore(store).list().length }
  } finally {
    database.close()
  }
}

test('不符合领域契约的人工请求给出明确原因，不变成通用执行失败', () => {
  for (const toolCall of [
    call('request_approval', { operation: '缺字段' }),
    call('request_clarification', undefined),
    call('request_plan_review', null),
    call('mcp__agent_team__request_plan_review', '不是对象'),
  ])
    assert.throws(
      () => pause({ toolCalls: [toolCall] }),
      /^Error: HUMAN_REQUEST_INVALID$/,
    )
})

test('人工请求全部被拒且未纠正时不能当作正常完成；其他工具被拒不受影响', () => {
  assert.throws(
    () => pause({ rejectedToolCalls: [call('request_approval', {})] }),
    /^Error: HUMAN_REQUEST_INVALID$/,
  )
  assert.deepEqual(
    pause({ rejectedToolCalls: [call('dispatch_task', approvalInput)] }),
    { paused: false, requests: 0 },
  )
})
