import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import * as Lark from '@larksuiteoapi/node-sdk'
import { AxiosError, type AxiosAdapter, type AxiosResponse } from 'axios'
import { workspaceFixture } from './helpers/run-fixture.js'
import {
  addWaitingRoleRun,
  syntheticBinding,
} from './helpers/role-feishu-fixture.js'
import {
  taskSchema,
  type RoleVersion,
} from '../src/kernel/business-contracts.js'
import {
  feishuStatusSchema,
  roleFeishuStatusSchema,
  type FeishuBinding,
} from '../src/kernel/feishu-contracts.js'
import {
  FeishuTransportError,
  type FeishuFailureKind,
} from '../src/kernel/feishu-delivery-errors.js'
import {
  deliveryCounts,
  FeishuDeliveryLedger,
} from '../src/kernel/feishu-delivery.js'
import { createFeishuHttp } from '../src/kernel/feishu-http.js'
import {
  flushFeishuNotification,
  workspaceDeliveries,
} from '../src/kernel/feishu-notifications.js'
import { FeishuRuntime } from '../src/kernel/feishu-runtime.js'
import { FeishuStore } from '../src/kernel/feishu-store.js'
import {
  messageTransport,
  type FeishuTransport,
} from '../src/kernel/feishu-transport.js'
import {
  flushRoleFeishuNotification,
  roleDeliveries,
} from '../src/kernel/role-feishu-notifications.js'
import { RoleFeishuRuntime } from '../src/kernel/role-feishu-runtime.js'
import { WorkspaceService } from '../src/kernel/workspace-service.js'

type Fixture = ReturnType<typeof workspaceFixture>

/** 首发总是成功；更新按消息编号返回预设故障。 */
const controlledTransport = () => {
  const failures = new Map<string, FeishuFailureKind | Error>()
  const updates: string[] = []
  const contents: string[] = []
  let sent = 0
  let connected = true

  const transport: FeishuTransport = {
    start: async () => {},
    close: () => {},
    state: () => (connected ? 'connected' : 'reconnecting'),
    send: async () => `om_${++sent}`,
    update: async ({ messageId, content }) => {
      updates.push(messageId)
      const failure = failures.get(messageId)
      if (failure instanceof Error) throw failure
      if (failure) throw new FeishuTransportError(failure)
      contents.push(content)
    },
  }

  return {
    transport,
    failures,
    updates,
    contents,
    disconnect: () => {
      connected = false
    },
  }
}

const touch = (fixture: Fixture, taskId: string, title: string) => {
  const task = fixture.store.get('tasks', taskId, taskSchema)
  fixture.store.transaction(() =>
    fixture.store.updateTask({ ...task, version: task.version + 1, title }),
  )
}

/** 同一绑定下 count 张已送达的卡片，随后全部产生新状态；编号依次为 om_1、om_2… */
const roleScenario = async (count: number) => {
  const fixture = workspaceFixture({ persistRun: false })
  const binding = syntheticBinding('a')
  const control = controlledTransport()
  const clock = { now: 0 }
  const ledger = new FeishuDeliveryLedger(() => clock.now)
  const runs = [addWaitingRoleRun({ fixture, binding })]
  while (runs.length < count)
    runs.push(addWaitingRoleRun({ fixture, binding, role: runs[0]!.role }))

  const flush = () =>
    flushRoleFeishuNotification({
      store: fixture.store,
      binding,
      transport: control.transport,
      ledger,
    })

  const counts = () =>
    deliveryCounts({ ledger, ...roleDeliveries(fixture.store, binding) })

  for (let index = 0; index < count; index++) await flush()
  assert.equal(counts().pending, 0)
  runs.forEach(({ run }, index) =>
    touch(fixture, run.taskId, `新状态${index + 1}`),
  )
  return { ...control, fixture, clock, runs, flush, counts }
}

test('角色通知：首条消息已不存在时次条照常更新，且不再占用后续轮次', async () => {
  const scenario = await roleScenario(2)
  try {
    scenario.failures.set('om_1', 'gone')
    await assert.rejects(scenario.flush(), /FEISHU_NETWORK_FAILED/)
    await scenario.flush()
    assert.deepEqual(scenario.updates, ['om_1', 'om_2'])
    assert.match(scenario.contents[0]!, /新状态2/)
    // 即使时间流逝且任务又有新状态，已不存在的消息也不再请求，更不会另发新卡。
    scenario.clock.now += 24 * 60 * 60 * 1000
    touch(scenario.fixture, scenario.runs[0]!.run.taskId, '更新的状态')
    await scenario.flush()
    assert.equal(scenario.updates.length, 2)
    assert.deepEqual(scenario.counts(), {
      pending: 1,
      retrying: 0,
      failed: 1,
      uncertain: 0,
    })
  } finally {
    scenario.fixture.database.close()
  }
})

