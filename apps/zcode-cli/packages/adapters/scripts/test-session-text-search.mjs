import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync(":memory:");
const { runSqliteSessionMigrations } =
  await import("../src/storage/session-store/migration-runner.ts");
runSqliteSessionMigrations(db, ":memory:");
console.log(
  "迁移执行完成，最后一条",
  db.prepare("select id from schema_migration order by id desc limit 1").get().id,
);
const { searchSessionText } = await import("../src/storage/session-store/repositories/messages.ts");
const BS = String.fromCharCode(92);
const DQ = '"';
db.exec(
  "insert into session(id,project_id,slug,directory,title,version,time_created,time_updated) values('s1','p','s1','d','t','1',1,1)",
);
const msg = (id, role) =>
  db
    .prepare("insert into message(id,session_id,time_created,time_updated,data) values(?,?,1,1,?)")
    .run(id, "s1", JSON.stringify({ id, sessionID: "s1", role, time: { created: 1 } }));
const part = (id, mid, type, data) =>
  db
    .prepare(
      "insert into part(id,message_id,session_id,time_created,time_updated,data) values(?,?,?,?,1,?)",
    )
    .run(id, mid, "s1", 1, JSON.stringify({ id, messageID: mid, sessionID: "s1", type, ...data }));
msg("m1", "user");
part("p1", "m1", "text", { text: "上下文压缩阈值默认是 65%" });
part("p2", "m1", "tool", {
  callID: "c",
  tool: "Bash",
  state: { input: { content: "阈值" }, status: "completed", output: "阈值" },
});
msg("m2", "assistant");
part("p3", "m2", "text", { text: "Threshold is 30_percent" });
part("p4", "m2", "text", { text: "提醒", synthetic: true });
msg("m3", "user");
part("p5", "m3", "text", { text: `say ${DQ}hello${DQ} and C:${BS}path` });
const run = (p) => searchSessionText(db, { limit: 50, ...p });
const show = async (_label, _p) => {
  const r = await run(p);
  console.log(label.padEnd(36), "=>", r.hits.map((h) => h.partID).join(",") || "无");
};
const expect = {
  "literal 阈值": "p1",
  "literal threshold（区分大小写）": "无",
  "literal Threshold（区分大小写）": "p3",
  "literal threshold（不区分）": "p3",
  "literal 30_percent（_ 当普通字符）": "p3",
  "literal 30Xpercent（_ 不当通配）": "无",
  "like 30_percent（_ 通配）": "p3",
  "like 30Xpercent": "无",
  "like Th%percent（% 通配）": "p3",
  "like 0_percent": "p3",
  "like %阈值%默认": "p1",
  "literal 65%（% 当普通字符）": "p1",
  "literal 65X（% 不当通配）": "无",
  'literal 含引号 "hello"': "p5",
  "literal C:\\path": "p5",
  限定不存在的会话: "无",
};
let failed = 0;
for (const [label, p] of [
  ["literal 阈值", { pattern: "阈值", mode: "literal", ignoreCase: false }],
  ["literal threshold（区分大小写）", { pattern: "threshold", mode: "literal", ignoreCase: false }],
  ["literal Threshold（区分大小写）", { pattern: "Threshold", mode: "literal", ignoreCase: false }],
  ["literal threshold（不区分）", { pattern: "threshold", mode: "literal", ignoreCase: true }],
  [
    "literal 30_percent（_ 当普通字符）",
    { pattern: "30_percent", mode: "literal", ignoreCase: true },
  ],
  [
    "literal 30Xpercent（_ 不当通配）",
    { pattern: "30Xpercent", mode: "literal", ignoreCase: true },
  ],
  ["like 30_percent（_ 通配）", { pattern: "30_percent", mode: "like", ignoreCase: true }],
  ["like 30Xpercent", { pattern: "30Xpercent", mode: "like", ignoreCase: true }],
  ["like Th%percent（% 通配）", { pattern: "Th%percent", mode: "like", ignoreCase: false }],
  ["like 0_percent", { pattern: "0_percent", mode: "like", ignoreCase: false }],
  ["like %阈值%默认", { pattern: "%阈值%默认", mode: "like", ignoreCase: true }],
  ["literal 65%（% 当普通字符）", { pattern: "65%", mode: "literal", ignoreCase: true }],
  ["literal 65X（% 不当通配）", { pattern: "65X", mode: "literal", ignoreCase: true }],
  ['literal 含引号 "hello"', { pattern: '"hello"', mode: "literal", ignoreCase: false }],
  ["literal C:\\path", { pattern: "C:\\path", mode: "literal", ignoreCase: false }],
  [
    "限定不存在的会话",
    { pattern: "阈值", mode: "literal", ignoreCase: false, sessionIDs: ["nope"] },
  ],
]) {
  const r = await run(p);
  const got = r.hits.map((h) => h.partID).join(",") || "无";
  const ok = got === expect[label];
  if (!ok) failed += 1;
  console.log(
    ok ? "通过" : "失败",
    label.padEnd(36),
    "=>",
    got,
    ok ? "" : `（期望 ${expect[label]}）`,
  );
}
const t = await run({ pattern: "s", mode: "literal", ignoreCase: true, limit: 1 });
const all = await run({ pattern: "s", mode: "literal", ignoreCase: true, limit: 50 });
if (all.hits.length < 2) throw new Error("夹具应有至少两条命中");
console.log(
  t.hits.length === 1 && t.truncated ? "通过" : "失败",
  "limit=1 =>",
  t.hits.length,
  "truncated",
  t.truncated,
);
const plan = db
  .prepare(
    "explain query plan select p.id from part p indexed by part_text_search_idx where json_extract(p.data,'$.type')='text' and json_extract(p.data,'$.text') like '%a%'",
  )
  .all()
  .map((r) => r.detail)
  .join(" | ");
console.log("全库查询计划:", plan);
console.log(failed === 0 ? "存储层语义全部通过" : `有 ${failed} 条失败`);
