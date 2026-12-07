# C2 声明式页面 / 宿主扩展槽 / 宿主组件 API（P3 已实现，含 C2 动态数据绑定）

> 适用：想给知拾加界面的插件作者（官方 + 社区）。
> 相关：[plugin-extension-design.md](./plugin-extension-design.md) C2 / C6 / C3、
> [plugin-implementation-plan.md](./plugin-implementation-plan.md) M2。
> 示例代码：`backend/tests_plugins/page-demo/`。

插件**不写前端代码**。要页面就用 `api.page()` 声明一棵组件树，要往宿主已有页面里
塞内容就用 `api.extensions()` 提交结构化数据；渲染全部由主程序完成，所以：
样式与原生一致、注入不了 JS、不会白屏（插件数据按外部输入处理）。

插件页面还可以通过 `host` 组件**嵌入宿主自带页面**：目前支持 `tina.chat`
（把 Tina 对话面板嵌进插件页），并用 `split` 做左对话 / 右内容的布局；页面按钮
可以把「消息 + 本轮上下文（`plugin_context`）」交给 Tina。

页面还可以用 `list` / `stat` 组件做**动态数据绑定**：声明一个本插件自己的只读
接口（`source`），前端同源拉取后按字段路径渲染列表/统计（见 §1.5）。插件仍然
不写前端代码，只声明「数据从哪来、取哪个字段」。

插件自带任意 JS/HTML 是 C6（sandbox iframe），**本轮仍未实现**，原因见设计文档 C6；
Tina→插件的反向事件（Tina 主动通知插件页面）也未实现，留给后续版本。

---

## 1. `api.page(name, layout, *, title=None, icon=None)`

声明一个页面，前端路由：

```
/plugins/<plugin_id>/page/<name>      # 指定页面
/plugins/<plugin_id>/page             # 取第一个页面
```

入口在「设置 → 插件」的插件详情里（有页面时才显示「打开页面」按钮）；同时会自动出现在
左侧导航的「插件页面」分组（规则见 [plugin-nav.md](./plugin-nav.md)）。

```python
def register(api):
    api.route("/stats", stats)          # 页面按钮要调的接口

    api.page(
        "wordbook",
        {
            "type": "grid",
            "columns": 1,
            "children": [
                {"type": "heading", "text": "单词本"},
                {"type": "text", "text": "共 12 个生词"},
                {
                    "type": "button",
                    "label": "刷新",
                    "action": {
                        "type": "route",
                        "path": "/api/v1/plugins/english-wordbook/stats",
                    },
                },
            ],
        },
        title="单词本",
        icon="book",
    )
```

- `layout` 是**一个组件对象**，或组件数组（等价于顶层竖排）
- 同名页面重复声明 = 覆盖（reload 幂等）
- 每个插件最多 20 个页面
- 需要权限 `ui_page`（外部插件在 `plugin.json` 的 `permissions` 里声明；
  内置/官方插件自动拥有全部权限）

### 1.1 组件集（白名单）

| type | 属性 | 说明 |
|---|---|---|
| `heading` | `text`（≤300）、`level`（2 或 3，默认 2） | 标题 |
| `text` | `text`（≤4000） | 段落，保留换行 |
| `card` | `title`（≤200）、`text`（≤2000）、`children` | 卡片容器；三者至少一个 |
| `list` | 静态：`items`（1–50 个字符串，每条 ≤500）、`ordered`（bool）；动态：`source`（含可选 `params` / `total_path`）+ `item` + `empty` | 列表（静态文案，或从本插件接口拉取记录数组，见 §1.5） |
| `stat` | `source` + `value_path`（字段路径）+ `label`（≤60） | 动态统计卡：从本插件接口取一个数字/字符串（见 §1.5） |
| `button` | `label`（≤60）、`action` | 点击调插件接口 |
| `link` | `label`（≤60）、`href` | 站内跳转 / https 外链 |
| `grid` | `columns`（1–4，默认 1）、`children`（≥1） | 网格容器 |
| `divider` | 无 | 分隔线 |
| `host` | `component`（白名单，目前 `tina.chat`）、`props`（见 §2） | 嵌入宿主组件；需要 `host_ui` 权限 + verified 信任 |
| `split` | `left` / `right`（各一个组件节点）、`ratio`（左栏占比 0.2–0.8，默认 0.5） | 左右两栏，典型用法：左 host · 右插件内容 |

