# 知拾插件系统验收审计报告

> 审计日期：2026-12-07
> 审计对象：当前工作区 `D:\development\projects\zhishi` 的插件系统（后端 / 前端 / plugin-server / 官方插件）。
> 依据文档：`plugin-dev-playbook.md`（F1–F11 主清单）、`plugin-implementation-plan.md`（M0–M8、P1–P5、§9/§10）、`plugin-extension-design.md`、`plugin-a1-contract.md`、`plugin-c2-page-api.md`、`plugin-c6-sdk.md`、`plugin-prompt-skill-api.md`、`plugin-material-pipeline.md`、`plugin-nav.md`、`official-plugin-distribution.md`、`english-wordbook-plugin.md`、各 `review-*-adversarial.md` 的修复状态。
> 审计方式：只读代码 + 只读/可重复测试 + 运行实例 HTTP 探测；**未改代码、未执行 git 操作、未调用真实 LLM**。本文件是本次审计唯一写入文件。
> 结论口径：`PASS`=有测试/代码/运行证据且与条款一致；`PARTIAL`=主链路可用但条款未完全满足或有证据强度缺口；`FAIL`=与条款相反且未被文档登记；`NOT IMPLEMENTED`=条款要求的实现不存在（文档已登记未做的也记此项，并在备注注明）；`未验证`=本环境无法验证。

>
> **2026-12-08 追加**：E3 进程隔离 **v1 已落地**（`explicit` / `allow_unsigned` 插件走
> 子进程 + 5s 硬超时 + 宿主 API 复核），详见文末 §8 与
> [plugin-sandbox-isolation.md](./plugin-sandbox-isolation.md)。本报告 §0/§1/§2/§4 中
> 「E3 未实现 / P5 隔离未交付」的结论是 2026-12-07 审计当时的历史状态，**已过期**；
> 剩余缺口是 OS 级沙箱（seccomp/AppContainer/FS+网络白名单）与资源配额。

---

## 0. 结论摘要

### 0.1 统计

| 结论 | 数量 | 占比 |
|---|---:|---:|
| PASS | 88 | 77.2% |
| PARTIAL | 11 | 9.6% |
| FAIL | 0 | 0% |
| NOT IMPLEMENTED | 13 | 11.4% |
| 未验证 | 2 | 1.8% |
| **合计** | **114** | 100% |

分模块统计：

| 矩阵 | 行数 | PASS | PARTIAL | FAIL | NOT IMPLEMENTED | 未验证 |
|---|---:|---:|---:|---:|---:|---:|
| F1–F11（开发手册） | 28 | 22 | 4 | 0 | 2 | 0 |
| M0–M8（实施方案里程碑） | 27 | 16 | 1 | 0 | 9 | 1 |
| P1–P5（里程碑分组） | 5 | 1 | 4 | 0 | 0 | 0 |
| C2 声明式页面 | 9 | 9 | 0 | 0 | 0 | 0 |
| C6 SDK v2 | 12 | 8 | 1 | 0 | 2 | 1 |
| 资料类型流水线 | 9 | 9 | 0 | 0 | 0 | 0 |
| 官方插件分发 | 8 | 8 | 0 | 0 | 0 | 0 |
| 侧栏入口 | 5 | 5 | 0 | 0 | 0 | 0 |
| 市场审核后台 | 6 | 6 | 0 | 0 | 0 | 0 |
| 英语生词本（reference） | 5 | 4 | 1 | 0 | 0 | 0 |
| **合计** | **114** | **88** | **11** | **0** | **13** | **2** |

### 0.2 能否称「插件系统 v1 交付」

**按「插件系统框架能力」口径：基本可以交付。** 安装/启停/卸载、加载队列与失败隔离、权限门、插件数据（本地 + 跨端同步）、C2 声明式页面（含动态数据、表单、Tina 宿主、扩展槽）、C6 sandbox iframe + SDK v2 主链路、提示词/技能、生命周期与业务事件、资料类型流水线、官方插件预装 + Ed25519 市场签名、侧栏入口、生词本 reference 插件——这些主链路均有测试 + 代码 + 运行实例证据，且没有 FAIL 级缺陷。

**按《plugin-implementation-plan.md》全里程碑口径：不能称 v1 交付。** 硬缺口：

1. ~~**M0 音频 Range / 流式上传未实现**~~ → ✅ 2026-12-08 已补（FileResponse + Range、1MB 分块流式上传）；
2. ~~**M1 player 组件未实现**~~ → ✅ 2026-12-08 已补（播放/逐句跳/AB 循环/空态；逐句时间需后端 ASR 才有真实 cue，当前文本估算占位）；
3. **M3 录音未实现**（Electron 无权限 handler、Android 清单无 `RECORD_AUDIO`、无 WAV 转码）；
4. ~~**M6 的 7 条里 2 条未做**~~ → ✅ 2026-12-08 已补（媒体签名 URL + Range、iframe 错误上报），M6 = 7/7；
5. **F8/F9/F10 的原文验收条款与实现契约偏离**：F8 是"页面维度内存槽位"而非"实体维度异步扩展"；F9 原文 `learning_path/output_format` 未接线（实际只有 `chat` 的 `system/context/rubric`）；F10 原文 `on_startup/on_shutdown` 与 `question.generated` 未实现；
6. ~~**P5 运行时沙箱（E3 进程隔离）未实现**~~ → ✅ v1 2026-12-08（explicit/allow_unsigned 子进程 + RPC；OS 级 FS/网络沙箱仍为后续）；

建议对外表述为：**"插件系统框架 v1 可交付；英语媒体产品线（M0–M3）与进程隔离（E3）未交付"**，不要笼统写"插件系统 v1 已交付"。

---

## 1. 验收矩阵

### 1.1 F1–F11（`plugin-dev-playbook.md` §2）

