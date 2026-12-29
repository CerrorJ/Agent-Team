import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { RunCliOptions } from '../../src/cli/runner.js'
import type { CliRunResult } from '../../src/cli/types.js'
import { localKernelFixture, waitForRun } from './local-kernel-fixture.js'
import { startTask } from './scheduler-fixture.js'
import { enableTestRole } from './team-fixture.js'

export type Step = (options: RunCliOptions) => CliRunResult

export const writes =
  (file: string, content = `${file}\n`): Step =>
  ({ cwd }) => {
    writeFileSync(join(cwd, file), content)
    return { answer: `已写入 ${file}`, sessionId: 'session-1' }
  }

const startConversation = async (steps: Step[]) => {
  const calls: RunCliOptions[] = []

  const fixture = await localKernelFixture(async (options) => {
    calls.push(options)
    return steps[calls.length - 1]!(options)
  })

  const repository = join(fixture.directory, 'repository')

  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: repository,
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim()

  git('config', 'user.name', 'Linepin Test')
  git('config', 'user.email', 'test@linepin.invalid')

  const roleId = await enableTestRole(fixture, '合并角色')

  const first = await waitForRun(
    fixture.kernel,
    await startTask(fixture, { projectId: fixture.projectId, roleId }),
  )

  return { ...fixture, calls, repository, git, roleId, first }
}

type Conversation = Awaited<ReturnType<typeof startConversation>>

const conversationActions = (fixture: Conversation) => {
  const { first } = fixture

  const task = async () =>
    (await fixture.snapshot()).tasks.find((item) => item.id === first.taskId)!

  const delivery = async () =>
    (await fixture.snapshot()).deliveries
      .filter((item) => item.taskId === first.taskId)
      .at(-1)!

  const accept = async () =>
    fixture.command({
      type: 'delivery.accept',
      deliveryId: (await delivery()).id,
      expectedTaskVersion: (await task()).version,
      decision: 'accepted',
      reason: '',
    })

  const merge = async (branch = 'main') =>
    fixture.command({
      type: 'delivery.merge',
      deliveryId: (await delivery()).id,
      expectedTaskVersion: (await task()).version,
      branch,
    })

  const release = async () =>
    fixture.command({
      type: 'task.releaseWorkspace',
      taskId: first.taskId,
      expectedVersion: (await task()).version,
    })

  const say = async (text: string, attachmentIds: string[] = []) => {
    await fixture.command({
      type: 'task.updateRunInput',
      taskId: first.taskId,
      expectedVersion: (await task()).version,
      supplement: { id: randomUUID(), text, attachmentIds },
    })
    return waitForRun(
      fixture.kernel,
      await fixture.command({
        type: 'run.start',
        taskId: first.taskId,
        expectedVersion: (await task()).version,
      }),
    )
  }

  return { task, delivery, accept, merge, release, say }
}

/** 单角色对话跑完首次执行；仓库带提交身份，便于核对合并与清理。 */
export const finishedConversation = async (steps: Step[]) => {
  const fixture = await startConversation(steps)
  return { ...fixture, ...conversationActions(fixture) }
}