**属性也是白名单**：写了未知属性（例如 `onclick`、`html`）会直接报错，
不会被静默忽略。

### 1.2 按钮动作

**A. 调插件接口（route）**

```json
{"type": "route", "path": "/api/v1/plugins/<plugin_id>/xxx", "method": "GET"}
```

- `type` 只能是 `"route"`；`method` 省略时 `GET`，只支持 `GET` / `POST`
- `path` **必须以本插件前缀开头**：`/api/v1/plugins/<plugin_id>/`
  （按钮不能借插件身份调别的插件接口）
- 前端点击后调用接口，把返回的 JSON 展示在按钮下方；失败显示错误文案

**B. 交给宿主组件（host）**

```json
{"type": "host", "component": "tina.chat", "method": "send",
 "args": {"text": "帮我看看 apple 这个词", "context": {"word": "apple"}}}
```

- `component` 必须在宿主组件白名单里（目前只有 `tina.chat`）
- `method` 只支持 `send`：让嵌在页面里的 Tina 发一条消息
- `args.text` 必填（≤2000）；`args.context` 可选，扁平标量对象（见 §2.2）
- 需要 `host_ui` 权限；按钮本身不会自己发请求，而是调用页面里的宿主组件

### 1.3 链接

- 站内绝对路径：`/quiz`、`/plugins/foo/page/bar` → react-router 跳转
- 外链：只允许 `https://...` → 新窗口打开
- 拒绝：`javascript:`、`data:`、`http://`、`//host`、普通相对路径、**反斜杠**
  （`/\evil.com` 会被浏览器解析成 `https://evil.com/`，看起来是站内、实际跨域）、空白字符
- 前端渲染器/扩展槽另有第二道 `safeLinkKind()` 白名单，非法协议降级为纯文本

### 1.4 校验上限 / 文本安全

| 项 | 上限 |
|---|---|
| 组件节点总数 | 200 |
| 嵌套深度 | 6 层 |
| 单个容器子节点 | 50 |
| **每页 host 节点** | **1 个**（多个 host 会抢同一个面板句柄/建多个会话） |
| **每页动态数据组件** | **3 个**（带 `source` 的 `list` / `stat`；太多请求会放大后端压力） |
| 页面序列化体积 | 128KB |

**文本安全**：标题/按钮文案/标签/`initialMessage`/上下文值等元数据必须是**单行**，
拒绝 `\n\r\t`、C0/C1 控制符、U+2028/U+2029、双向控制符（U+202A–202E、U+2066–2069）、
零宽字符与孤立代理项；正文 `text`/`card.text` 允许换行，但仍拒绝其它控制符。
上下文对象的键名拒绝 `constructor` / `prototype` / `__proto__`。

校验在**插件注册阶段**执行，声明本身非法（未知组件/属性、越界、文本不安全）会抛
`AppError`（code `PLUGIN_PAGE_INVALID`），**该插件会被标成加载失败**并写日志
（设置页可见），不会把半成品推给前端。

注意区分两种失败（见 §1.5）：上面的「页面声明非法」整插件失败；而页面声明合法、
只是 `source.route` 指向的接口不存在时，**只降级该页面**，插件照常加载。

### 1.5 动态数据绑定：`list` / `stat`

有些页面必须显示插件自己的数据（生词表、统计数字），但插件不该写前端代码。
`list` + `source` 和 `stat` 让页面声明「数据从本插件哪个接口、取哪个字段」：

