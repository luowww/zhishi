> **历史归档（2026-12）**：本文描述的是 English 合并前的旧结构/早期规划，已不再作为当前开发依据。
> 当前实现见 [english-plugin.md](../../plugins/english-plugin.md)。

# 英语生词本插件：官方 reference 实现与照抄指南

> 代码：`backend/src/plugins/builtin/english_wordbook/`
> 测试：`backend/tests/test_plugin_english_wordbook.py`（83 个用例，含真实登录态/HTTP 层）
> 审计与修复状态：`docs/archive/reviews/review-english-wordbook-adversarial.md` §9（历史）、
> `docs/archive/reviews/review-english-learning-adversarial.md`（第四轮，修复状态见该文 §10）
> 定位：把 **P2 数据（A1）**、**P3 页面（C2 动态数据绑定 + host 组件）**、
> **P4 技能/提示词/生命周期/事件** 拼成一个**真实可用的每日背单词小产品**：
> 加词 → 复习会话取词 → 逐词考你 → 按评分推进 SRS → 统计每日闭环 → 页面展示进度。
> 同时它是开发者第一份可以照抄的完整插件。
>
> 相关文档：[plugin-development.md](../../plugins/plugin-development.md)、[plugin-c2-page-api.md](../../plugins/plugin-c2-page-api.md)、[plugin-prompt-skill-api.md](../../plugins/plugin-prompt-skill-api.md)。

## 0. 一句话

做了个「英语生词本」：Tina 能帮你**加词 / 删词 / 浏览词表 / 重学**，用**复习会话**
（待复习优先、其次新词）一个词一个词考你，按 again/hard/easy 更新下次复习时间，
并统计「待复习 / 今日新学 / 已掌握 / 每日目标」；设置页里有两个页面
（`wordbook` 生词本、`review` 背单词），左栏嵌 Tina、右栏是统计 + 动态词表 + 按钮。
数据走 `api.data`（用户级、跨端同步；含 `session` 会话状态与 `meta/seed` 播种标记），
每日目标与每日新词上限走 `api.state`（**设备级、不上云**）；**首次访问真实入口时
懒播种 3 个示例词**；卸载日志如实说明数据会被清理。它不依赖任何前端代码、不联网、
不碰主库——**所有能力都在插件的 `register(api)` 里声明**。

## 1. 文件结构

```
backend/src/plugins/builtin/english_wordbook/
├─ __init__.py     # PLUGIN 元数据 + register(api)：注册所有面 + 两个页面 + 生命周期/事件
├─ plugin.json     # 清单（version / official / permissions），设置页与外部插件同一套信息
├─ store.py        # 数据层：api.data/api.state 读写、SRS、每日分类、复习会话生命周期、
│                  # 词表过滤/删除/重学、全量统计、懒播种、record_id、旧记录迁移/去重
├─ tools.py        # 给 Tina 的 9 个工具（build_tools(api) 闭包；多数是懒播种入口；
│                  # 每个工具最外层都有 except Exception 兜底）
└─ routes.py       # GET /words（status 过滤 + 分页 + total）、GET /stats（懒播种入口）
```

注册到内置清单只有一行：

```python
# backend/src/plugins/builtin/__init__.py
BUILTIN_PLUGINS: tuple[str, ...] = ("english", "english_wordbook")
```

> **为什么 id 用下划线 `english_wordbook`**：内置插件的目录名就是 Python 包名，
> 且 `api.tool` 的工具名规则是 `<plugin_id>_<函数名>`。设计文档里写的
> `english-wordbook`（连字符）会让工具名变成 `english-wordbook_add`，与
> `english_wordbook_add` 的契约不一致；所以内置版统一用下划线。

## 2. 用到了哪些 API

| API | 用在哪 | 说明 |
|---|---|---|
| `api.data` | `store.py` | namespace `words`（词卡，跨端同步）+ `session`（复习会话状态）+ `meta`（播种完成标记），都随账号跨端同步 |
| `api.state` | `store.py` | 每日目标 / 每日新词上限（用户级、**设备级、不上云**） |
| `api.tool` | `tools.py` | 9 个工具：`add / due / review / stats / session / remove / list / goal / reopen` |
| `api.route` | `routes.py` | `GET /words`（status 过滤 + limit/cursor 分页 + total）、`GET /stats` |
| `api.page` | `__init__.py` | 两个页面：`wordbook`（生词本总览）、`review`（专注背单词）；`split` + `host: tina.chat` + C2 动态 `stat`/`list` |
| `api.prompt` | `__init__.py` | 一条 `chat / system / append` 规则（197 字，≤200） |
| `api.skill` | `__init__.py` | 两个技能：`单词讲解`、`背单词`，`tools` 引用本插件工具 |
| `api.on_install` | `__init__.py` | **只对搬成外部插件的副本**有意义：首次安装懒播种（升级跳过） |
| `api.on_uninstall` | `__init__.py` | 外部副本卸载前统计词数；日志如实写「将被宿主删除」（语义不变） |
| `api.on_event` | `__init__.py` | 订阅 `answer.graded`，**只写插件日志**（不做业务耦合） |
| `api.log` | 工具/生命周期/事件 | 写插件日志（`GET /system/plugins/{id}/logs` 可查） |