| 编号 | 条款摘要 | 结论 | 证据（测试 / 代码 / 运行） | 备注 |
|---|---|---|---|---|
| F1-1 | manifest 白名单加 `pages/ui/depends/data_usage/public_routes/entities/platforms/requires/security`；未知字段仍忽略 | PASS | `test_plugin_manifest_extension.py::test_pages_survive_whitelist`、`test_depends_survive_whitelist`、`test_platforms_and_data_usage_survive_whitelist`、`test_unknown_field_still_ignored`；`backend/src/plugins/external.py:455-484` | 10 个用例全过 |
| F1-2 | 依赖环、版本区间非法、platforms 非法拒绝 | PASS | `test_plugin_manifest_extension.py::test_depends_validation`、`test_platforms_validation`；`test_plugin_loader.py::test_cycle_blocks_all_members`；`external.py:243-290`、`loader.py:150-210` | 版本区间另有 6 个语义用例 |
| F1-3 | 包上限 20MB；`ui.bundle` 词法校验 | PASS | `test_plugin_manifest_extension.py::test_zip_limit_is_20mb`、`test_ui_bundle_path_traversal_rejected`、`test_manifest_with_utf8_bom_is_accepted`；`external.py:194-207,274-283` | — |
| F2-1 | 依赖拓扑排序；`queued→loading→loaded→ready`，异常 `failed`，依赖不满足 `blocked` | PASS | `test_plugin_loader.py` 16 用例（`test_topological_order_dependency_first`、`test_missing_dependency_blocks_dependent_only`、`test_version_mismatch_blocks`、`test_blocked_reason_snapshot`）；`loader.py:6-8,117-210`；live `GET /api/v1/system/plugins` 每条含 `state/state_reason` | 状态机与 blocked 级联有单测 |
| F2-2 | 依赖缺失的插件不加载、标 blocked、不阻塞启动 | PASS | 同上；`loader.py:30`（5s 超时）、1393-1424（reload 重挂路由）；live 禁用插件显示 `state=blocked, state_reason=已禁用` | 真实依赖缺失场景由单测构造（实例内无缺依赖插件） |
| F2-3 | 单插件异常/超时失败隔离，不阻塞其它插件 | PASS | `test_plugin_loader.py::test_load_timeout_marks_failed_without_blocking`、`test_load_exception_isolated`；`test_plugin_lifecycle.py::test_lifecycle_timeout_isolated_and_reported`；`loader.py:30`、`hooks.py` 超时/熔断 | — |
| F3-1 | 未声明 `plugin_data` 调 `api.data` → `PLUGIN_PERMISSION_DENIED` | PASS | `test_plugin_data_store.py::test_api_data_requires_permission`、`test_api_data_requires_login`；`test_plugin_permissions.py::test_unlisted_permission_denied`；`api.py:175-188,297-321` | 403 码为 `PLUGIN_PERMISSION_DENIED` |
| F3-2 | `api.data_dir` 需 `storage:write`；内置插件全权限 | PASS | `test_plugin_permissions.py::test_data_dir_requires_storage_permission`、`test_builtin_api_has_all_permissions`、`test_wildcard_permission_grants_all`；`api.py:270-321` | — |
| F3-3 | "社区插件默认没有 `network`" | PARTIAL | `network` 只在 `ALL_PERMISSIONS` 枚举（`api.py:56-73`），**代码里没有 `ctx.http`/外部登录等实际能力，也没有强制点**；`docs/review-p2-adversarial.md` §6.2 已指出 | 现状"默认没有网络"成立，但原因是能力未实现、不是权限强制；文档应写明 network 为预留枚举 |
| F4-1 | 环形 500 行日志、按插件隔离、`limit/since` | PASS | `test_plugin_logs.py` 7 用例；`log_buffer.py:18,46,70` | — |
| F4-2 | `api.log.info` 前端可见；崩溃/超时有 error 行 | PASS | `test_plugin_logs.py::test_plugin_logger_writes_buffer`（`logger.error` 入缓冲）；`registry.py:292,419,433,446,477,500`（加载失败写 error）；`frontend/src/features/settings/PluginsPage.tsx:605-668`；live `GET /api/v1/system/plugins/game-demo/logs` 200（8 行，含"已加载 v0.2.1（信任依据 verified）"） | 前端渲染未做浏览器 E2E |
| F5-1 | `api.data`/`api.state` 读写；契约 §5 用例 1 | PASS | `test_plugin_data_store.py::test_api_data_roundtrip`、`test_api_state_roundtrip`、`test_set_get_roundtrip`；`api.py:311-321`；live `game-demo` 表单 `POST /api/v1/plugins/game-demo/guess` 写入后 `GET /attempts` 读到（count 1→3） | — |
| F5-2 | 未登录抛 `PLUGIN_DATA_NOT_LOGGED_IN`；超 64KB / 超 50MB 拒绝；非法 namespace 拒绝 | PASS | `test_plugin_data_store.py::test_api_data_requires_login`、`test_payload_over_64kb_rejected`、`test_invalid_namespace_rejected`、`test_delete_tombstone_reclaims_quota`；`data_store.py:44-45,88-90,215-219`（`MAX_PAYLOAD_BYTES=64KB`、`MAX_PLUGIN_BYTES=50MB`，超限抛 `PLUGIN_DATA_TOO_LARGE`） | 50MB 无直接"写满拒绝"用例，靠常量 + pull 配额用例（`test_plugin_data_sync.py` monkeypatch `MAX_PLUGIN_BYTES=200`）覆盖 |
| F5-3 | 账号 A 写、账号 B 读不到；`data_dir` 用户级 | PASS | `test_plugin_data_store.py::test_plugin_isolation`、`test_data_dir_user_scoped`、`test_migrate_device_plugin_data_dirs_*`；`test_plugin_english_wordbook.py::test_accounts_are_isolated` | — |
| F6-1 | A1 outbox 合并/退避/批量；只删已确认；游标无 gap | PASS | `test_plugin_data_sync.py` 27 用例（`test_outbox_merge_refreshes_timestamp`、`test_push_failure_backs_off`、`test_push_drains_more_than_one_batch`、`test_delete_skipped_is_kept_and_timestamp_refreshed`、`test_pull_uses_seq_cursor_and_persists_it`）；`data_sync.py:40-41,228-355,381-560` | — |
| F6-2 | 断网恢复 drain；tombstone 不复活 | PASS | `test_plugin_data_sync.py::test_run_scheduled_push_reschedules_when_progress`、`test_run_scheduled_push_does_not_reschedule_without_progress`、`test_pull_delete_marks_tombstone`、`test_pull_keeps_local_newer`；zhixu `test/test_plugin_sync_seq.py` → **13 passed**（`--noconftest`） | 服务端 PG 用例未跑（需 `TEST_DATABASE_URL`） |
| F6-3 | 契约 §5 用例 2：两实例 A 写 B 读（端到端） | PARTIAL | 只有 mock transport 的客户端单测；zhixu 服务在 8769 运行，但本实例 tester 未登录云端账号、且要求不重启实例，**未做两实例/双设备端到端** | 证据强度缺口，非代码失败；见 §4 backlog |
| F7-1 | 页面声明 → 列表/打开显示数据 | PASS | `test_plugin_pages.py` 53 用例；live `GET /api/v1/plugins-ui/pages` 返回 game-demo 的 `game`/`guess`、english_wordbook 的 `wordbook`/`review`；`GET /pages/{id}/{name}` 200 返回组件树；`PluginPage.test.tsx` 3 用例 | 打开后"可播"另见 M1/M2 |
| F7-2 | 侧栏出现；插件禁用后入口消失 | PASS | `frontend/src/features/settings/pluginNav.test.ts` 15 用例、`Sidebar.pluginNav.test.tsx` 12 用例（过滤 disabled/failed/blocked、排序、上限 5、更多、图标回退）；live 禁用 game-demo 后 `GET /plugins-ui/pages` 返回空 | 侧栏为前端单测证据，未做浏览器 E2E |
| F8-1 | 扩展槽声明/校验/前端渲染 | PASS | `test_plugin_extensions.py` 15 用例（槽白名单、`ui_slot` 权限、条目/链接校验、覆盖语义）；live `GET /api/v1/plugins-ui/slots` 返回 `quiz.question.detail`；`QuizQuestionDetailPage.tsx:440` 挂载 `PluginSlot` | — |
| F8-2 | 原文："插件异步写入 → 题目接口返回带上 → 禁用后不再出现；批量合并" | PARTIAL | 实现为**页面维度内存态**（`plugins/extensions.py:1-15` 注释明确"数据存在 PluginAPI 实例上、卸载即消失、与持久化到 plugin_data 的 C3 实体扩展不同"）；无实体扩展持久化、无异步写入、无批量合并；`plugin-implementation-plan.md` §9 已登记"扩展数据 C3 实体维度 + 持久化未做" | 禁用后消失成立；原文其余验收不成立，属设计替换 |
| F9-1 | 已实现的 chat 提示词槽位：权限/信任门、顺序、上限、人设、消毒 | PASS | `test_plugin_prompt_fragments.py` 54、`test_plugin_ai_api.py` 50、`test_plugin_p4_fixes.py` 8；`plugins/prompt_fragments.py`；live `GET /api/v1/plugins-ui/prompts?target=chat` 返回 english_wordbook `chat/system/append` | — |
| F9-2 | 原文："插件声明 `target=learning_path, slot=output_format` → 提示词对应位置出现" | PARTIAL | 未实现：`plugin-prompt-skill-api.md` §9 明确"其它 target 未接线"，实际 slot 枚举是 `system/context/rubric`、target 只有 `chat` 消费；代码 `prompt_fragments.py`/`api.py:494+` | 按 F9 原文 FAIL；按 P4 新文档可算 PASS。文档已换契约，但 playbook 未同步 |
| F10-1 | 生命周期钩子 `on_install/on_enable/on_disable/on_uninstall` + 回执 | PASS | `test_plugin_lifecycle.py` 19 用例；live `PATCH /system/plugins/game-demo {"enabled":false}` 返回 `lifecycle{ok,ran,failed,timed_out,skipped,results,errors,timeout_seconds,budget_seconds}` | 5s 单钩子 / 10s 总预算有测试 |
| F10-2 | 原文："启动钩子超时不阻塞"（`on_startup/on_shutdown`） | NOT IMPLEMENTED | `plugin-implementation-plan.md` §10.2 明确"设计里的 `on_startup`/`on_shutdown`（进程启停）未做"；`hooks.LIFECYCLE_EVENTS` 无对应事件 | 文档已登记 |
| F10-3 | 业务事件 4 个 + 物料 2 个，信封/schema/隔离/熔断 | PASS | `test_plugin_events.py` 38 用例；live `events.supported = document.imported, answer.graded, question.presented, task.completed, material.classified, material.processed`；`test_plugin_event_demo.py` 12 | — |
| F10-4 | 原文："`question.generated` 能改写题目" | NOT IMPLEMENTED | `plugin-implementation-plan.md` §10.2 明确"`question.generated`/`paper.parsed`/`learning_path.generated` 等入库前可改写事件未做" | 文档已登记 |
| F11 | 技能系统：`api.skill` 注册/校验/聊天单选注入/只读接口 | PASS | `test_plugin_skills_chat.py` 23、`test_plugin_prompt_fragments.py` 54；live `GET /api/v1/plugins-ui/skills` 返回 english_wordbook「单词讲解」「背单词」；`TinaSkills.test.tsx` 10 | — |

### 1.2 M0–M8（`plugin-implementation-plan.md` §2）

