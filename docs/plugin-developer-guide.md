# 知拾插件开发指南

> 面向插件开发者。设计背景见 [plugin-extension-design.md](./plugin-extension-design.md)。
>
> **状态标记**：✅ 已实现（可直接用） / 📋 规划中（接口尚未实现，先不要依赖）。
> 当前 `backend/src/plugins/api.py` 以代码为准；本指南重点标注本次已落地的
> `api.on_event`（业务事件，F10）、`api.on_install / on_enable / on_disable /
> on_uninstall`（生命周期，F10），以及 `api.page` / `api.extensions` / `api.prompt` /
> `api.skill` 等 P3/P4 能力。

## 1. 最小插件

目录：

```
my-plugin/
├─ plugin.json
└─ main.py
```

`plugin.json`：

```json
{
  "id": "my-plugin",
  "name": "我的插件",
  "version": "0.1.0",
  "api_version": "1",
  "entry": "main.py",
  "description": "一句话说明",
  "author": "你",
  "platforms": ["android", "desktop"],
  "permissions": ["plugin_data"]
}
```

`main.py`：

```python
PLUGIN = {"id": "my-plugin", "name": "我的插件"}

def register(api):
    @api.tool
    def hello(name: str) -> str:
        """向用户打个招呼。"""
        return f"你好，{name}"

    def ping():
        return {"ok": True}

    api.route("/ping", ping)      # 当前签名是 route(path, handler)，暂不支持装饰器
```

装到 `storage/plugins/my-plugin/`（或走安装接口），重载后 Tina 就能用工具。

**工具名规则**：`<插件id>_<函数名>`，**不替换连字符** —— id 为 `my-plugin` 时工具名是
`my-plugin_hello`。建议插件 id 直接用下划线（`my_plugin`），避免名字里出现连字符。
📋 后续会在注册时把 `-` 归一化为 `_`。

---

## 2. manifest 字段（✅ 基础字段 / 📋 新增字段）

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | ✅ | 唯一标识，只能小写字母/数字/`-`/`_`，与 `PLUGIN["id"]` 一致 |
| `name` | ✅ | 显示名 |
| `version` | ✅ | 语义化版本 |
| `api_version` | ✅ | 当前固定 `"1"` |
| `entry` | ✅ | 入口文件（相对路径） |
| `description` | | 一句话 |
| `author` / `homepage` | | 展示用 |
| `official` | | 官方插件标记。**只做展示**：客户端**不信任**包内声明，也不直接读台账 bool——只有服务端签发（台账带 `official_source: "server"` / `signed_by`）才生效。P4-1 起安装接口也不再写 official，旧版安装留下的 `official: true` 自动失效 |
| `platforms` | | `["android","desktop"]`，缺省全平台 |
| `permissions` | | 见 §7 |
| `settings` | | 设置项声明，设置页据此渲染表单 |
| `depends` | | 依赖插件，见 §8 |
| `data_usage` | | 收集哪些数据、用途，见 §9 |
| `public_routes` | | 声明为公开的 route（需 `auth="public"`） |
| `entities` | | 新题型/新实体，见 §10 |
| `security.offline_grace_hours` | | 离线宽限，默认 72 |

`settings` 示例：

```json
"settings": [
  { "key": "max_words", "type": "number", "label": "每题最多几个生词", "default": 4 },
  { "key": "mode", "type": "select", "label": "模式", "options": ["简洁", "详细"], "default": "简洁" },
  { "key": "api_key", "type": "string", "label": "密钥", "secret": true, "default": "" }
]
```

支持类型：`string` / `number` / `boolean` / `select`。`secret: true` 在列表里打码。

---

## 3. 数据 API（✅ 已实现）

三种作用域，别混用：

| API | 隔离级别 | 是否上云 | 用途 |
|---|---|---|---|
| `api.data` ✅ | 用户 + 插件 | 同步到云端 | 单词本、错题、设置 |
| `api.state` ✅ | 用户 + 设备 | 不上云 | 外部 token、设备注册状态 |
| `api.data_dir` | 用户 + 插件（文件） | ❌ | 音频、图片、大文件（需 `storage:write`） |

