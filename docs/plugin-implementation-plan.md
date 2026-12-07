# 插件系统实施方案（v1）

> 来源：三轮评审 + 三个 agent（工程/产品/媒体）的独立方案合成。
> 相关文档：设计 [plugin-extension-design.md](./plugin-extension-design.md) · A1 契约 [plugin-a1-contract.md](./plugin-a1-contract.md) · C6 SDK [plugin-c6-sdk.md](./plugin-c6-sdk.md) · 英语 [english-plugin-assessment.md](./english-plugin-assessment.md)

## 0. 这一版改了什么（相对最初的排期）

| 变化 | 原因 |
|---|---|
| **先做「听力播放器」，不先做 A1** | 播放器用本地 `data_dir` 就能跑通，能最快验证 C2 新链路；A1 是框架线，可以并行 |
| **基础听力走 C2 `player`，不走 C6** | C6 里 `<audio>` 带不了 token、无 cookie、无 Range；C2 用会话 cookie 天然可播 |
| **C6 缩小到"录音/波形/评分"** | 与 C2 播放器重复的功能不做；C6 只做 C2 表达不了的交互 |
| **英语套件不一次铺 5 个插件** | 4 个依赖未实现的能力，会变成空壳；先做 1 个完整垂直切片 |
| **音频路由先修 Range** | 现在整段 `Response`，长音频 seek 会整段下载（实测带 Range 仍返回 200） |
| **SDK 文档 v2** | v1 有 `fetch` 路径拼错、媒体鉴权缺失、nonce 矛盾等硬伤，已重写 |

## 1. 两条线并行

```
产品线：听力播放器 ──► 跟读录音 ──► 生词本 ──► 真题卷
框架线：Range/流式 ──► C2 player 布局 ──► A1 数据 ──► C6 SDK ──► 加载队列
```

**汇合点**：生词本需要 A1；真题卷需要 B1/B2；C6 需要 token + media。

## 2. 里程碑

| # | 里程碑 | 内容 | 人天 | 验收 | 状态（2026-12-07） |
|---|---|---|---|---|---|
| **M0** | 音频 Range | 音频路由改 `FileResponse`；上传改流式落盘 | 1–2 | 长音频拖动能 seek；上传 200MB 不 OOM | ✅ 已交付（2026-12-08）：播放走 `FileResponse`（Range→206 + `Content-Range`、越界 416、无 Range 200，`Accept-Ranges: bytes`）；上传 1MB 分块边读边写临时文件、成功后 rename、失败清理半成品；`papers.get_audio_path()` 做归属/扩展名/路径穿越校验。测试 `backend/tests/test_plugin_english_audio.py`（17 passed, 1 skipped=Windows 无符号链接权限，含真实 main.py 挂载 + 中间件下的 206 端到端用例）。验收报告 B-1 行待同步 |
| **M1** | player 组件（实体扩展） | `components/player/` + `EntityExtensions` 加 `player` 键 | 4–5 | 卷子页能播、逐句跳、AB 循环、空态不白屏 | ✅ 已交付（2026-12-08）：`components/player/{types,Player,Timeline}`；`EntityExtensions` 加 `player` 键并接管卷子 `paper.audio`；C2 `{type:"player"}` 节点 + 校验。逐句时间现状（后端无时间戳 → 单段音频按卷面段落估算占位）见 [plugin-m1-player.md](./plugin-m1-player.md) |
| **M2** | C2 页面宿主 | `api.page(layout="player")` + `/plugins/:id/:page` 路由 + 侧栏入口 | 3–4 | 插件声明页面 → 出现在导航 → 打开可播 | ✅ C2 页面宿主/侧栏已交付；`layout="player"` 未做（随 M1） |
| **M3** | 录音 | Electron permission handler；Android `RECORD_AUDIO` + `onPermissionRequest`；WAV 16k 转码 | 3–4 | 跟读录音可回放；拒绝权限只禁用录音，不影响播放 | ❌ 未交付：无 Electron 权限 handler / Android RECORD_AUDIO / WAV 转码（B-3） |
| **M4** | A1 本地数据 | `plugin_data` + `plugin_data_outbox` + `api.data`/`api.state` + 用户级 `data_dir` | 8–10 | 未登录抛错；换账号隔离；埋点数据能存 | ✅ 已交付：`api.data`/`api.state`/用户级 `data_dir` + 同步 outbox（28 用例） |
| **M5** | A1 跨端同步 | 独立队列 + zhixu 三接口 + 游标/墓碑/LWW | 10–12 | 两实例 A 写 B 读；断网恢复 drain；tombstone 不复活 | ✅ 双实例端到端已验证（Web+Android）：A 写 B 读 / 删除不复活 / 断网恢复 drain；注意 zhixu 平台设备限额 Web=1、Android=2（同平台第二台会踢掉第一台） |
| **M6** | C6 SDK + iframe | `/plugin-ui` 静态托管、token 端点、签名媒体 URL、SDK | 8–10 | SDK v2 主链路（见 `plugin-c6-sdk.md`）| ✅ 7/7：静态托管/token/SDK 主链路 + 签名媒体 URL（Range）+ iframe 错误上报均已交付（2026-12-08） |
| **M7** | 加载队列 | 拓扑排序、状态机、5s 超时、失败隔离、可观测 | 6–8 | `/system/plugins` 看到状态；依赖缺失 blocked 不阻塞启动 | ✅ 已交付：拓扑/状态机/超时/失败隔离/status 可观测 |
| **M8** | 生词本 | `english-wordbook` + SM-2 + 页面 | 6–8 | 平板收藏 → 电脑同题带释义；间隔按 ease 变化 | ✅ 参考版已交付；简化间隔重复（非完整 SM-2），双设备 e2e 待验证（V-2） |

