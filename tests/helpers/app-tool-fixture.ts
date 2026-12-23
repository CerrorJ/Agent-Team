import { randomUUID } from 'node:crypto'
import type { RunCliOptions } from '../../src/cli/runner.js'
import type { CliRunResult } from '../../src/cli/types.js'
import type { BusinessCommand } from '../../src/kernel/business-contracts.js'
import type { KernelOptions } from '../../src/kernel/kernel.js'
import { localKernelFixture } from './local-kernel-fixture.js'
import { skillFixtureFetch } from './skill-fixture.js'
import { until } from './scheduler-fixture.js'

export type Step = (
  options: RunCliOptions,
) => CliRunResult | Promise<CliRunResult>
type RoleOverrides = Partial<Extract<BusinessCommand, { type: 'role.save' }>>

/** 每次执行按顺序取一步；calls 记录实际交给 CLI 的提示、会话与目录。 */
export const appToolFixture = async (
  steps: Step[],
  options: Pick<KernelOptions, 'sessions'> = {},
) => {
  const calls: RunCliOptions[] = []

  const base = await localKernelFixture(
    async (input) => {
      calls.push(input)
      const step = steps[calls.length - 1]
      if (!step) throw new Error('测试没有安排这次执行')
      return step(input)
    },
    { skillFetch: specSkillFetch, ...options },
  )

  const saveRole = (overrides: RoleOverrides = {}) =>
    base.command({
      type: 'role.save',
      expectedVersion: 0,
      name: '巡检员',
      responsibility: '检查仓库',
      cli: 'codex',
      model: '',
      permission: 'workspace-write',
      ...overrides,
    })

  const openTask = (
    roleId: string,
    fields: Partial<Extract<BusinessCommand, { type: 'task.create' }>> = {},
  ) =>
    base.command({
      type: 'task.create',
      projectId: base.projectId,
      roleId,
      title: '对话',
      goal: '按要求完成',
      acceptanceCriteria: '结果正确',
      ...fields,
    })

  return { ...base, ...runActions(base), calls, saveRole, openTask }
}

const runActions = (
  base: Pick<
    Awaited<ReturnType<typeof localKernelFixture>>,
    'snapshot' | 'command'
  >,
) => {
  const task = async (id: string) =>
    (await base.snapshot()).tasks.find((item) => item.id === id)!

  const run = async (id: string) =>
    (await base.snapshot()).runs.find((item) => item.id === id)!

  const start = async (taskId: string) =>
    base.command({
      type: 'run.start',
      taskId,
      expectedVersion: (await task(taskId)).version,
    })

  const settled = async (runId: string) => {
    await until(async () => {
      const current = await run(runId)
      return current.endedAt !== null || !!current.pendingHumanRequestId
    })
    return run(runId)
  }

  return { task, run, start, settled }
}

export type AppToolFixture = Awaited<ReturnType<typeof appToolFixture>>

export const callsTool =
  (toolName: string, input: unknown, sessionId = 'session-1'): Step =>
  () => ({
    answer: '',
    sessionId,
    toolCalls: [{ toolUseId: randomUUID(), toolName, input }],
  })

export const answers =
  (answer: string, sessionId = 'session-1'): Step =>
  () => ({ answer, sessionId })

const specSkillFetch = skillFixtureFetch({
  files: {
    'skills/to-spec/SKILL.md':
      '---\nname: to-spec\ndescription: 编写产品方案\n---\n写出方案文件。\n',
    LICENSE: 'MIT License\nCopyright (c) WeftPilot synthetic test fixture\n',
  },
})

/** 安装名为 to-spec 的合成技能；内容不重要，内核按技能名识别产品方案角色。 */
export const installSpecSkill = async (fixture: AppToolFixture) => {
  const sourceId = await fixture.command({
    type: 'skill.source.save',
    expectedVersion: 0,
    name: '合成技能源',
    repository: 'https://github.com/example/skills',
    commit: 'a'.repeat(40),
  })

  const importId = await fixture.command({
    type: 'skill.import',
    sourceId,
    sourceVersion: 1,
    directory: 'skills/to-spec',
    licensePath: 'LICENSE',
  })

  const item = async () =>
    (await fixture.snapshot()).skillImports.find(({ id }) => id === importId)!

  await until(async () => (await item()).state === 'preview_ready')
  const preview = await item()
  await fixture.command({
    type: 'skill.activate',
    id: importId,
    expectedVersion: preview.version,
    digest: preview.package!.digest,
  })
  await until(async () => (await fixture.snapshot()).skills.length === 1)
  const skill = (await fixture.snapshot()).skills[0]!
  return { id: skill.id, digest: skill.digest }
}
