> **当前状态（2026-12 核对）**：流水线框架仍在；但「官方真业务示例 `english/exam_paper.py` /
> `english_exam_paper`」已随 English 合并删除，当前内置 `english` 没有注册 material 类型。
> 现在唯一示例是 `backend/tests_plugins/material-demo`（`demo_english_paper`，需 verified 安装）。
> 本文 §11 保留为历史设计说明，不要照它找当前代码/测试。
>
# 资料类型流水线（插件领域表 + 宿主分类 + 插件处理）

> 状态：**✅ 已实现（2026-12）**。代码：
> `backend/src/plugins/material_kinds.py`、`backend/src/plugins/api.py`
> （`api.material_kind` / `api.material_handler`）、
> `backend/src/plugins/registry.py`（`status.kinds` / 派发 / 停用清理）、
> `backend/src/services/material_pipeline.py`、
> `backend/src/services/kb.py`（解析完成点触发）。
> 示例插件：`backend/tests_plugins/material-demo`（演示类型 `demo_english_paper`）。
> 官方真业务示例：当前仓库没有（旧 `english_exam_paper` 已删除，见 §11 的历史说明）。

## 1. 它解决什么问题

以前新资料类型（比如「英语试卷」）只能靠主程序硬编码判断 + 主程序写库。
现在插件可以：

1. 用 `api.material_kind(...)` **声明自己认识哪类资料**（领域表）；
2. 宿主在文档解析完成后，用**宿主 LLM** 判断这份资料属于哪类（插件不用自己接模型）；
3. 命中后宿主把资料交给插件的 `api.material_handler(...)` 处理；
4. **宿主只保证「资料 + 解析文本」入库**；插件产生的结构化结果由插件自己通过
   `api.data` 保管（见 §5）。

一句话：**分类是宿主的，处理是插件的，结构化数据归插件自己，题库默认不动。**

## 2. 快速开始

`manifest`（`plugin.json`）声明权限：

```json
{
  "id": "my-english-plugin",
  "version": "1.0.0",
  "api_version": "1",
  "entry": "main.py",
  "permissions": ["material"]
}
```

`main.py`：

```python
PLUGIN = {"id": "my-english-plugin", "name": "我的英语插件", "version": "1.0.0"}


def register(api):
    # 1) 声明资料类型（领域表）
    api.material_kind(
        "english_exam_paper",                 # 全局唯一 id：[a-z0-9_]{1,32}
        "英语试卷",
        "英语试卷/练习卷：听力、单选、完形、阅读、写作等题型，题干以英文为主",
        examples=["中考英语真题卷", "Unit 3 单元测试卷"],
        priority=100,
    )

    # 2) 命中后的处理钩子（同步/async 均可）
    @api.material_handler("english_exam_paper")
    def handle(ctx):
        ctx.log(f"收到资料 {ctx.file_name}（{len(ctx.text)} 字）")
        # ctx.text 最多 20000 字；ctx.llm 的 prompt 也是 20000 字上限（超出会截断）。
        # 大资料请主动取片段/分段，别把全文直接拼进一个 prompt。
        body = ctx.text_for_prompt(8000)
        raw = ctx.llm("抽取试卷标题与题目，严格输出 JSON……" + body, timeout=60)
        data = parse_json(raw)
        # 结构化结果归插件自己：用户级、跨端同步、按 document_id 存
        api.data.set("papers", ctx.document_id, data)
        # 返回值只用于事件/日志；宿主题库不会写
        return {"store": True, "structured": data}

    # 可选：把处理过程/结果也记录到插件日志
    @api.on_event("material.processed")
    def on_processed(payload):
        api.log.info("资料处理完成：%s", payload["document_id"])
```

> `@api.on_event` 需要 `events` 权限；不订阅事件不影响流水线。

示例插件 `backend/tests_plugins/material-demo` 是上面这段的完整可跑版本
（它声明的 id 是 **`demo_english_paper`**；`english_exam_paper` 归内置 `english`
插件，全局唯一，撞名时后加载的类型会被丢弃而不是静默覆盖，见 §3.1 / §11）。
测试中把 LLM 调用 monkeypatch 掉，**不会产生真实费用**。

## 3. API 契约

