# 插件扩展设计（新功能只靠插件实现）

> 目标：后续新增功能（如英语卷子）不修改主程序业务代码，只写插件。
> 本文定义插入点、契约、依赖、事件预算、多端安装与 zhixu 侧管理。
>
> **实现状态标记**：✅ 已实现（代码里有） / 🔧 部分实现 / 📋 规划中（尚未实现）。
> 本文是**目标设计**；标 📋 的不能按现在时理解，代码现状见各节注明的文件。

## 0. 设计原则

### P1 默认声明式，例外必须过闸门

插件默认只声明**数据与描述**，由主程序渲染（C2）；需要自定义 UI 的（C6 bundle）
不是禁止，而是要过**审核 + 签名**，并运行在 sandbox iframe 里。
安全默认 + 可控例外，不是"永远不给"。

### P2 插入点按「是否影响主流程结果」分八类

| 类别 | 失败时 | 例子 |
|---|---|---|
| `hook` 旁路通知（异步投递） | 吞掉，主流程照常 | `answer.graded`、`document.parsed` |
| `hook` 入库前改写（**后台任务内联**） | 超时用原始数据 | `question.generated`、`paper.parsed` |
| `provider` 接管能力 | **必须回退默认实现** | 解析器、判题器 |
| `extension` 读时扩展（数据拼接，不跑插件代码） | 该块不显示 | 题目上的单词/听力/卡片 |
| `ui` 界面声明 | 不渲染该块，其余正常 | 上传入口、页面 |
| `lifecycle` 生命周期 | 超时降级，不阻塞启停 | `on_startup` / `on_shutdown` |
| `data` 数据 | 只影响自己命名空间 | `api.data` |
| `media` 媒体采集/播放 | 拒绝该次操作，其余正常 | 录音、音频播放 |

> **不在 HTTP 请求线程跑插件**。两类钩子：
> - 纯通知（`answer.graded` 等）→ 丢线程池，立即返回；
> - 入库前改写（`question.generated` / `paper.parsed`）→ 在**后台入库任务**里内联执行，
>   插件能改数据，但慢也只拖慢入库，不影响用户请求（预算见 §8）。
>
> 原来 `question.presented` / `paper.presented` 这类"下发前改写"仍改由 §8.3 扩展数据机制实现。

### P3 数据分两级

| 级别 | 是否上云 | 例子 |
|---|---|---|
| 业务数据 | **必须同步**（否则功能不闭环） | 单词本、错题统计、听力绑定 |
| 凭据 / 设备态 | **必须不上云**（用 `api.state`） | 外部 token、注册状态 |

### P4 权限「默认最小，按审核放开」

高权限插入点（解析器、上传源、网络、自定义 UI）默认对社区关闭；
审核通过后按插件白名单放开。官方与社区的区别是**默认权限**和**审核门槛**，不是能力有无。

---

## 1. 插入点总览

| ID | 插入点 | 类型 | 插件侧写法 | 现状 |
|---|---|---|---|---|
| A1 | 插件数据存储与同步 | data | `api.data.*` / `api.state.*` | 需新增 |
| A2 | 新实体/题型声明 | data | manifest `entities` | 需新增 |
| A3 | 资料入库 | data | `api.kb.import(file, meta)` | 需新增（商店类功能依赖） |
| B1 | 上传源 | provider | `api.upload_source` | 需新增 |
| B2 | 解析器 | provider | `api.parser` | 需新增 |
| B3 | 判题器 | provider | `api.grader` | 需新增 |
| B4 | 题目生成扩展 | hook | `api.on("question.generated")` | 需新增 |
| B5 | 资料类型流水线（领域表 + 分类 + 处理） | data | `api.material_kind` / `api.material_handler` | ✅ 已实现（见 [plugin-material-pipeline.md](./plugin-material-pipeline.md)） |
| C1 | 上传入口 UI | ui | 由 B1 驱动 | 需新增 |
| C2 | 页面/侧边栏入口 | ui | `api.page` | 需新增 |
| C3 | 实体扩展数据（渲染器已有） | extension | `api.extensions.*` | 渲染器已有，数据来源需改 |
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
| E3 | 进程隔离 | ops | — | ✅ v1（explicit/allow_unsigned 子进程；见 [plugin-sandbox-isolation.md](./plugin-sandbox-isolation.md)） |
| E4 | 数据使用声明 + 用户同意 | ops | manifest `data_usage` / `api.consent` | 需新增 |
| E5 | 插件路由鉴权 | ops | 默认要求登录 | 需新增 |
| E6 | 插件运行日志 | ops | `GET /plugins/{id}/logs` | 需新增 |
| M1 | 录音采集 | media | `api.media.record()` | 需新增（官方专属） |
| M2 | 音频播放 | media | `extensions.audio` | 已有（渲染器） |

---

## 2. 插入点详述

### A1 插件数据存储与同步（P0）

```python
api.data.set("words", "hello", {"meaning": "你好", "wrong": 2})          # 默认同步
api.state.set("auth", {"token": "xxx"})      # 凭据走 state：设备级、不上云
api.data.get("words", "hello"); api.data.list("words", limit=100)
api.data.delete("words", "hello")
```

**作用域划分（已拍板）**

| 对象 | 作用域 | 说明 |
|---|---|---|
| 插件**安装包** | **设备级** `storage/plugins/<id>/` | 装在哪台机器就是哪台；换账号不重下（现网已是这样） |
| 插件**加载状态** | 用户级 | 登录后按当前用户指针决定加载哪些 |
| `api.data`（业务数据/设置） | **用户级** | 按 `user_key` 隔离，同步到云端 |
| `api.state`（凭据/设备态） | 用户级 + 设备 | 不上云 |
| `api.data_dir` | **用户级** `users/<key>/plugins/<id>/data/` | 大文件不参与同步 |

**切换用户会重新加载程序**（不做热切换），所以插件不需要处理"运行中换账号"。

| API | 位置 / 表 | 同步 | 用途 |
|---|---|---|---|
| `api.data` | `plugin_data`（user + plugin） | ✅ | 单词本、错题、设置 |
| `api.state` | `users/<key>/plugins/<id>/state.json` | ❌ | token、外部账号绑定 |
| `api.data_dir` | `users/<key>/plugins/<id>/data/` | ❌（文件级） | 音频、图片、大文件 |

- 本地表 `plugin_data(user_key, plugin_id, namespace, record_id, payload, schema_version, version, updated_at, deleted)`
- **独立队列**：`plugin_data_outbox`（不复用业务 `sync_outbox`），批量 200 条、独立限速与重试
- 冲突策略：**LWW（服务端时间戳后写覆盖）**，冲突计数写入 `conflict_count` 供观测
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
| 商店来源但**无签名** | 拒绝 |
| 签名**验不过** | 拒绝 |
| 非商店来源 | 允许导入，但标记 `unsigned`，并提示用户 |
| `sha256` **不一致** | 拒绝 |

> 设计原则：**能跳过解析，但不能跳过校验**。包不可信就退回原始解析，绝不让坏数据进库。

#### 幂等与去重

