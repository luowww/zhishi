# 竹渐本地客户端「可信认知网络（`tcn` 插件）」后端实现、测试集规范与集成交接指南

> - **文档用途**：面向接手「可信认知网络（`tcn` 核心插件）融合进学情」后端开发、测试编写、集成打包与 QA 验收的协作成员，提供 1:1 对齐前端契约的详细实现规范、核心算法、工程避坑清单、**Golden 测试集与分层测试用例规范**，以及交付门禁。
> - **关联产品设计正本**：[`docs/design/tcn-cognitive-analytics.md`](../design/tcn-cognitive-analytics.md)
> - **术语与红线正本**：工作区根目录 `CONTEXT.md`、[`frontend/design-system/DESIGN.md`](../../frontend/design-system/DESIGN.md)
> - **当前分支**：`zhishi` · `feat/tcn-plugin-ux`（基于本地 `preview` `3bd5007`）
> - **更新日期**：2026-12-17

---

## 一、交接基线与系统架构定位

### 1.1 前后端协作原则与当前状态

- 本次功能采用**「产品与前端体验先行 → 契约锁定 → 后端按契约补齐」**的协作模式。
- 前端契约客户端（[`frontend/src/features/learning/cognitive/api.ts`](../../frontend/src/features/learning/cognitive/api.ts)、[`types.ts`](../../frontend/src/features/learning/cognitive/types.ts)）与可运行本地 Mock 契约参考（[`frontend/scripts/mock-preview-server.mjs`](../../frontend/scripts/mock-preview-server.mjs) L590–L720）已在 `feat/tcn-plugin-ux` 就绪，支持 `MOCK_TCN_MODE=ready|empty|logged_out|paused|no_graph|partial_error|error`（亦支持 URL 传 `?tcn_mode=`），**后端开发可直接对照 Mock 请求/响应 1:1 联调**。
- 前端同时具备**两层渐进降级能力**：
  1. 兼容 `tcn` v0.3.1 已有 4 个只读接口（`summary / gaps / vulnerabilities / lvr`）；
  2. 新增接口（`graph / node / sync-status / verify`）未上线或返回 `404/501` 时自动优雅降级，**后端补齐对应接口后，前端无需改页面即可自动激活完整体验**。

### 1.2 三层调用拓扑（为什么必须在 `zhishi/backend` 落地插件层）

```text
  竹渐前端（Electron / Android / Web 预览）
       │  同源请求：
       │  · GET/PUT/DELETE /api/v1/system/plugins*
       │  · GET/POST       /api/v1/plugins/tcn/*
       │  · GET            /api/v1/tasks/today
       ▼
  zhishi/backend（本地 FastAPI，按 data/users/<account_key>/zhishi.db 账号隔离）
       │  ① 宿主插件框架：plugins/external.py + plugins/registry.py + api/system.py
       │  ② 预装核心插件：backend/official_plugins/tcn/
       │     ├─ 读本地 SQLite：global_questions / quiz_answers / documents（计算本地证据 & 匹配题数）
       │     ├─ 订阅事件：answer.graded（异步后台线程上报，绝不阻塞判题热路径）
       │     └─ 读取账号云端登录态 → 获取 user_hash
       │
       ├──[有环境变量 TCN_API_KEY]──▶ 直连 TCN 引擎（/v1/user/*）+ 静态图谱（graph/domains）
       └──[无 TCN_API_KEY 回退]─────▶ 代理 zhixu-backend 云端：
                                       · GET /api/v1/kt/{summary,gaps,vulnerabilities,lvr-alert}
                                       · GET /api/v1/kb/tcn-domains/{domain_id}/graph  ← 云端已有！
                                       · GET /api/v1/kb/tcn-domains                    ← 云端已有！
```

> **重要发现（可直接复用，切勿重复造轮子）**：
> - `zhixu-backend/app/api/v1/kb.py:641` **已经实现** `GET /api/v1/kb/tcn-domains/{domain_id}/graph`（返回 `DomainTcnGraphOut`：`domain / domain_label / nodes / edges / next_nodes`）与 `GET /api/v1/kb/tcn-domains`；
> - `zhishi/backend/packaging/zhishi-backend.spec:35` **已经打包** `backend/official_plugins` 到冻结资源目录 `official_plugins/`，且 `plugins/external.py:preinstall_official_plugins()` 会在首次启动自动将其预装为 `official` 信任态并阻止 `DELETE` 卸载；
> - 因此 **`tcn` 插件推荐迁入 `zhishi/backend/official_plugins/tcn/`**，以「预装核心官方插件」形态随客户端发布（默认启用、不可卸载、可逆停用、不在沙箱隔离模式下运行、可随版本升级）。

### 1.3 三阶段落地范围

| 阶段 | 优先级 | 范围 | 验收目标 |
| :--- | :--- | :--- | :--- |
| **Phase 1** | **P0（本期必闭环）** | `BE-1` 核心能力元数据与预装分发、`BE-2` `GET /graph`、`BE-3` 21 学科中文名/4 态/空画像防泄露/`node_id` Query 传参、`BE-4` `GET /sync-status` & 结构化 `POST /check`、`BE-5` `GET /node` 与精确标签匹配 | `学情 → 概览 / 知识地图`、`插件 → 核心能力`、`设置` 开关、交卷轻条全链路真后端绿灯 |
| **Phase 2** | **P1（闭环增强）** | `BE-6` `今日任务` `payload.source / node_id`、`BE-7` `POST /verify`（Tina 核验写回）、`BE-8` AI 出题/OCR 打标对齐标准节点 | 打通 `已在今日` 与「判断不准 → Tina 核验写回」，降低 `skipped_no_node` |
| **Phase 3** | **P2（远期扩展）** | `BE-9` `GET /footprint-graph`（已接触节点子图 + 15 个学科 `cross_edges.json` 跨学科边） | 支撑二期「已学关联星图」（已学 ≥ 3 节点且有连线才显示） |

---

## 二、宿主框架最小改动清单（`zhishi/backend/src`）

除新增 `backend/official_plugins/tcn/` 之外，宿主仅需 **4 处克制改动**（保持与现有插件生态 100% 向后兼容）：

### 2.1 清单校验扩展（`backend/src/plugins/external.py`）
- 在 `validate_manifest()`（约 L379–495）新增 3 个可选字段的宽容规范化：
  - `tier: str`：仅允许 `"core" | "official" | "community"`，缺省时不填（或由 `registry` 推导）；**安全红线**：第三方插件包在 `plugin.json` 里自声明 `tier: "core"` **不得生效**！只有在 `trust == "official"` 且位于官方预装包源（`is_preinstalled_official(plugin_id)` 或 `source == "builtin"`）时，宿主才允许输出 `tier: "core"`。
  - `hide_from_market: bool`：默认 `False`（仅官方/核心插件允许生效）。
  - `nav_hidden: bool`：默认 `False`（声明为 `True` 或 `tier == "core"` 时，前端不将其注入侧栏插件位）。

