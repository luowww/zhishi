# 英语生词本「每日学习闭环」对抗式审计（第四轮）

> 审计对象：`backend/src/plugins/builtin/english_wordbook/`（store / tools / routes / `__init__.py`）+
> `backend/tests/test_plugin_english_wordbook.py` + `docs/plugins/english-wordbook-plugin.md`
> 本轮改动：状态分类、每日 goal/new_limit、复习会话（session）、`/words?status=`、8 工具、两页、60 测试、文档重写。
>
> 审计方式：只读代码 + 跑只读命令（pytest 通过）；另外用**内存 FakeApi**（实现 `api.data` / `api.state` / `api.log`，
> 直接驱动真实 `store` / `tools` 模块）做定向探针复现，探针脚本只放 `%TEMP%`，**没有改仓库任何代码**、没有 `git` 操作。
>
> 基线：`python -m pytest backend/tests/test_plugin_english_wordbook.py -q` → **60 passed, 60.41s**。
> 上一轮报告 `docs/archive/reviews/review-english-wordbook-adversarial.md` 的 P1/P2 已确认关闭；上一轮 P3 遗留项见 §8。
>
> **唯一写入文件：本报告。** 结论先行：**P0 无；P1 3 条；P2 4 条；P3 13 条。**
> 作为「每日学习闭环」交付：**不能**（P1-1/P1-2 会直接让用户/模型看到互相矛盾的状态）；
> 作为 demo/参考实现：**可以**，但文档里 4 处「已做到」的说法必须同步修正（否则会教出错误模式）。

---

## 1. 本轮改动核对（作者说法 vs 实际）

| # | 作者说法 | 核对结果 | 证据 |
|---|---|---|---|
| 1 | `store.py` 状态分类 `mastered > new > due > scheduled` | **属实**（互斥、按优先级） | `store.py:379-400`；`test_status_classification_boundaries` |
| 2 | 每日 `goal=10 / new_limit=5` 存 `api.state` | **属实**（设备级文件，非同步） | `store.py:116-122,711-786`；`api.py:838-903` |
| 3 | `new_today` 按 `first_review_at` 的 UTC 日 | **属实**；但 `stats.new_remaining` **没有**扣「已介绍未复习」（→ P1-2），且 UTC 日界让「今天」在北京时间 08:00 重置（→ P2-2） | `store.py:870,973-974,989`；探针 §4.2/§5.2 |
| 4 | 会话状态存 `api.data`（namespace=`session`） | **属实**；但 `asked` **跨天/跨轮永不自动清空**，次日 session 拿不到已到期的词（→ P1-1） | `store.py:83,854-858,868,923`；探针 §4.1 |
| 5 | `/words?status=&limit=&cursor=` 返回过滤后 total | **属实**；`limit` 负数被夹成 1、非法 status 在 HTTP 层是 200+`ok:false`（只有进程内 handler 契约），`total` 会二次全量扫描 | `routes.py:40-71`；`store.py:354-359,552-572` |
| 6 | 首复习时间字段 | **属实**，老数据缺字段有 `_hydrate` 兜底；但 `_hydrate` 对「word 为空串/None」「payload 非 dict」仍会留空/跳过 | `store.py:440-454,664-666`；探针 §7 |
| 7 | tools 4→8 | **属实**，注册顺序正确；所有工具只 `except AppError`，DB/磁盘类异常会裸抛（→ P3-3） | `tools.py:108-286`；`test_registers_every_surface` |
| 8 | routes 新 stats 字段 | **属实**；字段口径有历史命名 + 新词额度口径不一致问题 | `routes.py:73-83`；`store.py:936-991` |
| 9 | `__init__.py` 两页（wordbook 2 stat+全量词表；review 2 stat+due 列表+host tina） | **属实且合法**：两页都是 1 host + 3 动态组件（2 stat + 1 list），`source.route` 均为已注册路由，`total_path` 是真实字段 | `__init__.py:93-285`；`pages.py:79-85,1052-1058`；`test_pages_respect_dynamic_component_and_host_caps` |
| 10 | 提示词/技能更新 | **基本属实**；「背单词」技能 instruction 提到 `english_wordbook_stats`，但技能 `tools` 列表没有 stats（框架只展示不收敛，无功能影响，属文案不一致） | `__init__.py:305-321` |
| 11 | 测试 60 例 | **属实**：60 个 `def test_`，实跑 60 passed；但本轮 3 条 P1 恰恰都在测试盲区（见 §7） | 测试文件；pytest 输出 |
| 12 | 文档全量重写 | **属实（464 行）**，但至少 4 处与实现不符：`:148`「已掌握后被评 hard/again 会重新参与复习」（实际无入口）、`:190`「同一轮取过的词不会重复取」（>200 会重复）、`:202`「迁移后只剩一条记录」（hash+旧 key 双记录不清理）、`:167`「new_remaining=今天还可学新词数」（未扣已介绍未复习） | `docs/plugins/english-wordbook-plugin.md:148,167,190,202`；§4/§5 |

---

## 2. 结论摘要

