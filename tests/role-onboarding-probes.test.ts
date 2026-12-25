import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { startCliProbe } from '../src/kernel/cli-check-process.js'
import { readCliModels } from '../src/kernel/cli-model-probe.js'
import { readPairingMessage } from '../src/kernel/feishu-role-pairing.js'

test('CLI 目录只投影选择项，过滤隐藏项、默认别名、非法参数与账户信息', () => {
  assert.deepEqual(
    readCliModels(
      'codex',
      JSON.stringify({
        id: 2,
        result: {
          data: [
            {
              model: 'gpt-demo',
              displayName: 'Demo',
              account: 'sensitive-value',
            },
            { model: 'hidden', hidden: true },
            { model: '--flag' },
          ],
        },
      }),
    ),
    [{ id: 'gpt-demo', name: 'Demo' }],
  )
  assert.deepEqual(
    readCliModels(
      'claude',
      JSON.stringify({
        type: 'control_response',
        response: {
          request_id: 'linepin-model-catalog',
          subtype: 'success',
          response: {
            models: [
              { value: 'default', displayName: 'Recommended' },
              { value: 'sonnet', displayName: 'Sonnet' },
            ],
          },
        },
      }),
    ),
    [{ id: 'sonnet', name: 'Sonnet' }],
  )
})

test('强度档位取自 CLI 对每个模型的说明，未说明与不支持分开表示', () => {
  const codex = (data: unknown) =>
    readCliModels('codex', JSON.stringify({ id: 2, result: { data } }))

  assert.deepEqual(
    codex([
      {
        model: 'gpt-a',
        isDefault: true,
        supportedReasoningEfforts: [
          { reasoningEffort: 'low' },
          { reasoningEffort: 'ultra' },
          { reasoningEffort: '--unsafe' },
        ],
      },
      { model: 'gpt-b' },
    ]),
    [
      {
        id: 'gpt-a',
        name: 'gpt-a',
        efforts: ['low', 'ultra'],
        isDefault: true,
      },
      { id: 'gpt-b', name: 'gpt-b' },
    ],
  )

  const models = [
    { value: 'default', resolvedModel: 'claude-x' },
    {
      value: 'opus',
      resolvedModel: 'claude-x',
      supportsEffort: true,
      supportedEffortLevels: ['low', 'max'],
    },
    { value: 'small', resolvedModel: 'claude-y', supportsEffort: false },
  ]

  assert.deepEqual(
    readCliModels(
      'claude',
      JSON.stringify({
        type: 'control_response',
        response: {
          request_id: 'linepin-model-catalog',
          subtype: 'success',
          response: { models },
        },
      }),
    ),
    [
      { id: 'opus', name: 'opus', efforts: ['low', 'max'], isDefault: true },
      { id: 'small', name: 'small', efforts: [] },
    ],
  )
})

test('关闭内核时先等模型握手进程自行退出，避免与强制终止竞争', async () => {
  let exited = false

  const probe = startCliProbe(
    { cli: 'claude', check: 'models' },
    {
      cwd: process.cwd(),
      onEnded: () => {
        exited = true
      },
      spawn: () =>
        spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
          stdio: ['pipe', 'pipe', 'pipe'],
        }),
      terminate: () => assert.fail('命令完成握手并关闭输入后应自然退出'),
    },
  )

  assert.equal(await probe.stop(), true)
  assert.equal(exited, true)
  assert.equal((await probe.result).exitCode, 0)
})

test('飞书关联只接受扫码账户的私聊验证码，返回该租户和会话', () => {
  const sender = {
    sender_type: 'user',
    sender_id: { open_id: 'ou_owner' },
    tenant_key: 'tenant',
  }

  const message = {
    chat_type: 'p2p',
    chat_id: 'oc_selected',
    message_type: 'text',
    content: '{"text":"123456"}',
  }

  assert.deepEqual(
    readPairingMessage({ sender, message }, 'ou_owner', '123456'),
    {
      tenantKey: 'tenant',
      chatId: 'oc_selected',
    },
  )
  assert.equal(
    readPairingMessage({ sender, message }, 'ou_other', '123456'),
    undefined,
  )
  assert.equal(
    readPairingMessage({ sender, message }, 'ou_owner', '000000'),
    undefined,
  )
  assert.equal(
    readPairingMessage(
      { sender, message: { ...message, chat_type: 'group' } },
      'ou_owner',
      '123456',
    ),
    undefined,
  )
})
