# 插件扩展设计（新功能只靠插件实现）

> 目标：后续新增功能（如英语卷子）不修改主程序业务代码，只写插件。
> 本文定义插入点、契约、依赖、事件预算、多端安装与 zhixu 侧管理。

## 0. 设计原则

### P1 默认声明式，例外必须过闸门

插件默认只声明**数据与描述**，由主程序渲染（C2）；需要自定义 UI 的（C6 bundle）
不是禁止，而是要过**审核 + 签名**，并运行在 sandbox iframe 里。
安全默认 + 可控例外，不是"永远不给"。

### P2 插入点按「是否影响主流程结果」分六类

| 类别 | 失败时 | 例子 |
|---|---|---|
| `hook` 旁路通知（**全异步**） | 吞掉，主流程照常 | `answer.graded`、`document.parsed` |
| `provider` 接管能力 | **必须回退默认实现** | 解析器、判题器 |
| `extension` 读时扩展（数据拼接，不跑插件代码） | 该块不显示 | 题目上的单词/听力/卡片 |
| `ui` 界面声明 | 不渲染该块，其余正常 | 上传入口、页面 |
| `lifecycle` 生命周期 | 超时降级，不阻塞启停 | `on_startup` / `on_shutdown` |
| `data` 数据 | 只影响自己命名空间 | `api.data` |

> **不提供同步钩子**：请求线程里跑第三方代码，一个慢插件就拖垮接口。
> 原来 `question.presented` / `paper.presented` 这类"下发前改写"改由 §8.3 的扩展数据机制实现。

### P3 数据分两级

| 级别 | 是否上云 | 例子 |
|---|---|---|
| 业务数据 | **必须同步**（否则功能不闭环） | 单词本、错题统计、听力绑定 |
| 凭据 / 设备态 | **必须 `sync=False`** | 外部 token、注册状态 |

### P4 权限「默认最小，按审核放开」

高权限插入点（解析器、上传源、网络、自定义 UI）默认对社区关闭；
审核通过后按插件白名单放开。官方与社区的区别是**默认权限**和**审核门槛**，不是能力有无。

---

## 1. 插入点总览

| ID | 插入点 | 类型 | 插件侧写法 | 现状 |
|---|---|---|---|---|
| A1 | 插件数据存储与同步 | data | `api.data.*` | 需新增 |
| A2 | 新实体/题型声明 | data | manifest `entities` | 需新增 |
| A3 | 资料入库 | data | `api.kb.import(file, meta)` | 需新增（商店类功能依赖） |
| B1 | 上传源 | provider | `api.upload_source` | 需新增 |
| B2 | 解析器 | provider | `api.parser` | 需新增 |
| B3 | 判题器 | provider | `api.grader` | 需新增 |
| B4 | 题目生成扩展 | hook | `api.on("question.generated")` | 需新增 |
| C1 | 上传入口 UI | ui | 由 B1 驱动 | 需新增 |
| C2 | 页面/侧边栏入口 | ui | `api.page` | 需新增 |
| C3 | 实体渲染器 | ui | `extensions` 槽 | 已有（audio/words/dict/paper/card/chart/link） |
| C4 | 行内标注 | ui | `api.inline_marks` | 需新增 |
| C5 | 设置项 | ui | manifest `settings` | 已有 |
| C6 | 前端插件包 | ui | `manifest.ui.bundle` | 需新增（审核后开放） |
| C7 | 打开外链 | ui | `api.ui.open_url(url)` | 需新增（桌面已有 window.open → 系统浏览器） |
| D1 | Agent 工具 | ai | `api.tool` | 已有 |
| D2 | 提示词扩展 | ai | `api.prompt(target, slot, mode, text)` | 部分（只接了 Tina） |
| D3 | 业务钩子 | ai | `api.on(event)` | 部分 |
| D4 | 插件生命周期 | ai | `api.on_startup/shutdown` | 需新增 |
| E1 | 权限强制 | ops | manifest `permissions` | 只登记不校验 |
| E2 | 签名与信任 | ops | manifest `signature` | 空钩子 |
| E3 | 进程隔离 | ops | — | 无（社区必须） |

---

## 2. 插入点详述

### A1 插件数据存储与同步（P0）

```python
api.data.set("words", "hello", {"meaning": "你好", "wrong": 2})          # 默认同步
api.data.set("auth", "token", "xxx", sync=False)                        # 设备级，不上云
api.data.get("words", "hello"); api.data.list("words", limit=100)
api.data.delete("words", "hello")
```

- 本地表 `plugin_data(plugin_id, namespace, record_id, payload, version, updated_at, deleted)`
- **独立队列**：`plugin_data_outbox`（不复用业务 `sync_outbox`），批量 200 条、独立限速与重试
- 冲突策略：**LWW（服务端时间戳后写覆盖）**，冲突计数写入 `conflict_count` 供观测
- 按 `plugin_id` 隔离；云端表与接口见 §10
- 单条 payload ≤ 64KB，单插件同步总量 ≤ 50MB（超出拒绝写入并告警）