- `meta.bundle_id` + `order_id` 作为幂等键：同一次购买重复导入不会产生两本书
- 已存在同 `bundle_id` 的文档 → 直接返回已有 `document_id`

#### 入库后

复用现有流水线：`_enqueue_document` → 分段入库 → 封面生成 → 推送云端（`cloud_import`）→ 可选触发目录/出题。
`kind="parsed_bundle"` 只是**跳过"文件→分段"这一步**，其余（封面、同步、云推送）完全一致。

#### A3.1 合法性校验

导入前必须校验资料**合法**，不合法直接拒绝，不入库。

> 注意区分两类大小：**资料/书本包上限 200MB**（与上传、OCR 网关一致）；
> **插件安装包上限 20MB**（§9.5）。两者是不同的对象，别混。

| 检查 | 不通过 |
|---|---|
| 文件类型/扩展名在允许列表 | 拒绝 |
| 资料/书本包大小 ≤ 200MB（与上传、OCR 网关一致，`kb.py:653`） | 拒绝 |
| 能识别为 PDF/DOCX/MD/EPUB | 拒绝 |
| 加密/受损/0 页 | 拒绝，提示具体原因 |
| 版权标记：含 `no-redistribute` 且来源非商店 | 拒绝 |
| 书本包签名与来源 | 拒绝 |

**校验是同步执行**（毫秒级，只读文件头 + 规则判断），但整个导入仍是后台任务。
**校验结果（是否合法 + 原因 + 校验器版本）写入文档元数据，并随文档一起上云**——
这样其它端拿到同一本书时，看到的合法性结论一致，不需要各自重算。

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

```python
@api.on("question.generated")      # 题目**入库前**，可返回改写后的题目
def enrich(question):
    question["extensions"] = {...}
    return question
```

- 触发点：出题/卷子解析的**后台任务**里，写库之前
- 可改写：返回 dict 即替换 payload；返回 None 不改
- 不在 HTTP 请求线程执行，慢只拖慢入库（预算 10s，超时用原始数据）
- 用途：绑定听力音频、补扩展字段、按卷面结构改题型

### B5 资料类型流水线（P2，✅ 2026-12 已落地）

插件声明「认识哪类资料」，宿主在解析完成后用 LLM 分类，命中后交给插件处理：

```python
api.material_kind(
    "english_exam_paper", "英语试卷",
    "英语试卷/练习卷：听力、单选、完形、阅读、写作等题型",
    examples=["中考英语真题卷", "Unit 3 单元测试卷"],
)
api.material_handler("english_exam_paper", handle)   # handle(ctx) 同步/异步
```

落地要点（详细契约、ctx、事件、错误处理见
[plugin-material-pipeline.md](./plugin-material-pipeline.md)）：

| 项 | 现状 |
|---|---|
| 权限 / 信任 | `material` 权限；仅内置 / verified / official；explicit 丢弃 + warning |
| 领域表 | `kind_id` 全局唯一（撞名只丢该类型 + warning，插件本体照常加载）；title/description ≤200 字单行；examples ≤5；priority 越小越靠前；单插件 ≤32、全局 ≤64 个类型参与分类 |
| 分类 | 宿主 LLM：候选类型 + 元数据 + 正文前 4000 字 → 严格 JSON `{kind, confidence, reason}`，≥0.6 命中（confidence 必须是有限数）；**领域表为空不调 LLM**；失败/超时 warning 并有限重试；提示词 ≤32KB（超出按 priority 丢类型/截正文） |
| 调度 | 解析完成（`document.imported` 同一时机）专用 daemon worker 后台执行，不阻塞上传/解析；同一文档不并发处理；失败最多执行 3 次（退避 30s/60s）；`no_kinds` 等释放认领；总预算 120s；worker 死亡自动补员 |
| 处理 | handler `ctx`：`document_id/file_name/mime/text(≤20000)/meta/kind_id/log/llm` + `text_for_prompt/text_chunks/check_deadline/check_account`；`ctx.llm` 走宿主网关、prompt ≤20000（超出截断）、20 次/资料、全局并发 ≤4；handler 全局并发 ≤4；超时后 ctx 关闭 |
| 入库 | **宿主只保证资料 + 解析文本**；结构化结果不写题库（`stored_questions` 恒 0），插件用 `api.data` 自己存 |
| 回填 | `POST /api/v1/system/plugins/material/reprocess`（登录鉴权）重新处理单篇资料（安装插件后回填/失败重跑） |
| 事件 | `material.classified` / `material.processed`（F10 业务事件总线；processed 带 `error_kind`） |
| 状态 | `GET /api/v1/system/plugins` 的 `status.kinds` 与 `status.material`（队列/worker/在途/超时/重试计数）；插件停用/卸载后类型立即不参与 |
| 示例 | 最小示例 `backend/tests_plugins/material-demo`（`demo_english_paper`）；真业务示例：内置 `english` 插件 `english_exam_paper`（英语卷子抽取 → `api.data` + `/papers/imported` 读取，见流水线文档 §11） |

> `english_exam_paper` 这个 id 归内置 `english` 插件；演示插件 `material-demo` 已改用
> `demo_english_paper`（kind_id 全局唯一，撞名时后加载的类型会被丢弃）。

**未实现**：进程重启后幂等/重试状态（纯内存）、重新解析自动重新分类、人工纠正回灌、
多端同步资料自动进流水线；超时无法强杀线程（超时后 ctx 关闭，
但残留 handler 直接写 `api.data` 无法回滚）。

> 进程隔离（E3 v1）已落地：`explicit` / `allow_unsigned`（不可信）插件在子进程里
> 运行，`api.data` 走 RPC 回宿主；但资料处理钩子需要 `ctx`（含 `ctx.llm`），不可信
> 插件本来就被信任门挡在资料流水线外。详见
> [plugin-sandbox-isolation.md](./plugin-sandbox-isolation.md)。

> 数据面：分类会把资料正文前 4000 字发往**宿主 LLM 网关**（登录 zhixu 时是远端
> provider），不是「数据不出宿主」；详见
> [plugin-material-pipeline.md](./plugin-material-pipeline.md) §8/§9。

### C1 上传入口 UI（P1）

由 B1 声明驱动，主程序渲染。插件不写前端。

### C2 页面/侧边栏入口（P2）

```python
api.page(id="wordbook", title="单词本", icon="book", group="main",
         layout="list",          # list | table | detail | form | chart | player
         columns=[...], data=lambda ctx: [...])
```

主程序提供布局与组件，插件只给数据 → 视觉与原生一致。
**不支持插件自带任意组件**（那是 C6）。