### 3.1 `api.material_kind(kind_id, title, description, *, examples=None, priority=100)`

| 参数 | 必填 | 规则 |
|---|---|---|
| `kind_id` | ✅ | `[a-z0-9_]{1,32}`；**全局唯一**（所有启用插件之间） |
| `title` | ✅ | 单行（不接受换行/制表符）、≤200 字、至少一个可见字符 |
| `description` | ✅ | 同上；描述得越具体，宿主分类越准 |
| `examples` | ❌ | 字符串数组，≤5 条，每条单行 ≤200 字；给分类器当参考 |
| `priority` | ❌ | 整数 0~10000，默认 100；**越小越靠前**（分类提示词顺序；将来多类型命中偏好也用它） |

- **权限**：manifest 必须声明 `material`（内置插件自动拥有）；没声明 → 插件加载失败
  （`PLUGIN_PERMISSION_DENIED`）。
- **信任门**：只有 **内置 / verified / official** 插件能注册。`explicit`
  （用户手装未校验）等不可信插件**不会让整包加载失败**，而是**丢弃该类型并记
  warning**（`material_warnings` → registry errors / 插件日志），插件其它能力照常可用。
- **非法参数** → 抛 `AppError(PLUGIN_MATERIAL_INVALID, 400)`，插件加载失败（错误可见）。
- **重复声明 / 撞名**（同插件内重复，或别的插件已声明同一 `kind_id`）→
  **只丢弃这一个类型 + warning**，插件本体照常加载（不会因为第三方插件抢占 id
  让官方插件整包失败）；错误写进 `GET /api/v1/system/plugins` 的 `errors`，
  且**不会静默覆盖**先声明的类型。
- 单插件最多 32 个类型；**全局最多 64 个类型**参与分类（超出按 priority 截断并
  warning，见 §7 `status.material`）。

### 3.2 `api.material_handler(kind_id, fn)`

- `kind_id` 必须是**本插件**已用 `api.material_kind` 声明过的类型；给别人的类型
  注册 handler 会被**丢弃 + warning**（防串台，且不让插件整包失败）。类型没声明
  成功（撞名被丢弃/信任门未过）时，该 handler 同样丢弃。
- `fn(ctx)`：同步函数或 `async def` 均可。
- 同样需要 `material` 权限 + 信任门（不满足 → 丢弃 + warning）。
- 每个类型最多一个 handler；重复注册 = 覆盖（reload 会重建句柄，不需要靠覆盖做幂等）。

### 3.3 `ctx`（handler 上下文）

| 字段 | 类型 | 说明 |
|---|---|---|
| `ctx.document_id` | `str` | 文档 id |
| `ctx.file_name` | `str` | 原始文件名（可能含用户隐私，日志/上报请自行打码） |
| `ctx.mime` | `str` | 文件类型（如 `pdf`） |
| `ctx.text` | `str` | 解析文本，**截断到 ≤20000 字** |
| `ctx.meta` | `dict` | `{file_name, file_type, page_count, is_scanned, text_len}` |
| `ctx.kind_id` | `str` | 命中的资料类型 id |
| `ctx.log(msg)` | 方法 | 写一条**插件日志**（设置页插件详情可看）；只记关键信息，别写全文 |
| `ctx.llm(prompt, timeout=60)` | 方法 | 调**宿主 LLM 网关**，同步返回纯文本 |
| `ctx.text_for_prompt(max_chars=6000)` | 方法 | 取正文头部片段（拼 prompt 用，避免误把 20000 字全塞进去） |
| `ctx.text_chunks(max_chars=6000)` | 方法 | 把正文切成多段（需要分段处理时用） |
| `ctx.check_deadline()` | 方法 | 长循环/分段之间调用；超时后抛 `PLUGIN_MATERIAL_TIMEOUT`，好插件主动退出 |
| `ctx.check_account()` | 方法 | 校验执行期间账号没被切换；不一致抛 `PLUGIN_MATERIAL_ACCOUNT_CHANGED` |

`ctx.llm` 约束：

