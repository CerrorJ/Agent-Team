import { randomUUID } from 'node:crypto'
import type { RunCliOptions } from '../../src/cli/runner.js'
import type { CliRunResult } from '../../src/cli/types.js'
import type { TeamDispatch } from '../../src/domain/team-dispatch.js'
import type { BusinessCommand } from '../../src/kernel/business-contracts.js'
import { localKernelFixture } from './local-kernel-fixture.js'
import { until } from './scheduler-fixture.js'

export type Step = (
  options: RunCliOptions,
) => CliRunResult | Promise<CliRunResult>
type RoleOverrides = Partial<Extract<BusinessCommand, { type: 'role.save' }>>

type Options = { maxRounds?: number; members?: RoleOverrides[] }
type Base = Awaited<ReturnType<typeof localKernelFixture>>

const createTeamTask = async (base: Base, options: Options) => {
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

  return { taskId, memberIds }
}

const teamActions = (base: Base, taskId: string) => {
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

  return { task, start, run, ended, children }
}

/** 团队对话：按执行顺序安排主理人与成员的模型输出，派活与交回由内核完成。 */
export const collaboration = async (steps: Step[], options: Options = {}) => {
  const calls: RunCliOptions[] = []

  const base = await localKernelFixture(async (input) => {
    calls.push(input)
    const step = steps[calls.length - 1]
    if (!step) throw new Error('测试没有安排这次执行')
    return step(input)
  })

  const created = await createTeamTask(base, options)
  return { ...base, calls, ...created, ...teamActions(base, created.taskId) }
}

export const dispatchTo =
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

export const answers =
  (answer: string, sessionId = 'lead-session'): Step =>
  () => ({ answer, sessionId })