| 编号 | 条款摘要 | 结论 | 证据 | 备注 |
|---|---|---|---|---|
| M0-1 | 音频路由改 `FileResponse`，长音频拖动可 seek（Range/206） | NOT IMPLEMENTED | `backend/src/plugins/builtin/english/routes.py:121-130` 仍返回整段 `Response(content=...)`；全仓库 english 插件无 `FileResponse`/Range；`papers.py` 无 `get_audio_path()`（`Get-ChildItem` + grep 为空）；live 探测未对音频发 Range 请求（避免大文件） | `plugin-implementation-plan.md:14` 明确"实测带 Range 仍返回 200"是待修问题，当前仍是该状态 |
| M0-2 | 上传改流式落盘，200MB 不 OOM | NOT IMPLEMENTED | `routes.py:103-118` `content = await file.read()` 一次性读入内存 | 同上 |
| M1-1 | `components/player/` + `EntityExtensions` 加 `player` 键；卷子页能播/逐句跳/AB/空态 | NOT IMPLEMENTED | `frontend/src/components/player/` 不存在；`EntityExtensions.tsx` 只有既有 `AudioButton`/`paper.audio` 渲染，无 `player` 分支；`plugin-implementation-plan.md:175` 已承认"没有做 M1 player 布局" | 文档已登记，产品线缺口 |
| M2-1 | C2 页面宿主 + `/plugins/:id/page/:pageName` 路由 | PASS | `test_plugin_pages.py` 53；`frontend/src/components/plugin/PluginPage.tsx`、`routes/index.tsx`；live 页面列表/单页接口 200 | 路由形态与计划 `/plugins/:id/:page` 有差异，是 P3 已文档化变更 |
| M2-2 | 侧栏入口 | PASS | `pluginNav.ts` / `Sidebar.tsx`；`pluginNav.test.ts` 15、`Sidebar.pluginNav.test.tsx` 12；文档 `plugin-nav.md` | — |
| M2-3 | 插件声明页面 → 打开可播（`player` 布局） | NOT IMPLEMENTED | `backend/src/plugins/pages.py:33-34` 明确"刻意不做播放器（C2.1 player 布局）"；`COMPONENT_TYPES`（`pages.py:47`）无 `player` | 依赖 M1 |
| M3-1 | Electron permission handler（录音） | NOT IMPLEMENTED | `desktop/app/electron/main.js` 无 `setPermissionRequestHandler`/media 相关代码（grep 为空） | — |
| M3-2 | Android `RECORD_AUDIO` + `onPermissionRequest` | NOT IMPLEMENTED | `android-probe/app/src/main/AndroidManifest.xml` 只有 `INTERNET`；无 `onPermissionRequest` 代码 | — |
| M3-3 | WAV 16k 转码 | NOT IMPLEMENTED | `frontend/src`、`desktop/app`、`android-probe/app` 无 `MediaRecorder`/`getUserMedia`/转码逻辑（仅 node_modules 类型声明命中） | — |
| M4-1 | `plugin_data`/`plugin_data_outbox` + `api.data`/`api.state` + 用户级 `data_dir` | PASS | `test_plugin_data_store.py` 28；`models/plugin.py`；`api.py:270-321`；live 登录后 game-demo 读写 `api.data` 成功 | — |
| M4-2 | 未登录抛错；换账号隔离；埋点数据能存 | PASS | `test_api_data_requires_login`、`test_plugin_isolation`、`test_accounts_are_isolated`；`data_dir` 用户级用例 | — |
| M5-1 | 独立队列 + LWW/墓碑/游标（客户端） | PASS | `test_plugin_data_sync.py` 27 用例；`data_sync.py:40-41,228-560,752` | 复用通用 `/api/v1/sync/push\|pull` 而非契约 §3 的专用端点，见 §3 文档不一致 |
| M5-2 | 服务端 delete-all / seq 自愈 / 配额 | PASS | zhixu `test/test_plugin_sync_seq.py` **13 passed**；`review-p1-data-adversarial.md` §12 记录 P0-1/P0-2/P1 已修；客户端 `delete_plugin_data_remote`（`data_sync.py:148`）+ 卸载清理（`test_plugin_uninstall_cleanup.py` 10） | zhixu PG 用例 `test_plugin_sync_pg.py` 未跑（无 `TEST_DATABASE_URL`） |
| M5-3 | 验收："两实例 A 写 B 读；断网恢复 drain；tombstone 不复活"端到端 | 未验证 | 客户端单测 + zhixu 纯逻辑单测覆盖；本环境未做双实例/真实云端账号端到端 | 见 §4 |
| M6-1 | C6 token：签发入口需登录会话，绑定 plugin/page/sid/bundle/会话/账号，静态 180s、RPC 300s | PASS | `test_plugin_c6_sdk.py` 46、`test_plugin_c6.py` 129；live `POST /api/v1/plugins-ui/c6/game-demo/index?page=game` 200，`expires_in≈180`、`rpc_expires_in≈300`，返回 `url/token/rpc_token/sid`；`c6.py:70-98` | — |
| M6-2 | iframe sandbox + CSP + 静态 MIME/路径黑名单 | PASS | live bundle 200 且带 `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; ...`、`nosniff`、`no-store`、`Referrer-Policy: no-referrer`；非法 token 静态端点 403（`GET .../c6/game-demo/xxx/ui/index.html`）；tests `test_plugin_c6.py` 路径/黑名单 | — |
| M6-3 | RPC：kind 分离、route/method 精确匹配、限流、体积、超时、审计 | PASS | live `POST /c6/rpc` GET `"/score"` → 200 `{ok:true,data:{best}}`；坏 token → 403；未知 route → 404；GET 调 POST-only → 404；空 body → 400 `PLUGIN_C6_RPC_INVALID`；tests `test_plugin_c6_sdk.py` 全套 | — |
| M6-4 | 媒体验签：签名媒体 URL / Range | NOT IMPLEMENTED | `plugin-c6-sdk.md` §10 明确"没有媒体/文件签名 URL（`media.url`、Range/206）" | 文档已登记 |
| M6-5 | 导航 `openRoute`（同源 `/plugins/` 归一化） | PASS | `C6Frame.test.tsx` 19 用例；`C6Frame.tsx` openRoute 归一化；`plugin-c6-sdk.md` §6 | 前端单测证据 |
| M6-6 | nonce：只对预期首次 load 注入 `c6.init`；二次 load 视为劫持；`c6.token` 刷新带一次性 nonce 并轮换 | PASS | `C6Frame.test.tsx` 19 用例；`C6Frame.tsx`；tests `test_index_reuses_sid_only_for_same_session` | — |
| M6-7 | iframe 错误上报 | NOT IMPLEMENTED | `plugin-c6-sdk.md` §10 明确"没有 iframe 错误上报" | 文档已登记 |
| M6-8 | SDK 静态文件公开 + 中间件例外 | PASS | live `GET /api/v1/plugins-ui/c6/sdk.js` → 200 `text/javascript` 12058B；`main.py:302-309` 精确放行 GET 前缀 + POST `/rpc`；`test_plugin_c6_sdk.py::test_sdk_endpoint_serves_public_javascript` | — |
| M7-1 | 加载队列/拓扑/5s 超时/失败隔离/可观测 | PASS | `test_plugin_loader.py` 16；`loader.py`；live `/system/plugins` 返回 `state/state_reason` | — |
| M7-2 | `/system/plugins` 看到状态；依赖缺失 blocked 不阻塞启动 | PASS | 同上（单测构造依赖缺失）；live 禁用项 `blocked` 原因可见 | — |
| M8-1 | `english-wordbook` 生词本 + SM-2（简化）+ 页面 | PASS | `test_plugin_english_wordbook.py` 84 用例；live english_wordbook 启用后 `GET /plugins/english_wordbook/words` 200（懒播种 3 词）、`/stats` 200；页面 `wordbook/review` 200 | 已迁为预装官方外部插件 |
| M8-2 | 间隔按 ease 变化 | PASS | `test_plugin_english_wordbook.py::test_review_tool_schedules_by_rating_and_tracks_ease`、`test_ease_clamps_to_min_and_max`、`test_status_classification_boundaries`；`english-wordbook-plugin.md` §3.2 | 完整 SM-2 未做（文档 §11 登记） |
| M8-3 | 验收："平板收藏 → 电脑同题带释义"（跨端） | PARTIAL | 数据层有 `api.data`/同步单测，但本环境未做双设备端到端；`english-wordbook-plugin.md` §11 明确"跨端同步依赖 A1/M5" | 依赖 M5 端到端，见 §4 |

### 1.3 P1–P5（`plugin-dev-playbook.md` §3）

| 编号 | 条款摘要 | 结论 | 证据 | 备注 |
|---|---|---|---|---|
| P1 框架地基（F1–F4） | 能声明依赖、按序加载、权限被校验、日志可查 | PASS | F1/F2/F3/F4 全部 PASS/单点 PARTIAL（network 枚举）；`test_plugin_manifest_extension/loader/permissions/logs` 共 39 用例 | — |
| P2 数据层（F5–F6） | 插件数据跨端一致（契约三用例全过） | PARTIAL | F5 PASS；F6-1/F6-2 PASS；F6-3 两实例端到端未验证 | 数据层主体已交付 |
| P3 界面层（F7–F8） | 插件能出页面、能给实体挂扩展 | PARTIAL | F7 PASS；F8 只有页面维度内存槽位，实体异步扩展未做 | — |
| P4 智能层（F9–F10） | 插件能改提示词、能在入库前改数据 | PARTIAL | F9 chat 已接线、原文 learning_path 未做；F10 生命周期/4 事件已做，startup/question.generated 未做 | — |
| P5 开放（C6 SDK/审核/隔离） | 社区插件可安全安装 | PARTIAL | C6/SDK/市场审核/签名 PASS；E3 运行时沙箱未实现；C6 媒体签名/错误上报未做；`plugin-developer-guide.md:141-145` 明确"E1/E3 还没实现" | 文档已诚实登记，但离"安全安装社区插件"仍有距离 |

### 1.4 C2 声明式页面（`plugin-c2-page-api.md`）