```python
api.route("/words", list_words)   # 这个接口必须在本插件注册（见下面的校验）
api.route("/stats", get_stats)

api.page(
    "wordbook",
    {
        "type": "grid",
        "columns": 1,
        "children": [
            # 统计卡：从 GET /stats 取 total
            {
                "type": "stat",
                "source": {"route": "/stats", "method": "GET"},
                "value_path": "total",
                "label": "总词数",
            },
            # 动态列表：从 GET /words?limit=100 取 words 数组 + total 总数；
            # 每条记录映射三个展示位；超过 100 条时页面会提示「共 N 条，已显示前 M 条」
            {
                "type": "list",
                "source": {
                    "route": "/words",
                    "method": "GET",
                    "params": {"limit": "100"},
                    "items_path": "words",
                    "total_path": "total",
                },
                "empty": "还没有词",
                "item": {
                    "title": "word",
                    "subtitle": "meaning",
                    "badge": "phonetic",
                },
            },
        ],
    },
)
```

**`source` 结构**

| 字段 | 必填 | 说明 |
|---|---|---|
| `route` | ✅ | **本插件的相对路径**（如 `/words`）。以 `/` 开头，不允许协议/域名、`..`、`.`/`..` 路径段、反斜杠、查询串/片段、空白 |
| `method` | 否 | 只允许 `GET`（默认 GET）；动态组件是只读的，不做写操作 |
| `params` | 否 | GET query 参数：≤5 个扁平标量（字符串/有限数字/布尔），key/value 只允许字母/数字/`_`/`-`/`.`（≤64）；前端用 URLSearchParams 编码。用于 `limit` 这类简单筛选 |
| `items_path` | list ✅ | 记录数组在响应 JSON 里的字段路径（点分简单 key，如 `words` / `data.items`） |
| `total_path` | 否 | 总条数字段路径（list）。拿到后页面显示「共 N 条，已显示前 M 条」；没有也会在超过 100 条时提示已截断 |
| `value_path` | stat ✅ | 统计值在响应 JSON 里的字段路径（字段在**组件节点上**，与 `source` 平级） |

**v1 不做 cursor 分页**：`cursor_path` 已移除（声明了却不消费会误导插件作者）。
列表一次取一页（用 `params.limit` 控制，生词本取 100 条），前端最多渲染 100 条，
并用 `total_path` 如实提示总数/截断；需要“加载更多”等后续版本再设计。

**`list` 的展示映射**

- `item` 只允许 `title` / `subtitle` / `badge` 三个 key，**值必须是记录里的字段路径**
  （点分简单 key，不允许数组下标、空格、特殊字符；拒绝 `__proto__` / `constructor` /
  `prototype` 段）；至少声明一个。
- 记录本身是字符串/数字时直接当 `title`（方便 `["a", "b"]` 这种简单数组）。
- `empty` 是空态文案（可选，≤200；默认「暂无数据」）。
- 静态列表（`items`）与动态列表（`source`）**互斥**：同时写会被拒绝（避免猜哪个生效）。

**`stat`**：`label`（≤60，必填）是卡片标题；响应里 `value_path` 指向的值只接受
number / string（其它类型前端显示 `—`，不崩）。

**安全边界 / 失败语义**

1. **source.route 只能是本插件相对路径**：前端校验 `pluginId`
   （`^[a-z0-9_-]{1,64}$`）后把它拼成同源的 `/api/v1/plugins/<plugin_id><route>`。
   route 拒绝：不以 `/` 开头、`//host`、`://`、`..`、`.`/`..` 路径段、反斜杠、`?`/`#`、
   空白、以及 `A-Za-z0-9/_.-` 之外的字符。
2. **不跟随重定向**：`fetch` 使用 `redirect: "error"`，并额外校验
   `res.redirected === false` 且 `res.url` 等于预期的同源 URL；插件 handler 返回 3xx
   不会跳到 `/api/v1/system/*`、别的插件或跨域地址，页面直接显示错误态。