**合计 49–63 人天**。M0–M3 可先上（不依赖 A1），M4/M5 是框架地基。

> **状态口径（2026-12-08）**：以 `plugin-system-acceptance.md` 为准。
> M0 已交付（音频 Range + 流式上传）；**M1 已交付**（player 组件 + 卷子接线 + C2
> `player` 节点；逐句时间目前是**估算占位**，真实字幕时间戳待后端，见
> [plugin-m1-player.md](./plugin-m1-player.md)）；M3 未交付；M6 已 7/7（媒体签名 + 错误上报）；
> M5 双实例端到端已验证（Web+Android）；M8 双设备 e2e 待验证。
> 对外表述应为「**插件系统框架 v1 可交付；英语媒体产品线录音（M3）未交付；
> E3 进程隔离 v1 已交付（explicit/allow_unsigned 走子进程，见
> [plugin-sandbox-isolation.md](./plugin-sandbox-isolation.md)，但仍是同用户/同文件系统
> 的进程隔离，不是 OS 级沙箱）；M1 播放器已交付但逐句时间暂为估算**」。

## 3. 文件级落点

### 3.1 客户端后端

| 文件 | 动作 | 里程碑 |
|---|---|---|
| `plugins/builtin/english/papers.py` | ✅ `get_audio_path()`（归属+扩展名+路径穿越）；顺带 `add_audio_file()`/`new_upload_path()` | M0 |
| `plugins/builtin/english/routes.py` | ✅ `Response` → `FileResponse`（Range/206）；上传改 1MB 分块流式落盘 | M0 |
| `plugins/api.py` | 加 `page()`、`data`、`state`；`data_dir` 改用户级 | M2/M4 |
| `plugins/page.py` | 新增：page 注册与序列化 | M2 |
| `plugins/data_store.py` | 新增：`plugin_data` 读写与校验 | M4 |
| `plugins/data_sync.py` | 新增：防抖/批量/游标（复用 `sync.backoff_seconds`） | M5 |
| `plugins/auth.py` | 新增：插件 token 签发/校验（HMAC） | M6 |
| `plugins/ui_host.py` | 新增：bundle 发现、路径穿越防护、审核 gating | M6 |
| `plugins/loader.py` | 新增：加载队列、拓扑、状态机 | M7 |
| `plugins/registry.py` | 汇总 pages/bundle/状态 | M2/M6/M7 |
| `plugins/external.py` | manifest 白名单加 `pages/ui/depends`；包上限 200MB→20MB | M2/M6 |
| `models/plugin.py` | 新增：`PluginData`、`PluginDataOutbox` | M4 |
| `api/plugins.py` | 新增：token、media-url、page 列表、data CRUD | M2/M4/M6 |
| `main.py` | `/plugin-ui` 提前挂载；Bearer 分支仅限 `/api/v1/plugins/` | M6 |

