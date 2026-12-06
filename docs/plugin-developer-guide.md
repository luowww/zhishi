# 知拾插件开发指南

> 面向插件开发者。设计背景见 [plugin-extension-design.md](./plugin-extension-design.md)。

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

    @api.route("/ping")
    def ping():
        return {"ok": True}
```

装到 `storage/plugins/my-plugin/`（或走安装接口），重载后 Tina 就能用 `my_plugin_hello` 工具。

---

## 2. manifest 字段

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | ✅ | 唯一标识，只能小写字母/数字/`-`/`_`，与 `PLUGIN["id"]` 一致 |
| `name` | ✅ | 显示名 |
| `version` | ✅ | 语义化版本 |
| `api_version` | ✅ | 当前固定 `"1"` |
| `entry` | ✅ | 入口文件（相对路径） |
| `description` | | 一句话 |
| `author` / `homepage` | | 展示用 |
| `official` | | 官方插件标记（由我们签发，开发者不要自己填） |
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

## 3. 数据 API

三种作用域，别混用：

| API | 隔离级别 | 是否上云 | 用途 |
|---|---|---|---|
| `api.data` | 用户 + 插件 | ✅ 同步到云端 | 单词本、错题、设置 |
| `api.state` | 设备 + 用户 | ❌ | 外部 token、设备注册状态 |
| `api.data_dir` | 用户 + 插件（文件） | ❌ | 音频、图片、大文件 |

```python
api.data.set("words", "hello", {"meaning": "你好", "wrong": 2})
api.data.get("words", "hello")            # -> dict | None
api.data.list("words", limit=100)          # -> [{id, value}, ...]
api.data.delete("words", "hello")

api.state.set("auth", {"token": "xxx", "expires_at": "..."})
api.state.get("auth")

path = api.data_dir / "audio" / "u1.mp3"   # 自动创建
```

**限制**：单条 payload ≤ 64KB，单插件同步总量 ≤ 50MB。
**冲突**：多端同时改同一条 → 服务端时间戳后写覆盖（LWW）。

---

## 4. 路由

```python
api.route("/dict", lookup, methods=("GET",))          # 默认 auth="session"
api.route("/ping", ping, auth="public")               # 公开（需登记 public_routes）
```

- 路径最终是 `/api/v1/plugins/<插件id>/<path>`
- `auth="session"`：未登录返回 401
- `auth="public"`：**禁止访问用户数据**，限流 60 次/分钟
- handler 就是普通函数，可以直接用 `Depends(get_db)` 等 FastAPI 依赖

**关于数据库**：只有官方插件可以用 `Depends(get_db)`。社区插件**拿不到主库连接**，
只能用 `api.data` / `api.kb.read` 这类受限接口（隔离在子进程里运行）。

---

## 5. Agent 工具

```python
@api.tool
def lookup_word(word: str) -> str:
    """查一个英文单词的中文释义。"""   # 文档字符串会作为工具描述
    return "..."
```

工具名规则：`<plugin_id>_<函数名>`（`-` 换成 `_`）。Tina 会在需要时调用它。

---

## 6. 事件

两种投递方式，**都不在 HTTP 请求线程里**：

| 事件 | 投递 | 能改写数据 | 时机 |
|---|---|---|---|
| `question.generated` | 后台任务内联 | ✅ | 题目**入库前** |
| `paper.parsed` | 后台任务内联 | ✅ | 卷子**入库前** |
| `document.uploaded` | 线程池 | ❌ | 上传落盘后 |
| `document.parsed` | 线程池 | ❌ | 解析完成 |
| `learning_path.generated` | 线程池 | ❌ | 目录生成完 |
| `answer.graded` | 线程池 | ❌ | 单题判分后 |
| `quiz.completed` | 线程池 | ❌ | 整场结束 |
| `study_plan.completed` | 线程池 | ❌ | 学完一章 |
| `plugin.installed` / `plugin.enabled` | 线程池 | ❌ | 装好/启用（用于回填历史数据） |
| `plugin.startup` / `plugin.shutdown` | 生命周期 | ❌ | 启动 / 退出 |

```python
@api.on("question.generated")
def enrich(question):
    question["extensions"] = {"audio": {"text": "...", "lang": "en"}}
    return question        # 返回 dict 表示改写；返回 None 表示不改