> 需要 manifest 声明 `plugin_data` 权限；未登录调用抛 `PLUGIN_AUTH_REQUIRED`，未声明权限抛 `PLUGIN_PERMISSION_DENIED`。
> 数据按**当前登录账号**隔离，换账号不会串数据。写入自动进 outbox，登录/启动/5 分钟轮询时同步到云端。

```python
api.data.set("words", "hello", {"meaning": "你好", "wrong": 2})
api.data.get("words", "hello")            # -> dict | None
api.data.list("words", limit=100, cursor=None)  # -> [{"record_id": ..., "payload": ...}, ...]
api.data.delete("words", "hello")         # -> bool（已是墓碑返回 False）

api.state.set("auth", {"token": "xxx", "expires_at": "..."})  # 设备级，不上云
api.state.get("auth")
api.state.delete("auth")

path = api.data_dir / "audio" / "u1.mp3"   # 自动创建
```

**限制**：单条 payload ≤ 64KB，单插件同步总量 ≤ 50MB。
**冲突**：多端同时改同一条 → 服务端时间戳后写覆盖（LWW）；删除写墓碑，跨端不会复活。

---

## 4. 路由（✅ 基础 / 📋 auth=public）

```python
def lookup(word: str = ""):
    return {"word": word}

api.route("/dict", lookup, methods=("GET",))   # ✅ 当前签名：route(path, handler, methods)
```

- 路径最终是 `/api/v1/plugins/<插件id>/<path>` ✅
- 目前**所有插件路由都要求登录**（全局中间件拦截）；`auth="public"` 📋 尚未实现
- 官方插件 handler 可以用 `Depends(get_db)`；**不可信（社区/explicit）插件没有 DB**（见下方边界）

> ⚠️ **安全边界（E3 v1，2026-12）**：
> **E1（权限门）已按能力落地**：`plugin_data` / `ui_page` / `ui_c6` / `host_ui` / `prompt` / `skill` / `material` / `events`
> 各自在调用点校验（未声明即拒绝；`network` 目前只是预留枚举、没有强制点）。
> **E3（进程隔离）v1 已落地**：`explicit` / `allow_unsigned`（不可信）插件在
> **独立子进程**（`python -I`）里运行，注册元数据回传后由宿主真 `PluginAPI` 复核，
> 5s 调用超时直接杀子进程。`verified` / `official` / 内置插件仍在宿主进程内。
> 详见 [plugin-sandbox-isolation.md](./plugin-sandbox-isolation.md)。
>
> **仍然成立的限制**：子进程与宿主**同一 OS 用户、同一文件系统**——插件仍能读写
> 用户文件、能起进程/联网（`network` 权限未强制）；不是 OS 级沙箱。开放社区插件
> 前仍需 E1 运行时强制 + E4 数据使用声明，并继续只安装可信来源。

**关于数据库**：`verified` / `official` / 内置插件在宿主进程内加载，可以用
`Depends(get_db)`；`explicit` / `allow_unsigned` 插件在子进程里，**拿不到 Session/DB**
（`import src.core.database` 会 ModuleNotFoundError），数据面只能用 `api.data` /
`api.state`（RPC 回宿主执行）。详见 [plugin-sandbox-isolation.md](./plugin-sandbox-isolation.md)。

---

## 5. Agent 工具（✅）

```python
@api.tool
def lookup_word(word: str) -> str:
    """查一个英文单词的中文释义。"""   # 文档字符串会作为工具描述
    return "..."
```

工具名规则：`<plugin_id>_<函数名>`，**连字符不替换**（id 为 `my-plugin` 时是 `my-plugin_hello`）。Tina 会在需要时调用它。

---

## 6. 事件（✅ 业务事件 F10 / ✅ 历史 hook）

插件有两种监听入口，**不要混用**：

| 注册方式 | 语义 | 投递 | 能改写数据 | 权限 |
|---|---|---|---|---|
| `@api.on(event)` | 历史 hook（可改写/传统通知） | 同步内联 或 线程池（见下表） | 同步那路可返回 dict 改写 | 无 |
| `@api.on_event(event)` | **业务事件**（F10，推荐） | 线程池异步，不阻塞主流程 | ❌ 只通知 | `events` |

