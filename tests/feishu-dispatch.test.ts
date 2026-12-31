import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { CliRunResult } from '../src/cli/types.js'
import type { RunCliOptions } from '../src/cli/runner.js'
import { findDefaultProject } from '../src/kernel/default-project.js'
import type { FeishuTransport } from '../src/kernel/feishu-transport.js'
import { HumanStore } from '../src/kernel/human-store.js'
import { RoleFeishuRuntime } from '../src/kernel/role-feishu-runtime.js'
import { WorkspaceService } from '../src/kernel/workspace-service.js'
import { WorkspaceStore } from '../src/kernel/workspace-store.js'
import { runSchema, taskSchema } from '../src/kernel/business-contracts.js'
import { syntheticBinding } from './helpers/role-feishu-fixture.js'

type Reply = (options: RunCliOptions) => Promise<CliRunResult>

interface Sent {
  content: string
  replyTo?: { messageId: string; inThread: boolean } | undefined
  root?: string | undefined
  chatId: string
}

/** 合成飞书渠道和 CLI 执行端口，只验证派活规则，不冒充真实租户联调。 */
const setup = async (t: TestContext, answer?: Reply) => {
  const directory = realpathSync.native(
    mkdtempSync(join(tmpdir(), 'feishu-dispatch-')),
  )

  const database = new DatabaseSync(':memory:')
  const store = new WorkspaceStore(database)
  const prompts: RunCliOptions[] = []
  const sent: Sent[] = []
  const notices: string[] = []
  const updates: { messageId: string; content: string }[] = []

  const service = new WorkspaceService({
    store,
    dataDirectory: directory,
    execute: async (options) => {
      prompts.push(options)
      options.onProcessStart?.(process.pid)
      return (
        answer?.(options) ?? {
          answer: `第 ${String(prompts.length)} 次结果`,
          sessionId: 'session-1',
        }
      )
    },
  })

  const binding = syntheticBinding('a')

  const role = {
    id: randomUUID(),
    version: 1,
    name: '助手',
    responsibility: '处理日常任务',
    cli: 'codex' as const,
    model: '',
    permission: 'workspace-write' as const,
    skills: [],
    feishuBinding: binding,
    createdAt: new Date().toISOString(),
  }

  store.transaction(() => store.addRole(role))

  let receive: (raw: unknown) => void = () => undefined
  let act: (raw: unknown) => unknown = () => undefined

  const transport: FeishuTransport = {
    start: async () => {},
    close: () => {},
    state: () => 'connected',
    send: async (input) => {
      sent.push(input)
      return `om_card${String(sent.length)}`
    },
    reply: async (input) => {
      notices.push(input.text)
    },
    update: async (input) => {
      updates.push(input)
    },
    topics: {
      verify: async (chatId) => ({ chatId, name: '话题群' }),
      create: async () => 'oc_team',
      publish: async (input) => {
        sent.push(input)
        return {
          messageId: `om_card${String(sent.length)}`,
          threadId: 'omt_1',
        }
      },
    },
  }

  const runtime = new RoleFeishuRuntime({
    store,
    service,
    credentials: async () => 'fake',
    factory: (options) => {
      receive = (raw) => options.onMessage?.(raw)
      act = options.onAction
      return transport
    },
  })

  t.after(async () => {
    runtime.close()
    await service.shutdown()
    await runtime.drain()
    database.close()
    rmSync(directory, { recursive: true, force: true })
  })
  runtime.restore()
  await new Promise((resolve) => setImmediate(resolve))

  const say = (text: string, options: Record<string, unknown> = {}) => {
    const message_id = `om_${randomUUID()}`

    const raw = {
      app_id: binding.appId,
      tenant_key: binding.tenantKey,
      sender: {
        sender_type: 'user',
        sender_id: { open_id: options.sender ?? binding.ownerOpenId },
      },
      message: {
        message_id,
        chat_id: binding.chatId,
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text }),
        ...((options.message as object | undefined) ?? {}),
      },
    }

    receive(raw)
    return { messageId: message_id, again: () => receive(raw) }
  }

  const tasks = () => store.list('tasks', taskSchema)
  const runs = () => store.list('runs', runSchema)

  const settled = (count: number) =>
    waitFor(
      () =>
        runs().length === count &&
        runs().every(
          (run) => !['queued', 'preparing', 'running'].includes(run.status),
        ),
    )

  return {
    directory,
    store,
    service,
    runtime,
    binding,
    role,
    prompts,
    sent,
    notices,
    updates,
    say,
    tasks,
    runs,
    settled,
    act: (raw: unknown) => act(raw),
  }
}

