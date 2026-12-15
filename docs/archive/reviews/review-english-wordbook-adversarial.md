# 英语生词本（`builtin/english_wordbook`）对抗式审计

> 审计对象：`backend/src/plugins/builtin/english_wordbook/`（`__init__.py` / `store.py` /
> `tools.py` / `routes.py` / `plugin.json`），以及它依赖的宿主接线
> `backend/src/plugins/{registry,api,data_store,pages,host_ui,prompt_fragments,plugin_skills}.py`、
> `backend/src/api/system.py`、`backend/src/main.py`、`backend/src/services/chat.py`、
> `frontend/src/components/plugin/{PluginPage,PluginLayoutRenderer}.tsx`、
> 测试 `backend/tests/test_plugin_english_wordbook.py`、文档
> `docs/plugins/english-wordbook-plugin.md`。
>
> 审计方式：**只读代码 + 只读测试 + 一次性探针**（探针走 `python -` 标准输入，临时目录
> 用系统临时目录并在结束时删除；不碰 `storage/` 和真实库）。**没有 git 操作；除本文件
> 外没有改任何文件。**
>
> 实测：
> - `pytest tests/test_plugin_english_wordbook.py -q -p no:cacheprovider` → **22 passed**（3.52s）
> - `pytest tests -q -p no:cacheprovider` → **727 passed**（162.46s）
> - 启动路径探针：内置插件加载后 `install`/`uninstall` 钩子**已注册**，但 `store.seed_words`
>   从未被调用；生产代码里 `plugin_registry.run_lifecycle` 只被 `api/system.py` 的四次调用
>   触发：外部插件安装、启停（`enable`/`disable`）、外部插件卸载。
> - 600 词探针：`GET /words` 能列出 600 个词，但工具/统计只看到 500 个，且 `w0550` 永远
>   不会进入待复习队列。
> - 登录态探针：按测试里的 `monkeypatch(current_user_key)` 后，`api.data` 仍写进**匿名库**
>   （`user_context.current_user_key()` 还是 `None`，账号库文件不存在）。
> - 账号 A/B 切库探针：`switch_user` 后 A 的单词 B 看不到，隔离成立（框架层没问题）。
>
> 结论先行：**作为“能加词、能按 SRS 复习、能统计”的 demo 可以跑；作为“官方 reference
> 插件 + 文档里宣称的安装播种/卸载语义/测试覆盖”不能按现状交付。** P0 未发现；有 2 条
> P1（安装播种在生产路径上根本不会执行；>500 词静默丢数据/统计错）、5 条 P2、若干 P3。

---

## 1. 结论摘要

| 级别 | 编号 | 一句话 | 位置 |
|---|---|---|---|
| **P0** | — | 未发现（没有跨用户数据泄露、没有越权写、没有未登录读到数据） | — |
| **P1** | P1-1 | `on_install` 播种在内置插件上**永不执行**：内置插件开机加载不走 `install` 生命周期，内置又不能卸载；文档/测试却宣称“安装自动播种 3 个示例词”，测试靠直接调 `run_lifecycle` 造出假绿 | `__init__.py:186-202,216`；`registry.py:254-288`；`api/system.py:397-405,1118-1119,1122`；`tests/test_plugin_english_wordbook.py:448-509` |
| **P1** | P1-2 | `MAX_LISTED_WORDS = 500` 让 `due/stats/uninstall` 只扫前 500 条：第 501 个词起**永远不会被安排复习**，`stats` 少报词数，而 `GET /words` 又能列出全部 → 同一份数据两套答案，且全程无告警 | `store.py:51,201-224,261-273,313-333`；`routes.py` 走 `page_words`（无此上限） |
| P2 | P2-1 | `record_id` 归一化用 `.strip("_")` 把尾部非 ASCII/标点“吃掉”：`café`/`cafè` 都变成 `caf`、`C++` 变 `c`、`OK!` 变 `ok`。两个不同单词静默合并成一条，后加的覆盖前者（返回“已更新生词”、保留前者的复习进度），旧词等于丢失 | `store.py:113`、`store.py:92-119` |
| P2 | P2-2 | `on_uninstall` 日志“保留 N 条词”与真实卸载语义相反：卸载接口在钩子之后会删本地**和**云端全部数据（回执写“数据均已删除”）；而且内置插件根本不允许卸载，这个钩子在产品里同样永不执行 | `__init__.py:204-214`；`api/system.py:1122,1077-1078,1137`；`docs/plugins/english-wordbook-plugin.md:17,243,322-323` |
| P2 | P2-3 | “未登录时路由返回 `{ok:false,error}`”是假口径：`/api/v1` 的鉴权中间件在路由前就 401 `{"detail":"未登录"}`，插件的 fallback 只有直接调 handler 才看得到；测试恰好测的就是这条**不可达路径**，没有 HTTP 层测试 | `main.py:113-145`；`routes.py:11-13,24-26`；`tests/test_plugin_english_wordbook.py:435-443`；`docs/plugins/english-wordbook-plugin.md:273` |
| P2 | P2-4 | `learned_today` 用**进程本地时区**算“今天”，hosted 部署（`python:3.12-slim`，未设 TZ）是 UTC：中国用户 00:00–08:00 新增的词不算“今天”，且与 `tracking/analytics` 的 UTC 日界两套口径；`due_today` 字段名实际是“所有已逾期”（不限于今天），名不副实 | `store.py:313-333`；`services/tracking.py:43`；`services/analytics.py:28`；`docs/plugins/english-wordbook-plugin.md:95-96` |
| P2 | P2-5 | 测试的“登录态”是假的：`monkeypatch(current_user_key)` 只骗过 `_require_login`，`SessionLocal()` 仍按 `user_context.current_user_key()` 走**匿名测试库**；`switch_user`/多账号/真实 HTTP 鉴权/路由挂载都没覆盖。测试全绿不能证明这些路径成立 | `tests/conftest.py:44-56`；`test_plugin_english_wordbook.py:42-47,50-63` |
| P3 | 见 §4 | 事件日志刷屏、prompt 片段进 crisis/onboarding、页面看不到词表、UTC ISO 直接给模型、坏数据 `int()` 抛未捕获异常、字段截断不一致、`_ensure_plugin` reload 全局 registry 等 | — |

**交付判断：**
- 如果“交付”指 **demo 能加词、能复习、能统计**：可以，P0 没有，主路径能跑。
- 如果“交付”指 **文档承诺的 reference 行为成立（安装播种、卸载语义、>500 词正确、测试覆盖验收点）**：
  **不可交付**。必须先修 P1-1、P1-2；P2-2、P2-3 属于“文档/日志口径必须改”的随修项；
  P2-1 建议同批修，否则会在有重音词的英语场景静默丢词。

---

## 2. P1（必须修）

### P1-1 安装播种钩子在生产路径上永不执行 —— 新用户看到的是空生词本，测试却全绿

**位置**

- 插件注册钩子：`backend/src/plugins/builtin/english_wordbook/__init__.py:186-202`（`on_install` 调
  `store.seed_words`）、`:216-217`（`api.on_install / on_uninstall`）。
- 内置插件加载路径：`backend/src/plugins/registry.py:254-288` → `_load_builtin()` 只做
  `register(api)` + 收集工具/告警，**没有任何 `run_lifecycle("install")`**；`_ensure_builtin()`
  在启动/首次 `status()`/`mount_routes()` 时调用，正是内置插件的“安装”时刻。
- 生产代码里 `run_lifecycle` 的全部调用点（全仓 grep 只有这 4 处）：
  - `backend/src/api/system.py:397-405`：`_finish_plugin_install`，只服务
    `POST /plugins/install`、`POST /plugins/market/install`（外部插件）；
  - `backend/src/api/system.py:764,771`：`PATCH /plugins/{id}` 的 `disable` / `enable`；
  - `backend/src/api/system.py:1122`：`DELETE /plugins/{id}` 的 `uninstall`。
- 内置插件不能卸载：`backend/src/api/system.py:1118-1119` 直接
  `AppError(... is builtin ...)`；内置 id 的外部版本也会被跳过：
  `registry.py:302,316-325`（“与内置插件同 id…先卸掉内置那份”）。
- 也就是说：`english_wordbook` 既不会收到 `install`（它是内置），也不会收到 `enable`
  （插件没注册 enable 钩子；且启动不算 enable），更收不到 `uninstall`（内置不可卸载）。
  两个生命周期钩子都是**死代码**。