权限（`plugin.json`）：`plugin_data`、`ui_page`、`host_ui`、`prompt`、`skill`、`events`。
内置插件由 registry 注入 `ALL_PERMISSIONS`，写清单是为了**给要拆成外部插件的开发者
做示范**：外部插件少声明一个就会在注册/调用时被拒绝。

### 2.1 为什么示例词是「懒播种」而不是安装时播种

内置插件由 `registry._load_builtin()` 在启动/首次访问时**直接 `register(api)`**，
**不会**调用 `run_lifecycle("install")`；内置插件又**不允许卸载**。也就是说：

- `on_install` 在内置形态下**永远不会执行**（不能把播种写在这里）；
- `on_uninstall` 只对「把这个插件搬成外部插件」的副本才会触发。

所以示例词放在**真实入口**首次访问时补：`english_wordbook_session` / `due` /
`stats` / `list` 工具、`GET /words` / `GET /stats`、以及外部副本的 `install` 钩子，
统一调 `store.ensure_seeded(api)`：

1. 已登录（`api.data` 可读）且 `api.data` 的 `meta/seed` 标记已 `done` → 跳过；
2. 词本非空且**不是播种中断** → 只写标记（`seeded=0`），不塞示例词，也不影响用户已有数据；
3. 词本为空 / 上次播种中断（标记 `seeding=True`）→ 先写 `seeding` 标记，再逐词
   补播（只补缺的示例词，不覆盖已有词），**全部成功后**才写 `done`。

**标记位置（P2-4）**：放在 `api.data` 的 `namespace="meta"`、`record_id="seed"`，
**随账号/词本一起跨端同步**——换设备后标记随数据回来，不会在另一台设备重复播种；
换账号各自独立；用户清空词本后也不会被再次塞示例词。未登录时 `api.data` 抛 401，
入口会**吞掉**这个异常继续按正常流程返回「请先登录」的可读错误。若播种**中途失败**
（磁盘/权限/异常），不会留下「半套示例词 + done 标记」的死状态：下次访问会看到
`seeding=True` 并重试补齐，补完才写 `done`（测试
`test_lazy_seed_retries_after_partial_failure` 模拟了中途写失败）。

> **已知边界（P2-4）**：如果账号从没同步过、新设备在首次跨端 pull 完成前就打开插件
> （本地词本为空且没有 `meta/seed` 标记），仍会播种 3 个示例词。插件没有「同步是否
> 完成」的查询接口，无法可靠判断；测试
> `test_new_device_before_sync_may_seed_samples_known_boundary` 锁定该行为，文档显式声明。

## 3. 数据契约（`api.data`）

### 3.1 词卡（`namespace="words"`）

```json
{
  "word": "abandon",
  "meaning": "放弃；抛弃",
  "phonetic": "/əˈbændən/",
  "example": "Never abandon your dreams.",
  "added_at": "2026-12-07T06:00:00+00:00",
  "ease": 2.5,
  "due_at": "2026-12-06T06:00:00+00:00",
  "reviews": 0,
  "last_result": "",
  "easy_streak": 0,
  "first_review_at": "",
  "last_review_at": "",
  "introduced_at": ""
}
```

- **`record_id` = `sha1(NFC(word.casefold())).hexdigest()[:16]`**（16 位十六进制）。
  为什么不用「标点折叠成下划线」当主键：`café`/`cafè`、`C++`/`c` 会折叠成同一个
  key，后加的覆盖前者并继承旧词复习进度（静默丢词）。hash 方案保证不同单词不同
  key；大小写与 Unicode 组合形式（NFC）仍按同一个词合并。`word` 字段保留原文展示。
- 因此 `GET /words` 按 `record_id` 升序，**不是字母序**（批量添加的词在页面上看起来
  顺序随机）；需要字典序用 `english_wordbook_list` 工具（它按单词排序）。
- **`phonetic` / `example` 可选**；覆盖添加时只更新新填的字段，**复习进度一律保留**
  （否则改个释义就把背词记录清零）。
- 时间字段（`added_at` / `due_at` / `first_review_at` / `last_review_at` /
  `introduced_at`）都是 ISO8601 **UTC** 字符串；老数据缺字段时按「未知」处理
  （`_hydrate` 补齐），统计/会话不会炸。
- `introduced_at`：**复习会话第一次把词介绍给用户**的时间（每天第一次介绍时刷新）。
  它是「今日新学」与「每日新词额度」的**单一事实来源**（P1-2）：stats、会话配额、
  页面 stat 都从同一张卡的同一条事实算，不会出现「stats 说还能学、session 说额度用完」。
- `ease`：SM-2 难度因子（1.3~3.0），**当前只记录、不参与间隔计算**（最简 SRS 的
  固定间隔见 §3.2）；字段名容易让人以为在生效，文档与注释都显式标注。
- `easy_streak`：连续 `easy` 次数；非 easy 评分清零。与 `reviews` 一起判定「已掌握」。

### 3.2 SRS 规则（最简版，不是完整 SM-2）

| rating | 下次 `due_at` | `ease` 变化 | `easy_streak` | 语义 |
|---|---|---|---|---|
| `again` | now + 10 分钟 | −0.2 | 清零 | 忘了 |
| `hard` | now + 1 天 | −0.05 | 清零 | 勉强答对 |
| `easy` | now + 3 天 | +0.1 | +1 | 轻松答对 |