| 级别 | 编号 | 一句话 | 位置 |
|---|---|---|---|
| P0 | — | 未发现（无崩溃/数据丢失/越权/注入） | — |
| **P1** | P1-1 | 会话 `asked` 永不自动清空：**次日 `session` 对 due 词返回「本轮已过完」，而 `due`/`stats`/review 页仍显示待复习**；跳过/未评分的词被永久藏起；「开始背单词」按钮不带 reset，闭环依赖模型自己想到 reset | `store.py:854-858,868,877-879,923`；`tools.py:216-220` |
| **P1** | P1-2 | 新词额度两套账：`stats.new_remaining/new_today` 不减「已介绍未复习」，同一时刻 `stats` 说「今天还可学 5 个新词」而 `session` 说「额度已经用完（今日新学 0 个）」；review 页「今日新学」也滞后 | `store.py:870-873,973-978,989`；`tools.py:167-173` |
| **P1** | P1-3 | `mastered` 实际是**终态**：`due_words`/`session` 都跳过 mastered，一旦「已掌握」再无入口复习；文档 `:148` 声称会被 hard/again 打回并「重新参与复习」，只有用户点名该词、模型直接调 `review` 才成立 | `store.py:387-392,602,881-884`；`docs:148` |
| P2 | P2-1 | hash 记录与旧 key 记录同时存在时**永不清理**：同一词出现两条卡（stats 算 2、列表两条），`remove` 只删 hash，用户看到「已移除」但词还在；session 可反复发「幽灵新词」（评分写 hash，旧卡永远 new） | `store.py:303-319,685-705,287-300`；`docs:202` |
| P2 | P2-2 | 「今天」用 UTC 日界：北京用户 **08:00 才重置每日额度/统计**，00:00–08:00 学的新词算前一天；UI/工具文案都叫「今日/今天」，与用户认知不一致 | `store.py:33-35,849,953-954`；`docs:127-128,433-435` |
| P2 | P2-3 | `goal/new_limit` 存 `api.state`（设备级）但 `new_today/asked_new_today` 在同步的 `api.data`：换设备目标丢失；A 设备改小上限后 B 设备仍按自己的上限发新词（可突破用户设置）；`/stats` 输出也随设备变 | `store.py:56-58,716-786,870-873` |
| P2 | P2-4 | 新设备在跨端同步**到达前**首次访问会懒播种 3 个示例词，且示例词写进同步的 `api.data`：示例词混入用户词本、total+3、占每日额度（seed 标记在设备级 `api.state`，挡不住新设备） | `store.py:1032-1093` |
| P3 | P3-1 | `SESSION_ASKED_LIMIT=200` 截断：>200 个词的一轮里，已取过的词会被再次返回（实测 210 个 due 词返回 201 个去重、重复 9 次）；文档 `:190`「同一轮不会重复取」不成立 | `store.py:131,923` |
| P3 | P3-2 | 会话坏数据不防御：`{"asked":123}` / `{"asked_new_today":3}` 直接 `TypeError`，工具只 catch `AppError` → 未处理异常 | `store.py:792-805`；`tools.py:184-188` |
| P3 | P3-3 | 工具/迁移只 catch `AppError`：DB 锁、磁盘、`_migrate_legacy_record` 删旧 key 失败等非 `AppError` 会裸抛给模型；文档称「不抛未处理异常」不成立 | `tools.py` 各 `except AppError`；`store.py:292-296` |
| P3 | P3-4 | `ease` 是死字段：被计算、夹取、但**不参与间隔**（文档承认最简 SRS），且工具文案从不展示；名字叫 ease 会被误读为 SM-2 | `store.py:90-102,667-673` |
| P3 | P3-5 | `session_next` 的 `new_pending` 实为「本会话尚未取过的新词数」，docstring `:840` 写「词本里还没学过的新词总数」；正好 5 个新词全介绍完未复习时，`session` 反而说「这一轮已经过完 5 个词」而不是额度用完 | `store.py:840,893`；`tools.py:206-221` |
| P3 | P3-6 | 文案错：`goal` 读路径失败报「设置每日目标失败」；review 页说未登录「显示空态」实际是错误态+重试；review 页「每天最多 5 个」写死，不随 `new_limit` 调整 | `tools.py:281-282`；`__init__.py:213-219` |
| P3 | P3-7 | `limit` 负数/0 被夹成 1（不是 422 也不是 0），客户端容易误读「要 0 条却得到 1 条」 | `store.py:354-359` |
| P3 | P3-8 | 词表顺序：`/words` 与 wordbook 页按 `record_id`(hash) 排序，批量添加的新词顺序随机（探针 `w1,w3,w7,w6,w4`），页面「全量词表」看起来乱；只有 `list` 工具按字母序 | `store.py:540-564`；`docs:119-120` |
| P3 | P3-9 | `get_word()` 没有任何工具/路由使用（文档 §3.6 却提到），死代码 | `store.py:575-588` |
| P3 | P3-10 | 每次读全量扫描：`/words` 过滤时 2 次全扫（page_words + count/stats），页面打开 3 个动态组件≈3 请求×~2 次全扫；1000 词可接受，词量大后线性放大，且无 count 接口/缓存 | `store.py:500-572`；`routes.py:51-59` |
| P3 | P3-11 | 前端动态源成功响应上限 256KB，而 wordbook 页一次要 `/words?limit=100`：100 张「合法上限」长卡（meaning 2000/example 1000 字符）可超限 → 整个词表显示「响应过大」错误态，而 stats 正常 | `frontend/src/lib/api.ts:1801-1803`；`PluginLayoutRenderer.tsx:496-520`；`store.py:488-491,349-351` |
| P3 | P3-12 | 会话「读-算-写」无 CAS：两端同时 `session_next` 通常各返回同一个词（重复介绍）并互丢 `asked`/`asked_new_today` 更新；文档 `:193-194` 已声明，但页面按钮/多设备场景常见，建议至少加提示或原子化 | `store.py:854-928`；`docs:193-194` |
| P3 | P3-13 | 上轮遗留未修：工具输出仍直接给 UTC ISO（`下次 due：2026-12-07T07:17:53+00:00`、`（due …+00:00）`），中国用户按本地时间误读 8 小时；本轮页面「今日」又放大了这个误解 | `tools.py:68,77` |

---

## 3. 详细发现（P1）

### P1-1 会话 `asked` 永不自动清空：次日复习闭环直接断掉，且与 due/stats/页面互相矛盾

**位置**：`store.py:854-858`（日界翻转只清 `asked_new_today`）、`store.py:868`（`asked = set(state["asked"])`）、
`store.py:877-879`（所有在 `asked` 里的词一律跳过）、`store.py:923`（只做 200 截断，永不清空）；
`tools.py:199-203`（提示「要重新开始一轮用 reset」）、`tools.py:216-220`（done 文案）。

**触发条件（最常见的正常路径）**：
1. 某天用户用 `session` 学完/考完一轮（每个词都被 `asked` 记下），正常 review；
2. 次日/到期日（easy 为 +3 天）这些词重新变为 `due`；
3. 用户点页面「开始背单词」——按钮消息是「开始背单词，用 english_wordbook_session 一次只问我一个词」，**不带 reset**；
4. `session_next` 的 due 候选被 `asked` 全部过滤 → 返回 `done=True`。

**实测证据**（内存 FakeApi + 真实 `store`/`tools`，北京时间 12-07 学完 alice/bob，12-10 到期）：

```
DAY4 DUE TOOL: 待复习 2 个词：
1. bob — b（due 2026-12-10T10:00:00+00:00）
2. alice — a（due 2026-12-10T10:00:00+00:00）
DAY4 SESSION TOOL: 这一轮已经过完 2 个词了。要再来一轮，调用 english_wordbook_session(reset=true)。
DAY4 STATS: 生词本共 2 个词：待复习 2 个，今日新学 0 个，已掌握 0 个；……
```

即：**同一个插件、同一时刻，`due`/`stats`/review 页 due 列表说「2 个待复习」，`session` 说「本轮已过完」**。
只有用户或模型自己想起来 `session(reset=true)` 才会重新排队；而 prompt（`__init__.py:66-72`）和两个页面按钮都没有「每天/新一轮先 reset」的指令。
**同一 bug 的另一个形态**：某词被 session 返回后用户没评分（跳过/中途退出/网络断），它仍在 `asked` 里；此后这个「还没学过」的新词
**既不会被 reintroduce，也不会被清出 `new_pending`**，直到 200 条截断或手动 reset（探针：day1 返回 carol 未评分，day2 返回 bob/alice 后 done，
`session` 的 `new_pending=0`，而 `stats.new_pending=3`，carol 永远轮不到）。

**影响**：
- 每日复习闭环**不是每日闭环**，而是「首轮 + 手动 reset」；产品页「背单词」的按钮路径直接失效。
- 用户/模型看到互相矛盾的数据，模型可能告诉用户「今天没复习了」，而页面右侧 due 列表还在。
- 放弃/跳过的词被静默藏起，用户无法再通过会话学到它们，与「同一轮取过的词不会重复返回」的本意相反。

