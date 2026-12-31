import { AgyAdapter } from './agy-adapter.js'
import { ClaudeAdapter } from './claude-adapter.js'
import { CodexAdapter } from './codex-adapter.js'
import { codexRoleProvider } from './codex-provider.js'
import type { CliAdapter, CliId } from './types.js'

// 按 ID 取适配器、列出当前支持的引擎、校验环境变量
const adapters: Record<CliId, CliAdapter> = {
  claude: new ClaudeAdapter(),
  codex: new CodexAdapter(),
  agy: new AgyAdapter(),
}

/** 执行任务时传入角色的变量，使单独配置的 Codex 模型服务生效。 */
export const getCliAdapter = (
  id: CliId,
  roleEnv?: Record<string, string>,
): CliAdapter => {
  const provider = id === 'codex' ? codexRoleProvider(roleEnv) : undefined
  return provider ? new CodexAdapter(undefined, provider) : adapters[id]
}

export const listCliAdapters = (): CliAdapter[] => Object.values(adapters)

export const parseCliId = (value: string | undefined): CliId => {
  if (!value) return 'claude'
  if (value === 'claude' || value === 'codex' || value === 'agy') return value
  throw new Error(`不支持的 DEFAULT_CLI: ${value}，请填写 claude、codex 或 agy`)
}
