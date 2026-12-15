# P4-F10（生命周期钩子 + 业务事件）对抗式审计

> 审计对象（工作区未提交改动）：`backend/src/plugins/{events,hooks,api,registry}.py`、
> `backend/src/api/system.py`、四个事件发射点 `backend/src/services/{kb,quiz,study_plan,task}.py`
> 与 `backend/src/api/quiz.py`、示例插件 `backend/tests_plugins/event-demo/`、三份测试文件、
> 以及 `docs/plugin-{developer-guide,extension-design,implementation-plan}.md` 中 F10 相关章节。
>
> 基线：`git HEAD = 6961a86`（P4 F9/F11 提交），F10 全部是工作区改动。
>
> 审计方式：**只读代码 + 只读测试 + 一次性探针**。探针全部走 `python -` 标准输入，用
> `$env:TEMP` 下的临时 config/storage/db，不落仓库文件、不碰真实 `storage/`、不切库。
> 除本文件外**没有改任何文件，也没有做任何 git 操作**。
>
> 实测：
> - `pytest tests/test_plugin_lifecycle.py tests/test_plugin_events.py tests/test_plugin_event_demo.py -q` → **45 passed**
> - `pytest tests -q -k plugin` → **439 passed, 242 deselected**
> - 4 个探针（payload 篡改、close 后写盘、卸载清理后写盘、卸载台账残留）见正文证据块。
>
> 结论：**功能可演示，但按 F10 文档承诺不能交付。** 4 条 P1 全部是"承诺与真实行为不一致"：
> 卸载时的 teardown 窗口让"卸载后不再派发/数据已删除"不成立；市场安装路径根本不跑 `install`
> 钩子；`question.presented` 被一堆只读/轮询接口当"序列化副产品"狂发；卸载不清安装台账，
> 使"未签名插件必须显式安装才能加载"的信任门在卸载后失效。

---

## 1. 结论摘要

| 级别 | 编号 | 一句话 | 位置 |
|---|---|---|---|
| **P0** | — | 未发现（没有直接的越权读用户数据/不可恢复数据破坏链路；P1-4 是加载门禁绕过，但需先能写本地 storage） | — |
| **P1** | F10-1 | **卸载 teardown 窗口**：`uninstall` 钩子跑完到 `reload()` 之间，插件仍在 `_apis`、监听未摘、`api` 未 close；事件继续派发，清理后 handler 还能重建 `data_dir` 并写文件，回执却报"数据均已删除" | `api/system.py:1029-1076`、`registry.py:1198-1207`、`plugins/api.py:216-238,761-779`、`hooks.py:275-317` |
| **P1** | F10-2 | **市场安装不触发 `install` 钩子**：`install_from_market` reload 后直接返回，无 `run_lifecycle`、回执无 `lifecycle`；且不清卸载后的 purge 标记（重装后数据可能被旧标记再删一次） | `api/system.py:356-394`、前端 `PluginMarketPage.tsx:53-68`、`api.ts:1563-1573` |
| **P1** | F10-3 | **`question.presented` 语义崩了**：`_session_out`/`plan_out` 在 GET 会话、续刷列表、交卷、计划列表/轮询里被当序列化函数调用，一次 `GET /quiz/active-sessions` 可发 20 条"没展示给用户"的题；完成会话还会再发 | `services/quiz.py:850,905-930,753-779`、`services/study_plan.py:1994-2041,2056-2101,2291`、`api/quiz.py:41,86-124`、`api/learning.py:122-163` |
| **P1** | F10-4 | **卸载不清理安装台账**：`_purge_plugin_local_data` 先删掉整个 `<storage>/plugins/<id>`（含代码），随后 `external.uninstall` 永远 404，`_forget_install` 不执行；`.trust.json` 残留 → 手工丢同名目录即被 `trust_of` 判 `verified` 加载（绕过"未签名须显式安装/allow_unsigned"） | `api/system.py:1034,956-976`、`external.py:99-106,1182-1184,1202`、`system.py:1041-1053` |
| P2 | F10-5 | 插件未加载（停用后卸载 / 装载失败 / 被信任门拦截）时生命周期钩子静默跳过，回执 `ok=true`、message 不提；`on_install` 可能永远不跑 | `registry.py:1282-1285`、`api/system.py:644-656,759-769,1029-1062` |
| P2 | F10-6 | 业务事件 payload 在监听者之间**共享同一个 dict**，一个插件改写/删字段会污染后面所有插件；文档却写"插件不能改" | `hooks.py:448-477`、`events.py:209-237`、`docs/plugin-developer-guide.md:187` |
| P2 | F10-7 | 事件在 DB commit **之前**发：`task.completed` 三个调用点、`grade_all` 循环内 emit；失败回滚/重试 → 幽灵事件与重复事件，`task.completed` 幂等不成立（并发 `evaluate` 也无 CAS） | `services/task.py:1392-1416,944-945,1483-1486,1518-1520`、`services/quiz.py:1332-1371` |
| P2 | F10-8 | 线程/隔离/上限全缺：每个 handler 一条新线程 + join 5s（超时不杀），2-worker 池串行 join → 一个卡死插件把全局事件吞吐压到 ≤2/5s 并触发 256 积压丢弃；连续事件线性泄漏线程；handler/钩子数量无上限 | `hooks.py:275-317,428-477,114-124` |
| P2 | F10-9 | `document.imported` 覆盖不全且时序不对：直接上传 md/txt/docx/csv/json/html/图片/md.zip **完全不发**；`ingest_md_text` 在分段/`completed` commit **之前**发；重新解析会以同一 `document_id` 再发且无 `reparsed` 标记 | `services/kb.py:632-633,1064-1083,1173-1199,1249-1333,1201-1247`、`api/kb.py:68-94` |
| P2 | F10-10 | 隐私与可用性：`answer.graded` 把原始 `user_answer`/`correct_answer` 发给所有 events 插件（含 explicit/allow_unsigned），无文档提示；长中文答案截断到 4096 字符后仍可能 >8KB → 整条 graded 事件被丢（长答题恰好收不到） | `events.py:50-53,72-81,172-186`、`api/quiz.py:152-158`、`services/quiz.py:1348-1354` |
| P2 | F10-11 | 异步 handler 与"当前账号"解耦：`api.data`/`api.state`/`api.data_dir` 在执行时才取 `current_user_key()`；事件排队期间 A→B 切号，A 的事件会写进 B 的 state/data | `plugins/api.py:216-238,761-779`、`core/database.py`（`current_user_key`）、`docs/plugin-developer-guide.md` §6.1 |
| P2 | F10-12 | `install` 钩子在 `async def install_plugin` 里同步 join（每钩子 ≤5s、数量无上限）→ 阻塞事件循环；且插件在 install 钩子跑之前已 reload 并可对外服务（路由/事件已注册） | `api/system.py:660,740,759-767` |
| P2 | F10-13 | 前端把"如实回执"丢掉了：卸载/启停/安装 toast 固定成功，不看 `lifecycle.ok/skipped`、不看 `data_cleanup.cloud`；`uninstallPlugin` 的 TS 类型（顶层 `message`）与后端实际响应结构不符 | `PluginsPage.tsx:178-182,202-215`、`PluginMarketPage.tsx:53-81`、`api.ts:1608-1613,1841-1877` |
| P2 | F10-14 | 文档承诺的 `enabled` 上下文字段**从未提供**（插件按文档写 `ctx["enabled"]` 必 KeyError）；`ctx` 号称只读却可变且在同插件多钩子间共享 | `plugins/api.py:351-357`、`docs/plugin-developer-guide.md:412` vs `registry.py:1209-1250`、`api/system.py:644-655` |
| P3 | F10-15~27 | registry errors 被 reload 清掉 / 回执 errors 快照早于钩子；reload 不 `api.close()`；`upgraded` 语义失真 + `.bak` 不清理；enable 触发面与文档不符；无优雅退出 drain；统计不暴露；`_MAX_PENDING` check-then-submit 竞态；事件跨 reload/重装投递；未知事件让整包加载失败；非 404 卸载异常路径留半卸载状态；hot-path 先 normalize 再查监听者；升级不跑旧版收尾钩子 | 见 §4 |

**交付判断**：
- 如果"交付"= 装个 event-demo 演示 install/uninstall 写文件 + 收 `document.imported`：**可以**。
- 如果"交付"= F10 对照文档成立（卸载不再派发、数据清理完整、安装钩子在真实安装路径生效、`question.presented` 是"展示"）：**不可以交付**。
  必须修 **F10-1 / F10-2 / F10-3 / F10-4**；建议本轮一并修 **F10-5 / F10-6 / F10-7 / F10-8**（数据正确性与资源边界）。

---

## 2. P1 详情（必须修）

### F10-1 卸载 teardown 窗口：清理之后插件还能收事件、写 `data_dir`，回执却报"均已删除"

**触发条件**：卸载一个**当前已加载**的外部插件（`DELETE /api/v1/system/plugins/{id}`）。
顺序是：

1. `plugin_registry.run_lifecycle(id, "uninstall")`（`api/system.py:1029`）——最多 5s×钩子数；
2. `external.unload_plugin_modules(id)`（`:1032`）——**只清 `sys.modules`，既不摘 `_apis` 也不清监听、不 close api**；
3. `_purge_plugin_local_data(id)`（`:1034`）——含云端 `DELETE`、多账号库遍历、删所有用户/设备 `plugins/<id>`（`:956-976`）；网络慢时窗口可达数秒~数十秒；
4. `external.uninstall`（`:1042`）；5. 最后 `plugin_registry.reload()`（`:1076`）才真正 `hooks.unregister_plugin` 并把 `_apis` 换空（`registry.py:1322-1331`）。

而事件派发门 `event_eligible` **只看 `_apis` + `api.closed` + 权限**（`registry.py:1198-1207`），
`delete_plugin` 在整个 2~5 步里既没 pop `_apis` 也没 `api.close()`。所以窗口内任何
`events.emit_async`（后台解析完成、判题、计划/会话序列化、任务完成）都会照常投递给正在被卸载的插件；
`hooks.unregister_plugin` 也没调用，监听表还是完整的。另外 `_run_single_handler` 的超时线程
（`hooks.py:300-310`，daemon）在 `run_lifecycle` 返回后**继续跑**，同样能写盘。