| 编号 | 条款摘要 | 结论 | 证据 | 备注 |
|---|---|---|---|---|
| C2-1 | `api.page(name, layout)`、组件白名单、节点/深度/页面上限 | PASS | `test_plugin_pages.py` 53（`test_accepts_all_component_types`、`test_rejects_unknown_component_type`、`test_rejects_too_deep_layout`、`test_page_limit`）；`pages.py:47,78-92`；live `GET /plugins-ui/pages/game-demo/guess` 200 | — |
| C2-2 | 文本安全：控制符/bidi/零宽/孤立代理项/原型链键 | PASS | `test_plugin_pages.py::test_context_value_rejects_newlines_and_bidi_controls`、`test_body_text_allows_newline_but_not_bidi`、`test_text_fields_reject_lone_surrogate`、`test_context_rejects_reserved_object_keys` | — |
| C2-3 | 动态数据 `list`/`stat`、`source.route` 只允许本插件相对路径、页面降级 404 路由 | PASS | `test_plugin_c2_dynamic.py` 63；`test_plugin_pages.py` 路由守卫；`pluginSource.test.ts` 14 | — |
| C2-4 | 动态请求 8s 总超时（含 body）、256KB 流式上限、redirect 拒绝、失败态/重试 | PASS | `pluginSource.test.ts` 14；`test_plugin_c2_dynamic.py`；`review-c2-dynamic-adversarial.md` §9.5"可交付" | — |
| C2-5 | `form` 结构/字段类型白名单/属性白名单/同名去重 | PASS | `test_plugin_c2_forms.py` 98；`PluginForm.test.tsx` 13 | — |
| C2-6 | 表单服务端真实强制：JSON/Origin/64KB/≤10 字段/字段名/值类型；`X-Zhishi-Plugin-Form` | PASS | `test_plugin_c2_forms_http.py` 20；live 负例：嵌套值 400 `PLUGIN_FORM_INVALID`、数组 400、`null` 400、`__proto__` 400、错 Content-Type 400；正常 JSON 200 | 前端/宿主双层校验 |
| C2-7 | `host`/`split`、`plugin_context`、`host_ui` 信任门 | PASS | `test_plugin_host_ui.py` 32；`test_plugin_pages.py` host 用例；live english_wordbook `wordbook` 页含 `host: tina.chat`；`TinaChatPanel.test.tsx`/`TinaPanel.test.tsx` | — |
| C2-8 | `api.extensions(slot, items)` 槽位/条目/链接校验 | PASS | `test_plugin_extensions.py` 15；live `GET /plugins-ui/slots`；前端 `PluginSlot.test.tsx` 3 | — |
| C2-9 | 前端渲染 + 只读接口 + v1 明确不做边界 | PASS | `PluginLayoutRenderer.test.tsx` 25、`PluginPage.test.tsx` 3、`PluginSlot.test.tsx` 3；live `/plugins-ui/pages`、`/slots`、`/extensions/{slot}`；文档 §1.6 明确 v1 不做多步表单/文件上传/自动刷新/CSRF token | — |

### 1.5 C6 SDK v2（`plugin-c6-sdk.md`）

| 编号 | 条款摘要 | 结论 | 证据 | 备注 |
|---|---|---|---|---|
| C6-1 | 签发入口需登录会话；token 绑定 plugin/page/sid/bundle/会话/账号；TTL | PASS | `test_plugin_c6_sdk.py` 46；live index 200（180s/300s） | — |
| C6-2 | iframe `sandbox="allow-scripts"`（不加 same-origin）+ CSP + MIME 白名单 + 路径/黑名单 | PASS | live bundle 响应头（CSP/`nosniff`/`no-store`/`no-referrer`）；`test_plugin_c6.py` 129；`C6Frame.tsx` | — |
| C6-3 | RPC token/route/method/限流/64KB/256KB/10s/审计脱敏 | PASS | `test_plugin_c6_sdk.py` 46；live 200/403/404/400 矩阵 | — |
| C6-4 | token 刷新：宿主重新 index、同会话复用 sid、并发合并 | PASS | `test_plugin_c6_sdk.py::test_index_reuses_sid_only_for_same_session`；`C6Frame.test.tsx` 19 | — |
| C6-5 | nonce：一次性、轮换、非预期 load 不注入 | PASS | `C6Frame.test.tsx` 19；`plugin-c6-sdk.md` §6 | — |
| C6-6 | postMessage 只认 `contentWindow`/`parent`；toast 净化；高度夹取 | PASS | `C6Frame.test.tsx` 19 | — |
| C6-7 | openRoute 同源 `/plugins/` 归一化 | PASS | `C6Frame.test.tsx`；`plugin-c6-sdk.md` §7 | — |
| C6-8 | **媒体验签（签名媒体 URL / Range）** | NOT IMPLEMENTED | `plugin-c6-sdk.md` §10 第 8 条 | 与 M6-4 同一项 |
| C6-9 | **iframe 错误上报** | NOT IMPLEMENTED | `plugin-c6-sdk.md` §10 | 与 M6-7 同一项 |
| C6-10 | 静态 token 不绑定会话（登出后 180s 内仍可读 bundle） | PARTIAL | `plugin-c6-sdk.md` §10 明确"v1 既有取舍，未在本轮改动" | 已文档化残余风险 |
| C6-11 | Android WebView 的 sandbox/postMessage/fetch 行为 | 未验证 | `plugin-c6-sdk.md` §10"未逐一实测"；本环境无 Android 真机 | — |
| C6-12 | SDK 静态文件公开 + 中间件例外 | PASS | live `sdk.js` 200；`main.py:302-309`；tests | 与 M6-8 同一项 |

### 1.6 资料类型流水线（`plugin-material-pipeline.md`）

| 编号 | 条款摘要 | 结论 | 证据 | 备注 |
|---|---|---|---|---|
| MAT-1 | `api.material_kind`：`material` 权限、信任门、全局唯一、撞名只丢类型、上限 | PASS | `test_plugin_material_pipeline.py` 71（`test_material_permission_required`、`test_material_trust_gate_drops_explicit_plugin`、`test_kind_collision_only_drops_kind_not_whole_plugin`、`test_collect_enforces_global_kind_limit`）；live `status.kinds` 返回 material-demo 的 `english_exam_paper` | — |
| MAT-2 | `api.material_handler` + `ctx`（text/llm/quota/timeout/close/account） | PASS | 71 用例（`test_ctx_llm_quota_trust_gate_and_timeout_validation`、`test_ctx_rejects_after_close_or_detach`、`test_handler_timeout_is_isolated_and_ctx_closed`）；`material_pipeline.py` | — |
| MAT-3 | 宿主 LLM 分类（confidence/注入防护/失败重试） | PASS | `test_classify_*` 系列；live 分类流水线统计 `classify_calls=0`（本实例未上传资料，**未触发真实 LLM**，遵守不产生费用的约束） | live 分类调用未验证（避免费用），由 mock 测试覆盖 |
| MAT-4 | 默认只存资料、不写题库 | PASS | `test_handler_success_and_no_question_bank_write`；文档 §5；live `status.material.processed_ok=0` | — |
| MAT-5 | `POST /api/v1/system/plugins/material/reprocess` 回填端点 | PASS | `test_plugin_material_pipeline.py::test_reprocess_api_endpoint`；live `POST .../material/reprocess {"document_id":"does-not-exist"}` → 404 `{"detail":"资料不存在"}` | 正常回填未在真实资料上跑 |
| MAT-6 | `status.kinds` / `status.material` 可观测 | PASS | live 返回 `kinds`（1 条，含 `has_handler/trust/enabled`）与完整 `material` 计数/上限 | — |
| MAT-7 | 事件 `material.classified` / `material.processed` | PASS | `test_material_event_schemas`；live `events.supported` 含两者 | — |
| MAT-8 | 不阻塞解析/上传；worker 存活补员；失败隔离/重试；账号切换 | PASS | `test_schedule_does_not_block_and_is_idempotent`、`test_worker_survives_system_exit_handler`、`test_account_switch_during_handler_discards_result`、`test_classify_error_retries_then_exhausts_and_reprocess` | — |
| MAT-9 | 已知限制已如实登记（进程内状态、重启丢失、无公平配额等） | PASS | `plugin-material-pipeline.md` §9（14 条） | 文档边界清晰 |

### 1.7 官方插件分发（`official-plugin-distribution.md`）

| 编号 | 条款摘要 | 结论 | 证据 | 备注 |
|---|---|---|---|---|
| OFF-1 | 预装复制 + 官方台账 + 自愈（篡改/台账丢失/data-only/源缺失告警） | PASS | `test_plugin_official_distribution.py` 27（`test_preinstall_copies_package_and_writes_official_ledger`、`test_preinstall_self_heals_tampered_code_and_keeps_data`、`test_preinstall_missing_source_is_visible_not_silent`）；`external.py:1198,1203,1238-1301`；live english_wordbook `preinstalled=true, trust=official, official=true` | — |
| OFF-2 | 预装可停用、不可卸载（400 `OFFICIAL_PLUGIN_PREINSTALLED`） | PASS | live `DELETE /api/v1/system/plugins/english_wordbook` → 400 `{"code":"OFFICIAL_PLUGIN_PREINSTALLED"}`；`PATCH enabled` 成功；tests `test_delete_preinstalled_official_is_rejected_with_400`、`test_disable_hook_runs_before_reload` | 已在探测后恢复 disabled 原状态 |
| OFF-3 | 市场 official + Ed25519 签名（版本级、只签 latest） | PASS | `test_market_client_official.py` 15；`plugin-server/tests/test_official.py`（62 passed 内含）；`app/signing.py`；live 市场列表 8 个插件、`official=0`（本实例没有真实 official 版本，**live 未验证签名链路**，由单测覆盖） | — |
| OFF-4 | 客户端安装：同源 download-url、sha256 复核、验签失败降级 verified、跨 id 拒绝 | PASS | `test_market_client_official.py`（篡改/跨 id/跨版本/无公钥/坏公钥/明文远程/loopback 允许/跨源下载拒绝）；`test_plugin_official_distribution.py::test_market_install_endpoint_rejects_cross_id_package` | — |
| OFF-5 | 升级保留 data/、台账 `source=market`、非 official 不能覆盖预装 | PASS | `test_upgrade_replaces_code_keeps_data_and_official_ledger`、`test_non_official_install_cannot_replace_preinstalled_official` | — |
| OFF-6 | 前端官方/预装徽章、预装隐藏卸载 | PASS | `PluginsPage.official.test.tsx` 3 用例 | — |
| OFF-7 | 打包脚本可复现 sha256、zip 去掉自声明 official | PASS | `test_build_script_produces_installable_official_zip`、`test_build_zip_has_no_self_declared_official_field` | — |
| OFF-8 | 未实现边界已登记（自动更新、账号级启停、离线宽限等） | PASS | `official-plugin-distribution.md` §9 | 文档边界清晰 |

