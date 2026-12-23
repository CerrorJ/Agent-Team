import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import type { RunCliOptions } from '../src/cli/runner.js'
import type { CliRunResult } from '../src/cli/types.js'
import type { TeamDispatch } from '../src/domain/team-dispatch.js'
import type { BusinessCommand } from '../src/kernel/business-contracts.js'
import { localKernelFixture } from './helpers/local-kernel-fixture.js'
import { until } from './helpers/scheduler-fixture.js'
import { ProviderCliError } from '../src/cli/runner.js'
import type { ProviderFailure } from '../src/core/provider-error.js'
import { backendLimits } from '../src/kernel/backend-limits.js'

type Step = (options: RunCliOptions) => CliRunResult | Promise<CliRunResult>
type RoleOverrides = Partial<Extract<BusinessCommand, { type: 'role.save' }>>

const collaboration = async (
  steps: Step[],
  options: { maxRounds?: number; members?: RoleOverrides[] } = {},
) => {
  const calls: RunCliOptions[] = []

  const base = await localKernelFixture(async (input) => {
    calls.push(input)
    const step = steps[calls.length - 1]
    if (!step) throw new Error('测试没有安排这次执行')
    return step(input)
  })

  const save = (overrides: RoleOverrides) =>
    base.command({
      type: 'role.save',
      expectedVersion: 0,
      name: '主理人',
      responsibility: '拆解与汇总',
      cli: 'codex',
      model: '',
      permission: 'workspace-write',
      ...overrides,
    })

  const leadId = await save({ slug: 'lead' })
  const memberIds: string[] = []
  for (const member of options.members ?? [{ name: '开发者', slug: 'dev' }])
    memberIds.push(await save(member))

  const teamId = await base.command({
    type: 'team.save',
    expectedVersion: 0,
    name: '产品小组',
    roleIds: [leadId, ...memberIds],
    coordinatorRoleId: leadId,
  })

  const taskId = await base.command({
    type: 'team.createTask',
    projectId: base.projectId,
    teamId,
    expectedTeamVersion: 1,
    title: '完成登录页',
    goal: '做一个登录页',
    acceptanceCriteria: '可以登录',
    guidance: '先实现再复核',
    ...(options.maxRounds ? { maxRounds: options.maxRounds } : {}),
  })

  const task = async (id = taskId) =>
    (await base.snapshot()).tasks.find((item) => item.id === id)!

  const start = async () =>
    base.command({
      type: 'run.start',
      taskId,
      expectedVersion: (await task()).version,
    })

  const run = async (id: string) =>
    (await base.snapshot()).runs.find((item) => item.id === id)!

  const ended = async (id: string) => {
    await until(async () => (await run(id)).endedAt !== null)
    return run(id)
  }

  const children = async () =>
    (await base.snapshot()).tasks.filter((item) => item.parentTaskId === taskId)

  return {
    ...base,
    calls,
    taskId,
    memberIds,
    task,
    start,
    run,
    ended,
    children,
  }
}

const dispatchTo =
  (target: string, overrides: Partial<TeamDispatch> = {}): Step =>
  () => ({
    answer: '',
    sessionId: 'lead-session',
    toolCalls: [
      {
        toolUseId: randomUUID(),
        toolName: 'mcp__agent_team__dispatch_task',
        input: {
          target,
          objective: '实现登录页',
          instruction: '写出 login.txt',
          ...overrides,
        },
      },
    ],
  })

const answers =
  (answer: string, sessionId = 'lead-session'): Step =>
  () => ({ answer, sessionId })

const quotaExceeded: Step = () => {
  throw new ProviderCliError({
    type: 'quota_exhausted',
    scope: 'account',
    cooldownMs: 60_000,
    message: 'fixture quota',
  } as ProviderFailure)
}

test('主理人派活、成员共用目录、结果交回同一会话，结束后无需人工验收', async () => {
  const f = await collaboration([
    dispatchTo('dev'),
    ({ cwd }) => {
      writeFileSync(join(cwd, 'login.txt'), 'login\n')
      return { answer: '登录页已写好', sessionId: 'dev-session' }
    },
    dispatchTo('dev', { objective: '复核登录页', review: true }),
    answers('没有发现问题', 'dev-session'),
    answers('登录页已完成并复核'),
  ])

  try {
    const lead = await f.ended(await f.start())
    assert.equal(lead.status, 'succeeded')
    assert.equal(lead.teamRound, 4)
    assert.equal((await f.task()).status, 'done')

    const children = await f.children()
    assert.deepEqual(
      children.map((item) => [
        item.status,
        item.dispatch?.review,
        item.dispatch?.returned,
      ]),
      [
        ['done', false, true],
        ['done', true, true],
      ],
    )
    assert.equal(new Set(f.calls.map((call) => call.cwd)).size, 1)
    assert.ok(existsSync(join(f.calls[4]!.cwd, 'login.txt')))
    assert.deepEqual(
      f.calls.map((call) => call.sessionId),
      [undefined, undefined, 'lead-session', 'dev-session', 'lead-session'],
    )
    assert.match(f.calls[0]!.prompt, /dev（开发者）/)
    assert.match(f.calls[0]!.prompt, /先实现再复核/)
    assert.match(f.calls[1]!.prompt, /写出 login\.txt/)
    assert.match(f.calls[2]!.prompt, /登录页已写好/)
    assert.match(f.calls[3]!.prompt, /本次是复核/)

    const delivery = (await f.snapshot()).deliveries.find(
      (item) => item.runId === lead.id,
    )

    assert.match(delivery!.diff, /login\.txt/)
  } finally {
    await f.cleanup()
  }
})