### 6.1 业务事件（✅ F10）

```python
# plugin.json: "permissions": ["events"]
@api.on_event("document.imported")
def on_document(payload):
    api.log.info("解析完成：%s", payload["document_id"])
```

| 事件 | 时机 | 已接线的触发点 |
|---|---|---|
| `document.imported` | 文档解析/导入**完成**（commit `indexing_status=completed` 之后） | `services/kb.py::_emit_document_imported`：后台 PDF 解析、同步上传（md/txt/csv/json/html/docx/图片/md.zip）、解析工坊、重新解析 |
| `answer.graded` | 一道题判分完成（即时作答与统一结算都会发；每题 commit 成功后立即发，结算中途失败不丢已判题的事件） | `api/quiz.py`（2 处）、`services/quiz.py::grade_all` |
| `question.presented` | 一道题被**真正展示**给用户（列表/轮询/交卷不发） | 刷题：`create_session` / 打开会话 / `set_progress` 前进（`trigger=session_open/progress_advance`）；关卡：`remembered` / `reset_level` / `answer`（`trigger=plan_level`） |
| `task.completed` | 每日任务/计划项被标记完成（commit 之后） | `services/task.py::evaluate / restore_task / complete_learn_task_by_tina` |

**payload 信封**（所有事件都有，由总线生成，插件改不了；**每个 handler 收到独立副本**）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `event` | string | 事件名 |
| `schema_version` | int | 当前恒为 `1`。**F10 尚未发布**：首个发布前允许在 version=1 内调整字段（如 `answer.graded` 改 preview）；发布后字段增删必须 +1 |
| `event_id` | string | 32 位 hex；同一条事件唯一 |
| `occurred_at` | string | ISO8601 UTC（如 `2026-12-07T06:00:00.123+00:00`） |

**事件字段**（未声明的字段会被忽略；可选字段缺失补默认值）：

| 事件 | 字段 |
|---|---|
| `document.imported` | `document_id`（必填）、`file_name`、`file_type`、`page_count`、`text_len`、`is_scanned`、`reparsed`（重解析为 true） |
| `answer.graded` | `question_id`（必填）、`status`（必填）、`user_answer_preview`、`user_answer_len`、`correct_answer_preview`、`correct_answer_len`、`session_id`。**只给前 120 字符预览 + 长度，不给全文** |
| `question.presented` | `question_id`（必填）、`question_type`、`document_id`、`session_id`、`source`（`quiz_session`/`study_plan`）、`trigger`（`session_open`/`progress_advance`/`plan_level`） |
| `task.completed` | `task_id`（必填）、`title`、`kind`、`goal_id`、`completed_at` |

**硬限制**（`plugins/events.py` / `plugins/hooks.py`）：

- payload ≤ **8KB**（UTF-8），字段按各自上限截断（长中文答案只截预览，**不会整条丢事件**）；
- 校验失败 / 未知事件只丢弃 + 记 warning + 计数，**不抛异常**；
- 异步**每个事件一条独立线程**，**同时执行的事件批次 ≤ 8**；第 9 条起立即丢弃并计数
  （`status().events.stats.dropped_backlog`）+ warning。另有 256 的防御性总量上限，
  默认配置下不会先于 8 触发；
- 单 handler **5s 超时**、异常隔离（只进插件日志）；连续 3 次超时 → 该插件熔断冷却 120s；
- **只派发给已加载且声明 `events` 权限的插件**（未声明时 `api.on_event` 注册即 403）；
- 单插件事件监听 ≤ **32 个**、生命周期钩子 ≤ **16 个**（超了注册报错）；
- 停用/卸载后不再派发；**卸载钩子跑完立即 detach**（`api.close` + 摘监听），teardown
  期间在途 handler 调 `api.data_dir/data/state` 会抛 `PLUGIN_DETACHED`，不会把清掉的
  目录重建出来；