**实测（探针，临时目录，不动仓库）**：

```
event_eligible after emit: True
purge cloud: pending | plugin dir exists after purge: False
wait_pending: True
after late hook -> plugin dir exists: True | data dir exists: True | late file: True
```

即：`_purge_plugin_local_data` 已经把 `<storage>/plugins/demo`（含 `data/`）删干净，
一个"清理期间还在跑"的事件 handler 调 `api.data_dir` 后**重新建出目录并写文件**，
而 `api.data_dir` 对 `closed` 完全不设防（`plugins/api.py:216-238`；探针另测 `api.close()` 后
`data_dir` 仍返回新建目录、`state.set` 仍可写，`:761-779`）。

**影响**：

- 卸载回执的 `data_cleanup.message` 可能是"本地与云端数据均已删除"（`system.py:986-1002`），
  但实际留下插件复建的 `data/`、`state.json`——**回执不诚实**；下次安装同名插件时这些残留会被继承
  （`data_kept` 语义也不对）。
- 云端删除（`delete_plugin_data_remote`）与插件写外部系统并发，两边对"已卸载"的认知不一致。
- 超时卸载钩子线程同理：5s 后清理继续，钩子线程晚到的写入落在清理之后（F10 文档自己说线程杀不掉）。

**建议修法（最小闭环）**：

1. 新增 `registry.detach_plugin(plugin_id)`：`hooks.unregister_plugin(id)` + `self._apis.pop(id, None)`
   + `api.close()`；`delete_plugin` 在 `run_lifecycle` 返回后**立刻**调用（早于 unload/purge）。
2. 给 `PluginAPI` 加"已卸载/已关闭"状态，`data_dir`/`state.set`/`data.set` 在 closed 后抛
   `PLUGIN_DETACHED`（现在 `data_dir` 完全不看 `closed`，见探针）；`event_eligible` 自然变 false。
3. purge 前 `hooks.wait_pending(timeout≈1s)` 是一次性尽力等待；purge 之后 reload 之后各做一次
   best-effort 目录清扫（把"清理后又被创建"的目录扫掉）。
4. 文档写明：卸载钩子 5s 超时后线程仍在跑，宿主无法强杀；**不要在卸载钩子里做异步收尾**。
5. 补集成测试：加载插件 → 事件 handler 阻塞在 `Event.wait()` → 调 `delete_plugin` 期间放行 →
   断言最后插件目录不存在（当前测试只 mock 顺序，不测并发写回）。

---

### F10-2 市场安装路径不跑 `install` 钩子，也不清卸载标记

**触发条件**：从「插件市场」页安装（`PluginMarketPage.tsx:56` → `POST /system/plugins/market/install`）。
`install_from_market`（`api/system.py:356-394`）流程 = `external.install_from_zip` → `plugin_registry.reload()`
→ 读 status → 返回；**没有** `run_lifecycle(install)`，返回体**没有** `lifecycle` 字段，也没有
`data_store.clear_plugin_purge` / `clear_device_plugin_uninstalled`。

对比 `install_plugin`（`:726-738` 清标记、`:759-767` 跑钩子、`:774` 回 lifecycle）——同一个安装语义
在两条入口不一致。而市场页是"应用内插件市场（检索 + 一键下载安装）"的主路径，本地 zip 只是辅助入口。

**影响**：

- 插件作者写的 `on_install`（首装初始化、升级迁移、注册外部账号）在**主安装路径上永远不执行**；
  event-demo 这类插件从市场装完不会有任何 install 记录。
- 卸载过的插件（云端 purge 已排队 + 设备级待删标记）再从市场重装：标记没清，
  下次登录 `sync_now` / `process_pending_plugin_purges` 会把**新装插件的数据再删一遍**
  （`data_store.clear_plugin_purge` 的注释就是为这个场景，`system.py:726-738`）。这是数据丢失级后果，
  只是它属于既有清理路径的问题；F10 只在「本地安装」入口清了标记，市场入口没清，差异被放大。

**建议修法**：抽 `_finish_install(result) -> (status, lifecycle)`：
清 purge 标记 → reload → 读状态 → `run_lifecycle(install, {first_install, upgraded, source})` →
回 receipt；`install_plugin` 与 `install_from_market` 共用；前端两处安装回执都按 `lifecycle` 展示。

---

### F10-3 `question.presented`：把"序列化会话/计划"当"展示"，只读/轮询接口批量误发

**触发条件**：任何走到 `_session_out`（`services/quiz.py:850`）或 `plan_out`（`services/study_plan.py:2056`）
的读路径。`_session_out` 在末尾对 `progress_index` 指向的题发 `question.presented`（`quiz.py:905-930`），
而它被这些接口调用：

- `POST /quiz/sessions` 创建会话（`api/quiz.py:41`）；
- `GET /quiz/sessions/{id}`（`:93-96`）、`POST .../progress`（`:107-116`，每次记进度）、
  `POST .../complete`（`:86-90`）、`GET .../recent/by-document/{doc}`（`:119-124`）；
- **`GET /quiz/active-sessions`（续刷列表）**：`list_unfinished_sessions` 对每个未完成会话调
  `_session_out`（`services/quiz.py:753-779`）→ 一次列表最多 20 条事件，用户根本没打开这些会话；
- 学习训练：`_training_out`（`api/learning.py:122-123`）、`resume_session`（`:163`）。

`plan_out` 同理：计划详情每次加载都发（`study_plan.py:2098`），`list_plans` 每个计划发一条（`:2291`），
前端计划页轮询 = 同一道题反复"presented"。

**影响**：

- 事件语义从"一道题被下发/展示给用户"退化成"会话/计划被序列化"。消费者按 `question_id` 去重也救不了
  "用户从未看到"这一类假数据；按会话统计"本次刷了多少题/看了哪些题"会被续刷列表和交卷请求污染。
- 事件量被读路径放大（一次 GET 20 条，轮询持续发），配合 F10-8 的 2-worker/5s 串行池更容易触发积压丢弃。
- 文档（`guide:212`）只写了"刷新刷题页会重发"，没有写列表/轮询/交卷也会发——连作者自己给的幂等提示都不够。

**建议修法**：

1. 只在**真正的展示转换点**发：`create_session` 成功、`resume`/`get_session`（用户真的打开）、
   `progress_index` 真正前进（对比旧值）、计划关卡队列出题（`_question_payload` 被显式"发题"调用处，
   而不是 `plan_out` 序列化）。
2. payload 加 `trigger`（`session_open|progress_advance|plan_level|list_preview`）或 `presented_at`，
   让消费者能只处理真展示；`source` 现在只有 `quiz_session/study_plan`，不够。
3. 续刷列表/计划列表这类只读接口**不发**（或改发 `session.previewed` 独立事件）。
4. 文档同步：写清哪些入口会发、哪些不会。

---

### F10-4 卸载不清理安装台账：`verified/explicit` 信任在卸载后仍可被"手工丢目录"复用

**触发条件**：走 `DELETE /system/plugins/{id}` 正常卸载一个外部插件。
顺序：`_purge_plugin_local_data`（`api/system.py:1034`）的 roots 包含 `Path(config.device_storage_dir)`
（`:964`），target = `<device_storage>/plugins/<id>`（`:966`）——而这**就是外部插件的安装目录**
（`external.plugins_root()/plugin_id`，`external.py:99-106`）。所以 purge 在 `external.uninstall`
之前就把整个安装目录（代码 + `plugin.json` + `data/`）删了。随后 `external.uninstall` 开头
`if not target.is_dir(): raise AppError(..., 404)`（`external.py:1182-1184`），`delete_plugin` 把 404
当"幂等卸载"吞掉（`system.py:1041-1053`）——于是 `_forget_install(plugin_id)`（`external.py:1202`，
全仓库唯一调用点）**永远不会执行**。`<storage>/plugins/.trust.json` 里的安装记录（`verified/explicit`
及原 sha256）残留。

**实测（探针）**：

```
before: dir? True ledger? True
cleanup cloud: pending errors: []
after: dir? False ledger? True bak? False
trust_of hand-dropped dir -> (True, 'verified')
```

即卸载后 `.trust.json` 仍有 `demo`；把同名目录（新写的 `main.py` + 缩小版 `plugin.json`）手工丢回
`<storage>/plugins/demo`，`trust_of` 直接返回 `(True, "verified")`，**不会**重新校验 sha256、
也不需要走安装接口。下一次 reload/重启 `iter_external` 会扫到并加载它。

**影响**：绕过"未签名/无校验记录插件必须 allow_unsigned 或经安装接口显式安装"的加载门禁
（`external.py:786-809`、`registry.py:334-347`）。凡是能往 `storage/plugins` 写目录的本机进程/用户，
都能在"该插件曾装过"的设备上让后端加载任意同名代码，并带 `verified` 展示。这属于**加载门禁**层面
的信任绕过；虽然插件本身是进程内完全信任（无沙箱），但"门禁"正是设计里唯一的加载防线。

**归因**：清理顺序是 P1-3 遗留（本轮没改顺序），但本轮 `delete_plugin` 被修改、F10 回执又声称
"本地与云端数据均已删除"，且 P1 审查要求"卸载清理完整"，建议本轮一并修。

**建议修法**：`external.py` 暴露 `forget_install(plugin_id)`（包装 `_forget_install`），
`delete_plugin` 在 finally（或 purge 成功后、reload 前）显式调用；或用 `external.uninstall` 先删代码、
再 purge 数据（它本就会保留 `data/` 交给后面清）。补测试：`delete_plugin` 后断言 `.trust.json` 无该 id、
手工重放同名目录 `trust_of == (False, ...)`（allow_unsigned=false 时）。

---

## 3. P2 详情（建议本轮修；至少 F10-5/6/7/8）

### F10-5 未加载插件的生命周期钩子"静默跳过 = 成功"

**触发**：`run_lifecycle` 在 `_apis` 找不到 api（插件停用 / 安装后加载失败 / 依赖缺失 / 被信任门拦截 /
builtin 已关）时返回 `{ok: True, ran: 0, skipped: True, error: "插件未加载..."}`（`registry.py:1282-1285`）。
三个调用方只把 `failed/timed_out` 写进 message（`system.py:768-769,1058-1062`；`patch` 只在回执里附带
lifecycle），于是：

