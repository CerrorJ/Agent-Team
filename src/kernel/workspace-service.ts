import { CommandLedger } from './command-ledger.js'
import {
  prepareCatalogCommand,
  type CatalogCommand,
} from './catalog-commands.js'
import { prepareRunCommand, type RunCommand } from './run-commands.js'
import { prepareRunReconcile } from './run-reconcile.js'
import { prepareProjectDirectory } from './project-directory.js'
import type { KernelHealth } from './health-contracts.js'
import { acceptDelivery } from './acceptance-command.js'
import { LocalScheduler } from './local-scheduler.js'
import { saveProductObject, isProductCommand } from './product-commands.js'
import { setRoleEnabled, isRoleLifecycleCommand } from './role-commands.js'
import { isBuiltinRoleCommand, prepareBuiltinRole } from './builtin-roles.js'
import { isRoleArchiveCommand, prepareRoleArchive } from './role-archive.js'
import { prepareTeamCommand, isTeamCommand } from './team-commands.js'
import {
  isScheduleCommand,
  prepareScheduleCommand,
} from './schedule-commands.js'
import type { CliExecutionPort } from './run-execution.js'
import type { CredentialResolver } from './credential-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'
import type { BusinessCommand } from './business-contracts.js'
import { prepareHumanResolution } from './human-commands.js'
import type { HumanActor } from './human-contracts.js'
import { expireHumanRequests } from './human-expiration.js'
import { FeishuStore } from './feishu-store.js'
import { SkillStore, type SkillCommand } from './skill-store.js'
import { SkillRuntime } from './skill-runtime.js'
import type { SkillDiscovery } from './skill-discovery.js'
import type { SkillFetch } from './skill-download.js'
import { reconcileDefaultProject } from './default-project.js'
import { updateTaskRunInput } from './task-run-input.js'
import { steerRun } from './run-steer.js'
import { flushLiveInput } from './live-input.js'
import { archiveTask } from './task-archive.js'
import { requestCompaction } from './context-compaction.js'
import { nativeCliSessions, type CliSessionPort } from './cli-session-port.js'
import { listHistorySessions } from './history-sessions.js'
import type {
  CliSessions,
  CliSessionsInput,
} from './conversation-session-contracts.js'

export interface CommandOutcome {
  id: string
  status: 'accepted' | 'completed'
}

/** 桌面与其他渠道共用的应用入口；操作者身份由宿主绑定，不接收页面自报身份。 */
export class WorkspaceService {
  private readonly ledger: CommandLedger
  private scheduler: LocalScheduler | undefined
  private skills: SkillRuntime | undefined
  private active = false
  private closing = false
  private restorePrepared = false

  constructor(
    private readonly options: {
      store: WorkspaceStore
      dataDirectory: string
      execute?: CliExecutionPort
      credentials?: CredentialResolver
      skillFetch?: SkillFetch
      silent?: boolean
      sessions?: CliSessionPort
    },
  ) {
    this.ledger = new CommandLedger(options.store)
    if (!options.silent) this.activate()
  }

  get silent(): boolean {
    return !this.active
  }

  /**
   * 调度器和技能安装一经构造就会恢复排队、定时派发或下载，静默期间因此不创建实例。
   * 重复激活无副作用；中途失败仍算未激活，可再次调用。
   */
  activate(): void {
    if (this.active) return
    const { options } = this
    reconcileDefaultProject(options.store, options.dataDirectory)
    this.scheduler ??= new LocalScheduler({
      ...options,
      schedulesHeld: () => this.restorePrepared,
    })
    this.scheduler.recover()
    this.skills ??= new SkillRuntime({
      ...options,
      ...(options.skillFetch ? { fetcher: options.skillFetch } : {}),
    })
    this.active = true
  }

  command(
    input: { key: string; command: BusinessCommand },
    actor: HumanActor = { channel: 'desktop', identity: 'local-owner' },
  ): CommandOutcome {
    this.assertAcceptable(input.command)
    const previous = this.ledger.find<CommandOutcome>(input)
    if (previous) return previous
    if (startsExecution(input.command)) this.scheduler?.assertAccepting()
    expireHumanRequests(this.options.store)

    const operation =
      input.command.type === 'human.resolve'
        ? prepareHumanResolution({
            store: this.options.store,
            command: input.command,
            actor,
          })
        : this.prepare(input.command, actor)

    const result = this.ledger.execute(input, () => ({
      ...operation(),
      status:
        input.command.type.startsWith('run.') ||
        ['team.start', 'schedule.run', 'task.compact'].includes(
          input.command.type,
        )
          ? ('accepted' as const)
          : ('completed' as const),
    }))

    // 提交之后才送入：回执和消息都已保存，送入中途退出也不会丢失或重复。
    if (input.command.type === 'run.steer')
      flushLiveInput(this.options.store, input.command.runId)
    this.scheduler?.kick()
    this.skills?.kick()
    return result
  }

  /**
   * 退出因待确认执行而失败后，内核仍存活但不再受理业务；此时只放行对账，
   * 否则所有者没有任何办法完成退出。
   */
  private assertAcceptable(command: BusinessCommand): void {
    if (this.closing && command.type === 'run.reconcile') return
    this.assertWritable()
  }

