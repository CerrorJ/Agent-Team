// 假的 codex app-server：按行收发 JSON-RPC，按测试给出的剧本应答。
// 消息形状取自真实 codex-cli 0.172.0（由本机回环假模型端点驱动录得）。
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const { script, log } = JSON.parse(process.argv[2])
const thread = 'thread-1'
let threadId = thread
let turnId = 'turn-1'

// 测试需要几条消息在同一批数据里到达时先攒起来。
let held
const send = (message) => {
  const line = JSON.stringify(message) + '\n'
  if (held === undefined) process.stdout.write(line)
  else held += line
}

const record = (entry) => appendFileSync(log, JSON.stringify(entry) + '\n')

const turn = (status, error = null) => ({ id: turnId, status, error })

const notify = (method, params) =>
  send({ method, params: { threadId, turnId, ...params } })

const wait = (ms) => new Promise((done) => setTimeout(done, ms))

const defaults = {
  initialize: [{ reply: { userAgent: 'agent_team/0.172.0 (Test 1.0)' } }],
  'config/read': [{ reply: { config: { model: 'configured-model' } } }],
  'model/list': [{ reply: { data: [] } }],
  'thread/start': [{ reply: { thread: { id: thread } } }],
  'thread/resume': [{ resumed: true }],
  'turn/start': [{ started: true }],
  'turn/steer': [{ reply: {} }, { echo: true }],
  'turn/interrupt': [{ reply: {} }, { end: 'interrupted' }],
  end: [{ exit: 0 }],
}

const steps = {
  background: async () => {
    // 真正的同组子进程，独立设置退出上限，测试异常也不会永久驻留。
    const child = spawn(
      process.execPath,
      ['-e', "process.send('ready'); setTimeout(()=>process.exit(),15000)"],
      { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
    )
    await once(child, 'message')
    record({ background: child.pid })
  },
  reply: (result, message) => send({ id: message.id, result }),
  refuse: (text, message) =>
    send({ id: message.id, error: { code: -32600, message: text } }),
  resumed: (_, message) => {
    threadId = message.params.threadId
    send({ id: message.id, result: { thread: { id: threadId } } })
  },
  started: (_, message) => {
    send({ id: message.id, result: { turn: turn('inProgress') } })
    notify('turn/started', { turn: turn('inProgress') })
  },
  echo: (_, message) =>
    notify('item/completed', {
      item: {
        type: 'userMessage',
        id: `user-${message.id}`,
        clientId: message.params.clientUserMessageId,
        content: message.params.input,
      },
    }),
  notify: ([method, params]) => notify(method, params),
  delta: ([itemId, delta]) =>
    notify('item/agentMessage/delta', { itemId, delta }),
  answer: ([id, text]) =>
    notify('item/completed', { item: { type: 'agentMessage', id, text } }),
  end: (status) => notify('turn/completed', { turn: turn(status) }),
  fail: (error) => notify('turn/completed', { turn: turn('failed', error) }),
  raw: (message) => send(message),
  stderr: (text) => process.stderr.write(text + '\n'),
  wait: (ms) => wait(ms),
  exit: (code) => process.exit(code),
  together: (items, message) => {
    held = ''
    for (const step of items) apply(step, message)
    process.stdout.write(held)
    held = undefined
  },
}

const apply = (step, message) => {
  const [name, value] = Object.entries(step)[0]
  return steps[name](value, message)
}

const play = async (key, message) => {
  for (const step of script[key] ?? defaults[key] ?? [])
    await apply(step, message)
}

record({ started: process.pid, cwd: process.cwd() })
const lines = createInterface({ input: process.stdin })
lines.on('line', (line) => {
  const message = JSON.parse(line)
  record(message)
  if (message.method) void play(message.method, message)
})
lines.on('close', () => void play('end', {}))