- **停用后再卸载**（很常见的用户操作顺序）：插件代码已从内存摘掉，`on_uninstall` 永远不会跑；
  回执 message 仍是"已卸载"、`lifecycle.ok == true`，`skipped` 不在 message 里。插件如果靠
  `on_uninstall` 撤销外部账号/清理服务端资源，就被静默跳过。
- **install 时加载失败/被拦截**：`on_install` 不执行；之后依赖修好、`reload` 加载成功时也**不会补发**
  install 钩子（代码里只有显式安装接口会发）。`first_install` 初始化可能永远不发生。
- `test_plugin_lifecycle.py:224-229` 明确断言"未加载 => ok True"，等于把"跳过当成功"固化成了测试契约。

**影响**：外部资源残留、首装初始化静默丢失、回执误导（用户/前端看到成功）。
**修法**：回执区分 `skipped` 并在 message 里明说"插件未加载，X 钩子未执行"；`ok` 改为 false 或新增
`status: "skipped"`；install 失败时打"install 待执行"标记，首次成功加载后补发（或文档明确不保证）。
文档/`api.on_uninstall` docstring 补限制。

### F10-6 事件 payload 在监听者之间共享、可被篡改（契约"插件不能改"不成立）

**证据**：`hooks._run_handlers` 用 `dict(payload)`（`hooks.py:541`）只做**一次**浅拷贝，然后
同一对象依次传给所有 handler（`:461-477`）。实测：

```
handler B saw: {'event': 'answer.graded', 'schema_version': 1, 'event_id': '...',
 'occurred_at': '...', 'status': 'TAMPERED', 'user_answer': None, 'correct_answer': None, 'session_id': None}
```

handler A 把 `status` 改成 `TAMPERED`、`pop("question_id")`，handler B 收到的就是被改过的 payload
（必填字段都没了）。

**影响**：一个插件（或它的一处笔误）可以污染同一事件的所有后续插件；顺序敏感、`priority` 越靠前破坏力越大。
文档 `guide:187`/`api.py:326` 写"payload 是总线生成的稳定结构，handler 不能改写"——实现层面完全相反。
**修法**：`MappingProxyType(dict(payload))` 只读视图，或每 handler 传 `dict(payload)`；顺手在
`events` 文档里写"只读契约由总线保证"。

### F10-7 事件在 DB commit 之前发（幽灵/重复事件）

- **task.completed**：`_mark_completed` 先改 ORM 再 emit（`services/task.py:1392-1416`），三个调用点
  之后才 commit：`complete_learn_task_by_tina:944-945`、`evaluate:1483-1486`、`restore_task:1518-1520`。
  commit 失败（SQLite busy、进程被杀）→ 事件已投递但任务仍 pending；重试/下次 evaluate 再发一次
  （同一 `task_id`、不同 `event_id`）。另外 `evaluate` 用 `filter(status=="pending")` 读后改、无 CAS：
  并发两个 `/tasks/today`（read 接口里也会 evaluate，`today_bundle:1537-1540`、`api/kb.py:95-96`、
  `api/quiz.py:162-163`）会双发 `task.completed`。文档只泛泛说"事件可能重复"，但 `task.completed`
  被当作"任务刚刚完成"的强语义使用。
- **answer.graded（grade_all）**：循环里每题 emit（`services/quiz.py:1348-1357`），`db.commit()` 在循环
  结束后（`:1371`）。`grade_answer`/AI 判题中途抛错 → 事务回滚、答案仍 pending，但已发出的
  `answer.graded` 成为幽灵；用户重试统一结算 → 同一题再发一次。

**影响**：插件按事件记账会永久多记/记未发生的事；错题本、外部上报、任务统计都会脏。
**修法**：先 commit 再 emit（收集 `payloads` 列表，commit 成功后统一 `events.emit_async`）；
`task.evaluate` 用 `UPDATE daily_tasks SET status='completed' WHERE id=? AND status='pending'`
的 CAS（rowcount=1 才 emit）；`grade_all` 至少把 emit 移到 commit 后。

### F10-8 线程、隔离、上限：超时线程泄漏 + 慢插件饿死全局 + 无 per-plugin 熔断

**证据**：`_run_single_handler` 每次调用都 `threading.Thread(daemon=True)` 起新线程并 `join(5s)`
（`hooks.py:300-310`）；超时只记录、线程继续跑。`_run_handlers` 在 **2 个 worker**（`:429-430`）的池里
**串行**执行每个 handler（`:461-477`）——每个 handler 一次 5s join，一个卡死 handler = 该 worker 5s 不干活。
一个插件注册 N 个卡死 handler → 每个事件耗时 N×5s，全局事件吞吐变成 `2/(N*5)` 条/秒，
队列 256 很快打满并开始丢弃**所有插件**的事件（`dropped_backlog`，`:528-536`）。
泄漏线程没有上限：每个事件每个超时 handler 留一条线程，连续事件可线性累积；插件可通过
`api.on_event`/`api.lifecycle` 无限注册（`register_event`/`register_lifecycle` 无条数上限，`:82-124`），
生命周期执行时间 = 钩子数 × 5s，无总预算。

**影响**：一个 buggy/恶意插件就能拖垮整个事件总线（其它插件收不到或严重延迟）、耗尽线程/内存；
install/uninstall 请求可被插件钩子数放大到分钟级。虽然插件是"进程内完全信任"，但事件总线是**非安全
边界的热路径**，应有资源边界。
**修法**：

1. handler **直接跑在有界 executor 里**（不要每 handler 起线程），不再有"join 5s"；超时用
   `RunState` 记录（执行完才清），连续超时 N 次的插件标记 unhealthy，暂停派发并写 errors/status。
2. 每插件独立有界队列/信号量（如并发 2、每 5s 最多 X 次），避免慢插件饿死全局。
3. 上限：每插件事件监听 ≤32、生命周期钩子 ≤16；生命周期总预算（如 10s）+ 单钩子 5s。
4. `dropped_backlog`/`timed_out`/`failed` 进 `status()` 并在前端展示（见 F10-20）。

### F10-9 `document.imported` 覆盖与时机

**证据**：

- 直接上传 `.md/.txt/.csv/.json/.html/.docx`：`api/kb.py:68` 只有 PDF 才 `async_parse=True`，其余走
  `ingest_upload` 同步路径（`kb.py:1173-1199`）→ `_parse_and_ingest` 的第 4 分支（`:1326-1333`）
  保存 md 后直接 return，**没有任何 emit**；图片（`:1270-1279`）与 md.zip（`:1262-1266`）同样不 emit。
- 解析工坊/MinerU 导入走 `ingest_md_text`，emit 在 `:1068`，而分段/索引/`indexing_status="completed"`/
  commit 在 `:1070-1083` **之后**——事件先于"完成"发出；异步 handler 抢先跑时可能看到 `processing`
  且无分段。
- 正常 PDF 后台解析在 `kb.py:633` 发（在 `completed` commit 之后）——时机正确。
- `POST /documents/{id}/reparse`（`api/kb.py:210-217` → `kb.py:1201-1247`）会走后台解析再发一次
  `document.imported`，`document_id` 不变，payload 没有 `reparsed/first_time` 字段。

**影响**：声称"文档解析/导入完成"的事件漏掉一半上传类型；早发时插件拿到未完成的文档；
重解析时消费者无法区分"首次导入"和"重解析"。
**修法**：在 `ingest_upload` 的各个成功分支（md/docx/text/image/zip）统一 emit；`ingest_md_text`
把 emit 移到 `indexing_status="completed"` commit 之后；`reparse` 复用同一 emit 但带 `reparsed=True`；
事件 schema 加该可选字段（`SCHEMA_VERSION` 仍 1，只增可选字段是兼容的，但文档要写）。

### F10-10 隐私与"长答案丢事件"

- `answer.graded` schema 显式带 `user_answer`/`correct_answer`（`events.py:72-81`），三个发射点都塞原始
  作答（`api/quiz.py:152-158,194-200`、`services/quiz.py:1348-1354`）；`document.imported` 带文件名
  （可能是"张三的病历.pdf"）、`task.completed` 带任务标题。任何声明 `events` 的插件（explicit /
  allow_unsigned 也算）都能拿到。文档 §6 只说"事件可能重复"，没有数据边界/隐私提示，也没有
  "订阅某事件需用户确认"的机制。结合"插件进程内完全信任"的既有定位，这不算新漏洞，但 F10 第一次把
  "用户答案 + 标准答案"做成了**稳定的公开 API**，应该在文档里明确。
- 另一个可用性问题：字符串字段上限是 4096 **字符**，总上限 8KB **字节**（`events.py:50-53`）。
  一段 3k 汉字的中文长答题 ≈ 9KB → 整条 `answer.graded` 被丢（`dropped_too_large`，`:184-186`），
  插件恰好收不到长答题的判分（错题本/作文类用例）。按"截断到 4096 字符"设计时没有考虑 CJK 字节膨胀。
  **修法**：按 UTF-8 字节截断（如 2KB/字段）或对 `user_answer` 只发 summary/长度；文档加隐私与
  长度说明；测试补中文长答案用例（现有测试只用 ASCII `"x"*5000`，截到 4096 字节仍是 4KB，永远
  到不了 8KB 上限）。

### F10-11 异步 handler 跨账号写入

`_PluginDataAPI` 用 `SessionLocal()`（`plugins/api.py:705-708`）→ 取**执行时**的当前库；
`api.state`/`api.data_dir` 也都在属性里实时 `current_user_key()`（`:216-238,771-779`）。
事件 handler 在 `plugin-hook` 线程池执行，排队期间用户切换账号（`core/database.py::switch_user`
是进程级状态，`review-p2-adversarial.md:801` 已记录 Timer 线程同类问题），A 的文档/判题事件会写进
B 的 `state.json`/`plugin_data`。F10 文档还推荐在 handler 里用 `api.data`/`api.state`。
**影响**：跨账号数据污染（低概率、但属于隐私/隔离问题）。
**修法**：入队时捕获 `current_user_key()`，在 handler 执行时用 contextvar/显式参数绑定账号（或
`api.data/state` 对事件执行上下文禁止写用户级数据）；至少在文档里警告。

### F10-12 install 钩子阻塞事件循环 + "插件先上线、钩子后初始化"

