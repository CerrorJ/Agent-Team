import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import type { CliRunResult } from '../../src/cli/types.js'
import type { RunCliOptions } from '../../src/cli/runner.js'
import type { teamFixture } from './team-fixture.js'

export type TeamFixture = Awaited<ReturnType<typeof teamFixture>>

export const until = async (check: () => boolean | Promise<boolean>) => {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (await check()) return
    await delay(20)
  }
  assert.fail('等待的状态没有出现')
}

export const createTask = (
  fixture: Pick<TeamFixture, 'command'>,
  input: { projectId: string; roleId: string },
) =>
  fixture.command({
    type: 'task.create',
    ...input,
    title: '受控任务',
    goal: '等待受控释放',
    acceptanceCriteria: '状态正确',
  })

export const startTask = async (
  fixture: Pick<TeamFixture, 'command'>,
  input: { projectId: string; roleId: string },
) =>
  fixture.command({
    type: 'run.start',
    taskId: await createTask(fixture, input),
    expectedVersion: 1,
  })

/** 每次执行都挂起，由测试决定完成；取消时按真实端口的约定抛错。 */
export const heldExecution = () => {
  const held: ((result: CliRunResult) => void)[] = []

  const execute = ({ signal }: RunCliOptions) =>
    new Promise<CliRunResult>((resolve, reject) => {
      held.push(resolve)
      signal?.addEventListener('abort', () => reject(new Error('cancelled')), {
        once: true,
      })
    })

  return { held, execute }
}