### 2.2 状态汇总透出（`backend/src/plugins/registry.py`）
- 在 `PluginRegistry.status()` 的 `builtin`（约 L1652–1705）与 `external`（约 L1712–1758）输出字典中补齐 3 个字段：
  ```python
  "tier": "core" if _is_trusted_core(plugin_id, meta, trust) else ("official" if is_official else "community"),
  "hide_from_market": bool(meta.get("hide_from_market")) and is_official,
  "nav_hidden": bool(meta.get("nav_hidden")) or (tier == "core"),
  ```
- **内置/预装默认启用**：确认 `tcn` 在首次启动预装后默认 `enabled = True`；被用户调用 `PUT /api/v1/system/plugins/tcn {"enabled": false}` 停用后，持久化停用状态，重启后保持停用（不强制重新打开），且立即 `detach_plugin("tcn")` 停止消费 `answer.graded` 事件。
- 顺手清理 `registry.py:1667` 中内置默认 `author` 的旧品牌字符串，统一改为 `"竹渐官方"`。

### 2.3 卸载保护与市场过滤（`backend/src/api/system.py`）
- `delete_plugin()`（约 L1165–1200）：在现有 `BUILTIN_PLUGINS` 与 `is_preinstalled_official` 保护基础上，补充 `tier == "core"` 拦截，统一返回：
  - HTTP `400`，错误体 `{"detail": "tcn 是核心能力插件，只能暂停不能卸载", "code": "OFFICIAL_PLUGIN_PREINSTALLED"}`。
- `list_market_plugins()`（约 L469–481）：在返回给前端前，过滤掉 `hide_from_market == True` 或 `tier == "core"` 或 `plugin_id == "tcn"` 的条目（双保险：即使市场索引误配也不会露出）。

### 2.4 `今日任务` 原因字段（P1，`BE-6`，`backend/src/services/task.py`）
- 现有 `task_out()`（`backend/src/services/task.py:118`）已直接反序列化 `DailyTask.payload_json` 为 `payload: dict`，**无需改表结构**。
- 当任务生成器基于 `tcn` 前置断点或表面熟悉创建每日任务时，在 `payload` 中写入：
  ```json
  {
    "source": "tcn_gap",          // 或 "tcn_vulnerability"
    "node_id": "higher_math:洛必达法则",
    "domain": "higher_math",
    "tag": "洛必达法则"
  }
  ```
- **严禁破坏既有规则**：`今日任务` 仍只由系统自动派发并由 checker 按真实作答/学习行为自动核销，不新增手动勾选或手动加待办接口。

---

## 三、全部后端 API 详细规格（1:1 对齐前端契约）

### 3.1 通用协议硬规约

| 规则项 | 强制要求 |
| :--- | :--- |
| **路由前缀** | 全部挂载于 `api.route(...)` → 对外统一为 `/api/v1/plugins/tcn/*` |
| **错误响应体** | 复用 `zhishi/backend/src/core/errors.py` 的 `AppError` 扁平 JSON：`{"detail": "面向用户的中文说明", "code": "STABLE_ERROR_CODE"}`；**禁止**嵌套 `{"detail": {"code": ...}}` |
| **`node_id` 传参** | **一律走 Query 参数（`?node_id=...`）或 JSON Body**，严禁放进 URL Path 段（合法 ID 含 `/`，如 `higher_math:0/0型不定式极限`） |
| **未登录处理** | 无有效云端登录态或 token 失效时，受保护的读/写接口返回 **HTTP `401`**，`{"detail": "请先登录竹渐账号后查看认知诊断", "code": "AUTH_REQUIRED"}` |
| **沙箱受限处理** | 若插件因 `trust == "explicit"` 运行在隔离沙箱无法读取登录态，返回 **HTTP `403`**，`{"detail": "当前运行方式无法读取账号登录态", "code": "SANDBOX_RESTRICTED"}`（`sync-status` 与 `check` 返回 `200` + `mode: "sandbox_restricted"`） |
| **脱敏红线** | 所有响应与普通日志**严禁出现** `TCN_API_KEY`、`user_hash`、云端内网 IP/URL、JWT Token、Python Traceback |
| **账号隔离** | 所有内存缓存、同步统计、会话回执必须以 `account_key`（当前登录账号唯一键）为命名空间；切换账号/登出立即隔离；**严禁**写入 `PluginSlot` 全局共享槽 |
| **时间格式** | 所有时间戳统一 ISO-8601 UTC 或带偏移字符串（如 `"2026-12-17T10:30:00Z"`） |

---

### 3.2 `GET /api/v1/plugins/tcn/summary`（P0 · 兼容并增强 v0.3.1）

- **Query 参数**：
  - `only_user_related: bool = True`（默认只返回用户已导入资料归属、或 `visited_count > 0`、或有作答记录的学科；传 `false` 可返回全部 21 科）
  - `refresh: bool = False`（传 `true` 时强制绕过 10s 短缓存）
- **响应 `200 OK`**：
  ```json
  {
    "overall_mastery": 0.624,
    "global_lvr": 0.075,
    "lvr_level": "medium",
    "total_steps": 42,
    "last_active_node": "higher_math:洛必达法则",
    "updated_at": "2026-12-17T10:30:00Z",
    "covered_domains_count": 21,
    "domain_summary": [
      {
        "domain": "higher_math",
        "domain_label": "高等数学",
        "mastery_avg": 0.642,
        "node_count": 233,
        "visited_count": 28,
        "gap_count": 3,
        "vulnerability_count": 1,
        "user_related": true
      }
    ]
  }
  ```
- **空画像边界（必守）**：当上游 TCN 返回 `404 User not found` 或 `total_steps == 0` 时，**返回 `200 OK`**（非 404/500），`overall_mastery: null`、`global_lvr: 0`（数值型，前端 `types.ts` 按 `number` 接收）、`lvr_level: "none"`、`total_steps: 0`、`domain_summary` 仅保留用户已导入资料关联的学科（`visited_count: 0`, `mastery_avg: null`）或 `[]`。

---

### 3.3 `GET /api/v1/plugins/tcn/gaps`（P0 · 兼容并增强 v0.3.1）