- `ease` 夹在 **1.3 ~ 3.0**：连续 again 最低 1.3，连续 easy 最高 3.0；但间隔仍是固定
  的 10min/1d/3d（**完整 SM-2** 的 `interval = interval * ease`、again 重置间隔、
  按 interval 递推留待后续；`ease` 目前只是记录字段，不影响调度）。
- `first_review_at` 只在第一次复习（`reviews 0 → 1`）时写；`last_review_at` 每次复习
  都写；`introduced_at` 由会话介绍时写。它们驱动「今日新学 / 今天完成」统计。
- `review` **不校验是否到期**（产品上允许「随时复习」）；因此连续快速 repeated easy
  可以很快进入「已掌握」——这是「用户主动复述」的语义，文档记录该边界。

### 3.3 学习状态（互斥，`store.card_status`）

| 状态 | 判定（按优先级） | 含义 / 是否自动进复习队列 |
|---|---|---|
| `mastered` 已掌握 | `reviews >= 5` 且 `easy_streak >= 2` | **毕业态**：不再自动进 due 队列 / 会话；想再学必须显式 `english_wordbook_reopen` |
| `new` 新词 | `reviews == 0` | 还没学过；由复习会话按「每日新词上限」介绍 |
| `due` 待复习 | `reviews > 0` 且 `due_at <= now`（坏/缺 `due_at` 也算到期） | 复习队列 / 页面默认展示 |
| `scheduled` 已排期 | 其余（学过、未到期） | 只在 `status=all` 的词表里出现 |

**P1-3 产品决策：掌握即毕业 + 显式重学入口**。已掌握的词不会自动回访（避免「永久
掌握但可能遗忘」的错觉被藏起来，也避免无意义的自动队列）；`english_wordbook_reopen`
把词重新排入：`easy_streak` 清零、`due_at = now`（立即到期）、`last_result="reopen"`，
`reviews` 保留历史次数。页面/工具/技能都明确提示这个入口。
（另一种做法是「掌握后 30 天 re-check 队列」，本轮**没有**采用，避免统计口径和
`status` 过滤出现 mastered 与 due 重叠的复杂度。）

### 3.4 每日统计（`GET /stats` 与 `stats` 工具）

`store.stats_data` 一次全量扫描（不截断 500 条，返回前按单词去重）返回：

| 字段 | 语义 |
|---|---|
| `total` | 词条总数 |
| `due_today` | 状态 `due` 的数量（历史命名的兼容字段；**不含从未学过的新词**） |
| `new_today` | 今天「新学」的词数 = `introduced_at` 在 UTC 今天 **∪** `first_review_at` 在 UTC 今天（同一张卡只算一次） |
| `new_introduced_today` | 会话今天介绍过的词数（细分） |
| `new_reviewed_today` | 今天第一次复习的词数（细分） |
| `mastered_today` | 当前处于 `mastered`（毕业）状态的词数（历史命名，实际是总数） |
| `learned_today` | `added_at` 落在 UTC 今天的词数（历史兼容口径） |
| `reviewed_today` | `last_review_at` 落在 UTC 今天的词数（今天完成） |
| `new_pending` | 还没学过（`reviews == 0`）的新词总数（含已介绍未复习） |
| `goal` / `new_limit` | 每日目标 / 每日新词上限（`api.state`，**本设备**） |
| `new_remaining` | `max(0, new_limit - new_today)` —— **与 session 的 `remaining_new` 同一套账** |
| `goal_remaining` | `max(0, goal - reviewed_today)` |

**每日规则**：`goal`（默认 10）= 今天想完成的复习词数（按 `reviewed_today` 计数）；
`new_limit`（默认 5）= 每天最多介绍几个新词。**「介绍」即计入**：会话把新词发给用户
时写 `introduced_at`，立刻占用当日额度（即使用户还没 review），因此
`stats.new_remaining` 与 `session.remaining_new` 永远一致，页面「今日新学」也不滞后。

**作用域（P2-3）**：`goal` / `new_limit` 存 `api.state`（**本设备**设置、不参与同步），
所以换设备会看到各自的默认值/设置；`stats` / `session` 的额度数字也随设备变。
工具/页面文案都写明「本设备」。若产品要「按账号同步的每日上限」，需要把设置挪到
`api.data`（与 `introduced_at` 同域）并承担 LWW 同步语义，本轮未做。

**日界（P2-2）**：所有「今天」按 **UTC 日界**（与 `services/tracking.py` /
`services/analytics.py` 一致）= 中国时间**早上 08:00 换日**。00:00–08:00 学的词算前
一天，每日额度在北京时间 08:00 重置。UI/工具文案标注「UTC 日界」。要按用户本地时区
展示需要账号/浏览器上报时区，属于后续协议改动。

### 3.5 复习会话（`namespace="session"`, `record_id="active"`）

```json
{
  "asked": ["record_id_1", "record_id_2"],
  "asked_new_today": ["record_id_2"],
  "new_today_date": "2026-12-07",
  "current": "record_id_2",
  "updated_at": "2026-12-07T06:10:00+00:00"
}
```

**「一轮」的生命周期（P1-1）**：