`install_plugin` 是 `async def`（`api/system.py:660`），内部 `plugin_registry.reload()`（`:740`）与
`run_lifecycle`（`:759`）都是同步阻塞：每个钩子 `join(5s)`，钩子数无上限 → 一个慢 install 钩子
可让**整个 FastAPI 事件循环**停摆 5s+（期间所有 API 无响应）。另外顺序是 reload **先**把插件加载
上线（路由已挂、事件监听已注册），**然后**才跑 `on_install`：安装期间并发请求可以命中"还没初始化"
的插件，后台解析事件也可能在 install 钩子之前投递给它。
**修法**：`await run_in_threadpool(...)` 或把端点改成 sync def；加载后先不激活（不挂路由/不派事件），
install 成功后再激活；install 失败时至少把插件标 degraded（现在只是 message 加一句，插件照样 enabled）。

### F10-13 前端把"如实回执"丢了

- 卸载：`PluginsPage.tsx:202-215` `await uninstallPlugin(...)` 后固定 `toast.success("已卸载")`，
  不看后端 `data_cleanup.cloud`（可能是 `pending`）、不看 `lifecycle`（可能 failed/skipped）。
- 启停：`:178-182` 固定"插件已启用/已停用"，不看回执里附加的 `lifecycle`。
- 本地安装：`PluginMarketPage.tsx:73-74` 固定"已安装"；市场安装（`:56-60`）只看 `state`。
- 类型：`api.ts:1608-1613` 声明 `{ok, plugin_id, message?}`，后端实际返回
  `{ok, uninstall, data_cleanup, lifecycle, errors, plugins_dir}`——顶层没有 `message`；
  `PluginInstallResult`/`PluginsStatus`（`:1841-1877`）也没有 `lifecycle`/`events`/`lifecycle_hooks`。

**影响**：后端"云端删除待重试/钩子失败"的诚实回执用户完全看不到；文档/测试宣称的"回执不谎报"只到
HTTP 层。用户点卸载后看到"已卸载"，实际云端数据可能待重试、钩子可能失败。
**修法**：前端读 `lifecycle`（`ok/skipped/results`）与 `data_cleanup.cloud/message` 展示；
类型补齐；成功 toast 的措辞按真实状态生成。

### F10-14 文档承诺的 `enabled` 上下文不存在；ctx 可变共享

`api.lifecycle` docstring（`plugins/api.py:351-357`）和 `guide:412` 都写 `enable`/`disable` 回调
ctx 含 `enabled`；实际 `_lifecycle_context`（`registry.py:1209-1250`）没有这个字段，`patch_plugin_enabled`
调 `run_lifecycle(id, "enable"/"disable")` 时也没传 context（`system.py:644-655`）。插件按文档写
`ctx["enabled"]` 会 KeyError（被隔离成钩子失败，但功能静默坏掉）。
另外文档说"ctx 只读"，实际是普通 dict，且 `hooks.run_lifecycle` 把**同一个 ctx** 传给同插件所有
钩子（`hooks.py:358-365`），前一个钩子改的键会影响后一个。
**修法**：`system.py` 调 `run_lifecycle(..., {"enabled": bool})`（或 registry 自动填）；文档改口
"ctx 是普通 dict，宿主不保证不被其它钩子修改"，或每个钩子传 `dict(ctx)` + 文档承诺只读。

---

## 4. P3（记录，随轮修）

| 编号 | 问题 | 位置 | 说明/建议 |
|---|---|---|---|
| F10-15 | 钩子失败写进 registry errors 后被 reload 清空；install 回执 `errors` 是钩子执行前的快照 | `registry.py:1303-1304,1331`、`system.py:741,759-775,1076` | delete 路径：`run_lifecycle` 追加 `_external_errors` → 末尾 `reload()` 重置为 `[]`，回执 `errors` 里永远看不到。install 路径：`status` 在钩子前取。message 却写"见 errors"。建议 hook 失败直接塞进回执 `lifecycle.errors`，或把 errors 快照挪到钩子后 |
| F10-16 | reload/停用不 `api.close()`，旧 api 仍可写盘/注册 | `registry.py:1322-1331`（只 unregister）、`plugins/api.py:118-127,216-238` | `_closed` 只在加载失败时置位（`registry.py:431`）。超时线程/插件自起线程在 reload 后仍能 `api.data_dir` 写盘（探针已验证 close 也不拦）；legacy hook 注册在 reload 后也可能被残留线程重新加回来。建议 unregister 时同时 close，并让 data_dir/state 尊重 closed |
| F10-17 | `upgraded`/`first_install` 语义失真；`.bak` 不清理 | `external.py:975-978,1122,973-1003`；`api/system.py:762-766` | `upgraded = 安装目录曾存在`：同版本重装、甚至"只剩 data/ 的残留目录"都会让 `first_install=False`，插件可能跳过首装初始化（`_replace_atomically` 注释自己就列了这种残留）。升级后 `<id>.bak` 永久留在 storage（`iter_external:591` 跳过但不删） |
| F10-18 | enable/disable 触发面与文档不符 | `api/system.py:644-655`、`guide:418-419` | `enable` 只在 PATCH 启用时触发；进程启动、`POST /plugins/reload`、install 成功都不触发（文档表写"reload 加载成功之后"易误读）。对已启用插件再 PATCH enabled=true 会重复跑 enable 钩子 |
| F10-19 | 无优雅退出：lifespan 不 drain 异步事件 | `main.py:59-72`、`hooks.py:563-581` | 进程退出时 `ThreadPoolExecutor` 会 join 所有排队 future（每个 handler ≤5s、256 上限 → 最长可拖到分钟级）；进行中的 handler 可能写一半被杀。建议 lifespan shutdown 里 `hooks.shutdown()`：停止接收 + `wait_pending(有界)` |
| F10-20 | 队列/超时统计不可观测 | `registry.py:1172-1180`、`hooks.py:205-224` | `status()["events"]["stats"]` 只有 4 个校验计数器；`dropped_backlog/timed_out/failed` 在 `hooks.stats()` 里，没有 HTTP 接口/前端展示。实现计划写"投递计数"可观测，实际只能翻日志 |
| F10-21 | `_MAX_PENDING` check-then-submit 非原子 | `hooks.py:527-551` | `len(_pending)` 检查在锁内、`submit`/`_pending.add` 在锁外，并发 emit 可略微超过 256。影响小，但"硬上限"不严格 |
| F10-22 | 事件跨 reload/重装投递 | `hooks.py:460-469` | `_run_handlers` 在执行时**重读**监听表 + predicate：reload 前排队的事件会投给 reload 后（甚至卸载后重装的同名插件）的新 handler，事件"穿越"生命周期。建议队列项带上插件 generation，执行时比对 |
| F10-23 | 未知事件/缺权限导致整包加载失败（前向兼容差） | `plugins/api.py:332-340` | 插件订阅一个"新版本才有"的事件名，在老宿主上 `PLUGIN_EVENT_INVALID` → 整个插件加载失败。与 prompt/skill 信任门"丢弃 + warning 不失败"的策略不一致；建议未知事件 drop + warning（或插件显式声明 strict） |
| F10-24 | 非 404 卸载异常路径留半卸载状态 | `api/system.py:1041-1057,1064-1076` | `external.uninstall` 抛非 404（id 不合法/删文件 OSError）→ 异常直接冒出去：config 清理与 `reload()` 都跳过，内存里插件仍加载、事件仍派发、状态与磁盘不一致。建议 try/finally 保证 reload + config 清理 |
| F10-25 | 热路径先做 normalize/json.dumps 再查监听者 | `events.py:209-237` | `events.emit_async` 先 `_normalize`（含一次 `json.dumps` 8KB 校验）再进 `hooks.emit_async` 查监听表；零插件订阅时这些全是白做。`_session_out`/`plan_out` 是高频读路径，建议先 `hooks.has_event_handlers(event)` 短路 |
| F10-26 | `describe/describe_events/describe_lifecycle` 无锁 | `hooks.py:174-197`、`hooks.py:59-62` | 与注册并发时可能返回瞬时空/错序（`describe*` 用 `list()` 快照，但 `_add_sorted` 是 append + 原地 `sort`），不崩溃但 status 偶发不准。顺手加 `_lock` 即可 |
| F10-27 | 升级（`upgraded=True`）不跑旧版的 `uninstall`/`disable`，只发 `install` | `external.py:953-1003,1122`、`api/system.py:759-767`、`plugin-guide:418` | 代码目录被原子替换、`data/`+`config.json` 搬到新目录（`:992-1001`），不会残留旧代码；但旧版本在 `on_uninstall`/`on_disable` 里写的"撤销外部账号/落盘/格式迁移"逻辑**不会执行**，只能靠新版 `on_install` 自己迁移。文档只写"升级也是 install"，没写旧版收尾钩子不跑、`data/` 原样保留（格式不兼容时只能插件自己处理）。建议文档明确 + demo 展示"版本迁移在 install 里做" |

---

## 5. 测试盲区（45 绿为何没发现）

F10 的测试把"注册/执行/顺序/超时/权限门/不重复"这些**单元语义**测得很细，但全部是**孤立总线测试**，
没有把"真实业务路径 + 生命周期 + 并发"组合起来，所以 4 条 P1 全部逃逸：

1. **卸载时序**：`test_plugin_lifecycle.py:235-267` 用 monkeypatch 的 `fake_lifecycle`/`fake purge`
   断言顺序 `[lifecycle, unload, purge, uninstall, reload]`——**恰好把"hook 后到 reload 前"这段
   没有任何插件的窗口 mock 成了瞬时**。没有"事件 handler 在 purge 期间运行""超时钩子线程晚写"
   的并发用例（F10-1）。`test_plugin_event_demo.py:147-168` 只是手动调 `run_lifecycle` 再手动
   `external.uninstall`，没走真实 `delete_plugin` 的并发窗口。
2. **市场安装路径**：没有任何测试覆盖 `install_from_market`；`test_plugin_event_demo.py:174-185`
   只测 `/plugins/install`。F10 只给其中一条安装入口接了钩子/清了标记，测试也只覆盖那一条（F10-2）。
3. **`question.presented` 真实调用面**：`test_plugin_events.py:390-404` 只直接调
   `study_plan_service._question_payload`；没有测 `_session_out` 被 `list_unfinished_sessions`
   /`complete_session`/`plan_out`/`list_plans` 调用时的误发（F10-3）。
