import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createKernel, type EmbeddedKernel } from '../src/kernel/kernel.js'
import {
  backupInspectionSchema,
  feishuRestoreStatusSchema,
  projectFeishuStatusSchema,
  type ProjectFeishuInput,
} from '../src/kernel/protocol.js'
import {
  issueCommand,
  localKernelFixture,
  readSnapshot,
} from './helpers/local-kernel-fixture.js'
import {
  ask,
  controlledFeishu,
  quietPeriod,
  until,
} from './helpers/restore-fixture.js'

const project = async (kernel: EmbeddedKernel, input: ProjectFeishuInput) =>
  projectFeishuStatusSchema.parse(
    await ask(kernel, { method: 'feishu.project', input }),
  )

const restoredStatus = async (kernel: EmbeddedKernel) =>
  feishuRestoreStatusSchema.parse(
    await ask(kernel, {
      method: 'feishu.restore',
      input: { action: 'status' },
    }),
  )

/** 原工作台已关联话题群，并各有一个已送达、一个尚无回执的对话，此时生成备份。 */
const setup = async () => {
  const feishu = controlledFeishu()

  const fixture = await localKernelFixture(
    async () => ({ answer: 'unused' }),
    feishu.options,
  )

  const { kernel, projectId } = fixture

  const roleId = await fixture.command({
    type: 'role.save',
    expectedVersion: 0,
    name: '话题机器人',
    slug: `role-${randomUUID().replaceAll('-', '')}`,
    responsibility: '受控渠道测试',
    cli: 'codex',
    model: '',
    permission: 'read-only',
    feishu: {
      appId: 'cli_0123456789abcdef',
      tenantKey: 'synthetic-tenant',
      ownerOpenId: 'ou_owner',
      chatId: 'oc_role',
      credentialRef: `feishu-${randomUUID()}`,
      enabled: true,
    },
  })

  const createTask = (title: string, target = kernel) =>
    issueCommand(target, {
      type: 'task.create',
      projectId,
      roleId,
      title,
      goal: title,
      acceptanceCriteria: '人工核对',
    })

  const role = (await fixture.snapshot()).roles.find(
    (item) => item.id === roleId,
  )!

  await project(kernel, {
    action: 'bind',
    projectId,
    version: 0,
    roleId,
    bindingId: role.feishuBinding!.id,
    chatId: 'oc_team',
  })
  const delivered = await createTask('已有回执')
  await until(() => feishu.count('publish') === 1)
  feishu.online = false
  const missing = await createTask('备份后才送达')
  const backupDirectory = join(fixture.directory, 'backup')
  await ask(kernel, {
    method: 'workspace.backup',
    backupId: randomUUID(),
    targetDirectory: backupDirectory,
  })

  const preview = backupInspectionSchema.parse(
    await ask(kernel, { method: 'workspace.backup.inspect', backupDirectory }),
  )

  const targetDirectory = join(fixture.directory, 'candidate')

  const open = (
    input: { silent?: boolean; dataDirectory?: string } = {},
  ): EmbeddedKernel =>
    createKernel({
      ...feishu.options,
      dataDirectory: targetDirectory,
      sourceCommit: 'a'.repeat(40),
      execute: async () => ({ answer: 'unused' }),
      ...input,
    })

  return {
    feishu,
    fixture,
    projectId,
    roleId,
    delivered,
    missing,
    preview,
    targetDirectory,
    createTask,
    open,
    prepare: async () => {
      await ask(kernel, {
        method: 'workspace.restore',
        backupDirectory,
        targetDirectory,
        expectedManifestDigest: preview.manifestDigest,
      })
      await kernel.shutdown()
    },
  }
}