- **跨 UTC 日自动清空 `asked`**（并写回数据库），第二天到期词不会被「上一轮」挡住；
- 一轮取完（可学的词都取过）返回 `done`，工具文案提示 `english_wordbook_session(reset=true)`
  开始新一轮；**页面「开始背单词」按钮的消息本身就带 `reset=true`**，用户路径不依赖
  模型记性；本轮取过但没评分的词由 `skipped_pending` 计数，reset 后重新排队（不会被
  永久藏起）；
- 单轮最多取 `SESSION_ASKED_LIMIT = 2000` 个词，取满返回「本轮已满，reset 再来」，
  **不做 200 条截断**（大词本一轮里不会重复返回同一个词）；
- `review` 更新 SRS 后，词状态变化（变成 scheduled / mastered）让下一次会话自然推进。

会话状态放 `api.data`（跨端可继续），**每日配额配置放 `api.state`（设备级）**；会话
每次都用「今天的 UTC 日 + 卡片当前 `introduced_at/first_review_at/reviews`」重算配额，
不依赖某台设备的写入顺序（不引入跨端时序耦合）。

**已知边界（P3-12）**：`api.data` 没有 CAS/事务，两台设备同时 `session_next` 可能各
返回同一个词并互相覆盖 `asked`；轮次状态是「尽力去重」而非分布式一致。

### 3.6 升级兼容与双记录清理（P2-1）

record_id 从旧的「归一化字符串」改成 hash 后，旧版写下的记录在 `/words` / `due` /
`stats` 里仍然**可见**（按旧 key 存着），但用 hash key 直接查会 miss：

- `review` / `add` / `get_word` / `reopen` 在 hash **未命中**时按旧 key（快速路径）或
  `word` 字段（全量扫描兜底）找回同名单词，**迁移写回 hash key 并删旧 key**；
- hash **已存在**时（跨版本设备混跑 / 同步回放可能造成同词双记录），写路径会顺手
  **清理精确旧 key 记录**（O(1)），读路径（列表/统计/复习队列）**按单词去重且优先
  保留 hash 记录**（最后防线，保证不会双计/幽灵新词）；
- `remove` 会删除 hash key、精确旧 key 以及**全量扫描到的同词记录**，不会出现
  「提示已移除但词还在」；
- `_migrate_legacy_record` 删旧 key 失败时只记 warning，不裸抛；下次写路径会再清理。

## 4. 工具（`api.tool`）

工具名 = `<plugin_id>_<函数名>`，即：

| 工具 | 参数 | 行为 |
|---|---|---|
| `english_wordbook_add` | `word, meaning, phonetic="", example=""` | 新增/覆盖（保留复习进度）；返回词卡文本 |
| `english_wordbook_session` | `reset=False` | **复习会话**：返回下一个该学的词（due 优先、其次 new），带评分建议与今日剩余；同一轮不重复；跨 UTC 日自动重置；`reset=true` 再来一轮（**入口，会懒播种**） |
| `english_wordbook_review` | `word, rating` | 记录复习（again/hard/easy），推进 SRS；到 5 次 + 连续 easy 会提示「已掌握（毕业）」 |
| `english_wordbook_due` | `limit=10` | 列出**待复习**（学过且到期）的词；没有 due 时提示还有几个新词（**入口，会懒播种**） |
| `english_wordbook_list` | `prefix="", limit=20` | 按单词字典序列词表（前缀筛选、含每词状态；有已掌握词时提示 reopen）（**入口，会懒播种**） |
| `english_wordbook_remove` | `word` | 删除一个词（含复习进度与所有旧 key 副本） |
| `english_wordbook_reopen` | `word` | **P1-3**：把「已掌握（毕业）」的词重新排入复习队列（立即到期）；非 mastered 给可读提示 |
| `english_wordbook_stats` | 无 | 每日闭环统计文本（总词数/待复习/今日新学/已掌握/每日目标进度；UTC 日界）（**入口，会懒播种**） |
| `english_wordbook_goal` | `goal=-1, new_limit=-1` | 查看/修改**本设备**每日目标 / 每日新词上限 |

实现要点（照抄时最容易踩的坑）：

1. **工具函数放在没有 `from __future__ import annotations` 的模块里**
   （`tools.py`）。Tina 用 `inspect` 读真实类型生成 JSON Schema，字符串注解会被当成
   object。函数参数不要放 `api`，用 `build_tools(api)` 闭包捕获句柄。**函数名就是工具
   名后缀**，所以本地函数要直接叫 `session` / `remove` / `list` / `goal` / `reopen`。
2. **工具返回纯文本，失败返回可读中文**；并且每个工具都用 `_guard(...)` 包了一层
   **`except Exception` 兜底（P3-3）**：DB 锁/磁盘/非 `AppError` 异常只写 `api.log.error`
   并返回「插件内部错误」，不会裸抛给模型（`functools.wraps` 保留签名/文档给 schema）。
3. **未登录必须优雅降级**：`api.data` / `api.state` 抛
   `AppError(401, PLUGIN_DATA_NOT_LOGGED_IN)`，内层 `except AppError` 转成
   「……需要先登录」。
4. **参数默认值语义**：`goal=-1`/`new_limit=-1` 表示「不修改」；`session(reset=False)`
   默认继续本轮会话。模型侧很容易理解，测试也锁定了。