- 文档与测试的宣称：`docs/plugins/english-wordbook-plugin.md:17`（“安装时自动播种 3 个示例词”）、
  `:55-56`（API 表）、`:254-260`；测试
  `tests/test_plugin_english_wordbook.py:448-484`（直接
  `plugin_registry.run_lifecycle(PLUGIN_ID, "install", ...)`）与 `:499-509`。

**实测**

```
builtin loaded: True state: ready
registered install handlers: True
seed_words called during startup: []
```

（探针：按启动路径加载内置插件；把 `store.seed_words` 换成记录器。钩子注册了，但没人触发；
新账号登录后 `words` namespace 里 0 条，页面右栏“点按钮让 Tina 考你”没有任何示例词。）

**触发条件**

任何一次正常安装/启动后，用户第一次打开 `生词本` 页面。`on_install` 只在测试或人工
`registry.run_lifecycle` 时执行。

**影响**

1. 文档与作者说明里“安装播种 3 个示例词、刚装好就能演示待复习/未来复习两种状态”的产品
   体验**不存在**；新用户看到空词本。
2. 作为“官方 reference 插件”教给开发者的生命周期范例是错的：照抄 `on_install` 播种，
   搬到别的内置插件也不会跑。
3. 测试给出**假绿**：验收点“安装播种 3 词且幂等”只覆盖了一个产品中不存在的人工调用路径。

**建议修法（二选一，不能维持现状）**

- A. 真要做示例词：改成**登录后的懒播种**。可选实现：
  - 在 `tools.build_tools` / `routes.build_routes` 的入口调用一个
    `store.ensure_seeded(api)`：`all_words(api)` 为空且 `api.state.get("seeded")` 未置位时写入
    3 条，再 `api.state.set("seeded", True)`；`api.state` 用户级、能避免重复；
  - 或由宿主给内置插件补一个“首次 ready / 登录成功”生命周期（框架改动，插件不动）。
  同时把测试改成验证真实入口（打开页面/首次工具调用），而不是直接
  `run_lifecycle("install")`。
- B. 如果产品不需要示例词：删掉 `SEED_WORDS` / `on_install` / `on_uninstall`，并同步删改
  文档 `english-wordbook-plugin.md` 与测试里“安装播种/卸载保留”的宣称。**至少不能保留
  “文档说会播种 + 测试说播种已覆盖 + 生产不播种”这三者同时成立。**

**附带的第二个 bug（顺路修）**：`on_install` 完全不看 `ctx["first_install"]/["upgraded"]`
（`__init__.py:186`，参数名还叫 `_ctx`）。如果将来真触发，外部插件**升级**时若用户词本恰好为空，
会重新播 3 个词；应该在 `first_install` 或空词本 + 首次播种标记时才播。

---

### P1-2 `MAX_LISTED_WORDS = 500` 让 due/stats/uninstall 静默截断：第 501 个词起永不复现

**位置**

- `backend/src/plugins/builtin/english_wordbook/store.py:51`
  `MAX_LISTED_WORDS = 500`（注释：“防御性上限，正常用户远低于此”——这句假设是错的，
  生词本产品 500 词是正常量级，四六级/GRE 用户远超）。
- `store.py:201-224` `all_words()` 的循环条件是 `while len(words) < MAX_LISTED_WORDS`，
  最多只翻 500 条；`due_words()`（`:261-273`）、`stats_data()`（`:313-333`）、
  `seed_words()` 的空判断（`:339-346`）、`on_uninstall` 的词数统计
  （`__init__.py:207`）全部基于 `all_words`。
- 对比：`GET /words` 走的是 `store.page_words()`（`:227-249`），**没有** 500 上限，可以翻页
  列出全部词；数据层 `api.data.list` 也支持无限游标翻页（`data_store.py:272-301`）。
- 设计文档/插件文档完全没有提到这个上限（`docs/plugins/english-wordbook-plugin.md:306-323`
  “未实现项/已知边界”里没有）。

**实测（600 词探针）**

```
all_words count: 500
stats: {'total': 500, 'due_today': 500, 'learned_today': 500}
GET /words enumerates: 600 words; last: w0599
due queue can never include w0550: True
```

**触发条件**

用户累计 >500 个词（按 `record_id` 字典序，第 501 个及之后的词）。无需并发、无需脏数据；
正常使用数月即可达到。

**影响**

1. **核心功能静默失效**：第 501 个及之后的词不会出现在 `english_wordbook_due` 里，也永远
   不会因为 `review` 被重新排期——用户以为在背，实际这些词再也不会被考。
2. **统计错误**：`stats` / `GET /stats` 报“共 500 个词”，与 `GET /words` 能看到的 600 个矛盾；
   `due_today`、`learned_today`、卸载日志“保留 N 条词”同时少算。
3. 没有日志、没有 warning、没有 UI 提示；用户无法察觉，直到手动排查。

**建议修法**

- 首选：**去掉 `all_words` 的 500 总量上限**（翻页直到 `len(rows) == 0`）；`due` 和 `stats`
  本来就只能扫全部词才能正确工作。数据量上限已有 `MAX_PLUGIN_BYTES = 50MB` 兜底，
  500 条并不是合理上限。
- 如果产品坚持硬上限：在 `add_word` 明确拒绝第 501 条（可读中文错误：“生词本最多 N 个词，
  请先删除/升级”），同时提供删除能力，并在 `stats`/页面上显式显示“已满”状态；
  `stats` 的 `total` 也必须真实（否则照样说谎）。
- 无论哪种，`on_uninstall` 的统计和 `GET /stats` 必须与 `GET /words` 用同一套遍历口径。
- 测试补 501/600 词 fixture：`stats.total == 600`、`due` 能返回第 501 个之后的词。

---

## 3. P2

### P2-1 `record_id` 归一化把尾部非字母字符 strip 掉，不同单词静默合并、旧词被覆盖

**位置**

- `backend/src/plugins/builtin/english_wordbook/store.py:113`：
  `key = _WORD_KEY_RE.sub("_", lowered).strip("_")[:64]`。
  非允许字符折叠成 `_` 后又被 `.strip("_")` 去掉首尾；`_WORD_KEY_RE` 是
  `store.py:59`。
- 写入路径：`store.add_word`（`:169-198`）用 `existed = isinstance(existing, dict)` 判断覆盖，
  覆盖时保留旧卡的 `added_at/ease/due_at/reviews/last_result`，并返回 `(card, True)`；
  `tools.add` 对 `existed=True` 回“已更新生词”（`tools.py:61-66`）。

**实测（`normalize_word` 探针）**

```
'café'   -> 'caf'      display 'café'
'cafè'   -> 'caf'      display 'cafè'      # 两个不同的词 -> 同一条记录
'C++'    -> 'c'        display 'C++'
'c'      -> 'c'        display 'c'         # “C++”会被“c”覆盖
'OK!'    -> 'ok'
'ok'     -> 'ok'
'İstanbul' -> 'i_stanbul'   # lowering 展开 + 组合字符被折叠
'istanbul' -> 'istanbul'    # 同一座城市两个 key
```

（`hello!`/`hello`、`give up`/`give_up` 这类“标点/空格变体去重”是**有意**的，不算 bug；
真正的问题是不同词也会合并。顺带说明：大小写、空格、连字符、中文/纯数字/全角字母、>64 字符
这些处理本身是正确的——`你好`/`123`/`ｈｅｌｌｏ` 被拒（`WORDBOOK_WORD_INVALID`），65 字符被拒，
`Apple`/`apple` 与 `give up`/`give_up` 按预期去重；问题集中在尾部 `.strip("_")` 和
`lower()` 展开字符。）

**触发条件**

用户先后添加两个只有**尾部**非 ASCII/标点差异的词，例如 `café` 与 `cafè`、`C++` 与 `c`、
`résumé` 与 `résumè`，或一个以 emoji/标点结尾的词与它的裸词。

**影响**

- 第二条会覆盖第一条的 `word/meaning/phonetic/example`，同时“保留”第一条的复习进度
  （`due_at/reviews/ease`），数据语义完全错位：词是新的，复习记录是旧词的。
- 用户界面上只收到“已更新生词”，不会提示“你把另一个词覆盖了”；没有删除/撤销工具，
  旧词无法恢复。
- 跨端同步会把这个合并结果推上去，覆盖其它设备的那条，属于静默数据丢失。

**建议修法**

- 不要 `.strip("_")`：`café` → `caf_`、`C++` → `c_`，只要 key 非空且含字母就合法
  （data_store 键规则本来就允许 `_`；`_WORD_KEY_RE` 折叠后要检查“至少有一个字母/数字”而不是
  strip 后非空）。
- 或者在 `normalize_word` 明确拒绝非纯 ASCII 单词并给可读提示（“目前只支持英文单词，
  含重音符号的词请用英文拼写”），但这会让 a café 类词无法录入。