> **P3 实际落地（2026-12，最小垂直切片）**
>
> 先落的是「声明式组件树」这一层，API 与上面的目标形态有一处差异：本轮
> `page()` 的第二个参数直接是组件树，而不是 `layout="list"` + 列/数据源。
> 好处是插件能表达任意卡片/列表/按钮组合，且**全部由主程序渲染**；
> `list/table/player` 这些参数化布局等有真实需求（听力精听）时再往上加。
>
> ```python
> api.page("demo", {
>     "type": "grid", "columns": 1,
>     "children": [
>         {"type": "heading", "text": "页面演示"},
>         {"type": "text", "text": "插件只给数据，不注入 JS。"},
>         {"type": "button", "label": "刷新",
>          "action": {"type": "route", "path": "/api/v1/plugins/my-id/stats"}},
>     ],
> }, title="演示", icon="layout")
> ```
>
> | 项 | 本轮实现 | 未实现（后续） |
> |---|---|---|
> | 组件集 | heading / text / card / list / button / link / grid / divider | player（C2.1）、table、form、chart、图片 |
> | 宿主组件 | `host {component:"tina.chat"}`（把 Tina 对话嵌进插件页）+ `split` 左右分栏 | 宿主组件白名单扩容（题库/资料/播放器组件）、Tina→插件反向事件 |
> | 传上下文 | host 动作 `{type:"host",...,method:"send",args:{text,context}}` → 聊天接口 `plugin_context`（≤8KB、扁平标量、**单行值防注入**；plugin+page 双重校验（page 必须存在且递归含 host）；verified 信任；注入格式=先声明数据非指令再放单行 JSON；只注入本轮 system prompt、不写库）。host `initialMessage` 只预填输入框、不自动发送 | 鉴权 token / 跨页面共享会话 / 反向事件 |
> | 校验 | 类型/属性白名单、长度、深度、节点数、体积、链接协议（含反斜杠）、每页最多 1 个 host、按钮只能调本插件接口或宿主白名单组件 | 内容审核（外链白名单、敏感词） |
> | 权限 | `ui_page` / `ui_slot` / `host_ui`（加入 `ALL_PERMISSIONS`；`host_ui` 在注册阶段就校验内置或 verified/official 信任，不满足则丢弃 host 页面并记错误；读路径再滤一次） | 官方/社区分级 |
> | 端点 | `GET /api/v1/plugins-ui/pages`、`GET .../pages/{plugin_id}/{page_name}`；`POST /api/v1/chat` 新增 `plugin_context` | 侧边栏/导航入口（`group`）、按 layout 的列/数据源 |
> | 前端 | `/plugins/:pluginId/page/:pageName` + 通用渲染器 + 可复用 `TinaChatPanel` | 动态导航项 |
> | 示例 | `backend/tests_plugins/page-demo`（含 split 页） | — |
>
> 宿主扩展槽（`api.extensions`）同批落地：插件向主程序**既有页面**的槽位提交
> 结构化数据，目前唯一真实槽位是题目详情页底部的 `quiz.question.detail`
> （见 C3 的边界：C3 是实体维度、走持久化；本轮的槽位是页面维度、只在内存，
> 卸载即消失）。详细 API 见 [plugin-c2-page-api.md](./plugin-c2-page-api.md)。
>
> **明确未实现（留给后续）**：
>
> 1. **Tina→插件反向事件**：目前只有插件→Tina（host 动作 / 上下文）。Tina 主动
>    通知插件页面（如「用户刚问完这个词」→ 插件页面更新状态）需要页面级事件总线
>    + 生命周期，本轮不做。
> 2. **C6 iframe**：见下方 C6 小节，需要静态托管 / token / 签名媒体 / 审核 gating，
>    是独立里程碑，本轮仍不开始。

### C2.1 `player` 布局（听力/朗读/视频）

通用媒体布局，内置：播放/暂停、进度与缓冲、±秒、倍速（保调）、AB 循环、
字幕轨（当前句高亮/点击跳转/自动跟随）、断点续播、键盘操作、录音回放。

```python
api.page(id="listening", title="听力精听", layout="player", player={
  "version": 1,
  "audios": [{"id": "a1", "src": "/api/v1/plugins/english/papers/p1/audio/a1",
              "mime": "audio/mpeg", "durationMs": 1234000,
              "ref": {"pluginId": "english", "paperId": "p1", "audioId": "a1"}}],
  "tracks": [{"id": "t1", "audioId": "a1", "kind": "transcript",
              "segments": [{"id": "s1", "startMs": 0, "endMs": 4200,
                            "text": "…", "speaker": "M"}]}],
  "controls": {"speed": [0.75, 1, 1.25, 1.5], "ab": True, "subtitle": True,
               "follow": True, "record": True},
  "initial": {"positionMs": 0, "rate": 1},
  "record": {"maxSeconds": 30},
})
```

**契约**

| 字段 | 说明 |
|---|---|
| `audios[]` | ≥1；`src` 只放行 `https?://` 或站内相对路径；`ref` 是跨端逻辑引用 |
| `tracks[].segments[]` | 必须有序、半开区间 `[startMs, endMs)`、不重叠；非法段丢弃 |
| `controls` | 省略即默认开启；`false` 关闭 |
| `initial.positionMs` | **不自动播放**，仅作为"继续上次"的起点 |
| `record` | 需要 M1 录音能力；不声明则不显示录音按钮 |

**同步**：只同步 `tracks + ref + durationMs`（几十 KB～几百 KB），**音频字节不同步**；
渲染时用 `ref` 在本地解析 URL，解析失败显示"本机没有这段音频"。

**与 C6 的边界**：基础听力（播放+字幕+变速+AB+跟读录音回放）用 C2；
波形、发音评分、词级 diff、多轨混音、字幕编辑器才上 C6。

### C3 实体扩展数据（已有渲染器，读取机制要改）

前端渲染器不变：`audio` / `words` / `dict` / `paper` / `card` / `chart` / `links`。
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

> **P3 明确不做 C6，原因：**
>
> 1. C6 不是「多写一个渲染器」：它需要一整套基础设施——`/plugin-ui` 静态托管
>    （挂载顺序要在 SPA catch-all 之前）、插件 token 签发/校验、签名媒体 URL、
>    postMessage 握手与来源校验、iframe 高度同步、审核 gating。按 M6 估算是
>    8–10 人天，不是本轮的切片大小。
> 2. 安全边界完全不同：C2 是「插件给数据，主程序渲染」，天然无脚本注入面；
>    C6 要跑第三方 JS，Android WebView 的 sandbox 行为还没实测（设计 §5 P2 风险），
>    在 APK 上单独验证前不能承诺。
> 3. 本轮 C2 组件集已经覆盖「列表/卡片/按钮调接口」这类常见诉求；C6 留给
>    录音波形、发音评分、词级 diff 这类 C2 表达不了的交互，和 M6 一起做。
> 4. 需要在插件页里嵌 Tina 这种**宿主自带页面**的需求，本轮用 C2 `host` 组件
>    （`tina.chat` + `split`）解决，走的是「主程序渲染自己的面板」，仍然没有
>    第三方 JS 进主文档，和 C6 是两条路。C6 仍是「插件自己的前端包」，留给后续。
>
> 当前状态：`manifest.ui` 的白名单解析仍在（`external.py`），但**不加载任何
> bundle**；`ui_bundle` 权限只是枚举占位。前端没有 iframe 宿主
> （`PluginIframeHost.tsx` 不存在），不存在「没审核也偷偷加载」的路径。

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

