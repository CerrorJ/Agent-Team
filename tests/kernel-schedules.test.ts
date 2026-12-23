import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { RunCliOptions } from '../src/cli/runner.js'
import type { CliRunResult } from '../src/cli/types.js'
import { createKernel } from '../src/kernel/kernel.js'
import type { BusinessCommand } from '../src/kernel/business-contracts.js'
import type { ScheduleRule } from '../src/domain/schedule-rule.js'
import { nextOccurrence } from '../src/kernel/schedule-rules.js'
import {
  localKernelFixture,
  readSnapshot,
} from './helpers/local-kernel-fixture.js'
import { until } from './helpers/scheduler-fixture.js'

type Execute = (options: RunCliOptions) => Promise<CliRunResult>
type Save = Extract<BusinessCommand, { type: 'schedule.save' }>

const daily: ScheduleRule = {
  kind: 'cron',
  expression: '0 9 * * *',
  timezone: 'Asia/Shanghai',
}

const answer: Execute = () =>
  Promise.resolve({ answer: '已检查', sessionId: 'schedule-session' })

const scheduleFixture = async (execute: Execute = answer) => {
  const calls: RunCliOptions[] = []

  const base = await localKernelFixture((input) => {
    calls.push(input)
    return execute(input)
  })

  const roleId = await base.command({
    type: 'role.save',
    expectedVersion: 0,
    name: '巡检员',
    responsibility: '检查仓库',
    cli: 'codex',
    model: '',
    permission: 'workspace-write',
  })

  const content: Save = {
    type: 'schedule.save',
    expectedVersion: 0,
    projectId: base.projectId,
    target: { type: 'role', roleId },
    title: '每日巡检',
    prompt: '检查仓库并汇总',
    rule: daily,
  }

  const save = (overrides: Partial<Save> = {}) =>
    base.command({ ...content, ...overrides })

  const state = async (id: string) => {
    const snapshot = await base.snapshot()
    return {
      schedule: snapshot.schedules.find((item) => item.id === id)!,
      rounds: snapshot.scheduleRuns.filter((item) => item.scheduleId === id),
      snapshot,
    }
  }

  /** 把下一次时间改到过去，等价于时间走到了计划时刻。 */
  const makeDue = (id: string) =>
    rewrite(base.dataDirectory, id, {
      nextRunAt: new Date(Date.now() - 1000).toISOString(),
    })

  const settled = async (id: string, count: number) => {
    await until(async () => {
      const { rounds } = await state(id)
      return (
        rounds.length === count &&
        rounds.every((round) => round.status !== 'running')
      )
    })
    return state(id)
  }

  return { ...base, calls, roleId, save, state, makeDue, settled }
}

const rewrite = (dataDirectory: string, id: string, patch: object) => {
  const database = new DatabaseSync(join(dataDirectory, 'kernel.sqlite'))
  try {
    const row = database
      .prepare('SELECT data FROM schedules WHERE id=?')
      .get(id)

    database
      .prepare('UPDATE schedules SET data=? WHERE id=?')
      .run(JSON.stringify({ ...JSON.parse(String(row!.data)), ...patch }), id)
  } finally {
    database.close()
  }
}

const commit = (directory: string, file: string) => {
  writeFileSync(join(directory, file), 'content\n')
  execFileSync('git', ['add', file], { cwd: directory })
  execFileSync(
    'git',
    [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@weftpilot.invalid',
      'commit',
      '-m',
      file,
    ],
    { cwd: directory, stdio: 'ignore' },
  )
}

test('到点后新建对话执行，下一轮回到同一对话、目录和 CLI 会话', async () => {
  const f = await scheduleFixture()
  try {
    const id = await f.save()
    assert.ok((await f.state(id)).schedule.nextRunAt)
    f.makeDue(id)
    const first = await f.settled(id, 1)
    assert.equal(first.rounds[0]!.status, 'succeeded')
    assert.ok(Date.parse(first.schedule.nextRunAt!) > Date.now())
    assert.equal(first.schedule.version, 1)

    f.makeDue(id)
    const second = await f.settled(id, 2)
    const { tasks, runs } = second.snapshot
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0]!.id, second.schedule.taskId)
    assert.equal(runs.length, 2)
    assert.ok(runs.every((run) => run.scheduledFor))
    assert.equal(f.calls[0]!.cwd, f.calls[1]!.cwd)
    assert.equal(f.calls[1]!.sessionId, 'schedule-session')
    assert.match(f.calls[1]!.prompt, /检查仓库并汇总/)
    assert.match(f.calls[1]!.prompt, /定时任务的新一轮执行/)
  } finally {
    await f.cleanup()
  }
})