- 只有**内置 / verified / official** 插件可用（不满足 → `PLUGIN_MATERIAL_DENIED`）；
- 每份资料最多 **20 次**（超出 → `PLUGIN_MATERIAL_LLM_QUOTA`）；
- 单次 `prompt` 上限 **20000 字**（与 `ctx.text` 对齐）：**超过会截断**并在插件日志
  写 warning，不再抛 400（长资料请用 `text_for_prompt` / `text_chunks` 主动分段）；
- `timeout` 默认 60s（必须 > 0，会被「资料处理总预算 120s」扣减）；超时抛
  `PLUGIN_MATERIAL_TIMEOUT`，handler 可以选择降级；
- **并发上限**：宿主全局最多 4 个在途 LLM 调用，饱和时抛 `PLUGIN_MATERIAL_BUSY`；
- 走宿主网关（登录 zhixu 时用网关，否则 fallback 本地 `tina.env`），**不需要**
  manifest 的 `network` 权限，也不会把用户自己的 API key 暴露给插件；
- **超时/结束即失效**：handler 返回或超时后宿主会 `close()` 本 ctx，之后再调
  `ctx.llm` / `ctx.log` 抛 `PLUGIN_MATERIAL_CLOSED`；插件被停用/卸载后抛
  `PLUGIN_DETACHED`。**但 Python 线程无法强杀**：超时残留线程如果直接调
  `api.data` 仍可能写数据，见 §9。

### 3.4 handler 返回值

```python
{
    "store": True,          # bool；表示插件希望保存结构化结果（宿主当前策略见 §5）
    "structured": {         # 可选
        "paper": {...},     # 试卷/资料结构（dict）
        "questions": [...], # 题目数组
        "tags": ["英语"],   # 标签数组（≤50 条）
    },
}
```

- 返回值只做**结构校验 + 摘要日志**；非法形状按空处理，不会让宿主崩。
- 返回 `None` / 不返回 = 没有结构化结果，等价于 `{"store": False}`。

## 4. 宿主流水线时序

```
文档解析完成（kb._emit_document_imported，与 document.imported 同一时机）
  → material_pipeline.schedule(document_id)
       · 进程内认领（同一 document 正常路径只处理一次；_INFLIGHT 防并发）
       · 入队到**专用后台 worker**（2 个 daemon 线程，有界队列 256；
         不与解析/向量化共用 jobs 线程池），**立即返回**，不阻塞上传/解析
  ── 后台 worker ───────────────────────────────────────────
  0. worker 每次入队前检查存活、死亡补员（插件抛 SystemExit 也打不死池子）
  1. 校验账号库未切换（入口 + handler 返回后各一次）→ 切了则丢弃结果 + warning
  2. 读文档 + 解析文本；领域表（启用插件声明的类型）为空 → 直接释放认领（不调 LLM）
  3. 宿主 LLM 分类：候选类型 + 元数据 + 正文前 4000 字
       输出严格 JSON {kind, confidence, reason}；confidence 必须是 0~1 有限数
       ≥0.6 才命中；失败/超时/非法输出 → warning，进入**有限重试**
       → 发 material.classified
  4. 命中且该类型有 handler：
       构造 ctx → 调用 handler（同步/async），总预算 120s、单 handler 120s、
       ctx.llm 配额 20 次；handler 并发上限 4（饱和时拒绝 + warning）
       异常/超时 → 只写插件日志 + registry errors（去重/有上限），资料不受影响
       → 发 material.processed
  5. 宿主题库不写（见 §5）
  ──────────────────────────────────────────────────────────
```

关键保证：

- **不阻塞业务**：`schedule` 只认领 + 入队，解析/上传线程立刻返回。
- **同一文档只处理一次（正常路径）**：`_DONE` 认领表 + `_INFLIGHT`/`_QUEUED`/
  `_PICKED` 防并发。**失败不再永久占坑**：分类失败、handler 异常/超时、
  文档暂时不在当前账号库 → 进入有限重试（最多执行 3 次，指数退避 30s/60s）；
  `no_kinds`/`empty_text`/`no_handler` 直接**释放认领**，之后可被重新触发。
- **重试用尽后可手动重跑**：`POST /api/v1/system/plugins/material/reprocess`
  （见 §10），也是「先导入资料、后安装插件」的回填入口。