### 3.2 客户端前端

| 文件 | 动作 |
|---|---|
| `components/player/{types,timeline,wav,useRecorder,PlayerLayout}.tsx` | 新增（媒体 agent 已给可抄骨架） |
| `components/blocks/EntityExtensions.tsx` | 加 `player` 渲染分支（复用现有错误边界） |
| `components/plugin/PluginPage.tsx` + `layouts/` | 新增：C2 页面宿主 |
| `components/plugin/PluginIframeHost.tsx` | 新增：C6 宿主（nonce、resize、token 刷新） |
| `public/plugin-sdk/1.0.0.js` | 新增：SDK |
| `routes/index.tsx`、`data/nav.ts` | 加 `/plugins/:id/:page` + 动态入口 |
| `lib/api.ts` | 插件页/iframe token 类型 |

### 3.3 zhixu

| 文件 | 动作 |
|---|---|
| `app/models/plugin.py` | `PluginData`、`PluginDataSeq` |
| `app/services/plugin_data.py` | 批量 upsert、seq 分配、LWW、限流 |
| `app/api/v1/plugins.py` | 上传/增量拉/删除 |
| `alembic/versions/*_plugin_data.py` | 建表 + 索引 |

## 4. 依赖与并行

```
M0 ──► M1 ──► M2 ──► M3
                └────► M8（需 M4）
M4 ──► M5
M6 ──►（独立，可与 M4 并行）
M7 ──►（依赖 M6 的 manifest.ui）
```

**必须串行**

1. `main.py`：M2 页面路由、M4 中间件、M6 静态托管都改它 → 一次改完挂载顺序
2. `registry.py`：M2/M6/M7 都改 → 同一 owner
3. `plugins/api.py` 公共面：M4 定稿后 M8 才能写
4. `routes/index.tsx` + `nav.ts`：M1/M2/M6 都加路由 → 一次做成动态注册

**可并行**：M0 后端 ∥ M1 前端组件；M5 客户端 ∥ zhixu 接口（先冻结 JSON 样例）；M6 SDK ∥ M7 队列。

## 5. 风险清单

### P0（会破坏现有功能）

| 风险 | 说明 | 对策 |
|---|---|---|
| manifest 白名单丢字段 | `external.py:235` 是白名单字典，`pages/ui/depends` 不加会**静默丢弃** | 先改白名单 + 回归测试 |
| `/plugin-ui` 挂载顺序 | 晚于 SPA catch-all → 白屏 + MIME 错误 | 与 `mount_routes` 同段提前注册 |
| 认证中间件波及 | Bearer 分支若放宽到全 `/api/v1` | 严格限定前缀，失败回落到原 401 |
| 现有 english 卷子 | `papers.py` 已上线 | 只加字段不改结构；`PaperPage` 只加按钮 |

### P1（数据/迁移）

| 风险 | 对策 |
|---|---|
| SQLite 长事务锁 | 短事务 + 批量 200 |
| zhixu `seq` 并发 | 行锁或数据库序列，不用时间戳 |
| 插件 token 密钥 | 独立 key 文件，别写 config.yml |
| 音频爆库 | 只走 `data_dir`，不进 `plugin_data` |

### P2（平台/兼容）

| 风险 | 对策 |
|---|---|
| 安卓 WebView sandbox iframe | APK 单独验证，不假设与 Chromium 一致 |
| Android 录音权限 | 清单 + `onPermissionRequest` + 运行时；WebView 默认拒绝 |
| 后台播放/节流 | 后台降级到 `timeupdate`；不承诺锁屏播放 |
| 老 WebView 能力 | 全部 `isTypeSupported` 探测，降级而非报错 |

## 6. 测试计划

### 新增