- 补测试：`café`/`cafè`、`C++`/`c` 必须是两条记录；同时保留 `hello!`/`hello` 的**有意**去重断言，
  把“有意合并”和“意外合并”写进测试。
- 可选：`add` 覆盖时在返回文本里带上“原词 word=…”，覆盖不同 display 时提醒模型/用户。

### P2-2 `on_uninstall` 记“保留 N 条词”，但宿主随后把本地和云端数据都删了；内置插件还根本不能卸载

**位置**

- `backend/src/plugins/builtin/english_wordbook/__init__.py:204-214`：
  `count = len(store.all_words(api))`，日志 `api.log.info("生词本卸载：保留 %d 条词", count)`。
- 真实卸载流程：`backend/src/api/system.py:1122` 先跑 `uninstall` 钩子，`:1126` 立即
  `detach_plugin`，`:1137` `_purge_plugin_local_data(plugin_id)`；
  `_purge_plugin_local_data` 会调云端
  `DELETE /me/plugins/{id}/data`（`system.py:988-992`）并删本地所有账号库/匿名库的
  `plugin_data`、`outbox` 以及 `users/<key>/storage/plugins/<id>`、设备级目录；
  回执 message 在云端删成功时写“本地与云端数据均已删除”（`system.py:1077-1078`）。
- 文档仍然教“卸载时在插件日志里记『保留 N 条词』”
  （`docs/plugins/english-wordbook-plugin.md:17,243`；§10 `:322-323` 只说“数据清理由宿主在钩子之后执行”，
  没纠正“保留”措辞）。
- 测试 `tests/test_plugin_english_wordbook.py:487-496` 只调 `run_lifecycle("uninstall")`，
  断言“保留 3 条词”且 `data.list` 仍有 3 条——验证的是**清理前**的中间态，不是真实卸载结果。

**触发条件**

对**外部副本**执行 `DELETE /api/v1/plugins/{id}`（内置 `english_wordbook` 会被
`system.py:1118-1119` 拒绝，连钩子都不会跑）。

**影响**

- 日志/文档告诉开发者“数据会保留”，但真实行为是本地 + 云端全删；把插件搬成外部插件的人会
  照抄这条误导日志，用户/运维也会被“保留 N 条”误导（尤其卸载后想重装恢复数据）。
- 对于内置插件，这个钩子的**真实触发次数为 0**，与 P1-1 叠加：整个生命周期演示是假的。

**建议修法**

- 措辞改成事实：`"生词本卸载前统计：%d 条词（清理由宿主在钩子之后执行，数据不会保留）"`；
  或真正做保留：在钩子里把词导出到**不会被卸载清理的路径**（注意 `users/<key>/storage/plugins/<id>`
  和设备级 `plugins/<id>` 都会被 `_purge_plugin_local_data` 删，必须写到 storage 外/文档目录，
  或由宿主提供备份 API），并按产品语义决定云端是否保数据。
- 文档 §0/§7/§10 同步改；测试改名/改断言，或直接改成调用真实 `delete_plugin` 端点验证清理。
- 内置插件场景下，如果保留 `on_uninstall` 只是为了演示 API，文档必须写明“内置插件不会触发”。

### P2-3 “未登录返回 `{ok:false,error}`”是假口径：HTTP 层是 401 `{"detail":"未登录"}`，测试测的是死路径

**位置**

- 插件路由文档：`backend/src/plugins/builtin/english_wordbook/routes.py:11-13` 自己写了
  “全量插件路由本来就要求登录，这里兜底是为了本地调试（直接调 handler）时不 500”。
- 真实 HTTP 路径：`backend/src/main.py:113-145` 的 `_auth_guard` 对**所有** `/api/v1/*`
  （公开白名单 `:100-110` 之外）先做会话校验，未登录直接
  `JSONResponse(status_code=401, content={"detail": "未登录"})`（`:132-133`）；
  插件路由挂在 `/api/v1/plugins/{id}`（`registry.py:881-938`），在中间件之后才轮到。
  因此 `routes.py` 的 `_error` fallback 在真实 HTTP 未登录场景**不可达**。
- 测试 `tests/test_plugin_english_wordbook.py:435-443`：
  `_route(loaded, "/words")(limit=10, cursor="")` / `_route(loaded, "/stats")()` 直接调 handler，
  验证的正是不可达路径；并没有 `TestClient`、没有 HTTP 状态码断言。
- 文档测试清单 `docs/plugins/english-wordbook-plugin.md:273` 写“路由 … 未登录返回 `{ok:false,error}`”，
  与真实 API 契约不符。

**触发条件**

未登录（或会话过期）直接 `GET /api/v1/plugins/english_wordbook/words` / `stats`。

**影响**

- 接口契约/文档对前端是错的：前端按 `{ok,error}` 解析会拿不到 `ok` 字段（拿到 401 + `detail`）；
  写验收/联调的人会被测试与文档骗（“未登录错误结构已测”）。
- 测试没有覆盖路由挂载（FastAPI 参数解析、路径、依赖），`mount_routes` 对 wordbook 没有
  任何用例；页面按钮若将来改成 `route` action 调 `/stats`，未登录/失败分支没有测试保护。

**建议修法**

- 文档/测试口径改成真实契约：未登录 = HTTP 401 `{"detail":"未登录"}`；handler 内 fallback
  保留可以，但注释/文档明确“仅进程内直接调用时可见，HTTP 层被中间件拦截”。
- 加 HTTP 层测试（`TestClient` 或挂载 app）覆盖：未登录 401、登录后 200 + `ok:true`、
  `limit`/`cursor` 解析、`limit=abc` → 422、响应可 JSON 序列化。
- 顺带：`routes.py` 的 `_error` 只返回 `error` 不返回 `code`，与全局 `AppError` handler 的
  `{detail,code}` 也不一致，统一一下更好。

### P2-4 `learned_today` 用进程本地时区、`due_today` 名不副实：hosted 部署和中国用户会看到错日界

**位置**

- `store.py:320-321`：`now = now_utc()`，`today = now.astimezone().date()`；
  `store.py:331`：`added_at.astimezone().date() == today`。
  即“今天”取的是**后端进程所在时区**的本地日，不是用户时区。
- 对比：`backend/src/services/tracking.py:43` 用
  `datetime.now(timezone.utc).date().isoformat()`（UTC 日），
  `backend/src/services/analytics.py:28` 也是 UTC 日。产品内两套“今天”口径。
- `store.py:313-333` 的 `due_today` 实为 `due_at <= now`（所有已逾期，**不限于今天**）；
  `docs/plugins/english-wordbook-plugin.md:95-96` 已写明语义，但字段名/JSON 名仍叫 `due_today`，
  工具文案叫“待复习”（这个文案是对的，容易误导的是字段名与未来消费方）。
- Docker 运行环境 `Dockerfile:14` 用 `python:3.12-slim`，`docker-compose.prod.yml` 未设置 `TZ`；
  容器默认 UTC。

**触发条件**

- 桌面端：后端跑在用户同一台机器上 → 本地时区=用户时区，**行为正确**（这条不是桌面端 bug）。
- hosted/服务器部署（`docker-compose.prod.yml`）：用户在中国（UTC+8），服务器 UTC；
  本地 00:00–08:00 新加的单词 `learned_today` 记 0，08:00 后突然跳一天的量。
- `due_today` 在任何时区都包含几天前的逾期词；消费方按“今天到期”理解会偏差。

**影响**

统计展示不一致（“今天新学”与 tracking/analytics 的“今天”不是同一天界），hosted 用户看到
日界错位；`due_today` 字段被后续页面/分析当作“今日到期”会算错。属于“数据没错、语义/时区口径错”。

**建议修法**

- 明确“用户今天”的来源：桌面本地后端沿用本地时区没问题；hosted 部署需要用户时区
  （账号/浏览器上报偏移）或统一用 UTC 日并在 UI 写明。至少在 `config`/文档里说明，不能两套口径。
- 字段改名 `due_today` → `due_count`（或保留旧字段做兼容、新增新字段），页面/文档同步；
  `stats` 工具文案继续用“待复习”即可。
- 测试用可注入时钟（`store.now_utc` monkeypatch）覆盖 UTC 日界前后 1 秒、naive ISO、`Z` 后缀、
  `added_at` 坏数据，这样时区逻辑才真正被锁住（现有测试只验证“刚加就是今天”）。

### P2-5 测试的“登录态”是假的，多账号/HTTP/边界全没覆盖（测试虽全绿，不能作为交付依据）

**位置**

