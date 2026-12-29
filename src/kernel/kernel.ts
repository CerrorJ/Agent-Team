import { readClaudeUsage, readRunPreview } from './live-cli.js'
import { claudeUsageCheckResult } from './cli-check-result.js'
import type { CliCheckInput } from './cli-check-contracts.js'
import { KernelJournal } from './journal.js'
import { WorkspaceStore } from './workspace-store.js'
import { WorkspaceService } from './workspace-service.js'
import { publicError } from './public-errors.js'
import { inspectWorkspaceEnvironment } from './workspace-diagnostics.js'
import { inspectTaskPreflight } from './task-preflight.js'
import { taskTimelinePage } from './task-timeline.js'
import { inspectProject } from './project-inspection.js'
import { CliInspection } from './cli-inspection.js'
import type { CliSessionPort } from './cli-session-port.js'
import { executeWithLiveInput } from '../cli/interactive-execution.js'
import type { CliExecutionPort } from './run-execution.js'
import type { CredentialResolver } from './credential-contracts.js'
import {
  FeishuRuntime,
  type FeishuCredentialResolver,
} from './feishu-runtime.js'
import type { FeishuTransportFactory } from './feishu-transport.js'
import { FeishuRolePairing } from './feishu-role-pairing.js'
import { RoleFeishuRuntime } from './role-feishu-runtime.js'
import type { SkillFetch } from './skill-download.js'
import { FeishuRestoreStore } from './feishu-restore-store.js'
import type { FeishuRestoreInput } from './feishu-restore-contracts.js'
import { allowedWhileSilent } from './silent-mode.js'
import { createHandshake } from './kernel-handshake.js'
import { isSkillRequest, querySkills } from './skill-queries.js'
import {
  WorkspaceMaintenance,
  isMaintenanceRequest,
} from './workspace-maintenance.js'
import {
  deliverySchema,
  runSchema,
  requestSchema,
  type KernelEvent,
  type KernelHandshake,
  type KernelRequest,
  type KernelResponse,
} from './protocol.js'

export interface KernelOptions {
  /** 宿主可替换整个执行端口；桌面生产路径使用默认实现。 */
  execute?: CliExecutionPort
  dataDirectory: string
  sourceCommit: string
  onEvent?: (event: KernelEvent) => void
  credentials?: CredentialResolver
  feishuCredentials?: FeishuCredentialResolver
  feishuTransport?: FeishuTransportFactory
  skillFetch?: SkillFetch
  sessions?: CliSessionPort
  /** 只打开并核验数据，不连接飞书、不投递、不派发执行，直到收到 kernel.activate。 */
  silent?: boolean
}

/** 导入不读取 .env 或启动渠道；创建后仅恢复已授权的本机任务。 */
export const createKernel = (options: KernelOptions): EmbeddedKernel =>
  new EmbeddedKernel(options)

const channelPorts = (options: KernelOptions) => ({
  ...(options.feishuCredentials
    ? { credentials: options.feishuCredentials }
    : {}),
  ...(options.feishuTransport ? { factory: options.feishuTransport } : {}),
})

export class EmbeddedKernel {
  private readonly journal: KernelJournal
  private readonly store: WorkspaceStore
  private readonly service: WorkspaceService
  private readonly feishu: FeishuRuntime
  private readonly roleFeishu: RoleFeishuRuntime
  private readonly maintenance: WorkspaceMaintenance
  private readonly cliInspection: CliInspection
  private readonly restored: FeishuRestoreStore
  private readonly pairing = new FeishuRolePairing()
  private stopped = false
  private stopping: Promise<{ state: 'stopped' }> | undefined

  private readonly identity: KernelHandshake

  get handshake(): KernelHandshake {
    return {
      ...this.identity,
      activation: this.service.silent ? 'silent' : 'active',
    }
  }

  constructor(private readonly options: KernelOptions) {
    this.identity = createHandshake(options.sourceCommit)
    this.cliInspection = new CliInspection({ cwd: options.dataDirectory })
    this.journal = new KernelJournal(options.dataDirectory)
    try {
      this.store = new WorkspaceStore(this.journal.database)
      this.restored = new FeishuRestoreStore(this.store)
      this.service = new WorkspaceService({
        store: this.store,
        dataDirectory: options.dataDirectory,
        execute: options.execute ?? executeWithLiveInput,
        ...(options.credentials ? { credentials: options.credentials } : {}),
        ...(options.skillFetch ? { skillFetch: options.skillFetch } : {}),
        ...(options.sessions ? { sessions: options.sessions } : {}),
        silent: options.silent ?? false,
      })

      const channel = {
        store: this.store,
        service: this.service,
        ...channelPorts(options),
      }

      this.feishu = new FeishuRuntime(channel)
      this.roleFeishu = new RoleFeishuRuntime(channel)
      this.maintenance = new WorkspaceMaintenance({
        store: this.store,
        service: this.service,
        dataDirectory: options.dataDirectory,
        sourceCommit: options.sourceCommit,
      })
      this.emit('kernel.started')
      if (!this.service.silent) this.roleFeishu.restore()
    } catch (error) {
      this.journal.close()
      throw error
    }
  }

  async dispatch(input: unknown): Promise<KernelResponse> {
    const parsed = requestSchema.safeParse(input)
    if (!parsed.success)
      return this.reject(null, new Error('VALIDATION_FAILED'))
    const request = parsed.data
    if (
      (this.stopped || this.stopping) &&
      request.method !== 'kernel.shutdown'
    ) {
      return this.reject(request.requestId, new Error('KERNEL_STOPPED'))
    }
    try {
      if (this.service.silent && !allowedWhileSilent(request))
        throw new Error('KERNEL_SILENT')
      if (request.method === 'workspace.command') {
        const outcome = this.service.command(request)
        if (request.command.type === 'feishu.save')
          this.feishu.reconcileBinding()
        return {
          protocolVersion: 1,
          requestId: request.requestId,
          status: outcome.status,
          result: { id: outcome.id },
        }
      }
      return {
        protocolVersion: 1,
        requestId: request.requestId,
        status: 'completed',
        result: await this.query(request),
      }
    } catch (error) {
      return this.reject(request.requestId, error)
    }
  }

