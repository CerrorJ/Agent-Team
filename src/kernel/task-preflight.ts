import { enginePolicies } from './task-engine-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'
import { publicError } from './public-errors.js'
import { executionPlan, preflightCommand } from './execution-plan.js'
import { executionQueueBlocker } from './queue-rules.js'
import { discoverTool } from './tool-discovery.js'
import {
  taskPreflightSchema,
  type PreflightInput,
  type PreflightCheck,
} from './preflight-contracts.js'

const queueCodes = {
  uncertain_project: 'STATE_UNCERTAIN',
  dependency_acceptance: 'DEPENDENCY_NOT_ACCEPTED',
  project_busy: 'PROJECT_BUSY',
  // 旧版本曾按角色限制并发，只为读取历史结果保留。
  role_busy: 'ROLE_BUSY',
  capacity: 'MACHINE_CAPACITY',
} as const

/** 只读预检不试跑、不修复、不预留槽位；认证及实际模型调用必须保留“未验证”。 */
export const inspectTaskPreflight = (
  store: WorkspaceStore,
  intent: PreflightInput,
) => {
  const base = {
    formatVersion: 1 as const,
    checkedAt: new Date().toISOString(),
    intent,
  }

  try {
    const plan = executionPlan(store, preflightCommand(intent))

    const checks = plan.configurations.flatMap((config) =>
      configurationChecks(store, config, plan.workDirectory),
    )

    checks.unshift({
      id: 'configuration',
      state: 'passed',
      code: 'CONFIGURATION_READY',
    })
    checks.push(workspaceCheck(plan.repository.workspaceMode, plan.resumed))
    // 观察到的目录身份只参与指纹，不改变已发布的预检结果结构。
    const { observedDirectory: _observed, ...repository } = plan.repository
    const canStart = !checks.some((check) => check.state === 'blocked')
    return taskPreflightSchema.parse({
      ...base,
      canStart,
      configurationFingerprint: canStart ? plan.configurationFingerprint : null,
      project: { ...plan.project, ...repository },
      tasks: plan.configurations.map(configurationSummary),
      checks,
    })
  } catch (error) {
    const { code } = publicError(error)
    return taskPreflightSchema.parse({
      ...base,
      canStart: false,
      configurationFingerprint: null,
      project: null,
      tasks: [],
      checks: [
        {
          id: code.startsWith('PROJECT_DIRECTORY_')
            ? 'directory'
            : 'configuration',
          state: 'blocked',
          code,
        },
      ],
    })
  }
}

/** 普通文件夹直接在项目目录执行，没有Git基线；界面据此提示不隔离、无改动明细。 */
const workspaceCheck = (
  mode: 'isolated' | 'shared',
  resumed: boolean,
): PreflightCheck => ({
  id: 'git',
  state: 'passed',
  code:
    mode === 'shared'
      ? 'SHARED_FOLDER_READY'
      : resumed
        ? 'CONVERSATION_WORKSPACE_READY'
        : 'GIT_BASELINE_READY',
})

type Configuration = ReturnType<typeof executionPlan>['configurations'][number]

const configurationSummary = ({
  task,
  roleSnapshot,
  reasoningEffort,
  feedbackSnapshot,
}: Configuration) => ({
  id: task.id,
  version: task.version,
  title: task.title,
  ...enginePolicies(task.engine),
  goal: task.goal,
  acceptanceCriteria: task.acceptanceCriteria,
  parentTaskId: task.parentTaskId ?? null,
  dependencyTaskIds: task.dependencyTaskIds ?? [],
  role: roleSummary(roleSnapshot),
  ...(reasoningEffort ? { reasoningEffort } : {}),
  requirementRef: task.requirementRef ?? null,
  feedback: feedbackSnapshot,
  ...(task.supplements?.length ? { supplements: task.supplements } : {}),
})

const configurationChecks = (
  store: WorkspaceStore,
  config: Configuration,
  workDirectory: string | undefined,
): PreflightCheck[] => {
  const { task, roleSnapshot } = config

  const blocker = executionQueueBlocker({
    store,
    run: { projectId: task.projectId, workDirectory },
    dependencyTaskIds: task.dependencyTaskIds ?? [],
  })

  return [
    {
      id: `cli-${task.id}`,
      taskId: task.id,
      state: discoverTool(roleSnapshot.cli) ? 'passed' : 'blocked',
      code: 'CLI_DISCOVERY',
    },
    {
      id: `queue-${task.id}`,
      taskId: task.id,
      state: blocker ? 'waiting' : 'passed',
      code: blocker ? queueCodes[blocker] : 'QUEUE_AVAILABLE',
    },
    {
      id: `authentication-${task.id}`,
      taskId: task.id,
      state: 'unverified',
      code: 'LIVE_AUTHENTICATION_UNVERIFIED',
    },
    {
      id: `version-${task.id}`,
      taskId: task.id,
      state: 'unverified',
      code: 'CLI_VERSION_UNVERIFIED',
    },
    {
      id: `model-${task.id}`,
      taskId: task.id,
      state: 'unverified',
      code: 'LIVE_MODEL_UNVERIFIED',
    },
  ]
}

const roleSummary = (role: Configuration['roleSnapshot']) => {
  const {
    id,
    version,
    name,
    cli,
    model,
    modelProfileSnapshot,
    permission,
    skills,
    maxConcurrency,
    responsibility,
    inputRequirements,
    deliveryRequirements,
  } = role

  return {
    id,
    version,
    name,
    cli,
    model,
    modelProfileSnapshot,
    permission,
    skills,
    maxConcurrency,
    responsibility,
    inputRequirements,
    deliveryRequirements,
  }
}