test('目录没有改动时每轮快进到默认分支最新提交，有改动时保留现状', async () => {
  let write = false

  const f = await scheduleFixture((input) => {
    if (write) writeFileSync(join(input.cwd, 'draft.txt'), 'draft\n')
    return answer(input)
  })

  try {
    const repository = join(f.directory, 'repository')
    const id = await f.save()
    await f.command({ type: 'schedule.run', id })
    await f.settled(id, 1)
    commit(repository, 'second.txt')
    write = true
    await f.command({ type: 'schedule.run', id })
    await f.settled(id, 2)
    assert.ok(existsSync(join(f.calls[1]!.cwd, 'second.txt')))

    commit(repository, 'third.txt')
    await f.command({ type: 'schedule.run', id })
    const { rounds, snapshot } = await f.settled(id, 3)
    assert.equal(rounds[0]!.status, 'succeeded')
    assert.ok(existsSync(join(f.calls[2]!.cwd, 'draft.txt')))
    assert.ok(!existsSync(join(f.calls[2]!.cwd, 'third.txt')))
    const diff = snapshot.deliveries.at(-1)!.diff
    assert.match(diff, /draft\.txt/)
    assert.doesNotMatch(diff, /second\.txt/)
  } finally {
    await f.cleanup()
  }
})

test('上一轮未结束时跳过到点的一轮，手动执行直接报告正在执行', async () => {
  const held: (() => void)[] = []

  const f = await scheduleFixture(
    (input) =>
      new Promise((resolve, reject) => {
        held.push(() => resolve({ answer: '完成', sessionId: 's' }))
        input.signal?.addEventListener('abort', () =>
          reject(new Error('cancelled')),
        )
      }),
  )

  try {
    const id = await f.save()
    f.makeDue(id)
    await until(() => held.length === 1)
    assert.equal((await f.state(id)).schedule.nextRunAt, null)
    await assert.rejects(f.command({ type: 'schedule.run', id }), /RUN_ACTIVE/)
    f.makeDue(id)
    await until(async () => (await f.state(id)).rounds.length === 2)
    const skipped = (await f.state(id)).rounds[0]!
    assert.equal(skipped.status, 'skipped')
    assert.equal(skipped.code, 'SCHEDULE_OVERLAP')
    held[0]!()
    await f.settled(id, 2)
    assert.equal(f.calls.length, 1)
  } finally {
    await f.cleanup()
  }
})

test('停用角色时记录失败原因并等待下一次，不留下半截对话', async () => {
  const f = await scheduleFixture()
  try {
    const id = await f.save()
    await f.command({
      type: 'role.setEnabled',
      roleId: f.roleId,
      expectedRoleVersion: 1,
      expectedReadinessVersion: 1,
      enabled: false,
    })
    f.makeDue(id)
    const { rounds, schedule, snapshot } = await f.settled(id, 1)
    assert.equal(rounds[0]!.status, 'failed')
    assert.equal(rounds[0]!.code, 'ROLE_DISABLED')
    assert.equal(schedule.status, 'active')
    assert.ok(schedule.nextRunAt)
    assert.equal(snapshot.tasks.length, 0)
  } finally {
    await f.cleanup()
  }
})

