import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTask, startTask } from './helpers/scheduler-fixture.js'
import { fulfillTrial } from './helpers/role-trial-fixture.js'
import { teamFixture } from './helpers/team-fixture.js'
import { waitForRun } from './helpers/local-kernel-fixture.js'

test('退出因本次待确认执行失败后，只放行对账；对账完成即可退出', async () => {
  const fixture = await teamFixture(async (options) => {
    const trial = fulfillTrial(options)
    if (trial) return trial
    throw new Error('STATE_UNCERTAIN')
  })

  try {
    const { projectId, roleId } = fixture
    const waiting = await createTask(fixture, { projectId, roleId })
    const runId = await startTask(fixture, { projectId, roleId })
    const run = await waitForRun(fixture.kernel, runId)
    assert.equal(run.processState, 'uncertain')
    await assert.rejects(fixture.kernel.shutdown(), /STATE_UNCERTAIN/)

    await assert.rejects(
      fixture.command({
        type: 'run.start',
        taskId: waiting,
        expectedVersion: 1,
      }),
      /KERNEL_STOPPED/,
    )
    await fixture.command({
      type: 'run.reconcile',
      runId,
      expectedVersion: run.version,
      confirmation: 'process_ended',
    })
    const state = await fixture.snapshot()
    const settled = state.runs.find((item) => item.id === runId)!
    assert.equal(settled.status, 'interrupted')
    assert.equal(state.runs.filter((item) => item.taskId === waiting).length, 0)
    assert.deepEqual(await fixture.kernel.shutdown(), { state: 'stopped' })
  } finally {
    await fixture.cleanup()
  }
})
