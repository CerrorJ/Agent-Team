import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Run } from './business-contracts.js'
import type { TrustedAppTools } from '../cli/trusted-app-tools.js'

export const runToolPolicy = (run: Run) => {
  const server = humanMcpRuntime(run)
  return {
    permission: run.roleSnapshot.permission,
    humanRequests: run.roleSnapshot.cli === 'claude' && !server,
    teamDispatch: run.teamRound !== undefined,
    ...(run.roleSnapshot.cli === 'claude'
      ? { requestTools: run.appTools }
      : {}),
    ...(server ? { appTools: server } : {}),
  }
}

/** 打包态使用宿主内嵌 Node；开发态显式加载 tsx，均不依赖 PATH 中的另一份 Node。 */
export const humanMcpRuntime = (run: Run): TrustedAppTools | undefined => {
  if (
    run.roleSnapshot.cli === 'claude' &&
    (!run.claudeTools || run.roleSnapshot.permission === 'read-only')
  )
    return undefined
  const development = import.meta.url.endsWith('.ts')

  const script = fileURLToPath(
    new URL(
      development ? './human-mcp-entry.ts' : './human-mcp-entry.js',
      import.meta.url,
    ),
  )

  if (!existsSync(script)) throw new Error('CAPABILITY_UNSUPPORTED')

  // 只注册本次执行有权使用的工具：成员不能再向下派活，也不能管理定时任务。
  const role = [
    ...(run.teamRound === undefined ? [] : ['--team-lead']),
    ...(run.appTools ?? []).map((tool) => `--tool=${tool}`),
  ]

  const args = development
    ? [
        fileURLToPath(
          new URL('../../node_modules/tsx/dist/cli.mjs', import.meta.url),
        ),
        script,
        ...role,
      ]
    : [script, ...role]

  return {
    command: process.execPath,
    args,
    env: {
      ...(run.roleSnapshot.cli === 'claude'
        ? { WEFTPILOT_RECEIPT: randomUUID() }
        : {}),
      ELECTRON_RUN_AS_NODE: '1',
      NODE_OPTIONS: '',
      WEFTPILOT_QUERY: '',
      WEFTPILOT_TOOL_TIMING: '',
      WEFTPILOT_MODEL_SECRET: '',
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_AUTH_TOKEN: '',
      OPENAI_API_KEY: '',
      CODEX_API_KEY: '',
      GEMINI_API_KEY: '',
      GOOGLE_API_KEY: '',
    },
  }
}
