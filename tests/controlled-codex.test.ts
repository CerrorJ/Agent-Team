import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CodexAdapter } from '../src/cli/codex-adapter.js'

test('Codex 可写角色不用沙箱并沿用本机配置，只读角色留在沙箱内', () => {
  const adapter = new CodexAdapter({ permission: 'workspace-write' })

  const args = adapter.buildArgs('测试 & 不解释', 'stdin', {
    model: 'model-id',
  })

  assert.equal(args.at(-1), '-')
  assert.ok(args.includes('--dangerously-bypass-approvals-and-sandbox'))
  assert.equal(args.includes('--sandbox'), false)
  assert.equal(args.includes('--ignore-user-config'), false)

  const read = new CodexAdapter({ permission: 'read-only' }).buildArgs(
    '测试',
    'stdin',
  )

  assert.deepEqual(read.slice(0, 2), ['--sandbox', 'read-only'])
  assert.ok(read.includes('--ignore-user-config'))
  assert.ok(read.includes('--ignore-rules'))
  assert.ok(!read.some((arg) => /bypass|yolo|profile/.test(arg)))
  const resumed = adapter.buildResumeArgs('继续', 'abc-session', 'stdin')
  assert.ok(resumed.includes('resume'))
  assert.ok(resumed.includes('abc-session'))

  // 登录账号连接的云端应用不受沙箱限制，每种启动方式都要关闭。
  for (const args of [
    adapter.buildArgs('测试', 'stdin'),
    resumed,
    adapter.buildCompactPlan('abc-session').args,
  ])
    assert.equal(args[args.indexOf('features.apps=false') - 1], '-c')
})
