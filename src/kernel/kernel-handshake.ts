import {
  DATA_SCHEMA_VERSION,
  KERNEL_VERSION,
  PROTOCOL_VERSION,
  handshakeSchema,
  type KernelHandshake,
} from './protocol.js'

/** 桌面据此判断内核是否支持某项能力；只增不改名。 */
const capabilities = [
  'health',
  'persistent-events',
  'graceful-shutdown',
  'local-workflow',
  'product-catalog',
  'requirement-metadata',
  'project-settings',
  'role-engine-separation',
  'conversation-resume',
  'team-autonomy',
  'schedules',
  'agent-schedules',
  'context-compaction',
  'cli-history',
  'product-spec',
  'role-configuration',
  'role-copy',
  'task-preflight',
  'team-workflow',
  'team-configuration',
  'codex-and-claude',
  'human-workflow',
  'feishu-channel',
  'role-feishu-routing',
  'project-feishu-topics',
  'skills',
  'workspace-backup',
  'environment-diagnostics',
  'cli-checks',
  'project-inspection',
  'silent-start',
  'restore-abort',
  'feishu-restore-confirmation',
  'run-reconcile',
  'directory-confirmation',
] as const

export const createHandshake = (sourceCommit: string): KernelHandshake => {
  return handshakeSchema.parse({
    kernelVersion: KERNEL_VERSION,
    protocolVersion: PROTOCOL_VERSION,
    dataSchemaVersion: DATA_SCHEMA_VERSION,
    sourceCommit: sourceCommit,
    capabilities,
    activation: 'active',
    unavailable: [],
    runtime: {
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch,
    },
  })
}