- 事件可能重复投递（重试/重新结算），写外部系统请用 `event_id` 或业务 id 自行幂等。

**隐私与账号边界**（重要）：

- 声明 `events` 的插件能收到文件名、任务标题、作答预览。这些是**产品数据边界**，
  不是数据脱敏/权限边界（E3 只做进程隔离，子进程仍同用户、同文件系统）；只应安装
  可信来源，且在 `data_usage` 里如实声明用途。
- handler 在后台线程执行：`api.data` / `api.state` / `api.data_dir` 取的是**执行时**
  的当前账号。事件排队期间切号，A 的事件可能写进 B 的数据——写用户级数据请先取
  `payload` 里的业务 id 落到插件自己的设备级缓存，或只在单账号场景使用。

### 6.2 历史 hook（`api.on`，仍可用）

`api.on` 与 `api.on_event` 是**两条总线**：`api.on("xxx")` 不会收到业务事件。

| 事件 | 投递 | 能改写数据 | 时机 |
|---|---|---|---|
| `document.uploaded` | 线程池 | ❌ | 上传落盘后 |
| `document.parsed` | 线程池 | ❌ | 解析完成 |
| `answer.graded` | 线程池 | ❌ | 单题判分后 |
| `quiz.completed` | 线程池 | ❌ | 整场结束 |
| `question.presented` / `paper.presented` | 请求线程内联 | ✅ | 下发前（返回 dict 改写；**新插件请改用 `api.extensions`**） |

```python
@api.on("answer.graded")
def report(payload):
    payload["question_id"], payload["status"], payload["session_id"]
```

**预算**：异步事件线程里单个 handler 最多跑 **5s**（超时只记日志、继续下一个监听者）；
同步 hook 在请求线程内，插件自己别做慢操作。

> 📋 计划中但**本轮没做**：`question.generated` / `paper.parsed` / `learning_path.generated`
> 等「入库前可改写」事件；**「Tina/宿主 → 插件」的反向事件（页面级事件总线）留给后续**
> （见设计文档 C6 / 实现计划 §9 未实现项）。

---

## 7. 权限（部分已强制：✅ data_dir / 页面 / 提示词 / 技能 / events）

在 `plugin.json` 声明，未声明就调用会被拒绝：

| 权限 | 允许做什么 |
|---|---|
| `plugin_data` | `api.data` / `api.state`（旧插件也可用它访问 `api.data_dir`） |
| `storage:write` | `api.data_dir`（新插件请声明这个） |
| `events` | ✅ `api.on_event(...)` 订阅业务事件（F10；未声明注册即 403） |
| `microphone` | `api.media.record`（录音） |
| `kb:read` | 读资料、分段 |
| `kb:write` | `api.kb.import`（仅官方） |
| `network` | `ctx.http` / 外部登录 |
| `upload_source` | 注册上传入口（官方） |
| `parser` | 接管解析（官方） |
| `ui_bundle` | 前端插件包（仅审核通过） |
| `ui_page` / `ui_slot` / `host_ui` | `api.page` / `api.extensions` / 宿主组件（C2） |
| `prompt` / `skill` | `api.prompt` / `api.skill`（F9/F11，还有内置/verified/official 信任门） |

社区插件默认没有 `network` / `parser` / `upload_source` / `ui_bundle`。

生命周期钩子（`on_install` 等）不额外要权限；钩子 context 里的 `data_dir` 是路径，
用 `api.data_dir` 写文件仍需 `storage:write`。

---

## 8. 依赖（📋）

```json
"depends": [
  { "id": "dict-core", "version": ">=1.0.0 <2.0.0" },
  { "id": "english", "version": "^1.2", "optional": true }
]
```

- **硬依赖不满足 → 插件不可用**（不加载、不挂路由、不注册工具），设置页显示缺什么
- 安装时会**连带安装/升级依赖**；升级依赖前会检查反向依赖兼容性
- 依赖只能指向官方插件

---

## 9. 数据使用声明（📋）

```json
"data_usage": {
  "collects": ["question.content", "answer.status", "answer.tags", "answer.spent_seconds"],
  "purpose": "把作答结果同步到你所在学校的学习平台",
  "retention": "30d",
  "third_party": "https://ext.example.com"
}
```