**根因**：`asked` 是「同一轮已取过」集合，但「一轮」没有生命周期边界；只有 `reset_session()`（`store.py:813-824`）会清。
日界翻转代码只处理了 `asked_new_today`，漏了 `asked`。

**建议修法（最小改动）**：
1. `session_next` 在 `state["new_today_date"] != today_str` 时**同时清空 `asked`**（或只保留「当前仍 actionable 且确实需要保护的词」——不推荐，简单清空最稳）；
   并确保即使 `done` 也把「日界重置」写回（现在 done 分支 `return` 前不 `_save_session`，重置只存在内存里）。
2. 页面按钮 `开始背单词` 的 `args.text` 改为明确「新的一天从 session(reset=true) 开始」，或页面提供两个按钮（继续/新一天）。
3. `session` done 文案里若 `due_words` 非空而 `asked` 命中了它们，直接提示「上一轮已考过 N 个，重置才能再考」——但根本修法是自动清。

**建议测试**：monkeypatch `store.now_utc` 跨 UTC 日：day1 学完 2 词 → day2（due 时）`session_next` 必须返回其中一词；
未评分词次日必须能重新被介绍；`asked_count` 不能跨天累加。

---

### P1-2 新词额度两套口径：stats 说「还能学 5 个」，session 说「额度用完」，review 页「今日新学」滞后

**位置**：`store.py:870`（`new_today = first_review_at 今天`）、`store.py:871-873`（session 配额 = `new_limit - new_today - len(asked_new_today)`）、
`store.py:973-978`（stats 的 `new_today` 只看 `first_review_at`）、`store.py:989`（`new_remaining = new_limit - new_today`，**没减 `asked_new_today`**）；
`tools.py:167-173`（`stats` 工具把这套数给模型）、`tools.py:210-215`（session 说额度用完）。

**触发条件**：用户用 session 介绍了新词但还没评分（最常见：Tina 一个一个考，用户在回答中；或用户看完词就退出）。
此时词卡 `reviews==0`、`first_review_at==""`，被记在 session 的 `asked_new_today` 里。

**实测证据**（8 个新词，session 介绍 5 个、一个都没 review）：

```
STATS:   生词本共 8 个词：……今天还可学 5 个新词。
SESSION: 今天的 5 个新词额度已经用完了（今日新学 0 个）。可以用 english_wordbook_goal 调整……
```

同一时刻：`stats`「还可学 5 个」、`session`「额度已用完（今日新学 0 个）」——**连 session 自己的一句话里 "用完" 和 "今日新学 0" 都自相矛盾**。
review 2 个之后（探针）：`stats.new_today=2 / new_remaining=3`，`session.remaining_new=0`（还有 3 个已介绍未复习），仍然互相打脸。
review 页「今日新学」stat 走 `stats.new_today`，所以介绍完 5 个新词时页面显示「今日新学 0」。

**影响**：
- 模型根据 `stats` 会说「你今天还能学 5 个新词」，用户要求继续，`session` 却拒绝；模型可能改去调 `goal` 放大额度，绕过上限（改大后确实会再发新词）。
- 页面「今日新学」数不反映用户刚完成的介绍动作，闭环看板不可信。
- 这也是 `goal`（goal 工具读路径也用 `stats_data`）误导的来源。

**建议修法**：
1. 在 `stats_data` 里读同一份 session 状态（`_load_session`）并计算
   `introduced_pending = [id for id in asked_new_today if id in cards and reviews==0]`；
   `new_remaining = max(0, new_limit - new_today - len(introduced_pending))`。
   或更干净：新增卡片字段 `introduced_at`/`first_served_at`，把「今天介绍」做成数据事实（也解决 P1-1 的跨天判定），
   `stats.new_today`/session quota 都从同一字段算。
2. `stats_data` 增加 `new_introduced_today`（或让页面 stat 用 `new_today + introduced_pending`），文档 `:167,:172-173` 同步。
3. `tools.py` 的 `stats`/`goal` 文案与 `session` 用同一个 `new_remaining`。

**建议测试**：介绍 5 个新词不 review → 断言 `stats.new_remaining == session.remaining_new == 0`；review 2 个后两者仍一致。

---

### P1-3 `mastered` 实际是终态；文档却宣称「被评 hard/again 会掉出并重新参与复习」

**位置**：`store.py:387-392`（`reviews>=5 且 easy_streak>=2` → mastered，判定优先于 due）、`store.py:602`（`due_words` 只取 `due`）、
`store.py:881-886`（session 只收 `due`/`new`）；`docs/plugins/english-wordbook-plugin.md:148`。

**触发条件**：任何词达到 mastered（正常路径：easy 间隔 3 天，第 5 次复习后 2 连续 easy；约 12+ 天）。
之后：
- `due_words()` 永远不返回它（`card_status` 先返回 mastered，即使 `due_at` 早就过去）；
- `session_next()` 只收 `due`/`new`，mastered 被跳过；
- review 页 due 列表（`/words?status=due`）也不包含它；
- wordbook 页只有全量词表（无「再考我」动作）。

实测：构造 mastered + `due_at` 为 30 天前 → `card_status=mastered`、`due_words=[]`、`session_next done=True`。
也就是说，**正常产品路径下已掌握的词再也不会被复习**；唯一的「打回」方式是用户点名一个词、模型直接调
`english_wordbook_review`（该工具不校验是否 due，见 `store.py:632-682`）。文档 `:148` 的「被评 hard/again 会掉出该状态重新参与复习」
在实用语义上是**无法自然到达**的承诺；测试 `test_mastered_word_loses_status_after_hard_review`（`test:1162-1172`）正是**直接调 review**，
掩盖了「没有任何入口会再发这个词」的事实。

**影响**：
- SRS 没有长期回访：「已掌握」= 毕业/永久不再考，不符合遗忘曲线，也与「每日复习闭环」的卖点冲突。
- 用户/开发者看文档会以为 hard/again 能降级，实际 UI 永远碰不到。
- 另外 `review` 不校验 due：模型/用户可在一分钟内对同一词连打 5 次 easy 直接 mastered（测试 `test_review_tool_marks_mastered_after_five_easy` 就是这么做的），与「间隔重复」语义不符，且由于终态**不可逆**。

**建议修法（选一，别两边都占）**：
1. **产品要「掌握后仍回访」**：给 mastered 词一个长间隔（如 30 天）的 re-check：`card_status` 仍返回 mastered（统计不闪），
   但 `due_words`/`session_next` 额外收「mastered 且 `due_at <= now`」的卡，返回 `kind="recheck"`；进入 mastered 时把 `due_at` 设为 now+30d。
2. **产品接受「掌握即毕业」**：改文档 `:148`，删掉「会重新参与复习」的暗示；同时在 `list` 工具/页面提供「查看已掌握」和
   「重新开始复习这个词」的明确入口（否则用户想复习也够不到）。
