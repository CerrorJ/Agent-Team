import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { join, relative } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { ownedTempDirectory } from './helpers/owned-temp-directory.js'
import { fulfillTrial } from './helpers/role-trial-fixture.js'
import {
  issueCommand,
  readSnapshot,
  waitForRun,
} from './helpers/local-kernel-fixture.js'
import { createKernel, type EmbeddedKernel } from '../src/kernel/kernel.js'
import { taskPreflightSchema } from '../src/kernel/preflight-contracts.js'

const preflight = async (kernel: EmbeddedKernel, taskId: string) => {
  const response = await kernel.dispatch({
    protocolVersion: 1,
    requestId: randomUUID(),
    method: 'workspace.preflight',
    input: { operation: 'start', id: taskId, expectedVersion: 1 },
  })

  if (response.status === 'rejected') throw new Error(response.error.code)
  return taskPreflightSchema.parse(response.result)
}

const enableRole = async (
  kernel: EmbeddedKernel,
  roleId: string,
  projectId: string,
) => {
  await issueCommand(kernel, {
    type: 'role.trial',
    roleId,
    expectedRoleVersion: 1,
    projectId,
  })
  for (let attempt = 0; attempt < 200; attempt++) {
    const state = (await readSnapshot(kernel)).roleReadiness.find(
      (item) => item.roleId === roleId,
    )

    if (state?.state === 'ready')
      return issueCommand(kernel, {
        type: 'role.setEnabled',
        roleId,
        expectedRoleVersion: 1,
        expectedReadinessVersion: state.version,
        enabled: true,
      })
    await delay(20)
  }
  assert.fail('试运行未通过')
}

test('普通文件夹项目沿用原始 Agent-Team 方式直接在项目目录执行，试运行不写入用户目录', async () => {
  const temporary = ownedTempDirectory('linepin-shared-folder-')
  const folder = join(temporary.directory, 'notes')
  const dataDirectory = join(temporary.directory, 'data')
  mkdirSync(folder)
  writeFileSync(join(folder, 'existing.md'), '已有内容')
  const directories: string[] = []

  const kernel = createKernel({
    dataDirectory,
    sourceCommit: 'a'.repeat(40),
    execute: async ({ cwd, prompt }) => {
      directories.push(cwd)
      const trial = fulfillTrial({ cwd, prompt })
      if (trial) return trial
      writeFileSync(join(cwd, 'result.md'), '执行结果')
      return { answer: '已在项目目录写入 result.md' }
    },
  })

  try {
    const projectId = await issueCommand(kernel, {
      type: 'project.create',
      name: '普通目录',
      repositoryPath: folder,
      defaultBranch: 'main',
    })

    const roleId = await issueCommand(kernel, {
      type: 'role.save',
      expectedVersion: 0,
      name: '写作者',
      responsibility: '整理文档',
      cli: 'codex',
      model: '',
      permission: 'workspace-write',
    })

    await enableRole(kernel, roleId, projectId)
    const trialDirectory = directories[0]!
    assert.equal(
      relative(join(dataDirectory, 'worktrees'), trialDirectory).startsWith(
        '..',
      ),
      false,
    )
    assert.deepEqual(readdirSync(folder), ['existing.md'])

    const taskId = await issueCommand(kernel, {
      type: 'task.create',
      projectId,
      roleId,
      title: '写结果',
      goal: '在项目目录写入结果',
      acceptanceCriteria: '文件存在',
    })

    const checked = await preflight(kernel, taskId)
    assert.equal(checked.canStart, true)
    assert.equal(checked.project?.workspaceMode, 'shared')
    assert.equal(
      checked.checks.find((check) => check.id === 'git')?.code,
      'SHARED_FOLDER_READY',
    )

    const runId = await issueCommand(kernel, {
      type: 'run.start',
      taskId,
      expectedVersion: 1,
      expectedConfigurationFingerprint: checked.configurationFingerprint!,
    })

    const run = await waitForRun(kernel, runId)
    assert.equal(run.status, 'succeeded')
    assert.equal(run.workspaceMode, 'shared')
    assert.equal(run.baselineCommit, '')
    assert.equal(run.executionBranch, '')
    assert.equal(
      realpathSync.native(directories.at(-1)!),
      realpathSync.native(folder),
    )
    assert.equal(readFileSync(join(folder, 'result.md'), 'utf8'), '执行结果')
    assert.equal(existsSync(join(folder, '.git')), false)

    const state = await readSnapshot(kernel)
    const delivery = state.deliveries.find((item) => item.runId === runId)!
    assert.equal(delivery.answer, '已在项目目录写入 result.md')
    assert.equal(delivery.diff, '')
    assert.equal(
      state.tasks.find((task) => task.id === taskId)?.status,
      'in_review',
    )
  } finally {
    await kernel.shutdown()
    temporary.remove()
  }
})