const waitFor = async (done: () => boolean): Promise<void> => {
  for (let n = 0; n < 200 && !done(); n++)
    await new Promise((resolve) => setTimeout(resolve, 25))
  assert.ok(done(), '等待超时')
}

test('启动后机器人自动在线；私聊一句话即在默认工作目录执行，引用追问续接同一会话', async (t) => {
  const kit = await setup(t)
  const first = kit.say('整理一下今天的待办\n按优先级排序')
  first.again()
  await kit.settled(1)
  assert.equal(kit.tasks().length, 1)
  assert.equal(kit.tasks()[0]!.title, '整理一下今天的待办')
  assert.equal(kit.tasks()[0]!.projectId, findDefaultProject(kit.store)!.id)
  assert.equal(kit.prompts[0]!.cwd, join(kit.directory, 'workspace'))

  await waitFor(() => kit.sent.length === 1)
  assert.deepEqual(kit.sent[0]!.replyTo, {
    messageId: first.messageId,
    inThread: false,
  })
  await waitFor(() =>
    [...kit.sent, ...kit.updates].some((item) =>
      item.content.includes('第 1 次结果'),
    ),
  )

  kit.say('再补充明天的', { message: { root_id: first.messageId } })
  await kit.settled(2)
  assert.equal(kit.tasks().length, 1)
  assert.equal(kit.prompts[1]!.sessionId, 'session-1')
  assert.match(kit.prompts[1]!.prompt, /再补充明天的/)

  kit.say('另一件事')
  await kit.settled(3)
  assert.equal(kit.tasks().length, 2)
  assert.deepEqual(kit.notices, [])
})

test('只认所有者本人和已关联的会话，其他消息不执行也不回应', async (t) => {
  const kit = await setup(t)
  kit.say('别人发的', { sender: 'ou_other' })
  kit.say('陌生私聊', { message: { chat_id: 'oc_other' } })
  kit.say('没关联的群', {
    message: { chat_id: 'oc_group', chat_type: 'group' },
  })
  assert.deepEqual([kit.tasks().length, kit.notices.length], [0, 0])
})

test('可在原话题切换引擎；拒绝空任务、附件和不支持的命令', async (t) => {
  const kit = await setup(t)
  kit.say('/claude')
  kit.say('/status')
  kit.say('', {
    message: { message_type: 'image', content: '{"image_key":"k"}' },
  })
  assert.equal(kit.tasks().length, 0)
  assert.equal(kit.notices.length, 3)
  assert.match(kit.notices[0]!, /后面写下任务/)
  assert.match(kit.notices[2]!, /只能处理文字/)

  const first = kit.say('/claude 看看状态')
  await kit.settled(1)
  assert.equal(kit.runs()[0]!.roleSnapshot.cli, 'claude')
  assert.equal(kit.tasks()[0]!.goal, '看看状态')
  kit.say('/codex 换一个', { message: { root_id: first.messageId } })
  await kit.settled(2)
  assert.equal(kit.tasks().length, 1)
  assert.equal(kit.runs()[1]!.roleSnapshot.cli, 'codex')
  assert.equal(kit.runs()[1]!.workDirectory, kit.runs()[0]!.workDirectory)
})