- `tests/conftest.py:44-56` 只保证用例结束后 `switch_user(None)`；没有“登录到某账号库”的夹具。
- `tests/test_plugin_english_wordbook.py:42-47`：
  `monkeypatch.setattr("src.core.database.current_user_key", lambda: key)`。
- 但 `_PluginDataAPI._session()`（`plugins/api.py:750-753`）走
  `SessionLocal()` → `_DynamicSessionLocal.__call__` → `current_engine()` →
  `user_context.current_user_key()`（`core/database.py:133-145,165-187`）；
  `_login` patch 的是 `database.current_user_key` 这个**模块属性**，`current_engine` 用的是
  `user_context` 的全局状态，两者不是同一处。
- 实测（复刻测试做法）：

```
patched current_user_key(): user-a
user_context.current_user_key(): None   <- SessionLocal 实际用它
row written into engine db: sqlite:///.../wb-login-.../test.db   （匿名测试库）
users dir exists (account db): False
```

**触发条件**

运行 `test_plugin_english_wordbook.py` 的所有“登录后”用例。

**影响**

- “登录后 add/review/stats/due/routes 正常”的测试实际是“登录门放行 + 数据写匿名库”的混合态，
  生产里不存在的组合；真正的按账号切库、`switch_user`、账号库路由完全没被这套测试覆盖。
- 多账号隔离（A 写 B 看不到）在 wordbook 测试里没有任何断言；虽然框架层实测是好的
  （见 §6 探针），但“插件在账号切换后不串数据”没有被验收保护。
- 没有 HTTP 层测试（鉴权中间件、路由挂载、FastAPI 参数校验、401/422），见 P2-3。
- 没有 >500、时区日界、ease 1.3/3.0 夹取边界、坏 payload、`meaning=2000/2001`、
  `example` 截断、重复添加变体（`give up`/`give_up`）、禁用/卸载后监听清理等用例。
- `_ensure_plugin()`（`:50-63`）在 hooks 被清时直接 `plugin_registry.reload()`：会关闭所有插件
  api、重载内置和外部插件、重建路由，属于对全局单例的破坏性操作；在 xdist 并行或未来测试
  顺序变化下会引入偶发失败（当前顺序通过了，不代表稳定）。

**建议修法**

- 登录态夹具改成真实 `switch_user("user-a", persist=False)` + `init_db`，并在结束时切回；
  或者至少同时 patch `user_context`（不推荐，会掩盖真实路径）。
- 补 HTTP `TestClient` 用例（挂 app 或用 `registry.mount_routes` + 绕过鉴权的依赖覆盖）。
- 补针对上列边界的参数化测试；补“禁用插件后技能/提示词/事件/路由消失”的用例。
- 避免在用例里 `plugin_registry.reload()` 全局重建，给测试提供只加载单个插件的构建器。

---

## 4. P3（建议修，不阻塞 demo 交付）

| 编号 | 问题 | 位置 | 说明/建议 |
|---|---|---|---|
| P3-1 | `answer.graded` 每个判题都写一行插件日志，和生词本无关；判题多时 500 行环形缓冲会被刷掉，install/seed/uninstall 排障日志被挤没 | `__init__.py:219-226` | 改成 `debug` 或只在 `status` 为特定值/带生词时才记；事件订阅演示保留但别在判题热路径刷 info |
| P3-2 | 插件 prompt 片段对所有聊天生效，且危机/引导人设也会注入（`persona_allows` 对 builtin append 放行） | `__init__.py:152`；`prompt_fragments.py:372-379` | 规则本身 143 字不算长、是条件式，噪音可接受；但作为全局副作用应在文档/设置页写明，或提供 manifest 开关 |
| P3-3 | 页面号称“生词本”却看不到任何词：右栏只有固定文案+两个按钮，`GET /words`、`/stats` 没有任何 UI 消费方 | `__init__.py:90-149`；`frontend/src/components/plugin/PluginLayoutRenderer.tsx:124-157` | 前端已支持 `route` action 按钮（会把接口 JSON 显示在按钮下方）；reference 插件本可加一个“查看全部生词/统计”按钮演示 route action，成本很低 |
| P3-4 | 工具输出直接拼 UTC ISO：`下次 due：2026-12-07T07:17:53+00:00`、`（due 2026-…+00:00）`；模型/用户容易按本地时间误读 8 小时 | `tools.py:28-31,35-41` | 三选一：输出相对时间（“10 分钟后/明天”）、本地时间、或只给日期；至少别把 UTC 原始值当用户可见文案 |
| P3-5 | 坏数据会抛未捕获异常：`_card_text` 的 `int(card['reviews'])`、`review_word` 的 `int(...)` 对 `"abc"` 抛 `ValueError`（不是 `AppError`），工具只 catch `AppError`；`due_words` 把坏 `due_at` 当“立即到期”，`stats_data` 却跳过 → 同一条坏数据 `due` 算 2 个、`stats` 算 1 个（已探针复现） | `tools.py:29`；`store.py:298,267-270,327-329` | 对 `reviews`/`due_at`/`added_at` 用防御式 `try/except` + 归一化；`due` 与 `stats` 用同一套“坏 due_at 是否算到期”的判定 |
| P3-6 | 长度策略不一致：`meaning` 超 2000 字符**拒绝**并报错，`example` 超 1000、`phonetic` 超 200 却静默截断；覆盖添加无法把可选字段清空（传空串会被忽略） | `store.py:122-128,190-195` | 统一策略（拒绝或截断+提示），覆盖添加支持显式清空（如 `None` 表示清除、空串表示不变） |
| P3-7 | `on_install` 忽略 `first_install/upgraded`；将来外部副本若在“空词本升级”时触发会莫名补 3 个示例词 | `__init__.py:186-202` | 加 `if not ctx.get("first_install"): return`（或按产品语义只在空词本+未播种时播） |
| P3-8 | 插件 `on_uninstall` 统计用 `all_words`，被 500 上限二次截断 | `__init__.py:207` | 随 P1-2 一起修 |
| P3-9 | `/words` 返回的 word 卡不带 `record_id`，外部消费者无法把词与游标对应（也没有更新/删除接口） | `store.py:243-248` | 若接口是给“未来页面”用，建议加 `record_id` 字段；或明确只做调试 |
| P3-10 | 页面文案“生词保存在插件数据里：登录后跨端同步”容易让用户以为未登录也能先保存、登录后再同步；实际 `api.data` 未登录直接 401，根本不保存 | `__init__.py:112-116`；`api.py:259-270` | 文案改“登录后保存并跨端同步”；未登录时页面/工具给出明确登录引导（当前只有工具返回“需要先登录”） |
| P3-11 | 可选字段用 `str()` 直接收 `dict` 等非字符串 input，工具 schema 虽然限定 `str`，但模型可能传数字/对象；`str(dict)` 会把 Python repr 写进数据 | `store.py:99,123,190,193` | 对非 `str` 入参做显式类型校验并给可读错误 |

---

## 5. 测试盲区（专列）

现有 22 个用例覆盖的是“注册面形状 + 工具基本行为 + 直接调 handler + 直接调 lifecycle”，
下面是**没有被任何用例覆盖、且本轮确实发现问题**的点：