| 文件 | 关键用例 |
|---|---|
| `test_plugin_manifest_extension.py` | 新字段不被白名单丢弃、依赖环拒绝 |
| `test_plugin_data_store.py` | 读写、非法 namespace、64KB、墓碑、账号隔离、未登录 |
| `test_plugin_token_auth.py` | 跨插件 403、过期 401、cookie 仍可用 |
| `test_plugin_data_sync.py` | 同记录合并、退避一致、只删已确认、游标无 gap |
| `test_plugin_pages.py` | 声明可见、未知 404、数据序列化 |
| `test_plugin_ui_host.py` | 路径穿越、未审核不服务、HTML 公开但 API 要 token |
| `test_english_listening.py` | 分段有序、越界钳制、无字幕降级 |
| `player/*.test.tsx` | player 渲染、未知布局回退、空态、时间轴算法 |
| `PluginIframeHost.test.tsx` | 握手、来源校验、高度上限、刷新同 reqId |

### 回归（必跑）

`test_plugin_hooks_async.py`、`test_multi_user.py`、`test_sync*`（7 个）、`test_zhixu_auth.py`、前端 198 个。

## 7. 关键决策记录

| 决策 | 结论 | 依据 |
|---|---|---|
| 基础听力用哪条路 | **C2 player** | C6 无 cookie、`<audio>` 带不了 token、无 Range |
| C6 定位 | 录音/波形/评分/自定义可视化 | 与 C2 播放器不重复 |
| 音频跨端 | 不同步，只同步 `ref` | 体积大、版权敏感 |
| 媒体鉴权 | 签名 URL（TTL 3600s，支持 Range） | `<audio>` 不能带 header |
| SDK 分发 | 主程序托管，插件引用 | 防版本漂移 |
| 英语套件节奏 | 先做 core + player + 一篇教程 | 4/5 插件依赖未实现能力 |

## 8. 首批交付（建议立即开始）

1. **M0**：音频 Range + 流式上传（1–2 天，零前端风险，立刻修复现有大文件 seek）
2. **M1**：player 组件（4–5 天，媒体 agent 已给可抄骨架）
3. **M2**：C2 页面宿主（3–4 天）

三件事做完，就有一个**能真实使用的听力精听功能**，同时验证了 C2 这条新链路。
之后按 M3（录音）→ M4/M5（A1）→ M6（C6）推进。

## 9. P3 实际落地（界面层垂直切片，2026-12）

本轮做了 M2 里「C2 页面宿主 + 宿主扩展槽 + 宿主组件（Tina 嵌入）」的最小可运行切片，
**没有做 M1 player 布局**，也**没有开始 M6 / C6**。
（M1 的 player 组件 + 卷子接线 + 最简 C2 `player` 节点已在之后单独补齐，见 §12；
完整 C2.1 player 布局仍未做。）

| 项 | 计划（M2/M6） | 本轮实际 |
|---|---|---|
| 页面 API | `api.page(id=..., layout="list", columns=..., data=...)` | `api.page(name, layout)`，`layout` = 声明式组件树（heading/text/card/list/button/link/grid/divider/host/split） |
| 前端路由 | `/plugins/:id/:page` | `/plugins/:pluginId/page[/:pageName]` |
| 侧栏入口 | `data/nav.ts` 动态入口 | 插件详情页「打开页面」按钮（动态导航未做） |
| player 布局 | C2.1 播放/字幕/AB/倍速 | 未做（等 M1 媒体组件） |
| 扩展数据 | C3 实体维度 + 持久化 | `api.extensions(slot, items)` 页面维度、内存态，卸载即消失 |
| 宿主组件 | 无计划（新增需求） | `host {component:"tina.chat"}` + `split`；`TinaChatPanel` 复用现有聊天面板；按钮 host 动作 → `POST /api/v1/chat` 的 `plugin_context`，只注入本轮 system prompt |
| 权限 | E1 枚举 | `ALL_PERMISSIONS` 新增 `ui_page` / `ui_slot` / `host_ui`，注册时 `require`；`host_ui` 还要求内置或 verified/official 信任（不满足则页面降级、记错误） |
| 未做 | — | **Tina→插件反向事件**（页面级事件总线）留给后续；C6 iframe/SDK 未开始（独立里程碑，见设计文档 C6） |
| 落点文件 | `plugins/page.py`、`plugins/api.py`、`registry.py`、`api/plugins.py` | `plugins/pages.py`、`plugins/extensions.py`、`plugins/host_ui.py`、`api.py`、`registry.py`、`api/plugin_ui.py`、`api/chat.py`、`schemas/ai.py` |
| 测试 | `test_plugin_pages.py` 等 | `test_plugin_pages.py`、`test_plugin_extensions.py`、`test_plugin_page_demo.py`、`test_plugin_host_ui.py` + `PluginLayoutRenderer.test.tsx`、`TinaChatPanel.test.tsx`、`TinaPanel.test.tsx`（pluginContext） |
| 示例 | — | `backend/tests_plugins/page-demo`（demo + split 两页） |

