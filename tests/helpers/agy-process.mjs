// 取自 agy 1.5.18 与本机模拟模型的交互。只记录测试构造的输入。
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const [, , scene, log] = process.argv
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
let sessionId = 'current'
let previous
const update = (value, session = sessionId) =>
  send({
    method: 'session/update',
    params: { sessionId: session, update: value },
  })
const chunk = (text, session) =>
  update(
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    session,
  )
const tool = (status, name = 'mcp_agent_team_request_plan_review') =>
  update({
    sessionUpdate: status === 'in_progress' ? 'tool_call' : 'tool_call_update',
    toolCallId: name,
    name,
    status,
    rawInput: { toolSummary: '说明', title: '标题', summary: '摘要' },
  })
const prompt = (id) => {
  if (scene === 'early-exit') {
    if (previous) process.exit(1)
    previous = id
    chunk('无关消息', 'other')
    setTimeout(() => process.exit(0), 60)
    return
  }
  if (scene === 'cancel') {
    previous = id
    return
  }
  if (scene === 'tool') {
    tool('in_progress')
    tool('completed')
    return
  }
  if (scene === 'failed-tool') {
    tool('failed')
    tool('completed', 'mcp_other_request_plan_review')
  }
  if (scene === 'steer' || scene === 'disconnect' || scene === 'reject') {
    if (!previous) {
      previous = id
      chunk('第一段')
      return
    }
    if (scene === 'disconnect') process.exit(0)
    if (scene === 'reject') {
      send({ id, error: { code: -32602, message: 'invalid params' } })
      id = previous
    } else send({ id: previous, result: { stopReason: 'end_turn' } })
  }
  chunk('无关消息', 'other')
  update({ sessionUpdate: 'usage_update', used: 12, size: 200 })
  chunk('第二段')
  send({
    id,
    result: {
      stopReason: scene === 'limit' ? 'max_tokens' : 'end_turn',
      usage: { totalTokens: 38, inputTokens: 30, outputTokens: 8 },
    },
  })
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const { jsonrpc, id, method, params } = JSON.parse(line)
  if (jsonrpc !== '2.0') process.exit(1)
  appendFileSync(log, line + '\n')
  switch (method) {
    case 'initialize':
      return send({
        id,
        result: {
          protocolVersion: 1,
          agentInfo: { version: scene === 'old' ? '1.4.0' : '1.5.18' },
          agentCapabilities: { sessionCapabilities: { resume: {} } },
        },
      })
    case 'session/resume':
      sessionId = params.sessionId
      chunk('旧内容')
      return send({ id, result: {} })
    case 'session/new':
      send({
        id: 99,
        method: 'session/request_permission',
        params: { sessionId },
      })
      return send({ id, result: { sessionId } })
    case 'session/set_config_option':
      return send({ id, result: {} })
    case 'session/prompt':
      return prompt(id)
    case 'session/cancel':
      return send({ id: previous, result: { stopReason: 'cancelled' } })
  }
})
