// History 工具跨会话 grep 的正文索引（omz 自有迁移，不属于上游 ZCode）。
//
// 为什么需要：History 从根路径发起 grep 时要找出含关键词的对话正文。part 表里 97% 的体积
// 是工具结果，直接 `where json_extract(data,'$.type')='text' and ... like` 必须把整张表读一遍
// 才能判断每一行的类型（真机 8.4 GB 实测 24 到 28 秒）。这个部分索引只收录 text 类 part 的
// 正文与所属会话，查询规划器会改为扫这 211 MB 的索引（真机实测全库 1.1 秒）。
//
// 几条刻意为之的设计：
// 1) 只收录 `type='text'`：grep 只搜 user/assistant 的对话正文，不搜工具调用与结果。
// 2) 第二列带 session_id：限定工作区或若干会话时不必回大表取会话 id（真机实测 4.2 秒降到
//    1.4 秒）。
// 3) 用表达式索引而不是单独建表：由 SQLite 自动维护，不需要触发器与回填逻辑，也不存在
//    副本不同步的风险。代价是升级后首次启动多一次建索引（真机实测 26 到 28 秒），走现有
//    启动迁移等待页。
// 4) json_extract 取出的是已解码的正文，关键词不需要做 JSON 转义。
//
// 上游同步注意：上游若也新增 0025，编号会重复但 id 不冲突（迁移按 id 记账、按列表顺序执行）。

export const OMZ_PART_TEXT_SEARCH_INDEX_MIGRATION_SQL = `
      create index if not exists part_text_search_idx
        on part(json_extract(data, '$.text'), session_id)
        where json_extract(data, '$.type') = 'text';
    `;