- **领域表为空完全不调 LLM**：没有启用插件声明类型时，连提示词都不拼。
- **失败隔离**：分类失败、handler 异常/超时（含 `SystemExit`）、事件投递失败、
  流水线自身异常——都只记日志，资料（已入库 + 解析文本）不受影响；worker
  用 `BaseException` 兜底并在死亡后自动补员。
- **有界并发/资源**：handler ≤4、LLM ≤4、队列 ≤256；超时后 `ctx` 立即关闭，
  残留代码再调 `ctx.llm`/`ctx.log` 会被拒绝（Python 线程无法强杀，见 §9）。
- **停用/卸载立即生效**：类型数据挂在插件对象上，registry 派发时只读**当前已加载**
  的插件快照；插件停用/卸载后，它的类型不再出现在 `status.kinds`、也不再参与分类；
  在途 handler 的 `ctx.llm`/`ctx.log` 也会被拒绝。

## 5. 「入库」到底入什么（重要）

**宿主保证：资料文件 + 解析文本已经在库里**（这是解析完成时就完成的，流水线不改变它）。

**宿主默认不写题库**：即使 handler 返回 `store: true` 且 `structured.questions`
非空，宿主也**不会**自动写 `GlobalQuestion` / 题库，也不会改写资料元数据
（`Document.tags` 等不动）。`material.processed` 事件的 `stored_questions` 恒为 `0`。

**结构化结果归插件自己**，推荐做法：

```python
def handle(ctx):
    data = extract(ctx)           # {"paper": ..., "questions": [...]}
    api.data.set("papers", ctx.document_id, data)   # 用户级、跨端同步
    return {"store": True, "structured": data}
```

- `api.data` 是**用户级**、跟随配置同步的插件业务数据；按 `ctx.document_id` 存即可
  与资料一一对应；
- 插件自己的页面/工具/技能再从 `api.data` 读，展示/复习/统计全都归插件；
- 这样「资料 → 结构化结果」的映射由插件定义，主程序不需要为每种资料类型建表。

> 为什么不写题库：题库（`GlobalQuestion`）是**跨插件共享**的业务实体，自动写入会带来
> 去重、归属、删除级联、二次编辑等一系列主程序语义；当前策略是「宿主只保证资料可读，
> 结构化数据由领域插件负责」。以后要做「宿主默认入库」需要单独评审。

## 6. 事件

流水线投递两个业务事件（走 F10 业务事件总线，**异步、只通知**）。订阅需要
manifest 声明 `events` 权限，用 `@api.on_event("material.classified")`。

### `material.classified`

资料分类完成（LLM 失败/超时也会发一条，便于排障）。

| 字段 | 类型 | 说明 |
|---|---|---|
| `document_id` | str | 文档 id |
| `kind_id` | str | 命中的类型 id；未命中为空串 |
| `confidence` | float | 0.0~1.0 |
| `reason` | str | 模型给的简短理由（≤500 字） |
| `status` | str | `matched` / `unmatched` / `error` |

信封字段（`event` / `schema_version` / `event_id` / `occurred_at`）由总线统一生成。

### `material.processed`

处理钩子执行完成。

| 字段 | 类型 | 说明 |
|---|---|---|
| `document_id` | str | 文档 id |
| `kind_id` | str | 命中的类型 id |
| `ok` | bool | handler 是否正常返回（异常/超时 = false） |
| `stored_questions` | int | **题库写入条数；当前宿主策略恒为 0** |
| `duration_ms` | int | handler 耗时 |
| `error_kind` | str | `timeout` / `busy` / `handler_error` / `account_changed` / 空串（成功） |
| `error` | str | 失败摘要（≤500 字；成功为空串） |

> 事件可能重复投递/乱序到达；要写外部系统请自行幂等。
>
> **隐私提示**：`material.classified.reason` 是模型生成的简短理由，可能间接包含
> 资料内容；该事件会广播给所有声明 `events` 权限的插件。`ctx.log` / 流水线日志
> 只写条数/体积（不写题目正文），但插件自己写的日志内容请自行打码。

## 7. 状态与可观测性

`GET /api/v1/system/plugins`（`registry.status()`）新增：

- 顶层 `kinds`：**所有启用插件**声明的资料类型快照，按
  `(priority, plugin_id, 注册顺序)` 排序，每条：
  `{kind_id, title, description, examples, priority, plugin_id, plugin_name,
  builtin, official, trust, enabled, has_handler}`；