### A2 新实体/题型声明（P1）
```json
"entities": [
  { "kind": "paper", "title": "英语卷子", "renderer": "paper" },
  { "kind": "question", "question_type": "listening", "title": "听力题" }
]
```

主程序：题型从"硬编码枚举"改为"内置 + 插件声明"；未知题型回退通用渲染。

### A3 资料入库（P2，商店类功能依赖）

**必须区分导入类型**：原始文件要走完整解析（慢），已解析的书本包可以跳过解析直接入库（省时间）。

```python
# 1) 原始文件：走完整解析流水线
api.kb.import(
    source=data_or_path, kind="raw",
    name="王道 数据结构 第3版.pdf",
    meta={"source": "store", "order_id": "..."},
)

# 2) 已解析的书本包：跳过解析，直接落库（商店/出版社推荐）
api.kb.import(
    source=bundle_bytes_or_path, kind="parsed_bundle",
    meta={"source": "store", "order_id": "...", "bundle_id": "wd-ds-3e-zh"},
)
```

#### 书本包格式（`kind="parsed_bundle"`）

```
book.zip
├─ manifest.json     # 必需：书名、作者、页数、parser_version、bundle_version
├─ segments.jsonl    # 必需：每行 {order_index, text, page_start, page_end, char_start, char_end}
├─ toc.json          # 可选：章节树
├─ questions.jsonl   # 可选：预置题目（题干/选项/答案/解析/tag）
└─ cover.png         # 可选：封面
```

**manifest 示例**

```json
{
  "bundle_version": 1,
  "parser_version": "2026.12.1",
  "title": "王道 数据结构 第3版",
  "author": "王道论坛",
  "pages": 420,
  "language": "zh",
  "sha256": "…"
}
```

#### 校验与回退（关键）

| 检查 | 不通过时 |
|---|---|
| zip 结构完整、manifest 必需字段齐 | **拒绝导入**，提示包损坏 |
| `bundle_version` 在支持范围内 | 拒绝，提示升级客户端 |
| `parser_version` 与当前解析器**主版本**一致 | 允许导入，但标记 `needs_reparse` |
| `segments.jsonl` 行数与 manifest.pages 匹配度 < 80% | 转 `kind="raw"` 重新解析 |
| 签名（商店来源） | 拒绝（不信任的包不能直接入库） |
| `sha256` 一致 | 拒绝 |

> 设计原则：**能跳过解析，但不能跳过校验**。包不可信就退回原始解析，绝不让坏数据进库。

#### 幂等与去重

- `meta.bundle_id` + `order_id` 作为幂等键：同一次购买重复导入不会产生两本书
- 已存在同 `bundle_id` 的文档 → 直接返回已有 `document_id`

#### 入库后

复用现有流水线：`_enqueue_document` → 分段入库 → 封面生成 → 推送云端（`cloud_import`）→ 可选触发目录/出题。
`kind="parsed_bundle"` 只是**跳过"文件→分段"这一步**，其余（封面、同步、云推送）完全一致。

**权限**：`kb:write`，仅官方插件。

### B1 上传源（P1）

```python
api.upload_source(
    id="english_paper", title="英语卷子", accept=".pdf,.zip",
    fields=[{"key": "audio", "type": "file", "label": "听力音频", "required": False}],
    handler=handle_paper_upload,
)
```

主程序：`GET /api/v1/plugins/upload-sources` 汇总；上传页从接口渲染（不再硬编码）。

### B2 解析器（P1）

```python
api.parser(kind="english_paper", fn)
# fn(files, ctx) -> {"segments": [...], "questions": [...], "papers": [...]}
```

找不到实现 → 回退内置解析。插件解析结果写入统一结构，后续出题/目录照常。

### B3 判题器（P2）

```python
api.grader(question_type="translation", fn)
# fn(question, user_answer) -> {"status", "score", "feedback"}
```

找不到 → 回退现有「字符串比对 + AI 判题」。

### B4 题目生成扩展（P0）

新增钩子：`paper.parsed`（卷子解析完）、`question.generated`（题目入库前，可改写）。
用途：绑定听力音频、补扩展字段。

### C1 上传入口 UI（P1）

由 B1 声明驱动，主程序渲染。插件不写前端。

### C2 页面/侧边栏入口（P2）

```python
api.page(id="wordbook", title="单词本", icon="book", group="main",
         layout="list",          # list | table | detail | form | chart
         columns=[...], data=lambda ctx: [...])
```

主程序提供布局与组件，插件只给数据 → 视觉与原生一致。
**不支持插件自带任意组件**（那是 C6）。

### C3 实体扩展数据（已有渲染器，读取机制要改）

前端渲染器不变：`audio` / `words` / `dict` / `paper` / `card` / `chart` / `link`。
变的是**数据怎么来**：不再下发前跑插件，改为下面两条异步安全路径（§8.3）。

