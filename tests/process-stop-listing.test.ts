import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { test } from 'node:test'
import { listedProcesses, terminateCli } from '../src/cli/process-stop.js'
import type { ProcessStopReport } from '../src/cli/process-stop.js'

test('taskkill 清单与系统语言无关，根进程先退出时不能当作整棵树的证据', () => {
  const english = `SUCCESS: The process with PID 30 (child process of PID 20) has been terminated.
ERROR: The process with PID 40 (child process of PID 20) could not be terminated.
SUCCESS: The process with PID 20 (child process of PID 10) has been terminated.`

  assert.deepEqual(listedProcesses(english, 20, 10)?.sort(), [20, 30, 40])
  assert.deepEqual(
    listedProcesses('成功: 已终止 PID 20 (属于 PID 10 子进程)的进程。', 20, 10),
    [20],
  )
  assert.equal(
    listedProcesses('ERROR: The process "20" not found.', 20, 10),
    undefined,
  )
  assert.equal(listedProcesses('', 20, 10), undefined)
})

test(
  '终止期间子进程自行退出仍能确认整棵树结束',
  { skip: process.platform !== 'win32', timeout: 40_000 },
  async () => {
    // 多个寿命错开的子进程，使 taskkill 枚举与逐个终止之间必有目标自行消失。
    const script = `const cp=require('node:child_process');let ready=0;
      for(let i=0;i<8;i++){const c=cp.spawn(process.execPath,['-e','setTimeout(()=>{},'+(150+i*60)+')'],{stdio:'ignore'});
      c.once('spawn',()=>{if(++ready===8)process.stdout.write('ready')})}
      setInterval(()=>{},1000)`

    for (let round = 0; round < 6; round++) {
      const child = spawn(process.execPath, ['-e', script], {
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      })

      const closed = once(child, 'close')
      await once(child.stdout, 'data')
      let report: ProcessStopReport | undefined

      const stopped = await terminateCli(child, (result) => {
        report = result
      })

      await closed
      assert.equal(stopped, true, JSON.stringify(report))
      assert.equal(report?.outcome, 'confirmed')
    }
  },
)

test(
  '根进程已先退出时终止结果保持未确认',
  { skip: process.platform !== 'win32', timeout: 10_000 },
  async () => {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
    await once(child, 'close')
    assert.equal(await terminateCli(child), false)
  },
)