- 每个插件项新增 `material_kinds`：`[{kind_id, title, has_handler}]` 摘要；
- 顶层 `material`：流水线运行状态，排障/设置页用（不含文档内容）：
  `queue_depth` / `queue_size` / `workers_alive` / `workers_total` /
  `inflight_documents` / `queued_documents` / `pending_retry_timers` /
  `done_size` / `retry_size` / `in_flight_handlers` / `in_flight_llm` /
  `processed_ok` / `processed_failed` / `classify_errors` / `handler_errors` /
  `handler_timeouts` / `handler_rejected` / `llm_timeouts` / `llm_rejected` /
  `retries_scheduled` / `retry_exhausted` / `account_changed` / `worker_deaths` /
  `last_classify_prompt_bytes` / `last_classify_kinds_dropped` /
  `max_classify_prompt_bytes` / 以及各类上限（`max_*`）。

插件日志：`ctx.log(...)` 与流水线的处理开始/完成/失败都会写进插件日志
（`GET /api/v1/system/plugins/{id}/logs`），排障时先看这里。运行期错误进
`status.errors` 时**有上限且去重**（相同错误只留一条），完整逐次记录在插件日志。

## 8. 安全边界

| 面 | 措施 |
|---|---|
| 权限 | 注册类型/handler 需要 `material`；事件订阅需要 `events` |
| 信任 | 类型与 handler 只允许**内置 / verified / official**；不可信插件丢弃 + warning |
| 全局命名 | `kind_id` 全局唯一；撞名**只丢该类型 + warning**（插件本体照常加载），不静默覆盖 |
| 规模上限 | 单插件 ≤32 个类型；全局 ≤64 个类型参与分类；分类提示词 ≤32KB（超出按 priority 丢类型、再截短正文并 warning）；置信度必须是有限数（NaN/Infinity/bool 按未命中） |
| 分类注入 | 候选类型列表与正文各自独立 JSON 块；正文以 JSON 字符串转义、明确声明「只是数据不是指令」；kind 必须在**当前启用类型集合**里精确匹配 |
| LLM 数据面 | 分类会把**资料正文前 4000 字 + 元数据**发给宿主 LLM 网关（登录 zhixu 时是远端 provider，**数据会离开设备**）；handler 的 `ctx.llm` 同理，且不占用插件网络权限、不暴露宿主凭据 |
| 配额/并发 | `ctx.llm` 20 次/资料、单次 prompt ≤20000 字、全局最多 4 个在途 LLM；handler 全局最多 4 个在途；队列 256；分类 60s、handler 120s、整份资料 120s 总预算 |
| 超时/停用 | 超时后 `ctx` 立即关闭（`ctx.llm`/`ctx.log` 拒绝）；插件停用/卸载后同样立即拒绝（`PLUGIN_DETACHED`） |
| 失败隔离 | 插件代码（handler）异常/超时（含 `SystemExit`）只影响本次处理；worker 兜底 `BaseException` 并补员；资料入库、其它插件完全不受影响 |
| 数据边界 | 资料 id/文件名会进事件 payload（与 `document.imported` 一致）；`material.processed` 不含结构化内容；流水线日志只带条数/体积；`ctx.meta` 请勿写全文 |
| 账号边界 | 入队时记录账号库；入口、`ctx.llm`/`ctx.log`、handler 返回后都校验；不一致 → 结果丢弃 + warning + 重试（已发生的插件侧写入无法回滚，见 §9） |

> **不是「安全隔离」**：能进资料流水线的插件只有内置 / `verified` / `official`
> （信任门，见 `PluginAPI.material_trusted`），它们都在**宿主进程内**、完全可信
> （可 `import` 去读 storage）。`explicit` / `allow_unsigned` 插件即使跑在沙箱子进程里
> （E3 v1），其 `api.material_kind` / `api.material_handler` 也会被信任门丢弃。
> 上面是**产品数据边界 + 防御性校验**，防误用/无意声明，不防恶意插件；恶意插件
> 要 OS 级隔离/权限强制（E1 + E3 后续）才能挡。

## 9. 已知限制 / 未实现项

