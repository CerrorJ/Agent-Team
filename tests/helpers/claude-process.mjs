// 假的 claude -p（stream-json）：按测试给出的剧本应答。
// 消息形状取自真实 Claude Code 2.1.332（由本机回环假模型端点驱动录得）。
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const { script, log } = JSON.parse(process.argv[2])
const session_id = 'claude-session'
const uuids = []

const send = (message) =>
  process.stdout.write(JSON.stringify({ ...message, session_id }) + '\n')

const record = (entry) => appendFileSync(log, JSON.stringify(entry) + '\n')

const lifecycle = (state) => (index) =>
  send({ type: 'command_lifecycle', command_uuid: uuids[index], state })

const respond = (message, response, subtype = 'success') =>
  send({
    type: 'control_response',
    response: { subtype, request_id: message.request_id, response },
  })

const defaults = {
  initialize: [{ version: '2.1.332' }],
  interrupt: [{ failed: '已中断' }],
  end: [{ exit: 0 }],
}

const steps = {
  version: (value, message) => respond(message, { claude_code_version: value }),
  refuse: (_, message) => respond(message, undefined, 'error'),
  started: lifecycle('started'),
  completed: lifecycle('completed'),
  init: () => send({ type: 'system', subtype: 'init', model: 'fake-model' }),
  echo: (index) =>
    send({ type: 'user', isReplay: true, uuid: uuids[index], message: {} }),
  cancelled: (_, message) =>
    send({
      type: 'command_lifecycle',
      command_uuid: message.request.message_uuid,
      state: 'cancelled',
    }),
  tool: (command) =>
    send({
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', id: 'tool', name: 'Bash', input: { command } },
        ],
      },
    }),
  result: (result) =>
    send({
      type: 'result',
      result,
      duration_ms: 100,
      num_turns: 1,
      usage: { input_tokens: 10, output_tokens: 5 },
    }),
  output: (structured_output) =>
    send({ type: 'result', result: '', structured_output }),
  failed: (result) => send({ type: 'result', is_error: true, result }),
  background: (count) =>
    send({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: Array.from({ length: count }, (_, id) => ({ task_id: `${id}` })),
    }),
  raw: (message) => send(message),
  wait: (ms) => new Promise((done) => setTimeout(done, ms)),
  exit: (code) => process.exit(code),
}

const play = async (key, message) => {
  for (const step of script[key] ?? defaults[key] ?? []) {
    const [name, value] = Object.entries(step)[0]
    await steps[name](value, message)
  }
}

/** 用户消息按到达顺序命名为 message-0、message-1……；控制请求用自己的名称。 */
const keyOf = (message) => {
  if (message.type !== 'user') return message.request?.subtype
  return `message-${uuids.push(message.uuid) - 1}`
}

record({ started: process.pid })
const lines = createInterface({ input: process.stdin })
lines.on('line', (line) => {
  const message = JSON.parse(line)
  record(message)
  void play(keyOf(message), message)
})
lines.on('close', () => {
  record({ closed: true })
  void play('end', {})
})