- **Query 参数**：`domain: str | None = None`（**注意**：前端全科查询时会传 `domain=` 空字符串，后端必须将 `domain == ""` 等同于 `None` 处理）、`limit: int = 50`（`1..200`）、`threshold: float = 0.6`（`0.0..1.0`）
- **响应 `200 OK`**：
  ```json
  {
    "total": 3,
    "items": [
      {
        "node_id": "higher_math:洛必达法则",
        "name": "洛必达法则",
        "domain": "higher_math",
        "domain_label": "高等数学",
        "mastery": 0.38,
        "status": "risk",
        "visited": true,
        "child_count": 3,
        "blocking_names": ["微分中值定理", "泰勒公式"],
        "local_evidence": { "correct": 1, "wrong": 3, "unknown": 0 }
      }
    ]
  }
  ```
- **强约束**：
  1. `total_steps == 0` 时**必须返回** `{"total": 0, "items": []}`，严禁返回 TCN 默认先验产生的 1116 个未访问节点！
  2. 过滤 `visited == False` 的节点（仅返回真正已接触、或明确阻挡已接触后代节点的前置断点）。
  3. 按「是否阻挡后续节点优先 → `mastery` 升序」排序。

---

### 3.4 `GET /api/v1/plugins/tcn/vulnerabilities`（P0 · 兼容并增强 v0.3.1）

- **Query 参数**：`domain: str | None = None`（同上，`domain=""` 等同 `None`）、`limit: int = 50`、`threshold: float = 0.7`
- **上游字段映射注意**：TCN 引擎 `/v1/user/vulnerabilities/{user_hash}` 原生字段为 `fragility_score` 与 `weak_prerequisites`；插件层需统一归一化输出（保留清晰语义字段）：
  ```json
  {
    "total": 1,
    "items": [
      {
        "node_id": "discrete_math:谓词逻辑",
        "name": "谓词逻辑",
        "domain": "discrete_math",
        "domain_label": "离散数学",
        "mastery": 0.85,
        "status": "familiar",
        "vulnerability_score": 0.62,
        "weak_prereqs": [
          {
            "node_id": "discrete_math:命题与联结词",
            "name": "命题与联结词",
            "mastery": 0.38,
            "status": "risk"
          }
        ]
      }
    ]
  }
  ```
- `total_steps == 0` 时必须返回 `{"total": 0, "items": []}`。

---

### 3.5 `GET /api/v1/plugins/tcn/lvr`（P0 · 兼容并增强 v0.3.1）

- **Query 参数**：`domain: str | None = None`（同上，`domain=""` 等同 `None`）、`limit: int = 20`（`1..100`）
- **响应 `200 OK`**：
  ```json
  {
    "global_lvr": 0.075,
    "lvr_level": "medium",
    "total": 2,
    "items": [
      {
        "parent_id": "higher_math:洛必达法则",
        "parent_name": "洛必达法则",
        "parent_mastery": 0.38,
        "child_id": "higher_math:微分中值定理",
        "child_name": "微分中值定理",
        "child_mastery": 0.76,
        "gap": 0.38,
        "domain": "higher_math",
        "domain_label": "高等数学",
        "suggestion": "先巩固「洛必达法则」，再回头验证「微分中值定理」"
      }
    ]
  }
  ```
- **`lvr_level` 统一标准**：后端统一输出 `"none" | "low" | "medium" | "high"`（如上游返回 `"normal"` 归一为 `"none"`，`"warning"` 归一为 `"medium"`，`"critical"` 归一为 `"high"`）。

---

### 3.6 `GET /api/v1/plugins/tcn/graph`（P0 · `BE-2` 核心新增）

- **用途**：为 `学情 → 知识地图` 提供单学科完整先修 DAG（节点 + 先修边 + 推荐下一步）。
- **Query 参数**：
  - `domain: str`（必填，须属于 21 个合法学科 ID；非法学科返回 `400 INVALID_DOMAIN`）
  - `only_visited: bool = False`（`true` 时仅返回 `visited == True` 节点，以及 `source` 和 `target` **同时**在子集内的边）
- **数据源优先级**：
  1. 若走云端代理模式：可调用 `zhixu-backend` 既有的 `GET /api/v1/kb/tcn-domains/{domain}/graph` 获取骨架与掌握度，再在本地 `tcn` 插件叠加 `status`（4 态+未开始）与本地 `QuizAnswer` 证据计数；
  2. 若走直连模式（配置 `TCN_API_KEY`）：从随插件打包或同步的学科 `nodes.json` + `inner_edges.json` 加载拓扑，结合 `/v1/user/summary` + `/gaps` + `/vulnerabilities` + `/lvr_alert`（或 `/v1/user/report/{user_hash}`）填充节点掌握度并计算 `next_nodes`。
- **响应 `200 OK`**：
  ```json
  {
    "domain": "higher_math",
    "domain_label": "高等数学",
    "updated_at": "2026-12-17T10:30:00Z",
    "nodes": [
      {
        "id": "higher_math:0/0型不定式极限",
        "name": "0/0型不定式极限",
        "mastery": 0.42,
        "status": "risk",
        "visited": true,
        "confidence": 0.72,
        "attempts": 5,
        "correct": 2,
        "wrong": 3,
        "unknown": 0,
        "exam_weight": "high"
      },
      {
        "id": "higher_math:曲率与曲率半径",
        "name": "曲率与曲率半径",
        "mastery": null,
        "status": "unseen",
        "visited": false,
        "confidence": null,
        "attempts": 0,
        "correct": 0,
        "wrong": 0,
        "unknown": 0,
        "exam_weight": "low"
      }
    ],
    "edges": [
      {
        "source": "higher_math:洛必达法则",
        "target": "higher_math:0/0型不定式极限",
        "weight": 0.95
      }
    ],
    "next_nodes": [
      {
        "id": "higher_math:洛必达法则",
        "name": "洛必达法则",
        "mastery": 0.38,
        "status": "risk",
        "kind": "prereq",
        "reason": "阻挡「0/0型不定式极限」「微分中值定理」等 3 个后续知识点"
      }
    ]
  }
  ```
- **硬边界**：
  - 未访问节点必须输出 `"visited": false, "mastery": null, "status": "unseen"`；
  - `edges` 中不能出现指向不存在 `node.id` 的悬空边（构建时做集合过滤）；
  - 单学科（如高数 233 节点）本地响应目标 P95 `< 300ms`。

---

### 3.7 `GET /api/v1/plugins/tcn/node`（P0 · `BE-5` 核心新增）