3. 两种方案都建议 `review` 至少记录/校验「是否 due」，或给 `review` 一个 `force` 语义，避免 5 连 easy 刷掌握。

**建议测试**：mastered 卡构造 `due_at` 为过去 → 断言「按产品选择：要么 session/due 能返回 recheck，要么文档+工具明确说明不再考」，
不要再用「直接 review 一个 mastered 词」来证明回访。

---

## 4. 详细发现（P2）

### P2-1 hash 记录与旧 key 记录同时存在 → 永久双卡：stats 双计、remove 删不干净、session 发「幽灵新词」

**位置**：`store.py:303-319`（`_load_for_mutation`：hash 命中就直接返回，**不去看旧 key**）、`store.py:685-705`（`remove_word`：
只有 hash 未命中才返回 `legacy_key`，命中时只删 hash）、`store.py:287-300`（`_migrate_legacy_record` 删旧 key 只 catch `AppError`）、
`docs/plugins/english-wordbook-plugin.md:202`（「迁移后只剩一条记录」）。

**触发条件**（不需要用户做错事）：
- 跨版本设备混跑：旧版设备仍按旧 key 写词，新版设备已把同词迁移成 hash key，同步回放后两条记录并存；
- `_migrate_legacy_record` 先 `set` hash key，再 `delete` 旧 key 时 DB/磁盘异常（只 catch `AppError`，SQLAlchemy 异常裸抛），已写入的 hash 记录留下、旧记录也留下；
- 同步冲突/冲突回滚把旧记录重新推回。

**实测**（同一词 focus 同时存在 hash 与旧 key 两条卡）：

```
before total: 2 | list: ['focus', 'focus']
after remove hash present: False  legacy present: True | total: 1 | words: ['focus']
```

即 `remove` 工具会返回「已从生词本移除「focus」」，但词还在列表/统计里。更糟的是「幽灵新词」循环：
session 返回旧 key 那条（reviews=0）→ 用户评分 → `review_word("focus")` 命中 hash 卡并推进 hash 卡进度，**旧卡仍是 new** →
下一轮 session 可能再次返回旧卡，用户以为在复习同一个词，实际每次都在给另一张卡加进度。

**影响**：同一词重复展示/统计；「移除」看起来无效；复习进度分裂（两张卡独立 reviews/due）；违反文档「迁移后只剩一条」。
这是上一轮 N1 迁移修复的**残余缺口**（只有「hash 未命中」才会触发清理）。

**建议修法**：
1. `_load_for_mutation` 在 hash 命中的快路径上顺手清理旧 key（`legacy_record_id_for(word)` 精确 `get` 一次，存在且 `_fold_word(word)` 相同 → delete；成本 O(1)）；
2. `remove_word` 无论 hash 是否命中都尝试删旧 key（精确旧 key + 可选 word 字段扫描兜底）；
3. `_migrate_legacy_record` 的 delete 失败改为 `except Exception` + warning + 记录待清理（或重试），不要裸抛；
4. `all_rows`/stats 若仍读到同词双记录，按 `_fold_word(word)` 去重（优先保留 hash key / updated_at 新者）作为最后防线；
5. 补测试：同时写 hash+legacy 两条 → list/total/remove/review 后只剩一条。

---

### P2-2 「今天」按 UTC 日界：每日额度在北京时间 08:00 重置，00:00–08:00 学习算前一天

**位置**：`store.py:33-35`（文档化选择）、`store.py:849`（session 用 UTC date）、`store.py:953-954`（stats 用 UTC date）、
`store.py:973-978`；`docs:127-128,433-435`（已列为已知边界）。

**触发条件**：任何 UTC+8 用户在本地 00:00–08:00 之间学习/复习。实测（monkeypatch `now_utc`）：
北京 12-08 00:30（=UTC 12-07 16:30）复习一个词 → `new_today=1`；同一天北京 08:10（=UTC 12-08 00:10）→ `new_today=0`。
即 **每日新词额度/今日目标/「今日新学」在上午 8 点整突然归零**，而 0–8 点学的词记在「昨天」。

**影响**：本轮新增的每日额度把这个口径问题从「统计显示偏 8 小时」升级成「额度在错误的时刻重置」；review 页文案写「今日新学 / 每天最多 5 个」，
用户看到的「今日」与服务器「今天」不是同一天。文档虽承认，但这是产品语义缺陷，不应该只靠文档免责。

**建议修法**：把「日界」做成账号/设备可配置（浏览器上报时区偏移存 `api.state`，与设备级 quota 一致），
`session_next`/`stats_data` 统一用「本地日」；若坚持 UTC，至少把 UI/工具文案改成「今日（UTC）」并在文档显著位置说明
「中国时间 08:00 重置」——但后者是 UX 倒退，不建议。

---

### P2-3 `goal/new_limit`（设备级）与 `new_today/asked_new_today`（同步 data）混用：换设备丢目标、上限可被另一设备突破

**位置**：`store.py:56-58`（文档声明设备级）、`store.py:716-738`（state 读）、`store.py:755-786`（state 写）、
`store.py:870-873`（配额 = 数据里的 new_today/asked × 设备 state 的 limit）；`api.py:838-903`（state 是本地文件，不参与同步）。

**触发条件**：
- 用户在手机把 `goal=20/new_limit=8`，换到桌面：`api.state` 是另一份文件 → 桌面仍是默认 10/5，工具/页面显示不同节奏；
- 用户把手机 `new_limit=3`，桌面没改（默认 5）：手机介绍了 3 个新词后，桌面 `new_today=3 + asked_new_today=3` 但桌面 limit=5，
  还能再介绍 2 个 → **当天实际介绍 5 个，突破用户在手机上设的 3**；
- `/stats` 输出（`goal/new_remaining`）也随设备变，而 `new_today` 是同步的，「今天还可学」在不同设备上给出不同答案。

**影响**：用户以为在设置「我的每日上限」，实际只是「本设备的上限」；多设备场景下额度语义不确定。
文档 `:170,:187-189,:411-412` 已写「设备级、不上云」，但 UI/工具文案（`tools.goal` 返回「已更新每日设置」、页面「每天最多 5 个」）都没有「本设备」限定。

**建议修法（二选一）**：
1. 把 `goal/new_limit` 也放进 `api.data`（按账号同步）——与「每日额度按账号」的产品语义最一致；代价是 `api.data` 写时序（但配额计算每次从数据重算，风险低于会话状态）；
2. 保持 state（设备级），但：工具/页面文案明确「本设备」；提供「同步到其它设备」的说明；并在 `stats`/`session` 的讲解里说明额度的设备作用域。

---

### P2-4 新设备在跨端同步完成前首次访问 → 懒播种 3 个示例词进同步词本

**位置**：`store.py:1032-1093`（seed 标记在 `api.state`，示例词写 `api.data`）、`store.py:1050-1056`（`existing = all_words(api)`；
新设备本地为空就播种）；`docs:79-92`（懒播种说明）。