| # | 未覆盖点 | 后果（本轮验证） | 建议 |
|---|---|---|---|
| 1 | 内置插件真实加载路径是否会触发 install/uninstall | 不会；但测试直接 `run_lifecycle` 制造假绿（P1-1） | 用“启动加载 + 首次工具/页面访问”路径测播种；断言未登录/空词本行为 |
| 2 | `> 500` 词 | `due` 漏词、`stats` 少报、`/words` 与 `/stats` 矛盾（P1-2 探针） | 501/600 词 fixture |
| 3 | `record_id` 碰撞（重音/标点/emoji/大小写变体） | `café`/`cafè` 合并、`C++`/`c` 覆盖（P2-1 探针） | 参数化 normalize + 覆盖添加测试 |
| 4 | 真实登录/账号库（`switch_user`、SessionLocal） | 登录态用 patch 骗过门禁，数据写匿名库（P2-5 探针） | 真切换用户夹具 |
| 5 | HTTP 层（鉴权、路由挂载、参数解析、401/422） | 未登录 401 与 handler fallback 不是一回事；路由挂载无 wordbook 用例（P2-3） | TestClient |
| 6 | 时区日界（UTC/本地、`Z`/naive、跨日） | 测试只验证“刚加=今天”，换个 TZ/机器结论会变（P2-4） | 注入时钟 + 多 TZ 断言 |
| 7 | ease 夹取边界 1.3/3.0、极端 rating | 代码正确（探针 30×easy=3.0、60×again=1.3），但无测试锁住 | 单测 |
| 8 | 坏 payload（`reviews`/`due_at`/`added_at` 类型错/非法 ISO） | `review` 抛 `ValueError`；`due` 与 `stats` 口径不一致（P3-5 探针） | 防御用例 |
| 9 | 长度/配额（`meaning` 2000/2001、example 截断、payload 上限） | 代码有上限（`_clean_meaning`、`data_store.MAX_PAYLOAD_BYTES=64KB`），但无测试 | 边界用例 |
| 10 | 重复添加（大小写/空格/下划线变体）与进度保留的**跨端**场景 | 本地保留有测试；跨设备 stale 覆盖无测试 | 用两份本地库模拟 LWW |
| 11 | `answer.graded` 监听在 disable/reload/卸载后是否消失 | 框架 reload 会 `hooks.clear()`（`registry.py:1370`），但 wordbook 测试只测“注册+能派发” | 补 disable 后 `events.emit_async` 不再进日志的断言 |
| 12 | 页面 host action 端到端（真实 chat 请求带 `plugin_context`） | 只断言 `host_ui_allowed` 为 True，没有验证按钮→chat 请求校验链 | 前端/后端起一条最小链路测试 |
| 13 | 卸载真实清理（本地 + 云端） | 测试只验证钩子执行后的“清理前中间态”（P2-2） | 调真实 `delete_plugin` 或框架清理流程 |
| 14 | 多账号隔离 | 无；框架探针成立，但没有回归保护 | 账号 A/B fixture |

---

## 6. 已排除 / 误报（这些**不是** bug）

1. **“未登录时 4 个工具抛 500”** —— 不成立。实测：
   `添加失败：插件数据需要先登录` / `读取生词本失败：插件数据需要先登录` /
   `记录复习失败：插件数据需要先登录` / `读取统计失败：插件数据需要先登录`，
   全部是 `str`，无异常上抛（`tools.py` 只 catch `AppError`；`api.data` 的 401 是 `AppError`）。
2. **“工具返回值不能 JSON 序列化”** —— 不成立。工具统一返回 `str`；路由实测
   `json.dumps(handler(...), ensure_ascii=False)` 通过（45 词真实库翻页 + 600 词探针）。
3. **“技能 tools 引用了别的插件/写错名字”** —— 不成立。
   `plugin_skills.resolve_tools` 在注册期按本插件 `tools_names` 解析并拒绝未注册名
   （`plugin_skills.py:107-134`）；测试断言解析结果为
   `english_wordbook_add` / `english_wordbook_due|review|stats`（`test:205-228`）。
4. **“页面按钮 action 非法”** —— 不成立。`component=tina.chat`、`method=send`、
   `args.text/context`、host props `compact/title/placeholder/context` 均在
   `pages.py:300-371,514-540` 白名单内；前端 `PluginPage.tsx:101-131` 与
   `PluginLayoutRenderer.tsx:249-287,324-355` 完整支持这些字段；`plugin_context`
   校验链 `chat.py:109-133` + `registry.host_ui_allowed` 对本页返回 True。
5. **“多账号串数据”** —— 不成立（框架层）。实测 `switch_user("probe-a")` 写词 →
   `switch_user("probe-b")` 列表为空 → 切回 A 仍在；`data_store` 按账号库写入，路由/工具
   都取执行时当前账号。注意：产品是“同一进程单活跃账号”设计
   （`core/user_context.py:11-13`），并发双账号不在支持范围。
6. **“naive/aware 时区比较会炸 / 跨端 due_at 解析错”** —— 不成立。`to_iso` 全部
   `astimezone(UTC).isoformat()`；`parse_iso` 支持 `Z`、把 naive 当 UTC、坏值返回 None；
   `due_words` 用 aware `now_utc()` 比较；探针覆盖 `+00:00`/`Z`/naive 均正确。
   跨端真实风险是整卡 LWW 覆盖（框架契约），不是时区。
7. **“ease 会越界/变负”** —— 不成立。夹取 `[1.3, 3.0]` 实测：30 次 easy → 3.0，
   60 次 again → 1.3，60 次 hard 仍 1.3；极端 rating（`perfect`）被拒并给可读错误
   （`test:367-379`）。间隔是固定 10min/1d/3d（不乘 ease），这是文档声明的“最简 SRS”，
   不是 bug。
8. **“重复添加会清空复习进度”** —— 不成立（本地）。`add_word` 保留
   `added_at/ease/due_at/reviews/last_result`（`store.py:180-198`，测试 `test:293-309`）。
   跨设备 stale 覆盖是框架 LWW 的已知边界，不是本地实现 bug。
9. **“meaning 超长会超 64KB/50MB 配额”** —— 不成立。`_clean_meaning` 上限 2000 字符，
   单卡字节上界约 13KB（2000×4B meaning + 1000×4B example + 200×4B phonetic + 字段），
   远小于 `MAX_PAYLOAD_BYTES=64KB`；`data_store.py:44,88-92` 兜底。真正的问题是工具输出
   体积没预算（P3 方向），不是写配额。
10. **“路由分页 cursor 错/漏词”** —— 不成立。实测 45 词 5 页、600 词 3 页（limit=200）
    全量枚举、无重复无遗漏、末页 `next_cursor=None`；`limit` 夹取 1..200 也生效。
    （边界细节：坏 payload 行会被 `words` 过滤但游标仍前进，属于调试接口可接受行为。）
11. **“`登录后跨端同步` 是虚假宣传”** —— 不成立。登录是 zhixu 云端账号登录
    （`frontend/src/features/auth/LoginPage.tsx:13-16`），`current_user_key` 登录后必有值；
    插件写路径 `data_store._schedule_push`（`data_store.py:684-692`）→ `data_sync.push/pull`，
    启动/登录/轮询都会同步（`main.py:273-279`、`api/auth.py:269`）。
12. **“停用/卸载后事件监听还在”** —— 不成立。`registry.reload()` 先
    `hooks.clear()`（`registry.py:1370`）；`detach_plugin` 摘监听 + `api.close()`；
    事件派发门 `event_eligible` 每次检查已加载/未关闭（`registry.py:1199-1210`）。
13. **“prompt 片段超过 200 字”** —— 不成立。`PROMPT_RULE` 实测 143 字符 / 295 字节，
    且不含示例词；测试 `test:231-254` 锁住。
14. **“页面按钮会把非法 plugin_context 塞进 system prompt”** —— 不成立。前端把
    `props.context` 与 `args.context` 合并成 `{plugin_id,page,context}`，后端
    `chat.py:109-133` 校验字段/长度/信任，且 `host_ui_allowed(english_wordbook, wordbook)`
    为 True 才放行。
15. **“工具会被非当前用户/其它插件调用”** —— 没有可落地的越权路径。工具名是
    `<plugin_id>_<fn>`（Tina `Tools(instance_name=plugin_id)` 规则），注册进的是全局
    `registry.tools()`，任何聊天都能被模型调用（这是插件工具的设计），但工具内部
    `api.data` 每次取**执行时**当前账号；不存在“插件 A 直接调插件 B 的函数”这类 API
    （进程内 Python 代码互信是框架前提）。当前产品同一进程只服务一个活跃账号
    （`core/user_context.py:11-13`），所以“非当前用户”在支持的部署形态里不成立；
    唯一残留窗口是事件 handler 的后台线程执行时用户切号（`events.py:240-243` 已知边界），
    而本插件的 handler 只写日志、不写业务数据，不受该窗口影响。
16. **“事件监听碰了业务数据”** —— 不成立。`on_answer_graded`（`__init__.py:220-226`）
    只 `api.log.info` 读 `payload` 的 `question_id/status`，没有 `api.data` 调用；
    测试 `test:514-530` 直接调用与真实 `events.emit_async` 都验证了“只写日志”。
17. **“播种不幂等（重复 reload/重复 install 会重复写）”** —— 在钩子**真的被触发**的前提下
    是幂等的：`seed_words` 先 `all_words(api)` 非空就返回 0（`store.py:339-346`），测试
    `test:448-484` 也覆盖了重复 `run_lifecycle("install")`。问题只在 P1-1：这个钩子在内置
    插件上不会被触发；`reload()` 本身也不会重跑 install，所以不存在“reload 重复播种”。
18. **“页面文案『考考我今天该复习的单词』与 due 语义不符”** —— 不算错。`due` 返回
    `due_at <= now`（含逾期词），对“今天该复习”的语境是**正确**的（逾期词更应该出现）；
    真正名不副实的是统计字段名 `due_today`（见 P2-4）。页面没有展示 stats，因此
    “页面文案 vs due_today/learned_today”目前没有直接的 UI 矛盾，只有 API 字段名问题。