test('成员执行失败交回主理人处理，不打断用户', async () => {
  const f = await collaboration([
    dispatchTo('dev'),
    () => {
      throw new Error('fixture failure')
    },
    answers('改由我自己完成'),
  ])

  try {
    const lead = await f.ended(await f.start())
    assert.equal(lead.status, 'succeeded')
    assert.match(f.calls[2]!.prompt, /失败/)
    assert.equal((await f.snapshot()).humanRequests.length, 0)
  } finally {
    await f.cleanup()
  }
})

test('派给不存在的成员时把原因交回主理人，不建立子任务', async () => {
  const f = await collaboration([dispatchTo('nobody'), answers('我自己做')])
  try {
    const lead = await f.ended(await f.start())
    assert.equal(lead.status, 'succeeded')
    assert.match(f.calls[1]!.prompt, /没有“nobody”/)
    assert.equal((await f.children()).length, 0)
  } finally {
    await f.cleanup()
  }
})

test('到达轮次上限时停下等用户决定，继续对话会带上未交回的结果', async () => {
  const f = await collaboration(
    [
      dispatchTo('dev'),
      answers('成员结论在此', 'dev-session'),
      answers('已汇总'),
    ],
    { maxRounds: 1 },
  )

  try {
    const lead = await f.ended(await f.start())
    assert.equal(lead.status, 'failed')
    assert.equal(lead.failureCode, 'TEAM_ROUND_LIMIT')
    assert.equal((await f.task()).status, 'ready')

    await f.command({
      type: 'task.updateRunInput',
      taskId: f.taskId,
      expectedVersion: (await f.task()).version,
      supplement: { id: randomUUID(), text: '请直接收尾' },
    })
    const next = await f.ended(await f.start())
    assert.equal(next.status, 'succeeded')
    assert.equal(next.teamRound, 0)
    assert.equal(f.calls[2]!.sessionId, 'lead-session')
    assert.match(f.calls[2]!.prompt, /请直接收尾/)
    assert.match(f.calls[2]!.prompt, /成员结论在此/)
  } finally {
    await f.cleanup()
  }
})

test('成员后端额度用完后告知同组成员，再派给它时由同组接替', async () => {
  const f = await collaboration(
    [
      dispatchTo('dev'),
      quotaExceeded,
      dispatchTo('dev'),
      answers('已接替完成', 'backup-session'),
      answers('全部完成'),
    ],
    {
      members: [
        { name: '开发者', slug: 'dev', group: '开发', cli: 'claude' },
        { name: '备用', slug: 'backup', group: '开发' },
      ],
    },
  )

  try {
    const lead = await f.ended(await f.start())
    assert.equal(lead.status, 'succeeded')
    assert.match(f.calls[2]!.prompt, /PROVIDER_QUOTA_EXHAUSTED/)
    assert.match(f.calls[2]!.prompt, /backup（备用）/)

    const second = (await f.children())[1]!
    assert.equal(second.roleId, f.memberIds[1])
    assert.equal(second.dispatch?.replacedRoleId, f.memberIds[0])
    assert.match(f.calls[3]!.prompt, /由你接替/)
  } finally {
    for (const cli of ['codex', 'claude'] as const)
      backendLimits.clear({ cli, model: '', modelProfileSnapshot: null })
    await f.cleanup()
  }
})

test('等待成员时停止对话，会同时停止正在执行的成员且不再继续', async () => {
  const f = await collaboration([
    dispatchTo('dev'),
    ({ signal }) =>
      new Promise((_resolve, reject) =>
        signal?.addEventListener('abort', () => reject(new Error('cancelled'))),
      ),
  ])

  try {
    const leadId = await f.start()
    await until(() => f.calls.length === 2)
    const lead = await f.run(leadId)
    assert.equal(lead.status, 'waiting_team')
    await f.command({
      type: 'run.stop',
      runId: leadId,
      expectedVersion: lead.version,
    })
    const child = (await f.children())[0]!

    const member = (await f.snapshot()).runs.find(
      (item) => item.taskId === child.id,
    )!

    assert.equal((await f.ended(member.id)).status, 'stopped')
    assert.equal((await f.run(leadId)).status, 'stopped')
    assert.equal(f.calls.length, 2)
  } finally {
    await f.cleanup()
  }
})

test('成员子任务不能由用户单独启动，也不能单独归档', async () => {
  const f = await collaboration([
    dispatchTo('dev'),
    answers('完成', 'dev-session'),
    answers('完成'),
  ])

  try {
    await f.ended(await f.start())
    const child = (await f.children())[0]!
    await assert.rejects(
      f.command({
        type: 'run.start',
        taskId: child.id,
        expectedVersion: child.version,
      }),
      /TASK_NOT_EXECUTABLE/,
    )
    await assert.rejects(
      f.command({
        type: 'task.archive',
        taskId: child.id,
        expectedVersion: child.version,
      }),
      /TASK_ARCHIVE_LINKED/,
    )
  } finally {
    await f.cleanup()
  }
})
