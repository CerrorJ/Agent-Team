import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { executeCli, taskContextEnv } from '../src/app/cli-execution.js'
import { codexRoleProvider } from '../src/cli/codex-provider.js'
import { getCliAdapter } from '../src/cli/registry.js'
import { answering, fakeAppServer } from './helpers/fake-app-server.js'
import { fakeCodex, withDirectory } from './helpers/fake-codex.js'

const role = {
  OPENAI_BASE_URL: 'https://models.invalid/v1',
  OPENAI_API_KEY: 'role-secret',
}

/** 生成 profile 会写入 CODEX_HOME，测试不能碰用户自己的目录。 */
const withCodexHome = (action: (home: string) => void) => {
  const saved = process.env.CODEX_HOME
  const home = mkdtempSync(join(tmpdir(), 'agent-team-codex-home-'))
  process.env.CODEX_HOME = home
  try {
    action(home)
  } finally {
    if (saved === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = saved
    rmSync(home, { recursive: true, force: true })
  }
}

test('角色单独配置的地址与密钥对新会话、续接、整理和双向执行都生效', () => {
  withCodexHome(() => {
    const adapter = getCliAdapter('codex', role)

    const commands = [
      adapter.buildArgs('任务', 'argument'),
      adapter.buildResumeArgs('任务', 'session', 'argument'),
      adapter.buildCompactPlan('session').args,
      adapter.interactivePlan!()!.args,
    ]

    for (const args of commands) {
      const text = args.join('\n')
      assert.match(text, /model_provider="agent_team"/)
      assert.match(text, /base_url="https:\/\/models\.invalid\/v1"/)
      assert.match(text, /env_key="OPENAI_API_KEY"/)
      assert.doesNotMatch(text, /role-secret/)
      // 覆盖参数必须在子命令之前。
      const command = args.findIndex((arg) => /^(exec|app-server)$/.test(arg))
      assert.ok(args.indexOf('model_provider="agent_team"') < command)
    }
  })
})

test('没有单独配置的角色保持本机登录，不受宿主变量影响', () => {
  const saved = process.env.OPENAI_API_KEY
  process.env.OPENAI_API_KEY = 'host-secret'
  try {
    assert.equal(codexRoleProvider(undefined), undefined)
    assert.equal(codexRoleProvider({ OPENAI_MODEL: 'gpt-x' }), undefined)
    assert.equal(getCliAdapter('codex', {}), getCliAdapter('codex'))
    delete process.env.OPENAI_API_KEY
    // 没有密钥的本地服务：声明了变量名反而会让 Codex 拒绝启动。
    const local = { OPENAI_BASE_URL: 'http://127.0.0.1:1/v1' }
    assert.doesNotMatch(codexRoleProvider(local)!.args.join(), /env_key/)
    const keyOnly = codexRoleProvider({ OPENAI_API_KEY: 'k' })!
    assert.match(keyOnly.args.join(), /https:\/\/api\.openai\.com\/v1/)
  } finally {
    if (saved === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = saved
  }
})

test('双向续接时明确指定服务，避免悄悄沿用旧会话的服务', async () => {
  await withDirectory(async (cwd) => {
    const source = getCliAdapter('codex', role) as never
    const server = fakeAppServer(cwd, answering('好'), undefined, source)
    const run = { controller: new AbortController(), ownerOpenId: 'owner' }
    const saved = process.env.CLI_INTERACTIVE
    process.env.CLI_INTERACTIVE = 'codex'
    try {
      await executeCli(
        server.adapter,
        '继续',
        cwd,
        'old',
        run,
        [],
        () => {},
        role,
      )
    } finally {
      if (saved === undefined) delete process.env.CLI_INTERACTIVE
      else process.env.CLI_INTERACTIVE = saved
    }

    const { params } = server.calls('thread/resume')[0]!
    assert.equal(params!.modelProvider, 'agent_team')
  })
})

test('旧话题属于另一个模型服务时，告诉用户先开新会话', async () => {
  const refusals = [
    "Cannot change this thread's model provider from `openai` to `agent_team` on resume.",
    '{"type":"modelProviderNotConfigured","modelProvider":"agent_team"}',
  ]

  for (const stderr of refusals)
    await withDirectory(async (cwd) => {
      const run = { controller: new AbortController(), ownerOpenId: 'owner' }
      const adapter = fakeCodex([{ stderr }, { exit: 1 }])
      await assert.rejects(
        executeCli(adapter, '继续', cwd, 'old', run, [], () => {}, {
          OPENAI_BASE_URL: `https://fixture.invalid/${cwd}`,
        }),
        /请先发送 \/new/,
      )
    })
})

test('应用层工具所需的变量按名字转交，profile 不包含任何值', () => {
  withCodexHome((home) => {
    getCliAdapter('codex').buildArgs('任务', 'argument')

    const profile = readFileSync(
      join(home, 'agent-team-runtime.config.toml'),
      'utf8',
    )

    for (const name of [
      ...Object.keys(taskContextEnv('chat', 'owner')),
      'SCHEDULE_API_PORT',
      'SCHEDULE_API_TOKEN',
    ])
      assert.match(profile, new RegExp(`env_vars = .*"${name}"`))
  })
})
