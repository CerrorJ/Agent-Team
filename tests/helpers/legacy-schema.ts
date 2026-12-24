import { dropProjectFeishuSchema } from '../../src/kernel/project-feishu-schema.js'
import { dropFeishuTopicSchema } from '../../src/kernel/feishu-topic-schema.js'
import { dropScheduleSchema } from '../../src/kernel/schedule-schema.js'

/** 把刚建好的当前库还原为 v14 之前的物理结构，用来模拟旧版本留下的数据。 */
export const revertLatestSchemas = `${dropFeishuTopicSchema}${dropScheduleSchema}${dropProjectFeishuSchema}
  DROP INDEX one_active_run_per_task;
  CREATE UNIQUE INDEX one_active_run_per_task ON runs(task_id)
      WHERE state IN ('queued','preparing','running','stopping','waiting_input','waiting_approval');
`
