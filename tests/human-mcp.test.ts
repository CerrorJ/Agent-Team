import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { humanMcpRuntime } from '../src/kernel/human-mcp-runtime.js'
import { ownedTempDirectory } from './helpers/owned-temp-directory.js'
import { workspaceFixture } from './helpers/run-fixture.js'

test('受信MCP真实子进程只注册三个人工请求，回执不冒充批准', async () => {
  const client = new Client({ name: 'weftpilot-test', version: '1' })

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      fileURLToPath(
        new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url),
      ),
      fileURLToPath(
        new URL('../src/kernel/human-mcp-entry.ts', import.meta.url),
      ),
    ],
    stderr: 'pipe',
    env: { NODE_OPTIONS: '' },
  })

  try {
    await client.connect(transport)
    const tools = await client.listTools()
    assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), [
      'request_approval',
      'request_clarification',
      'request_plan_review',
    ])
    // 缺少声明时，approval_policy=never 的 Codex 会拒绝调用，请求永远无法成功完成。
    for (const tool of tools.tools)
      assert.deepEqual(tool.annotations, {
        destructiveHint: false,
        openWorldHint: false,
      })

    const result = await client.callTool({
      name: 'request_approval',
      arguments: {
        operation: '不执行此字符串',
        detail: '仅请求所有者决定',
        impact: '无实际副作用',
        rollback: '无',
      },
    })

    assert.notEqual(result.isError, true)
    assert.match(JSON.stringify(result.content), /立即结束本轮/)
    assert.equal(JSON.stringify(result.content).includes('审批已通过'), false)
  } finally {
    await client.close()
  }
})

test('MCP运行时由内核生成，显式清空提供方密钥和Node注入选项', () => {
  const { database, run } = workspaceFixture()
  try {
    assert.equal(
      humanMcpRuntime({
        ...run,
        roleSnapshot: { ...run.roleSnapshot, cli: 'claude' },
      }),
      undefined,
    )
    const runtime = humanMcpRuntime(run)!
    assert.equal(runtime.command, process.execPath)
    assert.ok(runtime.args.at(-1)?.endsWith('human-mcp-entry.ts'))
    assert.equal(runtime.env.WEFTPILOT_MODEL_SECRET, '')
    assert.equal(runtime.env.ANTHROPIC_API_KEY, '')
    assert.equal(runtime.env.NODE_OPTIONS, '')
    assert.equal(runtime.env.ELECTRON_RUN_AS_NODE, '1')
  } finally {
    database.close()
  }
})

test('只有主理人的执行注册派活工具，回执不冒充已完成', async () => {
  const { database, run } = workspaceFixture()
  const runtime = humanMcpRuntime({ ...run, teamRound: 0 })!
  database.close()
  assert.equal(runtime.args.at(-1), '--team-lead')
  assert.equal(humanMcpRuntime(run)!.args.includes('--team-lead'), false)
  const client = new Client({ name: 'weftpilot-test', version: '1' })
  try {
    await client.connect(
      new StdioClientTransport({
        command: runtime.command,
        args: runtime.args,
        stderr: 'pipe',
        env: { NODE_OPTIONS: '' },
      }),
    )
    const { tools } = await client.listTools()
    const tool = tools.find((item) => item.name === 'dispatch_task')
    assert.deepEqual(tool?.annotations, {
      destructiveHint: false,
      openWorldHint: false,
    })

    const incomplete = await client.callTool({
      name: 'dispatch_task',
      arguments: { target: 'dev' },
    })

    assert.equal(incomplete.isError, true)

    const accepted = await client.callTool({
      name: 'dispatch_task',
      arguments: { target: 'dev', objective: '目标', instruction: '要求' },
    })

    assert.notEqual(accepted.isError, true)
    assert.match(JSON.stringify(accepted.content), /等待成员结果交回/)
  } finally {
    await client.close()
  }
})

test('定时任务与产品方案工具只按本次执行的授权注册，参数不合规时当场退回', async () => {
  const { database, run } = workspaceFixture()

  const runtime = humanMcpRuntime({
    ...run,
    appTools: ['schedule_manage', 'request_spec_approval'],
  })!

  assert.equal(
    humanMcpRuntime(run)!.args.some((value) => value.startsWith('--tool=')),
    false,
  )
  database.close()
  const temporary = ownedTempDirectory('linepin-mcp-tools-')
  const client = new Client({ name: 'weftpilot-test', version: '1' })
  try {
    await client.connect(
      new StdioClientTransport({
        command: runtime.command,
        args: runtime.args,
        cwd: temporary.directory,
        stderr: 'pipe',
        env: { NODE_OPTIONS: '' },
      }),
    )
    const { tools } = await client.listTools()
    const schedule = tools.find((item) => item.name === 'schedule_manage')
    // 工具协议只识别顶层对象字段，缺失时模型看不到任何参数。
    assert.ok(schedule?.inputSchema.properties?.rule)

    const call = async (name: string, input: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: input })
      return { failed: !!result.isError, text: JSON.stringify(result.content) }
    }

    const refused = await call('schedule_manage', { action: 'add' })
    assert.equal(refused.failed, true)
    assert.match(refused.text, /prompt/)
    assert.equal(
      (await call('schedule_manage', { action: 'list' })).failed,
      false,
    )

    const spec = {
      title: '方案',
      summary: '摘要',
      specPath: 'spec.md',
      ticketsPath: 'tickets',
    }

    const missing = await call('request_spec_approval', spec)
    assert.equal(missing.failed, true)
    assert.match(missing.text, /尚未完整写入/)
    mkdirSync(join(temporary.directory, 'tickets'))
    writeFileSync(join(temporary.directory, 'spec.md'), '方案')
    writeFileSync(join(temporary.directory, 'tickets/1.md'), '任务')
    assert.equal((await call('request_spec_approval', spec)).failed, false)
  } finally {
    await client.close()
    temporary.remove()
  }
})