---

## 7. 交付结论

**能不能交付？**

- **按“demo”标准：可以交付。** 加词 / 到期队列 / 三种评分推进 / 统计 / 页面 / 技能 / 提示词 /
  事件订阅 / 路由都真实存在，P0 没有；22 个用例和全量 727 个用例能过。
- **按“官方 reference 插件 + 文档宣称的行为 + 测试验收点”标准：不能按现状交付。**
  两条 P1 是“承诺存在但生产路径不成立/静默丢数据”，且测试没有能力发现它们；继续按
  `docs/plugins/english-wordbook-plugin.md` 教别人照抄会把错误模式复制出去。

**必须修（按顺序）：**

1. **P1-1**：要么实现登录后的懒播种（并把测试改成真实入口），要么删掉播种/卸载演示与文档承诺。
   不能保留“文档说会播种、测试说已覆盖、生产不播种”。
2. **P1-2**：去掉 `all_words` 的 500 总量上限，或把上限前移到写路径明确报错并提供删除能力；
   `stats/due/uninstall` 与 `GET /words` 必须同一口径，并用 501/600 词测试锁住。
3. **P2-3 + P2-2**（口径/误导类，随 P1 一起修）：路由未登录错误结构按真实 HTTP 契约改文档和测试；
  卸载日志改成“卸载后将删除”或真正实现保留。
4. **P2-1** 建议同批修（`record_id` 去掉 `.strip("_")` + 碰撞测试），否则英语重音词场景会静默丢词。
5. P2-4 / P2-5 可与后续迭代一起排，但 P2-5 的“假登录态/无 HTTP 测试”应当在宣布“验收通过”
   之前补上，否则验收结论不可信。

**不需要返工的部分**：页面/技能/提示词的注册与校验、工具名解析、未登录工具降级、
JSON 可序列化、路由分页、时区解析（UTC ISO/naive）、ease 夹取、本地重复添加保留进度、
账号隔离（框架层）——这些本轮验证成立，详见 §6。

---

## 8. 复核命令

```bash
# 插件用例（本轮 22 passed）
cd backend && python -m pytest tests/test_plugin_english_wordbook.py -q -p no:cacheprovider

# 全量回归（本轮 727 passed）
cd backend && python -m pytest tests -q -p no:cacheprovider
```

探针（均为 `python -` 标准输入，临时目录已清理，不落仓库）：

- 启动路径：`_ensure_builtin/status()` 后检查 `hooks.lifecycle_events_for` 与
  `store.seed_words` 记录器 → 钩子已注册、`seed_words` 调用 0 次。
- 600 词：`all_words`=500、`stats.total`=500、`page_words` 全量=600、`due` 不含 `w0550`。
- 归一化：`café`/`cafè`→`caf`，`C++`/`c`→`c`，`İstanbul`→`i_stanbul`。
- 登录态：patch `database.current_user_key` 后 `user_context.current_user_key()` 仍为 None、
  数据落匿名测试库、账号库文件不存在。
- 账号隔离：`switch_user` A/B 读写互不可见。
- 时区：固定 `now_utc` 后，本地日界前后/naive/`Z`/坏 ISO 的 `learned_today` 计数符合本地时区逻辑；
  坏 `due_at` 出现 `due=2` 与 `stats.due_today=1` 的口径不一致。

（本报告只读审计，未修改任何代码；除本文件外没有写仓库文件。）

---

## 9. 第二轮修复状态（2026-12-07 修订后）

> 本轮按 lead 指令只改 `backend/src/plugins/builtin/english_wordbook/`、其测试
> `backend/tests/test_plugin_english_wordbook.py`、以及文档；未改数据层/其它插件。
> `backend/tests/test_plugin_skills_chat.py` 由 lead 在集成阶段改成按 `plugin_id`
> 过滤（见下方“遗留”）。
>
> 复核命令：
> `cd backend && python -m pytest tests/test_plugin_english_wordbook.py -q -p no:cacheprovider`
> → **37 passed**；全量结果见文末。

| 编号 | 状态 | 修复方式 | 锁住它的测试 |
|---|---|---|---|
| P1-1 | ✅ 已修 | 示例词改为**真实入口懒播种**：`store.ensure_seeded()` 在 `english_wordbook_due`/`stats` 工具、`GET /words`、`GET /stats` 首次访问时执行；`api.state["seed"]` 写 `{done, seeded, reason, marked_at}` 保证幂等；未登录吞 401 不打断读路径。`on_install` 保留但只对**外部副本**有意义（且 `first_install=False` 跳过），文档不再宣称“安装时播种”。 | `test_due_entry_lazy_seeds_three_words_once`、`test_stats_entry_lazy_seeds`、`test_words_route_entry_lazy_seeds`、`test_lazy_seed_skips_when_words_exist`、`test_lazy_seed_marker_prevents_reseed_after_clear`、`test_logged_out_entries_do_not_seed_or_raise`、`test_http_authenticated_routes_and_lazy_seeding` |
| P1-2 | ✅ 已修 | 删除 `MAX_LISTED_WORDS=500`；`store.all_words()` 用 `api.data.list` 游标一直翻到空页。`due/stats/懒播种/卸载统计` 全部走同一函数；`GET /words` 仍是 `page_words` 分页（单页 1–200，可翻完全部）。 | `test_full_scan_beyond_500_words`（600 词：`stats.total=600`、`due` 正常、`/words` 分页无重复无遗漏） |
| P2-1 | ✅ 已修 | `record_id = sha1(NFC(word.casefold()))[:16]`；`word` 保留原文展示。不同单词（`café`/`cafè`、`C++`/`c`）不再合并；大小写/NFC 组合形式仍按同一词合并。覆盖添加保留复习进度的语义不变。 | `test_record_id_is_nfc_casefold_hash`、`test_confusable_words_stay_separate`、`test_case_and_nfc_variants_merge_intentionally` |
| P2-2 | ✅ 已修 | 卸载日志改为事实：“N 条词将在清理阶段由宿主删除（不会保留）”；文档同步。测试先跑钩子、再调用真实 `_purge_plugin_local_data`，断言数据确实被清空，并清掉设备级待删标记避免污染其它用例。 | `test_uninstall_log_matches_real_cleanup` |
| P2-3 | ✅ 已修 | 文档/测试口径改为真实契约：未登录 HTTP 401 `{"detail":"未登录"}`；handler 的 `{ok:false,error,code}` 明确标注“仅进程内直接调用可见”。新增 `src.main.app` + 真实鉴权中间件的 HTTP 测试（401 / 登录后 200+懒播种 / `limit=abc`→422 / 分页）。 | `test_http_returns_401_when_logged_out`、`test_http_authenticated_routes_and_lazy_seeding`、`test_route_handler_fallback_is_in_process_only` |
| P2-4 | ✅ 已修 | `learned_today` 改用 **UTC 日界**（与 tracking/analytics 一致）；文档写明 `due_today` 是历史兼容名、实为“所有待复习（含逾期）”。顺带让坏/缺失 `due_at` 在 `due` 与 `stats` 中同口径（均算到期）。 | `test_learned_today_uses_utc_day_boundary`（UTC 昨天 23:30 / 今天 00:10Z / naive / 坏时间戳）、`test_stats_treats_bad_due_at_as_due_like_due_queue` |
| P2-5 | ✅ 已修 | 测试登录态改为真实 `switch_user`（账号库 + 建表），不再 monkeypatch `current_user_key`；补账号库落盘、匿名库无数据、A/B 账号隔离、HTTP 鉴权用例。module 级 `loaded` fixture 只在钩子被清时 reload，避免每个用例重建全局 registry。 | `test_real_user_context_writes_to_account_db`、`test_accounts_are_isolated`、全部需要登录的工具/路由用例已改用 `user` fixture |

**顺带修（审计 §4 里与本轮强相关的 P3）**

- P3-5（部分）：工具输出与统计对坏 `reviews`/`due_at` 做防御式归一化，`due` 与
  `stats` 不再出现“同一条坏数据两个答案”。
- P3-7：`on_install` 检查 `first_install`，升级不补示例词。
- P3-10：页面文案改为“登录后保存并跨端同步；未登录时 Tina 会先提示登录”。

**遗留 / 本轮明确未改**

1. `backend/tests/test_plugin_skills_chat.py` 上一轮因「内置插件全局注入 1 条 chat
   片段 + 2 个技能」而出现 5 个精确断言失败；lead 已在集成阶段把该文件改成按
   `plugin_id` 过滤，本轮全量回归中这 5 个用例已通过（不再计入遗留）。
