import type { ProviderFailure } from '../core/provider-error.js'
import { providerFailureLabel } from '../core/provider-error.js'
import type { RunRole } from './business-contracts.js'

export type Backend = Pick<RunRole, 'cli' | 'model' | 'modelProfileSnapshot'>

/**
 * 记录哪个后端暂时不可用，供派活前判断；与 Agent-Team 一样只存在内存，重启后重新探测。
 * CLI 层另有按凭据隔离的冷却，这里只用配置标识，不接触密钥。
 */
export class BackendLimits {
  private readonly limits = new Map<
    string,
    { until: number; failure: ProviderFailure }
  >()

  constructor(private readonly now: () => number = Date.now) {}

  mark(backend: Backend, failure: ProviderFailure): void {
    if (failure.type === 'unknown') return
    this.limits.set(keyOf(backend, failure.scope), {
      until: this.now() + failure.cooldownMs,
      failure,
    })
  }

  clear(backend: Backend): void {
    this.limits.delete(keyOf(backend, 'account'))
    this.limits.delete(keyOf(backend, 'model'))
  }

  reason(backend: Backend): string | undefined {
    for (const scope of ['account', 'model'] as const) {
      const limit = this.limits.get(keyOf(backend, scope))
      if (limit && limit.until > this.now())
        return providerFailureLabel(limit.failure.type)
    }
    return undefined
  }
}

export const backendKey = (backend: Backend): string => {
  const profile = backend.modelProfileSnapshot
  return JSON.stringify([
    backend.cli,
    profile?.provider ?? 'cli-managed',
    profile?.baseUrl ?? '',
    profile?.credentialRef ?? '',
  ])
}

const keyOf = (backend: Backend, scope: 'account' | 'model'): string =>
  scope === 'account'
    ? backendKey(backend)
    : JSON.stringify([backendKey(backend), backend.model])

export const backendLimits = new BackendLimits()