- **用途**：点击任意节点/待补项时，获取完整判断依据、直接前置/后续及本地题库匹配情况。
- **Query 参数**：`node_id: str`（必填，Query 传参，必须正确处理含 `/` 的 ID 如 `higher_math:0/0型不定式极限`）。
- **错误码**：节点不存在返回 `404 NODE_NOT_FOUND`。
- **响应 `200 OK`**：
  ```json
  {
    "id": "higher_math:0/0型不定式极限",
    "name": "0/0型不定式极限",
    "domain": "higher_math",
    "domain_label": "高等数学",
    "status": "risk",
    "mastery": 0.42,
    "confidence": 0.72,
    "visited": true,
    "vulnerability_score": null,
    "local_evidence": {
      "attempts": 5,
      "correct": 2,
      "wrong": 3,
      "unknown": 0,
      "last_answered_at": "2026-12-17T09:50:00Z",
      "source": "local"
    },
    "matched_question_count": 6,
    "matched_tags": ["0/0型不定式极限", "0/0型不定式"],
    "prerequisites": [
      { "id": "higher_math:洛必达法则", "name": "洛必达法则", "mastery": 0.38, "status": "risk", "visited": true }
    ],
    "dependents": [
      { "id": "higher_math:泰勒公式", "name": "泰勒公式", "mastery": null, "status": "unseen", "visited": false }
    ]
  }
  ```
- **诚实依据说明**：若用户有云端诊断记录（`visited: true`）但本机 `quiz_answers` 无对应作答，令 `local_evidence.attempts = 0` 且 `local_evidence.source = "cloud_only"`，前端据此显示「来自账号云端学习记录，本机暂无作答明细」。
- **无题兜底**：本地未匹配到任何题目时正常返回 `200 OK`，`matched_question_count: 0`、`matched_tags: []`（不报错）。

---

### 3.8 `GET /api/v1/plugins/tcn/sync-status` & `POST /api/v1/plugins/tcn/check`（P0 · `BE-4`）

- **`GET /api/v1/plugins/tcn/sync-status?session_id=<optional>`**：
  - 永不因未登录/离线/沙箱受限而返回 500；始终返回 `200 OK` 与清晰 `mode` 字段，方便前端渲染同步 Popover、交卷轻条与自检面板：
  ```json
  {
    "logged_in": true,
    "service_ok": true,
    "mode": "ok",
    "message": "连接正常，本地作答会自动同步",
    "covered_domains_count": 21,
    "updated_at": "2026-12-17T10:30:00Z",
    "last_synced_at": "2026-12-17T10:28:15Z",
    "queued": 0,
    "synced": 18,
    "skipped_no_node": 5,
    "skipped_unsupported_domain": 6,
    "failed": 0,
    "session_result": {
      "session_id": "sess_abc",
      "status": "synced",
      "updated_nodes": [
        { "id": "higher_math:洛必达法则", "name": "洛必达法则" },
        { "id": "higher_math:0/0型不定式极限", "name": "0/0型不定式极限" }
      ],
      "skipped_count": 1,
      "failed_count": 0
    }
  }
  ```
  - `mode` 枚举（与 `frontend/src/features/learning/cognitive/types.ts` 1:1 锁定）：`"ok" | "paused" | "sandbox_restricted" | "offline"`（未登录通过 `logged_in: false` 表达；服务异常通过 `service_ok: false` + `mode: "offline"` 表达）。
  - 未传 `session_id` 时省略 `session_result` 或置为 `null`；传入刚交卷的 `session_id` 且后台线程仍在处理队列时，返回 `session_result.status = "pending"`（前端会以 2s 间隔轻轮询最多 4 次直至收敛）。
- **`POST /api/v1/plugins/tcn/check`**：主动探活一次登录态 + 上游连接，返回与 `sync-status` 一致的结构化 JSON，并**必须附加 `covered_domains: string[]`**（如 `["higher_math", "discrete_math", ...]`，供前端 `CorePluginCheckPanel.tsx` 渲染覆盖学科中文清单），**禁止返回中文键名原始字典让前端吐 `<pre>` JSON**。

---

### 3.9 `POST /api/v1/plugins/tcn/verify`（P1 · `BE-7`）

- **用途**：用户在节点详情点「判断不准？让 Tina 核验」，经 Tina 追问或 1 题核验后写回诊断引擎。
- **请求体**：
  ```json
  {
    "node_id": "higher_math:洛必达法则",
    "outcome": "pass",
    "evidence_type": "tina_check",
    "note": "能独立推导并完成 0/0 型变式"
  }
  ```
- **硬校验**：
  - `evidence_type` 仅允许 `"tina_check"`（不提供 `manual_override` / `new_value` 裸改分字段，守住「可验证认知状态」底线）；
  - `outcome` 仅允许 `"pass" | "fail" | "uncertain"`；
  - 上报上游 `/v1/user/learning/evidence` 或等效 `predict`（`pass` → `correct`、`fail` → `incorrect`、`uncertain` 仅记不降不升），写入后立刻清空当前账号读缓存。
- **响应 `200 OK`**：
  ```json
  {
    "ok": true,
    "node_id": "higher_math:洛必达法则",
    "status": "verify",
    "mastery": 0.64,
    "updated_at": "2026-12-17T10:35:00Z"
  }
  ```

---

### 3.10 `GET /api/v1/plugins/tcn/footprint-graph`（P2 · `BE-9`）

- **Query 参数**：`include_cross: bool = True`
- **逻辑**：从当前账号所有已接触节点（`visited == True`）构建子图，加载对应学科的 `inner_edges.json` 与 `cross_edges.json`（15 个学科已具备），仅保留**两端都在已接触节点集合内**的边。
- **响应 `200 OK`**：
  ```json
  {
    "nodes": [
      { "id": "higher_math:定积分物理应用", "name": "定积分物理应用", "domain": "higher_math", "domain_label": "高等数学", "status": "mastered", "mastery": 0.84 },
      { "id": "physics:功与能定理", "name": "功与能定理", "domain": "physics", "domain_label": "物理学", "status": "verify", "mastery": 0.63 }
    ],
    "edges": [
      { "source": "higher_math:定积分物理应用", "target": "physics:功与能定理", "kind": "cross", "weight": 0.95 }
    ]
  }
  ```

---

## 四、核心业务逻辑与 8 个必避工程雷区

### 4.1 统一状态分档判定算法（Single Source of Truth）

对任意节点 `n`，后端按以下**严格优先级**判定 `status`（从上到下首次命中即止）：

| 优先级 | 条件 | 输出 `status` | 说明 |
| :--- | :--- | :--- | :--- |
| 1 | `total_steps == 0` 或 `not n.visited` 或 `n.mastery is None` | `"unseen"` | 绝不将引擎默认先验值标为风险 |
| 2 | `n.id in vulnerability_set`（即 `mastery >= 0.70` 且存在未过关前置） | `"familiar"` | 表面熟悉（需回补前置/验证） |
| 3 | `n.id in gap_set` 或 `n.id in lvr_blocking_parents` 或 `n.mastery < 0.60` | `"risk"` | 存在风险 / 前置断点 |
| 4 | `(n.attempts is not None and n.attempts < 2)` 或 `0.60 <= n.mastery < 0.70` 或 `(n.confidence is not None and n.confidence < 0.50)` | `"verify"` | 证据不足或处于临界区间，仍需验证 |
| 5 | 其余（`n.mastery >= 0.70` 且无薄弱前置且证据充分） | `"mastered"` | 真正掌握 |