```python
granted = api.consent.request("collects")   # 拉起政策页，返回 True/False
if not granted:
    api.disable("用户未同意数据使用")
```

拒绝后不能用相关数据；换版本或新增类型要重新确认。

---

## 10. 扩展数据（📋）

```python
# 路径 A：预计算（推荐，异步事件里写，读时只拼数据，不跑插件代码）
api.extensions.set("question", question_id, {
    "words": [{"word": "vector", "meaning": "向量"}],
    "audio": {"text": "vector", "lang": "en"},
})

# 路径 B：按需（独立批量接口，适合查词这类实时场景）
api.extensions.provider("question", lambda ids: {
    qid: {"dict": {"word": qid, "meaning": "..."}} for qid in ids
})
```

前端支持的渲染键（注意是 `links` 不是 `link`）：`audio` / `words` / `dict` / `paper` / `card` / `chart` / `links`。
未知键会被忽略（不会报错）。

---

## 11. 提示词（✅ prompt_section / 📋 target+slot）

```python
api.prompt(
    target="learning_path",      # chat.tina | chat.task | chat.tutor | learning_path
                                 # question_gen | quiz.grade | report | study_plan.*
    slot="output_format",        # identity | domain | tools | output_format | tail
    mode="append",               # append | prepend | replace_section(仅官方)
    text="额外输出 domain 字段，取值来自领域表",
)
```

约束：单插件单 target ≤ 2000 字符；同 target 内按 `plugin_id` 排序拼接（保证提示词缓存稳定）。

---

## 12. 页面（📋）

```python
api.page(
    id="wordbook", title="单词本", icon="book", group="main",
    layout="list",                      # list | table | detail | form | chart
    columns=[{"key": "word", "label": "单词"}, {"key": "wrong", "label": "错次"}],
    data=lambda ctx: [{"word": "vector", "wrong": 3}],
)
```

页面用主程序的组件渲染，视觉与原生一致。**不支持自带任意 UI**（那需要 `ui_bundle` + 审核）。

---

## 13. 上传源 / 解析器 / 资料入库（📋）

```python
api.upload_source(
    id="english_paper", title="英语卷子", accept=".pdf,.zip",
    fields=[{"key": "audio", "type": "file", "label": "听力音频", "required": False}],
    handler=handle_paper_upload,
)

api.parser(kind="english_paper", fn=parse_paper)
# fn(files, ctx) -> {"segments": [...], "questions": [...], "papers": [...]}
```

资料入库：

```python
doc_id = api.kb.import(source=path_or_bytes, kind="raw", name="xxx.pdf")
doc_id = api.kb.import(source=zip_bytes, kind="parsed_bundle",
                       meta={"bundle_id": "wd-ds-3e", "order_id": "..."})
```

`parsed_bundle` 结构：`manifest.json` + `segments.jsonl` + 可选 `toc.json` / `questions.jsonl` / `cover.png`。

---

## 14. 生命周期（✅ install/enable/disable/uninstall；📋 startup/shutdown）

```python
@api.on_install
def on_install(ctx):
    # 安装成功且插件加载完成之后；升级也是 install（用 ctx 区分）
    api.log.info("装好了 v%s，first_install=%s", ctx["version"], ctx["first_install"])

@api.on_enable
def on_enable(ctx): ...

@api.on_disable
def on_disable(ctx):
    # reload 之前执行：插件代码还在，适合把内存状态落盘
    (api.data_dir / "pending.json").write_text("{}", encoding="utf-8")

@api.on_uninstall
def on_uninstall(ctx):
    # **删除代码/数据之前**执行：data_dir 还在，适合写收尾标记/清外部资源
    api.log.info("卸载前 data_dir=%s", ctx["data_dir"])
```

**context（dict；宿主给每个钩子传独立副本，一个钩子改它不影响其它钩子）**