> **P4 已实现垂直切片**：`api.prompt(target, slot, mode, text)`（target=`chat`/`task`/
> `grading`/`question_gen`，slot=`system`/`context`/`rubric`，mode=`append`/`override`，
> override 仅内置/official），目前只接了 chat；配套 `api.skill` 技能系统。
> 落地细节与「计划 vs 实际」见 [plugin-prompt-skill-api.md](./plugin-prompt-skill-api.md)
> 与 [plugin-implementation-plan.md](./plugin-implementation-plan.md) §10。

**现状**：`api.prompt_section(text)` 的产物只被 **Tina 对话**消费（`services/chat.py:1060`），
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

**硬约束**：同 target 内按 `plugin_id` 排序拼接（保前缀缓存稳定；**代码现状按加载顺序**，待改）；单插件单 target ≤2000 字符；
`GET /api/v1/plugins/prompts` 可查最终拼接结果；顺序要有测试。

### D3 业务钩子（部分已有）

已有（全异步）：`document.uploaded`、`document.parsed`、`answer.graded`、`quiz.completed`。

**F10 已落地（2026-12）**：新增独立「业务事件」总线 `api.on_event` + 权限 `events`，
已接线 `document.imported` / `answer.graded` / `question.presented` / `task.completed`
（固定 payload schema、异步队列上限、单 handler 5s 超时、权限门；见
[plugin-developer-guide.md](./plugin-developer-guide.md) §6）。`question.presented` 的
历史同步可改写 hook（`api.on`）保留，供 `api.extensions` 之前的插件兼容。

仍需新增：`paper.parsed`、`question.generated`、`learning_path.generated`、
`study_plan.completed`、`plugin.installed` / `plugin.enabled`（用于回填历史数据）。

### D4 插件生命周期（P1）

**F10 已落地（2026-12）**：`api.on_install / on_enable / on_disable / on_uninstall`
（context 含 `plugin_id/version/data_dir`；单钩子 5s 超时、异常隔离；`install` 在
reload 之后、`uninstall` 在删除代码/数据之前执行；失败也继续清理并如实回报）。

设计里的进程级 `on_startup` / `on_shutdown` **本轮未做**，`ctx.http` / `network`
限制也尚未实现：

```python
@api.on_startup
async def boot(ctx): ...   # 📋 未实现

@api.on_shutdown
async def bye(ctx): ...    # 📋 未实现
```

（原设计：启动并行执行、超时 10s、失败只记日志不阻塞启动；关闭串行超时 3s。）
`ctx.http` 受 `network` 权限约束（超时、域名白名单、UA）。

### E1 权限强制（P0，社区开放前必须）

- 权限枚举：`kb:read` / `kb:write` / `storage:write` / `network` / `parser` / `upload_source` / `plugin_data` / `ui_bundle`
- 运行时校验：调用高权限 API 时检查声明（未声明直接拒绝）
- 安装时展示权限清单，用户确认

### E5 插件路由鉴权（P0）

**不是一刀切"全部要登录"**：每条 route 自己声明，默认 `session`，可以显式开 `public`。

```python
api.route("/dict", lookup, auth="session")     # 默认：要求已登录
api.route("/ping", ping, auth="public")        # 公开：健康检查、OAuth 回调
```

| auth | 行为 | 限制 |
|---|---|---|
| `session`（默认） | 要求已登录会话，未登录 401 | — |
| `public` | 无需登录 | **禁止访问用户数据**（`api.data` / `api.kb` / 当前账号信息）；必须登记在 manifest `public_routes`，安装时展示、审核时可见；限流（默认 60 次/分钟） |

**为什么默认要登录**：客户端后端监听 `127.0.0.1`，本机任何进程、任何网页都可能访问它。
公开 route 等于把接口暴露给本机所有程序，所以默认收紧、公开要显式声明。

**哪些适合 public**：健康检查、OAuth/支付回调、静态资源、第三方 webhook 的**签名校验端点**（webhook 主体仍应打到服务端）。

**哪些绝不能 public**：读笔记/资料/题目、写数据、拿 token、任何带用户信息的接口。

允许插件打开外部登录页拿凭据（如外部服务的 OAuth）：

```python
result = api.auth.external_login(
    url="https://ext.example.com/oauth/authorize?client=zhishi",
    redirect_scheme="zhishi-plugin",     # 回调 scheme，主程序拦截
    timeout=300,
)
# result: {"status": "ok", "code": "...", "state": "..."} | {"status": "cancelled"|"timeout"}
```

- 主程序用 C7 打开系统浏览器，拦截回调（桌面 `zhishi-plugin://`，安卓 intent-filter）
- 凭据必须存 `api.state`（设备级、不上云），日志打码
- 插件账号失败不影响 zhixu 登录态

### E2 签名与信任（P1）

官方构建时签名；社区安装时记录来源与哈希到 `.trust.json`；校验失败可显式"仍要安装"。

**`official` 不由插件清单决定**：客户端忽略 manifest 的 `official` 字段；安装路径也不写 official，
只有服务端签发并写入台账（带 `official_source: "server"` / `signed_by` 标记）才生效，
旧版安装留下的 `official: true` 自动失效（见 `external.trust_of`）。外部开发者填 `official: true` 不生效。
（代码现状是直接信任清单字段（`external.py:248/575`），**待改**。）

### E3 进程隔离（P2，社区必须，✅ v1 2026-12）

社区（不可信）插件跑独立子进程：单次调用 5s 超时可 **kill 子进程**、崩溃不影响
主进程；子进程 **不 import 宿主业务模块、拿不到 DB/Session**，`api.data` /
`api.state` / `api.data_dir` 走 JSON-RPC 回宿主执行；注册的 route/tool/page/skill/
prompt/hook 等元数据回传后由宿主真 `PluginAPI` 复核权限与信任门。

**信任分层**：内置 / `official` / `verified` 仍进程内；`explicit` / `allow_unsigned`
走子进程。**边界**：子进程与宿主同一 OS 用户、同一文件系统，插件仍能读写用户文件；
不是 OS 级沙箱（seccomp/AppContainer 未做），禁止宣传"完全隔离"。落地细节、
RPC 协议、能力矩阵、残余风险见
[plugin-sandbox-isolation.md](./plugin-sandbox-isolation.md)。

### E4 数据使用声明与用户同意（P1）

**插件必须声明自己用什么数据、做什么用；首次使用前由用户确认。**

```json
"data_usage": {
  "collects": ["question.content", "answer.status", "answer.tags", "answer.spent_seconds"],
  "purpose": "把作答结果同步到你所在学校的学习平台",
  "retention": "30d",
  "third_party": "https://ext.example.com"
}
```

```python
granted = api.consent.request("collects")   # 拉起政策页 → 用户同意/拒绝
if not granted:
    api.disable("用户未同意数据使用")
```

- 主程序提供统一政策页（渲染 `data_usage` + 插件自己的政策链接）
- 同意/拒绝记录在 `api.state`（按插件 + 版本），**换版本或新增数据类型要重新确认**
- 拒绝后插件不能用相关数据，也不能绕过主程序直接读库
- 涉及用户数据外发（`third_party` 非空）时必须弹