### 4.2 标签 ↔ TCN 节点匹配算法（消除「导数 → 偏导数」泛化误配）

本地题目 `GlobalQuestion.tags`（JSON 字符串数组）映射到 TCN 节点时，必须遵循**四级优先级 + 学科约束**：

1. **前置过滤**：若题目关联的 `Document` 已标注学科且明确不属于 21 科 → 直接记 `skipped_unsupported_domain`；若 `tags` 为空或全空白 → 直接记 `skipped_no_node`。
2. **第 1 级（精确全称）**：若 tag 带 `domain:node_name` 且直接命中节点表 → 立即采用。
3. **第 2 级（学科内精确名 / 别名表）**：规范化（去首尾空白、全角转半角、统一大小写、去末尾「的概念/原理/方法」等可选停用后缀）后，在文档所属学科（若未知则在用户相关学科，最后才全 21 科）中做**精确名称或显式别名表匹配**。
4. **第 3 级（受限子串匹配，防短词误配）**：
   - 仅允许 `len(normalized_tag) >= 4`（中文 ≥ 4 字）才参与包含匹配；
   - **禁止**泛化短词（如 `"导数"`、`"极限"`、`"函数"`、`"矩阵"`、`"概率"`、`"图"`、`"树"`）模糊命中更窄的高阶节点（如 `"偏导数"`、`"方向导数"`），短词必须通过精确节点名或显式别名表指向基础概念节点（如 `"导数" -> "higher_math:导数概念"`）；
   - 若同时命中 ≥ 2 个不同学科的候选节点且文档未指定学科 → 判定歧义，**宁可跳过记 `skipped_no_node` 也绝不猜错**。
5. **节点反查本地题数（`BE-5`）**：使用与上报**完全同一套匹配器**（单一纯函数模块 `node_matcher.py`），确保「做题能上报到节点 X」与「在节点 X 点去练题能找到这批题」100% 对称！

### 4.3 异步作答上报队列（`answer.graded`）

- 订阅宿主业务事件 `api.on_event("answer.graded", on_answer_graded)`（事件结构见 `backend/src/plugins/events.py:82-94`，含 `question_id / status / session_id`）。
- **状态白名单**：仅处理 `status in ("correct", "wrong")`；`unknown / partial / pending` 直接忽略，不计入失败。
- **幂等去重**：同一 `(account_key, session_id, question_id)` 在同场会话内已成功上报过的记录去重，避免重复点击或重试导致 `total_steps` 虚高。
- **会话归集**：内存 + `PluginDataStore` 轻量记录最近 50 场 `session_id` 的同步明细（`status / updated_nodes / skipped_count / failed_count`），供 `GET /sync-status?session_id=...` 查询（不保存题干或用户作答全文）。
- **缓存失效**：每次上报成功后，立即清除当前 `account_key` 的读缓存（10s TTL）。
- **停用即停**：用户将 `tcn` 设为 `enabled=false` 时，宿主 `detach_plugin("tcn")` 关闭派发门，队列不再消费也不再发外网请求。

### 4.4 21 个学科中文名权威表（`domain_labels.py`，对齐 `zhishi-web`）

| domain_id | 中文名 | domain_id | 中文名 | domain_id | 中文名 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `higher_math` | 高等数学 | `computer_org` | 计算机组成原理 | `univ_physics` | 大学物理 |
| `math` | 数学基础 | `os` | 操作系统 | `circuit_analysis` | 电路分析 |
| `linear_algebra` | 线性代数 | `network` | 计算机网络 | `analog_elec` | 模拟电子 |
| `probability` | 概率统计 | `database` | 数据库原理 | `digital_elec` | 数字电子 |
| `discrete_math` | 离散数学 | `ml_intro` | 机器学习导论 | `politics` | 政治理论 |
| `data_structure` | 数据结构 | `software_eng` | 软件工程 | `accounting` | 会计学 |
| `c_lang` | C 语言 | `physics` | 物理学 | `cet_english` | 大学英语 |

### 4.5 8 个必避工程雷区

1. ⚠️ **含 `/` 节点 ID 404**：绝不定义 `/node/{node_id}` 路径参数路由，统一 `GET /node?node_id=...`；且用 FastAPI `Query(...)` 自动 URL 解码，测试必须覆盖 `higher_math:0/0型不定式极限`。
2. ⚠️ **空画像泄露 1116 默认节点**：TCN 引擎在用户 0 步时可能返回全图先验，`summary / gaps / vulnerabilities / lvr` 必须在 `total_steps == 0` 时统一拦截返回空集合。
3. ⚠️ **上游字段名差异**：TCN 引擎 `/v1/user/vulnerabilities` 返回 `fragility_score` + `weak_prerequisites`，插件必须归一为 `vulnerability_score` + `weak_prereqs`。
4. ⚠️ **`lvr_level` 枚举漂移**：上游可能出现 `normal / warning / critical` 或 `none / low / medium / high`，后端统一归一为 `none / low / medium / high`。
5. ⚠️ **跨账号缓存串号**：`zhishi` 的 `switch_user()` 为进程级切换；若读缓存用全局 dict 且 key 未含 `account_key`，切换账号会看到上一个用户的学情！
6. ⚠️ **误把 `tier: "core"` 信任给第三方包**：任何 `trust != "official"` 的外部 zip 包即使 `plugin.json` 手写了 `"tier": "core"` 或 `"hide_from_market": true`，宿主也必须强制忽略。
7. ⚠️ **敏感信息泄露**：异常兜底时绝不把 `httpx` 请求 URL（含 `user_hash`）、请求头（含 `TCN_API_KEY` / Bearer Token）原样塞入 `AppError.message` 或 `check` 响应。
8. ⚠️ **旧文档/文案残留与空字符串 `domain=`**：同步清理原 v0.3.1 内置文案中的「仅支持 4 科」「本地刷题不计入」矛盾表述与停用旧品牌名（全部统一为 `竹渐`、`可信认知网络`）；同时注意前端全科查询会传 `domain=` 空串，不可将其当作非法学科过滤导致返回空列表。

---

## 五、测试集与测试数据规范（质量兜底核心章节）

> **强制原则**：所有后端代码必须伴随可离线、确定性、毫秒级可重复运行的 `pytest` 自动化测试，**禁止**依赖真实公网 TCN 服务或污染开发者的 `data/zhishi.db`（严格复用 `backend/tests/conftest.py` 的临时配置与 `_reset_current_user` 夹具）。