5. **`limit` 必须是正整数**（P3-7）：`0`/负数/非数字给可读错误
   （`WORDBOOK_LIMIT_INVALID`），不再静默变成 1 条。

## 5. 页面（`api.page`）：两个页面，每页动态组件 ≤3

框架硬约束（见 `docs/plugins/plugin-c2-page-api.md` §1.4）：**每页最多 3 个动态数据组件
（带 `source` 的 `list`/`stat`）、最多 1 个 host 节点**。所以拆成两页：

### 5.1 `wordbook`（生词本，默认页）

`split` 左栏 `host: tina.chat`，右栏 `grid`：

- `heading` 生词本 + `text` 说明（含「未登录会先提示登录」「已掌握毕业，想重学用
  reopen」「统计/额度按 UTC 日界」的友好文案）；
- `stat` 总词数（`GET /stats` 的 `total`）；
- `stat` 待复习（`GET /stats` 的 `due_today`）；
- `list` 全量词表（`GET /words?limit=100`，`items_path=words`、
  `total_path=total`，映射 `word/meaning/phonetic`）；
- 两个 host 按钮：「考考我今天该复习的单词」「帮我添加一个单词」（都带
  `context={"from": "wordbook"}`）；
- `link` 去「背单词」页。

### 5.2 `review`（背单词，专注页）

`split` 左栏 `host: tina.chat`（`props.context={"from":"review"}`），右栏：

- `heading` 背单词 + `text`（P1-1/P1-2/P1-3/P2-2/P2-3 的文案：会话跨天/一轮重置、
  「介绍即计入额度」、默认 5 个新词且可在对话里调、本设备设置、UTC 日界、已掌握毕业
  + reopen、未登录显示错误提示）；
- `stat` 今日新学（`new_today`）；
- `stat` 已掌握（`mastered_today`）；
- `list` 待复习词表（`GET /words?status=due&limit=100`，`total_path=total`）；
- 两个 host 按钮：
  - **「开始背单词」**：消息带 `english_wordbook_session(reset=true)`（P1-1 的页面路径）；
  - 「查看今日进度」；
- `link` 回生词本。

要点：

- `host` 节点/动作需要 `host_ui` 权限 + 内置或 `verified/official` 信任；**每页最多
  1 个 host 节点**（多个会抢同一个面板句柄/建多个会话）。
- `button.action.type = "host"` 时 **`args.text` 必填**；`args.context` 是扁平标量
  对象（键 `[a-z][a-z0-9_]{0,31}`）。前端会把它和页面级 `props.context` 合并成聊天
  的 `plugin_context`，只注入**本轮** system prompt。
- 动态组件的 `source.route` 必须是本插件已注册路由；`params` 只允许扁平标量；
  `items_path`/`total_path` 用接口**真实返回字段**。两页的 `stat`/`list` 一共 7 个
  动态组件，但每页 ≤3，所以 `wordbook` 只放得下 2 个 stat + 1 个 list，把
  「今日新学 / 已掌握 / 待复习词表」放到 `review` 页——**这是框架限制下的取舍，
  不是漏做**。
- 页面在注册阶段就被严格校验（组件/属性白名单、长度、按钮 action、文本安全、
  动态组件数量），非法声明会 `AppError(PLUGIN_PAGE_INVALID)`，插件加载失败并写日志。
- 未登录时动态组件接口 401 → 前端显示**错误态 + 重试**（不是静默空态）；页面文案
  按此描述。词表为空时显示友好空态。

## 6. 技能与提示词

```python
api.prompt(
    "chat", "system", "append",
    "用户提到背单词、复习、生词本……先用 english_wordbook_session 取词……"
    "释义和例句只能来自工具返回的词卡，不要编造生词本里没有的词。",
)

api.skill(
    "单词讲解",
    "用例句和词根把一个生词讲透，可顺手加入生词本",
    instruction="……用户说要收藏时，调用 english_wordbook_add。",
    tools=["add"],          # 短名会解析成 english_wordbook_add
    icon="book",
)
api.skill(
    "背单词",
    "用复习会话逐词提问，按你的回答更新下次复习时间",
    instruction="……session 取词 → review 记录 → list/stats 看进度；"
                "已掌握的词想重学用 english_wordbook_reopen……",
    tools=["session", "review", "list", "stats", "reopen"],
    icon="repeat",
)
```

- **工具必须先 `api.tool` 注册，技能才能引用**（注册期按 `tools_names` 校验）。
- 技能 `name`（≤32）/`description`（≤80）**必填、单行**；`instruction` ≤4KB、允许多行。
- 技能 `tools` 只是**声明/展示**，不收敛本轮工具集；所以 instruction 里要写**全名**
  （`english_wordbook_session`），模型才知道要调哪个；**instruction 里提到的工具都
  在 `tools` 列表里声明**（避免「文案提到但没声明」的不一致）。
- 提示词规则 ≤200 字、不写具体词；明确「取词用工具、不要编造词」，避免模型凭记忆
  编造生词本里没有的词。片段正文由宿主统一转义后以「先声明是数据、再单行 JSON」的
  块注入，插件文本伪造不了 `##` 小节。