### M1 录音采集（P2，官方专属）

```python
clip = api.media.record(max_seconds=60, format="wav16k")
# -> {"path": "...", "duration_ms": 12300, "sample_rate": 16000, "channels": 1}
```

**这是客户端必须提供的能力**：录音发生在渲染进程（Android WebView / Electron `getUserMedia`），
Python 侧只拿结果文件；插件拿不到麦克风就做不了口语类功能。

| 约束 | 值 |
|---|---|
| 权限 | `permissions: ["microphone"]`，安装时展示；首次录音再弹系统权限 |
| 格式 | 统一 16kHz 单声道 WAV/PCM（ASR 通用格式） |
| 落盘 | `data_dir/audio/<ts>.wav`，**不参与同步**，只把评分结果写 `api.data` |
| 时长上限 | 默认 60s，manifest 可声明上限（≤300s） |
| 失败 | 无权限/无设备 → `PLUGIN_MEDIA_UNAVAILABLE`，插件降级（比如只显示文本） |
| 隐私 | 用户首次录音必须确认；原始音频默认保留 7 天自动清理；未成年人场景需额外提示 |

**ASR / 评分不在客户端**：插件拿 `network` 权限调第三方评测 API（讯飞、腾讯云等），
或等我们统一封装 `/speech/assess`。评分结果写 `api.data`，原始音频不传云端。

### M2 音频播放（已有）

`extensions.audio = [{text, lang, src?}]`：前端优先用 `src`，没有则走浏览器 TTS。
听力题要接真人音频时，插件把 `src` 填成自己路由的地址（如 `/plugins/english/papers/{id}/audio`）。

### E6 插件运行日志（P1）

```
GET /api/v1/plugins/{id}/logs?limit=200&since=
→ { "lines": [{ "ts", "level", "message", "context" }] }
```

- 后端维护每插件 500 行环形缓冲（内存），`logger` 打到 `plugin.<id>` 的日志自动收进去
- 前端在插件详情页渲染（可复制、可清空），便于用户和我们排障
- 插件崩溃/超时自动写一条 `level=error`

---

## 3. 依赖关系

```
A1 数据通道 ──┬─► B2 解析器 ──► B4 入库前改写
              ├─► B1 上传源 ──► C1 上传入口
              ├─► A2 题型 ───► C3 扩展数据（渲染器已有）
              ├─► A3 资料入库（商店依赖）
              ├─► C4 行内标注
              ├─► C2 / C6 页面
              └─► D2 提示词（领域表随插件数据下发）

D4 生命周期 ──► 启动注册 / 作答上报（依赖 E1 网络权限 + A1 存 token）

E4 数据声明 + 同意 ──► 所有涉及用户数据的插件（先于启用）
E5 路由鉴权 ──► 插件所有 route

E1 权限强制 ──► E3 隔离 ──► 开放社区插件
E6 运行日志 ──► 排障 / 用户可见
```

**关键路径**：`A1 → B2 → B4`（功能型插件闭环）。

---

## 4. 分期计划

### 第一期（P0）：只做 A1 最小闭环
- 本地 `plugin_data` 表 + 独立队列 `plugin_data_outbox`
- zhixu 两个接口：批量 upsert + 按 since 增量拉
- 客户端 `api.data` / `api.state` / `api.data_dir`（按用户隔离）
- E5 插件路由鉴权（默认要求登录）
- 一条端到端测试：实例 A 写 → 实例 B 读到

**验收**：两台实例同一账号，A 写单词 → B 能读到；不同账号互不可见。
**为什么先只做这些**：A1 是唯一改动数据模型和同步链路的，风险最高，必须单独验证。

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

依赖：`api.on_startup`(D4) + `network` 权限 + `ctx.http` + `answer.graded`（已有）+ `api.state`。

约束：startup 失败不阻塞启动（10s）；上报走异步队列 + 重试；token 打码且不上云；外链走白名单。

### 7.3 插件自定义页面

| 档位 | 谁能用 | 审核 | 说明 |
|---|---|---|---|
| C2 声明式 | 官方 + 社区 | 上架审内容/外链 | 渲染主程序组件，注入不了 JS |
| C6 bundle | 官方默认；社区审核后 | 人工 + 签名 | sandbox iframe，样式不完全一致 |
| 改前端源码 | 只有我们 | — | 不属于插件体系 |

---

## 8. 事件表与响应时间预算

### 8.1 投递机制：两种，都在请求线程之外

| | `emit_async`（纯通知） | `emit_before_write`（入库前改写） |
|---|---|---|
| 执行位置 | 线程池（2 worker） | **后台入库任务内联** |
| 能否改写数据 | ❌ | ✅（返回 dict 替换 payload） |
| 用在 | `answer.graded`、`document.parsed` | `question.generated`、`paper.parsed` |
| 超时 | 无强制中断；队列上限 256 | 10s，超时用原始数据 |
| 失败 | 记 warning 吞掉 | 用原始数据继续入库 |

**关键区别**：`emit_before_write` 虽然"同步返回"，但它跑在**后台任务**里（出题/解析已经是异步任务），
不在 HTTP 请求线程，所以慢插件只会拖慢入库，不会拖慢用户请求。

**过渡期（当前）**：`emit` 与 `question.presented` / `paper.presented` 仍在用，内置英语插件依赖它们。
**目标**：C3 路径 A（`api.extensions`）上线后，presented 标记 deprecated，保留一个版本并提供迁移示例，再移除。
现在不要按"已删除"理解——按"即将废弃"写插件。

### 8.2 事件表（都在请求线程之外）

| 事件 | 时机 | payload | 预算 | 超时行为 |
|---|---|---|---|---|
| `plugin.startup` | 启动 | `{ctx}` | 10s | 标"未就绪"，不阻塞 |
| `plugin.shutdown` | 退出 | `{ctx}` | 3s | 强制放弃 |
| `document.uploaded` ✅ | 上传落盘 | `{document_id, file_name, file_type, size, collection_id}` | 30s | 记 overdue |
| `document.parsed` ✅ | 解析完成 | `{document_id, page_count, text_len, is_scanned}` | 60s | 同上 |
| `material.classified` ✅ | 资料类型分类完成（领域表，B5） | `{document_id, kind_id, confidence, reason, status}` | 60s | 记录 warning，资料照常入库 |
| `material.processed` ✅ | 插件处理钩子执行完成（B5） | `{document_id, kind_id, ok, stored_questions, duration_ms, error}` | 120s | 只写日志 / registry errors |
| `learning_path.generated` | 目录生成完 | `{document_id, title, chapters[]}` | 60s | 同上 |
| `question.generated` | **题目入库前**（后台任务内联） | `{question}` | 10s | 超时用原始数据（可改写 payload） |
| `paper.parsed` | **卷子入库前**（后台任务内联） | `{paper, questions[], audio[]}` | 10s | 同上（可改写 payload） |
| `answer.graded` ✅ | 单题判分 | `{question_id, status, user_answer, correct_answer, session_id}` | 30s | 同上 |
| `quiz.completed` ✅ | 整场结束 | `{session_id, total, correct, wrong, unknown}` | 60s | 同上 |
| `study_plan.completed` | 学完一章 | `{plan_id, document_id}` | 30s | 同上 |
| `plugin.installed` / `plugin.enabled` | 装好/启用 | `{plugin_id, version}` | 60s | 用于回填历史数据 |