API 细节与组件表见 [plugin-c2-page-api.md](./plugin-c2-page-api.md)。

## 10. P4 实际落地（智能层垂直切片，2026-12）

本轮做了 **F9 提示词槽位 + F11 技能系统 + F10 生命周期/业务事件** 的最小可运行切片，
**没有接其它 target 的 agent**（task / grading / question_gen 只登记）。

| 项 | 计划（design D2） | 本轮实际 |
|---|---|---|
| 提示词 API | `api.prompt(target, slot, mode, text)` | 同签名；target=`chat`/`task`/`grading`/`question_gen`，slot=`system`/`context`/`rubric`，mode=`append`/`override` |
| 已接通 target | learning_path + chat.tina | **只有 chat**（Tina 对话）；其余登记并由 `GET /plugins-ui/prompts` 可查 |
| 注入顺序 | 同 target 内按 plugin_id 排序 | `(slot, plugin_id, 注册顺序)`，override 取第一条替换 slot 默认内容 |
| 技能 | 无计划（新增需求） | `api.skill(name, description, instruction, tools, icon)`；用户单选，本轮注入 system prompt |
| 权限 | manifest permissions | 新增 `prompt` / `skill`；注册期 `require()` + 信任门（内置/verified/official；override 仅内置/official） |
| 文本安全 | — | 统一 `plugins/prompt_fragments.py`：控制符过滤 + 「先声明是数据/说明」+ 单行 JSON（行首标题转义，防伪造 `## SYSTEM`） |
| 只读接口 | `GET /plugins/prompts` | `GET /api/v1/plugins-ui/skills`、`GET /api/v1/plugins-ui/prompts`；status 增加 `skills` / `prompt_fragments` 摘要 |
| 前端 | 无 | Tina 输入框下方「技能」chips：无技能不渲染、单选、按会话持续、可关闭、停用即消失 |
| 落点文件 | `plugins/prompt_slots.py`、各 target 模板 | `plugins/prompt_fragments.py`、`plugins/plugin_skills.py`、`api.py`、`registry.py`、`api/plugin_ui.py`、`api/chat.py`、`schemas/ai.py`、`services/chat.py`、`TinaComposer.tsx`、`TinaPanel.tsx`、`lib/api.ts` |
| 测试 | `test_prompt_slots.py` | `test_plugin_prompt_fragments.py`、`test_plugin_ai_api.py`、`test_plugin_skills_chat.py` + `TinaSkills.test.tsx` |
| 示例 | — | `backend/tests_plugins/skill-demo`（2 个技能 + 3 条片段） |

**命名说明**：任务里写的「新文件 `plugins/skills.py`」在仓库里已被 **Agent Skill
（SKILL.md）机制**占用（`plugins/skills.py` + `test_skills.py`，用户/教研维护的文本
能力）。为避免覆盖既有机制，插件注册的「技能」放在新文件 **`plugins/plugin_skills.py`**，
注入内核在 `plugins/prompt_fragments.py`；插件作者入口仍是 `api.skill(...)`。

API 细节、注入语义与未实现项见 [plugin-prompt-skill-api.md](./plugin-prompt-skill-api.md)。

### 10.1 P4 对抗审查修复（第二轮，2026-12）

