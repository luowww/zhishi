# 插件系统开发手册（框架优先）

> 本文开发的是**插件系统本身**（框架能力），不是某个具体插件。
> 上游：[实施方案](./plugin-implementation-plan.md) · [设计](./plugin-extension-design.md) · [A1 契约](./plugin-a1-contract.md)
>
> **先分清两个东西**：
> - **插件系统（本文）**：让插件能装、能管、能出页面、能存数据、能改提示词的一套框架
> - **插件（应用）**：英语套件、错题本这类具体功能，等框架具备对应能力后再写
>
> **开发顺序原则**：框架能力按依赖关系做，做完一个就用一个最小插件验证一个，不提前铺业务插件。

## 0. 现状（框架已有什么）

| 能力 | 状态 | 位置 |
|---|---|---|
| 安装（zip/目录 + 校验 + 原子替换 + .bak） | ✅ | `plugins/external.py`、`api/system.py:561` |
| 启停/设置/卸载/热重载 | ✅ | `api/system.py:333-692` |
| manifest 校验（白名单字典） | ✅ 但字段少 | `external.py:235` |
| 插件 API：route/tool/on/prompt_section/config/data_dir | ✅ | `plugins/api.py:30` |
| 事件：document.uploaded/parsed、answer.graded、quiz.completed、question.presented | ✅ | `plugins/hooks.py` |
| 扩展槽渲染（7 种键） | ✅ | `EntityExtensions.tsx:884` |
| 数据持久化（同步/跨端） | ❌ | — |
| 页面入口 | ❌ | — |
| 依赖解析 | ❌ | — |
| 权限强制 | ❌ | 只登记不校验 |
| 提示词槽位 | ❌ | 只会追加到 Tina |
| 加载队列/失败隔离 | ❌ | 一次性全加载 |

**结论**：现在能装、能挂贴纸，不能做"有状态、有页面、有依赖"的插件。

## 1. 插入点地图（框架侧）

### 1.1 必须改的现有位置

| 位置 | 作用 | 改动风险 |
|---|---|---|
| `backend/src/plugins/api.py:30` | 插件句柄 | 加方法，低 |
| `backend/src/plugins/external.py:235` | manifest 白名单 | **新字段不加就静默丢弃**，必须同步改 |
| `backend/src/plugins/external.py:77` | 包上限 200MB | 改 20MB |
| `backend/src/plugins/registry.py:417` | 路由挂载 | 中 |
| `backend/src/plugins/registry.py:437` | 热重载路由同步 | 中 |
| `backend/src/plugins/registry.py:502` | `status()` | 加状态字段 |
| `backend/src/main.py:81` | 启动挂载 | **必须早于 SPA 兜底(342)** |
| `backend/src/main.py:111` | 鉴权中间件 | 加 Bearer 时严格限前缀 |
| `backend/src/plugins/hooks.py:68/139` | 同步/异步投递 | 加"入库前内联"第三种 |
| `backend/src/api/system.py:333-692` | 管理接口 | 加日志/状态/依赖 |
| `frontend/src/features/settings/PluginsPage.tsx` | 插件页 | 加状态/日志/依赖展示 |
| `frontend/src/routes/index.tsx`、`src/data/nav.ts` | 路由与导航 | 加插件页动态入口 |

### 1.2 本轮要新建的插入点

| 插入点 | 新文件 | 依赖 |
|---|---|---|
| 加载队列/依赖拓扑 | `plugins/loader.py` | 无 |
| 数据存储 | `plugins/data_store.py`、`models/plugin.py` | 无 |
| 数据同步 | `plugins/data_sync.py`、`api/plugins.py` | data_store |
| 页面 | `plugins/page.py`、`components/plugin/PluginPage.tsx` | loader |
| 扩展数据 | `plugins/extensions_store.py` | data_store |
| 提示词槽位 | `plugins/prompt_slots.py` | 无 |
| 生命周期 | 并入 `hooks.py` + `loader.py` | loader |
| 插件日志 | `plugins/log_buffer.py` | 无 |