> 没有"同步/可改写"事件了。需要影响展示的内容，走 §8.3。

### 8.3 扩展数据：两条异步安全路径

原来靠 `question.presented` 在请求线程里算，现在改成两种，**都不在业务请求里跑插件**：

**路径 A：预计算（推荐，适合能提前算的）**

```
入库前/解析后事件（question.generated / paper.parsed / document.parsed）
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

**缓存失效规则**

- 缓存键 = `(entity_type, entity_id, plugin_id, plugin_version)`，插件升级自动换键
- 插件禁用/卸载时清掉该插件所有缓存
- TTL 10 分钟；`api.extensions.set` 写入时使该实体缓存失效

**两条路径的选择**

| 场景 | 用哪条 |
|---|---|
| 解析/生成时就能算出来（听力绑定、知识点卡片） | A |
| 依赖外部服务或后装插件、需要实时（查词、发音） | B |
| 数据量大、计算贵 | A（算一次存起来） |

### 8.4 预算依据

异步通知 30s；异步重活 60s；startup 10s；shutdown 3s；
扩展数据按需接口单插件 300ms（独立请求，失败只影响该块）。

### 8.5 落地分阶段

| 阶段 | 能力 |
|---|---|
| 1（现在） | 测量 + 告警（超预算记 `plugin_slow`，后续事件对该插件降级） |
| 2 | 异步 `future.result(timeout)`，超时标插件"亚健康"，后续事件降级丢弃 |
| 3 | 子进程隔离，可硬中断（✅ E3 v1 已落地，见 [plugin-sandbox-isolation.md](./plugin-sandbox-isolation.md)） |

> 进程内插件仍不能硬中断（Python 线程杀不掉，同步 handler 在主线程跑）；
> 不可信插件走子进程后才有 5s 硬超时（杀子进程 + failed + 可 reload 重启）。

### 8.6 给插件作者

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

### 9.2 加载时机：**启动预加载 + 登录后激活**

启动时用户还没登录，所以插件是**预加载**（进加载队列），不是"等登录再加载"：

```
启动
  → 扫描本地已装插件
  → 依赖解析 + 拓扑排序（基础插件先加载）
  → 逐个预加载：加载模块、执行 register、挂路由/工具/钩子/提示词、跑 startup
  → 状态 = ready（但用户级能力未激活）

登录成功
  → 激活用户级能力（api.data / api.state / 用户目录）
  → 拉云端安装清单 → 提示安装/更新

退出登录
  → 停用用户级能力（不卸载模块）
  → 清用户态缓存，回到 ready
```

**预加载阶段不碰用户数据**：`register()` 里调用 `api.data` 会抛
`PLUGIN_DATA_NOT_LOGGED_IN`（契约见 [plugin-a1-contract.md](./plugin-a1-contract.md)）。

### 9.2.1 加载队列

预加载走队列，不是一次性全加载：

| 规则 | 说明 |
|---|---|
| 排序 | 先按依赖拓扑序（基础插件先），同层按 `official` → 内置 → 外部 |
| 状态机 | `queued → loading → loaded → ready`；失败 `failed`，依赖不满足 `blocked` |
| 单插件超时 | 加载 5s；超时记 `failed`，不阻塞队列 |
| 失败隔离 | 一个插件抛异常不影响其它插件；依赖它的标 `blocked` |
| 可观测 | `GET /api/v1/system/plugins` 返回每个插件的状态与失败原因 |
| 重载 | 改配置/装卸载后只重载受影响子树（依赖闭包），不整队列重跑 |

**为什么按依赖排序**：`english-ext` 依赖 `dict-core`，后者没加载完前者注册工具会拿不到能力；
顺序错了不是报错就是静默降级，很难查。

### 9.3 卸载 = 账号级也停用

```
本机卸载插件：
  1. 删除本地目录与数据（§12.6；**代码现状保留 data/，待改**）
  2. 调服务端把账号级 user_plugins.enabled 置为 false
  3. 写本机 declined 记录（同版本不再提示）
```

**这一条是为了避免死循环**：以前"本机卸载但账号仍启用"会导致每次启动都提示重新安装。

### 9.4 默认策略

```
账号启用 + 本机未装 → 官方/已审核：可配置自动安装；已审非官方：必须确认
账号未启用 + 本机已装 → 只影响本机（不主动卸载）
版本不一致 → 先校验版本，再读数据（§9.7）
```

### 9.5 存储与代码约束（**重点**）

| 约束 | 值 | 说明 |
|---|---|---|
| 单插件安装包 | ≤ 20MB | 客户端与服务端同一上限 |
| 前端 bundle | ≤ 2MB | C6 专用 |
| 所有插件总占用 | ≤ 200MB | 超了必须卸载旧插件才能装新的 |
| 代码现状 | `_MAX_ZIP_BYTES = 200MB` | **待改**：客户端需在写入阶段就按 20MB 拦截 |
| 自动安装流量 | 仅 Wi-Fi（默认） | 移动网络下只提示不下载 |

**代码要求（平台硬约束）**

| 依赖类型 | 能否随插件分发 | 说明 |
|---|---|---|
| 纯 Python 库 | ✅ | 放进插件目录，加载时加入 `sys.path` |
| 原生扩展（`.pyd` / `.so` / `.dll`） | ❌ | 安卓 Chaquopy **不能在运行时 pip 装**，必须构建期打进 APK |
| 系统命令 / 子进程 | ❌ | 社区插件禁止；官方插件需审核 |

> 这条必须写进开发者文档：**插件自带原生依赖时，安卓端装了也跑不起来**。

### 9.6 平台与依赖的交互

- 插件包按平台分别打包：`(plugin_id, version, platform)`，`platforms` 只是声明
- **依赖不支持当前平台 → 本插件 blocked**，提示"依赖 X 不支持当前平台"，而不是装一半
- 平台不支持的插件：显示"当前端不支持"，不装、不渲染，账号启用状态保留

### 9.7 读数据前先校验版本

`plugin_data` 每条记录带 `schema_version`（由插件声明，默认同 `plugin_version`）。

```
读之前：本机插件版本 >= 数据 schema_version ？ 
  ├─ 是 → 正常读
  └─ 否 → 该 namespace 只读 + 提示"数据由更高版本写入，请升级插件"