审计 [review-p4-prompt-skill-adversarial.md](./review-p4-prompt-skill-adversarial.md)
判定"不能交付"后，本轮按必修顺序修复，并把「修复状态」表追加在该审计报告末尾。

| 编号 | 问题 | 修复 |
|---|---|---|
| P4-1 | 安装包内自声明 `official` 写进台账 → 自封 official 拿 override/host 信任 | `external.install_package` 不再读 manifest.official：台账与返回值 `official` 恒 False，信任只按 sha256（verified）/ 用户显式安装（explicit）；补「安装 → reload → trust_of/PluginAPI」真实往返测试 |
| P4-2 | `api.prompt_section` 无权限/无信任门裸拼 | 补 `prompt` 权限 + `ai_trusted` 门（不满足丢弃 + warning，不失败）；文本统一消毒；示例 `tests_plugins/hello` 补 `permissions:["prompt"]`；文档加迁移说明 |
| P4-3 | 插件文本 `<keyword_action>` 会吞掉后续注入 | `sanitize_prompt_text` 转义 `<keyword_action>` / `<\|im_start\|>` / `[INST]` / `<<SYS>>`，`fragment_block` 再防御一次；真实 tina Agent 测试 |
| P4-4 | 多块注入标题粘到上一行 JSON | 注入改为**创建 Agent 前一次组装**（`registry.compose_chat_system_prompt` → `create_agent(system_prompt=...)`），不再多次 get/set；真实 tina Agent + keyword_actions 快照测试 |
| P4-5 | 不可见字符过滤不全 | 统一按 Unicode 类别（Cc/Cf/Cs/Zl/Zp）+ 变体选择符/Tag 拒绝；name/description 要求至少一个可见字符 |
| P4-6 | 注入无总量上限 | 单 target 片段 ≤16KB、选中技能 instruction ≤10KB、单轮额外注入 ≤32KB（超限按顺序截断 + warning）；`prompt_section` ≤4 段/≤8KB |
| P4-7 | 前端失效技能锁死发送 / 瞬断清选择 | 后端错误保留 `code`（`ApiError`）；403 后清选择 + 重拉列表 + 友好提示、可继续发送；列表请求失败保留原列表与选择，加请求序号防旧响应覆盖 |
| P4-8 | `api.prompt` 校验先于信任门 | 先信任门（丢弃 + warning）再校验文本/枚举 |
| P4-9 | `prompt_section` 变严格导致老插件整包失败 | 消毒失败/超限只丢弃 + warning（兼容降级） |
| P4-10 | chat target 混用 crisis/onboarding 人设 | 增加 persona 映射：正常对话全部注入；危机/引导只允许**内置插件 append** 片段，外部片段/override/技能都不注入（文档 + 测试） |
| P4-11 | 技能 tools 只校验不生效 | 明确语义为"声明/展示、不收敛工具集"（文档 + 测试锁定），不在本轮改工具可见性 |
| P4-12 | 前端 `__new__` 技能选择污染新会话 | 迁移到真实会话后清 `__new__` 占位；新对话不再继承上次技能 |

顺带修正：`registry.prompt_section()` 按 plugin_id 排序（prompt 缓存稳定）、
示例技能指令里的工具名改为全名 `skill-demo_lookup_word`、skills 校验移到指令分支之后
（陈旧技能不再让 `/tina`、`/shuati`、kickoff 一起 403）。

**交付前复核小修（第三轮）**：① emoji 变体选择符不再一刀切拒绝（`❤️` 文案可用，
纯 VS 仍算空）；② 历史台账 official 必须带服务端签发标记（无标记自动失效）；
③ 前端首拉技能列表失败时选择不隐形生效；④ 技能 name/description 存原样文本、
只在注入时转义（chip 不再显示 `\#`/`&#91;`）；⑤ 全仓库 official 相关注释/文档与现状对齐。

### 10.2 F10 生命周期 + 业务事件（2026-12）

**API 形状**

