import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ClaudeAdapter } from '../src/cli/claude-adapter.js'
import { claudeJsonSchema } from '../src/cli/claude-json-schema.js'
import {
  humanOutputJsonSchema,
  parseStructuredHumanOutput,
} from '../src/cli/structured-human-output.js'

test('Claude人工请求以实际结构化结果产生请求，不伪造MCP工具调用', () => {
  const adapter = new ClaudeAdapter({
    permission: 'workspace-write',
    humanRequests: true,
  })

  const args = adapter.buildArgs('测试', 'stdin')
  assert.equal(args[args.indexOf('--json-schema') + 1], humanOutputJsonSchema())
  assert.match(
    args[args.indexOf('--append-system-prompt') + 1]!,
    /根对象必须包含 outcome/,
  )
  const payload = { kind: 'plan', title: '受控方案', summary: '仅本次计划' }

  const events = adapter.parseEvents(
    JSON.stringify({
      type: 'result',
      session_id: 'session-test',
      result: '',
      structured_output: { outcome: payload },
    }),
  )

  assert.equal(events.length, 1)
  const event = events[0]!
  assert.equal(event.type, 'result')
  if (event.type !== 'result') throw new Error('MISSING_RESULT')
  assert.deepEqual(event.humanRequest, payload)
  assert.equal(event.sessionId, 'session-test')
  assert.equal('toolCalls' in event, false)
})

test('结构化请求无效时不能当执行成功；正常完成仍保留实际回答，旧独立入口行为不变', () => {
  assert.equal(
    parseStructuredHumanOutput({ kind: 'plan', title: '缺少摘要' }).type,
    'error',
  )

  const completed = parseStructuredHumanOutput({
    outcome: { kind: 'result', answer: '实际完成内容' },
  })

  assert.deepEqual(completed, { type: 'result', answer: '实际完成内容' })

  assert.deepEqual(
    parseStructuredHumanOutput({
      outcome: { kind: 'incomplete', answer: '文件未修改' },
    }),
    {
      type: 'result',
      answer: '文件未修改',
      incomplete: 'RUN_TASK_INCOMPLETE',
    },
  )

  const legacy = new ClaudeAdapter().parseEvents(
    JSON.stringify({
      type: 'result',
      result: '旧入口回答',
      structured_output: { kind: 'plan' },
    }),
  )

  assert.ok(
    legacy.some(
      (event) => event.type === 'result' && event.answer === '旧入口回答',
    ),
  )
  assert.equal(
    legacy.some((event) => event.type === 'result' && !!event.humanRequest),
    false,
  )
})

test('Claude传输schema使用根对象、兼容子集；完整长度限制仍在返回边界，字段名不会被当关键字删除', () => {
  const schema = JSON.parse(humanOutputJsonSchema())
  assert.equal(schema.type, 'object')
  assert.equal(schema.$schema, undefined)
  assert.ok(schema.properties.outcome.anyOf)
  assert.equal(JSON.stringify(schema).includes('"maxLength":'), false)
  assert.equal(
    parseStructuredHumanOutput({
      outcome: { kind: 'result', answer: 'x'.repeat(200001) },
    }).type,
    'error',
  )
  assert.deepEqual(
    claudeJsonSchema({
      type: 'object',
      properties: { maximum: { type: 'string', maxLength: 10 } },
    }),
    {
      type: 'object',
      properties: {
        maximum: { type: 'string', description: '(maxLength=10)' },
      },
    },
  )
})

test('只有主理人的 Claude 执行能输出派活，成员提交同样内容按无效结果处理', () => {
  const request = { target: 'dev', objective: '目标', instruction: '要求' }
  const output = { outcome: { kind: 'dispatch', request } }
  const lead = parseStructuredHumanOutput(output, { teamDispatch: true })
  assert.equal(lead.type, 'result')
  assert.deepEqual(lead.type === 'result' && lead.teamDispatch, request)
  assert.equal(parseStructuredHumanOutput(output).type, 'error')
  assert.match(humanOutputJsonSchema({ teamDispatch: true }), /expectedOutput/)
  assert.doesNotMatch(humanOutputJsonSchema(), /expectedOutput/)

  const args = new ClaudeAdapter({
    permission: 'workspace-write',
    humanRequests: true,
    teamDispatch: true,
  }).buildArgs('测试', 'stdin')

  assert.equal(
    args[args.indexOf('--json-schema') + 1],
    humanOutputJsonSchema({ teamDispatch: true }),
  )
  assert.match(
    args[args.indexOf('--append-system-prompt') + 1]!,
    /kind=dispatch|"kind":"dispatch"/,
  )
})

test('定时任务与产品方案只在本次执行有权使用时可以输出，原始参数交给内核核对', () => {
  const schedule = {
    outcome: { kind: 'schedule', request: { action: 'list' } },
  }

  const spec = {
    outcome: {
      kind: 'spec',
      request: {
        title: '方案',
        summary: '摘要',
        specPath: 'spec.md',
        ticketsPath: 'tickets',
      },
    },
  }

  const requestTools = ['schedule_manage', 'request_spec_approval'] as const
  const parsed = parseStructuredHumanOutput(schedule, { requestTools })
  assert.deepEqual(parsed.type === 'result' && parsed.appRequest, {
    tool: 'schedule_manage',
    input: { action: 'list' },
  })
  const submitted = parseStructuredHumanOutput(spec, { requestTools })
  assert.equal(
    submitted.type === 'result' && submitted.appRequest?.tool,
    'request_spec_approval',
  )
  assert.equal(parseStructuredHumanOutput(schedule).type, 'error')
  assert.equal(parseStructuredHumanOutput(spec).type, 'error')

  const args = new ClaudeAdapter({
    permission: 'workspace-write',
    humanRequests: true,
    requestTools,
  }).buildArgs('测试', 'stdin')

  const instructions = args[args.indexOf('--append-system-prompt') + 1]!
  assert.match(instructions, /"kind":"schedule"/)
  assert.match(instructions, /"kind":"spec"/)
  assert.match(args[args.indexOf('--json-schema') + 1]!, /ticketsPath/)
})