4. **卸载台账**：`test_plugin_uninstall_cleanup.py` 全部围绕 `data_cleanup`/cloud 状态，
   没有断言 `.trust.json` 被清、也没有"卸载后手工放同名目录不可加载"用例（F10-4）。
5. **payload 不可篡改**：`test_plugin_events.py:166-177` 只测"handler 抛异常不影响其它"；没有
   "handler A 改 payload 后 B 看到什么"（F10-6）。
6. **commit 前 emit**：没有 `grade_all` 中途失败 / `_mark_completed` 后 commit 失败 / 并发
   `evaluate` 的用例（F10-7）。
7. **资源/隔离**：`test_handler_timeout_is_isolated`（`:180-190`）只验证"下一个 handler 照跑"，
   没验证超时线程数量/线程复用/多事件累积/慢插件饿死其它插件/上限（F10-8）。
8. **document.imported 覆盖**：只有 `test_document_imported_trigger` 直接调
   `_emit_document_parsed`；没有"上传 md/docx/txt/图片/md.zip → 收事件"、没有
   `ingest_md_text` 早发时序、没有 reparse 重复（F10-9）。
9. **payload 上限**：`test_payload_size_limit_and_string_truncation`（`:132-147`）用 ASCII
   `"x"*5000`，截到 4096 **字符**仍是 4KB，永远碰不到 8KB 上限；没有中文长答案用例（F10-10）。
10. **账号切换**：没有 async handler 跨 `switch_user` 的用例（F10-11）。
11. **install 端点阻塞/上线早于钩子**：`test_install_endpoint_runs_install_hook` 只断言钩子跑了，
    没测"钩子跑之前插件已可服务"、也没测慢钩子对事件循环的影响（F10-12）。
12. **前端**：F10 在 `PluginsPage`/`PluginMarketPage`/`api.ts` 一行都没改，自然没有"回执展示"
    的组件测试（F10-13）。
13. **ctx 字段**：没有断言 lifecycle context 键集合的测试（`test_registry_run_lifecycle_builds_context...`
    只断言存在 `plugin_id/data_dir/data_dir_exists/state_*`），所以 `enabled` 缺失没被发现（F10-14）。
14. **api.close 语义**：`test_closed_api_ignores_late_lifecycle_registration` 只测钩子注册被丢，
    没测 closed 后 `data_dir`/`state` 仍可写（F10-16）。
15. **非 404 卸载异常**：没有 `external.uninstall` 抛非 404 的端点测试（F10-24）。

---

## 6. 已排除 / 误报（对抗式核查后确认不是问题）

1. **payload 校验可绕过？** 没有找到。未声明字段被忽略（`events.py:160-176`）；`event/schema_version/
   event_id/occurred_at` 由总线最后拼装、调用方塞不进去（`:177-183`）；必填缺失/类型错（含
   `page_count=True` 这种 bool 冒充 int，`_type_ok:137-143`）都整条丢；大小按 UTF-8 字节算
   （`:184-186`）；非法值不会被"半个信封"放过去。
2. **未知事件/无权限会不会真的派发？** 不会。注册期 `api.on_event` 直接 403（`api.py:332-340`），
   未知事件 400；即使绕过注册直接 `hooks.register_event`，排队时与执行时**双门** `event_eligible`
   都 fail-closed（`hooks.py:519-526,461-469`、`events.py:190-206`）。测试覆盖（`test_plugin_events.py:240-270`）。
3. **`api.on` 与 `on_event` 两套总线混用/重复？** hook 表与事件表分开（`hooks.py:49-55`），业务事件
   不会进 `api.on`（测试 `:296-307`）。同名 `answer.graded`/`question.presented` 在两条总线各发一次是
   **有意**的（legacy 兼容），文档也写了"不要混用"；单个插件同时订阅两者会各收一份，属使用问题不是 defect。
4. **队列满丢弃计数**：实现正确（`dropped_backlog` + warning，`hooks.py:528-536`；测试 `:205-221`）。
   只是没暴露到 status（记为 F10-20）。
5. **priority 顺序**：`_add_sorted` 用稳定排序（`hooks.py:59-62`），同优先级按注册顺序；事件与生命周期
   都有测试（`:122-133`、`:193-199`）。`_run_handlers` 里 handler 是串行执行的，顺序确定。
6. **生命周期异常/超时隔离**：一个钩子炸/超时，后面的照跑，报告如实写 failed/timed_out，写插件日志
   （`hooks.py:292-317`；测试 `:136-169`）。清理不会被钩子失败中断（`system.py:1055-1062`）。
7. **端点级时序**（除 F10-1 的 teardown 窗口外）：install 在 reload 后（`system.py:740→759`）、
   enable 在 reload 后（`:649→650`）、disable 在 reload 前（`:647→649`）、uninstall 在 unload/purge/
   删代码前（`:1029→1032`）——与作者说法一致，测试也覆盖（`test_plugin_lifecycle.py:235-267,331-372`）。
8. **reload 重复监听/停用后派发**：`registry.reload` 先 `unregister_plugin` 再重新加载
   （`registry.py:1322-1331,260-261,396-398`），`test_reload_does_not_duplicate_listeners`、
   `test_disabled_plugin_stops_receiving` 覆盖；实际 reload 路径 demo 测试也验证（`event-demo` 只写一行）。
9. **`question.presented` 泄露题干/答案？** 没有：payload 只有 `question_id/question_type/
   document_id/session_id/source`（`services/quiz.py:917-923`、`study_plan.py:2027-2033`），不含 stem/
   options/answer。`document.imported` 只有文件名/类型/计数。
10. **`events` 权限是不是安全边界？** 按项目已有定论（`docs/插件系统现状评估.md:19,297-302`、
    `review-p2-adversarial.md:782-783`）：插件是**进程内完全信任**、`permissions` 是产品策略门不是沙箱；
    manifest 里写 `"*"` 能拿全部权限是**既有**行为（`api.py:137`），不是 F10 引入。F10 只是沿用
    `api.page` 的 `require()` 语义（未声明 403、加载失败），一致性 OK。
11. **explicit/allow_unsigned 插件能不能监听事件？** 能——只要 manifest 声明 `events`，权限就注入
    （`registry.py:414-420` 不做信任过滤）。与现有权限模型一致，不是 F10 缺陷；风险记录在 F10-10
    （它们能看到 answers）。
12. **event_id 唯一性 / 信封字段**：uuid4 hex（32 位）+ UTC ISO 时间，测试断言稳定
    （`test_plugin_events.py:86-98`）；`schema_version` 固定 1，字段只增不改，兼容策略文档有写。
13. **async def handler**：`_invoke` 用 `inspect.isawaitable` + 独立 `asyncio.run` 执行
    （`hooks.py:236-250`），生命周期有测试（`test_plugin_lifecycle.py:172-184`）；事件 handler 逻辑同路。
14. **安装/reload 会不会重复触发 `install`/`enable`？** 不会多触发：`reload()` 只做 unregister + 重新
    `register()`（`registry.py:1309-1346`），不调 `run_lifecycle`；`install` 只在 `POST /plugins/install`
    发一次（`system.py:759`）、`enable` 只在 PATCH 启用发一次（`:650-652`）。重复只会在用户**重复调用
    同一个接口**（重复安装/重复 PATCH enabled=true）时发生，属幂等语义问题（F10-18），不是 reload 双发。
15. **即时作答与统一结算会不会重复发 `answer.graded`？** 正常路径不会：即时 `submit_answer` 只在
    `status != "pending"` 时发（`api/quiz.py:148`），`defer_grade`/pending 的题留给 `grade_all`
    （`services/quiz.py:1314-1320` 只处理 pending）。同一题重复作答/重答/重试结算会再发一次，
    这是"通知"语义允许的（文档要求消费者幂等），不是 bug；真正的 bug 是 F10-7 的 commit 前发。
16. **内置插件是否自动全权限/能否监听？** 是：`_load_builtin` 注入 `list(ALL_PERMISSIONS)`
    （`registry.py:263-269`），`events` 在 `ALL_PERMISSIONS` 里（`api.py:64-66`），内置插件可直接
    `on_event`；与"内置=主程序一部分"的定位一致。
17. **`_MAX_PENDING` 竞态**：确认只是"并发 emit 时可能略微超上限"，不是可被利用的绕过（F10-21 记录）。
18. **"线程杀不掉"本身**：Python 限制，作者也在文档里承认；问题不在"没杀"，在"没有资源边界/熔断"
    （已记 F10-8），不作为"误报"。

---

## 7. 交付结论与必修清单

**能不能交付？**

- **作为"F10 功能演示"**：可以。`event-demo` 的 install/uninstall 写盘、`document.imported` 订阅、
  4 个事件的 schema/权限门/异步投递都真实可跑，45 个 F10 测试 + 439 个插件测试全绿。
- **作为"F10 按文档生效"**：**不能交付**。4 条 P1 分别打穿四条承诺：
  ①"卸载后不再派发/清理完成"（F10-1 并发写回）；
  ②"安装钩子覆盖安装路径"（F10-2 市场装不跑）；
  ③"`question.presented` = 题被展示"（F10-3 只读接口批量误发）；
  ④"清理完整"（F10-4 台账残留 + 加载门禁可复用）。
  另外 F10-6/7/8 让"payload 不可改、事件与真实状态一致、总线不被单个插件拖垮"三条也不成立。

**必须修（不修不能叫完成）**：