| 能力 | 入口 | 说明 |
|---|---|---|
| 生命周期 | `api.on_install / on_enable / on_disable / on_uninstall(fn, priority=100)`（或 `api.lifecycle(event, fn)`） | 装饰器；context 含 `plugin_id/version/data_dir/enabled/...`；单钩子 5s、总预算 10s、单插件 ≤16 个 |
| 业务事件 | `api.on_event(event, fn, priority=100)` | 需要 `events` 权限；payload 为固定 schema 的通知；单插件 ≤32 个监听 |
| 新增权限 | `events`（加入 `ALL_PERMISSIONS`，内置插件自动拥有） | 外部插件 manifest 里声明 |
| 卸载/启停/安装回执 | `PATCH /system/plugins/{id}`、`POST /system/plugins/install`、`POST /system/plugins/market/install`、`DELETE /system/plugins/{id}` 的 `lifecycle` 字段 | `{ok, ran, failed, timed_out, skipped, skipped_hooks, results[], errors[]}`；跳过/失败都不谎报 |
| 可观测 | `registry.status()["events"]` / `status()["lifecycle_hooks"]` | 支持事件列表、监听表、投递/丢弃/超时计数、unhealthy 熔断列表、生命周期钩子数量 |

**4 个真实事件（已接线）**

| 事件 | 发射点 | payload（信封外字段） |
|---|---|---|
| `document.imported` | `services/kb.py::_emit_document_imported`（后台 PDF / 同步 md·txt·csv·json·html·docx·图片·md.zip / 解析工坊 / 重解析统一在 completed commit 之后） | `document_id, file_name, file_type, page_count, text_len, is_scanned, reparsed` |
| `answer.graded` | `api/quiz.py`（即时作答 ×2）、`services/quiz.py::grade_all`（**逐题 commit 成功后立即投递**，中途失败不丢已提交题的事件） | `question_id, status, user_answer_preview(≤120), user_answer_len, correct_answer_preview(≤120), correct_answer_len, session_id` |
| `question.presented` | 刷题：`create_session` / 打开会话 / `set_progress` 前进（`(session, question)` 去重）；关卡：`remembered` / `reset_level` / `answer` | `question_id, question_type, document_id, session_id, source, trigger` |
| `task.completed` | `services/task.py`（evaluate CAS / restore / Tina 验收，commit 之后） | `task_id, title, kind, goal_id, completed_at` |

信封：`{event, schema_version: 1, event_id, occurred_at}`（F10 发布前允许 version=1
内调整字段；发布后字段增删 +1）；payload ≤8KB、字段按上限截断；异步每事件独立线程，
**在途批次 ≤8（超出立即丢弃 + 计数 + warning；256 为防御性总量上限，默认不会先触发）**；
单 handler 5s
超时 + 连续 3 次超时熔断；**每个 handler 拿独立 payload 副本**；只派发给已加载 +
有 `events` 权限的插件；停用/卸载后不再派发。

**执行顺序（硬要求）**：`install` = 安装成功 + reload 之后（市场/本地两个入口共用收尾）；
`enable` = reload 之后；`disable` = reload 之前；`uninstall` = **删除代码/数据之前**，
钩子返回后**立即 detach**（`api.close()` + 摘监听 + 摘 `_apis`），再清数据/删代码，
最后兜底扫残留目录。优先级小的先跑、同优先级按注册顺序；失败进插件日志 + registry
errors，卸载/停用继续清理并在回执里如实说明（`skipped=true` 表示插件未加载、钩子未执行）。

**落点文件**：`plugins/events.py`（新）、`plugins/hooks.py`（生命周期 + 事件注册表
+ 超时/计数/熔断）、`plugins/api.py`、`plugins/registry.py`（`run_lifecycle` /
`detach_plugin` / `event_eligible` / status）、`plugins/external.py`（`forget_install` /
404 台账清理）、`api/system.py`（安装/启停/卸载时序）、
`services/{kb,quiz,study_plan,task}.py`、前端 `lib/pluginLifecycle.ts` +
`PluginsPage` / `PluginMarketPage`（回执 toast）。