1. **幂等/重试状态只在进程内**：`_DONE`（最多 2048 个 id，FIFO 淘汰）、`_RETRY`
   （失败尝试次数/退避时间）都在内存；**进程重启后丢失**：已成功的资料重解析会再跑
   一次，失败/排队中的资料不会自动恢复（需要重新触发解析或调 reprocess）。
   当前没有持久化「已处理」标记（避免改数据模型/同步语义）。
2. **重新解析不会自动重新分类**：正常路径下首次成功处理即终态；要重跑用
   `POST /api/v1/system/plugins/material/reprocess`（§10）。认领表淘汰/重启后
   重解析会自然再跑一次。
3. **失败重试上限**：初次 + 最多 2 次重试（共 3 次，退避 30s/60s），用尽后进入
   `status.material.retry_exhausted` 并停止；之后只能手动 reprocess。
4. **超时/关闭后无法强杀线程**：Python 线程杀不掉。超时后宿主不再等待、`ctx`
   立即关闭（`ctx.llm`/`ctx.log` 拒绝），但**残留 handler 若直接调 `api.data` 仍可能
   写入**；依赖插件遵守 `ctx.check_deadline()`。这是事件/生命周期钩子同样的既有限制。
5. **账号切换窗口**：流水线在入口与 handler 返回后校验账号，不一致会丢弃结果并
   重试；但 handler 执行**期间**插件直接 `api.data.set(...)` 仍会按「调用时的账号」
   落库——宿主无法回滚。建议插件不要长时间运行，并在长循环里调
   `ctx.check_account()` / `ctx.check_deadline()`；产品侧不要在 handler 运行期间切号。
   另外 `schedule` 是在**解析完成时**按当前账号入队的：若长解析期间用户切了号，
   可能入队到「错误」的账号库 → 文档查不到会按 not_found 重试最多 3 次；仍失败
   需切回正确账号后调 reprocess（不会静默丢弃，日志里有 warning/重试记录）。
6. **分类只用正文前 4000 字**：超长资料尾部不参与类型判断；没有多轮/分页分类。
7. **不是分类质量的管理后台**：没有人工纠正反馈回灌；类型描述/提示词是唯一调参手段。
8. **`store` 字段暂时没有宿主默认入库行为**：保留给以后「宿主代写题库」策略；当前
   语义固定为「插件自己保存」，完成日志里的 `store=true` 只表示插件意图。
9. **结构化结果检查是浅校验**：`_normalize_result` 只做 list/dict/长度上限校验
   （questions 截 500 条、tags 截 50 条），不做逐题字段校验——宿主不写库，坏数据
   责任在插件。
10. **宿主不提供「处理结果」查询接口**：结构化结果归插件，插件要展示就自己注册
    `api.route` / `api.page`；宿主侧只有 `status.kinds` / `status.material` / 插件日志。
    官方 `english` 插件的读取路由见 §11.4（`/papers/imported[...]`）。
11. **多端同步拿到的资料不自动进流水线**：其它设备通过同步重建 `parsed.md` 的路径
    不触发 `document.imported`，不会自动分类；需要该端重新解析或调 reprocess。
12. **卸载清理依赖插件数据卸载路径**：结构化结果存在 `api.data` 时，卸载插件的
    数据清理由现有 `external.uninstall` 的插件数据 purge 负责；本流水线不额外清理。
13. **没有按账号公平/配额**：全局单队列 + 固定 2 worker，批量导入会让所有账号的
    分类排队；也没有「宿主级分类次数总配额/总开关」（安装 material 插件后每篇完成
    解析的资料都会真实调用一次分类 LLM）。这些留给产品/后续迭代。
14. **数据会离开设备**：分类把正文前 4000 字交给宿主 LLM 网关，handler 的
    `ctx.llm` 同理；当前没有「单库/单用户关闭自动分类」的开关。介意隐私的用户
    应只在可信网络/自建 `tina.env` 直连模式下使用 material 插件。

## 10. 先导入资料、后安装插件：怎么回填 / 重新处理

`schedule` 只在**解析完成那一刻**触发；如果当时没有 material 插件（领域表为空），
流水线会释放认领、不会自动重试。安装插件后，用下面的登录鉴权端点逐篇回填：

