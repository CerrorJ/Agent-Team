import assert from 'node:assert/strict'
import { test } from 'node:test'
import { teamFixture } from './helpers/team-fixture.js'
import { waitForRun } from './helpers/local-kernel-fixture.js'
import { heldExecution, startTask, until } from './helpers/scheduler-fixture.js'

test('同一项目、同一角色的多个对话各用独立工作树并行执行，停止其一不影响其他', async () => {
  const { held, execute } = heldExecution()
  const fixture = await teamFixture(execute)
  try {
    const target = { projectId: fixture.projectId, roleId: fixture.roleId }
    const ids: string[] = []
    for (let index = 0; index < 3; index++)
      ids.push(await startTask(fixture, target))
    await until(() => held.length === 3)

    const runs = (await fixture.snapshot()).runs
    assert.equal(new Set(runs.map((run) => run.workDirectory)).size, 3)
    assert.ok(runs.every((run) => run.status === 'running'))
    await fixture.command({
      type: 'run.stop',
      runId: ids[0]!,
      expectedVersion: runs[0]!.version,
    })
    assert.equal((await waitForRun(fixture.kernel, ids[0]!)).status, 'stopped')
    held[1]!({ answer: '完成' })
    assert.equal(
      (await waitForRun(fixture.kernel, ids[1]!)).status,
      'succeeded',
    )
    assert.equal(
      (await fixture.snapshot()).runs.find((run) => run.id === ids[2])?.status,
      'running',
    )
  } finally {
    await fixture.cleanup()
  }
})