### 1.8 侧栏入口（`plugin-nav.md`）

| 编号 | 条款摘要 | 结论 | 证据 | 备注 |
|---|---|---|---|---|
| NAV-1 | 数据只来自 `/system/plugins`；过滤 disabled/failed/blocked/非法 id/非法 page | PASS | `pluginNav.test.ts` 15、`Sidebar.pluginNav.test.tsx` 12；`pluginNav.ts:43,181`；live 禁用插件无 pages | — |
| NAV-2 | 排序（内置先/名称/声明顺序）、上限 5、超出「更多」 | PASS | 同上（含 5+「更多」、恰好 5 不显示） | — |
| NAV-3 | 展示名 `插件名 · 页面 title`、图标白名单/回退 | PASS | `pluginNav.test.ts`；文档 §6 | — |
| NAV-4 | 路由 `/plugins/{id}/page/{name}`、高亮、折叠/移动端复用 | PASS | `Sidebar.pluginNav.test.tsx`（当前路由高亮、折叠窄屏）；移动端抽屉未单独测（文档 §3 复用现有规则） | — |
| NAV-5 | stale-while-revalidate 缓存、focus 刷新、`zhishi:plugins-changed` 事件、请求去重、失败保留 | PASS | `Sidebar.pluginNav.test.tsx`（缓存首帧、去重、事件刷新、失败降级）；`PluginsPage.pluginEvents.test.tsx` 3、`PluginMarketPage.pluginEvents.test.tsx` 2 | — |

### 1.9 市场审核后台（`plugin-server` + `review-nav-admin-adversarial.md`）

| 编号 | 条款摘要 | 结论 | 证据 | 备注 |
|---|---|---|---|---|
| MKT-1 | 上传/审核/下架/恢复/版本管理 | PASS | `plugin-server/tests/test_api.py`、`test_admin.py`（`pytest tests -q` → **62 passed**，真实 PG）；live `GET /api/v1/admin/reviews` 200、`/admin/stats` 200（plugins=8/versions=15/pending=1/approved=14） | — |
| MKT-2 | admin 会话：HttpOnly/SameSite=Lax/8h、服务端吊销 | PASS | `admin.py:19-22,59-60,213-223`；live `POST /api/v1/admin/login {"token":"live-admin"}` 200 → reviews 200 → logout → reviews 401 | — |
| MKT-3 | `Secure` cookie 决策（显式配置/反代头）+ 登录失败限流/失败审计 | PASS | `admin.py:26,97-146,169-177`；review B-P1-1/B-P2-2 已在代码层修复；plugin-server 62 passed | 生产/HTTPS 反代部署仍需按 README 配置 `PLUGIN_SERVER_SECURE_COOKIES`/代理头 |
| MKT-4 | admin 写接口 CSRF/Origin/Referer 校验 | PASS | `admin.py:65-91`；`test_admin_write_endpoints_reject_cross_site_origin`；live 自动化 Bearer 无 Origin 可访问（预期） | — |
| MKT-5 | official 标记/Ed25519 签名/版本级/revoke 清 official | PASS | `plugin-server/tests/test_official.py`；`app/signing.py`；live 不存在插件 404、坏 body 400 | 无真实 official 版本可点，只验证错误分支 |
| MKT-6 | 公开列表/详情/download-url 携带 official/签名 | PASS | live `GET /plugins`、`/plugins/game-demo`（`latest.official=false`、`official_signature=null`）、`download-url`（含 sha256/exp/sig） | — |

### 1.10 英语生词本 reference（`english-wordbook-plugin.md`）

| 编号 | 条款摘要 | 结论 | 证据 | 备注 |
|---|---|---|---|---|
| WB-1 | 预装官方外部插件 + 台账 official | PASS | live `english_wordbook preinstalled=true/trust=official/official_source`；`test_plugin_english_wordbook.py::test_plugin_is_preinstalled_official_external` | — |
| WB-2 | 用满 P2/P3/P4 API：data/state/tool/route/page/prompt/skill/lifecycle/event | PASS | `test_registers_every_surface`、`test_official_status_exposes_pages_skills_and_trust`；`official_plugins/english_wordbook/{__init__,routes,store,tools}.py` | — |
| WB-3 | 页面/技能/提示词/工具运行可用 | PASS | live 启用后 pages `wordbook/review` 200；skills 2 个；prompt fragment 1 条；`GET /words` 200（懒播种 3 词）、`/stats` 200；84 个用例 | 探测后已恢复 disabled |
| WB-4 | SRS：ease/间隔/每日额度/UTC 日界/状态分类 | PASS | `test_review_tool_schedules_by_rating_and_tracks_ease`、`test_ease_clamps_to_min_and_max`、`test_daily_quota_resets_at_utc_midnight`、`test_status_classification_boundaries` 等 | 完整 SM-2 未做（文档 §11） |
| WB-5 | 验收："平板收藏 → 电脑同题带释义"（依赖 M5 跨端） | PARTIAL | 本环境未做双设备端到端；文档 §11 注明依赖 A1/M5 | 见 §4 |

---

## 2. FAIL / PARTIAL 清单

> 无 FAIL（与文档相反的未登记缺陷）项。以下为 PARTIAL / NOT IMPLEMENTED / 未验证项的影响与证据。

### 2.1 交付阻断级（若按全里程碑 v1 验收）

| # | 项 | 结论 | 证据 | 影响 |
|---|---|---|---|---|
| B-1 | M0 音频 Range/流式上传 | ✅ 已补（2026-12-08） | `FileResponse`：206/Content-Range/416；上传 1MB 分块 + staging 原子收编；`test_plugin_english_audio.py` 18 例 | 已可 seek；大文件上传内存有界 |
| B-2 | M1 player 组件 | ✅ 已补（2026-12-08） | `components/player/{types,Player,Timeline}` + `EntityExtensions` player 分支 + C2 `player` 节点；卷子页可播/逐句跳/AB 循环/空态 |
| B-3 | M3 录音 | NOT IMPLEMENTED | Electron `main.js` 无 permission handler；Android 清单只有 INTERNET；无 WAV 转码/MediaRecorder | 跟读/口语评测产品线无法开始 |
| B-4 | M6 媒体验签 + iframe 错误上报 | ✅ 已补（2026-12-08） | media token + `GET /c6/media`（Range）；SDK `mediaUrl`/`reportError` + `POST /c6/error`；67 例 | C6 可签名播放媒体；错误可上报到插件日志 |
| B-5 | P5 运行时进程隔离（E3） | ✅ v1（2026-12-08） | explicit/allow_unsigned 插件走子进程 + JSON-RPC；崩溃/超时隔离、不可 import 宿主模块；同用户/同 FS、无资源/网络配额仍为残余风险（`docs/plugin-sandbox-isolation.md`） | 可信插件进程内不变；不可信插件不再直接拿宿主 DB/Session |

### 2.2 验收条款偏离（实现是另一套已文档化的设计，需改验收口径）

| # | 项 | 结论 | 证据 | 影响 |
|---|---|---|---|---|
| P-1 | F8 实体维度异步扩展 | PARTIAL | `plugins/extensions.py:1-15`；`plugin-implementation-plan.md` §9 | 题目实体接口不会带插件异步写入的数据；只有宿主页面槽位可用 |
| P-2 | F9 `learning_path/output_format` | PARTIAL | `plugin-prompt-skill-api.md` §9；`prompt_fragments.py` | 原文验收点不存在；实际 chat 提示词能力可用 |
| P-3 | F10 `on_startup/on_shutdown`、`question.generated` 改写 | NOT IMPLEMENTED | `plugin-implementation-plan.md` §10.2 | 无进程启停钩子、无入库前改写事件；有 4 个通知型业务事件 |
| P-4 | F3 `network` 权限强制 | PARTIAL | `api.py:56-73`；`review-p2-adversarial.md` §6.2 | "默认没有 network"成立但无强制点；`network` 只是预留枚举 |

### 2.3 证据强度/环境缺口