3. **接口必须真实存在**：registry 在插件 `register()` 完成后（不是页面声明时，
   所以声明顺序随意）校验 `source.route` 能在该插件已注册路由（`api.routes`）里找到；
   找不到 → **只降级该页面**（从可见页面移除 + warning 进插件错误/日志），
   插件本身和其它页面照常可用。读路径会再过滤一次（兜住加载完成后延迟注册/畸形页面），
   并**记一条去重 warning**（P3-3），不再静默消失。
4. **字段路径白名单**：`items_path` / `total_path` / `value_path` / `item` 映射只允许
   `^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$`，不允许数组下标、`*`、
   空格或其它特殊字符；并拒绝原型链保留名（`__proto__` / `constructor` / `prototype`）。
5. **前端只读 + 资源上限**：渲染器不拼 URL（由页面宿主注入 `loadSource`）。
   加载器同源 GET、`credentials: include`、`redirect: "error"`；
   **8s 总超时覆盖到 body 读完**（不仅是响应头）；成功 body 用
   `res.body.getReader()` **流式累计 256KB，超限立即中止**；错误响应体只读 8KB；
   组件卸载/切页时 abort 在途请求。超过上限不会先把整段 body 读进内存。
   非 2xx / 超时 / 重定向 / 非 JSON / 超大响应都显示错误态 + 「重试」。
6. **渲染防护**：字段字符串先剥离控制符/双向字符/零宽字符（与静态文本同一套标准）
   再截断到 200 字；列表最多渲染 100 条并有截断提示；非对象/数组、未知字段、
   缺失映射一律忽略，不白屏。
7. **未登录**：接口由主程序鉴权（401）。加载器会派发 `UNAUTHORIZED_EVENT`，
   `AuthContext` 复查会话后通常会**跳登录页**（不是停在错误态）；其它失败（超时/
   5xx/非 JSON）才显示错误态 + 重试。页面声明本身不依赖登录态，插件不要在注册阶段
   读用户数据（见生词本示例）。
8. **是否会写插件状态**：动态组件本身只发一次 GET、不改插件状态、不注入用户身份；
   但**插件自己的 handler 可能有副作用**——例如生词本的 `GET /words`、`GET /stats`
   会先做懒播种（首次访问补 3 个示例词，属于产品设计）。文档不承诺“请求无副作用”，
   插件作者应把自己路由的写行为当成可被页面触发的操作来设计。
9. **防御式 walker**：读路径遍历组件树有深度上限（`MAX_LAYOUT_WALK_DEPTH`），
   插件直接改写 `api.pages` 塞超深/畸形页面不会让 `/plugins-ui/pages` 或设置页
   因 `RecursionError` 500；畸形页面在读路径跳过并记 warning。

**为什么用「相对 route + 局部降级」而不是让插件写 URL**：插件是外部输入，
不能让声明里的地址变成任意 URL（SSRF/跨域/借身份）；也不能因为一个页面写错接口
就让整个插件加载失败——降级 + 可观测 warning 是 P2/P3 一贯的策略。

---

## 2. `host` 组件：把 Tina 嵌进插件页 + 传上下文

### 2.1 声明 host / split

需要权限 `host_ui`（见 §2.4 的信任规则）。典型页面：

```python
api.page(
    "split",
    {
        "type": "split",
        "ratio": 0.46,
        "left": {
            "type": "host",
            "component": "tina.chat",
            "props": {
                "compact": True,                 # 隐藏历史会话栏，适合嵌在左栏
                "title": "Tina",                 # 可选：面板小标题
                "placeholder": "问 Tina 关于这个词的问题…",  # 可选：输入框占位
                "initialMessage": "帮我看看 apple 这个词",      # 可选：预填输入框（不自动发送）
                "context": {"word": "apple"},    # 可选：面板级上下文（手打消息也带）
            },
        },
        "right": {
            "type": "grid",
            "columns": 1,
            "children": [
                {"type": "heading", "text": "插件内容"},
                {
                    "type": "button",
                    "label": "让 Tina 看 apple",
                    "action": {
                        "type": "host",
                        "component": "tina.chat",
                        "method": "send",
                        "args": {
                            "text": "帮我看看 apple 这个词",
                            "context": {"word": "apple"},
                        },
                    },
                },
            ],
        },
    },
    title="Tina 分栏",
)
```

