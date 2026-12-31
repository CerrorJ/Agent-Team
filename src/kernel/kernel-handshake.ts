import {
  DATA_SCHEMA_VERSION,
  KERNEL_VERSION,
  PROTOCOL_VERSION,
  handshakeSchema,
  type KernelHandshake,
} from './protocol.js'
import { kernelCapabilities } from './kernel-capabilities.js'

export const createHandshake = (sourceCommit: string): KernelHandshake => {
  return handshakeSchema.parse({
    kernelVersion: KERNEL_VERSION,
    protocolVersion: PROTOCOL_VERSION,
    dataSchemaVersion: DATA_SCHEMA_VERSION,
    sourceCommit: sourceCommit,
    capabilities: kernelCapabilities,
    activation: 'active',
    unavailable: [],
    runtime: {
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch,
    },
  })
}
