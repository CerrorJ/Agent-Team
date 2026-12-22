import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { CliRunResult } from '../src/cli/types.js'
import type { RunCliOptions } from '../src/cli/runner.js'
import { createKernel, type EmbeddedKernel } from '../src/kernel/kernel.js'
import {
  issueCommand,
  localKernelFixture,
  readSnapshot,
  waitForRun,
} from './helpers/local-kernel-fixture.js'
import { ownedTempDirectory } from './helpers/owned-temp-directory.js'
import { idleProcess } from './helpers/process-fixture.js'
import { fulfillTrial } from './helpers/role-trial-fixture.js'
import {
  heldExecution,
  startTask,
  until,
  type TeamFixture,
} from './helpers/scheduler-fixture.js'
import { teamFixture } from './helpers/team-fixture.js'

/** 复制崩溃瞬间的数据库并在新目录启动，等价于内核进程消失而 CLI 仍存活。 */
const restartFromCrash = (
  fixture: Pick<TeamFixture, 'dataDirectory'>,
  directory: string,
  execute: (options: RunCliOptions) => Promise<CliRunResult>,
) => {
  const dataDirectory = join(directory, 'data')
  mkdirSync(dataDirectory)
  const source = new DatabaseSync(join(fixture.dataDirectory, 'kernel.sqlite'))
  source.prepare('VACUUM INTO ?').run(join(dataDirectory, 'kernel.sqlite'))
  source.close()
  return createKernel({
    dataDirectory,
    sourceCommit: 'a'.repeat(40),
    execute,
  })
}

test(
  '异常退出后经命令对账：进程仍活时拒绝，退出后放行；历史待确认不阻断退出，也不自动重跑',
  { timeout: 90_000 },
  async () => {
    const temporary = ownedTempDirectory('weftpilot-crash-')
    const child = idleProcess()
    const launched: string[] = []

    const fixture = await teamFixture((options) => {
      options.onProcessStart?.(child.pid)
      launched.push(options.cwd)
      return heldExecution().execute(options)
    })

    let restarted: EmbeddedKernel | undefined
    try {
      const { projectId, roleId } = fixture
      const runId = await startTask(fixture, { projectId, roleId })
      await until(() => launched.length === 1)
      const execute = async () => ({ answer: '新执行' })
      const first = restartFromCrash(fixture, temporary.directory, execute)
      restarted = first
      const uncertain = await waitForRun(first, runId)
      assert.equal(uncertain.processState, 'uncertain')
      // 完全退出不再被历史待确认阻断，状态原样留到下次启动。
      assert.deepEqual(await first.shutdown(), { state: 'stopped' })

      const kernel = createKernel({
        dataDirectory: join(temporary.directory, 'data'),
        sourceCommit: 'a'.repeat(40),
        execute,
      })

      restarted = kernel
      assert.deepEqual(await waitForRun(kernel, runId), uncertain)

      const command = {
        type: 'run.reconcile' as const,
        runId,
        expectedVersion: uncertain.version,
        confirmation: 'process_ended' as const,
      }

      await assert.rejects(issueCommand(kernel, command), /RUN_PROCESS_ALIVE/)
      await child.stop()
      await issueCommand(kernel, command)
      const state = await readSnapshot(kernel)
      const run = state.runs.find((item) => item.id === runId)!
      assert.equal(run.status, 'interrupted')
      assert.equal(run.processState, 'confirmed_ended')
      const task = state.tasks.find((item) => item.id === run.taskId)!
      assert.equal(task.status, 'ready')
      assert.equal(
        state.runs.filter((item) => item.taskId === task.id).length,
        1,
      )

      const retry = await issueCommand(kernel, {
        type: 'run.retry',
        runId,
        expectedVersion: run.version,
      })

      assert.equal((await waitForRun(kernel, retry)).status, 'succeeded')
    } finally {
      await child.stop()
      await restarted?.shutdown()
      await fixture.cleanup()
      temporary.remove()
    }
  },
)

test('角色试运行对账后回到草稿并可重新试运行', async () => {
  const temporary = ownedTempDirectory('weftpilot-crash-')
  const { held, execute } = heldExecution()
  const fixture = await localKernelFixture(execute)
  let restarted: EmbeddedKernel | undefined
  try {
    const roleId = await fixture.command({
      type: 'role.save',
      expectedVersion: 0,
      name: '试运行角色',
      responsibility: '验证收尾',
      cli: 'codex',
      model: '',
      permission: 'workspace-write',
    })

    const trial = {
      type: 'role.trial' as const,
      roleId,
      expectedRoleVersion: 1,
      projectId: fixture.projectId,
    }

    const runId = await fixture.command(trial)
    await until(() => held.length === 1)

    const kernel = restartFromCrash(
      fixture,
      temporary.directory,
      async (options) => fulfillTrial(options)!,
    )

    restarted = kernel
    const uncertain = await waitForRun(kernel, runId)
    await assert.rejects(
      issueCommand(kernel, trial),
      /ROLE_TRIAL_ACTIVE|STATE_UNCERTAIN/,
    )
    await issueCommand(kernel, {
      type: 'run.reconcile',
      runId,
      expectedVersion: uncertain.version,
      confirmation: 'process_ended',
    })

    const readiness = (await readSnapshot(kernel)).roleReadiness.find(
      (item) => item.roleId === roleId,
    )!

    assert.equal(readiness.state, 'draft')
    assert.equal(readiness.failureCode, 'RUN_INTERRUPTED')
    const next = await issueCommand(kernel, trial)
    assert.equal((await waitForRun(kernel, next)).status, 'succeeded')
  } finally {
    await restarted?.shutdown()
    await fixture.cleanup()
    temporary.remove()
  }
})
