import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import {
  credentialBindingSchema,
  normalizeProviderUrl,
  type CredentialBinding,
} from '../src/kernel/credential-contracts.js'
import { CredentialChannel } from '../src/kernel/credential-channel.js'
import { executionModel } from '../src/kernel/model-runtime.js'
import { cliEnvironment } from '../src/cli/execution-environment.js'
import { workspaceFixture } from './helpers/run-fixture.js'

const binding: CredentialBinding = {
  reference: `model-${randomUUID()}`,
  provider: 'openai-compatible',
  baseUrl: 'https://provider.invalid/v1',
}

test('凭据绑定拒绝带认证/查询的地址、远端明文和非法引用，允许明确的本机接口', () => {
  assert.equal(
    normalizeProviderUrl('http://127.0.0.1:1234/v1'),
    'http://127.0.0.1:1234/v1',
  )
  for (const baseUrl of [
    'https://user:pass@provider.invalid/v1',
    'https://provider.invalid?token=x',
    'http://provider.invalid/v1',
    'invalid',
  ])
    assert.equal(
      credentialBindingSchema.safeParse({ ...binding, baseUrl }).success,
      false,
    )
  assert.equal(
    credentialBindingSchema.safeParse({
      ...binding,
      reference: '../../credentials',
    }).success,
    false,
  )
})

test('可信宿主凭据通道按请求关联，空回复失败，旧回复不能污染后续请求', async () => {
  const requests: unknown[] = []
  const channel = new CredentialChannel((message) => requests.push(message))
  const first = channel.resolve(binding)
  const request = requests[0] as { id: string }
  assert.equal(
    channel.receive({
      protocolVersion: 1,
      kind: 'host.credential.result',
      id: randomUUID(),
      value: 'wrong',
    }),
    true,
  )
  channel.receive({
    protocolVersion: 1,
    kind: 'host.credential.result',
    id: request.id,
    value: 'synthetic-secret',
  })
  assert.equal(await first, 'synthetic-secret')
  const second = channel.resolve(binding)
  channel.receive({
    protocolVersion: 1,
    kind: 'host.credential.result',
    id: request.id,
    value: 'stale',
  })
  channel.receive({
    protocolVersion: 1,
    kind: 'host.credential.result',
    id: (requests[1] as { id: string }).id,
    value: null,
  })
  await assert.rejects(second, /MODEL_CREDENTIAL_REQUIRED/)
})

const feishuBinding = (index: number) => ({
  reference: `feishu-${randomUUID()}`,
  appId: `cli_${index.toString(16).padStart(16, '0')}`,
})

type HostRequest = { id: string; binding: { appId: string } }

const reply = (channel: CredentialChannel, id: string, value: string | null) =>
  channel.receive({
    protocolVersion: 1,
    kind: 'host.credential.result',
    id,
    value,
  })

const settled = async (promises: Promise<string>[]) =>
  (await Promise.allSettled(promises)).map((result) =>
    result.status === 'fulfilled'
      ? result.value
      : (result.reason as Error).message,
  )

test('超过8个不同应用同时取凭据：在途不超过8个，其余先进先出并全部成功', async () => {
  const requests: HostRequest[] = []

  const channel = new CredentialChannel((message) =>
    requests.push(message as HostRequest),
  )

  const bindings = Array.from({ length: 20 }, (_, index) =>
    feishuBinding(index),
  )

  const results = bindings.map((item) => channel.resolveFeishu(item))
  assert.equal(requests.length, 8)
  for (let index = 0; index < 20; index++) {
    assert.ok(requests.length - index <= 8)
    reply(
      channel,
      requests[index]!.id,
      `secret-${requests[index]!.binding.appId}`,
    )
  }
  assert.deepEqual(
    requests.map((item) => item.binding.appId),
    bindings.map((item) => item.appId),
  )
  assert.deepEqual(
    await Promise.all(results),
    bindings.map((item) => `secret-${item.appId}`),
  )
})

test('凭据队列溢出返回过载码，缺失仍按各自口径报告；宿主发送失败不占用名额', async () => {
  const requests: HostRequest[] = []
  let broken = false

  const channel = new CredentialChannel((message) => {
    if (broken) throw new Error('SYNTHETIC_PORT_CLOSED')
    requests.push(message as HostRequest)
  })

  const accepted = Array.from({ length: 72 }, (_, index) =>
    channel.resolveFeishu(feishuBinding(index)),
  )

  await assert.rejects(
    channel.resolveFeishu(feishuBinding(100)),
    /^Error: CREDENTIAL_CHANNEL_BUSY$/,
  )
  await assert.rejects(
    channel.resolve(binding),
    /^Error: CREDENTIAL_CHANNEL_BUSY$/,
  )
  for (let index = 0; index < 72; index++)
    reply(channel, requests[index]!.id, index ? 'synthetic' : null)
  const results = await settled(accepted)
  assert.equal(results[0], 'FEISHU_NOT_CONFIGURED')
  assert.ok(results.slice(1).every((value) => value === 'synthetic'))
  broken = true

  const failures = Array.from({ length: 12 }, () => channel.resolve(binding))

  assert.deepEqual(
    await settled(failures),
    Array(12).fill('MODEL_CREDENTIAL_REQUIRED'),
  )
  broken = false
  const recovered = channel.resolve(binding)
  reply(channel, requests.at(-1)!.id, 'recovered')
  assert.equal(await recovered, 'recovered')
})

