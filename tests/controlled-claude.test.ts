import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ClaudeAdapter } from '../src/cli/claude-adapter.js'
import { executionModel } from '../src/kernel/model-runtime.js'
import { workspaceFixture } from './helpers/run-fixture.js'

test('Claude 可写角色有完整工具并沿用本机配置，只读角色只能读取', () => {
  const adapter = new ClaudeAdapter({ permission: 'workspace-write' })

  const args = adapter.buildArgs('测试', 'stdin', {
    model: 'test-model',
    reasoningEffort: 'low',
  })

  assert.ok(args.includes('--dangerously-skip-permissions'))
  for (const flag of ['--restricted', '--safe-mode', '--tools', '--settings'])
    assert.equal(args.includes(flag), false)
  assert.equal(args.includes('--setting-sources'), false)

  const read = new ClaudeAdapter({ permission: 'read-only' }).buildArgs(
    '测试',
    'stdin',
  )

  assert.equal(read[read.indexOf('--tools') + 1], 'Read,Glob,Grep')
  assert.equal(read[read.indexOf('--permission-mode') + 1], 'dontAsk')
  assert.ok(read.includes('--strict-mcp-config'))
  assert.equal(read.includes('--dangerously-skip-permissions'), false)

  // 自定义模型服务不读本机配置：其中的端点会覆盖角色的端点，把密钥发到别处。
  const custom = new ClaudeAdapter({
    permission: 'workspace-write',
    customProvider: true,
  }).buildArgs('测试', 'stdin')

  assert.equal(custom[custom.indexOf('--setting-sources') + 1], '')
  assert.ok(
    new ClaudeAdapter()
      .buildArgs('旧入口', 'stdin')
      .includes('--dangerously-skip-permissions'),
  )
})

test('CLI 来自角色快照，Claude 角色不会交给 Codex，也不注入空模型环境', async () => {
  const { database, run } = workspaceFixture()
  try {
    const runtime = await executionModel({
      ...run,
      roleSnapshot: { ...run.roleSnapshot, cli: 'claude' },
    })

    assert.equal(runtime.adapter.id, 'claude')
    assert.deepEqual(runtime.env, {})
  } finally {
    database.close()
  }
})

test('原生提问和权限通过 stdio 双向返回。沿用只读、默认和调度限制', () => {
  const args = new ClaudeAdapter({
    permission: 'workspace-write',
    nativeApproval: true,
  }).buildArgs('', 'stdin')

  assert.equal(args[args.indexOf('--permission-prompts') + 1], 'host')
  assert.equal(args[args.indexOf('--permission-prompt-tool') + 1], 'stdio')
  assert.ok(!args.includes('--dangerously-skip-permissions'))
  assert.ok(args.includes('CronCreate,CronDelete,CronList'))
  for (const adapter of [
    new ClaudeAdapter({ permission: 'read-only', nativeApproval: true }),
    new ClaudeAdapter({ permission: 'workspace-write' }),
  ])
    assert.ok(
      !adapter.buildArgs('', 'stdin').includes('--permission-prompt-tool'),
    )
})

test('正常退出中的工具拒绝单独标记，跳过提问与有效业务请求走原流程', () => {
  const adapter = new ClaudeAdapter({
    permission: 'workspace-write',
    humanRequests: true,
  })

  const reply = (tool_name: string, outcome: unknown) =>
    adapter.parseEvents(
      JSON.stringify({
        type: 'result',
        is_error: false,
        result: 'output',
        structured_output: { outcome },
        permission_denials: [{ tool_name, tool_input: { secret: 'ignored' } }],
      }),
    )[0]

  const complete = { kind: 'result', answer: '没有完成编辑' }
  assert.deepEqual(reply('Edit', complete), {
    type: 'result',
    answer: complete.answer,
    incomplete: 'RUN_TOOL_DENIED',
  })
  assert.deepEqual(reply('AskUserQuestion', complete), {
    type: 'result',
    answer: complete.answer,
  })

  const request = reply('Edit', {
    kind: 'plan',
    title: '待确认',
    summary: '只请求确认',
  })

  assert.ok(request?.type === 'result' && request.humanRequest?.kind === 'plan')
  assert.ok(!request.incomplete)
})
