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
