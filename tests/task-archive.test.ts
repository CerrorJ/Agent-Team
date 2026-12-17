import assert from 'node:assert/strict'
import { test } from 'node:test'
import { teamFixture, teamPlan } from './helpers/team-fixture.js'
import { waitForRun } from './helpers/local-kernel-fixture.js'

test('删除团队对话需要当前版本及确认结束的执行，归档父子后保留运行记录', async () => {
  let notifyStarted!: () => void
  let release!: () => void

  const started = new Promise<void>((resolve) => {
    notifyStarted = resolve
  })

  const finish = new Promise<void>((resolve) => {
    release = resolve
  })

  const fixture = await teamFixture(async () => {
    notifyStarted()
    await finish
    return { answer: '完成' }
  })

  try {
    const taskId = await fixture.command(teamPlan(fixture, [[], ['A']]))

    const archive = (expectedVersion: number, id = taskId) =>
      fixture.command({ type: 'task.archive', taskId: id, expectedVersion })

    const child = (await fixture.snapshot()).tasks.find(
      (item) => item.parentTaskId === taskId,
    )!

    await assert.rejects(
      () => archive(child.version, child.id),
      /TASK_ARCHIVE_LINKED/,
    )
    await assert.rejects(() => archive(2), /VERSION_CONFLICT/)
    await fixture.command({ type: 'team.start', taskId, expectedVersion: 1 })
    await started
    const active = await fixture.snapshot()
    const version = active.tasks.find((item) => item.id === taskId)!.version
    await assert.rejects(() => archive(version), /RUN_ACTIVE/)
    assert.ok(
      (await fixture.snapshot()).tasks.every((task) => !task.archivedAt),
    )

    const run = active.runs.find((item) => item.taskId === child.id)!
    release()
    await waitForRun(fixture.kernel, run.id)
    // 正在等待上游验收的下游 Run 要先停止，才能归档整个团队对话。
    const beforeStop = await fixture.snapshot()
    const queued = beforeStop.runs.find((item) => item.status === 'queued')!
    await fixture.command({
      type: 'run.stop',
      runId: queued.id,
      expectedVersion: queued.version,
    })
    const before = await fixture.snapshot()
    const parent = before.tasks.find((item) => item.id === taskId)!
    await archive(parent.version)
    await archive(parent.version)
    const archived = await fixture.snapshot()

    const family = archived.tasks.filter(
      (item) => item.id === taskId || item.parentTaskId === taskId,
    )

    assert.equal(family.length, 3)
    assert.ok(
      family.every(
        (item) => item.archivedAt && item.archivedAt === family[0]!.archivedAt,
      ),
    )
    assert.deepEqual(archived.runs, before.runs)
    assert.deepEqual(archived.deliveries, before.deliveries)
    const latest = family.find((item) => item.id === taskId)!
    await assert.rejects(
      () =>
        fixture.command({
          type: 'team.start',
          taskId,
          expectedVersion: latest.version,
        }),
      /TASK_ARCHIVED/,
    )
    await assert.rejects(
      () =>
        fixture.command({
          type: 'run.retry',
          runId: queued.id,
          expectedVersion: queued.version + 1,
        }),
      /TASK_ARCHIVED/,
    )
  } finally {
    release()
    await fixture.cleanup()
  }
})