| 顺序 | 编号 | 修法要点 | 验收 |
|---|---|---|---|
| 1 | F10-2 | 抽共享安装收尾（清 purge 标记 → reload → `run_lifecycle(install)` → 回 `lifecycle`），两个安装入口都用 | 市场安装响应含 `lifecycle`；event-demo 市场装完有 install 日志；卸载后重装不被旧 purge 误删 |
| 2 | F10-1 | `run_lifecycle(uninstall)` 后立刻 detach（摘 `_apis`、清 hooks、`api.close()`、置 uninstalling）；`data_dir/state` closed 后拒绝写；purge 前 `wait_pending(≤1s)`；清理后补扫 | 卸载期间 `event_eligible=false`；并发事件 handler 无法在清理后写盘；回执 `cloud=deleted` 时目录真不存在 |
| 3 | F10-4 | 卸载 finally 里 `forget_install`（或先 `external.uninstall` 再 purge）；补"卸载→手工放同名目录→不可加载"测试 | `.trust.json` 无残留；手工目录 `trust_of` 不再 verified |
| 4 | F10-3 | 只在真实展示点发 `question.presented`；列表/轮询/交卷不发；payload 加 `trigger`；文档写清 | `GET /active-sessions`、计划列表、轮询不产生 presented；创建/恢复/进度前进各一条 |
| 5（强烈建议本轮） | F10-7 | 事件统一 commit 后发；`task.evaluate` CAS；`grade_all` emit 移到 commit 后 | grade_all 中途失败无幽灵事件；并发 evaluate 只发一次 task.completed |
| 6（强烈建议本轮） | F10-6 | 每 handler 传只读/独立 payload | 测试：A 改 payload B 不受影响 |
| 7（强烈建议本轮） | F10-8 | 每插件有界并发 + 连续超时熔断 + handler/钩子数量上限 + 生命周期总预算 | 卡死插件不拖垮其它插件、线程数有上限、status 能看 unhealthy |
| 8（强烈建议本轮） | F10-5 | skipped 回执明说；install 失败留待补发标记；文档写限制 | 停用后卸载回执含"钩子未执行"；加载失败重装后 on_install 补跑 |

**可以随轮**：F10-9（覆盖/时序，补 emit 点即可）、F10-10（文档 + 字节截断）、F10-11（账号绑定，
可先文档警告）、F10-12（threadpool/激活顺序）、F10-13（前端展示，纯 UI）、F10-14（ctx `enabled`/只读）、
F10-15~27。

## 8. 修复状态（第二轮，2026-12）

按本报告必修顺序修复并补测试；`pytest tests -q` = **695 passed / 8 failed**（8 个失败
均为既有的 `ModuleNotFoundError: No module named 'pypdf'` 环境问题，与 F10 无关），
`tsc -b` 通过、`vitest run` = **229 passed**。

| 编号 | 级别 | 状态 | 修法 / 证据 |
|---|---|---|---|
| F10-1 卸载 teardown 窗口 | P1 | ✅ 已修 | `registry.detach_plugin`：`api.close()` + `hooks.unregister_plugin` + 摘 `_apis` + 摘工具；`delete_plugin` 在 `run_lifecycle(uninstall)` 后**立即 detach**、`hooks.wait_pending(1s)`，清理后再 `_sweep_plugin_leftovers` 兜底；`api.data_dir` / `api.data` / `api.state` 在 closed 后抛 `PLUGIN_DETACHED`；`event_eligible` 增加 closed 判断。探针测试：`test_uninstall_teardown_blocks_late_event_writes`（handler 阻塞→卸载→放行，断言 `PLUGIN_DETACHED`、目录不存在、detach 后事件不派发）、`test_api_closed_rejects_data_access`、`test_registry_detach_plugin_stops_events_and_tools` |
| F10-2 市场安装不跑 install 钩子 | P1 | ✅ 已修 | 抽 `api/system.py::_finish_plugin_install`（清 purge 标记 → reload → `run_lifecycle(install)` → 回最新 errors/lifecycle），本地 zip 与市场两条入口共用；市场回执带 `lifecycle/plugin/errors`。测试：`test_market_install_runs_install_hook_and_clears_purge_markers`（含旧 purge 标记不误删新数据） |
| F10-3 question.presented 语义 | P1 | ✅ 已修 | 从 `_session_out` / `_question_payload` 移除发射；只在 `create_session`、打开会话（`get_session`/`resume_session`）、`set_progress` 游标变化、关卡 `remembered/reset_level/answer` 发；payload 加 `trigger`；按 `(session_id, question_id)` LRU 去重。测试：`test_question_presented_only_on_real_presentation`（续刷列表/序列化/轮询零事件、创建/前进各一条）、`test_question_presented_not_emitted_from_plan_serialization` |
| F10-4 卸载不清台账 | P1 | ✅ 已修 | `external.forget_install()` 公开 + `uninstall` 404 路径也清台账；`delete_plugin` 在 `finally` 里必清。测试：`test_delete_clears_trust_ledger_and_blocks_hand_drop`（卸载后 `.trust.json` 无 id；手工放回同名目录 `trust_of == (False,"untrusted")`） |
| F10-5 未加载钩子静默跳过 | P2 | ✅ 部分修 | `registry.run_lifecycle` 未加载时返回 `ok=false, skipped=true, error`；安装/卸载回执 message 明说「钩子未执行」。**未做**「install 失败补发标记」（文档明确不保证）。测试：`test_registry_run_lifecycle_skips_unloaded_plugin`、`test_delete_plugin_reports_skipped_hook_honestly` |
| F10-6 payload 跨 handler 共享 | P2 | ✅ 已修 | `hooks._run_handlers` 每个 handler 传独立 `dict(payload)`；生命周期每个钩子独立 ctx 副本。测试：`test_payload_isolated_between_handlers` |
| F10-7 commit 前 emit | P2 | ✅ 已修 | `task.completed` 移到 commit 之后（`evaluate` 用 `WHERE status='pending'` CAS）、`restore_task`/Tina 验收同样；`grade_all` 先收集、commit 成功后统一投递。测试：`test_task_completed_emits_after_commit`、`test_task_completed_not_emitted_when_commit_fails`、`test_grade_all_emits_after_commit`、`test_grade_all_failure_emits_nothing` |
| F10-8 线程/隔离/上限 | P2 | ✅ 已修（收敛版） | 取消 2-worker 共享池：每事件一条独立 daemon 线程（在途 ≤8，BoundedSemaphore）；排队上限 256（锁内 check+登记，硬上限）；连续 3 次超时熔断冷却 120s；单插件事件监听 ≤32、生命周期钩子 ≤16；生命周期总预算 10s。测试：`test_slow_plugin_does_not_starve_others`、`test_listener_count_cap`、`test_lifecycle_hook_count_cap_and_budget`、`test_hanging_handlers_trigger_circuit_breaker`；`status().events.stats/unhealthy` 可观测 |
| F10-9 document.imported 覆盖/时序 | P2 | ✅ 已修 | 统一 `_emit_document_imported`：后台 PDF、同步 md/txt/csv/json/html/docx/图片/md.zip、解析工坊、重解析都在 `completed` commit 之后发；schema 加 `reparsed`。测试：`test_document_imported_covers_sync_upload_types`（handler 看到 completed）、`test_ingest_md_text_emits_after_completed`、`test_reparse_marks_reparsed_flag` |
| F10-10 隐私 / 长中文答案 | P2 | ✅ 已修（文档+预览） | `answer.graded` 只发 `*_preview`（≤120 字符）+ `*_len`，不发全文；字段按 UTF-8 字符上限截断，中文长答案不再整条丢；文档补隐私与账号边界。测试：`test_long_cjk_answer_is_truncated_not_dropped`、`test_answer_graded_trigger_from_submit_endpoint`（断言无全文） |
| F10-11 handler 跨账号写入 | P2 | ⚠️ 文档警告 | 未做账号绑定（涉及 Session/current_user 的并发模型）；文档 §6.1 明确「handler 取执行时当前账号，切号可能写错，写用户数据要自行缓存」。 |
| F10-12 install 钩子阻塞事件循环 | P2 | ✅ 已修 | `install_plugin`（async）里插件安装/reload/`run_lifecycle` 全部 `asyncio.to_thread`。测试：`test_install_endpoint_does_not_block_event_loop`（慢钩子期间 ticker 仍跑） |
| F10-13 前端丢回执 | P2 | ✅ 已修 | `api.ts` 补 `PluginLifecycleResult` / `PluginUninstallResult` / 市场回执类型；新增 `lib/pluginLifecycle.ts`（`lifecycleHint` / `uninstallToast`）；`PluginsPage` 启停/卸载、`PluginMarketPage` 两种安装都按 `lifecycle` + `data_cleanup.cloud` 决定 success/warning 文案。测试：`pluginLifecycle.test.ts`（6 条）；`tsc -b` + `vitest run` 229 passed |
| F10-14 ctx `enabled`/只读 | P2 | ✅ 已修 | `patch_plugin_enabled` 给 enable/disable 传 `{"enabled": bool}`；`hooks.run_lifecycle` 每个钩子独立 ctx 副本（文档改「独立副本」）。测试：`test_disable_hook_runs_before_reload` / `test_enable_hook_runs_after_reload` 断言 ctx |
| F10-15 errors 快照 / F10-16 reload close / F10-20 统计不可观测 / F10-21 上限竞态 / F10-24 非 404 卸载 / F10-26 describe 无锁 | P3 | ✅ 顺带修 | `_finish_plugin_install` 钩子后重取 status；运行态 reload 前 `api.close()` + `hooks.clear()`；`status().events.stats` 合并 hooks 计数 + `unhealthy`；`emit_async` 锁内 check+登记；卸载非 404 也走 `finally` 清配置/reload 并如实回报；`describe*` 加锁。 |
| F10-17 `.bak`/`upgraded` 语义 | P3 | ❌ 未修 | 仍按「安装目录曾存在」判 upgraded；`.bak` 不自动删。文档已写升级语义。 |
| F10-18 enable 触发面 | P3 | ❌ 未修 | enable 仍只在显式 PATCH/PUT 启用时触发（进程启动/普通 reload 不触发），文档口径已澄清。 |
| F10-19 优雅退出 drain | P3 | ❌ 未修 | 未在 lifespan shutdown 里 drain 事件；事件线程为 daemon。 |
| F10-22 事件跨 reload/重装 | P3 | ❌ 未修 | 队列项未带 generation；执行时按当前监听表 + predicate 过滤（卸载后不再投递，但 reload 后同名插件仍可能收到排队事件）。 |
| F10-23 未知事件整包失败 | P3 | ❌ 未修 | `api.on_event` 未知事件仍抛 `PLUGIN_EVENT_INVALID`（严格；与 page/prompt 注册期一致），未改成丢弃+warning。 |
| F10-25 热路径 normalize | P3 | ✅ 顺带修 | `events.emit_async` 先 `hooks.has_event_handlers` 短路（未知事件仍走校验计数）。 |
| F10-27 升级不跑旧版收尾 | P3 | ⚠️ 文档说明 | 行为不变，开发者指南 §14 明确「升级只跑新版 install，旧版 uninstall/disable 不执行」。 |

