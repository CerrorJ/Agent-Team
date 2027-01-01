import { minimumInteractiveVersion, versionAtLeast } from './cli-version.js'
import type { OpenRequest } from './interactive.js'
import { isRecord, type JsonRpcClient } from './json-rpc-client.js'
import type { TrustedAppTools } from './trusted-app-tools.js'

const timeout = 60_000
export const initializeAgy = async (rpc: JsonRpcClient) => {
  const response = await rpc.request(
    'initialize',
    {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'agent-team', version: '1.0.0' },
    },
    timeout,
  )

  if (
    !isRecord(response) ||
    response.protocolVersion !== 1 ||
    !isRecord(response.agentInfo) ||
    !versionAtLeast(
      String(response.agentInfo.version),
      minimumInteractiveVersion.agy,
    ) ||
    !isRecord(response.agentCapabilities)
  )
    throw new Error('请使用支持 ACP v1 的 Antigravity CLI 1.5.18 或更新版本')
  const capabilities = response.agentCapabilities.sessionCapabilities
  const prompts = response.agentCapabilities.promptCapabilities
  return {
    session: isRecord(capabilities) ? capabilities : {},
    image: isRecord(prompts) && prompts.image === true,
  }
}

const mcpServer = (tools: TrustedAppTools) => ({
  name: 'agent_team',
  command: tools.command,
  args: tools.args,
  env: Object.entries(tools.env).map(([name, value]) => ({ name, value })),
})

/** 只用 resume，不把 load 回放的旧消息和审批再当作本轮输出。 */
export const openAgySession = async (
  rpc: JsonRpcClient,
  request: OpenRequest,
  tools: TrustedAppTools,
  handshakeReady?: () => void,
) => {
  const { session: capabilities, image } = await initializeAgy(rpc)
  handshakeReady?.()
  if (request.images?.length && !image)
    throw new Error('Antigravity 当前版本未声明图片输入支持，未发送任务')
  const { sessionId, cwd } = request
  if (sessionId && !isRecord(capabilities.resume))
    throw new Error('Antigravity 无法续接会话')

  const response = await rpc.request(
    sessionId ? 'session/resume' : 'session/new',
    { sessionId, cwd, mcpServers: [mcpServer(tools)] },
    timeout,
  )

  if (!isRecord(response)) throw new Error('Antigravity 会话响应无效')
  const id = sessionIdentifier(response.sessionId, sessionId)
  await configureSession(rpc, id, request)
  const models = response.models

  const model =
    request.model ?? (isRecord(models) ? models.currentModelId : undefined)

  return { id, model }
}

const sessionIdentifier = (received: unknown, expected?: string): string => {
  const id = received === undefined ? expected : received
  if (typeof id !== 'string' || !id.trim() || (expected && expected !== id))
    throw new Error('Antigravity 会话标识不匹配')
  return id
}

// 模型改变会重新生成可用思考档位，必须依次设置。
const configureSession = async (
  rpc: JsonRpcClient,
  id: string,
  request: OpenRequest,
) => {
  for (const [configId, value] of [
    ['model', request.model],
    ['thought_level', request.reasoningEffort],
  ] as const) {
    if (value)
      await rpc.request(
        'session/set_config_option',
        { sessionId: id, configId, value },
        timeout,
      )
  }
}