```python
# 路径 A：预计算（异步事件里算好，读时只拼数据）
api.extensions.set("question", question_id, {"words": [...], "audio": {...}})

# 路径 B：按需计算（独立接口，批量、可超时、可缓存）
api.extensions.provider("question", lambda ids: {qid: {...} for qid in ids})
```

主程序读路径**只做数据拼接**，不执行插件代码；两条路径都失败时该块不显示，页面正常。
未知键忽略、整块不渲染（`EntityExtensions.tsx:897-908`），没装插件的端不会出错。

### C4 行内标注（P1）

```python
api.inline_marks(entity="question", pattern=r"[A-Za-z][A-Za-z'-]{3,}",
                 lookup=lambda word: {"meaning": "..."} | None)
```

前端把题干按 pattern 包 `<span>`，hover/click 调插件 lookup（带缓存）。

### C5 设置项（已有）

manifest `settings` → 设置页渲染表单 → 保存后热 reload。

### C6 前端插件包（P1，审核后开放）

- `manifest.ui.bundle` 指向 JS bundle，跑在 sandbox iframe
- 仅 `review.status == approved` 且签名有效才加载
- 不满足 → 降级到 C2 页面，不白屏
- 取舍：iframe 内样式与原生不完全一致

### C7 打开外链（P2）

```python
api.ui.open_url("https://pay.example.com/order/xxx", confirm=True)
```

主程序：白名单域名 + 用户确认（显示真实域名）；桌面端已有 `setWindowOpenHandler`
把 http(s) 交给系统浏览器（`desktop/app/electron/main.js:367`），安卓需补 WebView 处理。
用途：支付页、出版社详情页、外部商城。

### D1 Agent 工具（已有）

```python
@api.tool
def lookup_word(word: str) -> str: ...
```
工具名 `<plugin_id>_<fn>`。

### D2 提示词扩展（目标 × 槽位 × 模式）

**现状**：`api.prompt_section(text)` 的产物只被 **Tina 对话**消费（`api/chat.py:1060`），
其余 agent 收不到。

```python
api.prompt(target="learning_path", slot="output_format", mode="append",
           text="额外输出 domain 字段，取值来自领域表")
```

**目标（target）**

| target | 提示词 |
|---|---|
| `chat.tina` | `prompts/chat/zhishi_agent.md.j2`（**唯一已接通**） |
| `chat.task` | `prompts/chat/task_agent.md.j2` |
| `chat.tutor` | `prompts/tutor/socratic_*.md.j2` |
| `learning_path` | `agents/learning_path_agent.py` 内联 PROMPT |
| `question_gen` | `prompts/question_gen/generate_questions.md.j2` |
| `quiz.grade` | `prompts/quiz/grade_*.md.j2` |
| `report` / `study_plan.*` | 对应模板 |

**槽位（slot）**：`identity` / `domain` / `tools` / `output_format` / `tail`（默认）

**模式（mode）**

| mode | 语义 | 权限 |
|---|---|---|
| `append`（默认） | 追加到槽位末 | 所有插件 |
| `prepend` | 插到槽位首 | 所有插件 |
| `replace_section` | 替换预标记小节 | 仅官方 |
| `replace_prompt` | 整份替换 | **禁止** |

**硬约束**：同 target 内按 `plugin_id` 排序拼接（保前缀缓存稳定）；单插件单 target ≤2000 字符；
`GET /api/v1/plugins/prompts` 可查最终拼接结果；顺序要有测试。

### D3 业务钩子（部分已有）

已有（全异步）：`document.uploaded`、`document.parsed`、`answer.graded`、`quiz.completed`。

需新增：`paper.parsed`、`question.generated`、`learning_path.generated`、`study_plan.completed`、
`plugin.installed` / `plugin.enabled`（用于回填历史数据）。

删除：`question.presented`、`paper.presented`（原来是同步可改写，改为 §8.3 扩展数据）。

### D4 插件生命周期（P1）

```python
@api.on_startup
async def boot(ctx):
    token = await ctx.http.post("https://ext.example.com/register", json={...})
    api.data.set("auth", "token", token, sync=False)

@api.on_shutdown
async def bye(ctx): ...
```

主程序：启动并行执行（超时 10s，失败只记日志、插件标"未就绪"，不阻塞启动）；
关闭串行（超时 3s）。`ctx.http` 受 `network` 权限约束（超时、域名白名单、UA）。

### E1 权限强制（P0，社区开放前必须）

- 权限枚举：`kb:read` / `storage:write` / `network` / `parser` / `upload_source` / `plugin_data` / `ui_bundle`
- 运行时校验：调用高权限 API 时检查声明（未声明直接拒绝）
- 安装时展示权限清单，用户确认

### E2 签名与信任（P1）

官方构建时签名；社区安装时记录来源与哈希到 `.trust.json`；校验失败可显式"仍要安装"。

### E3 进程隔离（P2，社区必须）