- ⚠️ **内置插件的全局副作用**：声明了 `api.prompt` 片段 / `api.skill` 的插件会出现在
  **所有**聊天与技能列表里（P4 设计如此）。断言「全局列表精确等于某插件内容」的
  测试要按 `plugin_id` 过滤后再断言。

## 7. 生命周期与业务事件

```python
def on_install(ctx):
    if ctx.get("first_install") is False:
        api.log.info("生词本安装钩子：本次是升级，跳过示例词播种")
        return
    added = store.ensure_seeded(api)          # 与懒播种同一套幂等逻辑
    api.log.info("生词本安装钩子完成：本次播种 %d 个示例词" % added)

def on_uninstall(_ctx):
    count = len(store.all_words(api))
    # 数据随后由宿主清理，**不会保留**（措辞必须与 api/system.py 的真实语义一致）
    api.log.info("生词本卸载：%d 条词将在清理阶段由宿主删除（不会保留）", count)

api.on_install(on_install)
api.on_uninstall(on_uninstall)

api.on_event("answer.graded", lambda payload: api.log.info(
    "收到判题事件：question_id=%s status=%s（生词本不自动修改数据）",
    payload.get("question_id"), payload.get("status"),
))
```

- **内置插件不会触发 install/uninstall**（启动不走 install，且内置不可卸载）；这两个
  钩子只在把插件搬成外部副本时生效。示例词生产路径是 §2.1 的懒播种。
- `on_uninstall` **语义不变**：只在清理前统计并如实写日志，不尝试保留数据。
- `api.on_event` 是**只通知**的异步业务事件（需要 `events` 权限）：只派发给已加载、
  声明了权限的插件，单 handler 5s 超时/异常隔离；本插件**故意不做业务耦合**，收到
  `answer.graded` 只记日志。
- 会话/每日配置/播种标记的卸载清理由宿主 `api/system.py` 的
  `_purge_plugin_local_data` 负责（`api.state` 与 `api.data` 都在清理范围；测试用
  真实清理函数验证）。