**触发条件**：登录新设备后，在 A1/M5 的插件数据同步拉取完成之前，用户打开 wordbook 页/任何真实入口（`/words`、`/stats`、`session`、`due`、`list`）。
此时本地 `all_words==[]`，`api.state["seed"]` 也为空 → 播种 3 个示例词写入**同步的** `api.data`；随后同步把用户真实词卡拉回来，
（说明：该条是**代码路径推演**，依赖「同步晚于首次访问」的时序；未在真实多设备环境复现，但现有代码没有任何「是否已同步过」的守卫。）
示例词永久混入词本（total+3、`new_pending` +3、占当日新词额度），而且 seed 标记只在**这台设备**，换第三台设备若同样抢跑还会再播。

**影响**：用户词本凭空多 3 个示例词（可手动删，但会困惑/污染统计）；「清空后不复活」的保护只对同一设备有效。
这是「设备级标记 + 同步数据」的组合缺陷，文档只覆盖了「换账号/清空」。

**建议修法**：把 seed 标记也放进 `api.data`（如 `namespace="meta", record_id="seed"`，随词本同步），或播种前检查账号同步状态；
至少在新设备首次进入时先触发/等待一次 pull。补测试：模拟「本地空 + 远端的同步数据稍后到达」。

---

## 5. 详细发现（P3，按优先级排列）

1. **P3-1 `asked` 200 截断导致同一轮重复**：`store.py:131,923`。实测 205 个 due 卡调用 210 次 `session_next`：返回 210 次、去重仅 201、重复 9 个；
   文档 `:190` 写「同一轮取过的词不会重复取」。大词本（due backlog >200）+ 用户不逐个 review 时，会出现「这词不是刚考过吗」。
   建议：超过上限时结束本轮（`done=True` 并提示 reset）或按「当前自然轮」分桶；文档同步。
2. **P3-2 会话坏数据 TypeError**：`store.py:798-801`。`api.data.get` 返回 `{"asked":123}` / `{"asked_new_today":3}` 时
   `for item in 123` 直接 `TypeError`；`tools.session` 只 catch `AppError` → 未处理异常。实测两种 payload 都崩。
   建议：`if not isinstance(raw.get("asked"), list): raw["asked"] = []`（同理 asked_new_today），并对 session 工具加 `except Exception` 兜底。
3. **P3-3 工具/迁移只 catch AppError**：`tools.py` 全部 `except AppError`；`store.py:292-296` 的 delete 失败也只 catch AppError。
   文档 `:226-230` 声称「失败给可读中文原因，不抛未处理异常」，实际 DB 锁/磁盘满/配额校验异常（`OperationalError` 等）会裸抛给模型；
   `_migrate_legacy_record` 的「删旧 key 失败不影响主流程」注释只对 AppError 成立。建议：工具层兜底 `except Exception` + 中文错误 + `api.log.error`；
   迁移删除用 `except Exception` 并记录待清理。
4. **P3-4 `ease` 死字段**：`store.py:90-102` 计算、`667-673` 夹取，但 `LEARNING_STEPS` 固定、从不乘 ease；工具文本也不展示 ease。
   文档 `:138-140` 承认「最简 SRS」，但字段名/注释仍写 SM-2 难度因子，容易让后续开发者误以为它在生效。建议：要么 `interval *= ease`（需单独评审历史词到期时间），
   要么删掉 ease 或明确标「仅记录、不参与调度」。
5. **P3-5 `new_pending` 语义与文案错位**：`store.py:840` docstring 说「词本里还没学过的新词总数」，实际 `:893` 是 `len(new_candidates)`
   （已排除 asked）。后果：正好 5 个新词全介绍完未 review 时，`session` 走 `tools.py:216-220` 的「这一轮已经过完 5 个词」而不是 `:210-215` 的「额度用完」
   （实测复现）。`stats.new_pending` 还是 5 → 又一次口径矛盾。建议拆 `new_pending_total` / `new_pending_unserved`，文案用后者但数值说明用前者。
6. **P3-6 文案错**：`tools.py:281-282` 读路径失败报「设置每日目标失败」；`__init__.py:218` review 页写「未登录时这里显示的是空态」，
   实际动态组件 401 显示错误态+重试；`__init__.py:216`「每天最多介绍 5 个新词」写死默认值，用户改 `new_limit` 后页面不再正确。
   建议：错误前缀按读/写分开；页面文案改「显示错误提示」；「5 个」改成「默认 5 个（可在对话里调整）」。
7. **P3-7 `limit` 负数/0**：`store.py:354-359` `max(1, min(n, max))`，`limit=-5`→1、`limit=0`→1。HTTP 层 FastAPI 只校验整数（`limit=abc`→422），
   负数/0 静默变 1。文档写「单页 1–200」自洽，但客户端传 0 得到 1 条容易被误读。建议 `limit<=0` 时返回 422 或空页。
8. **P3-8 词表顺序不可读**：`/words` 与页面 list 按 `record_id`（hash）升序（`store.py:540-564`，`docs:119-120` 只说了「不是字母序」）；
   批量添加的新词在页面里顺序随机（实测 `w1,w3,w7,w6,w4`）。建议：页面/路由加 `order`/`prefix` 支持，或至少文档/页面提示「按添加哈希序，用 Tina list 看字母序」。
9. **P3-9 死代码 `get_word`**：`store.py:575-588` 没有被任何工具/路由调用（文档 §3.6 提到），只增加维护面。建议删除或注册成工具/路由。
10. **P3-10 读路径全量扫描**：`store.py:500-572`；`/words` 一次请求：`page_words` 全扫 + `count_words`/`stats_data` 再全扫（`routes.py:51-59`）；
    页面 3 个动态组件 → 至少 3 请求；1000 词约 4×5=20 次分页查询，可接受，但 5k+ 词线性放大且无 count 接口/缓存。
    建议：data 层提供 count 或 `/words` 复用一次快照同时算 total；本轮生词本量级（四六级/GRE 1–3k）不阻塞交付。
11. **P3-11 页面 `/words?limit=100` 与前端 256KB 响应上限**：`frontend/src/lib/api.ts:1801-1803` 成功 body 上限 256KB；
    `store.py:349-351` 允许 meaning 2000 字符、`488-491` example 1000 字符；100 张长卡（尤其中文 3B/字）可超 256KB →
    wordbook/review 页整个词表显示「插件数据响应过大」错误态，而 stat 正常。建议：列表接口对字段做截断（如列表只回 word/meaning 前 N 字）或页面 `limit` 降到 50；
    测试补一条 100 条超长卡 payload。
12. **P3-12 会话并发非原子**：`store.py:854-928` 读-算-写；两台设备同时 `session_next` 会各自返回**同一个** next 词（重复介绍），
    并互相覆盖 `asked`/`asked_new_today`（丢更新）。文档 `:193-194` 已声明接受；但页面按钮/多设备是常见路径，建议至少给 UI 提示或让 `api.data` 支持事务/CAS。
