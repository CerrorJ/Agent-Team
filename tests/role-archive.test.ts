import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  localKernelFixture,
  waitForRun,
} from './helpers/local-kernel-fixture.js'
import { fulfillTrial } from './helpers/role-trial-fixture.js'
import { enableTestRole, teamFixture } from './helpers/team-fixture.js'

test('删除（归档）角色：历史保留，不能再执行、修改或被新任务引用', async () => {
  const fixture = await localKernelFixture(
    async (options) => fulfillTrial(options) ?? { answer: '完成' },
  )

  try {
    const roleId = await enableTestRole(fixture, '旧执行者')

    const taskId = await fixture.command({
      type: 'task.create',
      projectId: fixture.projectId,
      roleId,
      title: '归档前的任务',
      goal: '执行一次',
      acceptanceCriteria: '有回答',
    })

    const runId = await fixture.command({
      type: 'run.start',
      taskId,
      expectedVersion: 1,
    })

    assert.equal((await waitForRun(fixture.kernel, runId)).status, 'succeeded')

    const readiness = (await fixture.snapshot()).roleReadiness.find(
      (item) => item.roleId === roleId,
    )!

    await assert.rejects(
      () =>
        fixture.command({
          type: 'role.archive',
          roleId,
          expectedReadinessVersion: readiness.version + 1,
        }),
      /VERSION_CONFLICT/,
    )
    await fixture.command({
      type: 'role.archive',
      roleId,
      expectedReadinessVersion: readiness.version,
    })

    const state = await fixture.snapshot()
    const archived = state.roleReadiness.find((item) => item.roleId === roleId)!
    assert.ok(archived.archivedAt)
    assert.equal(archived.enabled, false)
    // 历史 Run 的角色快照不受影响。
    assert.equal(
      state.runs.find((run) => run.id === runId)?.roleSnapshot.id,
      roleId,
    )

    const rejected = [
      {
        type: 'task.create' as const,
        projectId: fixture.projectId,
        roleId,
        title: '归档后的任务',
        goal: '不应创建',
        acceptanceCriteria: '无',
      },
      {
        type: 'role.save' as const,
        id: roleId,
        expectedVersion: 1,
        name: '改名',
        responsibility: '改职责',
        cli: 'codex' as const,
        model: '',
        permission: 'read-only' as const,
      },
      {
        type: 'role.setEnabled' as const,
        roleId,
        expectedRoleVersion: 1,
        expectedReadinessVersion: archived.version,
        enabled: true,
      },
      {
        type: 'role.archive' as const,
        roleId,
        expectedReadinessVersion: archived.version,
      },
    ]

    for (const command of rejected)
      await assert.rejects(() => fixture.command(command), /ROLE_ARCHIVED/)
  } finally {
    await fixture.cleanup()
  }
})

test('删除（归档）角色：团队成员不能删除，已删除的角色不能加入新团队', async () => {
  const fixture = await teamFixture(async () => ({ answer: '完成' }))
  try {
    const readinessOf = async (roleId: string) =>
      (await fixture.snapshot()).roleReadiness.find(
        (item) => item.roleId === roleId,
      )!

    await assert.rejects(
      async () =>
        fixture.command({
          type: 'role.archive',
          roleId: fixture.roleId,
          expectedReadinessVersion: (await readinessOf(fixture.roleId)).version,
        }),
      /ROLE_IN_TEAM/,
    )
    const loose = await enableTestRole(fixture, '团队外')
    await fixture.command({
      type: 'role.archive',
      roleId: loose,
      expectedReadinessVersion: (await readinessOf(loose)).version,
    })
    await assert.rejects(
      () =>
        fixture.command({
          type: 'team.save',
          expectedVersion: 0,
          name: '新团队',
          roleIds: [loose],
          coordinatorRoleId: loose,
        }),
      /ROLE_ARCHIVED/,
    )
  } finally {
    await fixture.cleanup()
  }
})