**测试**：`test_plugin_lifecycle.py`（顺序/超时/预算/异常隔离/卸载先于清理/启停时序/
detach 与 closed 语义/skipped 回执）、`test_plugin_events.py`（4 事件 schema/校验/队列上限/
权限门/停用/reload 不重复/payload 隔离/熔断/真实发射点/commit 后 emit/文档覆盖）、
`test_plugin_event_demo.py`（示例插件 + 市场安装 + 卸载 teardown 探针 + 台账清理 +
install 不阻塞事件循环）。

**未实现项**：设计里的 `on_startup` / `on_shutdown`（进程启停）未做；
`question.generated` / `paper.parsed` / `learning_path.generated` 等「入库前可改写」
事件未做；**Tina/宿主 → 插件的反向事件（页面级事件总线）留给后续**；外部 OAuth 登录
`api.auth.external_login` 仍未实现；升级只跑新版 `install`（旧版收尾钩子不跑，文档已写）；
install 时若插件加载失败，`on_install` 会跳过（回执 skipped，暂不补发）。

## 11. 官方 reference 插件：英语生词本（2026-12）

> **P5 更新（官方插件分发）**：生词本已从 `backend/src/plugins/builtin/english_wordbook/`
> 迁到 **`backend/official_plugins/english_wordbook/`**，首次启动预装成外部插件
> （可停用、可从市场升级，台账 `official`）。机制/发布/升级/卸载语义见
> [official-plugin-distribution.md](./official-plugin-distribution.md)；下表的「参考版」实现内容不变。

| 插件 | 状态 | 说明 |
|---|---|---|
| `english_wordbook`（`backend/src/plugins/builtin/english_wordbook/`） | ✅ 已实现参考版（含审计修复） | 用 `api.data` + `api.state`（懒播种标记）+ `api.tool` + `api.route` + `api.page`（split/host）+ `api.prompt` + `api.skill` + `on_install/on_uninstall`（外部副本）+ `on_event` 把 P2/P3/P4 拼成可运行产品；示例词走**真实入口懒播种**（内置插件不触发 install，失败可断点续播），record_id 用 NFC+casefold 的 sha1 防不同单词合并（旧 key 记录在 review/add 时兼容迁移），统计全量扫描不截断。完整 SM-2 与更多字段仍是后续增强；页面动态数据已由 C2 list/stat 提供，跨端同步走 A1/M5。实现讲解与照抄指南见 [english-wordbook-plugin.md](./english-wordbook-plugin.md)。 |

## 12. M1 实际落地（player 组件 + 卷子播放，2026-12）

| 项 | 计划 | 本轮实际 |
|---|---|---|
| 组件位置 | `components/player/{types,timeline,wav,useRecorder,PlayerLayout}.tsx` | `components/player/{types.ts,Player.tsx,Timeline.tsx}`（播放/字幕/AB/倍速；wav/录音属 M3 未做） |
| 实体扩展槽 | `EntityExtensions` 加 `player` 键 | ✅ `player` 键（兼容 `{src,label?,cues?}` 与 `{audio:{...}}` 两种写法），复用 ErrorBoundary；卷子 `PaperView` 的 `paper.audio` 从裸 `<audio controls>` 改为 `<Player>` |
| C2 player 布局 | `api.page(layout="player")`（C2.1 完整契约） | 只做**最小组件节点** `{type:"player", src, title?, cues?}`（白名单 + 地址/cue/每页数量校验）；多音轨/字幕轨/录音/断点续播未做 |
| 逐句时间 | 后端下发字幕轨 | ❌ 后端 `paper_payload` 仍只有 `{id,label,src,mime,size}`；前端支持 `audio[].cues`，没有时**单段音频按卷面段落估算占位**（UI 标注估算），多段音频不估算 |
| AB 循环 | C2.1 内置 | ✅ 播放器内设 A/B 点，rAF + `timeupdate` 双处夹紧 |
| 测试 | `player/*.test.tsx`、`test_english_listening.py` | `components/player/*.test.{ts,tsx}`、`EntityExtensions.test.tsx`、`PluginLayoutRenderer.test.tsx` + `backend/tests/test_plugin_c2_player.py`（29） |

API / 接线 / 逐句时间现状 / 未完成项详见 [plugin-m1-player.md](./plugin-m1-player.md)。

