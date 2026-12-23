import { ProviderCliError } from '../cli/runner.js'
import type { ProviderFailureType } from '../core/provider-error.js'
import { backendLimits } from './backend-limits.js'
import type { RunRole } from './business-contracts.js'

const providerCodes: Record<ProviderFailureType, string> = {
  rate_limit: 'PROVIDER_RATE_LIMITED',
  quota_exhausted: 'PROVIDER_QUOTA_EXHAUSTED',
  billing: 'PROVIDER_BILLING',
  authentication: 'PROVIDER_AUTH_FAILED',
  configuration: 'PROVIDER_CONFIG_INVALID',
  service_unavailable: 'PROVIDER_UNAVAILABLE',
  unknown: 'CLI_EXECUTION_FAILED',
}

/** 只保留分类后的原因码；CLI 原始报错可能含地址或账号信息，不写入业务数据。 */
export const executionFailureCode = (
  error: unknown,
  role: RunRole | undefined,
): string => {
  if (error instanceof ProviderCliError) {
    if (role) backendLimits.mark(role, error.failure)
    return providerCodes[error.failure.type]
  }
  if (!(error instanceof Error)) return 'CLI_EXECUTION_FAILED'
  return (
    error.message.match(/^([A-Z][A-Z_]+)(?::|$)/)?.[1] ?? 'CLI_EXECUTION_FAILED'
  )
}
