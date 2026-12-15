import assert from 'node:assert/strict'
import { test } from 'node:test'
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