| # | 项 | 结论 | 证据/原因 | 建议 |
|---|---|---|---|---|
| V-1 | F6-3 / M5-3 两实例端到端 | 未验证 | 本实例 tester 未登录云端账号；不重启实例；只有 mock transport 单测 + zhixu 13 个纯逻辑单测 | 在测试服两实例/两设备上用真实账号跑一次 A 写 B 读 + 删后不复活 |
| V-2 | M8-3 / WB-5 双设备生词本带释义 | PARTIAL | 同上 | 同 V-1 |
| V-3 | C6 Android WebView | 未验证 | 无 Android 真机；文档 §10 自认未实测 | APK 单独验证 sandbox/postMessage/fetch |
| V-4 | C6 官方签名市场链路 live | PASS（单测）/live 未验证 | 市场实例 8 个插件 `official=0`，无真实 official 版本 | 用 `generate_plugin_signing_key.py` + 管理员标记一个测试版本做一次真实安装 |
| V-5 | MAT-3 真实 LLM 分类 | 未验证（避免费用） | 本实例未上传资料、未调分类/LLM；由 71 个 mock 测试覆盖 | 在隔离测试账号上传一篇小资料验证分类+handler（会产生一次 LLM 费用，需授权） |
| V-6 | 前端侧栏/页面浏览器 E2E | PASS（单测）/未浏览器验证 | 仅 vitest；无 Playwright 运行 | 补一条 Playwright 打开插件页/侧栏入口的冒烟 |

---

## 3. 文档与实现不一致处

> 建议"改文档"为主（代码行为是已验收的现状），个别建议"改代码"。

| # | 文档位置 | 文档声称 | 实际 | 建议 |
|---|---|---|---|---|
| D-1 | `plugin-developer-guide.md:112-124` | `api.data.set/get/list/delete` 标「📋 未实现」 | 已实现（`data_store.py` + 28 用例）；只有 `api.data.list` 签名/返回与 A1 契约略有差异（返回 `record_id/payload`） | **改文档**：去掉未实现标记，补真实签名 |
| D-2 | `plugin-developer-guide.md:141-145` | "E1（权限强制）与 E3（进程隔离）还没实现" | E1 大部分已实现（plugin_data/ui_page/host_ui/prompt/skill/material/events 均有 `require`）；E3 仍未实现；`network` 无强制点 | **改文档**：改为"E1 已按能力落地（network 为预留）；E3 未实现" |
| D-3 | `plugin-implementation-plan.md` §2 M0–M8 表 | 只列"内容/人天/验收"，未标落地状态；§9 只承认 M1/M6（当时）未做 | M0/M1/M3 未做、M2 部分、M6 5/7；§10/§11 之后 M4/M5/M6/M8 已落地，但表未更新 | **改文档**：给 M0–M8 加"状态"列（同 §9 的写法），明确 M0/M1/M3 未交付 |
| D-4 | `plugin-implementation-plan.md` §2 M6 "SDK §9 七条全过" | `plugin-c6-sdk.md` 当前 §9 是"调试与排错"，没有"七条"清单；且媒体签名/错误上报未实现 | M6 实际 5/7 | **改文档**：把"七条"替换为可验收的 7 条清单或改口径为"5/7 + 已知未实现两项" |
| D-5 | `plugin-dev-playbook.md` F8/F9/F10 验收段 | F8 异步实体扩展、F9 `learning_path/output_format`、F10 `on_startup`/`question.generated` | 实现已换成 P3/P4 文档的契约（页面槽位 / chat 槽位 / 4 个通知事件 + install 生命周期） | **改文档**：F8–F10 验收段改为"以 `plugin-c2-page-api.md` / `plugin-prompt-skill-api.md` / `plugin-implementation-plan.md` §10 为准"，避免后来者按旧条款验收 |
| D-6 | `plugin-a1-contract.md` §3 | 客户端通过 `POST/GET /api/v1/me/plugins/data` 专用端点同步 | 客户端实际用通用 `/api/v1/sync/push\|pull` + `plugin:<id>:<ns>` 表名（`data_sync.py:40-41`）；只有 `DELETE /me/plugins/{id}/data` 用了契约端点 | **改文档**：契约 §3 标注"已被通用 sync 协议替代"，或补一节说明实际 JSON/游标（`since_seq`） |
| D-7 | `plugin-a1-contract.md` §6 | "不复用业务 `sync_outbox`" | 客户端确实用独立 `plugin_data_outbox`，但复用了通用 sync **HTTP 端点**；表述易误解 | **改文档**：区分"表独立/端点复用" |
| D-8 | `plugin-dev-playbook.md` §5 回归 | 期望 `pytest` 256 passed、`vitest` 198 passed | 当前 **1269 passed / 2 skipped**、**348 passed（37 files）** | **改文档**：更新基线数字 |
| D-9 | 任务/文档中的命令 `cd backend; .venv\Scripts\python.exe` | 假设 `backend/.venv` 存在 | 仓库只有根 `.venv`（`backend/.venv` 不存在，实测 False）；实际用 `D:\development\projects\zhishi\.venv\Scripts\python.exe` | **改文档/脚本**：统一 venv 位置或提供 `scripts/test-backend.ps1` |
| D-10 | `review-material-pipeline-adversarial.md` | 只有"不建议交付/必修"清单，**没有修复状态表** | 代码/测试（71 用例）显示 P1 项已落地，但文档未回填 | **改文档**：补"修复状态"一节（对齐其它 review 报告） |
| D-11 | `review-nav-admin-adversarial.md` §6 | "审核后台只在本机 127.0.0.1 单人内网可交付，外网/HTTPS 反代前必须先修" | 代码已补 Secure 决策/会话吊销/登录限流/CSRF；文档无修复状态表 | **改文档**：补修复状态 + 外网部署清单 |
| D-12 | `plugin-implementation-plan.md` §11 路径 | 仍写 `backend/src/plugins/builtin/english_wordbook/`（有 P5 注记） | 实际在 `backend/official_plugins/english_wordbook/` | 已有注记，建议正文表格直接改路径，避免误读 |
| D-13 | `plugin-c2-page-api.md` §1.6 #8 | "表单提交后不会自动刷新" | 与前端实现一致（无刷新） | 无需改 |
| D-14 | `plugin-c6-sdk.md` §5.1 | `static token 默认 180s、硬上限 300s`；`rpc 300s` | live 实测 180/300 | 一致，无需改 |

**建议优先改的文档**：D-3/D-4/D-5（里程碑与验收口径）、D-1/D-2（开发者指南现状）、D-6（A1 契约同步协议）、D-9（测试命令）。

---

## 4. 未实现 / 未验收项（backlog，不粉饰）

### 4.1 代码未实现（必须列入 backlog）

1. **M0 音频 Range + 流式上传**：`english/routes.py` 改 `FileResponse` + 支持 `Range`（206）、上传 `shutil.copyfileobj` 流式落盘；补 `papers.get_audio_path()`；补 200MB 上传/seek 测试。
2. **M1 player 组件**：`components/player/{types,timeline,wav,useRecorder,PlayerLayout}` + `EntityExtensions` player 分支 + C2 `player` 布局组件；补前端空态/未知布局/AB 循环测试。
3. **M3 录音**：Electron `setPermissionRequestHandler`、Android `RECORD_AUDIO`+`onPermissionRequest`、WAV 16k 转码；拒绝权限只禁用录音。
4. **M6 媒体签名 URL + Range**：`api.media.url`/签名端点（TTL、绑定插件/用户、支持 Range），C6 `<audio>` 可用。
5. **M6 iframe 错误上报**：iframe `window.onerror`/unhandledrejection → 宿主 postMessage → 插件日志/设置页。
6. **P5 E3 进程隔离**：子进程 + 权限/资源限制 + 网络/FS 边界；在此之前社区插件只应装可信来源（文档已写明）。
7. **F8 实体维度扩展持久化 + 异步写入 + 批量合并**（若产品仍需要）。
8. **F9 其它 target 接线**：`task`/`grading`/`question_gen` 实际消费。
9. **F10 `on_startup/on_shutdown`、`question.generated`/`paper.parsed`/`learning_path.generated` 入库前改写事件**。
10. **F3 `network` 强制点**：在提供 `ctx.http`/外部登录时同步实现，或从权限表移除。
11. **A1 契约对齐**：若仍要求 `POST/GET /me/plugins/data` 专用端点，需实现/迁移；否则改契约（见 D-6）。

### 4.2 本环境未验收（需补测试环境）

- M5 两实例 A 写 B 读 + 删除不复活（真实 zhixu 账号/双实例）；
- M8/生词本双设备同步；
- C6 Android WebView sandbox/postMessage/fetch；
- C6 市场 official 签名版本真实安装（本实例市场 0 个 official）；
- 物料真实 LLM 分类（本次遵守"不产生费用"，仅 mock 测试）；
- 前端侧栏/插件页面浏览器 E2E（当前只有 vitest）。

### 4.3 已知残余风险（文档已登记，不算本轮缺陷）

- 插件与宿主同进程、完全可信；`verified` 只是安装时 sha256；official 不防本地写权限攻击者；
- C6 静态 token 不绑会话；CSP 不阻止 iframe 自导航；`ACAO: null` 放大 token 泄漏；无分布式限流；
- A1：30 天墓碑 + 离线 >30 天设备可能复活已删数据；seq 重置无 epoch 检测；混合集群降级流量放大；`data_dir` 迁移仍挂在 `api.data_dir` 访问上（插件不得缓存 Path）；
- 卸载后缓存 Path 仍可能在 sweep 后重建目录（文档已披露）；`grade_all` 曾丢部分事件（已补 commit 后投递 + 部分失败测试）；
- 市场审核后台外网/HTTPS 反代部署需按 README 配 `Secure`/代理头，本机内网已验证。