test('执行中拒绝追问，卡片按钮可以停止；停止只认所有者和本次执行的会话', async (t) => {
  const kit = await setup(
    t,
    ({ signal }) =>
      new Promise((_, reject) =>
        signal!.addEventListener('abort', () => reject(new Error('aborted'))),
      ),
  )

  const first = kit.say('耗时任务')
  await waitFor(() => kit.runs()[0]?.status === 'running')
  kit.say('好了吗', { message: { root_id: first.messageId } })
  assert.match(kit.notices[0]!, /还在执行/)

  const stop = (open_id: string) =>
    kit.act({
      event_id: randomUUID(),
      app_id: kit.binding.appId,
      tenant_key: kit.binding.tenantKey,
      operator: { open_id, tenant_key: kit.binding.tenantKey },
      context: { open_chat_id: kit.binding.chatId },
      action: {
        value: {
          action: 'stop',
          runId: kit.runs()[0]!.id,
          bindingId: kit.binding.id,
        },
      },
    }) as { toast: { type: string } }

  assert.equal(stop('ou_other').toast.type, 'error')
  assert.equal(kit.runs()[0]!.status, 'running')
  assert.equal(stop(kit.binding.ownerOpenId).toast.type, 'success')
  await waitFor(() => kit.runs()[0]!.status === 'stopped')
})

test('没填澄清卡片而直接发消息时，作废原问题并带着新消息续接', async (t) => {
  const kit = await setup(t, async ({ sessionId }) =>
    sessionId
      ? { answer: '按新说明完成', sessionId }
      : {
          answer: '',
          sessionId: 'session-ask',
          humanRequest: {
            kind: 'clarification',
            request: {
              title: '确认格式',
              intro: '需要确认',
              questions: [
                {
                  id: 'format',
                  prompt: '用什么格式？',
                  options: [
                    { id: 'a', label: '表格' },
                    { id: 'b', label: '列表' },
                  ],
                },
              ],
            },
          },
        },
  )

  const first = kit.say('写一份报告')
  await waitFor(() => kit.runs()[0]?.status === 'waiting_input')
  kit.say('用表格，中文写', { message: { root_id: first.messageId } })
  await waitFor(() => kit.runs()[1]?.status === 'succeeded')
  assert.equal(new HumanStore(kit.store).list()[0]!.status, 'cancelled')
  assert.equal(kit.prompts[1]!.sessionId, 'session-ask')
  assert.match(kit.prompts[1]!.prompt, /用表格，中文写/)
})

test('话题群：发话题即开对话，回复进同一话题；每轮另发卡片，上一轮卡片定格', async (t) => {
  const kit = await setup(t)
  const projectId = randomUUID()
  kit.store.transaction(() =>
    kit.store.addProject({
      id: projectId,
      version: 1,
      name: '项目',
      repositoryPath: kit.directory,
      gitAtRegistration: false,
      gitUrl: '',
      defaultBranch: 'main',
      createdAt: new Date().toISOString(),
    }),
  )
  await kit.runtime.projects.dispatch({
    action: 'bind',
    projectId,
    version: 0,
    roleId: kit.role.id,
    bindingId: kit.binding.id,
    chatId: 'oc_team',
  })
  const group = { chat_id: 'oc_team', chat_type: 'group', thread_id: 'omt_1' }

  const mentions = [
    { key: '@_user_1', name: '助手', id: { open_id: 'ou_bot' } },
  ]

  const first = kit.say('@_user_1 修一下登录', {
    message: { ...group, mentions },
  })

  await kit.settled(1)
  assert.equal(kit.tasks()[0]!.projectId, projectId)
  assert.equal(kit.tasks()[0]!.goal, '修一下登录')
  await waitFor(() => kit.sent.length === 1)
  assert.equal(kit.sent[0]!.root, first.messageId)

  const second = kit.say('@_user_1 顺便加测试', {
    message: { ...group, mentions, root_id: first.messageId },
  })

  await kit.settled(2)
  await waitFor(() => kit.sent.length === 2)
  assert.equal(kit.tasks().length, 1)
  assert.equal(kit.sent[1]!.root, second.messageId)
  assert.ok(kit.updates.some((item) => item.messageId === 'om_card1'))

  const topics = await kit.runtime.projects.dispatch({
    action: 'status',
    projectId,
  })

  assert.equal(topics.topics[0]?.messageId, 'om_card2')
})
