import {
  minimumInteractiveVersion,
  versionAtLeast,
} from '../cli/cli-version.js'
import type { CliCheckInput, CliCheckResult } from './cli-check-contracts.js'
import { cliCheckResultSchema } from './cli-check-contracts.js'
import { readCliModels } from './cli-model-probe.js'
import { readCodexUsage } from './codex-usage-probe.js'
import type { CliUsage } from './live-cli-contracts.js'

export interface CliProbeOutcome {
  exitCode: number | null
  output: string
  failure?: 'unavailable' | 'failed' | 'timeout' | 'output-limit'
  confirmedEnded: boolean
}

/** 原始CLI输出可能含邮箱、账户和路径，只返回严格提取的版本或默认账户状态。 */
export const cliCheckResult = (
  input: CliCheckInput,
  outcome: CliProbeOutcome,
): CliCheckResult =>
  cliCheckResultSchema.parse({
    ...input,
    checkedAt: new Date().toISOString(),
    processState: outcome.confirmedEnded ? 'confirmed_ended' : 'uncertain',
    accountScope: 'cli-default-account',
    modelConnection: 'unverified',
    ...classify(input, outcome),
  })

const classify = (input: CliCheckInput, outcome: CliProbeOutcome) => {
  if (!outcome.confirmedEnded)
    return { state: 'uncertain', code: 'CLI_CHECK_STOP_UNCERTAIN' }
  if (outcome.failure) return failureResult(outcome.failure)
  if (input.check === 'models') return modelState(input.cli, outcome)
  if (input.check === 'version') return readVersion(input.cli, outcome)
  if (input.check === 'usage')
    return usageState(
      outcome.exitCode === 0
        ? readCodexUsage(outcome.output, new Date().toISOString())
        : undefined,
    )
  else {
    const signedIn = readSignIn(input.cli, outcome)
    if (signedIn !== undefined)
      return signedIn
        ? { state: 'passed', code: 'CLI_SIGNED_IN' }
        : { state: 'attention', code: 'CLI_SIGNED_OUT' }
  }
  return { state: 'failed', code: 'CLI_CHECK_OUTPUT_INVALID' }
}

export const claudeUsageCheckResult = (
  usage: CliUsage | null,
): CliCheckResult =>
  cliCheckResultSchema.parse({
    cli: 'claude',
    check: 'usage',
    checkedAt: new Date().toISOString(),
    processState: 'confirmed_ended',
    accountScope: 'cli-default-account',
    modelConnection: 'unverified',
    ...usageState(usage ?? undefined),
  })

const modelState = (cli: CliCheckInput['cli'], outcome: CliProbeOutcome) => {
  if (cli === 'agy')
    return { state: 'unavailable', code: 'CLI_MODELS_UNAVAILABLE' }

  const models =
    outcome.exitCode === 0 ? readCliModels(cli, outcome.output) : []

  return models.length
    ? { state: 'passed', code: 'CLI_MODELS_READ', models }
    : { state: 'unavailable', code: 'CLI_MODELS_UNAVAILABLE' }
}

const usageState = (usage: CliUsage | undefined) =>
  usage
    ? { state: 'passed', code: 'CLI_USAGE_READ', usage }
    : { state: 'unavailable', code: 'CLI_USAGE_UNAVAILABLE' }

const readSignIn = (cli: CliCheckInput['cli'], outcome: CliProbeOutcome) => {
  if (cli === 'agy') return undefined
  if (cli === 'codex') return readCodexSignIn(outcome)
  return readClaudeSignIn(outcome)
}

const readVersion = (cli: CliCheckInput['cli'], outcome: CliProbeOutcome) => {
  const expression =
    cli === 'agy'
      ? /^(\d+\.\d+\.\d+)$/
      : cli === 'codex'
        ? /^codex-cli (\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\s*$/
        : /^(\d+\.\d+\.\d+(?:[-+][\w.-]+)?) \(Claude Code\)\s*$/

  const version = outcome.output.trim().match(expression)?.[1]
  if (outcome.exitCode === 0 && version && version.length <= 64)
    return {
      state: 'passed',
      code: 'CLI_VERSION_READ',
      version,
      execution: executionProfile(cli, version),
    }
  return { state: 'failed', code: 'CLI_CHECK_OUTPUT_INVALID' }
}

const readCodexSignIn = (outcome: CliProbeOutcome) => {
  if (
    outcome.exitCode === 0 &&
    /^Logged in using [^\r\n]+\s*$/i.test(outcome.output.trim())
  )
    return true
  if (
    outcome.exitCode === 1 &&
    /^Not logged in\s*$/i.test(outcome.output.trim())
  )
    return false
  return undefined
}

const readClaudeSignIn = (outcome: CliProbeOutcome) => {
  try {
    const value: unknown = JSON.parse(outcome.output)
    if (!value || typeof value !== 'object' || !('loggedIn' in value))
      return undefined
    if (value.loggedIn === true && outcome.exitCode === 0) return true
    if (value.loggedIn === false && outcome.exitCode === 1) return false
  } catch {
    /* 未知格式和旧CLI不能被退出码冒充为认证成功。 */
  }
  return undefined
}

const failureResult = (failure: NonNullable<CliProbeOutcome['failure']>) => {
  const codes = {
    unavailable: 'CLI_UNAVAILABLE',
    failed: 'CLI_CHECK_FAILED',
    timeout: 'CLI_CHECK_TIMEOUT',
    'output-limit': 'CLI_CHECK_OUTPUT_LIMIT',
  }

  return {
    state: failure === 'unavailable' ? 'unavailable' : 'failed',
    code: codes[failure],
  }
}

const executionProfile = (
  cli: CliCheckInput['cli'],
  version: string,
): CliCheckResult['execution'] => {
  const threshold = minimumInteractiveVersion[cli]
  const live = versionAtLeast(version, threshold)

  const base = {
    minimum: threshold.join('.'),
    permissions: 'host-policy' as const,
  }

  if (cli === 'agy')
    return {
      ...base,
      writable: live ? 'acp' : 'unsupported',
      readOnly: 'unsupported',
      compact: false,
      images: live ? 'negotiated' : 'unsupported',
    }
  if (cli === 'codex')
    return {
      ...base,
      writable: live ? 'app-server' : 'once',
      readOnly: 'once',
      compact: true,
      images: 'native',
    }
  const mode = live ? 'stream-json' : 'once'
  return {
    ...base,
    writable: mode,
    readOnly: mode,
    compact: true,
    images: live ? 'native' : 'file',
  }
}