  private query(
    request: Exclude<KernelRequest, { method: 'workspace.command' }>,
  ): unknown {
    if (isMaintenanceRequest(request)) return this.maintenance.dispatch(request)
    if (request.method === 'workspace.preflight')
      return inspectTaskPreflight(this.store, request.input)
    if (request.method === 'workspace.runPreview')
      return readRunPreview(this.store, request.id)
    if (request.method === 'workspace.taskTimeline')
      return taskTimelinePage(this.store, request.input)
    if (isSkillRequest(request)) return querySkills(this.service, request)
    if (request.method === 'workspace.project.inspect')
      return inspectProject(this.store, request.input.projectId)
    if (request.method === 'kernel.cliCheck')
      return this.inspectCli(request.input)
    if (request.method.startsWith('feishu.pair.'))
      return this.pairing.dispatch(request)
    if (request.method.startsWith('feishu.'))
      return this.channelRequest(request)
    return this.execute(request)
  }

  private inspectCli(input: CliCheckInput) {
    if (input.cli === 'claude' && input.check === 'usage')
      return claudeUsageCheckResult(readClaudeUsage(this.store))
    return this.cliInspection.inspect(input)
  }

  private execute(
    request: Exclude<KernelRequest, { method: 'workspace.command' }>,
  ): unknown {
    switch (request.method) {
      case 'kernel.handshake':
        return this.handshake
      case 'kernel.activate':
        return this.activate()
      case 'kernel.health':
        return this.service.health()
      case 'kernel.diagnostics':
        return inspectWorkspaceEnvironment({
          store: this.store,
          dataDirectory: this.options.dataDirectory,
        })
      case 'kernel.events':
        return this.journal.read(request.after)
      case 'workspace.cliSessions':
        return this.service.cliSessions(request.input)
      case 'workspace.snapshot':
        return this.store.snapshot()
      case 'kernel.shutdown':
        return this.shutdown()
      default:
        return this.readObject(request)
    }
  }

  private readObject(request: KernelRequest): unknown {
    switch (request.method) {
      case 'workspace.delivery':
        return this.store.get('deliveries', request.id, deliverySchema)
      case 'workspace.run':
        return this.store.get('runs', request.id, runSchema)
      case 'workspace.activity':
        this.store.get('runs', request.id, runSchema)
        return this.store.activity(request.id)
      default:
        throw new Error('VALIDATION_FAILED')
    }
  }

  /** 宿主切换数据指针后调用；恢复的旧飞书关联仍须所有者另行确认。 */
  private activate(): { activation: 'active' } {
    if (this.service.silent) {
      this.service.activate()
      this.roleFeishu.restore()
    }
    return { activation: 'active' }
  }

  private restoredChannels(input: FeishuRestoreInput) {
    if (input.action === 'confirm') {
      this.service.assertWritable()
      this.restored.confirm(input)
      // 确认后按正常启动方式恢复私聊与项目话题群。
      this.roleFeishu.restore()
    }
    return this.restored.status()
  }

  private channelRequest(request: KernelRequest): unknown {
    switch (request.method) {
      case 'feishu.project':
        return this.roleFeishu.projects.dispatch(request.input)
      case 'feishu.restore':
        return this.restoredChannels(request.input)
      case 'feishu.connect':
        this.restored.assertConfirmed({ kind: 'workspace' })
        return this.feishu.connect().then(() => this.feishu.status())
      case 'feishu.disconnect':
        this.feishu.close()
        return this.feishu.status()
      case 'feishu.status':
        return this.feishu.status()
      case 'feishu.role.connect':
        this.restored.assertConfirmed({ kind: 'role', roleId: request.roleId })
        return this.roleFeishu
          .connect(request)
          .then(() => this.roleFeishu.status(request.roleId))
      case 'feishu.role.disconnect':
        this.roleFeishu.disconnect(request.roleId)
        return this.roleFeishu.status(request.roleId)
      case 'feishu.role.status':
        return this.roleFeishu.status(request.roleId)
      default:
        throw new Error('VALIDATION_FAILED')
    }
  }

  /** 等待 CLI 执行/停止结果落盘后才确认关闭，超时由宿主显示状态待确认。 */
  shutdown(): Promise<{ state: 'stopped' }> {
    if (this.stopping) return this.stopping
    this.stopping = this.close().catch((error: unknown) => {
      this.stopping = undefined
      throw error
    })
    return this.stopping
  }

  private async close(): Promise<{ state: 'stopped' }> {
    if (!this.stopped) {
      this.pairing.close()
      this.feishu.close()
      this.roleFeishu.close()
      await this.service.shutdown()
      await this.cliInspection.shutdown()
      await this.feishu.drain()
      await this.roleFeishu.drain()
      this.emit('kernel.stopped')
      this.journal.close()
      this.stopped = true
    }
    return { state: 'stopped' }
  }

  private emit(type: KernelEvent['type']): void {
    const event = this.journal.append(type)
    try {
      this.options.onEvent?.(event)
    } catch {
      /* 客户端通过游标补读已提交事件。 */
    }
  }

  private reject(requestId: string | null, error: unknown): KernelResponse {
    return {
      protocolVersion: 1,
      requestId,
      status: 'rejected',
      error: publicError(error),
    }
  }
}