社区插件跑独立子进程：超时可直接 kill；受限 `__import__`（禁 `os`/`subprocess` 等）；
崩溃不影响主进程。

---

## 3. 依赖关系

```
A1 插件数据通道 ──┬─► B2 解析器 ──► B4 生成期钩子
                  ├─► B1 上传源 ──► C1 上传入口
                  ├─► A2 题型 ───► C3 渲染器（需扩）
                  ├─► C4 行内标注（数据源）
                  ├─► C2 页面入口
                  └─► D2 提示词（领域表/规则随插件数据下发）

D4 生命周期 ──► 启动注册 / 上报（依赖 E1 网络权限）

E1 权限强制 ──► E3 隔离 ──► 开放社区插件
```

**关键路径**：`A1 → B2 → B4`。

---

## 4. 分期计划

### 第一期（P0）
- A1 插件数据通道（本地表 + 入队 + 云端接口 + `api.data`）
- B4 `paper.parsed` / `question.generated` 钩子
- D4 生命周期钩子
- E1 权限强制（先覆盖 `plugin_data` / `network`）
- 事件预算：测量 + 告警（§8.4 阶段 1）

**验收**：插件能存数据、多端同步；解析完成能挂扩展；启动能注册外部账号。

### 第二期（P1）
- B1 上传源 + C1 上传入口（前端从接口渲染）
- B2 解析器 provider
- A2 题型声明 + C4 行内标注
- D2 提示词 target/slot/mode（先接 `learning_path` + `chat.tina`）
- `learning_path.generated` 事件（领域表判定）
- E2 签名与信任
- C6 bundle（先只给官方）

**验收**：英语插件不改主程序即可跑通「上传→解析→作答」。

### 第三期（P2）
- C2 页面入口（单词本）
- B3 判题器
- E3 进程隔离 → 开放社区插件 + 审核后台

---

## 5. 英语插件的需求 → 插入点映射

| 需求 | 依赖插入点 | 说明 |
|---|---|---|
| 1. 上传英语卷子并解析成卷子题型 | B1 + B2 + A2 + C1（C3 已有） | 入口由插件声明、解析由插件接管 |
| 2. 题干单词 hover 释义 | C4 + 插件 dict route | 数据源已有 |
| 3. 单词本（与 tip 同级） | A1 + C2（可先用笔记 note_type 过渡） | 数据同步是关键 |
| 4. 听力自动绑定 | B4 + A1 + C3(audio) | `paper.parsed` 里按题号绑 |
| 5. 数据接口 + 多端同步 | A1 | 5 条里 4 条依赖它 |

---

## 6. 明确不做（非目标）

1. 插件自带任意 HTML/JS 跑在主文档（C6 只能沙箱 iframe + 审核）
2. 插件直接改主数据库表（只能 `data/` 与 `plugin_data`）
3. provider 不能回退默认实现
4. 社区插件默认访问网络/文件系统

---

## 7. 进阶场景可行性

### 7.1 目录生成时输出「领域表」并判定命中

| 方案 | 做法 | 适用 |
|---|---|---|
| A 钩子后处理 | 新增 `learning_path.generated`，插件用领域表匹配并落库 | 大表（几百条） |
| B 提示词槽位 | 领域表塞 `output_format` 槽，agent 直接输出 `domain` | 小表（≤50 条） |
| C 结合 | 小表走 B、大表走 A | **推荐** |

走 B 需要一次主程序改动：`learning_path_agent` 支持可选 `domain` 输出并透传给钩子。

### 7.2 启动注册 token + 作答上报外部

依赖：`api.on_startup`(D4) + `network` 权限 + `ctx.http` + `answer.graded`（已有）+ `api.data(sync=False)`。

约束：startup 失败不阻塞启动（10s）；上报走异步队列 + 重试；token 打码且不上云；外链走白名单。

### 7.3 插件自定义页面

| 档位 | 谁能用 | 审核 | 说明 |
|---|---|---|---|
| C2 声明式 | 官方 + 社区 | 上架审内容/外链 | 渲染主程序组件，注入不了 JS |
| C6 bundle | 官方默认；社区审核后 | 人工 + 签名 | sandbox iframe，样式不完全一致 |
| 改前端源码 | 只有我们 | — | 不属于插件体系 |

---

## 8. 事件表与响应时间预算

### 8.1 投递机制：**只有异步**

| | 异步 `emit_async` |
|---|---|
| 执行位置 | 线程池（2 worker），**不在请求线程** |
| 能否改写主流程数据 | ❌（也不需要：扩展数据走 §8.3） |
| 超时 | 无强制中断；队列上限 256，满了丢弃并告警 |
| 失败 | 记 warning，吞掉 |

原 `emit`（同步内联）**从插件 API 移除**。它的问题：handler 在主线程跑，一次 HTTP 调用就直接加在接口耗时上。
现有 `question.presented` / `paper.presented` 两个同步事件删除，改为扩展数据机制（§8.3）。