---

## 5. 各 review 报告修复状态（验收证据，不重复审计残余风险）

| review 文档 | 修复状态（摘要） | 本次验收影响 |
|---|---|---|
| `review-p1-data-adversarial.md` | P0-1/P0-2/P1-1/P1-2/P1-3/P1-5/P1-6 已修；P1-4 部分修（触发点仍在 `api.data_dir`）；P2 若干未修（墓碑 30 天、seq 重置、降级流量、pull 重建等，已写入 §12.2 发布说明） | M5/数据层 PASS 依据；V-1 端到端仍缺 |
| `review-p2-adversarial.md` | 上游数据层审计；主要 P0/P1 后被 p1-data 复审重开并修复；以 p1-data 为准 | 历史证据 |
| `review-p3-ui-adversarial.md` | §8：P1/P2 全修；P3-10（host_ui 缺权限整包失败，有意）、P3-14（icon 未渲染）未修 | C2 页面 PASS 依据 |
| `review-c2-forms-adversarial.md` | §9：P2-1/P2-2/P2-3 + P3 低成本项已修；服务端表单强制已落地 | C2-6 live 负例复核通过 |
| `review-c2-dynamic-adversarial.md` | §9.5：P1-1/P2-1/P2-2 关闭，可交付；剩余非阻断 P3 | C2-3/C2-4 PASS 依据 |
| `review-c6-adversarial.md` | P2-1 修复；CORS 存量问题在文档 §7 登记；C6 可交付（附残余） | C6-2 PASS 依据 |
| `review-c6-sdk-v2-adversarial.md` | 二轮修复完成；§10 明确 6 类残余（媒体签名/错误上报/静态 token/Android 等） | M6 5/7 依据 |
| `review-p4-prompt-skill-adversarial.md` | P4-1…P4-12 全部关闭；P3 展示类遗留（设置页技能/片段展示、chip icon 等） | F9-1/F11 PASS 依据 |
| `review-p4-f10-adversarial.md` | §8/§9：P0/P1 关闭；新发现 N-1（`grade_all` 部分失败丢事件）已由 `test_grade_all_partial_failure_keeps_committed_question_event` 锁定修复 | F10-1/F10-3 PASS 依据 |
| `review-english-wordbook-adversarial.md` | 三轮闭环 N1/N3/N4 修复；可作 reference 交付（前提：插件尚未发布、无旧 key 数据） | M8/WB PASS 依据 |
| `review-english-learning-adversarial.md` | §10：P1-1/P1-2/P1-3/P2-1 已修；P2-4 部分修 + 文档锁定；其余 P3 记录 | WB-4/WB-5 依据 |
| `review-official-dist-adversarial.md` | §7：P1-1…P1-4 全修 + P2 关键项修；残余 official 边界/自动更新等已写 §9 | OFF PASS 依据 |
| `review-nav-admin-adversarial.md` | 侧栏可交付；审核后台 Secure/吊销/登录限流/CSRF 已在代码验证（无修复状态表，见 D-11） | NAV/MKT PASS 依据 |
| `review-material-pipeline-adversarial.md` | **报告无修复状态表（文档缺口）**；代码/71 用例覆盖了 P1 项（worker BaseException、重试、账号校验、prompt 上限） | MAT PASS 依据，但需补文档 |

---

## 6. 复现命令附录

> 说明：本仓库 `backend/.venv` 不存在，实际使用仓库根 `.venv`；`plugin-server` 用根 `.venv`；zhixu 用 `tinacode/.venv`。

### 6.1 后端全量

```powershell
cd D:\development\projects\zhishi\backend
D:\development\projects\zhishi\.venv\Scripts\python.exe -m pytest tests -q -p no:cacheprovider
# → 1269 passed, 2 skipped, 2 warnings in 313.51s (2026-12-07)
```

### 6.2 市场端（真实 PostgreSQL）

```powershell
cd D:\development\projects\zhishi\plugin-server
$env:PLUGIN_SERVER_TEST_DATABASE_URL="postgresql://plugin_market:plugin_market_dev_2026@127.0.0.1:5432/plugin_market_test"
D:\development\projects\zhishi\.venv\Scripts\python.exe -m pytest tests -q -p no:cacheprovider
# → 62 passed in 24.48s
```

### 6.3 前端

```powershell
cd D:\development\projects\zhishi\frontend
npx tsc -b            # → exit 0
npx vitest run        # → 37 files / 348 tests passed (12.19s)
```

### 6.4 zhixu 插件同步（可选，M5 服务端证据；本仓库外）

```powershell
cd D:\development\projects\tinacode\zhixu-backend
D:\development\projects\tinacode\.venv\Scripts\python.exe -m pytest test/test_plugin_sync_seq.py --noconftest -q -p no:cacheprovider
# → 13 passed
# PG 用例 test/test_plugin_sync_pg.py 未跑（需要独立 TEST_DATABASE_URL）
```

### 6.5 运行实例探测（登录后只读为主，探测后恢复原状态）

```python
# 后端 17780
import httpx, time, json
c = httpx.Client(base_url="http://127.0.0.1:17780", timeout=30.0)
c.post("/api/v1/auth/login", json={"username": "tester", "password": "Test123456"})
c.get("/api/v1/system/plugins")                       # builtin/external/kinds/errors/hooks/events/ui_slots/material
c.get("/api/v1/plugins-ui/pages")
c.get("/api/v1/plugins-ui/pages/game-demo/game")
c.get("/api/v1/plugins-ui/slots")
c.get("/api/v1/plugins-ui/skills")
c.get("/api/v1/plugins-ui/prompts", params={"target": "chat"})
c.get("/api/v1/system/plugins/game-demo/logs")

# C6（需先把 game-demo 置 enabled=true，再恢复 false）
c.patch("/api/v1/system/plugins/game-demo", json={"enabled": True}); time.sleep(2)
idx = c.post("/api/v1/plugins-ui/c6/game-demo/index", params={"page": "game"}).json()
c.get(idx["url"])                                    # 200 HTML + CSP sandbox
c.get("/api/v1/plugins-ui/c6/sdk.js")                # 200 JS
c.post("/api/v1/plugins-ui/c6/rpc", content=json.dumps(
    {"token": idx["rpc_token"], "route": "/score", "method": "GET"}),
    headers={"Content-Type": "text/plain;charset=UTF-8"})   # 200
c.post("/api/v1/plugins-ui/c6/rpc", content=json.dumps(
    {"token": "bogus", "route": "/score", "method": "GET"}),
    headers={"Content-Type": "text/plain;charset=UTF-8"})   # 403
c.patch("/api/v1/system/plugins/game-demo", json={"enabled": False})

# 官方预装：english_wordbook 临时 enabled=true 验证后恢复 false
c.patch("/api/v1/system/plugins/english_wordbook", json={"enabled": True}); time.sleep(2)
c.get("/api/v1/plugins-ui/pages/english_wordbook/wordbook")
c.get("/api/v1/plugins/english_wordbook/words", params={"limit": 3})
c.get("/api/v1/plugins/english_wordbook/stats")
c.delete("/api/v1/system/plugins/english_wordbook")   # 400 OFFICIAL_PLUGIN_PREINSTALLED
c.patch("/api/v1/system/plugins/english_wordbook", json={"enabled": False})

# 市场 8790
m = httpx.Client(base_url="http://127.0.0.1:8790", timeout=20.0)
m.get("/api/v1/plugins", headers={"Authorization": "Bearer live-dev"})
m.get("/api/v1/plugins/game-demo", headers={"Authorization": "Bearer live-dev"})
m.get("/api/v1/plugins/game-demo/versions/0.2.1/download-url", headers={"Authorization": "Bearer live-dev"})
m.get("/api/v1/admin/reviews", headers={"Authorization": "Bearer live-admin"})
m.get("/api/v1/admin/stats", headers={"Authorization": "Bearer live-admin"})
```

### 6.6 探测到的实例状态（探测前 / 探测后一致）

- `GET /api/v1/system/plugins`：builtin=1（english, ready）；external=6：`data-demo/demo-lab/english_wordbook/game-demo` 均 `enabled=false, state=blocked, state_reason=已禁用`，`hello-log`、`material-demo` 为 `enabled=true, state=ready`；`errors=[]`；`kinds=1`（`english_exam_paper`，material-demo）；`ui_slots=[quiz.question.detail]`；`events.supported=6`；`material` 计数全 0。
- 探测中临时启用 `game-demo`、`english_wordbook` 验证 C2/C6/技能/提示词/日志/预装卸载保护，**探测后均已 `PATCH enabled=false` 恢复原状态**（config.yml `plugins.external` 两项均为 false）。实例数据目录为 `C:\Users\qiqi\AppData\Local\Temp\zhishi-p1-test`（非仓库 `storage/`），探测产生的测试数据不影响仓库。

---

## 7. 结论与建议

