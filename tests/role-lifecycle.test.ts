import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { RunCliOptions } from '../src/cli/runner.js'
import { RoleReadinessStore } from '../src/kernel/role-readiness-store.js'
import {
  localKernelFixture,
  waitForRun,
} from './helpers/local-kernel-fixture.js'
import { workspaceFixture } from './helpers/run-fixture.js'

const roleInput = {
  type: 'role.save' as const,
  expectedVersion: 0,
  name: '生命周期角色',
  responsibility: '仅测试隔离文件',
  model: '',
  permission: 'workspace-write' as const,
}

const taskInput = {
  type: 'task.create' as const,
  title: '普通任务',
  goal: '执行',
  acceptanceCriteria: '验收',
}

const engineFixture = async () => {
  const calls: RunCliOptions[] = []

  const fixture = await localKernelFixture(async (options) => {
    calls.push(options)
    return { answer: '完成' }
  })

  const run = async (taskId: string) =>
    waitForRun(
      fixture.kernel,
      await fixture.command({ type: 'run.start', taskId, expectedVersion: 1 }),
    )

  return { ...fixture, calls, run }
}

test('角色保存即可执行；手动停用后不可执行，编辑也不会悄悄重新启用', async () => {
  const f = await engineFixture()
  const readiness = async () => (await f.snapshot()).roleReadiness[0]!

  const enable = async (enabled: boolean, version: number) =>
    f.command({
      type: 'role.setEnabled',
      roleId,
      expectedRoleVersion: version,
      expectedReadinessVersion: (await readiness()).version,
      enabled,
    })

  const roleId = await f.command({ ...roleInput, cli: 'codex' })
  const task = { ...taskInput, projectId: f.projectId, roleId }
  try {
    assert.equal((await readiness()).enabled, true)
    assert.equal((await f.run(await f.command(task))).status, 'succeeded')

    await enable(false, 1)
    await f.command({
      ...roleInput,
      id: roleId,
      expectedVersion: 1,
      cli: 'codex',
      responsibility: '修改后的职责',
    })
    assert.equal((await readiness()).roleVersion, 2)
    assert.equal((await readiness()).enabled, false)
    const second = await f.command(task)
    await assert.rejects(f.run(second), /ROLE_DISABLED/)

    await enable(true, 2)
    assert.equal((await f.run(second)).status, 'succeeded')
  } finally {
    await f.cleanup()
  }
})

test('升级前未试运行或试运行失败的角色直接可用，只有手动停用的保持停用', () => {
  const { database, store, run } = workspaceFixture()
  try {
    const states = new RoleReadinessStore(store)
    const role = run.roleSnapshot

    const old = {
      ...states.read(role),
      version: 1,
      enabled: false,
      failureCode: 'ROLE_TRIAL_OUTPUT_INVALID',
    }

    store.transaction(() => states.save({ ...old, state: 'draft' }))
    assert.equal(states.read(role).enabled, true)
    assert.equal(states.read(role).failureCode, null)
    store.transaction(() =>
      states.save({ ...old, version: 2, state: 'disabled' }),
    )
    assert.equal(states.read(role).enabled, false)
    assert.equal(states.read({ ...role, version: 2 }).enabled, false)
  } finally {
    database.close()
  }
})

test('同一角色可按对话选择 CLI、模型与推理强度；未指定默认 CLI 时必须选择', async () => {
  const f = await engineFixture()
  try {
    const roleId = await f.command(roleInput)
    const task = { ...taskInput, projectId: f.projectId, roleId }
    await assert.rejects(f.command(task), /ENGINE_REQUIRED/)
    await assert.rejects(
      f.command({ ...roleInput, model: 'some-model' }),
      /MODEL_CONFIG_INVALID/,
    )

    const claude = await f.run(
      await f.command({
        ...task,
        engine: {
          cli: 'claude',
          selection: {
            modelProfileRef: null,
            model: 'chosen-model',
            reasoningEffort: 'high',
          },
        },
      }),
    )

    assert.equal(claude.roleSnapshot.cli, 'claude')
    assert.equal(f.calls[0]!.adapter.id, 'claude')
    assert.equal(f.calls[0]!.env?.ANTHROPIC_MODEL, 'chosen-model')
    assert.equal(f.calls[0]!.env?.CLAUDE_REASONING_EFFORT, 'high')

    const codex = await f.run(
      await f.command({ ...task, engine: { cli: 'codex' } }),
    )

    assert.equal(codex.roleSnapshot.cli, 'codex')
    assert.equal(f.calls[1]!.adapter.id, 'codex')
    const { roles } = await f.snapshot()
    assert.equal(roles.find((role) => role.id === roleId)?.cli, undefined)
  } finally {
    await f.cleanup()
  }
})
