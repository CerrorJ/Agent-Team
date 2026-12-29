import type {
  CliMessage,
  LiveInputState,
  SendOutcome,
} from '../cli/interactive.js'

interface QueuedMessage {
  message: CliMessage
  settle: (outcome: SendOutcome) => void
}

/**
 * 一次飞书任务的中途消息入口。模型还没开始时先排队，开始后按收到的顺序送入；
 * 任务结束时仍未送出的消息都有明确结论，由调用方告诉用户，不会自动再执行一次。
 */
export class RunLiveInput {
  private readonly queue: QueuedMessage[] = []

  constructor(private state: LiveInputState) {}

  /** 本次执行能否接收中途消息；还没开始工作时也算能。 */
  get accepting(): boolean {
    return this.state !== 'unsupported'
  }

  submit(message: CliMessage): Promise<SendOutcome> {
    return new Promise((settle) => {
      this.queue.push({ message, settle })
      this.flush()
    })
  }

  /** 执行器报告入口变化。 */
  change(state: LiveInputState): void {
    this.state = state
    this.flush()
  }

  /** 任务已经结束。已写给 CLI 的消息由连接断开时给出结论。 */
  close(): void {
    this.change('unsupported')
  }

  private flush(): void {
    const { state } = this
    if (state === 'waiting') return
    for (const { message, settle } of this.queue.splice(0))
      if (state === 'unsupported') settle('rejected')
      else
        void state
          .send(message)
          .catch((): SendOutcome => 'unknown')
          .then(settle)
  }
}