```http
POST /api/v1/system/plugins/material/reprocess
Content-Type: application/json

{"document_id": "……"}
```

返回：

```json
{"document_id": "…", "queued": true, "reason": "", "status": {"queue_depth": 0, "workers_alive": 2, "...": "..."}}
```

- 处理在**后台 worker**里执行，不阻塞请求；
- 文档不存在 → 404；正在处理/排队中 → `queued=false, reason="inflight"`
  （幂等，不会重复跑）；
- 同样适用于：自动重试用尽后的手动重跑、插件升级了分类描述/handler 后重新处理、
  多端同步来的资料回填。

批量的做法：先 `GET /api/v1/kb/documents`（或你自己的资料清单）拿到
`document_id` 列表，逐条调用（建议客户端串行/小并发，避免把队列打满）。

## 11. 官方插件示例：英语试卷（内置 `english` 插件）

`backend/tests_plugins/material-demo` 是「最小示例」；**真业务**示例是内置官方
`english` 插件（`backend/src/plugins/builtin/english/exam_paper.py`）——它把
「资料类型流水线」接进了已有的英语卷子功能（卷面 / 听力 / 做题）。

### 11.1 注册的形状

```python
# english/exam_paper.py：register_material(api)，由 english.register() 调用
api.material_kind(
    "english_exam_paper",
    "英语试卷",
    "英语试卷或练习卷：通常包含听力、单项选择、完形填空、阅读理解、写作等题型，"
    "题干与选项以英文为主，可能带中文说明。",
    examples=["中考英语真题卷", "Unit 3 单元测试卷", "高一英语期中考试卷（含听力）"],
    priority=10,          # 内置官方类型排在演示/第三方类型前面
)
api.material_handler("english_exam_paper", build_handler(api))
```

- **id 归内置 english 插件所有**；演示插件 `material-demo` 已改用
  `demo_english_paper`（两者业务含义都是「英语试卷」，但 kind_id 全局唯一，
  撞名时后加载的类型被丢弃——不是静默覆盖，见 §3.1）。第三方插件想接英语试卷
  请用**自己的** id（如 `acme_exam_paper`），在 handler 里做自己的事。
- 两个类型同时启用没问题：分类器按 id/描述区分，各自派发到自己的 handler。

### 11.2 handler 数据流

```
宿主解析完成 → LLM 分类命中 english_exam_paper
  → english.exam_paper.handle_material(api, ctx)
      1. 算正文 sha256（ctx.text，宿主已截断到 ≤20000 字）
      2. api.data.get("papers", document_id)：同一正文 + 同一 extract_version
         → 直接跳过（不调 LLM、不写库）
      3. ctx.text_for_prompt(8000) → ctx.llm(prompt, timeout=60)
         期望 LLM 严格输出：
         {"title": "...", "questions": [
            {"stem": "...", "options": ["A. …", "B. …"],
             "answer": "B", "type": "single_choice"}]}
      4. 归一化 / 去重 / 裁剪（题目 ≤120，单条 payload ≤56KB，硬上限 64KB）
      5. api.data.set("papers", document_id, payload)   # 用户级、跨端同步
      6. return {"store": true, "structured": {paper, questions, tags}}
```

**宿主题库默认不写**（§5）：即使返回 `store: true` + 非空 `questions`，
宿主的 `GlobalQuestion` / `Document.tags` 都不会被改；结构化结果只存在于
`api.data`，由插件自己的读取路由/页面消费。

### 11.3 `api.data` 记录形状

namespace `papers`，`record_id = document_id`（UUID 自身合法；含非法字符时回落
sha256）：

```json
{
  "schema": "english_exam_paper/v1",
  "extract_version": 1,
  "kind_id": "english_exam_paper",
  "document_id": "……",
  "title": "Unit 3 单元测试卷",
  "questions": [
    {"stem": "What does the man want to buy?",
     "options": [{"key": "A", "text": "A. Apples"}, {"key": "B", "text": "B. Books"}],
     "answer": "B", "type": "single_choice"}
  ],
  "question_count": 1,
  "page_count": 2,
  "source_sha256": "……",
  "text_len": 20000,
  "text_truncated": false,
  "truncated": false,
  "questions_dropped": 0,
  "extracted_at": "2026-12-08T00:00:00+00:00"
}
```