| 字段 | 说明 |
|---|---|
| `plugin_id` / `event` | 插件 id / 当前生命周期事件 |
| `name` / `version` / `official` / `trust` | 展示名、版本、是否内置、信任依据 |
| `plugin_dir` | 插件代码目录 |
| `data_dir` / `data_dir_exists` | 插件数据目录（卸载钩子执行时还在） |
| `state_file` / `state_exists` | 当前账号的 `api.state` 文件路径（未登录为 `None`；卸载前可备份） |
| `first_install` / `upgraded` / `source` | 仅 `install`：是否首次安装、是否升级、安装来源 |
| `enabled` | `enable`/`disable` 时为 `True`/`False` |

**执行时机（主程序保证，顺序是硬要求）**

| 事件 | 时机 |
|---|---|
| `install` | 安装成功 **且 reload 之后**（插件已加载，钩子才注册得上）；升级也会触发 |
| `enable` | reload 加载成功 **之后** |
| `disable` | **reload 之前**（插件代码还在） |
| `uninstall` | **删除代码/数据之前**（`data_dir` 还在）；钩子跑完**立即 detach**：插件从内存摘除、`api.close()`，之后再清数据/删代码 |

**执行规则**：单插件最多 16 个生命周期钩子；priority 小的先跑（同优先级按注册顺序）；
单钩子 **5s 超时**、整轮总预算 **10s**（超预算的剩余钩子标记 `skipped`）；异常隔离
（只进插件日志 + registry errors，不影响插件其它钩子、不影响启停/卸载主流程）。

**回执如实**：停用/卸载时钩子失败也会继续清理，但接口回执里的 `lifecycle` 会如实返回
（`ok=false` + 逐条 `results` + `errors`），不会谎报成功；**插件未加载时**
`lifecycle.skipped=true`、`ok=false`，message 会写「钩子未执行」——停用后再卸载属于
这种（钩子随代码生命周期，停用后代码不在内存里，`on_uninstall` 无法执行）。
钩子执行报告在 `PATCH /api/v1/system/plugins/{id}`、
`POST /api/v1/system/plugins/install`、`POST /api/v1/system/plugins/market/install`、
`DELETE /api/v1/system/plugins/{id}` 的响应 `lifecycle` 字段里。

**线程说明**：超时/卸载钩子线程宿主杀不掉；`uninstall` 钩子返回后宿主会 `api.close()`
并等最多 1s 让在途 handler 结束，然后才清数据。**不要在 uninstall 钩子里做异步收尾**
（超时后线程可能晚于清理继续跑，`api.*` 已拒绝写入，但直接写文件路径仍可能残留）。

> 📋 设计文档里的 `on_startup` / `on_shutdown`（进程启动/退出）**本轮没做**；
> 外部 OAuth 登录（`api.auth.external_login`）也仍未实现。生命周期目前只覆盖
> 安装/启用/停用/卸载四个动作。
> 📋 升级（`upgraded=true`）只跑新版本的 `install`，**旧版本的 `uninstall`/`disable`
> 不会执行**（代码目录被原子替换）；版本迁移逻辑请写在新版 `install` 钩子里，
> `data/` 与 `config.json` 原样保留。

---

## 15. 日志与排障（📋 api.log / ✅ reload 接口）

```python
api.log.info("处理了 %d 道题", n)
api.log.error("外部接口失败：%s", err)
```

- 日志进入插件环形缓冲，用户可在「插件详情页 → 日志」查看
- 接口：`GET /api/v1/system/plugins/{id}/logs?limit=200`
- 本地调试：把插件目录放到 `storage/plugins/<id>/`，调用 `POST /api/v1/system/plugins/reload`

---

## 16. 错误码

插件接口失败时返回：

```json
{ "error": { "code": "PLUGIN_TIMEOUT", "message": "…", "plugin_id": "english" } }
```

