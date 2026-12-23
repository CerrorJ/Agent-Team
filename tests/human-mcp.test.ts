import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { humanMcpRuntime } from '../src/kernel/human-mcp-runtime.js'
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