13. **P3-13 上轮遗留（未修）UTC ISO 直出**：`tools.py:68`「下次 due：2026-12-07T07:17:53+00:00」、`tools.py:77`「（due …）」。
    中国用户按本地时间误读 8 小时；本轮页面/统计强调「今日」后误读更明显。建议输出相对时间（「10 分钟后/明天」）或本地化日期。

---

## 6. 测试盲区（本轮 60 例全绿，但这些路径没有任何用例）

| # | 未覆盖点 | 对应的本轮问题 | 建议补的断言 |
|---|---|---|---|
| 1 | **跨 UTC 日**的 session/quota | P1-1、P2-2 | monkeypatch `now_utc` 跨日：day1 学完 → day2 due 词必须能被 session 取到；未评分词次日能重新介绍；`asked_count` 不跨天累加 |
| 2 | **「已介绍未复习」期间的配额一致性** | P1-2 | 介绍 5 词不 review → `stats.new_remaining`、`session.remaining_new`、`reviewed_today/new_today` 三者一致；review 2 词后再断言 |
| 3 | **mastered 后是否还能被入口复习** | P1-3 | 构造 mastered+due_at 过去 → 断言产品期望（session/due 能返回 recheck，或明确不返回）；不要再用「直接调 review」冒充 |
| 4 | **>200 个 asked 的一轮** | P3-1 | 205 个 due 卡跑 210 次 session，断言无重复或按产品语义结束本轮 |
| 5 | **hash+旧 key 双记录** | P2-1 | 同时写两条 → list/total/remove/review 后只剩 hash 一条；remove 后列表必须为空 |
| 6 | **旧 schema 真缺字段** | P5（hydrate 兼容） | 手工 payload 缺 `first_review_at/easy_streak/due_at`、`reviews:"abc"`、payload 非 dict；断言不崩且口径正确（现有 `_write_legacy_word` 用当前 `build_card` 造「旧」卡，字段齐全，等于没测旧 schema） |
| 7 | **会话坏数据** | P3-2 | `{"asked":123}`、`{"asked_new_today":3}`、payload 非 dict → `session` 工具返回可读错误而不是裸 `TypeError` |
| 8 | **多设备/同步冲突** | P2-3、P2-4、P3-12 | 两份本地库共享 data 模拟 LWW：A 设 limit=3、B 默认 5 时 B 不得突破；新设备同步前不得播种；两端并发 session 不重复发同一词 |
| 9 | **1000 词 + 性能** | P3-10 | 现有 600 词只覆盖「全量正确」；补 1000 词断言 `/words` 翻页、`stats`、`session` 时间和结果一致 |
| 10 | **HTTP 层边界** | P3-7 | `status=bogus` 在 HTTP 层是 200+`ok:false` 还是 422（当前实现 200+ok:false）；`limit=-1/0`；垃圾 `cursor`；断言契约与文档一致 |
| 11 | **页面长卡响应体积** | P3-11 | 100 条 meaning=2000/example=1000 的卡 → `/words?limit=100` 响应字节数 vs 前端 256KB 上限 |
| 12 | **页面「今日新学」与 session 同源** | P1-2、P3-6 | 页面 stat 的 `new_today` 与 `stats` 工具、session quota 一致；改 `new_limit` 后页面文案/额度一致 |

> 现有测试有效但**方向偏了**的 3 个：`test_mastered_word_loses_status_after_hard_review`（用直接 review 证明回访，掩盖无入口）、
> `test_session_advances_and_resets`（只测同日 reset，没测跨日）、`_write_legacy_word`（用当前 `build_card` 造旧卡，没测旧 schema）。

---

## 7. 已排除 / 误报（这些**不是** bug，或已被验证成立）

1. **页面动态组件数超限**：不成立。wordbook = 2 stat + 1 list = 3；review = 2 stat + 1 list = 3；每页 host=1；
   `source.route` 都是本插件已注册的 `/stats`、`/words`；`params` 只有扁平标量；`total_path="total"` 是 `/words` 真实字段。`test_pages_respect_dynamic_component_and_host_caps` 通过。
2. **`total_path` 字段不真实**：不成立。`/words` 返回 `total`（过滤后总数，`routes.py:56-69`）；review 页 `status=due` 时 `total=该过滤总数`，前端 `PluginLayoutRenderer.tsx:511-520` 正确显示「共 N 条，已显示前 M 条」。
3. **路由/工具返回不可 JSON 序列化**：不成立。词卡只含 str/int/float；测试 `json.dumps` 断言；`/words`、`/stats` 都能序列化。
4. **status / cursor / prefix 注入**：不成立。`normalize_status` 白名单（`store.py:362-373`，非法抛 `WORDBOOK_STATUS_INVALID`）；
   `prefix` 只做 `_fold_word` + `startswith`（`store.py:620-626`），无 SQL/模板拼接；`cursor` 只做字符串比较（`store.py:557`），不进查询。
5. **游标分页会重/漏**：不成立。`data_store.list_records` 按 `record_id ASC` + `record_id > cursor`（`data_store.py:286-293`），
   `page_words` 在同一有序快照上过滤并取页；600 词测试 3 页无重漏。（坏 payload 行被 `all_rows` 跳过但游标仍前进，属调试接口可接受行为。）
6. **未登录会抛异常**：不成立。8 个工具 + 2 个路由在进程内调用都返回可读「需要先登录」文本（AppError 401 被转文案）；
   HTTP 层真实契约是 401 `{"detail":"未登录"}`（中间件在 handler 前拦截），`test_http_returns_401_when_logged_out` 锁定。
7. **懒播种会重复/失败留半套**：不成立。`test_lazy_seed_*`、`test_lazy_seed_retries_after_partial_failure` 覆盖：幂等、中途失败按 `seeding` 标记补齐、清空后不复活。
   （新设备同步前抢跑的污染是另一类问题 → P2-4。）
8. **record_id NFC/casefold 合并**：设计如此，且 `café/cafè`、`C++/c` 已分离（`store.py:222-240`，测试通过）。
   `ß→ss` 合并是文档声明的已知边界（`docs:446-448`），不算 bug。
9. **页面 XSS / 控制字符注入**：未发现可利用路径。静态文案在注册期被 `pages.py` 严拒控制符/双向字符；动态数据渲染前经
   `sanitizeDynamicText` 剥离 C0/C1、零宽、bidi（`PluginLayoutRenderer.tsx:285-295`）；`item` 映射只读字段不执行。
10. **事件监听写业务数据/判题日志刷屏**：不成立。`on_answer_graded` 只 `api.log.info`（`__init__.py:363-372`），不碰 `api.data`；
    日志刷屏的旧 P3 仍在（不影响正确性），本轮不重复列。
11. **`on_install` 在内置插件不执行**：已知且文档说明（`__init__.py:324-342`，`docs:341-343`）；生产路径是懒播种，不是 bug。
12. **`review` 不校验是否到期**：产品上允许「随时复习」，本身不是 bug；但它与 mastered 终态组合出「5 连 easy 刷掌握」的副作用，
    已并入 P1-3 备注，不再单列。
