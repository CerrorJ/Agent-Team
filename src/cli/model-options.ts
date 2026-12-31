import type { CliId } from './types.js'

export interface CliModelOptions {
  model?: string
  reasoningEffort?: string
}

const firstOf = (
  env: Record<string, string> | undefined,
  names: string[],
): string | undefined => {
  for (const source of [env, process.env])
    for (const name of names) {
      const value = source?.[name]
      if (value !== undefined) return value
    }
  return undefined
}

const variables: Record<CliId, { model: string[]; effort: string[] }> = {
  agy: { model: ['AGY_MODEL'], effort: ['AGY_THOUGHT_LEVEL'] },
  claude: {
    model: ['ANTHROPIC_MODEL'],
    effort: ['CLAUDE_REASONING_EFFORT'],
  },
  codex: {
    model: ['OPENAI_MODEL', 'CODEX_MODEL'],
    effort: ['CODEX_REASONING_EFFORT', 'OPENAI_REASONING_EFFORT'],
  },
}

/** 模型与推理强度：本次执行指定的变量优先于宿主环境；都没有时由 CLI 决定。 */
export const cliModelOptions = (
  cli: CliId,
  env: Record<string, string> | undefined,
): CliModelOptions => {
  const model = firstOf(env, variables[cli].model)
  const reasoningEffort = firstOf(env, variables[cli].effort)
  return {
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  }
}
