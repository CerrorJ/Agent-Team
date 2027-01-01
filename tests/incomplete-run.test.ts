import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appToolFixture } from './helpers/app-tool-fixture.js'
import { activitySchema } from '../src/kernel/activity-contracts.js'

test('模型报告未完成时保留原因和同段会话，任务可继续且不生成成功交付', async () => {
  const fixture = await appToolFixture([
    () => ({
      answer: '工具未能运行 token=fixture-secret',
      incomplete: 'RUN_TASK_INCOMPLETE',
      sessionId: 'original-session',
    }),
    () => ({ answer: '修复并验证完成' }),
  ])

  try {
    const task = await fixture.openTask(await fixture.saveRole())
    const run = await fixture.settled(await fixture.start(task))
    assert.equal(run.status, 'failed')
    assert.equal(run.processState, 'confirmed_ended')
    assert.equal(run.failureCode, 'RUN_TASK_INCOMPLETE')
    const state = await fixture.snapshot()
    assert.equal(state.tasks[0]?.status, 'ready')
    assert.equal(state.deliveries.length, 0)
    assert.equal(state.humanRequests.length, 0)

    const reply = await fixture.kernel.dispatch({
      method: 'workspace.activity',
      id: run.id,
      protocolVersion: 1,
      requestId: randomUUID(),
    })

    assert.equal(reply.status, 'completed')

    const entry = activitySchema
      .array()
      .parse(reply.result)
      .find((e) => e.label === 'execution_incomplete')

    assert.equal(entry?.detail, '工具未能运行 token=***')

    const next = await fixture.settled(await fixture.start(task))
    assert.equal(next.status, 'succeeded')
    assert.equal(
      (await fixture.snapshot()).deliveries[0]?.answer,
      '修复并验证完成',
    )
  } finally {
    await fixture.cleanup()
  }
})