```

不允许旧版本插件尝试解析新版本数据。

### 9.8 设备别名

- 默认自动生成：按平台 + 型号（"小米平板"、"Windows 桌面"）
- 用户可在设备管理里改名（"我的 iPad"），存服务端 `user_plugin_devices.alias`
- 多端提示用别名，不显示 device_id

### 9.9 用户设置

| 设置 | 默认 |
|---|---|
| 跟随账号自动安装官方/已审核插件 | 开（仅 Wi-Fi） |
| 自动安装已审非官方插件 | 关 |
| 允许插件访问网络 | 关（按插件申请） |

### 9.10 版本"反向上报"的边界

**默认不反向上报**（避免 A 设备的 beta 版污染整个账号）。

只有用户显式操作「把这台设备的版本设为账号默认」时，才更新 `user_plugins.desired_version`；
其它设备的版本只上报"我装了哪个版本"，不改账号期望。

---

## 10. 与服务端的契约（客户端视角）

服务端设计见 [zhixu-plugin-management.md](./zhixu-plugin-management.md)。本节只写**客户端怎么用**。

### 10.1 什么时候调什么

| 时机 | 调用 | 说明 |
|---|---|---|
| 登录成功后 | `GET /me/plugins/sync?device_id=` | 拿安装/更新/冲突/已忽略 |
| 登录成功后 | `GET /me/plugins` | 账号启用清单 |
| 装/卸/更新后 | `POST /me/plugins/{id}/device` | 上报本机版本与状态 |
| 用户点安装 | `POST /me/plugins/resolve` | 拿安装计划（含依赖） |
| 下载前 | `GET /plugins/{id}/versions/{v}/download` | 拿签名 URL + sha256 |
| 卸载时 | `DELETE /me/plugins/{id}/data` | 清云端 plugin_data |

### 10.2 弹窗规则

- 按 `dismissed` 去重：**同版本不再提示**，版本变化后重新提示
- 显示设备别名（"你在平板端安装了…"），不显示 device_id
- 卸载/拒绝 → 写 `declined`，并同步把账号级 `enabled=false`（§9.3）

### 10.3 执行安装计划

```
1. 拿到 plan（已按拓扑排序）
2. 逐个：下载 → 验签 → 校验 sha256 → 解压到临时目录 → 校验 manifest → 原子替换
3. 任一步失败：回滚本次已装步骤，恢复 .bak
4. 全部成功：上报 device 状态 → 触发 plugin.installed 事件（回填历史数据）
```

### 10.4 版本比较（客户端侧动作）

| 情况 | 客户端做什么 |
|---|---|
| 本机 < 计划版本 | 下载更新（官方/已审自动；否则提示） |
| 本机 > 计划版本 | **不降级**，只上报，不动账号期望 |
| sha256 与已装版本不同 | 拒绝，提示重装 |
| `api_version` 不兼容 | 标"当前端不支持"，不下载 |
| 收到 `revoked` | 强制禁用 + 提示；离线按 `offline_grace_hours` 宽限 |

### 10.5 离线

- 离线时用本地缓存状态，**不弹"需要更新"**
- 超过宽限期：插件只读本地、禁网（§9 用户设置）
- 联网后补一次 sync，恢复提示

---

## 11. 场景：与资料机构合作的商店（购买 → 入库 → 发货）

> 背景：与王道等出版社合作，客户端内提供商店：点一下购买资料直接入库，并可选实体书发货。
> 结论：**可以实现，但不是"纯客户端插件"**——主体是 zhixu 的 store 服务
> （见 [zhixu-plugin-management.md](./zhixu-plugin-management.md) §8），客户端只是官方插件入口。
> 本节只写客户端这一半。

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

### 11.3 购买凭据（一次有效）

```
下单 → 服务端返回 order_token（一次性，绑定 user_id + order_id + device_id）
支付成功 webhook → 服务端把 order_token 置为"可兑换"
客户端凭 order_token 兑换：POST /store/orders/{id}/claim   { order_token }
  → 服务端校验（未用过 + 未过期 + 属于本用户）→ 返回下载签名 URL + entitlement
  → 同一个 order_token 第二次兑换直接拒绝