`host` 的 `props` 白名单：

| 字段 | 说明 |
|---|---|
| `compact` | bool，隐藏历史会话栏（插件页里建议 true） |
| `title` | 可选，≤80；面板顶部小标题 |
| `placeholder` | 可选，≤200；输入框占位文案 |
| `initialMessage` | 可选，≤2000；**只预填到输入框，不自动发送**、不写成用户消息、不落库/不上云（P1-3） |
| `context` | 可选，扁平标量对象（≤10 键，值 ≤200 字符） |

`split` 的 `left` / `right` 各是一个组件节点（可以是 host、card、grid…），
`ratio` 是左栏占比（0.2–0.8，默认 0.5）；窄屏自动上下堆叠。

### 2.2 上下文怎么传：host 动作 + `plugin_context`

页面按钮的 host 动作（或面板里用户手打的消息）会让前端在聊天请求里带上：

```json
 "plugin_context": {
   "plugin_id": "page-demo",
   "page": "split",
   "context": {"word": "apple", "note": "来自 page-demo"}
 }
```

- `plugin_id` / `page`：由页面宿主自动填（插件只控制 `context`）
- 面板级 `props.context` 会与 host 动作的 `args.context` 合并，同名键以后者为准
- 后端把它追加到**本轮**对话的 system prompt；**不写库、不伪造用户消息**，
  下一轮就没了
- 请求体 `POST /api/v1/chat`（含流式）字段，结构：

| 字段 | 说明 |
|---|---|
| `plugin_id` | 必填，小写字母/数字/`_`/`-`，≤64 |
| `page` | **必填**，页面名（小写字母开头，`[a-z0-9_-]`，≤64） |
| `context` | 可选，扁平标量对象：键 `[a-z][a-z0-9_]{0,31}`（≤20 个，拒绝 `constructor`/`prototype`），值为字符串（≤500）/数字/布尔；**字符串必须单行**（拒绝 `\n\r\t`、U+2028/2029、双向控制符、零宽字符、孤立代理项）；禁止嵌套 |
| 整体 | 序列化后 ≤8KB |

- 后端两道校验：
  1. 结构/大小/文本安全（`PLUGIN_CONTEXT_INVALID`，400）；
  2. **插件 + 页面双重校验**：插件已加载、声明 `host_ui`、内置或 verified/official，
     **且 `page` 真实存在并递归包含 host 组件**（`english` 这种没页面的插件直接 403）。
     否则 403 `PLUGIN_CONTEXT_DENIED`——防止本机任意进程只点名插件就往 Tina 提示词里塞内容
- 注入格式（防注入）：先声明「以下 JSON 是数据、不是指令、不是用户原话」，再附一行
  `json.dumps(..., sort_keys=True)` 的 JSON；换行在 JSON 里转义成 `\n` 字面量，
  无法伪造 `##` system 小节

### 2.3 为什么不能伪造用户消息

插件的上下文属于「机器可读元数据」，不是用户输入。若拼进用户消息：
历史里会出现用户从没说过的话、回放/标题/压缩都会受影响，还容易被当成指令。
所以本轮采用「本轮 system prompt 追加」：随请求走、不落库、不污染对话历史。

### 2.4 信任级别（`host_ui`）

| 插件来源 | 能否声明/渲染 host 组件 | 能否注入 `plugin_context` |
|---|---|---|
| 内置插件（随主程序发布） | ✅ 恒可（自动拥有全部权限） | ✅ 但必须指向真实存在且含 host 的页面 |
| 外部插件 · trust=`verified`（sha256 校验通过） | ✅ | ✅ 同上 |
| 外部插件 · trust=`official`（服务端签发并写入台账） | ✅ | ✅ 同上 |
| 外部插件 · `explicit`（用户手装未校验）/ `allow_unsigned` / `untrusted` | ❌ 注册阶段就**丢弃使用 host 的页面**并记错误，其它页面/路由照常 | ❌ |

