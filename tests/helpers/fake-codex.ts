import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CodexAdapter } from '../../src/cli/codex-adapter.js'
import type { CliAdapter } from '../../src/cli/types.js'

/**
 * 事件形状取自 codex-cli 0.175.0 `exec --json` 的实际输出：由本机回环假模型端点驱动
 * 真实 CLI 与 human-mcp-entry 录得（2026-12-22），未调用真实模型。
 */
export const approvalInput = {
  operation: '单次测试操作',
  detail: '仅验证停止时机',
  impact: '无',
  rollback: '无',
}

type Item = Record<string, unknown>

const mcpItem = (id: string, input: unknown, rest: Item): Item => ({
  id,
  type: 'mcp_tool_call',
  server: 'agent_team',
  tool: 'request_approval',
  arguments: input,
  ...rest,
})

export const thread = { type: 'thread.started', thread_id: 'fake-thread' }

export const started = (id: string, input: unknown = approvalInput) => ({
  type: 'item.started',
  item: mcpItem(id, input, {
    result: null,
    error: null,
    status: 'in_progress',
  }),
})

export const completed = (id: string, input: unknown = approvalInput) => ({
  type: 'item.completed',
  item: mcpItem(id, input, {
    result: {
      content: [{ type: 'text', text: '人工请求已交给宿主。' }],
      structured_content: null,
    },
    error: null,
    status: 'completed',
  }),
})

/** MCP 端参数校验失败：错误在 result 文本里，error 为 null，只有 status 表明失败。 */
export const invalid = (id: string, input: unknown) => ({
  type: 'item.completed',
  item: mcpItem(id, input, {
    result: {
      content: [
        { type: 'text', text: 'MCP error -32602: Input validation error' },
      ],
      structured_content: null,
    },
    error: null,
    status: 'failed',
  }),
})

/** 审批策略拒绝：工具没有执行，result 为 null。 */
export const refused = (id: string) => ({
  type: 'item.completed',
  item: mcpItem(id, approvalInput, {
    result: null,
    error: {
      message: 'MCP tool call requires approval, but approval policy is never',
    },
    status: 'failed',
  }),
})

export const message = (text: string) => ({
  type: 'item.completed',
  item: { id: 'message', type: 'agent_message', text },
})

export type Step =
  | { emit: object }
  | { wait: number }
  | { touch: string }
  | { stderr: string }
  | { exit: number }

/** 假 CLI 收完 stdin 后按步骤执行；最后没有 exit 时保持存活，由 Runner 终止。 */
const script = (steps: Step[]): string => `
  const fs = require('node:fs');
  const steps = ${JSON.stringify(steps)};
  const next = () => {
    const step = steps.shift();
    if (!step) return setTimeout(() => process.exit(9), 20000);
    if ('exit' in step) return process.exit(step.exit);
    if ('emit' in step) fs.writeSync(1, JSON.stringify(step.emit) + '\\n');
    if ('stderr' in step) fs.writeSync(2, step.stderr + '\\n');
    if ('touch' in step) fs.writeFileSync(step.touch, '');
    setTimeout(next, step.wait ?? 0);
  };
  process.stdin.resume();
  process.stdin.on('end', next);
`

/** 只替换可执行文件与参数；事件翻译和停止策略都来自真实适配器。 */
export const fakeCodex = (
  steps: Step[],
  source = new CodexAdapter({ permission: 'read-only' }),
): CliAdapter => ({
  id: 'codex',
  command: process.execPath,
  displayName: '假 Codex',
  stopToolConfirmation: source.stopToolConfirmation,
  buildArgs: () => ['-e', script(steps)],
  buildResumeArgs: () => ['-e', script(steps)],
  buildCompactPlan: () => {
    throw new Error('unused')
  },
  parseEvents: (line) => source.parseEvents(line),
})

export const withDirectory = async (
  action: (cwd: string) => Promise<void>,
): Promise<void> => {
  const cwd = await mkdtemp(join(tmpdir(), 'weftpilot-stop-tool-'))
  try {
    await action(cwd)
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 })
  }
}