### 8.2 事件表（全部异步）

| 事件 | 时机 | payload | 预算 | 超时行为 |
|---|---|---|---|---|
| `plugin.startup` | 启动 | `{ctx}` | 10s | 标"未就绪"，不阻塞 |
| `plugin.shutdown` | 退出 | `{ctx}` | 3s | 强制放弃 |
| `document.uploaded` | 上传落盘 | `{document_id, name, size}` | 30s | 记 overdue |
| `document.parsed` | 解析完成 | `{document_id, segments, pages}` | 60s | 同上 |
| `learning_path.generated` | 目录生成完 | `{document_id, title, chapters[]}` | 60s | 同上 |
| `question.generated` | 题目入库后 | `{question}` | 30s | 同上（插件在此预写扩展数据） |
| `paper.parsed` | 卷子解析完 | `{paper, questions[], audio[]}` | 60s | 同上 |
| `answer.graded` | 单题判分 | `{question_id, status, tags, spent_seconds}` | 30s | 同上 |
| `quiz.completed` | 整场结束 | `{session_id, stats}` | 60s | 同上 |
| `study_plan.completed` | 学完一章 | `{plan_id, document_id}` | 30s | 同上 |
| `plugin.installed` / `plugin.enabled` | 装好/启用 | `{plugin_id, version}` | 60s | 用于回填历史数据 |

> 没有"同步/可改写"事件了。需要影响展示的内容，走 §8.3。

### 8.3 扩展数据：两条异步安全路径

原来靠 `question.presented` 在请求线程里算，现在改成两种，**都不在业务请求里跑插件**：

**路径 A：预计算（推荐，适合能提前算的）**

```
异步事件（question.generated / paper.parsed / document.parsed）
  → 插件 api.extensions.set("question", qid, {...})
  → 存 plugin_data（namespace = ext:question）
读请求 → 主程序批量查 plugin_data（一条 SQL + 缓存）→ 拼进 payload
```

- 请求路径只有数据拼接，没有插件代码
- 已存在的题目：安装/启用插件时触发 `plugin.installed`，插件在后台回填

**路径 B：按需计算（适合查词这类后装/实时场景）**

```
GET /api/v1/plugins/extensions?entity=question&ids=q1,q2,q3
  → 主程序分发给声明了 provider 的插件
  → 每个插件超时 300ms，失败则该插件结果为空
  → 结果按 (entity_id, plugin_id, plugin_version) 缓存，TTL 10 分钟
```

- 独立请求，前端在拿到题目后并发拉；失败只影响扩展块
- 列表页一次批量，不按条查

**两条路径的选择**

| 场景 | 用哪条 |
|---|---|
| 解析/生成时就能算出来（听力绑定、知识点卡片） | A |
| 依赖外部服务或后装插件、需要实时（查词、发音） | B |
| 数据量大、计算贵 | A（算一次存起来） |

### 8.3 预算依据

异步通知 30s；异步重活 60s；startup 10s；shutdown 3s；
扩展数据按需接口单插件 300ms（独立请求，失败只影响该块）。

### 8.4 落地分阶段

| 阶段 | 能力 |
|---|---|
| 1（现在） | 测量 + 告警（超预算记 `plugin_slow`，后续事件对该插件降级） |
| 2 | 异步 `future.result(timeout)`，超时标插件"亚健康"，后续事件降级丢弃 |
| 3 | 子进程隔离，可硬中断 |

> 现在不能硬中断：Python 线程杀不掉，同步 handler 在主线程跑。

### 8.5 给插件作者

1. 没有同步钩子可用：影响展示的数据写 `api.extensions`（§8.3），不要指望在下发前计算
2. 重活放异步事件
3. 上报类自行重试 + 幂等（事件可能重复投递）
4. 生命周期钩子不能假设用户已登录

---

## 9. 多端安装与版本

### 9.1 三样东西分开

| 对象 | 存哪 | 跨端同步 |
|---|---|---|
| 安装包（代码） | 每台设备 `storage/plugins/<id>/` | ❌ 不做 P2P 拷贝，走云端分发 |
| 启用状态（用户意图） | 账号级 `user_plugins` | ✅ |
| 插件数据（业务） | `plugin_data` | ✅ |

### 9.2 默认策略：同步"想装什么"，不同步"装好了什么"

```
账号启用 + 本机未装 → 官方/已审核：可配置自动安装；未审核社区：必须确认
账号未启用 + 本机已装 → 只影响本机
版本不一致 → 提示升级，不静默替换
```

不同步安装包本体：平台差异、需验签/回滚、用户知情权。

### 9.3 没装插件的那一端

未知扩展键忽略、整块不渲染（已验证）。数据照样同步，装上即可用。
→ "平板装了、桌面没装"是可接受状态。

### 9.4 平台限制

`"platforms": ["android","desktop"]`（缺省全平台）。不支持的端显示"当前端不支持"，不装不渲染，账号启用状态保留。

### 9.5 版本与数据兼容