2. 全量回归仍有 **8 个失败**，全部是环境缺 `pypdf`（`test_mineru_pdf_split.py` 5、
   `test_ocr_resume_and_progress.py` 2、`test_parse_cancel_on_delete.py` 1），
   与本插件改动无关。
3. 审计 §4 其余 P3（事件日志刷屏、页面看不到词表、工具输出 UTC 原始 ISO、长度策略
   不一致、可选字段清空等）未在本轮处理。

**本轮复核结果**：`tests/test_plugin_english_wordbook.py` **37 passed**；
`pytest tests -q -p no:cacheprovider` → **734 passed, 8 failed（均为缺 pypdf 环境失败）,
181.06s**。

---

## 10. 闭环复核结论（第二轮 §9 修复项，2026-12-07）

> （lead 要求的“§9 复核结论”：报告原 §8 之后已由修复方追加 §9“第二轮修复状态”，
> 所以本节编号用 §10；内容就是对 §9 修复项的闭环复核。）
>
> 复核范围：只核对 §9 列出的 **P1-1 / P1-2 / P2-1 / P2-2 / P2-3 / P2-4 / P2-5** 是否真关闭，
> 以及修复是否引入新的 P0/P1；不改代码，不重审 §9 明确遗留的 P3。
>
> 本机实测：
> - `tests/test_plugin_english_wordbook.py` → **37 passed**（25.34s）
> - `tests` 全量 → **742 passed**（182.76s）；本机 `pypdf 6.16.1` 可用，lead 报告的
>   “8 failed（缺 pypdf）”在本机环境**未复现**，属环境差异，与本插件无关。
> - 独立探针：临时 `ZHISHI_CONFIG` + 临时 SQLite，真实 `switch_user` 账号库；
>   **入口全部走工具/路由（P1-1 没有调用 `run_lifecycle`）**，P1-1 另用 4 个独立新账号
>   分别以 `GET /words`、`GET /stats`、`due` 工具、`stats` 工具作为“首次访问入口”验证。

### 10.1 结论表

| 项 | 状态 | 独立证据（本轮） |
|---|---|---|
| P1-1 懒播种 | ✅ **关闭** | 4 个新账号的首个真实入口都播种 3 词；第二次不重复；清空后 `stats=0` 且不复活（marker `seeded=3` 保留）；未登录 4 个入口都返回可读登录错误、匿名库写入 0 条 |
| P1-2 >500 截断 | ✅ **关闭** | 600 词：`stats={total:600,due_today:600,learned_today:600}`、`due` 能返回最早的 `w0550`、`GET /words` 分页 600 条无重复无遗漏 |
| P2-1 hash record_id | ✅ **关闭（仅新数据）** | `café`/`cafè`、`C++`/`c` 不再合并；NFC 组合与大小写仍合并；**旧 key 数据兼容性问题见 10.3 N1（条件性 P1）** |
| P2-2 卸载日志 | ✅ **关闭** | 日志改为“将在清理阶段由宿主删除（不会保留）”（`__init__.py:206`）；`test_uninstall_log_matches_real_cleanup`（测试文件 `:726-746`）验证调用真实 `_purge_plugin_local_data` 后数据为空 |
| P2-3 路由未登录契约 | ✅ **关闭** | 文档/测试改为 HTTP 401 `{"detail":"未登录"}`（`docs/plugins/english-wordbook-plugin.md:293-303`）；HTTP 用例 `test_http_returns_401_when_logged_out` / `test_http_authenticated_routes_and_lazy_seeding`（测试文件 `:673-706`）通过；handler fallback 明确标注仅进程内 |
| P2-4 UTC 日界 | ✅ **关闭** | 固定 UTC 时钟探针：UTC 昨天 23:30 不计入、今天 00:10Z/00:20 naive 计入，`learned_today=2`；测试 `:578-612` 通过；`due_today` 历史命名已文档说明 |
| P2-5 真实登录态 | ✅ **关闭** | 测试改为真实 `switch_user`（`user` fixture `:79-91`）；`test_real_user_context_writes_to_account_db`/`test_accounts_are_isolated`（`:618-643`）通过；独立账号 A/B 探针隔离成立 |
| **新 N1（条件性 P1）** | ⚠️ **未阻塞本环境，发布前需确认** | 旧 key 记录仍被 `/words`、`due`、`stats` 读到，但 `review` 失败、`add` 产生重复卡；若存在任何旧版数据即升级为 P1，见 10.3 |
| **新 N2~N4（P3）** | ⚠️ 建议顺手修 | casefold 合并 ß/ss；懒播种中途失败会残留部分示例词；文档“旧记录不会被读到”表述错误，见 10.3 |

### 10.2 逐项复核证据

**P1-1（真实入口，未调 run_lifecycle）**：

```
fresh rows: 0 state: None
stats#1: 生词本共 3 个词，待复习 2 个，今天新学 3 个。
rows after stats#1: 3 ['abandon', 'benefit', 'curious']
marker: {'done': True, 'seeded': 3, 'reason': 'empty_wordbook', ...}
stats#2: 生词本共 3 个词，待复习 2 个，今天新学 3 个。   # 不重复播
rows after stats#2: 3
GET /words entry: 3
GET /stats entry: 3
# 清空：
live rows after delete: 0
stats after clear: 生词本共 0 个词，待复习 0 个，今天新学 0 个。
live rows after clear+stats: 0    marker: {'done': True, 'seeded': 3, ...}
# 未登录：
due -> 读取生词本失败：插件数据需要先登录
stats -> 读取统计失败：插件数据需要先登录
GET /words -> {'ok': False, 'error': '插件数据需要先登录', 'code': 'PLUGIN_DATA_NOT_LOGGED_IN'}
GET /stats -> {'ok': False, 'error': '插件数据需要先登录', 'code': 'PLUGIN_DATA_NOT_LOGGED_IN'}
anonymous DB plugin rows: 0
```

另外 4 个独立新账号分别把 `GET /words` / `GET /stats` / `due` / `stats` 作为**首个**入口：

```
[GET /words first] rows before=0 => 3 rows after=3, marker seeded=3; second stats=3; after clear=0
[GET /stats first] rows before=0 => 3 rows after=3, marker seeded=3; second stats=3; after clear=0
[due tool first]   rows before=0 => 待复习 2 个词, rows after=3; second stats=3; after clear=0
[stats tool first] rows before=0 => 共 3 个词, rows after=3; second stats=3; after clear=0
```

**P1-2（600 词）**：

```
stats: {'total': 600, 'due_today': 600, 'learned_today': 600}
due contains w0550 (earliest due): True | 待复习 50 个词：
GET /words total: 600 unique: 600 has w0550: True
```

**P2-1（新数据）**：

```
café==NFC: True | café!=cafè: True | C++!=c: True
```

**P2-4（UTC 日界）**：固定 `now_utc = 2026-12-07T00:35Z`（本机 TZ=Asia/Shanghai），三张卡：

```
added_at="2026-12-06T23:30:00+00:00"  # UTC 昨天、本地 12-07 07:30
added_at="2026-12-07T00:10:00Z"       # UTC 今天
added_at="2026-12-07T00:20:00"        # naive 按 UTC
stats: {'total': 3, 'due_today': 3, 'learned_today': 2}
```

**P2-5（真实账号）**：测试 `test_real_user_context_writes_to_account_db` 断言
`config.user_dir(user)/zhishi.db` 存在、账号库有记录、匿名 engine 0 条；
`test_accounts_are_isolated` A/B 互不可见。两者本轮均通过。

### 10.3 修复引入的新问题（必须知道的残余项）

#### N1（条件性 P1）：hash record_id 没有旧 key 兼容/迁移 —— 旧数据“看得见、考不了、add 会重复”

**位置**

- `backend/src/plugins/builtin/english_wordbook/store.py:125-133`（`record_id_for` 直接
  hash）、`:236-252`（`add_word` 只按 hash key `get`）、`:345-350`（`review_word` 只按
  hash key `get`）；`all_words`（`:255-279`）仍会把**所有** record 读出来。
- 文档自述：`docs/plugins/english-wordbook-plugin.md:128-129`（“旧版本写下的记录不会被新版本读到”）、
  `:364-365`（“没有旧数据迁移”）。

**独立复现**（旧版 key=`abandon` 的 payload；新版本入口）