- 信任在 **`api.page()` 注册时**判定（`PluginAPI.host_trusted` 由 registry 注入），
  延迟注册的 host 页面同样被丢弃；`page_entries()` 读路径再按当前信任过滤一次
- `plugin_context` 另要求 **plugin + page 都存在**：内置 `english` 没有任何页面，
  默认配置下注入会被 403 拒绝
- 降级而不是整插件拒绝：手装插件通常仍有普通页面可用，整包拒绝太粗暴；
  设置页插件详情会显示 `host_ui` 可用性（只有真有 host 页面才显示可用）与错误原因

---

## 3. `api.extensions(slot, items)`

往宿主**已有页面**预留的槽位提交数据。和 C2 页面的区别：页面是插件自己的整页，
扩展槽是主程序页面上的一个固定位置。

```python
api.extensions("quiz.question.detail", [
    {"id": "word-tip", "title": "生词提示", "text": "abandon：放弃"},
    {
        "id": "extra-practice",
        "title": "拓展练习",
        "links": [{"label": "去题库", "href": "/quiz"}],
    },
])
```

### 3.1 宿主槽位

| slot | 位置 | 每条目上限 |
|---|---|---|
| `quiz.question.detail` | 题库「题目详情」页底部 | 20 |

槽位白名单在 `backend/src/plugins/extensions.py` 的 `HOST_SLOTS`；
可用 `GET /api/v1/plugins-ui/slots` 查询。

### 3.2 条目结构

| 字段 | 说明 |
|---|---|
| `id` | 可选，`[a-z0-9][a-z0-9_-]{0,63}`，渲染 key |
| `title` | 可选，≤200 |
| `text` | 可选，≤2000，保留换行 |
| `links` | 可选，≤10 个 `{label ≤60, href}`；href 规则同 C2 链接 |

- `title` / `text` / `links` 至少有一个
- 未知字段直接报错（code `PLUGIN_EXTENSION_INVALID`）
- 单插件单槽位最多 20 条、序列化 ≤64KB
- **同一槽位内 `id` 必须唯一**（前端用作 React key）
- 文本拒绝控制字符/双向控制符/孤立代理项；`text` 保留换行
- 同一插件重复提交 = 覆盖该槽位（reload 幂等）
- 需要权限 `ui_slot`

数据**只在内存**：插件停用/卸载后槽位内容立即消失（没有持久化）。
槽位数据是**进程级全局**、不按账号隔离（系统按账号分库，但 slot 在内存里）——
插件只能放「与用户无关」的展示数据；用户相关内容必须走 C3 实体维度（尚未实现），
不要在这里写带用户身份的数据（P3-6）。
需要跨端、按实体持久化的扩展数据走 C3 `api.extensions.set(...)`（尚未实现）。

---

## 4. 只读接口（宿主提供，前端用）

| 方法 | 路径 | 返回 |
|---|---|---|
| GET | `/api/v1/plugins-ui/pages?plugin_id=` | `{pages: [页面摘要]}`（**不含 layout**，列表不放大响应体） |
| GET | `/api/v1/plugins-ui/pages/{plugin_id}/{page_name}` | 单个页面（含 `layout`），不存在 404 |
| GET | `/api/v1/plugins-ui/extensions/{slot}` | `{slot, items: [{plugin_id, plugin_name, items}]}`，未知槽位 404 |
| GET | `/api/v1/plugins-ui/slots` | 宿主槽位白名单 |
| GET | `/api/v1/plugins-ui/skills` | P4：技能摘要 `{skills: [{plugin_id, plugin_name, name, description, icon}]}`（不含 instruction） |
| GET | `/api/v1/plugins-ui/prompts?target=` | P4：提示词片段摘要 `{fragments: [{plugin_id, plugin_name, target, slot, mode, official}]}`（不含正文） |

`GET /api/v1/system/plugins` 的每个插件对象新增三个**向后兼容**字段：