test('角色通知：平台拒绝的内容不自动重试，状态变化后以最新状态再试一次', async () => {
  const scenario = await roleScenario(1)
  try {
    scenario.failures.set('om_1', 'rejected')
    await assert.rejects(scenario.flush())
    scenario.clock.now += 24 * 60 * 60 * 1000
    await scenario.flush()
    assert.equal(scenario.updates.length, 1)
    assert.equal(scenario.counts().failed, 1)
    scenario.failures.clear()
    touch(scenario.fixture, scenario.runs[0]!.run.taskId, '修正后的状态')
    assert.equal(scenario.counts().retrying, 1)
    await scenario.flush()
    assert.match(scenario.contents[0]!, /修正后的状态/)
    assert.equal(scenario.counts().pending, 0)
  } finally {
    scenario.fixture.database.close()
  }
})

test('角色通知：暂时失败按指数退避并封顶，恢复后补发最新状态', async () => {
  const scenario = await roleScenario(1)

  // 推进时钟直到再次请求，返回实际等待秒数。
  const waitForAttempt = async () => {
    const before = scenario.updates.length
    let seconds = 0
    while (scenario.updates.length === before) {
      scenario.clock.now += 1000
      seconds++
      await scenario.flush().catch(() => undefined)
    }
    return seconds
  }

  try {
    scenario.failures.set('om_1', 'transient')
    await assert.rejects(scenario.flush())
    assert.equal(scenario.counts().retrying, 1)
    const waits: number[] = []
    while (waits.length < 9) waits.push(await waitForAttempt())
    assert.deepEqual(waits, [5, 10, 20, 40, 80, 160, 320, 600, 600])
    touch(scenario.fixture, scenario.runs[0]!.run.taskId, '恢复时的状态')
    scenario.failures.clear()
    await waitForAttempt()
    assert.match(scenario.contents[0]!, /恢复时的状态/)
    assert.equal(scenario.counts().pending, 0)
  } finally {
    scenario.fixture.database.close()
  }
})

test('断网或凭据失效暂停整条连接而不逐条判死，恢复后全部送达', async () => {
  const scenario = await roleScenario(3)
  const ids = ['om_1', 'om_2', 'om_3']
  try {
    for (const id of ids) scenario.failures.set(id, 'connection')
    await assert.rejects(scenario.flush())
    // 暂停期内不再逐条撞同一个故障。
    await scenario.flush()
    assert.equal(scenario.updates.length, 1)
    for (let second = 0; second < 1800; second++) {
      scenario.clock.now += 1000
      await scenario.flush().catch(() => undefined)
    }
    assert.ok(scenario.updates.length < 80)
    assert.deepEqual(new Set(scenario.updates), new Set(ids))
    assert.equal(scenario.counts().failed, 0)
    assert.equal(scenario.counts().retrying, 3)
    scenario.failures.clear()
    scenario.clock.now += 30_000
    for (const _ of ids) await scenario.flush()
    assert.equal(scenario.counts().pending, 0)
  } finally {
    scenario.fixture.database.close()
  }
})

test('长连接中断时的未知错误按连接故障处理，不增加消息自身的退避', async () => {
  const scenario = await roleScenario(1)
  try {
    scenario.failures.set('om_1', new Error('SYNTHETIC_UNKNOWN'))
    scenario.disconnect()
    await assert.rejects(scenario.flush(), /SYNTHETIC_UNKNOWN/)
    scenario.failures.clear()
    scenario.clock.now += 1000
    await scenario.flush()
    assert.equal(scenario.counts().pending, 0)
  } finally {
    scenario.fixture.database.close()
  }
})

const workspaceScenario = () => {
  const fixture = workspaceFixture()
  const channel = new FeishuStore(fixture.store)

  const { id, version, updatedAt, ...configuration } = syntheticBinding('c')

  fixture.store.transaction(() =>
    channel.save({
      ...configuration,
      type: 'feishu.save',
      expectedVersion: 0,
    }),
  )
  const task = fixture.store.get('tasks', fixture.run.taskId, taskSchema)
  const second = { ...task, id: randomUUID(), title: '第二项' }
  fixture.store.transaction(() => fixture.store.addTask(second))
  return { fixture, binding: channel.binding()!, first: task, second }
}