## 8. 路由与未登录契约

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/plugins/english_wordbook/words?limit=&cursor=&status=` | 分页（单页 1–200），返回 `{ok, status, words, count, total, next_cursor}`；`status` ∈ `all`(默认)/`due`/`new`/`mastered`，`total` 是**当前过滤条件**下的总数 |
| GET | `/api/v1/plugins/english_wordbook/stats` | `{ok, total, due_today, new_today, new_introduced_today, new_reviewed_today, mastered_today, learned_today, reviewed_today, new_pending, goal, new_limit, new_remaining, goal_remaining}` |

- `/words` 的 `status` 过滤与游标分页在**内存全量快照**上做（先按 `record_id`
  升序翻完，再过滤、取页），翻页不重复不遗漏；`status=due` 只含状态 `due` 的词
  （**不含已掌握**——想重学用 `english_wordbook_reopen`）。
- 非法 `status` 返回 `{ok: false, code: "WORDBOOK_STATUS_INVALID"}`；`limit` 为
  `0`/负数/非数字返回 `{ok: false, code: "WORDBOOK_LIMIT_INVALID"}`（进程内 handler
  契约；HTTP 层参数**类型**错误如 `limit=abc` 才是 422，语义错误是 200 + `ok:false`，
  见 §9 的 HTTP 用例）。
- `total` 与 `/stats` 同源同口径：页面 `list` 只取一页时用 `total_path` 显示
  「共 N 条，已显示前 M 条」，不会让人误以为词丢了。
- **未登录的真实契约是 HTTP 401**：`/api/v1/*` 由 `main.py` 的 `_auth_guard` 中间件
  在路由之前拦截，未登录返回 `{"detail": "未登录"}`，根本到不了插件 handler。
  `routes.py` 里的 `{ok: false, error, code}` 兜底只在**进程内直接调用 handler**
  （测试/调试）时可见——不要把它当接口契约。

## 9. 测试覆盖了什么

`backend/tests/test_plugin_english_wordbook.py`（83 个用例，全部用 conftest 的临时
SQLite；登录态用**真实 `switch_user`**，不 monkeypatch）：

| 分组 | 覆盖点 |
|---|---|
| 加载/清单 | 在 `BUILTIN_PLUGINS` 中、`plugin.json` 与 `PLUGIN` 一致、builtin 全权限/信任、registry `status` 里有 2 个页面/9 个工具/技能/片段 |
| 页面 | `wordbook` split+host+2 stat+动态 list+2 按钮+去 review 的 link；`review` split+host+2 stat+待复习 list+2 按钮（「开始背单词」带 reset）+ 回 wordbook 的 link；**每页动态组件 ≤3、host =1、source.route 必须是本插件已注册路由、params 扁平标量**；页面文案含 UTC/本设备/错误提示/reopen |
| 技能/提示词 | name/description 单行限长、`背单词` tools=session/review/list/stats/reopen、instruction 写全名且都在 tools 里、prompt 是 chat/system/append 且 ≤200 字、注入进 system prompt |
| **P1-1 会话生命周期** | **跨 UTC 日自动清 `asked`**（day1 学完 → day4 due 词能被 session 取到）、未评分词次日重新介绍、done 也写回日界重置、同一天再次到期用 reset 继续、跳过词由 `skipped_pending` 提示 reset、页面按钮带 reset |
| **P1-2 配额一致性** | 介绍即写 `introduced_at` 并计入 `new_today`；介绍 5 个未 review 时 `stats.new_remaining == session.remaining_new == 0`；review 后不回升；goal 调整后两边同步；「正好 5 个新词全介绍完」走额度用完文案而不是「本轮过完」 |
| **P1-3 mastered 终态** | mastered 不进 due/session；`/words?status=mastered` 可见；`reopen` 后立即 due 并重新被 session 取到；非 mastered 的 reopen 可读报错；直接 review 仍按评分重算（文档声明不是回访入口） |
| **P2-1 双记录** | hash+旧 key 同词双记录：读路径去重（total/list/统计/会话只 1 条）、写路径清理旧 key（日志）、`remove` 删干净；旧 key 记录 review/add 迁移 |
| **P2-2/3/4** | UTC 日界（`learned_today` 与每日额度重置用固定时钟断言）；goal 是设备级（`api.state`）且文案写「本设备」；播种标记在 `api.data`（同步）并锁定「新设备同步前可能抢跑播种」的已知边界 |
| **懒播种（P1-1 旧轮）** | `session`/`due`/`stats`/`GET /words` 首次访问播种 3 词、标记幂等、词本非空不播种、清空后不复活、未登录 9 个工具 + 2 条路由都不抛异常、**中途失败后按 seeding 标记重试补齐** |
| **全量（P1-2 旧轮）** | 600 词：`all_words`/`stats`/`due`/`GET /words`（含 status 过滤）同口径，分页无重复无遗漏、>500 不再丢词、会话先取 due |
| **SRS 边界** | again/hard/easy 的间隔与 ease、ease 夹到 1.3/3.0、`easy_streak` 清零、`first_review_at` 只写一次、5×easy 进入已掌握 |
| **P3 兜底** | 单轮取词上限（2000，不重复；205 个 due 全取不重复）、会话坏数据（字段类型错 / payload 非 dict）不裸抛、工具非 AppError 异常兜底成「插件内部错误」、`limit` 0/负数可读错误、`new_pending`/`new_unserved`/`skipped_pending` 语义、due/card 文案标注 UTC |
| **时区（P2-4 旧轮）** | 固定 UTC 时钟：UTC 昨天 23:30 / 今天 00:10(Z) / naive 今天 / 坏时间戳的 `learned_today`；新词不算 due；坏 `due_at` 与 due 同口径 |
| **真实账号（P2-5）** | `switch_user` 后数据落账号库（匿名库无此条）、words/session/meta 三个 namespace 都在、账号 A/B 互不可见 |
| 路由 | handler 分页/status 过滤/total/非法 status/非法 limit、可 JSON 序列化；进程内未登录兜底；**HTTP 层**未登录 401、登录后 200+懒播种、status 过滤、`limit=abc`→422、`limit=0`→200+`ok:false` |
| 生命周期 | install 首次播种/升级跳过；**卸载日志与真实清理一致**（调用 `_purge_plugin_local_data` 后数据为空） |
| 事件 | `answer.graded` 监听注册、直接调用只写日志、真实总线 `events.emit_async` 能派发 |

跑：

```bash
cd backend && python -m pytest tests -q -p no:cacheprovider
```

## 10. 开发者照抄清单

1. **建目录**：`backend/src/plugins/builtin/<你的id>/`（id 用下划线，目录名=包名）。
2. **写 `plugin.json`**：`id/name/version/api_version/entry/official/permissions`；
   内置插件由 registry 合并进 `PLUGIN` 元数据（代码里的 `PLUGIN` 优先）。
3. **`__init__.py` 只做注册**：`PLUGIN = {...}` + `def register(api)`；
   路由/工具/页面/技能/提示词/生命周期/事件都在这里登记，**不碰 `api.data` /
   `api.state`**。
4. **数据逻辑放 `store.py`**：函数接收 `api` 句柄，自己决定未登录怎么降级；
   工具/路由层层 `except AppError` 转中文文案，**工具最外层还要 `except Exception`**
   兜住 DB/磁盘异常。
5. **有示例数据就做懒播种**：内置插件不会触发 `install`；在真实入口调
   `ensure_seeded()`，标记放**跨端同步的数据**（本插件放 `api.data` 的 `meta`），
   别只放设备级 state——否则换设备会再播一次。
6. **主键要稳**：别用「标点折叠/截断」当 record_id；用 hash（本插件用
   `sha1(NFC(casefold(word)))[:16]`）或明确拒绝会产生歧义的输入。升级旧 key 时：
   写路径迁移+清理、读路径按词去重、remove 删所有副本。
7. **「每日/配额」类状态**：设备级节奏（本插件的 goal/new_limit）放 `api.state`，
   业务事实（介绍过哪些词、什么时候介绍）放 `api.data` 的卡片字段；**统计与配额
   必须从同一份事实算**，否则会出现「A 说还能学、B 说额度用完」。
8. **工具有「轮次」就把生命周期写清楚**：跨天/新轮怎么重置、取满怎么办、跳过没做的
   怎么提示。不要用「固定长度截断」做去重（>N 会重复）；取满就结束本轮。
9. **工具模块不要写 `from __future__ import annotations`**；`api.tool` 先于 `api.skill`；
   函数名决定工具名后缀。
10. **页面先用内置组件拼**：每页 ≤3 个动态组件、≤1 个 host；要嵌 Tina 就
    `host tina.chat`，按钮交给 Tina 用 `{"type":"host",...,"args":{"text":...}}`。
    元素太多就拆页面（本插件把「今日新学/已掌握/待复习词表」拆到 `review` 页）。
11. **口径与真实语义一致**：日志不要写「保留数据」而实际会删；接口未登录契约按
    HTTP 中间件的真实行为写（401，不是 handler 的 fallback）；UTC 时间要标注 UTC。
12. **登记 `BUILTIN_PLUGINS`**，在 `config.yml.example` 里按需加开关示例（本插件默认启用）。
13. **写测试**：加载/权限、空数据、未登录、工具行为、页面 action/动态组件上限、
    懒播种/生命周期、>500 全量、record_id 冲突、SRS 边界、**跨日会话/配额一致性/
    终态与重学入口/双记录清理**、`limit` 边界、坏数据、真实 `switch_user`、
    HTTP 401/422。参考 `test_plugin_data_store.py` 的临时库写法，**不要**只
    monkeypatch `current_user_key`（那只骗过门禁，`SessionLocal` 仍写匿名库）。
14. **跑全量回归**：`cd backend && python -m pytest tests -q -p no:cacheprovider`。

## 11. 未实现项 / 已知边界

- **不是完整 SM-2**：间隔固定（10min/1d/3d），`ease` 只记录、**不参与调度**；真正的
  `interval = interval * ease`、again 重置间隔、按复习次数递推仍未实现。改 SRS 会改变
  历史词的到期时间，需要单独评审。
- **「掌握即毕业」是产品决策（P1-3）**：mastered 不自动回访；重新学习必须显式
  `english_wordbook_reopen`（工具/技能/页面文案都有提示）。若产品要求「30 天
  re-check」需要改 `card_status`/`due_words`/`session_next`/`status` 过滤多处，
  会让 mastered 与 due 重叠，本轮不采用。
- **`review` 不校验到期**：允许随时复习，副作用是「连续快速 easy」可快速达到已掌握
  （用户主动复述的语义）；如果需要严格的「只有到期才能 review」需要产品决策。
- **日界是 UTC（P2-2）**：中国时间 08:00 换日/重置每日额度；要按用户本地时区展示
  需要账号/浏览器上报时区（协议改动）。
- **每日设置是设备级（P2-3）**：`goal`/`new_limit` 在 `api.state`，不同设备各有一份，
  UI/工具文案写「本设备」；要按账号同步需挪到 `api.data` 并承担 LWW 语义。
- **新设备同步前可能抢跑播种（P2-4）**：见 §2.1；插件没有「同步完成」查询接口。
- **会话不是分布式一致的（P3-12）**：`api.data` 无 CAS，两端并发 `session_next`
  可能重复介绍/丢 `asked` 更新；单设备/单页面场景正常。
- **`due_today` / `mastered_today` 字段名是历史命名**：`due_today` 实际是「当前所有
  已到期待复习数」（含逾期、不含新词、不含 mastered），`mastered_today` 实际是
  「已掌握总数」；改字段名会破坏既有契约，本轮只改文档和语义说明。
- **`goal` 的「每日目标」只统计复习过的词**（`reviewed_today`），不区分 due/new；
  更细的「今天计划复习 N 个 + 新学 M 个」需要拆字段，留待后续。
- **读路径全量扫描（P3-10）**：`/words` 一次请求会做「分页全扫 + 计数/统计再扫」，
  页面 3 个动态组件 ≈ 多次全扫；1–3k 词可接受，5k+ 词线性放大，后续需要 count
  接口/缓存。
- **页面列表响应体积（P3-11）**：前端动态源成功响应上限 256KB；`/words?limit=100`
  若 100 条都是「释义 2000 + 例句 1000 字符」的极限长卡，响应可能超限并显示错误态。
  正常词卡远小于此；后续可让列表接口裁剪长字段或降低页面 limit。
- **词表顺序（P3-8）**：`/words` 与页面 list 按 `record_id`（hash）升序，不是字母序；
  需要字典序用 `english_wordbook_list` 工具。
- **`ease` 字段名容易误读（P3-4）**：它目前只是记录值，不参与间隔；文档/注释已标注。
- **标点/空格变体不自动去重**：`hello!` 与 `hello`、`give up` 与 `give_up` 现在是
  两个词（hash 不同）；大小写与 NFC 组合形式仍合并。`casefold` 的德语 `ß→ss` 等
  边界同样保留（跨端/大小写稳定优先）。
- **跨端同步依赖 A1/M5**：本插件只负责 `api.data` / `api.state` 读写，同步由框架层
  完成；断网/冲突策略见 [zhixu-sync-contract.md](../../architecture/zhixu-sync-contract.md)。
- **事件只记日志**：没有按判题结果自动改词（刻意不做业务耦合）。
- **Tina→插件反向事件**仍未实现：按钮只能单向给 Tina 发消息，Tina 不能主动刷新插件页面。
- **卸载钩子只记日志**：数据清理由宿主 `_purge_plugin_local_data` 在钩子之后执行；
  测试用真实清理函数验证「日志说的删除真的会发生」。
