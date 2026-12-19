import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { workspaceFixture } from './helpers/run-fixture.js'
import {
  syntheticBinding,
  addWaitingRoleRun,
  syntheticAction,
} from './helpers/role-feishu-fixture.js'
import { WorkspaceService } from '../src/kernel/workspace-service.js'
import { RoleFeishuRuntime } from '../src/kernel/role-feishu-runtime.js'
import { ProjectFeishuStore } from '../src/kernel/project-feishu-store.js'
import { RoleFeishuStore } from '../src/kernel/role-feishu-store.js'
import { flushProjectCard } from '../src/kernel/project-feishu-notifications.js'
import { taskSchema } from '../src/kernel/business-contracts.js'
import type { FeishuTransport } from '../src/kernel/feishu-transport.js'
import { HumanStore } from '../src/kernel/human-store.js'

const setup = () => {
  const fixture = workspaceFixture({ persistRun: false })
  const { store } = fixture
  const binding = syntheticBinding('a')
  const old = addWaitingRoleRun({ fixture, binding })
  const projectId = old.run.projectId
  const channel = new ProjectFeishuStore(store)

  const sent: {
    root?: string
    chatId: string
    content: string
    uuid: string
  }[] = []

  const updates: string[] = []

  const transport: FeishuTransport = {
    start: async () => {},
    close: () => {},
    state: () => 'connected',
    send: async () => {
      throw new Error('private')
    },
    update: async (input) => {
      updates.push(input.messageId)
    },
    topics: {
      verify: async (chatId) => ({ chatId, name: '测试群' }),
      create: async () => 'oc_team',
      publish: async (input) => {
        sent.push(input)
        return { messageId: `om_${sent.length}`, threadId: 'omt_topic' }
      },
    },
  }

  let callback: (event: unknown) => unknown = () => undefined
  const service = new WorkspaceService({ store, dataDirectory: 'unused' })

  const runtime = new RoleFeishuRuntime({
    store,
    service,
    credentials: async () => 'fake',
    factory: (options) => {
      callback = options.onAction
      return transport
    },
  })

  const invoke = (event: unknown) =>
    (callback(event) as { toast: { type: string } }).toast.type

  const bind = {
    action: 'bind' as const,
    projectId,
    version: 0,
    roleId: old.role.id,
    bindingId: binding.id,
    chatId: 'oc_team',
  }

  const flush = () =>
    flushProjectCard({ store, route: channel.route(projectId)!, transport })

  const close = async () => {
    runtime.close()
    await runtime.drain()
    await service.shutdown()
    fixture.database.close()
  }

  return {
    fixture,
    channel,
    old,
    projectId,
    sent,
    updates,
    transport,
    invoke,
    bind,
    flush,
    close,
    runtime,
    dispatch: runtime.projects.dispatch.bind(runtime.projects),
  }
}

test('后关联不触碰旧任务，子任务跟随根，新对话同名隔离，解除后不回退私聊，同群按需复用', async (t) => {
  const {
    fixture,
    old,
    channel,
    bind,
    dispatch,
    flush,
    close,
    sent,
    updates,
    projectId,
  } = setup()

  t.after(close)
  const { store } = fixture
  assert.equal((await dispatch(bind)).topics.length, 0)
  const initial = store.get('tasks', old.run.taskId, taskSchema)

  const create = (parentTaskId: string | null = null) => {
    const task = { ...initial, id: randomUUID(), parentTaskId }
    store.transaction(() => store.addTask(task))
    return task
  }

  create(initial.id)
  await flush()
  assert.equal(sent.length, 0)
  const first = create()
  create(first.id)
  const second = create()
  for (let i = 0; i < 3; i++) await flush()
  assert.deepEqual(
    sent.map((item) => item.root),
    [undefined, 'om_1', undefined],
  )
  assert.equal(new RoleFeishuStore(store).pending(old.binding).length, 0)

  const sync = {
    action: 'sync' as const,
    projectId,
    version: 1,
    taskIds: [initial.id],
  }

  await assert.rejects(
    dispatch({ ...sync, taskIds: [initial.id, randomUUID()] }),
  )
  assert.equal(channel.topics(channel.route(projectId)!).length, 2)
  await dispatch(sync)
  await dispatch(sync)
  await flush()
  assert.equal(sent.length, 4)
  assert.ok(!sent[3]!.content.includes(initial.goal))
  await dispatch({ action: 'unbind', projectId, version: 1 })
  create()
  assert.equal(new RoleFeishuStore(store).pending(old.binding).length, 0)
  await assert.rejects(dispatch(sync))
  assert.equal((await dispatch({ ...bind, version: 2 })).topics.length, 0)
  store.transaction(() =>
    store.updateTask({ ...second, status: 'done', version: 2 }),
  )
  await dispatch({ ...sync, version: 3, taskIds: [second.id] })
  await flush()
  assert.deepEqual(updates, ['om_3'])
  assert.equal(sent.length, 4)
})