test('应用未运行时错过的时间不补跑：一次性任务结束，周期任务排到下一次', async () => {
  const f = await scheduleFixture()

  const once = await f.save({
    rule: {
      kind: 'once',
      runAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
  })

  const cron = await f.save()
  await f.kernel.shutdown()
  f.makeDue(once)
  f.makeDue(cron)

  const reopened = createKernel({
    dataDirectory: f.dataDirectory,
    sourceCommit: 'a'.repeat(40),
    execute: answer,
  })

  try {
    const snapshot = await readSnapshot(reopened)

    const find = (id: string) =>
      snapshot.schedules.find((item) => item.id === id)!

    assert.equal(find(once).status, 'completed')
    assert.equal(find(cron).status, 'active')
    assert.ok(Date.parse(find(cron).nextRunAt!) > Date.now())
    assert.deepEqual(
      snapshot.scheduleRuns.map((run) => [run.status, run.code]),
      [
        ['skipped', 'SCHEDULE_MISSED'],
        ['skipped', 'SCHEDULE_MISSED'],
      ],
    )
    assert.equal(snapshot.runs.length, 0)
  } finally {
    await reopened.shutdown()
    await f.cleanup()
  }
})

test('暂停后不触发，恢复重新计时；换执行者后另开对话，删除保留已有对话', async () => {
  const f = await scheduleFixture()
  try {
    const id = await f.save()
    await f.command({ type: 'schedule.run', id })
    const first = await f.settled(id, 1)
    await f.command({
      type: 'schedule.setStatus',
      id,
      expectedVersion: 1,
      status: 'paused',
    })
    assert.equal((await f.state(id)).schedule.nextRunAt, null)
    await f.command({
      type: 'schedule.setStatus',
      id,
      expectedVersion: 2,
      status: 'active',
    })
    assert.ok((await f.state(id)).schedule.nextRunAt)

    await f.save({ id, expectedVersion: 3, engine: { cli: 'claude' } })
    assert.equal((await f.state(id)).schedule.taskId, null)
    await f.command({ type: 'schedule.run', id })
    const second = await f.settled(id, 2)
    assert.notEqual(second.schedule.taskId, first.schedule.taskId)

    await assert.rejects(
      f.command({ type: 'schedule.delete', id, expectedVersion: 1 }),
      /VERSION_CONFLICT/,
    )
    await f.command({ type: 'schedule.delete', id, expectedVersion: 4 })
    const { snapshot } = await f.state(id)
    assert.equal(snapshot.schedules.length, 0)
    assert.equal(snapshot.scheduleRuns.length, 0)
    assert.equal(snapshot.tasks.length, 2)
  } finally {
    await f.cleanup()
  }
})

test('团队定时任务由主理人自主协作执行', async () => {
  const f = await scheduleFixture()
  try {
    const teamId = await f.command({
      type: 'team.save',
      expectedVersion: 0,
      name: '巡检组',
      roleIds: [f.roleId],
      coordinatorRoleId: f.roleId,
    })

    const id = await f.save({ target: { type: 'team', teamId } })
    await f.command({ type: 'schedule.run', id })
    const { snapshot, rounds } = await f.settled(id, 1)
    assert.equal(rounds[0]!.status, 'succeeded')
    assert.equal(snapshot.tasks[0]!.purpose, 'team_parent')
    assert.equal(snapshot.tasks[0]!.status, 'done')
  } finally {
    await f.cleanup()
  }
})

test('拒绝无效规则：过去的时间、带秒的表达式、不会再触发的日期', async () => {
  const f = await scheduleFixture()
  try {
    const cron = (expression: string): ScheduleRule => ({
      ...daily,
      kind: 'cron',
      expression,
      timezone: 'Asia/Shanghai',
    })

    const past = { kind: 'once' as const, runAt: '2020-01-01T00:00:00.000Z' }
    await assert.rejects(f.save({ rule: past }), /SCHEDULE_TIME_PAST/)
    for (const rule of [
      cron('* * * * * *'),
      cron('每天九点'),
      cron('0 0 30 2 *'),
    ])
      await assert.rejects(f.save({ rule }), /SCHEDULE_RULE_INVALID/)
    await assert.rejects(
      f.save({ target: { type: 'role', roleId: randomUUID() } }),
      /NOT_FOUND/,
    )
    assert.equal((await f.snapshot()).schedules.length, 0)
  } finally {
    await f.cleanup()
  }
})

test('Cron 按所选时区计算下一次时间', () => {
  assert.equal(
    nextOccurrence(daily, new Date('2026-12-23T02:00:00.000Z')),
    '2026-12-24T01:00:00.000Z',
  )
})