test('工作区通知：首条永久失败、次条成功；超期首发不被退避中的消息掩盖', async () => {
  const { fixture, binding, first, second } = workspaceScenario()
  const { transport, failures, updates, contents } = controlledTransport()
  const ledger = new FeishuDeliveryLedger(() => 0)

  const flush = () =>
    flushFeishuNotification({
      store: fixture.store,
      binding,
      transport,
      ledger,
    })

  const counts = () =>
    deliveryCounts({ ledger, ...workspaceDeliveries(fixture.store, binding) })

  try {
    await flush()
    await flush()
    assert.equal(counts().pending, 0)
    touch(fixture, first.id, '首条新状态')
    touch(fixture, second.id, '次条新状态')
    failures.set('om_1', 'gone')
    await assert.rejects(flush())
    await flush()
    assert.deepEqual(updates, ['om_1', 'om_2'])
    assert.match(contents[0]!, /次条新状态/)
    fixture.database
      .prepare(
        `UPDATE feishu_messages SET message_id=NULL,sequence=0,create_started_at=?
        WHERE task_id=?`,
      )
      .run(new Date(Date.now() - 56 * 60 * 1000).toISOString(), second.id)
    await assert.rejects(flush(), /FEISHU_DELIVERY_UNCERTAIN/)
    assert.deepEqual(counts(), {
      pending: 2,
      retrying: 0,
      failed: 1,
      uncertain: 1,
    })
  } finally {
    fixture.database.close()
  }
})

const waitUntil = async (ready: () => boolean) => {
  for (let index = 0; index < 400 && !ready(); index++) await delay(20)
  assert.ok(ready())
}

test('渠道状态给出失败数量且不含正文，重新连接后再尝试一次', async () => {
  const { fixture, first, second } = workspaceScenario()
  const { transport, failures, updates } = controlledTransport()

  const service = new WorkspaceService({
    store: fixture.store,
    dataDirectory: 'unused',
  })

  const runtime = new FeishuRuntime({
    store: fixture.store,
    service,
    credentials: async () => 'synthetic-only',
    factory: () => transport,
  })

  const updated = (id: string) => updates.filter((item) => item === id).length

  const messageOf = (taskId: string) =>
    String(
      fixture.database
        .prepare('SELECT message_id FROM feishu_messages WHERE task_id=?')
        .get(taskId)?.message_id,
    )

  try {
    await runtime.connect()
    await waitUntil(() => runtime.status().pendingNotifications === 0)
    // 服务启动会更新在途执行，首发先后不固定，按任务查出各自的消息。
    const blocked = messageOf(first.id)
    const healthy = messageOf(second.id)
    failures.set(blocked, 'gone')
    touch(fixture, first.id, '不得出现在状态中')
    touch(fixture, second.id, '不得出现在状态中')
    await waitUntil(() => updated(healthy) === 1)
    await waitUntil(() => runtime.status().pendingNotifications === 1)
    const status = feishuStatusSchema.parse(runtime.status())
    assert.equal(status.failedNotifications, 1)
    assert.equal(status.retryingNotifications, 0)
    assert.equal(status.uncertainNotifications, 0)
    assert.equal(status.errorCode, 'FEISHU_NETWORK_FAILED')
    assert.equal(JSON.stringify(status).includes('不得出现'), false)
    failures.clear()
    await runtime.connect()
    await waitUntil(() => runtime.status().pendingNotifications === 0)
    await runtime.drain()
    assert.equal(updated(blocked), 2)
    assert.equal(runtime.status().errorCode, null)
  } finally {
    runtime.close()
    await runtime.drain()
    await service.shutdown()
    fixture.database.close()
  }
})

const roleRuntime = (
  fixture: Fixture,
  credentials: () => Promise<string>,
  transport: FeishuTransport,
) => {
  const service = new WorkspaceService({
    store: fixture.store,
    dataDirectory: 'unused',
  })

  const runtime = new RoleFeishuRuntime({
    store: fixture.store,
    service,
    credentials,
    factory: () => transport,
  })

  const close = async () => {
    runtime.close()
    await runtime.drain()
    await service.shutdown()
  }

  return { runtime, close }
}

const connect = (runtime: RoleFeishuRuntime, role: RoleVersion) =>
  runtime.connect({ roleId: role.id, expectedRoleVersion: role.version })

