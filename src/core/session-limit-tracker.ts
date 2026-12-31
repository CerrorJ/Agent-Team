// 后端故障按账号/模型隔离；不再将某个 Bot 的所有引擎统一封禁。
import { createHash } from 'node:crypto'
import type { CliId } from '../cli/types.js'
import {
  providerFailureGuidance,
  providerFailureLabel,
  type ProviderFailure,
} from './provider-error.js'

export const backendEndpoint = (
  cliId: CliId,
  env: Record<string, string> = {},
): string => {
  const effective = { ...process.env, ...env }
  if (cliId === 'agy') return 'agy:default'
  return (
    (cliId === 'claude'
      ? effective.ANTHROPIC_BASE_URL
      : (effective.OPENAI_BASE_URL ?? effective.CODEX_BASE_URL)) ||
    `${cliId}:default`
  )
}

const scopeDetails = (cli: CliId, env: NodeJS.ProcessEnv) => {
  switch (cli) {
    case 'agy':
      return {
        credential: env.GEMINI_API_KEY,
        model: env.AGY_MODEL,
        home: env.HOME ?? env.USERPROFILE,
      }
    case 'claude':
      return {
        credential: env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY,
        model: env.ANTHROPIC_MODEL,
        home: env.CLAUDE_CONFIG_DIR,
      }
    case 'codex':
      return {
        credential:
          env.WEFTPILOT_MODEL_SECRET || env.OPENAI_API_KEY || env.CODEX_API_KEY,
        model: env.OPENAI_MODEL || env.CODEX_MODEL,
        home: env.CODEX_HOME,
      }
  }
}

export const backendScopeKey = (
  cliId: CliId,
  env: Record<string, string> = {},
  scope: 'account' | 'model' = 'account',
): string => {
  const effective = { ...process.env, ...env }

  const { credential, model, home } = scopeDetails(cliId, effective)

  // 未显式传凭证时，同 CLI 的本机登录视为共享账号；quota group 可跨端点显式合并。
  const account = effective.AGENT_TEAM_QUOTA_GROUP
    ? ['quota-group', effective.AGENT_TEAM_QUOTA_GROUP]
    : [
        backendEndpoint(cliId, env).replace(/\/$/, ''),
        credential || `${cliId}:local-login:${home || 'default'}`,
      ]

  return createHash('sha256')
    .update(
      JSON.stringify([
        ...account,
        scope,
        ...(scope === 'model' ? [model || 'default'] : []),
      ]),
    )
    .digest('hex')
}

export interface LimitInfo {
  isLimited: boolean
  resetsText?: string
  expireAt?: number
  reason?: string
  guidance?: string
  failure?: ProviderFailure
}

export class SessionLimitTracker {
  private readonly limits = new Map<
    string,
    { expireAt: number; failure: ProviderFailure }
  >()

  constructor(private readonly now: () => number = Date.now) {}

  markFailure(
    cliId: CliId,
    env: Record<string, string> | undefined,
    failure: ProviderFailure,
  ): void {
    if (failure.type === 'unknown') return
    const key = backendScopeKey(cliId, env, failure.scope)
    const expireAt = this.now() + failure.cooldownMs
    const previous = this.limits.get(key)
    if (!previous || previous.expireAt <= expireAt) {
      this.limits.set(key, { expireAt, failure })
    }
  }

  getLimitInfo(cliId: CliId, env?: Record<string, string>): LimitInfo {
    const entries = (['account', 'model'] as const)
      .flatMap((scope) => {
        const key = backendScopeKey(cliId, env, scope)
        const entry = this.limits.get(key)
        if (!entry) return []
        if (this.now() >= entry.expireAt) {
          this.limits.delete(key)
          return []
        }
        return [entry]
      })
      .sort((a, b) => b.expireAt - a.expireAt)

    const entry = entries[0]
    if (!entry) return { isLimited: false }

    const remaining = Math.max(
      1,
      Math.ceil((entry.expireAt - this.now()) / 1000),
    )

    return {
      isLimited: true,
      expireAt: entry.expireAt,
      failure: entry.failure,
      reason: providerFailureLabel(entry.failure.type),
      guidance: providerFailureGuidance(entry.failure.type),
      resetsText: `${remaining} 秒后可重新尝试（不保证厂家额度已恢复）`,
    }
  }

  clearLimit(cliId: CliId, env?: Record<string, string>): void {
    for (const scope of ['account', 'model'] as const) {
      this.limits.delete(backendScopeKey(cliId, env, scope))
    }
  }
}

export const sessionLimitTracker = new SessionLimitTracker()