// 各用例独占目录与受控传输，可并行等待投递定时器。
describe('恢复旧工作台的项目话题投递', { concurrency: true }, () => {
  test('备份后首帖已送达再恢复：激活与重启均零远端调用，确认后不补发，显式同步才重发', async () => {
    const f = await setup()
    const { feishu, projectId, roleId } = f
    let restored: EmbeddedKernel | undefined
    try {
      assert.deepEqual(f.preview.feishu, {
        requiresConfirmation: true,
        workspace: false,
        roles: 1,
        projects: 1,
        deliveredMessages: 1,
        missingReceipts: 1,
      })
      // 原时间线在备份之后送达了首帖，候选库对此一无所知。
      feishu.online = true
      await until(() => feishu.count('publish') === 2)
      const original = feishu.calls.filter((call) => call.kind === 'publish')
      await f.prepare()
      feishu.calls.length = 0

      restored = f.open({ silent: true })
      await quietPeriod()
      await ask(restored, { method: 'kernel.activate' })
      await quietPeriod()
      assert.deepEqual(feishu.calls, [])
      await restored.shutdown()
      // 状态随数据库保留：宿主漏传静默参数或日后普通重启也不会放行。
      restored = f.open()
      const status = await restoredStatus(restored)
      assert.deepEqual(status.pending.map((item) => item.target.kind).sort(), [
        'project',
        'role',
      ])
      const view = await project(restored, { action: 'status', projectId })
      assert.equal(view.group?.state, 'disconnected')
      assert.equal(view.group?.error, 'FEISHU_RESTORE_UNCONFIRMED')

      const change = { projectId, version: view.version }
      const sync = { ...change, action: 'sync' as const, taskIds: [f.missing] }

      const kernel = restored

      const refused = [
        () => project(kernel, sync),
        () => project(kernel, { ...change, action: 'reconnect' }),
        () =>
          ask(kernel, {
            method: 'feishu.role.connect',
            roleId,
            expectedRoleVersion: 1,
          }),
      ]

      for (const request of refused)
        await assert.rejects(request, /FEISHU_RESTORE_UNCONFIRMED/)
      const fresh = await f.createTask('恢复后新建', restored)
      await quietPeriod()
      assert.deepEqual(feishu.calls, [])

      const confirm = (restoreId: string) =>
        ask(restored!, {
          method: 'feishu.restore',
          input: {
            action: 'confirm',
            restoreId,
            targets: [{ kind: 'project', projectId }],
          },
        })

      await assert.rejects(confirm(randomUUID()), /VERSION_CONFLICT/)
      await confirm(status.restoreId!)
      await until(() => feishu.count('publish') === 1)
      await confirm(status.restoreId!)
      await quietPeriod()
      assert.equal(feishu.count('publish'), 1)
      assert.equal(feishu.count('update'), 0)

      const topics = (await project(restored, { action: 'status', projectId }))
        .topics

      const topic = (id: string) => topics.find((item) => item.taskId === id)
      assert.ok(topic(fresh)?.messageId)
      assert.ok(topic(f.delivered)?.messageId)
      assert.equal(topic(f.missing)?.messageId, null)
      assert.equal(topic(f.missing)?.error, 'FEISHU_DELIVERY_UNCERTAIN')
      // 项目确认不连带放行角色私聊。
      assert.deepEqual(
        (await restoredStatus(restored)).pending.map((item) => item.target),
        [{ kind: 'role', roleId }],
      )
      await project(restored, sync)
      await until(() => feishu.count('publish') === 2)
      assert.ok(
        !original.some((call) => call.uuid === feishu.calls.at(-1)?.uuid),
      )
    } finally {
      await restored?.shutdown()
      await f.fixture.cleanup()
    }
  })

  test('备份后群已解绑：未确认时零调用且可直接解除；确认后群校验失败也不投递', async () => {
    const f = await setup()
    const { feishu, projectId } = f
    let restored: EmbeddedKernel | undefined
    try {
      await project(f.fixture.kernel, {
        action: 'unbind',
        projectId,
        version: 1,
      })
      await f.prepare()
      feishu.calls.length = 0
      feishu.online = true
      feishu.groupValid = false
      restored = f.open({ silent: true })
      await ask(restored, { method: 'kernel.activate' })
      await quietPeriod()
      assert.deepEqual(feishu.calls, [])
      const { restoreId } = await restoredStatus(restored)
      await ask(restored, {
        method: 'feishu.restore',
        input: {
          action: 'confirm',
          restoreId: restoreId!,
          targets: [{ kind: 'project', projectId }],
        },
      })
      await f.createTask('触发投递检查', restored)
      await until(() => feishu.count('verify') > 0)
      await quietPeriod()
      assert.equal(feishu.count('publish') + feishu.count('update'), 0)
    } finally {
      await restored?.shutdown()
      await f.fixture.cleanup()
    }
  })

  test('未确认的旧关联可在本地解除，不产生远端调用，待确认项随之消失', async () => {
    const f = await setup()
    let restored: EmbeddedKernel | undefined
    try {
      await f.prepare()
      f.feishu.calls.length = 0
      f.feishu.online = true
      restored = f.open()
      await project(restored, {
        action: 'unbind',
        projectId: f.projectId,
        version: 1,
      })
      assert.equal(
        (await restoredStatus(restored)).pending.some(
          (item) => item.target.kind === 'project',
        ),
        false,
      )
      await quietPeriod()
      assert.deepEqual(f.feishu.calls, [])
    } finally {
      await restored?.shutdown()
      await f.fixture.cleanup()
    }
  })

  test('候选激活失败后撤销：候选零远端调用，旧工作台继续正常投递且不重复', async () => {
    const f = await setup()
    const { feishu } = f
    let previous: EmbeddedKernel | undefined
    try {
      await f.prepare()
      feishu.calls.length = 0
      feishu.online = true
      const candidate = f.open({ silent: true })
      assert.equal((await readSnapshot(candidate)).tasks.length, 2)
      await quietPeriod()
      await candidate.shutdown()
      assert.deepEqual(feishu.calls, [])

      previous = f.open({ dataDirectory: f.fixture.dataDirectory })
      await ask(previous, {
        method: 'workspace.restore.abort',
        targetDirectory: f.targetDirectory,
        discardCandidate: true,
      })
      assert.equal((await restoredStatus(previous)).restoreId, null)
      await until(() => feishu.count('publish') === 1)
      await quietPeriod()
      assert.equal(feishu.count('publish'), 1)
      assert.equal(feishu.count('update'), 0)
    } finally {
      await previous?.shutdown()
      await f.fixture.cleanup()
    }
  })
})