13. **`session(reset=true)` 能刷爆每日新词上限**：探针证伪。reset 清空 `asked_new_today` 后，候选集仍是同一批未 review 的新词
    （排序确定），不会额外介绍新词；只有 review 后 `new_today` 才增加。reset 只造成「已介绍未复习」账目清空（归入 P1-2 的一致性症状）。
14. **词卡 payload 撑爆插件配额**：不成立。单卡上限约 2000 中文释义 + 1000 例句 + 200 音标 ≈ 13KB，插件总配额 50MB（`data_store.py:45`）；
    列表接口的响应体积是前端 256KB 的问题（P3-11），不是写配额。
15. **`answer.graded` 后台线程切号污染**：本插件 handler 只写日志、不写业务数据，不受影响（上轮已确认）。

---

## 8. 上一轮遗留项状态（交接口径）

| 上轮编号 | 状态 | 说明 |
|---|---|---|
| P1-1 懒播种 / P1-2 >500 截断 / P2-1 hash record_id / P2-2 卸载日志 / P2-3 401 契约 / P2-4 UTC 日界 / P2-5 真实登录态 | ✅ 已关闭 | 本轮代码与 60 例测试复核成立（UTC 日界「实现」成立，但产品语义问题另立 P2-2） |
| N1 旧 key 迁移 | ⚠️ 部分关闭，有残余 | `review/add` 命中旧 key 会迁移（测试通过）；但 **hash 已存在时永不清理旧 key**（P2-1），且 `remove` 只删 hash；文档 `:202`「迁移后只剩一条」不成立 |
| N2 casefold 边界 | ✅ 文档已声明 | `docs:446-448` |
| N3 播种中途失败 | ✅ 已修（两阶段标记 + only_missing） | `test_lazy_seed_retries_after_partial_failure` |
| N4 文档旧 key 表述 | ✅ 已修（但留下了 `:202` 的「只剩一条」过度承诺） | 见 P2-1 |
| 上轮 P3-4「工具输出 UTC ISO」 | ❌ 未修 | 本轮 P3-13；due 行/card 文本仍直出 UTC |
| 上轮 P3-11「非 str 可选字段」 | ❌ 未修（低风险） | `add_word` 对 phonetic/example 仍 `str()` 后写 repr；可并入 P3-3 一起加类型校验 |

---

## 9. 交付结论

**能不能交付？**

- **作为 demo / 参考实现：可以**——8 个工具、两页、状态分类、懒播种、全量扫描、HTTP 401/422、跨端数据同步面都真实可用，
  `pytest` 60 例全绿，没有 P0（无崩溃/数据丢失/越权）。
- **作为「每日学习闭环」交付：不能**。P1-1（次日 session 不复习 due 词）、P1-2（stats 与 session 额度互相打脸）会在
  用户最常用的「打开背单词页 → 让 Tina 考我」路径上直接暴露；P1-3（已掌握后永不回访）与文档承诺冲突。测试全绿恰恰覆盖不到这三条。
- **文档不能按现状发布**：`docs:148 / :190 / :202 / :167` 四处与实现不符；尤其 `:148` 会让读者以为 hard/again 能自动回访。

**必须修（按顺序）**：
1. **P1-1**：跨日（或显式新轮次）自动清 `asked`，并把重置写回；页面「开始背单词」路径不能依赖模型记得 reset。补跨日测试。
2. **P1-2**：`stats_data` 的 `new_today/new_remaining` 与 session 配额同一套账（或引入 `introduced_at` 单一事实）；补「已介绍未复习」一致性测试。
3. **P1-3**：产品决策二选一并落地——(a) mastered 进入 30 天 re-check 队列，或 (b) 文档改为「掌握即毕业」并在页面/工具提供显式复习已掌握词的入口；同时修正 `docs:148`。
4. 发布前顺手修 **P2-1**（迁移/remove 双记录清理）——这是升级兼容的正确性问题，用户看到「删了还在」会直接失去信任。

**可以跟后续迭代（不阻塞本 demo）**：P2-2/P2-3/P2-4 需要产品决策与协议改动（时区、设备级配置、同步标记）；
P3-1/P3-2/P3-3/P3-5/P3-6 是低成本的低风险修复，建议本轮一起带上；P3-4/P3-9/P3-10/P3-12/P3-13 属技术债，文档标注即可。

**复现命令**：

```bash
# 插件基线（本机 .venv，Python 3.12.13）
D:\development\projects\zhishi\.venv\Scripts\python.exe -m pytest \
  backend/tests/test_plugin_english_wordbook.py -q -p no:cacheprovider
# → 60 passed in 60.41s

# 探针（不写仓库、不启服务）：内存 FakeApi 实现 api.data/api.state/api.log，
# 直接 from src.plugins.builtin.english_wordbook import store, tools 驱动真实逻辑；
# 本轮 P1-1/P1-2/P1-3/P2-1/P3-1/P3-2 的关键现象均由该方式复现（输出见 §3/§4 引用）。
```

> 本轮未修改任何代码/测试/文档（除本报告）；未执行 git 操作。

---

## 10. 修复状态（修复 agent 回填，第二轮）

> 修复范围：`backend/src/plugins/builtin/english_wordbook/**`（store/tools/routes/`__init__`）、
> `backend/tests/test_plugin_english_wordbook.py`、`docs/plugins/english-wordbook-plugin.md`、本报告 §10。
> 复跑：`cd backend && python -m pytest tests/test_plugin_english_wordbook.py -q -p no:cacheprovider`
> → **83 passed**；全量 `python -m pytest tests -q -p no:cacheprovider` 见交付报告
> （其余失败仅为环境缺少 `pypdf` 的既有问题，与本插件无关）。
> 文档已按新实现重写：本轮报告里对 `docs:148/:167/:190/:202` 的引用是**修复前**的行号，
> 对应承诺现已在文档 §3.2–§3.6 / §11 修正。