### 5.1 测试文件布局与 Golden 测试数据集规范

建议按职责建立 **6 个 pytest 测试文件 + 1 个固定夹具目录**：

```text
zhishi/backend/tests/
├── fixtures/tcn/                                  # 标准化 Golden 测试数据集（UTF-8 JSON）
│   ├── graph_higher_math_mini.json                # 18 节点 6 阶段高数微图（含 `/` 节点、汇合、前置断点、5 态全覆盖）
│   ├── graph_cross_domain_mini.json               # 高数 + 物理含 cross_edges（P2 星图与跨学科测试）
│   ├── questions_and_answers_golden.json          # 标注金标集：精确/别名/易误配短词/OCR 空标签/未覆盖学科
│   ├── upstream_tcn_responses.json                # 模拟 TCN 引擎与 zhixu-backend 各类正常/空画像/异常响应
│   └── privacy_canary.json                        # 隐私金丝雀常量（断言 0 泄露）
├── test_tcn_core_plugin_lifecycle.py              # L1/L2：预装、tier=core、不可卸载、市场隐藏、停用即停事件
├── test_tcn_matcher_and_states.py                 # L1：4 态+未开始真值表、标签匹配消歧、21 科中文名、LVR 归一
├── test_tcn_http_contract.py                      # L2：全部 HTTP 接口 Schema、状态码、含 `/` node_id、空画像防泄露
├── test_tcn_event_sync_pipeline.py                # L3：answer.graded 异步上报、去重、session 回执、停用阻断、缓存失效
├── test_tcn_security_and_isolation.py             # L4：A/B 多用户隔离、沙箱 explicit 降级、金丝雀密钥 0 泄露、第三方防提权
└── test_tcn_perf_and_regression.py                # L5：233 节点高数全图 + 1000 条本地作答联查性能（P95 < 300ms）
```

### 5.2 Golden 测试数据集构造硬标准（每份夹具必须包含的边界样本）

#### 1. `graph_higher_math_mini.json`（图谱与状态金标）
必须同时包含以下 **7 类典型节点**：
- `higher_math:实数与极限`（阶段 1，`mastered`，`mastery=0.88`，`visited=True`，本地对 4 错 0）
- `higher_math:导数概念`（阶段 2，`mastered`，`mastery=0.82`，`visited=True`，本地对 3 错 1）
- `higher_math:洛必达法则`（阶段 2，`risk`，`mastery=0.38`，`visited=True`，本地对 1 错 3，阻挡 3 个后续节点 → **典型前置断点**）
- `higher_math:0/0型不定式极限`（阶段 3，**ID 含 `/`**，`risk`，`mastery=0.42`，`visited=True`，前置=`洛必达法则`）
- `higher_math:微分中值定理`（阶段 3，`familiar`，`mastery=0.81`，`vulnerability_score=0.62`，前置=`洛必达法则` 未过关 → **典型表面熟悉 + LVR 违例**）
- `higher_math:泰勒公式`（阶段 4，`verify`，`mastery=0.64`，`visited=True`，仅作答 1 题 → **证据不足仍需验证**）
- `higher_math:曲率与曲率半径`（阶段 5，`unseen`，`mastery=None`，`visited=False`，即使上游先验给 `0.45` 也必须归一为 `unseen`）
- 另包含 1 条**故意构造的悬空边**（指向不存在的 `higher_math:ghost_node`），用于测试后端自动清洗悬空边。

#### 2. `questions_and_answers_golden.json`（标签匹配金标，至少 12 道标注题）
| 样本 ID | 文档学科 | `tags` 原值 | 期望匹配结果 | 验证目标 |
| :--- | :--- | :--- | :--- | :--- |
| `Q01` | `higher_math` | `["higher_math:洛必达法则"]` | `higher_math:洛必达法则` | 带前缀精确命中 |
| `Q02` | `higher_math` | `["0/0型不定式极限"]` | `higher_math:0/0型不定式极限` | 含 `/` 节点精确命中 |
| `Q03` | `higher_math` | `["0/0型不定式"]`（别名） | `higher_math:0/0型不定式极限` | 别名表命中 |
| `Q04` | `higher_math` | `["导数"]`（短词易误配） | `higher_math:导数概念`（**绝不能**落到 `偏导数`） | 短词消歧红线 |
| `Q05` | `higher_math` | `["  洛必达法则  "]`（含空白） | `higher_math:洛必达法则` | 空白与规范化 |
| `Q06` | `None`（未标学科） | `["集合"]`（多学科歧义短词） | `None`（`skipped_no_node`） | 歧义宁跳过不乱配 |
| `Q07` | `higher_math` | `[]`（OCR 空标签） | `None`（`skipped_no_node`） | OCR 无标签诚实跳过 |
| `Q08` | `art_history`（非 21 科） | `["文艺复兴"]` | `None`（`skipped_unsupported_domain`） | 非覆盖学科区分统计 |
| `Q09` | `higher_math` | `["泰勒公式"]`（仅 `unknown` / `partial` 作答） | 匹配节点，但 `answer.graded` **不上报** | 作答状态白名单 |
| `Q10` | `higher_math` | 无任何本地题关联 `higher_math:曲率与曲率半径` | `matched_question_count == 0` | 无题双出口前置条件 |

#### 3. `privacy_canary.json`（安全金丝雀）
固定注入以下哨兵字符串到环境变量、Mock 上游响应和异常堆栈中：
- `CANARY_TCN_API_KEY = "sk-canary-tcn-secret-999888"`
- `CANARY_USER_HASH = "uhash_canary_deadbeef_001"`
- `CANARY_INTERNAL_URL = "http://10.99.88.77:18080/internal"`
- `CANARY_BEARER_TOKEN = "eyJ.canary.jwt.token"`

---

### 5.3 必测用例矩阵（42 条规范用例，CI 必须 100% 绿灯）

#### L1 · 单元与纯函数测试（`test_tcn_matcher_and_states.py`）
- `TC-01`：5 态真值表逐分支验证（`unseen` > `familiar` > `risk` > `verify` > `mastered` 优先级无冲突）。
- `TC-02`：`visited=False` 但上游返回默认先验 `mastery=0.45` → 必须判为 `status="unseen", mastery=None`。
- `TC-03`：`mastery=0.85` 但 `attempts=1` 且无薄弱前置 → 判为 `status="verify"`（证据不足不直接宣称真正掌握）。
- `TC-04`：`lvr_level` 全部输入值归一验证（`none/normal/low/medium/high/warning/critical/unknown`）。
- `TC-05`：21 个学科 ID 全部有非空中文名，且与 `TCN-Trustworthy-Cognitive-Network-/graph/domains/` 实际目录集合 1:1 一致（防止新增或拼写漂移）。
- `TC-06`：未知新学科 ID 回退展示 `domain_label` 或去下划线原串，不抛异常。
- `TC-07`：运行 `questions_and_answers_golden.json` 全部 10 类样本，匹配准确率 **100%**（重点断言 `Q04「导数」!=「偏导数」`）。
- `TC-08`：匹配器对称性断言——任意题 `q` 上报映射到节点 `n` 当且仅当 `match_questions_for_node(n)` 包含 `q`。
- `TC-09`：悬空边清洗——图谱构建自动剔除 `source` 或 `target` 不在 `nodes` 中的边。