## 2. 开发顺序（框架能力，按依赖）

### F1 manifest 扩展 + 白名单（1 天）

**为什么第一**：后面所有能力都靠 manifest 声明；白名单不同步改，字段会被**静默丢弃**，表现为"写了没反应"。

**改哪里**

| 文件 | 改动 |
|---|---|
| `plugins/external.py:235` | 白名单加 `pages` / `ui` / `depends` / `data_usage` / `public_routes` / `entities` / `platforms` / `requires` / `security` |
| 同文件 | 新增校验：id 格式、版本区间可解析、依赖环、platforms 取值 |
| `manifest` 展示 | `PluginsPage.tsx` 显示依赖与数据声明 |

**验收**：写一个带 `pages`/`depends` 的 `plugin.json` → `GET /api/v1/system/plugins` 能读到 `depends`/`platforms`
（`pages` 等字段本轮只保留在 manifest 里，接口暴露放到 F7）。

**测试**：`test_plugin_manifest_extension.py`（新字段存活、未知字段仍忽略、依赖环拒绝、版本区间非法拒绝）。

### F2 加载队列 + 依赖拓扑 + 状态机（6–8 天）

**改哪里**

| 文件 | 改动 |
|---|---|
| `plugins/loader.py`（新） | 队列、拓扑排序、状态机、5s 超时、失败隔离 |
| `plugins/registry.py` | 用 loader 替换一次性加载；`status()` 返回每个插件 `state/reason` |
| `api/system.py:333` | 插件列表带状态 |

**状态机**：`queued → loading → loaded → ready`；异常 `failed`；依赖不满足 `blocked`。

**验收**：
- 依赖缺失的插件不加载、标 `blocked`、不阻塞启动
- 一个插件抛异常，其它插件正常
- `/api/v1/system/plugins` 能看到每个插件的状态与失败原因

**测试**：`test_plugin_loader.py`（拓扑顺序、环检测、超时、失败隔离、blocked 级联）。

### F3 权限强制（E1，4–5 天）

**改哪里**

| 文件 | 改动 |
|---|---|
| `plugins/api.py` | 各能力调用前校验 `self.manifest["permissions"]` |
| `plugins/external.py` | 安装时记录权限清单 |
| `api/system.py` | 安装确认接口返回权限清单 |

**权限表**：`plugin_data` / `storage:write` / `kb:read` / `kb:write` / `network` / `parser` / `upload_source` / `ui_bundle` / `microphone`。

**验收**：未声明 `plugin_data` 调 `api.data` → `PLUGIN_PERMISSION_DENIED`；社区插件默认没有 `network`。

**测试**：`test_plugin_permissions.py`（每个权限的正/反用例、未声明拒绝、官方白名单）。

### F4 插件日志（E6，2 天）

**改哪里**：`plugins/log_buffer.py`（新，环形 500 行）+ `api/system.py` 加 `GET /api/v1/system/plugins/{id}/logs` + `PluginsPage` 渲染。

**验收**：插件 `api.log.info` → 前端插件页能看到；崩溃/超时有 error 行。

**测试**：`test_plugin_logs.py`（环形覆盖、按插件隔离、limit/since）。

### F5 数据存储 `api.data` / `api.state`（8–10 天）

**改哪里**

| 文件 | 改动 |
|---|---|
| `models/plugin.py`（新） | `PluginData`、`PluginDataOutbox` |
| `plugins/data_store.py`（新） | 读写、校验、墓碑、配额 |
| `plugins/api.py` | 加 `data` / `state` |
| `plugins/api.py:62` | `data_dir` 改用户级 |

**验收**（契约 §5 用例 1、3）：
- 未登录调 `api.data` → `PLUGIN_DATA_NOT_LOGGED_IN`
- 账号 A 写的，切账号 B 读不到
- 超 64KB/条、超 50MB/插件被拒

**测试**：`test_plugin_data_store.py`（读写、非法 namespace、64KB、墓碑、账号隔离、未登录）。

