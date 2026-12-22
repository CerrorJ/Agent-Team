import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'

const idle = 'setInterval(()=>{},1000)'

/** 与 spawnCli 相同：POSIX 使用独立进程组，使登记的 PID 同时是组号。 */
const launch = (script: string): ChildProcess =>
  spawn(process.execPath, ['-e', script], {
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  })

/** 只创建并终止自己的空闲进程；测试不得按 PID 操作其他进程。 */
export const idleProcess = () => {
  const child = launch(idle)
  const startedAt = new Date().toISOString()
  return {
    pid: child.pid!,
    startedAt,
    stop: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return
      const exited = once(child, 'exit')
      child.kill('SIGKILL')
      await exited
    },
  }
}

/**
 * 根进程创建一个后代后立即退出，模拟 CLI 已退出但工具子进程仍在运行。
 * Windows 上 Node 会连带结束非 detached 子进程；POSIX 则须留在同一进程组。
 */
export const orphanedProcess = async () => {
  const child = launch(
    `const c=require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(idle)}],{stdio:'ignore',windowsHide:true,detached:process.platform==='win32'});
    c.once('spawn',()=>{process.stdout.write(String(c.pid)+'\\n',()=>process.exit(0))})`,
  )

  const startedAt = new Date().toISOString()
  const exited = once(child, 'exit')
  const [output] = (await once(child.stdout!, 'data')) as [Buffer]
  const descendant = Number(output.toString())
  await exited
  return {
    pid: child.pid!,
    startedAt,
    stop: async () => {
      try {
        process.kill(descendant, 'SIGKILL')
      } catch {
        return
      }
      for (let attempt = 0; attempt < 100; attempt++) {
        try {
          process.kill(descendant, 0)
        } catch {
          return
        }
        await delay(20)
      }
    },
  }
}