#### L2 · 插件生命周期与宿主扩展测试（`test_tcn_core_plugin_lifecycle.py`）
- `TC-10`：首次启动自动从 `official_plugins/tcn` 预装，默认 `enabled=True`、`official=True`、`preinstalled=True`、`tier="core"`、`hide_from_market=True`、`nav_hidden=True`。
- `TC-11`：`DELETE /api/v1/system/plugins/tcn` 返回 `400` 且 `code == "OFFICIAL_PLUGIN_PREINSTALLED"`，文件与数据完好无损。
- `TC-12`：`GET /api/v1/system/plugins/market` 即使上游市场列表包含 `tcn` 或 `hide_from_market=True` 条目，返回列表也不含该插件。
- `TC-13`：`PUT /api/v1/system/plugins/tcn {"enabled": false}` 成功停用并持久化；重载插件后仍保持停用；再次 `enabled: true` 恢复可用且历史本地记录不丢。
- `TC-14`：第三方外部 zip 包在 `plugin.json` 伪造 `"tier": "core", "hide_from_market": true`，宿主强制忽略（输出 `tier == "community", hide_from_market == False`）且允许正常卸载。

#### L2 · HTTP 契约与边界测试（`test_tcn_http_contract.py`）
- `TC-15`：`GET /summary` 正常态返回全部字段且 `only_user_related=true` 过滤掉无关学科；`only_user_related=false` 返回全部 21 科。
- `TC-16`：空画像（上游返回 `404 User not found` 或 `total_steps=0`）时，`/summary` 返回 `200` 且 `total_steps=0, overall_mastery=None`；`/gaps`、`/vulnerabilities`、`/lvr` 均返回 `total=0, items=[]`（**绝不泄露 1116 默认节点**）。
- `TC-17`：`GET /vulnerabilities` 正确将上游 `fragility_score` / `weak_prerequisites` 归一为 `vulnerability_score` / `weak_prereqs`。
- `TC-18`：`GET /graph?domain=higher_math` 返回完整 `nodes / edges / next_nodes`，所有未访问节点 `mastery=None, status="unseen"`；`only_visited=1` 仅返回已访问节点及两端均在子集内的边。
- `TC-19`：`GET /graph?domain=invalid_xxx` 返回 `400 INVALID_DOMAIN`（扁平 `AppError` JSON）。
- `TC-20`：`GET /node?node_id=higher_math%3A0%2F0%E5%9E%8B%E4%B8%8D%E5%AE%9A%E5%BC%8F%E6%9E%81%E9%99%90`（含 `/` 节点）返回 `200`，正确聚合本地 `correct/wrong/unknown` 与 `matched_question_count`。
- `TC-21`：`GET /node?node_id=higher_math:不存在节点` 返回 `404 NODE_NOT_FOUND`。
- `TC-22`：无本地题的节点调用 `GET /node` 返回 `200` 且 `matched_question_count == 0, matched_tags == []`。
- `TC-23`：有云端掌握度但本机无作答记录的节点，`local_evidence.attempts == 0` 且 `local_evidence.source == "cloud_only"`。
- `TC-24`：`GET /sync-status` 与 `POST /check` 在正常、未登录、已暂停、离线、沙箱受限 5 种状态下均返回 `200` + 对应 `mode` 枚举，不抛 500。
- `TC-25`：未登录调用 `/summary`、`/gaps`、`/vulnerabilities`、`/lvr`、`/graph`、`/node` 一律返回 `401 AUTH_REQUIRED`（扁平错误体）。
- `TC-26`：上游超时 / 503 时，读接口返回 `502/504` + 友好中文提示（扁平错误体），不阻塞其它本地接口。
- `TC-27`（P1）：`POST /verify` 合法 `evidence_type="tina_check"` 更新状态并清缓存；传入非法 `evidence_type="manual"` 或试图传 `mastery` 覆盖字段被 `400/422` 拒绝。
- `TC-28`（P2）：`GET /footprint-graph?include_cross=1` 仅返回已接触节点及两端已接触的 `inner` + `cross` 边；`include_cross=0` 不含 `cross` 边。

#### L3 · 事件流与集成闭环测试（`test_tcn_event_sync_pipeline.py`）
- `TC-29`：触发 `answer.graded`（`status="correct"` / `"wrong"`）→ 后台成功调 `POST /v1/user/predict`（仅发 `node_id / domain_id / user_action / session_id`，不含题干/答案全文）→ 清缓存 → `GET /sync-status?session_id=...` 返回 `status="synced"` 及命中的 `updated_nodes`。
- `TC-30`：触发 `answer.graded`（`status="partial"` / `"unknown"` / `"pending"`）→ 忽略不上报，不计入 `failed`。
- `TC-31`：同 `(session_id, question_id)` 重复触发 `answer.graded` → 幂等去重，上游 `/predict` 仅收到 1 次调用。
- `TC-32`：OCR 空标签题触发 `answer.graded` → `skipped_no_node += 1`；非覆盖学科题 → `skipped_unsupported_domain += 1`；均不报错不阻断答题。
- `TC-33`：上游 `/predict` 超时/500 → `failed += 1`，判题接口仍在 `< 50ms` 内返回不受影响。
- `TC-34`：停用 `tcn` 后再触发 `answer.graded` → 上游 `/predict` **0 次调用**，队列无新增。
- `TC-35`（P1）：`tasks` 服务基于断点生成今日任务 → `GET /api/v1/tasks/today` 返回 `payload.source == "tcn_gap"` 与 `payload.node_id`。

#### L4 · 安全、隐私与多用户隔离测试（`test_tcn_security_and_isolation.py`）
- `TC-36`：**双账号隔离**：账号 A 登录后查询 `/summary` 与 `/graph` 命中缓存 → `switch_user(B)` 切到账号 B → 查询 `/summary`、`/graph`、`/sync-status` 必须全部为账号 B 数据，**0 串号**；登出后返回 `401`。
- `TC-37`：**金丝雀 0 泄露**：在正常响应、401/403/502/504 错误响应、`POST /check`、`GET /sync-status` 与插件日志缓冲区（`GET /api/v1/system/plugins/tcn/logs`）中遍历断言，4 个 `privacy_canary.json` 字符串**出现次数全为 0**。
- `TC-38`：**沙箱受限态**：模拟 `trust == "explicit"` 加载 → `/summary` 等读接口返回 `403 SANDBOX_RESTRICTED`，`/sync-status` 返回 `mode == "sandbox_restricted"`，不读取云端登录态。
- `TC-39`：**全局槽禁写断言**：`plugin_registry` 的 `PluginSlot` 中不得存在任何 `tcn` 个人学情数据。