1. **可以交付的部分**：插件框架（安装/启停/卸载、加载队列、权限、日志、数据本地+跨端、C2 页面/动态/表单/宿主/扩展槽、C6 SDK v2 主链路、提示词/技能、生命周期/事件、物料流水线、官方分发/签名、侧栏、市场审核后台、生词本 reference）。这套能力足以支撑「插件能装、能管、能出页面、能存数据、能改提示词」的框架 v1，且没有 FAIL 级缺陷。
2. **不能计入 v1 的部分**：M0/M1/M3 媒体产品线、M6 媒体验签/错误上报、E3 进程隔离；以及 F8/F9/F10 的原文验收条款（实现是另一套已文档化的契约）。
3. **交付前必须补的 5 件事**（按优先级）：
   - ① 文档口径收口：给 `plugin-implementation-plan.md` M0–M8 加状态列并明确 M0/M1/M3 未交付；把 playbook F8–F10 验收段改为指向 P3/P4 新契约；修 `plugin-developer-guide.md` 的"api.data 未实现/E1 未实现"；统一 venv 命令与测试基线数字（1269/348）。
   - ② M6 口径与实现二选一：要么补媒体签名 URL + Range + iframe 错误上报，要么把 M6 验收改为"5/7，两项未实现"并列入 backlog。
   - ③ 补 M5 两实例端到端验收（真实 zhixu 账号/双实例 A 写 B 读 + 删除不复活），这是 P2 数据层"契约三用例全过"的唯一缺口。
   - ④ 给 `review-material-pipeline-adversarial.md` 补修复状态表，避免"审计说不能交付、代码已修"的文档矛盾；`review-nav-admin` 同样补修复状态与外网部署清单。
   - ⑤ 在 README/发布说明写清"插件系统 v1 能力边界"：媒体产品线（M0–M3）未交付、E3 未实现、社区插件当前只应装可信来源、C6 两项未实现；避免对外宣称"完整 v1"。

---

*本报告为只读验收产物：未修改仓库代码、未执行 git 操作、未调用真实 LLM；唯一写入文件为本报告。*


---

## 4. 后续文档修订（2026-12-07 晚）

验收后已按本报告 §3 修订文档（代码行为不变）：

- plugin-developer-guide.md：§3 去掉「api.data/api.state 未实现」，补真实签名/权限/隔离/同步说明；§4 更正 E1（已按能力落地）/E3（仍未实现）口径
- plugin-implementation-plan.md：M0–M8 增加「状态（2026-12-07）」列；M0/M1/M3 标未交付；M6 口径改为 SDK v2 主链路 5/7；补对外表述建议
- 
eview-material-pipeline-adversarial.md：增加「修复状态」表（P1 全修、P2 关键项修复、P2-8 遗留）
- 
eview-nav-admin-adversarial.md：增加「修复状态」表（A/B 全部 P1/P2 已修 + Origin 校验）


---

## 5. M5 双实例端到端验收（2026-12-07 晚）

原报告 V-1（「F6-3 / M5-3 两实例端到端」未验证）已补齐。用两个独立数据目录的客户端实例
（B: `17781` Web；C: `17782` Android）登录同一 zhixu 测试账号，安装同一个 `plugin_data` 探针插件：

| 用例 | 结果 | 证据 |
|---|---|---|
| 两实例 A 写 B 读 | ✅ PASS | B `POST /plugins/m5-probe/put` → B `POST /system/plugins/data/sync`（push 1）→ C sync（pull applied 1）→ C `GET /plugins/m5-probe/get` 返回 `{v:42}` |
| tombstone 不复活 | ✅ PASS | B `POST /del` → push 1 → C pull（deleted 1）→ C get `null`；再各同步一轮仍 `null` |
| 断网恢复 drain | ✅ PASS | 断开隧道后 B 写入 + sync → `push.ok=false`；恢复隧道后 sync → `push.pushed=1`、C pull applied 1、C 读到 `{v:42}` |

**过程中确认的宿主约束（不是缺陷，但需要写进文档/验收口径）**：
zhixu 按平台限制同时在线设备数（Web=1 / Android=2 / 安装版=1），**两台都声明 Web 会互相踢下线**
（第二台登录后第一台 `sync/push` 返回 401）。双设备同步验收必须使用**不同平台**（如 Web + Android）。

至此 M5 的验收条款「两实例 A 写 B 读 / 断网恢复 drain / tombstone 不复活」全部有真实环境证据；
仍未覆盖的是「断网期间进程重启后 outbox 持久化」与「服务端多副本一致性」。


---

## 7. M0 / M6 补测（2026-12-08）

原报告 B-1（M0 音频 Range/流式上传）与 B-4（M6 媒体签名 + iframe 错误上报）已补：

| 项 | 结果 | 证据 |
|---|---|---|
| M0 音频 Range | ✅ | `FileResponse` 206/Content-Range/416；`test_plugin_english_audio.py` 18 例 |
| M0 流式上传 | ✅ | 1MB 分块 + staging 原子收编 + 失败清理；假 UploadFile 证明无整块 read |
| M6 签名媒体 URL | ✅ | media token（plugin/bundle/300s、与 static/rpc 互斥）；Range 206/416；MIME/穿越/跨插件/伪造均拒绝 |
| M6 iframe 错误上报 | ✅ | SDK `reportError` + 自动 onerror → `POST /c6/error` 204；限长/净化/限流/写日志+audit |
| 测试 | ✅ | `test_plugin_c6_sdk.py` 67 passed；`test_plugin_c6.py` 128 passed；后端全量 **1307 passed / 3 skipped**；市场 62 passed |

**剩余未交付**：M1 player 组件、M3 录音；F8/F9/F10 口径偏离与 M8 双设备 e2e 仍遗留。


---

## 8. E3 进程隔离 v1 补测（2026-12-08）

原报告 B-5 / P5「E3 运行时沙箱未实现」已补 **v1**（信任分层 + 子进程 + 硬超时）：

| 项 | 结果 | 证据 |
|---|---|---|
| 信任分层 | ✅ | `explicit` / `allow_unsigned` → 子进程；内置 / `official` / `verified` 仍进程内（`plugins/sandbox/client.py::SANDBOX_TRUST_BASES`、`registry._load_external` 分支） |
| 子进程加载与 RPC | ✅ | `python -I sandbox/runner.py` + JSON-lines；route/tool/hook/event/lifecycle/延迟注册/反向数据调用（`docs/plugin-sandbox-isolation.md` §4） |
| 元数据复核不绕过信任门 | ✅ | 子进程只上报声明，宿主用真 `PluginAPI` 重放：explicit 的提示词/技能/host 页面/C6/资料类型照旧被丢弃 + warning |
| 不 import 宿主 / 拿不到 DB | ✅ | 子进程 `import src.core.database` / `src.core.config` / `src.plugins.registry` → ModuleNotFoundError；`api.data`/`api.state`/`api.data_dir` 走 RPC 回宿主 |
| 崩溃隔离 | ✅ | `os._exit(7)` 后宿主存活、其它插件正常、该插件 `state=failed`；`status.external[].isolation` 可见 pid/失败原因 |
| 5s 超时隔离 | ✅ | `GET /hang`（sleep 30）→ ~5s 后 503；子进程被杀、标 failed；后续调用 fail-fast |
| 卸载 / 停用 / 重启 | ✅ | `detach_plugin` / `reload` 停子进程（Windows `taskkill /T` 杀进程树）；`reload` 可把崩溃插件重新拉起 |
| 生命周期 / 业务事件 | ✅ | 沙箱内 `on_install` / `on_event` 正常（经 RPC 派发，写 data_dir + 插件日志） |
| 测试 | ✅ | 新增 `test_plugin_sandbox.py` 17 例 + `tests_plugins/sandbox-demo/`；`pytest tests -k plugin` 1110 passed / 3 skipped（含原有信任门用例，`test_plugin_p4_fixes.py` 全绿）；完整后端全量 `pytest tests` = 1375 passed / 3 skipped |

**仍不成立 / 剩余缺口（不要宣传"完全隔离"）**：子进程与宿主**同一 OS 用户、同一
文件系统**，可读写用户文件、可起进程/联网；无 seccomp/AppContainer、无资源配额、
无 FS/网络白名单；PyInstaller 打包 exe 与 Android 无解释器 → 不可信插件 fail-closed
不加载。完整清单见 [plugin-sandbox-isolation.md](./plugin-sandbox-isolation.md) §2 / §9。

---

## 9. 英语卷子资料流水线 + Tina 工作台（2026-12-08）

| 项 | 结果 | 证据 |
|---|---|---|
| 英语卷子接入资料流水线 | ✅ | `builtin/english/exam_paper.py` 注册 `english_exam_paper` + handler：LLM 抽取 → `api.data`（幂等/降级/64KB 裁剪）；`GET /papers/imported[/{doc}]`；22 用例（mock LLM，无费用）；demo 类型改 `demo_english_paper` 避免撞名 |
| M1 player | ✅ | 卷子音频 `Player`：播放/进度/倍速/逐句跳/AB 循环/空态；C2 `player` 节点；前端 118 相关用例 + 后端 92 用例 |
| Tina 工作台 | ✅ 本机浏览器实测 | `/tina` 新入口；问候 + 2×2 快捷卡；图片/资料上传；对话保留；学习/刷题/资料/知识图谱四画布；放大整页；详见 `docs/tina-workspace.md` |
| 浏览器实测 | ✅（桌面 + 390×844） | 四画布打开、刷题 6 步向导建真实会话、伴读读文/存 tip 同步、图谱缩放/节点问 Tina、资料上传成功；截图见 `logs/` |