`plugin_data` 每条带 `plugin_version`；升级后由插件自己迁移；迁移失败该 namespace 只读。
云端按 `(plugin_id, version, platform)` 存包与签名，支持回滚。

### 9.6 用户设置

| 设置 | 默认 |
|---|---|
| 跟随账号自动安装官方/已审核插件 | 开 |
| 自动安装社区插件 | 关 |
| 允许插件访问网络 | 关（按插件申请） |

---

## 10. zhixu 侧插件管理（目录 / 版本 / 审核 / 多端提示）

### 10.1 数据模型

```
plugin_catalog(plugin_id, name, summary, official, platforms[], created_at)
plugin_versions(plugin_id, version, platform, file_key, sha256, signature,
                api_version, size, status[draft|reviewing|approved|rejected|revoked],
                published_at, changelog)
plugin_reviews(plugin_id, version, reviewer_id, status, note, reviewed_at)
user_plugins(user_id, plugin_id, desired_version, enabled, updated_at)
user_plugin_devices(user_id, plugin_id, device_id, platform, installed_version,
                    state[installed|declined|failed], last_seen_at)
user_plugin_dismissals(user_id, plugin_id, device_id, version, dismissed_at)
```

设备身份复用 `auth_sessions.device_id` / `platform`（设备指纹已记录机型/系统）。

### 10.2 接口

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/v1/plugins/catalog` | 可装插件 + 最新已审版本 + 平台 |
| GET | `/api/v1/plugins/{id}/versions` | 版本列表（含 changelog） |
| GET | `/api/v1/plugins/{id}/versions/{v}/download` | 下载包 + sha256 + 签名 |
| GET | `/api/v1/me/plugins` | 本账号启用清单 |
| PUT | `/api/v1/me/plugins/{id}` | 启用/停用/设期望版本 |
| POST | `/api/v1/me/plugins/{id}/device` | 上报本机状态 |
| GET | `/api/v1/me/plugins/sync?device_id=` | **多端提示** |
| POST | `/api/v1/me/plugins/resolve` | **安装计划**（依赖闭包 + 连带升级 + 冲突） |
| POST | `/api/v1/plugins/{id}/versions` | 发布新版本（进审核） |
| POST | `/api/v1/admin/plugins/{id}/review` | 审核通过/驳回 |

### 10.3 多端提示

```json
{
  "install":  [{ "plugin_id": "english", "version": "1.2.0", "installed_on": ["tablet"], "reviewed": true }],
  "update":   [{ "plugin_id": "english", "from": "1.0.0", "to": "1.2.0" }],
  "incompatible": [{ "plugin_id": "demo", "reason": "api_version=2 需要客户端 >= 0.9" }],
  "dismissed": [{ "plugin_id": "demo", "version": "0.3.0" }]
}
```

客户端文案：

```
你在平板端安装了「英语」1.2.0，要在本机安装吗？
  [安装] [忽略此版本] [以后再说]
```

"忽略"写 `user_plugin_dismissals`，**同版本不再提示**，版本变化后重新提示。

### 10.4 版本策略：更新还是忽略

| 场景 | 策略 | 理由 |
|---|---|---|
| 本机 < 账号期望 | 官方/已审自动更新（可关）；社区提示，可忽略 | 跟上账号状态，不偷偷换第三方代码 |
| 本机 > 账号期望 | **以本机为准**，反向上报更新账号期望 | 刚在另一台装了新版，不该被降级 |
| 版本相同但 sha256 不同 | **拒绝** + 告警 + 提示重装 | 同版本不同包 = 篡改或构建不可复现 |
| `api_version` 不兼容 | **不提示更新**，标"当前端不支持" | 老客户端装新版会坏 |
| 版本被 `revoked` | 强制提示禁用，不给"忽略" | 安全兜底 |

默认不允许自动降级；只有显式回滚（改 `desired_version`）且限官方插件。

### 10.5 发布校验清单

| 检查 | 失败结果 |
|---|---|
| manifest schema + api_version 兼容 | 拒绝 |
| plugin_id 冲突 | 拒绝，人工介入 |
| 版本号单调递增 | 拒绝 |
| 包 ≤ 20MB、bundle ≤ 2MB | 拒绝 |
| sha256 一致 | 拒绝 |
| 签名校验 | 拒绝 |
| 静态扫描（eval/subprocess/远程 script/未声明域名） | 标记风险，进人工审核 |
| 权限声明与实际调用一致 | 不一致驳回 |

### 10.6 审核状态机

```
draft → reviewing → approved → (revoked)
                 ↘ rejected