test('角色渠道：一条失败不影响同连接的其他卡片，状态字段符合公开契约', async () => {
  const fixture = workspaceFixture({ persistRun: false })
  const binding: FeishuBinding = syntheticBinding('a')
  const a = addWaitingRoleRun({ fixture, binding })
  const b = addWaitingRoleRun({ fixture, binding, role: a.role })
  const { transport, failures, updates } = controlledTransport()

  const { runtime, close } = roleRuntime(
    fixture,
    async () => 'synthetic-only',
    transport,
  )

  const status = () => runtime.status(a.role.id).connections[0]!
  try {
    await connect(runtime, a.role)
    await waitUntil(() => status().pendingNotifications === 0)
    failures.set('om_1', 'rejected')
    touch(fixture, a.run.taskId, '首条')
    touch(fixture, b.run.taskId, '次条')
    await waitUntil(() => updates.includes('om_2'))
    await waitUntil(() => status().pendingNotifications === 1)
    const parsed = roleFeishuStatusSchema.parse(runtime.status(a.role.id))
    assert.equal(parsed.connections[0]!.failedNotifications, 1)
  } finally {
    await close()
    fixture.database.close()
  }
})

test('凭据通道过载与凭据缺失在角色渠道中分别报告', async () => {
  const fixture = workspaceFixture({ persistRun: false })
  const a = addWaitingRoleRun({ fixture, binding: syntheticBinding('a') })
  let code = 'CREDENTIAL_CHANNEL_BUSY'

  const { runtime, close } = roleRuntime(
    fixture,
    async () => {
      throw new Error(code)
    },
    controlledTransport().transport,
  )

  const errorCode = () => runtime.status(a.role.id).connections[0]!.errorCode
  try {
    await assert.rejects(connect(runtime, a.role), /CREDENTIAL_CHANNEL_BUSY/)
    assert.equal(errorCode(), 'CREDENTIAL_CHANNEL_BUSY')
    code = 'SYNTHETIC_MISSING'
    await assert.rejects(connect(runtime, a.role), /FEISHU_NOT_CONFIGURED/)
    assert.equal(errorCode(), 'FEISHU_NOT_CONFIGURED')
  } finally {
    await close()
    fixture.database.close()
  }
})

const quietLogger = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  trace: () => {},
}

/** 走真实 SDK 与 axios 的异常路径，只替换最底层网络适配器。 */
const sdkFailure = async (fail: {
  status?: number
  data?: unknown
  token?: unknown
}): Promise<unknown> => {
  const adapter: AxiosAdapter = async (config) => {
    const token = config.url!.includes('tenant_access_token')

    const response = {
      config,
      headers: {},
      statusText: '',
      status: token ? 200 : (fail.status ?? 0),
      data: token
        ? (fail.token ?? {
            code: 0,
            tenant_access_token: 'synthetic',
            expire: 7200,
          })
        : fail.data,
    } as AxiosResponse

    if (response.status === 200) return response
    throw new AxiosError(
      'synthetic-secret-in-error',
      'ERR_SYNTHETIC',
      config,
      undefined,
      response.status ? response : undefined,
    )
  }

  const client = new Lark.Client({
    // SDK 按应用缓存令牌，每次使用独立应用避免用例互相影响。
    appId: `cli_${randomUUID()}`,
    appSecret: 'synthetic',
    logger: quietLogger,
    httpInstance: createFeishuHttp({ adapter }),
  })

  return messageTransport(client)
    .update({ messageId: 'om_synthetic', content: '{}' })
    .then(
      () => undefined,
      (error: unknown) => error,
    )
}

test('实际SDK异常分类：平台明确答复、暂时失败与连接/凭据故障互不混淆，且不泄漏原文', async () => {
  const cases: [Parameters<typeof sdkFailure>[0], FeishuFailureKind][] = [
    [{ status: 400, data: { code: 230110 } }, 'gone'],
    [{ status: 400, data: { code: 230031 } }, 'gone'],
    [{ status: 200, data: { code: 230011 } }, 'gone'],
    [{ status: 400, data: { code: 230027 } }, 'rejected'],
    [{ status: 400, data: { code: 230020 } }, 'transient'],
    [{ status: 400, data: { code: 1 } }, 'transient'],
    [{ status: 400, data: { code: 99991663 } }, 'connection'],
    [{ status: 502, data: '<html>' }, 'connection'],
    [{}, 'connection'],
    [{ token: { code: 10014, msg: 'synthetic' } }, 'connection'],
  ]

  for (const [input, kind] of cases) {
    const error = await sdkFailure(input)
    assert.ok(error instanceof FeishuTransportError, JSON.stringify(input))
    assert.equal(error.kind, kind, JSON.stringify(input))
    assert.equal(error.message, 'FEISHU_NETWORK_FAILED')
    assert.equal(error.cause, undefined)
  }
  assert.equal(await sdkFailure({ status: 200, data: { code: 0 } }), undefined)
})