| 错误码 | 含义 | 客户端行为 |
|---|---|---|
| `PLUGIN_NOT_FOUND` | 未安装 | 提示安装 |
| `PLUGIN_DISABLED` | 已停用 | 提示启用 |
| `PLUGIN_BLOCKED_DEPENDENCY` | 依赖缺失/版本不符 | 展示缺失依赖 + 安装计划 |
| `PLUGIN_VERSION_MISMATCH` | api_version 不兼容 | 提示升级客户端 |
| `PLUGIN_PERMISSION_DENIED` | 未声明权限 | 提示重新安装并授权 |
| `PLUGIN_CONSENT_REQUIRED` | 未同意数据使用 | 拉起政策页 |
| `PLUGIN_ROUTE_UNAUTHORIZED` | route 未登录 | 跳登录页 |
| `PLUGIN_TIMEOUT` | 插件超时 | 该块隐藏，其余正常 |
| `PLUGIN_DATA_TOO_LARGE` | 数据超限 | 提示清理 |
| `PLUGIN_INTERNAL_ERROR` | 插件抛异常 | 该块隐藏 + 报告入口 |

---

## 17. 本地调试（照做就能跑）

1. 目录名**必须等于插件 id**：`storage/plugins/my_plugin/`
2. `plugin.json` 放根目录；`entry` 相对路径指向入口文件
3. 未签名的插件默认会被跳过。二选一：
   - 走安装接口（会记入信任台账）：`POST /api/v1/system/plugins/install`（multipart `file=@my_plugin.zip` 或 JSON `{"path": "..."}`）
   - 或在配置里开 `plugins.allow_unsigned: true`（仅本地调试）
4. 重载：`POST /api/v1/system/plugins/reload`
5. 看错误：`GET /api/v1/system/plugins` 里的 `errors` 字段（加载失败不会抛给你，只写这里）

**常见失败原因**：目录名 ≠ id、`PLUGIN["id"]` ≠ `plugin.json` 的 id、与内置插件重名、
`api_version` 不符、缺少 `plugin.json`、解压后超过大小上限、未签名且没开 `allow_unsigned`。

现成样例可直接抄：`backend/tests_plugins/hello/`、`backend/storage/plugins/demo-lab/`、
`backend/storage/plugins/english-ext/`。

---

## 18. 依赖：能用哪些库（📋 runtime 接口）

### 18.1 先查内置清单

客户端能用的库是**固定**的（安卓端无法在运行时安装新库）：

```
GET /api/v1/plugins/runtime
→ { "python": "3.11.9", "platform": "android",
    "native_extensions_allowed": false,
    "packages": [{ "name": "httpx", "version": "0.27.0", "native": false }, ...] }
```

也可以在 `docs/bundled-dependencies.md` 里查（随版本发布）。

### 18.2 自带依赖的规则

| 依赖类型 | 能否自带 | 说明 |
|---|---|---|
| 纯 Python 库 | ✅ | 放进插件目录，主程序加载时加入 `sys.path` |
| 原生扩展（`.pyd`/`.so`） | ❌ | 安卓 Chaquopy 不能运行时安装，装了也跑不起来 |
| 系统命令 / 子进程 | ❌ | 社区插件禁止 |

插件包里的第三方库必须**和 `requires` 声明一致**；带了未声明的库会被拒绝安装。

```json
"requires": ["httpx>=0.27", "jieba>=0.42"]
```

### 18.3 安全红线（会被扫描）

以下写法会被标记，轻则人工审核、重则拒绝：

- `eval` / `exec` / `compile` / 动态 `__import__`
- `subprocess` / `os.system` / `ctypes`
- 大段 base64 后解码执行
- 运行时下载代码再执行
- 访问未在 `network` 里声明的域名

---

## 19. 检查清单（提交前自查）

- [ ] `plugin.json` 的 `id` 与 `PLUGIN["id"]` 一致
- [ ] 声明了最小权限，没有多余权限
- [ ] 涉及用户数据 → 写了 `data_usage` 并调用 `api.consent.request`
- [ ] 公开 route 都登记在 `public_routes`，且不碰用户数据
- [ ] 事件 handler 幂等、不阻塞（重活放线程池/后台）
- [ ] 外部请求超时 + 失败降级
- [ ] 依赖写清版本区间
- [ ] 只用内置清单里的库（或自带纯 Python 库并在 `requires` 声明）
- [ ] 没有 eval/exec/subprocess 等危险调用
- [ ] 本地跑过 reload，日志无异常
