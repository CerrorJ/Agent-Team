import { z } from 'zod'

export const PROTOCOL_VERSION = 1 as const

export const requestBase = {
  protocolVersion: z.literal(PROTOCOL_VERSION),
  requestId: z.string().uuid(),
}