| 编号 | 状态 | 修复方式与证据 |
|---|---|---|
| **P1-1** 会话 `asked` 跨日/新轮不自动清 | ✅ 已修 | `session_next` 在 `new_today_date != 今天` 时清空 `asked` 并**写回**（`done` 分支也落库）；一轮取完返回 `done` + `skipped_pending`，工具文案明确提示 `reset`；页面「开始背单词」按钮消息改为 `english_wordbook_session(reset=true)`。测试：`test_session_asked_cleared_across_utc_days`、`test_session_unreviewed_new_word_reintroduced_next_day`、`test_session_done_persists_day_rollover_state`、`test_session_word_due_again_same_day_resumes_after_reset`、`test_session_skipped_words_reappear_after_reset` |
| **P1-2** 新词配额两套账 | ✅ 已修 | 卡片新增 `introduced_at`（会话第一次介绍时写，每天首介刷新），作为「今日新学 / 每日额度」唯一事实；`stats.new_today` = `introduced_at` 今天 ∪ `first_review_at` 今天，`stats.new_remaining` 与 `session.remaining_new` 同式；新增 `new_introduced_today/new_reviewed_today`。测试：`test_session_respects_daily_new_limit_and_goal_tool`（介绍即计入、review 后不回升）、`test_session_and_stats_share_same_new_quota`（介绍 5 未 review：两边都 0）、`test_stats_route_exposes_daily_loop_fields` |
| **P1-3** `mastered` 实际终态 | ✅ 已修（选「掌握即毕业 + 显式重学入口」） | 文档 §3.3/§11 明确 mastered 是毕业态、不自动回访；新增工具 `english_wordbook_reopen`（`easy_streak=0`、`due_at=now`、`last_result="reopen"`、保留 `reviews`），工具/技能/页面文案都提示；`review` 仍允许随时复习（文档声明这条不是回访入口）。测试：`test_mastered_is_terminal_and_reopen_requeues`、`test_reopen_only_for_mastered_words`、`test_direct_review_on_mastered_still_recomputes_status`；旧用例 `test_mastered_word_loses_status_after_hard_review` 已移除（不再用它冒充回访） |
| **P2-1** hash + 旧 key 双记录永不清理 | ✅ 已修 | `_drop_legacy_duplicate`：hash 命中时 O(1) 清理同词旧 key；`all_rows` 按单词去重（优先 hash），列表/统计/会话不再双计；`remove` 删除 hash + 精确旧 key + 全量扫描同词副本；`_migrate_legacy_record` 删除失败改 `except Exception` + warning 并在下次写路径重试。测试：`test_duplicate_hash_and_legacy_records_are_deduped_in_reads`、`test_mutation_cleans_duplicate_legacy_record`、`test_remove_deletes_all_duplicate_records` |
| **P2-2** UTC 日界 | ✅ 文档明确（未改时区实现） | 文档 §3.4/§11 显式写「UTC 日界 = 北京 08:00 换日/额度重置」，工具/页面文案标注 UTC；测试 `test_daily_quota_resets_at_utc_midnight`、`test_learned_today_uses_utc_day_boundary` 锁定行为。按用户本地时区需协议改动，列入 §11 未做项。 |
| **P2-3** goal/new_limit 设备级与同步数据混用 | ✅ 文档明确（保持设备级） | 文档 §3.4/§11 写明「本设备」作用域与后果；工具/页面文案改为「本设备每日设置」；测试 `test_goal_tool_reads_defaults_and_updates_device_state` 同时断言 `api.state` 有值、`api.data` 无该 namespace。改成账号级需挪到 data + LWW，列入 §11 未做项。 |
| **P2-4** 新设备同步前抢跑播种 | ✅ 部分修 + 文档锁定 | 播种标记从设备级 `api.state` 移到 **`api.data` 的 `meta/seed`（随账号同步）**：换设备/换账号不再重复播种；同步未完成前的抢跑无法可靠判断，测试 `test_new_device_before_sync_may_seed_samples_known_boundary` 锁定现状，文档 §2.1/§11 声明。 |
| P3-1 `asked` 200 截断重复 | ✅ 已修 | 单轮上限提高到 2000；取满直接结束本轮（`reason=round_limit`）而不是截断；已删除/迁移的 id 从 `asked` 剪掉。测试：`test_session_single_round_limit_does_not_repeat`、`test_session_large_round_205_due_words_no_repeats`（205 个 due 全取不重复） |
| P3-2 会话坏数据 `TypeError` | ✅ 已修 | `_str_list` 防御非 list/tuple；payload 非 dict 当空会话；测试 `test_session_bad_payload_does_not_crash`（字段类型错 + 读路径返回非 dict） |
| P3-3 工具只 catch AppError | ✅ 已修 | 每个工具用 `_guard(action)` 包 `except Exception`：记 `api.log.error` + 返回「插件内部错误」；`_migrate_legacy_record`/`_drop_legacy_duplicate`/`remove` 的删除也改 `except Exception` + warning。测试 `test_tools_do_not_raise_on_unexpected_exceptions` |
| P3-5 `new_pending` 语义/文案错位 | ✅ 已修 | `new_pending` 改为「未学新词**总数**」，新增 `new_unserved`（本轮未取过的）与 `skipped_pending`（本轮取过但没复习）；「正好 5 个新词全介绍完」走 `new_quota` 文案。测试 `test_session_and_stats_share_same_new_quota` |
| P3-6 文案错 | ✅ 已修 | goal 读/写失败前缀分开（`读取每日设置失败` vs `设置每日目标失败`）；review 页未登录文案改为「显示错误提示和重试」；「每天最多 5 个」改为「默认最多 5 个（可在对话里调整）」。测试 `test_goal_tool_read_and_write_error_prefixes`、`test_review_page_is_focus_page_with_due_list` 断言页面文案 |
| P3-7 `limit` 负数/0 | ✅ 已修 | `_positive_limit` 对 0/负数/非数字抛 `WORDBOOK_LIMIT_INVALID`（可读错误），不再静默夹成 1。测试 `test_list_tool_rejects_invalid_limit`、`test_words_route_rejects_bad_status_and_limit`、HTTP 用例（`limit=0` → 200+`ok:false`、`limit=abc` → 422） |
| P3-13 工具输出 UTC ISO 直出 | ✅ 已修 | 工具文案统一「UTC + 相对时间」（`_due_text` / `_due_line` / `_humanize_interval`）。测试 `test_tool_output_labels_utc`、`test_review_tool_schedules_by_rating_and_tracks_ease` |
| P3-4 `ease` 死字段 | 📝 文档标注 | 卡片注释与文档 §3.1/§3.2/§11 明确「只记录、不参与调度」，不改间隔（会动历史词到期时间，需单独评审） |
| P3-8 词表顺序 | 📝 文档标注 | 文档 §3.1/§11 说明 `/words` 按 hash 排序、字典序用 `list` 工具 |
| P3-9 `get_word` 死代码 | ✅ 顺手修 | `get_word` 现在走 `_load_for_mutation`，同时承担旧 key 迁移/双记录清理能力（不再只是未使用路径） |
| P3-10 读路径全量扫描 | 📝 文档标注 | 文档 §11 记录性能边界与后续 count/缓存方向 |
| P3-11 页面长卡响应体积 | 📝 文档标注 | 文档 §11 记录 256KB 上限/裁剪方向（需改接口契约，本轮不动） |
| P3-12 会话并发非原子 | 📝 文档标注 | 文档 §3.5/§11 声明「尽力去重、非分布式一致」 |

**仍未修（明确边界）**：完整 SM-2（`interval *= ease`）、按用户本地时区展示/重置、按账号同步的每日设置、跨端会话并发一致性、列表接口长字段裁剪、前端「今日新学」实时推送。修复后 `docs/plugins/english-wordbook-plugin.md` 的承诺已与实现逐条对齐。

