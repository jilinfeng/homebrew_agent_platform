// Offline packing simulation. No network, database, model calls or user content.
import assert from "node:assert/strict";
import { semanticGroups, semanticRequest } from "../src/capabilities/memory-semantic.js";

const hour = 3600000;
const rows = Array.from({length:10000}, (_,i) => ({
  session_id: Math.floor(i / 10), run_id: i, created_at: new Date(i * 24 * hour / 10000),
  prompt: i % 100 ? "帮我检查代码" : "以后报告分组" + (i / 100 % 80) + "统一按自然周统计",
}));
const candidates = semanticGroups(rows,true);
assert.equal(new Set(rows.map((r) => r.session_id)).size,1000);
assert.equal(candidates.length,80);
const count = candidates.reduce((n,m) => n + m.sources.length,0);
assert.equal(count,100);

for (const size of [40,100]) {
  const notes = Array.from({length:size},(_,i) => ({
    id:String(i),title:"报表字段规范"+i,sourceRun:"r",kind:"decision",
    content:"本项目每周报表的日期统一采用北京时间并保留完整年份",
  }));
  notes.push({id:"manual",title:"编码风格",content:"长手工正文".repeat(500),locked:true,kind:"decision"});
  for (const expand of [false,true]) {
    // Upper bound for one project starting the day with a full backlog.
    // All 80 distinct signals arrived on the previous day. Assume idle resources.
    const queue = [...candidates];
    const batches = [];
    let last = -24;
    for (let t=0; t<24 && queue.length; t++) {
      const plan = semanticRequest("qwen","fixture",queue,notes,expand);
      assert.ok(plan && plan.catalog.length === notes.length);
      if (t-last < (plan.expanded ? 6 : 12) || batches.length >= (plan.expanded ? 4 : 3)) continue;
      const bytes = Buffer.byteLength(plan.body);
      assert.ok(bytes <= (plan.expanded ? 8000 : 5200));
      batches.push({hour:t,signals:plan.batch.length,bytes,full:plan.catalog.filter((n) => n.full).length});
      queue.splice(0,plan.batch.length);
      last=t;
    }
    const oldestHours = queue.length ? Math.floor(48 - queue[0].sources[0].created_at / hour) : 0;
    assert.ok(batches.length && batches[0].signals>5);
    console.log(JSON.stringify({size,expand,filtered:rows.length-count,duplicates:count-candidates.length,
      batches,backlog:queue.length,oldestHours,expired:0}));
  }
}