test('凭据应答时限从真正发出时计，迟到回应不影响后续；排队过久报告过载', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const requests: HostRequest[] = []

  const channel = new CredentialChannel((message) =>
    requests.push(message as HostRequest),
  )

  const first = Array.from({ length: 8 }, (_, index) =>
    channel.resolveFeishu(feishuBinding(index)),
  )

  const queued = channel.resolveFeishu(feishuBinding(9))
  context.mock.timers.tick(10_000)
  assert.deepEqual(await settled(first), Array(8).fill('FEISHU_NOT_CONFIGURED'))
  assert.equal(requests.length, 9)
  // 已排队 10 秒，发出后仍有完整的应答时限；旧编号的迟到回应不得代答。
  context.mock.timers.tick(9_000)
  for (const late of requests.slice(0, 8))
    assert.equal(reply(channel, late.id, 'stale'), true)
  reply(channel, requests[8]!.id, 'fresh')
  assert.equal(await queued, 'fresh')

  // 宿主持续不应答：前三批各占满 10 秒，第四批排队满 30 秒。
  const stuck = Array.from({ length: 32 }, (_, index) =>
    channel.resolve({ ...binding, reference: `model-${randomUUID()}` }).then(
      () => 'unexpected',
      (error: Error) => `${index}:${error.message}`,
    ),
  )

  for (let second = 0; second < 30; second++) context.mock.timers.tick(1_000)
  const results = await Promise.all(stuck)
  assert.ok(
    results.slice(0, 24).every((r) => r.endsWith('MODEL_CREDENTIAL_REQUIRED')),
  )
  assert.ok(
    results.slice(24).every((r) => r.endsWith('CREDENTIAL_CHANNEL_BUSY')),
  )
})

test('自定义模型仅运行时取得绑定密钥，参数中无密钥，CLI工具环境排除提供方密钥', async () => {
  const { database, run } = workspaceFixture()

  const profile = {
    id: randomUUID(),
    version: 1,
    name: '合成提供方',
    cli: 'codex' as const,
    provider: 'openai-compatible' as const,
    model: 'synthetic-model',
    baseUrl: binding.baseUrl,
    credentialRef: binding.reference,
    reasoningEffort: '' as const,
    createdAt: new Date().toISOString(),
  }

  const configured = {
    ...run,
    roleSnapshot: {
      ...run.roleSnapshot,
      model: 'synthetic-model',
      modelProfileSnapshot: profile,
    },
  }

  try {
    await assert.rejects(
      executionModel(configured),
      /MODEL_CREDENTIAL_REQUIRED/,
    )

    const runtime = await executionModel(configured, async (value) => {
      assert.deepEqual(value, binding)
      return 'synthetic-model-secret'
    })

    assert.equal(runtime.environment, 'isolated')
    assert.equal(runtime.env.WEFTPILOT_MODEL_SECRET, 'synthetic-model-secret')
    const args = runtime.adapter.buildArgs('synthetic prompt', 'stdin')
    assert.equal(
      args.some((arg) => arg.includes('synthetic-model-secret')),
      false,
    )
    assert.ok(
      args.some(
        (arg) =>
          arg.includes('WEFTPILOT_MODEL_SECRET') && arg.includes('exclude'),
      ),
    )

    const claude = await executionModel(
      {
        ...configured,
        roleSnapshot: {
          ...configured.roleSnapshot,
          cli: 'claude',
          modelProfileSnapshot: {
            ...profile,
            cli: 'claude',
            provider: 'anthropic-compatible',
          },
        },
      },
      async () => 'synthetic-claude-key',
    )

    assert.equal(claude.env.ANTHROPIC_API_KEY, 'synthetic-claude-key')
    assert.equal(claude.env.ANTHROPIC_BASE_URL, binding.baseUrl)
    process.env.WEFTPILOT_TEST_UNRELATED_SECRET = 'synthetic-unrelated'
    assert.equal(
      cliEnvironment('isolated').WEFTPILOT_TEST_UNRELATED_SECRET,
      undefined,
    )
  } finally {
    delete process.env.WEFTPILOT_TEST_UNRELATED_SECRET
    database.close()
  }
})