### F6 A1 跨端同步（10–12 天）

**改哪里**：`plugins/data_sync.py`（新，复用 `sync.backoff_seconds`）+ `api/plugins.py`（新，CRUD）+ zhixu 三接口 + `DELETE /me/plugins/{id}/data`。

**验收**（契约 §5 用例 2）：两实例 A 写 B 读到；断网恢复 drain；tombstone 不复活。

**测试**：`test_plugin_data_sync.py`（同记录合并、退避一致、只删已确认、游标无 gap）。

### F7 页面入口 `api.page`（5–6 天）

**改哪里**

| 文件 | 改动 |
|---|---|
| `plugins/page.py`（新） | 定义校验、序列化 |
| `plugins/api.py` | 加 `page()` |
| `api/plugins.py` | `GET /plugins/pages`、`GET /plugins/pages/{plugin}/{page}` |
| `frontend/src/routes/index.tsx` | `/plugins/:pluginId/:pageId` |
| `components/plugin/PluginPage.tsx`（新） | 按 layout 分发 |
| `data/nav.ts` | 动态入口 |
| `main.py:81` | `/plugin-ui` 预留（C6 用，先占位） |

**布局先做三种**：`list` / `detail` / `table`。`player` 等媒体能力（见产品线）。

**验收**：manifest 声明 → 侧栏出现 → 打开显示数据 → 插件禁用后入口消失。

**测试**：`test_plugin_pages.py`（声明可见、序列化、未知 404、白名单存活）+ `PluginPage.test.tsx`。

### F8 扩展数据 `api.extensions`（6–8 天）

**改哪里**：`plugins/extensions_store.py`（新，存 `ext:question` 等 namespace）+ 读取处批量拼接（`api/questions.py`、`api/kb.py`）+ 按需接口 `GET /plugins/extensions`。

**验收**：插件异步写入 → 题目接口返回带上 → 插件禁用后自动不再出现。

**测试**：`test_plugin_extensions.py`（写入后可见、禁用后不可见、缓存失效、批量合并）。

### F9 提示词槽位（4–5 天）

**改哪里**：`plugins/prompt_slots.py`（新）+ 各 target 模板加槽位标记 + `api/chat.py`/`agents/*` 接入。

**先接两个 target**：`chat.tina`、`learning_path`。槽位 `identity/domain/tools/output_format/tail`，模式 `append/prepend`（`replace_section` 只给官方）。

**验收**：插件声明 `target=learning_path, slot=output_format` → 生成的提示词里出现在对应位置。

**测试**：`test_prompt_slots.py`（顺序稳定、长度上限、未接通的 target 忽略、多插件排序）。

### F10 生命周期 + 新事件（3–4 天）

**改哪里**：`plugins/loader.py` 里 start/shutdown + `hooks.py` 加"入库前内联"投递 + 新事件 `question.generated`/`paper.parsed`/`learning_path.generated`/`plugin.installed`。

**验收**：启动钩子超时不阻塞；`question.generated` 能改写题目。

**测试**：`test_plugin_lifecycle.py`（startup 超时、shutdown 顺序、事件载荷、改写生效）。

## 3. 里程碑

| 里程碑 | 含 | 验收标志 |
|---|---|---|
| **P1 框架地基** | F1–F4 | 插件能声明依赖、按序加载、权限被校验、日志可查 |
| **P2 数据层** | F5–F6 | 插件数据跨端一致（契约三用例全过） |
| **P3 界面层** | F7–F8 | 插件能出页面、能给实体挂扩展 |
| **P4 智能层** | F9–F10 | 插件能改提示词、能在入库前改数据 |
| **P5 开放** | C6 SDK / 审核 / 隔离 | 社区插件可安全安装（E3 进程隔离 v1 已落地：explicit/allow_unsigned 子进程 + 5s 硬超时；OS 级沙箱仍待做，见 [plugin-sandbox-isolation.md](./plugin-sandbox-isolation.md)） |