**结论**：4 条 P1 + 报告建议本轮修的 F10-5/6/7/8 全部关闭；F10-9/10/12/13/14 同轮修复；
F10-11 改为文档警告；其余 P3 记录在案（不阻塞交付）。

## 9. 闭环复核修复（第三轮，2026-12）

复核确认 F10 可交付、4 条 P1 全关闭；本轮修复核发现的 1 条 P2 + 2 条文档口径 + 1 条可选：

| 编号 | 级别 | 状态 | 修法 / 证据 |
|---|---|---|---|
| **N-1 `grade_all` 中途失败丢已提交题的事件** | P2 必修 | ✅ 已修 | `QuizService.grade_all` 改为**逐题提交后立即投递**：每题 `db.commit()` 成功 → `_enqueue_answer` → 立即发该题 legacy hook + `answer.graded`，再判下一题；第 2 题失败时第 1 题已落库且事件已发；重试时第 1 题不再是 pending，不会重复发。测试：`test_grade_all_partial_failure_keeps_committed_question_event`（2 题、第 2 题抛错 → 恰好 1 条事件且 q1 status=correct/pending q2；重试只补 q2 一条）；原 `test_grade_all_failure_emits_nothing`（commit 失败不投递）保留 |
| **N-2 队列上限文档口径** | P2 文档 | ✅ 已修 | 实际生效门是**在途批次数 ≤8**（第 9 条立即丢弃 + `dropped_backlog` 计数 + warning）；`_MAX_PENDING=256` 是第二道防御性总量上限，默认配置下不可达。开发者指南 §6.1、实现计划 §10.2、`hooks.py` 注释已改；`test_queue_limit_drops_and_counts` docstring 写明「该分支默认不可达、monkeypatch 小值验证」；新增 `test_inflight_cap_drops_and_counts` 覆盖实际生效门 |
| **N-4 `answer.graded` 改名但 schema_version 仍 1** | 文档 | ✅ 已定 | 选「F10 尚未对外发布，首个发布前允许 version=1 内调整字段；发布后字段增删必须 +1」。写入 `plugins/events.py::SCHEMA_VERSION` 注释 + 开发者指南 §6.1 信封表 + 实现计划 §10.2 |
| **N-5 关卡侧 presented 去重** | 可选 | ✅ 已修 | `study_plan._emit_plan_question_presented` 按 `(plan_id, question_id)` LRU(4096) 去重，重复 `remembered/reset_level/answer` 不会刷屏；换题才发。测试：`test_question_presented_not_emitted_from_plan_serialization` 追加重复调用断言 |

**本轮测试**：`pytest tests -q` = **697 passed / 8 failed**（8 个仍为既有 `pypdf` 缺失，
与 F10 无关）；前端本轮无代码改动（仅文档），未重跑前端。F10 定向 3 个测试文件 =
**69 passed**。


---

## 9. 闭环复核结论（第三轮，对抗式复核，2026-12）

> 复核范围：只确认 §8 声称关闭的问题是否真的关闭 + 修复是否引入新 P0/P1，不扩大范围。
> 方式：读代码 + 只读测试 + 独立 stdin 探针（临时 `ZHISHI_CONFIG`/storage/db，全部走
> `$env:TEMP`，不落仓库、不碰真实 `storage/`）；**没有改任何业务代码**，本轮只向本报告追加 §9。
> 基线未变：`HEAD = 6961a86`，F10 仍全部是工作区改动。

### 9.1 实测与探针结果

| 检查 | 命令/探针 | 结果 |
|---|---|---|
| F10 三个测试文件 | `pytest tests/test_plugin_lifecycle.py tests/test_plugin_events.py tests/test_plugin_event_demo.py -q` | **67 passed**（45 → 67，新增 22 条） |
| 全部插件测试 | `pytest tests -q -k plugin` | **461 passed, 242 deselected** |
| 全量后端 | `pytest tests -q` | **703 passed**（§8 记录的 8 个 `pypdf` 环境失败在本机当前环境已不存在） |
| 前端生命周期单测 | `vitest run src/lib/pluginLifecycle.test.ts` | **6 passed** |
| 前端全量 | `vitest run` | **26 files / 229 passed**（exit 0） |
| 探针 A：市场安装 → install 钩子 → 真实 `delete_plugin` 全链路 | 打 zip + fake `market_client.download_package`，装完在真实插件上注册"阻塞后写盘"事件 handler，再走真实卸载 | 市场安装 `lifecycle={event:install,ran:1,ok:True,skipped:False}`、plugin `state=ready`、install 钩子写入 `data/events.log`、purge 标记已清；卸载 `lifecycle.skipped=False`、uninstall 钩子日志在、`detached=True`、插件目录已删；晚到 handler 拿到 **`PLUGIN_DETACHED`**、目录未重建；卸载后再发事件 **0 派发**；`.trust.json` 无残留、手工同名目录 `trust_of → (False, 'untrusted')` |
| 探针 B：`question.presented` 语义 + payload 隔离 + `grade_all` 部分失败 | 真 DB 建会话/答案 | 创建会话 = `[(q1, session_open)]`；`_session_out`/续刷列表/历史列表 = **0 条**；重复 open = 0 条（去重）；游标前进 = `[(q2, progress_advance)]`；A 篡改 payload 后 B 仍收到 `status=correct, question_id=q1`；`grade_all` 第 2 题失败后 q1 已 commit 为 correct、**0 条 answer.graded**（见 §9.4 N-1） |
| 探针 C：teardown 后缓存 Path 写盘 | handler 在 detach 前缓存 `api.data_dir`，delete 完成/sweep 后放行并 `mkdir+write` | 通过 `api.data_dir` 已抛 `PLUGIN_DETACHED`；但缓存的 `Path` + 自己 `mkdir(parents=True)` 仍能在 sweep 之后重建目录（§9.4 N-3，文档已披露"直接写文件路径仍可能残留"） |
| 探针 D：突发负载 | 1 个慢 handler + 1 个快 handler，连发 12 条事件 | 只接收/执行 **8 条**，`queued=8, dropped_backlog=4`；`_MAX_PENDING=256` 从未触达（§9.4 N-2） |

### 9.2 P1 闭环（全部关闭，无需重开）

| 编号 | 状态 | 复核证据 |
|---|---|---|
| **F10-1** 卸载 teardown | ✅ **关闭**（附残余限制） | `delete_plugin` 现在 `run_lifecycle(uninstall)` → `registry.detach_plugin()`（`api.close` + 摘监听 + 摘 `_apis`/工具，`registry.py:1212-1236`）→ `wait_pending(1.0)` → 清数据/删代码 → `wait_pending(0.5)` → `_sweep_plugin_leftovers`（`api/system.py:1121-1169`）。探针 A：detach 后在途 handler 调 `api.data_dir` 抛 `PLUGIN_DETACHED`、插件目录未被重建、卸载后新事件 0 派发；`event_eligible` 查 `api.closed`（`registry.py:1199-1210`）。唯一残余是"缓存 Path/直接写文件"与"清理兜底 sweep 早于 5s handler 超时窗口"，属文档已披露的限制（§9.4 N-3），不再是 P1 |
| **F10-2** 市场安装钩子 | ✅ **关闭** | `_finish_plugin_install`（`api/system.py:368-412`）被 `install_plugin`（`:858`）与 `install_from_market`（`:469-511`）共用：清 purge 标记 → reload → `run_lifecycle(install)` → 回最新 `errors/lifecycle`。探针 A 实测市场路径 install 钩子 `ran=1/ok=True`、写盘、返回 `lifecycle`、旧 purge 标记被清；测试 `test_market_install_runs_install_hook_and_clears_purge_markers` 覆盖 |
| **F10-3** `question.presented` 语义 | ✅ **关闭** | 从 `_session_out`/`_question_payload` 移除；改由 `QuizService.emit_question_presented`（`services/quiz.py:516-563`）在创建/打开/游标前进时发，`(session,question)` LRU 去重；关卡侧移到 `remembered/reset_level/answer`（`services/study_plan.py:2403,2420,2581`）。探针 B：序列化/续刷列表/历史列表 0 条，创建 1 条、前进 1 条、重复 0 条；payload 带 `trigger` |
| **F10-4** 卸载台账 | ✅ **关闭** | `external.forget_install`（`external.py:1174-1184`）+ `uninstall` 404 分支顺手清（`:1195-1199`）+ `delete_plugin` `finally` 必清（`api/system.py:1167-1169`）。探针 A：真实卸载后 `.trust.json` 无 id，手工放回同名目录 `trust_of → (False,'untrusted')`；测试 `test_delete_clears_trust_ledger_and_blocks_hand_drop` 覆盖 |

### 9.3 P2/P3 逐条核对（按 §8）