test('只接受当前项目、卡片和所有者的回调，重复事件仅处理一次', async (t) => {
  const {
    channel,
    fixture,
    old,
    bind,
    dispatch,
    flush,
    invoke,
    close,
    projectId,
  } = setup()

  t.after(close)
  await dispatch(bind)
  await dispatch({
    action: 'sync',
    projectId,
    version: 1,
    taskIds: [old.run.taskId],
  })
  await flush()
  const binding = channel.binding(channel.route(projectId)!)
  const raw = syntheticAction({ ...old, binding })

  const event = {
    ...raw,
    context: { open_chat_id: binding.chatId, open_message_id: 'om_1' },
  }

  assert.equal(invoke(raw), 'error')
  assert.equal(
    invoke({
      ...event,
      context: { ...event.context, open_chat_id: 'oc_other' },
    }),
    'error',
  )
  assert.equal(
    invoke({
      ...event,
      context: { ...event.context, open_message_id: 'om_other' },
    }),
    'error',
  )
  assert.equal(
    invoke({ ...event, operator: { ...raw.operator, open_id: 'ou_other' } }),
    'error',
  )
  assert.equal(invoke(event), 'success')
  assert.equal(invoke(event), 'success')
  assert.equal(
    new HumanStore(fixture.store).get(old.request.id).status,
    'rejected',
  )
  await dispatch({ action: 'unbind', projectId, version: 1 })
  assert.equal(invoke(event), 'error')
})

test('断网后使用相同请求恢复，超过去重期限不再重发，换群后旧选择失效', async (t) => {
  const {
    fixture,
    transport,
    bind,
    dispatch,
    close,
    old,
    projectId,
    flush,
    sent,
  } = setup()

  t.after(close)
  await dispatch(bind)

  const sync = {
    action: 'sync' as const,
    projectId,
    version: 1,
    taskIds: [old.run.taskId],
  }

  await dispatch(sync)
  const publish = transport.topics!.publish
  transport.topics!.publish = async (input) => {
    sent.push(input)
    throw new Error('offline')
  }
  await assert.rejects(flush(), /FEISHU_NETWORK_FAILED/)
  await dispatch({ action: 'reconnect', projectId, version: 1 })
  await assert.rejects(flush(), /FEISHU_NETWORK_FAILED/)
  assert.deepEqual(sent[1], sent[0])
  fixture.database.exec('UPDATE project_cards SET started=1')
  transport.topics!.publish = publish
  await dispatch({ action: 'reconnect', projectId, version: 1 })
  await assert.rejects(flush(), /FEISHU_DELIVERY_UNCERTAIN/)
  assert.equal(sent.length, 2)
  await dispatch({ action: 'unbind', projectId, version: 1 })
  assert.equal(
    (await dispatch({ ...bind, chatId: 'oc_other', version: 2 })).topics.length,
    0,
  )
  await dispatch({ ...sync, version: 3 })
  await flush()
  assert.equal(sent[2]?.chatId, 'oc_other')
  assert.notEqual(sent[2]?.uuid, sent[0]?.uuid)
})

test('关联期间不允许抢占已用群，未关联时不启动凭据连接，试运行不建话题', async (t) => {
  const {
    fixture,
    bind,
    dispatch,
    close,
    old,
    projectId,
    flush,
    sent,
    runtime,
  } = setup()

  t.after(close)
  runtime.projects.restore()
  assert.deepEqual(runtime.status(old.role.id).connections, [])
  const other = randomUUID()
  const { store } = fixture
  store.transaction(() =>
    store.addProject({
      name: '第二个项目',
      id: other,
      version: 1,
      repositoryPath: 'other',
      gitUrl: '',
      defaultBranch: 'main',
      createdAt: new Date().toISOString(),
    }),
  )
  await dispatch(bind)
  await assert.rejects(
    dispatch({ ...bind, projectId: other }),
    /FEISHU_GROUP_IN_USE/,
  )
  await assert.rejects(
    dispatch({
      action: 'sync',
      projectId,
      version: 1,
      taskIds: [randomUUID()],
    }),
  )
  const initial = store.get('tasks', old.run.taskId, taskSchema)
  store.transaction(() =>
    store.addTask({ ...initial, id: randomUUID(), purpose: 'role_trial' }),
  )
  await flush()
  assert.equal(sent.length, 0)
})

test('项目恢复独立于角色私聊，未授权飞书的执行者也能更新原话题', async (t) => {
  const { runtime, fixture, bind, dispatch, close, sent, updates, projectId } =
    setup()

  t.after(close)
  await dispatch(bind)
  runtime.close()
  await runtime.drain()
  const { store, run } = fixture
  const original = store.get('tasks', run.taskId, taskSchema)
  const task = { ...original, id: randomUUID() }
  store.transaction(() => store.addTask(task))
  assert.equal(sent.length, 0)
  runtime.projects.restore()

  const waitFor = async (done: () => boolean) => {
    for (let n = 0; n < 100 && !done(); n++)
      await new Promise((resolve) => setTimeout(resolve, 50))
    assert.ok(done())
  }

  await waitFor(() => sent.length > 0)
  assert.equal(sent[0]?.chatId, 'oc_team')
  assert.equal(
    (await dispatch({ action: 'status', projectId })).topics[0]?.messageId,
    'om_1',
  )
  store.transaction(() =>
    store.updateTask({ ...task, version: 2, status: 'done' }),
  )
  await waitFor(() => updates.length > 0)
  assert.deepEqual(updates, ['om_1'])
  assert.equal(sent.length, 1)
})