**建议本轮做 P1**（F1–F4，约 13–16 天）：做完框架就能"装、管、隔离失败、查日志"，且不依赖任何业务插件。

## 4. 本轮改动清单（P1）

### 新增

| 文件 | 职责 |
|---|---|
| `backend/src/plugins/loader.py` | 加载队列、拓扑、状态机、超时、失败隔离 |
| `backend/src/plugins/log_buffer.py` | 每插件 500 行环形日志 |
| `backend/tests/test_plugin_manifest_extension.py` | 白名单/依赖校验 |
| `backend/tests/test_plugin_loader.py` | 队列/拓扑/失败隔离 |
| `backend/tests/test_plugin_permissions.py` | 权限正反用例 |
| `backend/tests/test_plugin_logs.py` | 日志缓冲 |

### 修改

| 文件 | 改动 |
|---|---|
| `plugins/external.py` | 白名单加新字段；包上限 20MB；依赖/平台/权限校验 |
| `plugins/api.py` | 权限校验钩子；`permissions` 注入 |
| `plugins/registry.py` | 接 loader；`status()` 增状态 |
| `api/system.py` | 列表带状态/日志/依赖；安装返回权限清单 |
| `frontend/src/features/settings/PluginsPage.tsx` | 显示状态、失败原因、依赖、日志 |

## 5. 测试方案（P1）

### 单测

| 文件 | 用例 |
|---|---|
| `test_plugin_manifest_extension.py` | 新字段不被丢、未知字段仍忽略、依赖环拒绝、版本区间非法拒绝、platforms 非法拒绝 |
| `test_plugin_loader.py` | 拓扑顺序、依赖缺失 blocked、循环 blocked、单插件超时 failed、异常隔离、重载子树 |
| `test_plugin_permissions.py` | 声明才可用、未声明拒绝、官方/社区默认差异、安装确认清单 |
| `test_plugin_logs.py` | 环形覆盖、按插件隔离、limit/since、崩溃写 error |

### 手工集成

| 场景 | 期望 |
|---|---|
| 装一个依赖缺失的插件 | 列表显示 `blocked` + 原因，其它插件正常 |
| 装一个 `register()` 抛异常的插件 | 只有它 `failed`，应用正常启动 |
| 装一个超时插件（sleep 10s） | 5s 标记 failed，不卡启动 |
| 未声明 `plugin_data` 的插件调 `api.data` | 返回 `PLUGIN_PERMISSION_DENIED`（F5 后） |
| 插件写日志 | 插件页能看到 |

### 回归

```powershell
cd backend; python -m pytest tests -q        # 期望 256 passed（+新增）
cd frontend; npx tsc -b; npx vitest run      # 期望 198 passed
```

改 `registry.py`/`main.py` 后必须跑：`test_plugin_hooks_async.py`、`test_multi_user.py`、`test_sync*`。

## 6. 风险

| 风险 | 说明 | 对策 |
|---|---|---|
| manifest 白名单 | 不加字段静默失效 | F1 先改，并写测试锁住 |
| 加载顺序改变 | 现有 english 插件依赖一次性加载顺序 | 拓扑排序后仍先内置后外部；加回归 |
| 权限强制误伤 | 现有 english 插件没声明 `plugin_data` | 内置插件默认授予全部权限；只对外部插件强制 |
| registry 重载 | `_sync_routes` 与 loader 状态可能打架 | 同一 owner 串行改，加并发测试 |
| 包上限 200→20MB | 现有插件包若超限会装不上 | 先统计现有包大小，超的给出提示 |

## 7. 开工前确认

- [ ] 本轮做 **P1 框架地基**（F1 manifest → F2 加载队列 → F3 权限 → F4 日志）
- [ ] 不做业务插件（英语听力等），也不做 A1/C6
- [ ] 内置插件默认全权限，只对外部插件强制权限
- [ ] 改 registry 后跑全量回归
- [ ] 分支 `feature/plugin-core`