```
rows before: [('abandon', 'abandon', '放弃（旧版本数据）')]
stats (lazy seed entry): 生词本共 1 个词，待复习 1 个，今天新学 1 个。
marker: {'done': True, 'seeded': 0, 'reason': 'existing_words', ...}   # 旧数据让懒播种跳过
review legacy word: 记录复习失败：生词本里没有「abandon」，先用 english_wordbook_add 把它加进来。
add legacy word -> 已加入生词本：abandon
rows after add: [('abandon', 'abandon', '放弃（旧版本数据）'),
                 ('f930859e30994950', 'abandon', '放弃（新）')]
due text abandon occurrences: 2
stats after add: 生词本共 2 个词，待复习 2 个，今天新学 2 个。
```

**影响**

1. 旧卡会出现在 `due`/`stats`/`GET /words` 里（说明文档“不会被读到”是错的），但
   `english_wordbook_review` 找不到它 → “背单词”技能对所有旧词都会失败；
2. 用户/模型被错误提示去 `add`，`add` 会创建 hash key 的**重复卡**，旧卡没有删除工具，
   重复永久存在、统计虚增、同步后两端都变成两条；
3. `ensure_seeded` 因词本非空写 `existing_words` 标记，不会补示例词，也不会自愈。

**前提判断**：本插件文档声明“尚未发布、无迁移需求”；本机 `data/zhishi.db` 只读查询
`plugin_data` 中 `english_wordbook` 行数为 **0**（`select plugin_id,count(*) from plugin_data
group by plugin_id` 为空），所以当前开发环境没有旧数据。**如果这个前提成立**（无任何预发布/
QA/dogfood/旧版本安装或云端旧数据），本次交付不阻塞；**只要存在旧 key 数据，或未来做
混合版本发布，这就是 P1**。

**建议**（发布前二选一）：

- 发布范围明确“插件从未发布、旧数据不存在”，并在 release notes 写清 record_id 变更为
  hash、无迁移；或
- 加旧 key 回退/迁移：`normalize_word` 同时算出旧 key（`[^a-z0-9_.:-]+ → _`、
  `strip("_")[:64]`），`get_word`/`review_word`/`add_word` 先查 hash key、未命中再查旧 key，
  命中后**写回 hash key 并删除旧 key**（或标记迁移）；`all_words` 可顺便做一次性迁移。
  测试补“旧 key 记录 → review 成功且只剩 hash 记录、add 不重复”。

#### N2（P3）：`casefold` 比“大小写/NFC 合并”更强，会合并 ß/ss 等不同写法

**位置**：`store.py:132-133`。**实测**：

```
record_id_for("Straße") == record_id_for("Strasse")  -> True
record_id_for("ẞ") == record_id_for("SS")            -> True
```

文档只声明“大小写 / NFC 组合形式合并”，没提 casefold 的 ß→ss 展开。德语场景
`Straße`/`Strasse` 通常视为同词，可接受；如果要严格“只忽略大小写”，应改 `.lower()`
并在文档写明。建议至少在 §11 已知边界补一句。

#### N3（P3）：懒播种中途失败会留下“半套示例词”且不再补

**位置**：`store.py:425-469`（先逐条写词，最后写 marker；中途异常向外抛，下个入口看到
`existing_words` 就永久只写 `seeded=0`）。**实测**（模拟第 2 条写失败）：

```
first ensure_seeded raised: RuntimeError simulated DB failure
after failure: words = 1 marker = None
second ensure_seeded added: 0 => marker: {'done': True, 'seeded': 0, 'reason': 'existing_words', ...}
final words: ['abandon']
```

只在首次播种时遇到数据库/配额/状态写入的瞬时错误时出现；影响是示例词只播 1~2 个，
不会重复也不丢用户数据，P3。建议：播种前写 marker（状态 `seeding`/`seed_version`），
或按 `SAMPLE_WORDS` 逐词判断存在性补播；测试补“第 2 条失败后重试能补齐”。

#### N4（P3，文档）：`english-wordbook-plugin.md:128-129` 的表述与实现不符

原文“旧版本写下的记录**不会被新版本读到**”是错的：`all_words` 按 payload 里的 `word`
读出来，旧记录仍会出现在 `/words`、`due`、`stats`（只是 hash 寻址失败）。这会让排障者
误判“旧数据等于不存在”。建议改成：

> 旧 key 记录仍会被列表/统计读到（payload 含 word），但按词 review/add 会失效并产生重复；
> 旧数据需要按旧 key 读、新 key 写回迁移，或视为不可用。

（§11 `:364-365` 只写了“没有迁移”，同样建议补“会可见但不可寻址”的半失效状态。）

### 10.4 交付结论（本轮闭环）

- **原 P1-1、P1-2 均已真实关闭**（独立入口/600 词探针），原 P2-1（新数据）、P2-2、P2-3、
  P2-4、P2-5 均已关闭；**未发现新的 P0**。
- **能否作为官方 reference 交付：可以交付**——前提是确认“插件尚未发布、不存在旧 key
  数据”（本轮证据：文档声明 + 本机 `data/zhishi.db` 的 `plugin_data` 无
  `english_wordbook` 行）。在此前提下，懒播种、全量统计、hash record_id、卸载日志、
  HTTP 401、UTC 日界、真实账号库测试都成立，37 个插件用例 + 742 个全量用例通过。
- **发布前必须做的一件确认**：把 N1 的前提写进 release notes 并留一条迁移/回退方案；
  如果实际有任何旧数据，N1 是 P1，**不能直接交付**。
- 建议顺手修 N2/N4（文档一句 + 若不需要 ß/ss 合并则把 `.casefold()` 改 `.lower()`）；
  N3 可在后续迭代处理。



---

## 11. 第三轮闭环复核修复（N1/N2/N3/N4，2026-12-07）

> 闭环复核结论：原 P1/P2 全关闭，可作为 reference 交付；本轮只修 1 条条件性 P1 +
> 2 条 P3 + 1 条文档边界（仍用 task-5 范围）。未 git、未启停服务。

| 编号 | 状态 | 修复方式 | 锁住它的测试 |
|---|---|---|---|
| N1（条件 P1） | ✅ 已修（兼容迁移） | `store` 新增 `legacy_record_id_for()` / `find_legacy_record()` / `_load_for_mutation()`：hash key 未命中时先按旧 key 快速查、再按 `payload["word"]`（NFC+casefold）全量扫描兜底；`review` / `add` / `get_word` 命中旧记录后**迁移写回 hash key、删旧 key**（幂等，保留 `added_at/ease/due_at/reviews/last_result`），并写一条插件日志「迁移旧记录」。旧记录在迁移前在 `/words`/due/stats 里仍可见。 | `test_review_migrates_legacy_record_id`、`test_add_migrates_legacy_record_id`（手工造旧 key 记录 → review/add 后只剩一条 hash 记录） |
| N3（P3） | ✅ 已修 | 懒播种改为两阶段标记：写入前先 `api.state["seed"] = {done: false, seeding: true}`，**逐词补播全部成功后**才写 `done`；下次入口看到 `seeding=True` 时按 `only_missing` 补齐缺少的示例词（不覆盖已有词）。中途失败不会再留下「半套数据 + existing_words 永久不补」的死状态。 | `test_lazy_seed_retries_after_partial_failure`（monkeypatch `_PluginDataAPI.set` 在第二词抛错：第一次只有 1 词 + `seeding=True`；第二次补齐 3 词并写 `done`） |
| N4（文档） | ✅ 已修 | `docs/plugins/english-wordbook-plugin.md` §3 升级说明改为「旧记录仍可见，但 hash key 查不到；`review`/`add`/`get_word` 会按旧 key/word 字段找回并迁移（保留进度、删旧 key、幂等）」；§11 同步更新。 | 文档；对应代码测试见 N1 |
| N2（可选文档） | ✅ 已补边界说明 | 文档 §11 写明 casefold 的已知边界：`Straße`/`Strasse`（ß→ss）、土耳其语 `İ` 会被视为同一个词；当前按「跨端/大小写稳定优先」，要按语言精确区分需把 locale 纳入 record_id 规则（不改行为）。 | 文档 |

**复核结果**：

- `cd backend && python -m pytest tests/test_plugin_english_wordbook.py -q -p no:cacheprovider`
  → **40 passed**（新增 N1 ×2、N3 ×1 用例）。
- `cd backend && python -m pytest tests -q -p no:cacheprovider`（全量）→
  **737 passed, 8 failed, 181.88s**；8 个失败仍全部是环境缺 `pypdf`
  （`test_mineru_pdf_split.py` 5、`test_ocr_resume_and_progress.py` 2、
  `test_parse_cancel_on_delete.py` 1），与本插件无关。
- 原 §9 的 8 个环境失败说明继续有效；`test_plugin_skills_chat.py` 的全局断言已由
  lead 集成阶段按 `plugin_id` 过滤，本轮全量通过。
