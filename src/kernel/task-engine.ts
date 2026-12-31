import { builtinNames } from './builtin-roles.js'
import type { ModelProfile } from './product-contracts.js'
import { modelProfileSchema } from './product-contracts.js'
import { ProductStore } from './product-store.js'
import {
  roleVersionSchema,
  runSchema,
  type RoleVersion,
  type Run,
  type Task,
} from './business-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'
import type { EngineModel, TaskEngine } from './task-engine-contracts.js'

export type RunEngine = Pick<Run, 'roleSnapshot' | 'reasoningEffort'>

/**
 * 角色只说明“谁来做”，引擎说明“用什么做”；执行前在这里合成一份固定快照。
 * 原生会话按 CLI 隔离，用户可以在下一轮切换引擎。
 */
export const captureTaskEngine = (
  store: WorkspaceStore,
  task: Task,
): RunEngine => {
  const saved = store.get('role_versions', task.roleId, roleVersionSchema)
  const cli = taskCli(store, task, saved)

  const role = saved.builtin
    ? {
        ...saved,
        builtin: cli,
        name: builtinNames[cli],
      }
    : saved

  assertEnginePermission(role, cli)
  const chosen = chosenModel(store, task, cli)
  if (chosen) return withModel(role, cli, chosen)
  return {
    roleSnapshot:
      role.cli === cli
        ? { ...role, cli }
        : { ...role, cli, model: '', modelProfileSnapshot: null },
  }
}

// ACP 的 sandbox 只限制终端，无法保证文件工具和本机 MCP 只读。切换引擎也要校验。
export const assertEnginePermission = (
  role: Pick<RoleVersion, 'permission'>,
  cli: RoleVersion['cli'],
): void => {
  if (cli === 'agy' && role.permission === 'read-only')
    throw new Error('CAPABILITY_UNSUPPORTED')
}

const withModel = (
  role: RoleVersion,
  cli: TaskEngine['cli'],
  chosen: { profile: ModelProfile | null; engine?: EngineModel | undefined },
): RunEngine => ({
  roleSnapshot: {
    ...role,
    cli,
    model: chosen.engine?.model || chosen.profile?.model || '',
    modelProfileSnapshot: chosen.profile,
  },
  ...(chosen.engine?.reasoningEffort
    ? { reasoningEffort: chosen.engine.reasoningEffort }
    : {}),
})

const chosenModel = (
  store: WorkspaceStore,
  task: Task,
  cli: TaskEngine['cli'],
) => {
  const engine = task.engine?.selection
  if (engine)
    return {
      engine,
      profile: engine.modelProfileRef
        ? resolveModelProfile(store, engine.modelProfileRef, cli)
        : null,
    }
  // 升级前的对话只保存了模型配置引用，继续按原选择执行。
  if (!task.runModelProfileRef) return undefined
  return { profile: resolveModelProfile(store, task.runModelProfileRef, cli) }
}

/** 旧对话没有引擎记录：先看它实际用过的 CLI，再看角色默认值，都没有就要求用户选择。 */
export const taskCli = (
  store: WorkspaceStore,
  task: Task,
  role: RoleVersion,
): TaskEngine['cli'] => {
  if (task.engine) return task.engine.cli

  const used = store
    .list('runs', runSchema)
    .filter((run) => run.taskId === task.id)
    .at(-1)?.roleSnapshot.cli

  const cli = used ?? role.cli
  if (!cli) throw new Error('ENGINE_REQUIRED')
  return cli
}

/** 创建对话时确定 CLI；客户端未选择时采用角色默认值。 */
export const resolveTaskEngine = (
  store: WorkspaceStore,
  role: RoleVersion,
  engine: TaskEngine | undefined,
): TaskEngine => {
  assertEnginePermission(role, engine?.cli ?? role.cli)
  if (!engine) {
    if (!role.cli) throw new Error('ENGINE_REQUIRED')
    return { cli: role.cli }
  }
  assertEngineModel(store, engine.cli, engine.selection)
  return engine
}

export const assertEngineModel = (
  store: WorkspaceStore,
  cli: TaskEngine['cli'],
  selection: EngineModel | null | undefined,
): void => {
  if (selection?.modelProfileRef)
    resolveModelProfile(store, selection.modelProfileRef, cli)
}

const resolveModelProfile = (
  store: WorkspaceStore,
  ref: { id: string; version: number },
  cli: TaskEngine['cli'],
): ModelProfile => {
  const profile = new ProductStore(store).get(
    'model_profiles',
    ref,
    modelProfileSchema,
  )

  if (profile.cli !== cli) throw new Error('CLI_MODEL_MISMATCH')
  return profile
}