  /** 静默、退出或已准备恢复时，业务命令与渠道确认一律拒绝写入。 */
  assertWritable(): void {
    if (this.closing) throw new Error('KERNEL_STOPPED: 内核正在退出')
    if (this.silent) throw new Error('KERNEL_SILENT')
    if (this.restorePrepared) throw new Error('BACKUP_RESTART_REQUIRED')
  }

  /** 只读查询用户自己的 CLI 会话，不登记也不修改它们。 */
  cliSessions(query: CliSessionsInput): Promise<CliSessions> {
    const { store, sessions = nativeCliSessions } = this.options
    return listHistorySessions({ store, sessions, query })
  }

  /** 查询公开技能目录会访问外网，静默或退出期间不受理；结果不写入工作台。 */
  skillDiscovery(): SkillDiscovery {
    this.assertWritable()
    if (!this.skills) throw new Error('KERNEL_SILENT')
    return this.skills.discovery
  }

  /**
   * 渠道消息一次完成“建立或续接对话并开始执行”，与命令共用幂等回执、可写检查和调度唤醒。
   * 同一条消息重投时直接返回首次结果。
   */
  receive<T>(
    input: { key: string; command: Record<string, unknown> },
    prepare: (dataDirectory: string) => () => T,
  ): T {
    this.assertWritable()
    const previous = this.ledger.find<T>(input)
    if (previous) return previous
    this.scheduler?.assertAccepting()
    expireHumanRequests(this.options.store)

    const result = this.ledger.execute(
      input,
      prepare(this.options.dataDirectory),
    )

    this.scheduler?.kick()
    return result
  }

  health(): KernelHealth {
    return this.scheduler?.health() ?? { state: 'running' }
  }

  async shutdown(): Promise<void> {
    this.closing = true
    await this.skills?.shutdown()
    await this.scheduler?.shutdown()
  }

  freezeForRestore(): void {
    this.restorePrepared = true
  }

  /** 宿主放弃切换后恢复原工作台写入；候选目录与当前数据互不影响。 */
  releaseRestore(): void {
    this.restorePrepared = false
  }

  private prepare(
    command: Exclude<BusinessCommand, { type: 'human.resolve' }>,
    actor: HumanActor,
  ): () => { id: string } {
    const { store, dataDirectory } = this.options
    if (command.type.startsWith('skill.'))
      return () => new SkillStore(store).command(command as SkillCommand)
    if (command.type === 'feishu.save')
      return () => new FeishuStore(store).save(command)
    if (isRecordCommand(command))
      return prepareRecordCommand(store, command, actor)
    if (isProductCommand(command))
      return () => saveProductObject({ store, command })
    if (isBuiltinRoleCommand(command)) return prepareBuiltinRole(store, command)
    if (isRoleArchiveCommand(command)) return prepareRoleArchive(store, command)
    if (isRoleLifecycleCommand(command))
      return () => setRoleEnabled(store, command)
    if (isScheduleCommand(command))
      return prepareScheduleCommand({ store, command, dataDirectory })
    if (isTeamCommand(command))
      return prepareTeamCommand({ store, command, dataDirectory })
    return this.prepareTaskCommand(
      command as Exclude<typeof command, SkillCommand>,
    )
  }

  private prepareTaskCommand(
    command:
      | CatalogCommand
      | RunCommand
      | Extract<BusinessCommand, { type: 'delivery.accept' }>,
  ): () => { id: string } {
    const { store, dataDirectory } = this.options
    if (command.type === 'delivery.accept')
      return () => acceptDelivery({ store, command })
    return isRunCommand(command)
      ? prepareRunCommand({ store, command, dataDirectory })
      : prepareCatalogCommand({ store, command, dataDirectory })
  }
}

const isRunCommand = (
  command: CatalogCommand | RunCommand,
): command is RunCommand =>
  ['run.start', 'run.retry', 'run.stop'].includes(command.type)

/** 只有这些命令会产生新的执行；停止与对账在调度降级时仍须可用。 */
const startsExecution = (command: BusinessCommand): boolean =>
  [
    'run.start',
    'run.retry',
    'team.start',
    'schedule.run',
    'task.compact',
  ].includes(command.type)

/** 只修正已有记录、不产生新执行的命令。 */
type RecordCommand = Extract<
  BusinessCommand,
  {
    type:
      | 'task.archive'
      | 'task.updateRunInput'
      | 'task.compact'
      | 'run.reconcile'
      | 'run.steer'
      | 'project.confirmDirectory'
  }
>

const isRecordCommand = (command: BusinessCommand): command is RecordCommand =>
  [
    'task.archive',
    'task.updateRunInput',
    'task.compact',
    'run.reconcile',
    'run.steer',
    'project.confirmDirectory',
  ].includes(command.type)

const prepareRecordCommand = (
  store: WorkspaceStore,
  command: RecordCommand,
  actor: HumanActor,
): (() => { id: string }) => {
  switch (command.type) {
    case 'task.archive':
      return () => archiveTask(store, command)
    case 'task.updateRunInput':
      return () => updateTaskRunInput(store, command)
    case 'run.steer':
      return () => steerRun(store, command)
    case 'task.compact':
      return () => requestCompaction(store, command)
    case 'run.reconcile':
      return prepareRunReconcile({ store, command, actor })
    case 'project.confirmDirectory':
      return prepareProjectDirectory({ store, command })
  }
}