@api.on("answer.graded")
def report(payload):
    payload["question_id"], payload["status"], payload["spent_seconds"]
```

**预算**：入库前改写 10s（超时用原始数据）；纯通知 30–60s；启动 10s；关闭 3s。
事件可能重复投递，写外部系统要自己做幂等。

---

## 7. 权限

在 `plugin.json` 声明，未声明就调用会被拒绝：

| 权限 | 允许做什么 |
|---|---|
| `plugin_data` | `api.data` / `api.state` / `api.data_dir` |
| `kb:read` | 读资料、分段 |
| `kb:write` | `api.kb.import`（仅官方） |
| `network` | `ctx.http` / 外部登录 |
| `upload_source` | 注册上传入口（官方） |
| `parser` | 接管解析（官方） |
| `ui_bundle` | 前端插件包（仅审核通过） |

社区插件默认没有 `network` / `parser` / `upload_source` / `ui_bundle`。

---

## 8. 依赖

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

## 9. 数据使用声明（涉及用户数据必须写）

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

## 10. 扩展数据（往题目/资料上挂东西）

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

前端支持的渲染键：`audio` / `words` / `dict` / `paper` / `card` / `chart` / `links`。
未知键会被忽略（不会报错）。

---

## 11. 提示词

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

## 12. 页面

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

## 13. 上传源 / 解析器（官方）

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

## 14. 生命周期与外部账号

```python
@api.on_startup
async def boot(ctx):
    token = await ctx.http.post("https://ext.example.com/register", json={...})
    api.state.set("auth", {"token": token["token"]}, sync=False)

@api.on_shutdown
async def bye(ctx): ...

# 需要用户在外部服务登录（OAuth）时
result = api.auth.external_login(url="https://ext.example.com/oauth", redirect_scheme="zhishi-plugin")
# result: {"status": "ok", "code": "...", "state": "..."}
```

启动钩子超时 10s，失败只记日志、不阻塞启动。

---

## 15. 日志与排障

```python
api.log.info("处理了 %d 道题", n)
api.log.error("外部接口失败：%s", err)
```

- 日志进入插件环形缓冲，用户可在「插件详情页 → 日志」查看
- 接口：`GET /api/v1/plugins/{id}/logs?limit=200`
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

## 17. 依赖：能用哪些库

### 17.1 先查内置清单

客户端能用的库是**固定**的（安卓端无法在运行时安装新库）：

```
GET /api/v1/plugins/runtime
→ { "python": "3.11.9", "platform": "android",
    "native_extensions_allowed": false,
    "packages": [{ "name": "httpx", "version": "0.27.0", "native": false }, ...] }
```

也可以在 `docs/bundled-dependencies.md` 里查（随版本发布）。

### 17.2 自带依赖的规则

| 依赖类型 | 能否自带 | 说明 |
|---|---|---|
| 纯 Python 库 | ✅ | 放进插件目录，主程序加载时加入 `sys.path` |
| 原生扩展（`.pyd`/`.so`） | ❌ | 安卓 Chaquopy 不能运行时安装，装了也跑不起来 |
| 系统命令 / 子进程 | ❌ | 社区插件禁止 |

插件包里的第三方库必须**和 `requires` 声明一致**；带了未声明的库会被拒绝安装。

```json
"requires": ["httpx>=0.27", "jieba>=0.42"]
```

### 17.3 安全红线（会被扫描）

以下写法会被标记，轻则人工审核、重则拒绝：

- `eval` / `exec` / `compile` / 动态 `__import__`
- `subprocess` / `os.system` / `ctypes`
- 大段 base64 后解码执行
- 运行时下载代码再执行
- 访问未在 `network` 里声明的域名

---

## 18. 检查清单（提交前自查）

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