- `page_count` 来自 `ctx.meta`（宿主解析元数据），不是让 LLM 猜。
- **幂等**：`record_id` 与 document 一一对应，重复处理只是 upsert；同正文同
  `extract_version` 时连 LLM 都不会再调；正文变化（重解析）才重抽覆盖。
- **大小**：`api.data` 单条硬上限 64KB（`data_store.MAX_PAYLOAD_BYTES`）；
  超过时从末尾丢题并写 `questions_dropped` / `truncated`，前端可提示「已截断」。
- **降级**：LLM 失败 / 超时 / 非法 JSON / 没解析出题目 / 未登录 / 写库失败 →
  handler 只写 warning 级插件日志并返回 `{"store": false}`，**不抛异常**、
  不阻塞上传；已有结果不会被一次失败覆盖。
- **隐私**：抽取会把正文前 8000 字交给宿主 LLM 网关（数据可能离开设备，见 §8）；
  插件日志只记条数/体积，不记题目正文。

### 11.4 读取接口（卷子页/前端怎么读）

插件路由（`backend/src/plugins/builtin/english/routes.py`，前缀
`/api/v1/plugins/english`）：

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/papers/imported?limit=20&offset=0` | 抽取结果列表（按抽取时间倒序）：`{ok, papers:[{document_id,title,question_count,page_count,truncated,extracted_at,kind_id}], total, limit, offset, next_offset}` |
| GET | `/papers/imported/{document_id}` | 单份完整结果：`{ok, paper:{…11.3 的完整记录…}}`；没有结果 404 |

- **登录**：`/api/v1/*` 由 `main.py` 的 `_auth_guard` 统一保护，未登录 **401**；
  `api.data` 是用户级数据，天然按登录账号隔离。
- 未命中分类 / 还在排队 / 抽取降级时没有记录 → 单份接口 404，列表里不出现。
  （进程内直调 handler 时 `api.data` 未登录会返回 `{ok:false, code:"PLUGIN_DATA_NOT_LOGGED_IN"}`，
  真实 HTTP 路径下由鉴权中间件先返回 401。）
- 前端示例（卷子页拿到 document_id 后）：

```ts
const res = await fetch(
  `/api/v1/plugins/english/papers/imported/${encodeURIComponent(documentId)}`,
  { credentials: "include" },
);
if (res.ok) {
  const { paper } = await res.json(); // {title, questions, page_count, truncated, …}
  // 画标题 + 题目列表（paper.questions[i].stem/options/answer）
}
```

- 只读接口不写题库；要在 Tina 里做题/判分/记错题，仍然归插件自己的业务。
- 重新抽取：正文改了会自动重抽；改过插件提示词后想重跑已处理的资料，用
  `POST /api/v1/system/plugins/material/reprocess {"document_id": "…"}`（§10）。

### 11.5 定向测试

`backend/tests/test_plugin_english_material.py`（mock 掉
`material_pipeline._call_classifier` / `_generate_text`，**不产生真实费用**）覆盖：
注册 / `material` 权限门 / 信任门、`english_exam_paper` 归属、与
`material-demo` 的 `demo_english_paper` 不撞名、分类命中 → handler → `api.data`
入库、宿主题库不写、幂等（重复处理不重复调 LLM/写库）、LLM 异常/超时/非法 JSON
降级、payload 裁剪、读取路由（进程内 + 真实 HTTP 登录 200 / 未登录 401）。

## 12. 相关文档

- 权限/信任/开发方式：[plugin-development.md](./plugin-development.md)
- 业务事件/提示词/技能：[plugin-prompt-skill-api.md](./plugin-prompt-skill-api.md)
- 插件数据（`api.data`）：[plugin-development.md](./plugin-development.md)
- 示例插件：`backend/tests_plugins/material-demo`（`demo_english_paper`）
- 官方真业务示例：`backend/src/plugins/builtin/english/exam_paper.py`
  （`english_exam_paper`，见 §11）
- 定向测试：`backend/tests/test_plugin_material_pipeline.py`、
  `backend/tests/test_plugin_english_material.py`
- 对抗审查报告：`docs/archive/reviews/review-material-pipeline-adversarial.md`