```

**签名 URL**：按 `user_id + order_id + device_id` 签发，10 分钟有效，一次性。
客户端下载后立即校验 `sha256`，不匹配则删包并上报失败。

### 11.4 内容保护的实际边界（要提前说清）

签名 URL 只保护**下载这一跳**；文件落地后是普通文件，可复制、可转发。水印只能**威慑与追责**，不能阻止复制。

可选做法：

| 方案 | 能挡住什么 | 代价 |
|---|---|---|
| A. 水印记账（**建议**） | 追责；知道是谁泄露 | 低 |
| B. 加密容器 + 客户端解密 | 提高复制门槛 | 中高（要写解密组件，仍拦不住截屏） |
| C. 在线阅读不落地 | 阻止下载 | 高（要改阅读器，必须联网） |

建议 A + 合同约束；不做重 DRM。

### 11.5 多端与次数

授权粒度与下载次数需要**与服务商协商**（先记录为待定项）：
- 按用户授权（任何设备都能下）还是按设备授权？
- 同一用户最多下载几台设备？
- 开发阶段先按"按用户授权、最多 3 台设备"实现，合同确认后再调。

### 11.6 架构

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

### 11.7 分期

| 期 | 内容 | 复杂度 |
|---|---|---|
| P0 | 商品浏览 + **内部商城下单**（不跳外部），支付后回跳客户端兑换凭据 | 中 |
| P1 | 服务端订单 + 支付 + 电子资料入库（签名 URL + 水印） | 中高 |
| P2 | 实体书发货（地址、物流、售后）+ 发票 | 高（合规） |

### 11.8 必须提前想清楚

1. **支付资质**：微信/支付宝商户号、对公账户、退款流程 —— 商务问题，不是技术问题
2. **内容授权**：出版社是否允许本地缓存/离线、能否二次分发；水印与 DRM 要写进合同
3. **隐私合规**：收货地址、手机号属个人信息，要加密存储、告知用途、可删除
4. **售后与退款**：电子资料通常不可退；**退款不删已下载的书**（明确），只停止后续下载与更新
5. **去重**：按 meta 判断是否同一本书（`bundle_id` + 标题 + 页数 + 内容指纹），
   meta 不同就是不同的书；相同则提示"已拥有"
6. **价格以服务端为准**：客户端展示的价格仅作参考，下单时以服务端实时价格为准，
   价格变动要提示用户确认
7. **支付状态机由 zhixu 完善**：`created → pending → paid → delivered`，
   异常分支 `failed / expired / refunded`；webhook 幂等键 = 商户订单号，回调必须校验金额
8. **书本包规范由服务商提供**：我们只提供 `api.kb.import` 能力与校验，
   `parser_version` 与包内容由服务商负责（我们校验、不负责重解析）

### 11.9 需要的插入点小结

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
- **依赖只能指向官方插件**。已审核的社区插件也不能作为依赖；确有必要时走"收编为官方"流程
  （审核通过 + 签名 + 进官方目录），避免"官方插件依赖第三方"的供应链风险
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
| **卸载插件** | **连带删除数据**：本地 `plugin_data` + `data_dir` + `api.state`，并调用云端接口删除该插件的 `plugin_data`；卸载确认框要写明"将删除该插件的全部数据" |

---

## 13. 依赖与供应链安全（客户端职责）

> 服务端职责（签名、SBOM、扫描、下架）见
> [zhixu-plugin-management.md](./zhixu-plugin-management.md) §9。本节只写客户端做什么。

### 13.1 对外公布「内置依赖清单」

插件不能安装原生扩展（§9.5），所以开发者必须先知道**客户端里已经有哪些库**，否则写出来的插件在安卓上跑不起来。

```
GET /api/v1/plugins/runtime
→ {
  "python": "3.11.9",
  "platform": "android",
  "native_extensions_allowed": false,
  "packages": [
    { "name": "httpx", "version": "0.27.0", "native": false },
    { "name": "pymupdf", "version": "1.24.0", "native": true }
  ]
}
```

- 清单由构建时从 `requirements.txt` + APK 的 Chaquopy 配置生成，随版本发布
- 同时出一份 `docs/bundled-dependencies.md`（自动生成），开发者可直接查
- 插件声明 `requires: ["httpx>=0.27"]`，安装时校验：**未内置的库拒绝启用**

### 13.2 威胁模型：四种情况

| 场景 | 举例 | 主要防线 |
|---|---|---|
| ① 我们内置的库被投毒 | PyPI 包被劫持、依赖混淆 | 版本锁 + 哈希锁 + SBOM + 漏洞扫描 + 引入评审 |
| ② 插件自带纯 Python 库有恶意代码 | 插件 zip 里塞一个改过的库 | 安装扫描 + 清单比对 + 子进程隔离 + 网络白名单 |
| ③ 插件用我们内置的可信库作恶 | 用 httpx 外传数据、直接读主库 | 权限最小化 + **不把 DB 连接交给社区插件** + 出站白名单 |
| ④ 审核通过后变坏 | 服务端被入侵、开发者换包 | 签名 + 哈希固定 + revoked 下架 + 客户端校验 |

### 13.3 具体措施

**内置依赖（我们负责）**

- `requirements.txt` 全量锁版本；CI 用 `pip-audit` 扫 CVE
- 构建产物出 SBOM（软件物料清单），记录每个包的来源与哈希
- 新增第三方库必须走评审（体积、许可、维护活跃度、原生依赖）
- 手机端只保留必要包，减少攻击面

**插件自带依赖（开发者负责，我们校验）**

- 插件包内出现的 `.py` 与声明清单必须一致；带了未声明的库 → 拒绝
- 静态扫描危险 API：`eval` / `exec` / `compile` / `__import__` / `subprocess` / `ctypes` / `socket` 裸用
- 扫描混淆特征：大段 base64、`marshal.loads`、运行时下载代码
- 网络域名必须在 `network` 声明里，否则拦截

**运行时隔离（根本防线）**

- 社区插件跑**子进程**：受限 `__import__`（禁 `os`/`subprocess`/`socket`）、
  只能读自己的 `data_dir`、出站走主进程代理 + 域名白名单
- 官方插件在主进程，但仍只能通过 `api.*` 访问能力

**关键漏洞修正：不把数据库连接给插件**

之前设计里允许插件 route 写 `Depends(get_db)` —— 这等于把整库读写权交给插件。
修正为：

| 插件类型 | 能否拿 DB Session |
|---|---|
| 官方插件 | 可以（但仍建议只用 `api.*`） |
| 社区插件 | **不可以**，只能 `api.data` / `api.kb.read` 等受限接口 |

社区插件在子进程里跑，本身也没有主进程的 DB 连接。

**事后处置**

- 插件/版本 `revoked` → 客户端下次 sync 强制禁用（§10.4）
- 已安装的恶意版本：清缓存、提示重装、上报事件
- 保留审计日志：谁审的、什么时候、什么版本

### 13.4 诚实的边界

静态扫描**拦不住**混淆代码、运行时下载执行、以及"看起来正常但行为恶意"的库。
真正的防线是：**隔离 + 最小权限 + 出站白名单 + 事后撤销**，扫描只是提高门槛。

不要把"扫描通过"当成"安全"。

---

## 14. 结论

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

---

## 附录 A 术语表

| 术语 | 含义 |
|---|---|
| 插入点（extension point） | 主程序开放给插件的一段可插入逻辑（hook / provider / ui / data 等） |
| hook | 事件钩子。分两种：纯通知（异步）与入库前改写（后台任务内联） |
| provider | 接管某类能力（解析器、判题器），必须能回退默认实现 |
| 插槽（slot） | 提示词里预留的插入位置：identity / domain / tools / output_format / tail |
| target | 提示词的目标（`chat.tina`、`learning_path`、`question_gen` 等） |
| 能力契约 | 插件声明"提供某能力"，别的插件按能力名查找，不直接依赖具体插件 |
| 插件依赖 | manifest `depends`，硬依赖不满足则插件不可用（blocked） |
| 依赖闭包 | 一个插件及其全部传递依赖的集合，安装时一次性解析 |
| 安装计划（plan） | 服务端算出的 [{id, action, from, to}]，客户端按拓扑顺序执行 |
| 扩展数据 | 挂在实体上的结构化数据，前端用内置渲染器显示（不跑插件代码） |
| 预计算 / 按需 | 扩展数据的两条来源：异步事件里写库 / 独立批量接口现算 |
| entitlement | 购买后获得的授权（哪本书、哪台设备可用） |
| 书本包（parsed_bundle） | 已解析好的资料包（分段/目录/题目/封面），导入时跳过解析 |
| 审核闸门 | `review.status=approved` + 签名，才允许加载 bundle 或下载 |
| 离线宽限 | 超过 N 小时未联网校验时，插件降级为"只读本地、禁网"的期限 |
| LWW | Last-Write-Wins，按服务端时间戳后写覆盖 |

## 附录 B 错误码约定

插件相关接口统一返回：

```json
{ "error": { "code": "PLUGIN_TIMEOUT", "message": "英语插件处理超时", "plugin_id": "english" } }
```

| 错误码 | HTTP | 含义 | 客户端行为 |
|---|---|---|---|
| `PLUGIN_NOT_FOUND` | 404 | 插件未安装 | 提示安装 |
| `PLUGIN_DISABLED` | 409 | 插件已停用 | 提示启用 |
| `PLUGIN_BLOCKED_DEPENDENCY` | 409 | 依赖缺失/版本不符 | 展示缺失依赖 + 安装计划 |
| `PLUGIN_VERSION_MISMATCH` | 409 | api_version 不兼容 | 提示升级客户端 |
| `PLUGIN_PERMISSION_DENIED` | 403 | 未声明该权限 | 提示重新安装并授权 |
| `PLUGIN_CONSENT_REQUIRED` | 403 | 用户未同意数据使用 | 拉起政策页 |
| `PLUGIN_ROUTE_UNAUTHORIZED` | 401 | 插件 route 未登录 | 跳登录页 |
| `PLUGIN_TIMEOUT` | 504 | 插件超时 | 该块隐藏，其余正常 |
| `PLUGIN_DATA_TOO_LARGE` | 413 | 数据超限（64KB/50MB） | 提示清理 |
| `PLUGIN_INTERNAL_ERROR` | 500 | 插件抛异常 | 该块隐藏 + 报告入口 |