```

只有 `approved` 能被下载；`revoked` 时已装设备下次 sync 收到"安全下架"，强制禁用；审核记录永久保留。

### 10.7 客户端配合

1. 启动 + 安装/更新后上报 `/me/plugins/{id}/device`
2. 弹窗按 `dismissed` 去重
3. 下载后验 sha256 + 签名再安装，失败删包并上报 `failed`

---

## 11. 场景：与资料机构合作的商店（购买 → 入库 → 发货）

> 背景：与王道等出版社合作，客户端内提供商店：点一下购买资料直接入库，并可选实体书发货。
> 结论：**可以实现，但不是"纯客户端插件"**——主体是 zhixu 新增的 store 服务，客户端只是一个官方插件入口。

### 11.1 能力归属

| 能力 | 归属 | 现状 |
|---|---|---|
| 商店页面（商品/详情/订单） | 客户端官方插件（C2 页面 / C6 bundle） | ✅ 插入点够 |
| 支付 | **服务端**建单 + 客户端拉起 + 服务端收 webhook | ⚠️ 需 store 服务；客户端只需 C7 打开支付页 |
| 购买后自动入库 | 服务端授权 → 客户端下载 → `api.kb.import` | ⚠️ 缺 A3 |
| 版权保护 | 服务端签名 URL + 水印 + 设备绑定 | ⚠️ 必须有 |
| 实体书发货 | **服务端**订单 + 地址 + 物流 | ⚠️ 服务端 + 隐私合规 |

### 11.2 为什么不能全塞进插件

| 环节 | 必须在服务端的原因 |
|---|---|
| 支付回调 | 客户端在 NAT 后，微信/支付宝回调打不到客户端 |
| 订单/授权 | 多端要一致（平板买了桌面也得有），客户端存不可信 |
| 内容分发 | 要签名 URL、按用户水印、设备绑定，防一次购买全网传播 |
| 实体发货 | 地址、物流、售后、发票都是服务端数据 |

客户端插件只做：**展示 + 拉起支付 + 下载 + 交给主程序入库**。

### 11.3 架构

```
客户端：官方「商店」插件
  ├─ 页面：商品列表 / 详情 / 我的订单        （C2 或 C6）
  ├─ 数据：调 zhixu /store/*                  （服务端权威）
  ├─ 支付：api.ui.open_url(pay_url)（C7）
  ├─ 支付成功：下载 → 优先 parsed_bundle（跳解析）/ 否则 raw → api.kb.import（A3）
  └─ 入库后自动推送云端

zhixu：新增 store 模块（与现有同步 API 平级）
  ├─ products / sku / 价格 / 库存
  ├─ orders / payments（微信、支付宝）+ webhook
  ├─ entitlements（买过什么、哪台设备可用）
  ├─ 下载签名（用户水印、有效期）
  ├─ **书本包托管**（出版社/我们预解析好的 bundle，带签名与 parser_version）
  └─ shipping（地址、物流单号、售后）
```

> 商店优先发**已解析的书本包**：平板解析一本书要几分钟，包直接入库只要几秒，
> 而且分段/目录/题目结构一致，不会出现"每台设备解析结果不一样"。

### 11.4 分期

| 期 | 内容 | 复杂度 |
|---|---|---|
| P0 | 商品浏览 + 跳转外部商城（先跑通合作，不做支付） | 低 |
| P1 | 服务端订单 + 支付 + 电子资料入库（签名 URL + 水印） | 中高 |
| P2 | 实体书发货（地址、物流、售后）+ 发票 | 高（合规） |

### 11.5 必须提前想清楚

1. **支付资质**：微信/支付宝商户号、对公账户、退款流程 —— 商务问题，不是技术问题
2. **内容授权**：出版社是否允许本地缓存/离线、能否二次分发；水印与 DRM 要写进合同
3. **隐私合规**：收货地址、手机号属个人信息，要加密存储、告知用途、可删除
4. **售后与退款**：电子资料是否可退（通常不可），实体书七天无理由 —— 要写进产品规则

### 11.6 需要的插入点小结

| 插入点 | 状态 |
|---|---|
| C2 页面 / C6 bundle | §2 已定义 |
| C7 `api.ui.open_url` | **新增**（桌面已有 window.open → 系统浏览器） |
| A3 `api.kb.import` | **新增**（复用现有解析流水线） |
| 网络 + 白名单（E1） | §2 已定义 |
| 地址/手机号加密存储 | 需在 `api.data` 上加加密字段 |

---

## 12. 插件依赖

> 决策：**允许插件标记依赖，由注册表提供依赖表；依赖不满足则该插件不可用**（硬依赖，不做静默降级）。

### 12.1 manifest 声明

```json
{
  "id": "english-ext",
  "version": "1.2.0",
  "depends": [
    { "id": "dict-core", "version": ">=1.0.0 <2.0.0" },
    { "id": "english", "version": ">=1.2.0", "optional": false }
  ]
}
```

- `version` 用区间表达式：`>=1.0.0 <2.0.0` / `^1.2` / `1.2.0`
- `optional: true` 表示"有更好，没有也能跑"；缺省 `false`（硬依赖）
- **依赖只能指向官方插件**（社区插件不能被官方依赖，避免供应链风险）
- 不允许循环依赖

### 12.2 注册表：依赖表 + 拓扑排序

```
plugin_dependencies(plugin_id, depends_on, version_range, optional)
```

加载流程：

```
1. 读取所有已启用插件 + 声明的依赖
2. 解析版本区间，检查被依赖插件是否存在、是否启用、版本是否满足
3. 拓扑排序得加载顺序；发现环 → 全部标记 blocked
4. 逐个加载；某个失败 → 依赖它的插件级联 blocked
5. 结果写入 status：enabled / blocked(缺失依赖) / blocked(版本不符) / blocked(循环)
```

### 12.3 依赖不满足时的行为（关键）

| 情况 | 行为 |
|---|---|
| 硬依赖缺失 | 插件 **不可用**：不加载、不挂路由、不注册工具/钩子；设置页显示"缺少依赖：dict-core ≥1.0" |
| 硬依赖版本不符 | 同上，提示"需要 dict-core ≥1.0，当前 0.9" |
| 可选依赖缺失 | 正常加载，插件自己处理降级 |
| 依赖被禁用 | 依赖方级联 blocked（禁用也被视为不可用） |
| 循环依赖 | 全部 blocked，提示循环路径 |

**不做"部分功能可用"**：硬依赖缺失就是整体不可用，避免插件在半可用状态下产生坏数据。

### 12.4 安装 = 解析依赖闭包 + 连带安装/升级

**装一个插件，会把它的依赖一起装好；依赖已装但版本不够，会顺手升级。**

```
安装 english-ext@1.2.0
  → 解析依赖闭包：english-ext → dict-core → (无)
  → 生成安装计划：
      [ { "id": "dict-core",    "action": "install", "to": "1.4.0" },
        { "id": "english-ext",  "action": "install", "to": "1.2.0" } ]
  → 按拓扑顺序逐个执行（先依赖、后依赖方）
  → 每个包：下载 → 验签 → 校验和 → 原子替换（旧版留 .bak）
  → 任一失败：回滚本次已执行的步骤，恢复到安装前状态
```

**依赖已存在但版本不满足** → 自动升级到满足区间的最新**已审**版本：

```
需要 dict-core >=1.0 <2.0，本机 0.9  →  升级到 1.4.0
需要 dict-core >=1.0 <2.0，本机 2.1  →  不降级，提示"版本过高，需手动处理"
```

**升级依赖前的反向依赖检查（关键）**：

```
要升级 dict-core 0.9 → 1.4
  → 查谁依赖 dict-core：english@1.0（要求 >=0.9 <1.0）
  → 1.4 不满足 english 的区间 → 冲突
  → 处理：要么连带升级 english 到兼容版本；要么放弃本次安装并提示冲突
```

**不允许为了装 A 而静默降级 B**；也不允许在冲突未解决时只升级一半。

### 12.5 安装计划由服务端算

客户端不自己算依赖，避免两端规则不一致：

```
POST /api/v1/me/plugins/resolve   { "install": ["english-ext"], "device_id": "..." }
→ { "plan": [ {id, action, from, to} ],
    "conflicts": [ {id, reason, blocking: true} ],
    "auto_install": ["dict-core"] }
```

客户端把 plan 展示给用户（"将同时安装 dict-core 1.4.0"），确认后按顺序执行。
多端提示（§10.3）也复用同一份 plan，保证各端装出来的结果一致。

### 12.6 卸载 / 停用 / 升级的联动

| 操作 | 行为 |
|---|---|
| 卸载 B（被 A 依赖） | 拒绝，提示"被 english-ext 1.2.0 依赖"；可强制卸载（连带禁用 A） |
| 停用 B（被 A 依赖） | 提示将连带停用依赖方，确认后一起停 |
| 单独升级 B | 先校验所有依赖方区间，不满足则拒绝并给出"连带升级"方案 |
| 强制卸载后重装 | 依赖方需重新满足依赖才能恢复启用 |

---

## 13. 结论

| 诉求 | 需要补的插入点 | 可行性 |
|---|---|---|
| 提示词指定位置 | D2 target × slot × mode；当前只有 `chat.tina` 接通 | ✅ 需按 target 逐个接 |
| 目录生成输出领域并判定 | `learning_path.generated` + D2 + A1 | ✅ 需一次主程序改动透传 domain |
| 启动注册 token + 作答上报 | D4 + E1 网络 + A1 + 已有 `answer.graded` | ✅ |
| 插件自建页面（和原生一致） | C2 声明式 | ✅ |
| 插件任意自定义 UI | C6 + 审核 + 签名 | ✅ 先官方，审核体系就绪后开放社区 |
| 多端安装提示 / 版本管理 | §9 + §10（zhixu） | ✅ |
| 事件响应时间可控 | §8（先测量告警，隔离后强制） | ⚠️ 当前无强制中断 |
| 商店（购买 → 入库 → 发货） | §11：A3 + C7 + 服务端 store 模块 | ✅ 客户端插件只做入口，订单/支付/授权/发货必须在服务端 |