#### L5 · 性能与回归红线测试（`test_tcn_perf_and_regression.py`）
- `TC-40`：**真实 233 节点高数全图压测**：加载 `TCN-Trustworthy-Cognitive-Network-/graph/domains/domain_higher_math/{nodes.json,inner_edges.json}`（233 节点）+ 在临时 SQLite 写入 1000 条 `QuizAnswer` 联查 `GET /graph?domain=higher_math`，断言响应完整无悬空边且单次耗时 `< 300ms`（连续 10 次 P95 `< 300ms`）。
- `TC-41`：**全量 21 学科静态图谱健康检查**：遍历 21 科 `nodes.json` + `inner_edges.json`（及 15 科 `cross_edges.json`），断言 JSON 可解析、UTF-8 无乱码、节点 ID 前缀与 `domain` 一致、DAG 无自环。
- `TC-42`：**文案与术语回归检查**：扫描 `backend/official_plugins/tcn/` 全部源码与 JSON 文案，断言 0 次出现停用旧品牌名，0 次出现“仅覆盖 4 个学科”或“本地刷题记录不会计入”。

### 5.4 覆盖率与测试执行硬门禁

```powershell
# 在 zhishi/backend 目录运行（要求 0 failed, 0 skipped_unexpected）
..\.venv\Scripts\pytest tests/test_tcn_*.py -q

# 覆盖率检查（要求 node_matcher.py 与 state_classifier.py 覆盖率 >= 90%）
..\.venv\Scripts\pytest tests/test_tcn_*.py --cov=official_plugins/tcn --cov-report=term-missing

# 宿主题库与插件全量回归（防止破坏现有 70 套后端测试）
..\.venv\Scripts\pytest -q
```

---

## 六、分工拆包、集成门禁与打包交付 SOP

### 6.1 推荐并行分工（可 1 人串行，也可 2–3 人并行）

| 开发包 | 核心内容 | 对应 Issue | 预计工时 |
| :--- | :--- | :--- | :--- |
| **包 A：宿主元数据 + 预装骨架** | `external.py` / `registry.py` / `system.py`（`tier=core`、`hide_from_market`、`nav_hidden`、不可卸载）+ `official_plugins/tcn/` 迁入 + `test_tcn_core_plugin_lifecycle.py` | `BE-1` | 0.5–1 天 |
| **包 B：核心读接口 + 匹配器 + 图谱** | `state_classifier.py`、`node_matcher.py`、`domain_labels.py`、`summary/gaps/vulnerabilities/lvr/graph/node` + Golden 夹具与 `test_tcn_matcher_and_states.py` / `test_tcn_http_contract.py` / `test_tcn_perf_and_regression.py` | `BE-2`、`BE-3`、`BE-5` | 1.5–2 天 |
| **包 C：异步同步回执 + 安全隔离** | `answer.graded` 队列去重、会话回执存储、`sync-status` & 结构化 `check` + `test_tcn_event_sync_pipeline.py` / `test_tcn_security_and_isolation.py` | `BE-4` | 1 天 |
| **包 D（P1/P2 迭代）** | `今日任务` `payload.source`、`POST /verify`、AI/OCR 标签对齐、`GET /footprint-graph` | `BE-6`～`BE-9` | 按迭代排期 |

### 6.2 前后端集成门禁（合入 `preview` 前必做）

1. **移除前端契约临时白名单**：在 `zhishi/frontend/scripts/check-api-contract.mjs` 中核对 `/api/v1/plugins/tcn/*` 路由清单（插件动态路由随 `dynamic` 集合受控，确保方法与路径与真实插件注册 1:1 匹配）。
2. **双端自动化门禁全部绿灯**：
   ```powershell
   # 1) 后端全量 pytest
   cd backend
   ..\.venv\Scripts\pytest -q
   cd ..

   # 2) 前端全量快速门禁（tokens + redlines + contract + vitest + tsc + vite build）
   cd frontend
   npm run test:fast
   cd ..
   ```
3. **打包桌面测试包并校验预装插件随包打入**：
   ```powershell
   powershell -ExecutionPolicy Bypass -File backend/packaging/assemble_desktop.ps1 -CopyBackend
   ```
   - 必须确认产物 `desktop/app/release/win-unpacked/zhishi-backend/_internal/official_plugins/tcn/` 目录完整存在（含 `plugin.json` 与学科图谱/别名资源）。
   - 交付 QA 前确认产物内**不含**个人 `data/`、`storage/`、`tina.env` 及含密钥的日志。

### 6.3 真后端联调 & QA 验收清单

- [ ] **默认即开、不可卸载**：全新账号启动客户端 → `插件` 页置顶「核心能力」可见「可信认知网络」且默认开启、无卸载按钮；`插件市场` 中搜不到该插件；侧栏不增加多余插件入口。
- [ ] **可逆开关同步**：在 `设置 → 账号与云同步` 关闭开关 → 弹温和确认框 → 确认后 `学情` 退回本地统计且带「已暂停」提示；在 `插件 → 核心能力` 重新开启 → `学情` 恢复完整诊断，历史记录不丢。
- [ ] **0 记录诚实空态**：新登录但尚未刷覆盖学科题的账号打开 `学情` → 不展示 1116 个默认节点，显示引导提示与本地已有统计。
- [ ] **完整闭环**：刷 1 组带高数标签的题并交卷 → 结算页显示 1 行轻量同步条 → 点「查看学情 →」进入 `概览` 看到更新后的诊断焦点 → 切 `知识地图` 看到阶段轨道、点击「洛必达法则」高亮相邻边 → 点「去练题」（有题直进练习；无题展开「让 Tina 讲一遍并出题 / 去资料页出题」双出口）→ 点「让 Tina 讲解」或「判断不准？让 Tina 核验」正确呼出全局 Tina 栏且不叠双 Tina。
- [ ] **特殊节点与多端**：点击含 `/` 节点（`0/0型不定式极限`）详情加载正常无 404；切手机视口（390px）`知识地图` 默认列表 + `BottomSheet` +「查看全图」正常；暗色模式下零刺眼白块或失真色。
- [ ] **多账号隔离**：账号 A 登出换账号 B 登录 → `学情` 与同步状态立即刷新为账号 B，无任何残留。
