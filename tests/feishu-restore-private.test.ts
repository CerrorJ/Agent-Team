import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { FeishuDeliveryLedger } from '../src/kernel/feishu-delivery.js'
import { FeishuRestoreStore } from '../src/kernel/feishu-restore-store.js'
import { FeishuStore } from '../src/kernel/feishu-store.js'
import { RoleFeishuStore } from '../src/kernel/role-feishu-store.js'
import { flushRoleFeishuNotification } from '../src/kernel/role-feishu-notifications.js'
import { flushFeishuNotification } from '../src/kernel/feishu-notifications.js'
import { taskSchema } from '../src/kernel/business-contracts.js'
import type { FeishuTransport } from '../src/kernel/feishu-transport.js'
import { workspaceFixture } from './helpers/run-fixture.js'
import { syntheticBinding } from './helpers/role-feishu-fixture.js'

const terminal = {
  status: 'succeeded',
  processState: 'confirmed_ended',
} as const

/** 一个走工作台私聊的任务和一个绑定角色私聊的角色，均含有回执与缺回执的旧记录。 */
const setup = () => {
  const { store, database, run } = workspaceFixture({ persistRun: false })

  const {
    version: _v,
    id: _i,
    updatedAt: _u,
    ...fields
  } = syntheticBinding('b')

  const channel = new FeishuStore(store)
  const roles = new RoleFeishuStore(store)
  const roleBinding = syntheticBinding('a')

  const role = {
    ...run.roleSnapshot,
    id: randomUUID(),
    feishuBinding: roleBinding,
  }

  const original = store.get('tasks', run.taskId, taskSchema)
  const quiet = { ...original, id: randomUUID() }
  const roleTask = { ...original, id: randomUUID(), roleId: role.id }

  const oldRun = {
    ...run,
    ...terminal,
    id: randomUUID(),
    taskId: roleTask.id,
    roleSnapshot: role,
  }

  const lostRun = { ...oldRun, id: randomUUID(), attempt: 2 }
  store.transaction(() => {
    channel.save({ ...fields, type: 'feishu.save', expectedVersion: 0 })
    store.addTask(quiet)
    store.addRole(role)
    store.addTask(roleTask)
    store.addRun(oldRun)
    store.addRun(lostRun)
  })
  channel.delivered({
    bindingVersion: 1,
    taskId: original.id,
    sequence: 1,
    messageId: 'om_task',
  })
  roles.delivered({
    bindingId: roleBinding.id,
    runId: oldRun.id,
    sequence: 1,
    messageId: 'om_run',
  })

  const calls: string[] = []

  const transport: FeishuTransport = {
    start: async () => {},
    close: () => {},
    state: () => 'connected',
    send: async ({ uuid }) => {
      calls.push('send')
      return `om_${uuid}`
    },
    update: async ({ messageId }) => {
      calls.push(messageId)
    },
  }

  return {
    store,
    database,
    calls,
    original,
    quiet,
    roleTask,
    role,
    lostRun,
    restore: new FeishuRestoreStore(store),
    flushRole: () =>
      flushRoleFeishuNotification({
        ledger: new FeishuDeliveryLedger(),
        store,
        binding: roleBinding,
        transport,
      }),
    flushTask: () =>
      flushFeishuNotification({
        ledger: new FeishuDeliveryLedger(),
        store,
        binding: channel.binding()!,
        transport,
      }),
  }
}

test('确认私聊恢复后不回放旧状态、不补发缺回执消息，只随恢复后的新变化投递', async (t) => {
  const f = setup()
  t.after(() => f.database.close())
  const { store, restore, calls, role } = f
  const restoreId = randomUUID()
  store.transaction(() => restore.mark({ restoreId, backupId: randomUUID() }))
  const target = { kind: 'role' as const, roleId: role.id }
  assert.deepEqual(
    restore.status().pending.map((item) => ({
      kind: item.target.kind,
      delivered: item.deliveredMessages,
      missing: item.missingReceipts,
    })),
    [
      { kind: 'workspace', delivered: 1, missing: 1 },
      { kind: 'role', delivered: 1, missing: 1 },
    ],
  )
  assert.throws(
    () => restore.assertConfirmed(target),
    /FEISHU_RESTORE_UNCONFIRMED/,
  )
  assert.throws(
    () =>
      restore.confirm({
        action: 'confirm',
        restoreId,
        targets: [{ kind: 'role', roleId: randomUUID() }],
      }),
    /NOT_FOUND/,
  )
  restore.confirm({
    action: 'confirm',
    restoreId,
    targets: [target, { kind: 'workspace' }],
  })
  restore.assertConfirmed(target)
  assert.deepEqual(restore.status().pending, [])
  for (let round = 0; round < 3; round++) {
    await f.flushRole()
    await f.flushTask()
  }
  assert.deepEqual(calls, [])

  // 恢复后的变化：旧角色任务更新原卡片，新执行首发，缺回执的旧 Run 始终封存。
  store.transaction(() => {
    store.updateTask({ ...f.roleTask, version: 2, status: 'done' })
    store.addRun({ ...f.lostRun, id: randomUUID(), attempt: 3 })
  })
  for (let round = 0; round < 3; round++) await f.flushRole()
  assert.deepEqual(calls.sort(), ['om_run', 'send'])

  calls.length = 0
  store.transaction(() =>
    store.updateTask({ ...f.original, version: 2, status: 'done' }),
  )
  await f.flushTask()
  assert.deepEqual(calls, ['om_task'])
  // 缺回执的工作台任务再有变化时提示人工核对，而不是新建消息。
  store.transaction(() =>
    store.updateTask({ ...f.quiet, version: 2, status: 'done' }),
  )
  await assert.rejects(f.flushTask(), /FEISHU_DELIVERY_UNCERTAIN/)
  assert.deepEqual(calls, ['om_task'])
})

test('再次恢复会重新要求确认；没有旧关联的工作台不写入任何标记', (t) => {
  const f = setup()
  t.after(() => f.database.close())
  const { store, restore } = f

  const mark = (restoreId: string) =>
    store.transaction(() => restore.mark({ restoreId, backupId: randomUUID() }))

  const [first, second] = [randomUUID(), randomUUID()]
  const targets = [{ kind: 'workspace' as const }]
  mark(first)
  restore.confirm({ action: 'confirm', restoreId: first, targets })
  assert.equal(restore.isPending(targets[0]!), false)
  mark(second)
  assert.equal(restore.isPending(targets[0]!), true)
  assert.throws(
    () => restore.confirm({ action: 'confirm', restoreId: first, targets }),
    /VERSION_CONFLICT/,
  )

  const plain = workspaceFixture()
  t.after(() => plain.database.close())
  const empty = new FeishuRestoreStore(plain.store)
  const before = plain.store.snapshot().cursor
  plain.store.transaction(() =>
    empty.mark({ restoreId: first, backupId: second }),
  )
  assert.equal(plain.store.snapshot().cursor, before)
  assert.deepEqual(empty.status().pending, [])
})
