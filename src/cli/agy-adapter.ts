import { appToolEnvKeys, serverInvocation } from './app-tools.js'
import { AgyConnection } from './agy-connection.js'
import type { InteractivePlan } from './interactive.js'
import type { TrustedAppTools } from './trusted-app-tools.js'
import type { CliAdapter } from './types.js'

const feishuTools = (env: Record<string, string> = {}): TrustedAppTools => {
  const context = appToolEnvKeys.flatMap((key) => {
    const value = env[key] ?? process.env[key]
    return value ? [[key, value]] : []
  })

  return { ...serverInvocation(), env: Object.fromEntries(context) }
}

/** 仅支持可写角色。没有能保持相同会话与工具授权的一次性后备。 */
export class AgyAdapter implements CliAdapter {
  readonly id = 'agy'
  readonly displayName = 'Google Antigravity'
  readonly command = 'agy'
  readonly stopToolConfirmation = 'completed'

  constructor(
    private readonly tools?: TrustedAppTools,
    private readonly nativeApproval = false,
  ) {}

  interactivePlan(): InteractivePlan {
    return {
      args: [
        'acp',
        ...(this.nativeApproval ? [] : ['--dangerously-skip-permissions']),
        '--disable-telemetry',
      ],
      connect: (host, env) =>
        new AgyConnection(host, this.tools ?? feishuTools(env)),
    }
  }

  buildArgs(): never {
    throw new Error('Antigravity 需要 ACP 双向执行')
  }
  buildResumeArgs(): never {
    return this.buildArgs()
  }
  parseEvents(): never {
    return this.buildArgs()
  }
  buildCompactPlan(): never {
    throw new Error('CAPABILITY_UNSUPPORTED: Antigravity 暂不支持整理上下文')
  }
}