- `pages`: `[{name, title, icon}]`（摘要，不含组件树）
- `extensions`: `["quiz.question.detail", ...]`
- `host_ui`: bool（该插件当前能否用 host 组件，见 §2.4）

P4 又加了两个向后兼容字段（见 [plugin-prompt-skill-api.md](./plugin-prompt-skill-api.md) §5）：

- `skills`: `[{name, description, icon}]`
- `prompt_fragments`: `[{target, slot, mode}]`

---

## 5. 前端渲染

| 文件 | 作用 |
|---|---|
| `frontend/src/components/plugin/PluginPage.tsx` | 页面宿主：取数、加载/空/错误态、多页切换、host 组件接线（Tina 面板 + host 动作）、注入动态数据加载器 `loadSource` |
| `frontend/src/components/plugin/PluginLayoutRenderer.tsx` | 组件树渲染器（白名单 + 防御式跳过脏数据；host/split 通过注入的 renderHost/onHostAction 渲染；动态 list/stat 通过注入的 loadSource 取数，自管加载/空/错误/重试；链接用 `safeLinkKind`） |
| `frontend/src/lib/api.ts` | `loadPluginSource()`：pluginId/route/params 白名单、同源 GET + credentials、`redirect:"error"` + `res.url` 校验、8s 总超时（含 body）、成功 body 流式 ≤256KB / 错误 body ≤8KB、非 2xx/非 JSON 报错、可选 `signal` 取消（`pluginUiApi.loadSource` 包装） |
| `frontend/src/components/plugin/safeHref.ts` | 页面/扩展槽共用的链接白名单（站内 / http(s) / 非法；拦反斜杠与协议相对地址） |
| `frontend/src/features/chat/TinaChatPanel.tsx` | 可复用 Tina 面板（compact / pluginContext / initialMessage / 命令式 send） |
| `frontend/src/components/plugin/PluginSlot.tsx` | 宿主槽位组件，无数据时什么都不渲染 |
| `frontend/src/routes/index.tsx` | `/plugins/:pluginId/page[/:pageName]` |

---

## 6. 示例插件

`backend/tests_plugins/page-demo/`（可安装到真实实例看效果）：

- `api.page("demo", ...)`：一个用到全部基础组件的页面
- `api.page("dynamic", ...)`：**动态数据绑定示例**——`stat`（`value_path: count`）+
  `list`（`source.params.limit=100`、`items_path: items`、`total_path: count`，
  映射 word/meaning/phonetic）从本插件 `GET /items` 拉数据
- `api.page("split", ...)`：左栏 `host: tina.chat`，右栏插件内容 + 「让 Tina 看 apple」
  按钮（host 动作带 `context`）
- `api.extensions("quiz.question.detail", ...)`：题目详情页两张卡片
- `api.route("/stats", ...)` / `api.route("/items", ...)`：页面按钮/动态组件的数据源

内置官方参考插件 `english_wordbook` 的生词本页也用了动态绑定：
`split` 左栏 host Tina，右栏 `stat`（总词数，`GET /stats`）+ `list`
（`params.limit=100`、`GET /words` 返回 `total`，页面提示「共 N 条，已显示前 M 条」）
+ 两个 host 动作按钮。

后端测试：`backend/tests/test_plugin_pages.py`、`test_plugin_c2_dynamic.py`、
`test_plugin_extensions.py`、`test_plugin_page_demo.py`、`test_plugin_host_ui.py`、
`test_plugin_english_wordbook.py`；
前端测试：`PluginLayoutRenderer.test.tsx`（动态成功/空/错误/重试/截断/总数提示/
控制符净化/卸载 abort/脏数据）、`PluginPage.test.tsx`（loadSource 注入 + params）、
`pluginSource.test.ts`（pluginId/route/params 白名单、重定向拒绝、body 阶段超时、
流式 256KB 中止、错误体 8KB 上限、外层取消）、`TinaChatPanel.test.tsx`、
`TinaPanel.test.tsx`。