| 编号 | §8 状态 | 复核结论 |
|---|---|---|
| F10-5 未加载钩子静默跳过 | 部分修 | ✅ 关闭"跳过=成功"：`registry.run_lifecycle` 未加载时 `ok=False, skipped=True`（`registry.py:1316-1323`），回执 message 明说"钩子未执行"（`_lifecycle_message`，`api/system.py:352-365`）；测试 `test_delete_plugin_reports_skipped_hook_honestly`。"install 失败补发"按作者决定不做且文档写明——接受 |
| F10-6 payload 跨 handler 共享 | 已修 | ✅ 每个 handler 独立 `dict(payload)`（`hooks.py:610-631`），生命周期每钩子独立 ctx 副本（`hooks.py:507-516`）。探针 B + `test_payload_isolated_between_handlers` 复核 |
| F10-7 commit 前 emit | 已修 | ✅ 幽灵事件关闭：`task.evaluate` CAS + commit 后 emit（`services/task.py:1428-1458,1536-1540`）、`restore_task`/Tina 验收同样；`grade_all` 收集后 commit 再投递（`services/quiz.py:1404-1463`）。但**部分失败会丢事件**，见 §9.4 N-1（新 P2） |
| F10-8 线程/隔离/上限 | 已修（收敛版） | ✅ 资源边界成立：独立 daemon 线程 + `_MAX_INFLIGHT=8` 信号量 + 256 登记 + 连续 3 次超时熔断 120s + 监听 ≤32/钩子 ≤16 + 生命周期总预算 10s（`hooks.py:120-129,586-588,660-738`；`hooks.py:447-537`）。测试齐全。但"排队上限 256"实际不可达、突发 >8 直接丢，见 §9.4 N-2 |
| F10-9 document.imported 覆盖/时序 | 已修 | ✅ 统一 `_emit_document_imported`（`services/kb.py:232-261`）；后台 PDF/同步 md·txt·csv·json·html·docx/图片/md.zip/解析工坊/重解析都在 `completed` commit 之后发（`kb.py:668,1120,1234`），`reparsed` 字段区分重解析；测试覆盖 md/txt 且 handler 读到 `completed`。重试/requeue 路径未标 `reparsed` 属语义小瑕疵（P3，未要求） |
| F10-10 隐私/长中文答案 | 已修 | ✅ `answer.graded` 只给 `*_preview(≤120 字符)+*_len`（`services/quiz.py:49-54`、`api/quiz.py:164-177`、`services/quiz.py:1423-1444`），legacy `api.on` 保留旧字段（兼容）；长中文答案不再整条丢（`test_long_cjk_answer_is_truncated_not_dropped`） |
| F10-11 跨账号写 | 文档警告 | ✅ 按要求保留警告（guide §6.1"隐私与账号边界"），`events.emit_async` docstring 也写了；未做账号绑定（作者明确接受） |
| F10-12 install 阻塞事件循环 | 已修 | ✅ `install_plugin` 的 文件安装/reload/`run_lifecycle` 全部 `asyncio.to_thread`（`api/system.py:823,842,858`）；测试 `test_install_endpoint_does_not_block_event_loop` 用 ticker 验证 |
| F10-13 前端丢回执 | 已修 | ✅ `lib/pluginLifecycle.ts` + 6 条 vitest；`PluginsPage` 启停/卸载、`PluginMarketPage` 两种安装按 `lifecycle`/`data_cleanup.cloud` 决定 success/warning；`api.ts` 类型补齐（`PluginLifecycleResult/PluginUninstallResult`、市场回执、`PluginsStatus.lifecycle`） |
| F10-14 ctx `enabled`/只读 | 已修 | ✅ `patch_plugin_enabled` 传 `{"enabled": bool}`（`api/system.py:762-773`），测试断言 context；`hooks.run_lifecycle` 每钩子 `dict(ctx)`（`hooks.py:507-516`），文档改"独立副本" |
| F10-15/16/20/21/24/25/26 | 顺带修 | ✅ 复核成立：errors 快照在 hook 后重取（`_finish_plugin_install:397-412`）；reload 前 `api.close()+hooks.clear()`（`registry.py:1361-1373`）；`status.events.stats` 合并 hooks 计数 + `unhealthy`（`registry.py:1172-1178`）；`emit_async` 锁内 check+登记（`hooks.py:702-723`）；卸载非 404 也进 `finally` 清配置/reload；`describe*` 加锁；`events.emit_async` 先 `has_event_handlers` 短路（`events.py:243-247`） |
| F10-17/18/19/22/23/27 | 未修/文档 | ✅ 按 §8 保持：`upgraded` 语义、`.bak`、enable 触发面、shutdown drain、跨 reload generation、未知事件整包失败、升级旧钩子语义——均 P3 不阻塞；文档已补说明（guide §14） |

**P1 结论：4 条全部真关闭；无一条只是"测试改了"。** 唯一需要说明的边界：F10-1 的保证是
"经 `api.*` 的数据访问在 detach 后拒绝 + 兜底 sweep"，不是"任何直接按路径写盘都绝对不可能"
（Python 线程杀不掉，文档已披露；见 N-3）。

### 9.4 复核中新发现的问题（无新 P0/P1）

#### N-1（P2，修复引入）`grade_all` 中途失败会丢掉"已提交答案"的 `answer.graded`

- **位置**：`backend/src/services/quiz.py:1404-1463`（收集 payload → 最后统一 commit → 再投递）。
- **触发**：统一结算多道题，`grade_answer` 在第 N 题（N≥2）抛错（AI 判题网络失败是最常见来源）。
  每条答案在循环里已经通过 `_enqueue_answer`（`services/sync.py:1412-1450`，内部 `db.commit()`）
  提交了判分结果，但 payload 只存在局部 `notifications` 里；异常直接冒出循环，`_emit_answer_graded`
  永远不执行。
- **复现（探针 B 实测）**：

  ```
  grade_all failed as expected: AI grade failed on 2nd
  answers before: [('q1', 'pending'), ('q2', 'pending')]
  answers after failure (DB committed?): [('q1', 'correct'), ('q2', 'pending')]
  answer.graded events emitted on partial failure: []
  ```

  即 q1 已判分并落库，但监听插件永远收不到 q1 的 `answer.graded`；用户重试结算只会处理 q2
  （q1 已不是 pending），事件永久丢失。修复前（边判边发）不会丢，这是 F10-7 "commit 后再发"
  改法带来的反向缺口。
- **影响**：错题本/术语表/外部上报在"批量判题中途失败 + 重试"场景漏题；属数据完整性问题，不破坏主数据。
- **建议修法**：`grade_all` 改为**逐题提交后立即投递**（`_enqueue_answer` 已 commit，此时发事件安全），
  或循环 `try/except` 收集已提交的 `notifications` 并在 `finally` 里投递；补测试：
  "第 2 题失败 → 第 1 题仍收到事件"（现有 `test_grade_all_failure_emits_nothing` 只 mock 了
  `db.commit` 全失败，没覆盖部分提交）。

#### N-2（P3，文档/测试与实现不一致）"排队上限 256"名存实亡，实际是"在途 8，超出即丢"

- **位置**：`backend/src/plugins/hooks.py:586-588`（`_MAX_PENDING=256`/`_MAX_INFLIGHT=8`）、
  `:702-723`（先抢信号量，抢不到直接丢）；文档 `docs/plugin-developer-guide.md:209` 与 §8 写
  "排队上限 256"。
- **复现（探针 D）**：1 个慢 handler + 1 个快 handler，连发 12 条事件 →
  `queued=8, dropped_backlog=4`，快插件只收到 8/12；`_MAX_PENDING` 分支不可达（在途最多 8）。
- **影响**：突发场景比文档描述更早丢弃（虽然资源边界本身成立，属设计取舍）；`test_queue_limit_drops_and_counts`
  靠 monkeypatch `_MAX_PENDING=1` 才能触发该分支，测的不是真实路径。
- **建议**：要么补真正的排队（提交到 queue、worker 消费），要么把文档/§8 改成"在途最多 8 个批次，
  超出丢弃"；测试按真实机制重写。

#### N-3（P3，残余限制，文档已披露）清尾 sweep 早于 handler 超时窗口，缓存 `Path` 仍能在 sweep 后重建目录

- **位置**：`backend/src/api/system.py:1164-1166`（清理后在 ~1.5s 处 sweep）vs
  `backend/src/plugins/hooks.py:396-441`（单 handler 超时 5s）；文档 `docs/plugin-developer-guide.md:448`
  已写"直接写文件路径仍可能残留"。
- **复现（探针 C）**：handler 在 detach 前缓存 `cached = api.data_dir`，卸载完成/sweep 之后放行，
  `cached.mkdir(parents=True); (cached/"late.txt").write_text(...)` → **目录被重建、文件存在**。
  经 `api.data_dir` 访问则抛 `PLUGIN_DETACHED`（主路径已关闭）。
- **影响**：卸载回执"已清理"仍有极小概率被 >1.5s 的残留线程用裸路径写回；与 F10-1 同源、属已知限制。
- **建议**（可选，不阻塞）：把 `_sweep_plugin_leftovers` 放到后台延迟执行（覆盖 5s 超时窗口）或
  reload 后再扫一次；现有测试只覆盖 `api.*` 路径，可补一条缓存 Path 用例并把"不保证"写进回执。

#### N-4（P3）`answer.graded` 字段不兼容改名，但 `SCHEMA_VERSION` 仍为 1

- `user_answer/correct_answer` → `user_answer_preview/..._len` 是**破坏性改名**（`events.py:80-91`），
  指南却写"字段增删会 +1"（`docs/plugin-developer-guide.md:192`），实现未 +1。
- 由于 F10 尚未发布、无外部消费者，本轮保持 1 可接受；建议指南补一句"F10 为初始版本，发布后
  再按 +1 演进"，避免首个版本就自相矛盾。

#### N-5（P3）关卡侧 `question.presented` 没有去重

- `QuizService.emit_question_presented` 有 `(session,question)` LRU 去重，但
  `study_plan._emit_plan_question_presented`（`services/study_plan.py:2026-2051`）没有；
  `remembered`/`reset_level`/`answer` 每次调用都无条件发（`study_plan.py:2403,2420,2581`）。
  重复点「我记住了」/前端重试同一请求会在队列未被消费前重复发同一道题。
- 影响小（关卡题是幂等通知、消费方可按 question_id 去重）；建议复用 quiz 侧的去重或只在
  `next_question` 变化时发。

### 9.5 交付结论

**F10 可以交付。** 依据：

1. **4 条 P1 经独立探针 + 真业务路径确认全部关闭**（市场安装真跑钩子、卸载 teardown 后事件 0 派发
   且 `api.*` 写盘被拒、`question.presented` 读路径 0 误发、卸载台账被清且手工目录不再可信）。
2. **报告指定的 P2（F10-5/6/7/8）全部关闭**；F10-9/10/12/13/14 同轮修复且验证通过；F10-11 按作者
   决定以文档警告收口。
3. **回归面干净**：F10 67 条、全部插件 461 条、全量后端 703 条、前端 229 条测试全绿；没有发现
   修复引入的新 P0/P1。
4. **唯一的修复引入问题 N-1 是 P2**（批量判题部分失败时丢已提交答案的事件），影响插件侧数据完整性、
   不影响主流程与用户数据；建议本轮顺手改成"逐题提交后立即投递"（改动小），不阻塞交付。
5. N-2/N-3/N-4/N-5 均为 P3：文档措辞/测试覆盖/已知限制，随轮处理即可。

**复核范围声明**：本轮只复核 F10 修复与其直接回归（插件系统 + 事件发射点 + 前端回执），
未复核工作区里 F10 之外的其它未提交改动（`cloud_*`/`sync`/`rag`/`analytics` 等）。

