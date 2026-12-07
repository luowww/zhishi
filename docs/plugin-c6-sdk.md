# C6 插件自定义 UI：sandbox iframe + postMessage SDK + 宿主 RPC（v2）

> 适用：需要在客户端里嵌入**自定义页面**（播放器、编辑器、可视化、波形、词级 diff 等
> C2 表达不了的交互）的内置 / 审核插件。
> 相关：[plugin-extension-design.md](./plugin-extension-design.md) §C6、
> [plugin-c2-page-api.md](./plugin-c2-page-api.md)（C2 声明式页面）。
> 示例代码：`backend/tests_plugins/c6-demo/`（最小 iframe）、
> `backend/tests_plugins/game-demo/`（用 SDK 存最高分的 2048）。
>
> **状态（2026-12）：v2 已实现（含对抗性审查后的加固）。** 与 v1 的差异：iframe 内
> 新增 **C6 SDK**（`window.zhishi`），可以**受控地调用自己插件已注册的接口**（宿主
> RPC），并在 token 过期时向宿主请求刷新。宿主能力限定为 `call` / `toast` /
> `openRoute`；C2 仍然是默认选择。
>
> 加固点（2026-12 第二轮）：RPC token 绑定本地登录会话 + 进程账号（登出/换号即
> 失效）；宿主只在**预期的首次 iframe load** 注入 token，`c6.token` 刷新要求一次性
> nonce；RPC 请求体流式限额读、深嵌套 JSON 拒绝；限流前移并对坏 token/坏 route
> 计数、sid 服务端生成并按会话归属复用；同步 handler 走独立有界线程池；静态端点
> 先验路径/token 再判插件门；`openRoute` 做 URL 归一化校验。详见 §10 残余风险。

---

## 1. 它是什么（和 C2 的边界）

| | C2 声明式页面 | C6 自定义界面 |
|---|---|---|
| 插件给什么 | 组件树（数据） | 自己的 HTML/JS/CSS 文件（bundle） |
| 谁渲染 | 主程序渲染器（样式与原生一致） | 插件自己的 JS，跑在 **sandbox iframe** |
| 能注入 JS 吗 | 不能 | 能，但被 sandbox 关在 opaque origin 里 |
| 能访问宿主 cookie / DOM | 不能 | **不能**（无 `allow-same-origin`） |
| 能调用插件自己的后端接口 | 渲染器代发（C2 list/stat/form） | **能**，走 `zhishi.call()` → 宿主 RPC |
| 适合 | 列表/卡片/表单/按钮调用接口 | 播放器、编辑器、复杂可视化、游戏 |

**默认应该用 C2**：它更安全、样式统一、不需要审核前端代码。只有 C2 表达不了的
交互才上 C6。

---

## 2. 插件作者：写一个 C6 页面

### 2.1 目录结构

```
my-plugin/
├── plugin.json          # permissions 里要声明 "ui_page" 和 "ui_c6"
├── main.py              # register(api) 里用 api.page() 声明 {"type": "c6"}
└── ui/                  # 任意名字的子目录；bundle 必须是子目录内的 .html
    ├── index.html       # 入口（必需），先 <script src=".../c6/sdk.js"></script>
    ├── app.js
    └── style.css
```

`plugin.json` 示例：

```json
{
  "id": "c6-demo",
  "name": "C6 自定义界面演示",
  "version": "0.1.0",
  "api_version": "1",
  "entry": "main.py",
  "permissions": ["ui_page", "ui_c6"]
}
```

> 要经 SDK 读写插件数据，再声明 `plugin_data`：
> `"permissions": ["ui_page", "ui_c6", "plugin_data"]`（见 `game-demo`）。

### 2.2 在 `register(api)` 里声明页面 + 注册接口

```python
def register(api):
    api.page(
        "demo",                                   # 页面名：/plugins/<id>/page/demo
        {
            "type": "c6",
            "bundle": "ui/index.html",            # 插件目录内相对路径，必须是 .html
            "title": "C6 演示",                    # 可选，≤80 字符、单行
            "height": 420,                        # 可选，120~2000，默认 480
        },
        title="C6 演示",
        icon="layout",
    )

    # iframe 里 zhishi.call("/score") 能调到的接口。
    # 只有本插件**已注册**的 (route, method) 才能被 RPC 命中；其它路径一律 404。
    def get_score():
        return {"ok": True, "best": 0}

    def post_score(body: dict):
        return {"ok": True, "best": int(body.get("score") or 0), "new_record": True}

    api.route("/score", get_score)                          # GET
    api.route("/score", post_score, methods=("POST",))      # POST
```

规则（**注册阶段**校验，非法直接让插件加载失败，不会半成品上线）：

- `bundle` 必须是**插件目录内子目录**里的 `.html` 相对路径（如 `ui/index.html`）；
  禁止根目录入口（`index.html`）：静态 token 的作用域是 bundle 所在目录，根目录
  入口会让 token 覆盖整个插件目录；拒绝：`..` / `.`、绝对路径、盘符、`\`、URL
  （`%` 编码）、大写、非 ASCII、空白、`?`/`#`、`data/` 等保留目录、**段尾 `.`/
  空格**（Windows 别名）、Windows 保留设备名；
- `height` 是 120~2000 的整数（前端仍会再夹一次）；
- 每页**最多 1 个** `c6` 组件；
- 需要 `ui_c6` 权限（`ui_page` 也要）；
- **只有内置插件、安装台账 `trust=verified`（sha256）或 `trust=official`
  （服务端签发）的外部插件**才能保留 C6 页面；`explicit` / `allow_unsigned` /
  `untrusted` 的插件页面在注册期被丢弃 + warning（插件其它能力照常可用）；
- bundle 文件必须存在；缺失/加载后被删都会在读路径把该页面过滤掉；
- RPC 只能命中本插件注册的路由：**没有**「调宿主任意接口」的入口。

### 2.3 必须遵守的 bundle 约定

1. bundle 跑在 `sandbox="allow-scripts"` 的 iframe 里，**没有** `allow-same-origin`：
   拿不到宿主的 cookie / localStorage / DOM / 路由；`event.origin` 是 `"null"`；
   不能打开弹窗、不能提交表单、不能跳转顶层页面。
2. 先加载 SDK：`<script src="/api/v1/plugins-ui/c6/sdk.js"></script>`（**绝对路径**，
   不带静态 token 路径段）。SDK 挂 `window.zhishi`，并自动完成 `c6.ready` 握手、
   高度上报、RPC token 管理与刷新。
3. **子资源用相对地址**（`./app.js`、`style.css`）：iframe 的 URL 形如
   `/api/v1/plugins-ui/c6/<plugin_id>/<static_token>/ui/index.html`，相对地址会继承
   `<static_token>` 路径段；写成 `/app.js` 会 404/403。子资源只允许 6 种类型：
   `html` / `js` / `css` / `svg` / `png` / `json`。
4. 主题：`zhishi.context` / `zhishi.theme` 由宿主注入（`theme.mode` 是
   `"light"` / `"dark"`），不会实时更新；主题变化时重新打开页面。
5. 外部资源（CDN 字体、图片、wasm、媒体）一律**不允许**：CSP 只允许
   `data:` 的图片/字体、同源静态文件和同源 RPC。需要图标就放进 bundle。
6. 需要数据时用 `zhishi.call()`；不要自己 `fetch` 其它宿主接口——CSP 的
   `connect-src` 只放行 `'self'`，而且宿主 RPC 端点只接受 RPC token。
7. 内容高度变化时调 `zhishi.resize(height)`（宿主夹到 120~2000）；SDK 自己也会在
   `c6.init` 后上报一次 `c6.ready`，5s 内没 ready 宿主显示「加载失败 + 重试」。
8. **不要导航 iframe 自身**（`location.href=...`、用户可点的外链、表单跳转等）：
   宿主只在**预期的首次 load** 注入 RPC token；init 之后 iframe 再发生 load 会被
   视为被劫持，直接显示错误并销毁 iframe。需要打开别的页面请用
   `zhishi.openRoute("/plugins/...")` 让**宿主**导航。
9. **postMessage 不是保密通道**：iframe 文档内的任意脚本都能监听到 `c6.init` 里的
   RPC token。token 的安全假设是"插件自己就有这个能力"，它只授权该插件自己的
   接口、且绑定会话/账号/短 TTL；不要把 token 外发（外发后第三方也能读 RPC）。

---

## 3. SDK API（`window.zhishi`）

### 3.1 能力总表

| API | 说明 |
|---|---|
| `zhishi.context` | 只读 `{pluginId, page}`（宿主注入；不包含用户身份/会话） |
| `zhishi.theme` | 只读 `{mode: "light" \| "dark"}` |
| `zhishi.call(route, opts?)` | 调本插件已注册接口，返回 `Promise<data>` |
| `zhishi.refreshToken()` | 向宿主请求新的 RPC token，返回 `Promise<string>` |
| `zhishi.toast(message)` | 让宿主弹一行提示（≤200 字符，控制符会被剥掉） |
| `zhishi.openRoute(path)` | 让宿主 SPA 跳到 `/plugins/...`（其它路径 / query / fragment 被忽略） |
| `zhishi.resize(height?)` | 上报内容高度（不传则读 `documentElement.scrollHeight`） |

`apiVersion` / `sdkVersion` 字段用于能力探测。

### 3.2 `call(route, opts)`

```js
// GET（无参 handler）
zhishi.call("/score").then(function (data) {
  bestEl.textContent = String(data.best);
});

// POST（body 必须是普通对象；handler 收到 dict）
zhishi.call("/score", { method: "POST", body: { score: 128 } })
  .then(function (data) {
    if (data.new_record) zhishi.toast("新纪录：" + data.best + " 分");
  })
  .catch(function (err) {
    // err.message 是宿主/插件给的可读错误；err.code / err.status 是稳定标识
  });
```

- `route`：**本插件内**的相对路径（以 `/` 开头，≤256 字符，不允许 `?`/`#`）；
- `method`：`GET`（默认）/ `POST` / `PUT` / `DELETE`，必须与注册的 methods 精确匹配；
- `body`：非 GET 时传**普通对象**（默认 `{}`）；GET 时忽略；
- 成功 resolve 成插件 handler 的返回值（`data` 字段）；
- handler 返回 `{ok:false,error}` 或抛异常时 reject 一个带可读 `message` 的
  `Error`；`err.code` / `err.status` 可用；常见宿主错误码：
  `PLUGIN_C6_TOKEN_INVALID` / `PLUGIN_C6_SESSION_INVALID` /
  `PLUGIN_C6_SESSION_CHANGED`（需重新打开页面/重新登录）、
  `PLUGIN_C6_RATE_LIMITED`（429，请节流）、`PLUGIN_C6_RPC_BUSY`（503，稍后重试）、
  `PLUGIN_C6_ROUTE_NOT_FOUND`；
- **自动刷新**：RPC 返回 401/403 时 SDK 会带**当前一次性 nonce**
  `postMessage(c6.token)` 让宿主重新 index，拿到新 token 后**只重试一次**；
  仍失败则 reject；
- SDK 用 `Content-Type: text/plain` 发简单请求（不触发 CORS 预检），`fetch` 失败
  / 超时给可读错误。

### 3.3 `toast` / `openRoute`

```js
zhishi.toast("已保存");                       // 宿主 toast（sonner）
zhishi.openRoute("/plugins/game-demo/page/guess"); // 只接受 /plugins/ 前缀
```

`openRoute` 只允许应用内 `/plugins/` 路径：宿主（和 SDK）都会先做 URL 归一化，
要求同源、pathname 以 `/plugins/` 开头、无 `..`/`%2e`/`%2f`/`%5c` 残留，并拒绝
query / fragment / 反斜杠 / 外链。**不要**用它做任意导航。

---

## 4. postMessage 协议（v2）

### 4.1 消息总表

| 方向 | `type` | 载荷 | 说明 |
|---|---|---|---|
| 宿主 → iframe | `c6.init` | `{apiVersion, token, nonce, theme:{mode}, context:{pluginId, page}}` | **仅预期的首次 iframe load** 发送一次；`token` 是 **RPC token**（只走 postMessage，不进 URL）；`nonce` 是一次性握手值 |
| iframe → 宿主 | `c6.ready` | `{height?, nonce?}` | 握手完成（SDK 自动发，回带 nonce） |
| iframe → 宿主 | `c6.resize` | `{height}` | 内容高度变化（SDK 自动/`zhishi.resize`） |
| iframe → 宿主 | `c6.toast` | `{message}` | 宿主弹提示；≤200 字符，控制符剥掉 |
| iframe → 宿主 | `c6.openRoute` | `{path}` | URL 归一化后 `/plugins/` 前缀才执行 |
| iframe → 宿主 | `c6.token` | `{nonce}` | SDK 带**当前 nonce** 请求新 RPC token |
| 宿主 → iframe | `c6.token` | `{token, nonce}` 或 `{error, nonce}` | 宿主重新 index 后的回复；**每次刷新都轮换 nonce** |

**v2 仍然不发送**用户身份 / 会话 cookie / 用户 token。RPC token 只用于调本插件
自己的接口。未知消息类型双向都直接忽略。

**nonce 绑定（P1-1）**：宿主只把带 nonce 的 `c6.init` 发给它预期的那一次 load；
`c6.token` 必须回传当前 nonce，宿主校验后**立即轮换**。被导航进来的第三方页面
既不会收到 init、也不知道 nonce，无法请求新 token。init 之后 iframe 再发生 load
会被宿主判定为劫持：显示错误并销毁 iframe（重试会重新 index、换新 token）。

### 4.2 时序

```
宿主：POST /api/v1/plugins-ui/c6/{plugin_id}/index?page=demo（会话鉴权）
     ← {url, token(静态), rpc_token, sid, expires_at, rpc_expires_at, height}
宿主：<iframe sandbox="allow-scripts" src=url>
iframe 首次 load（宿主预期的那一次）→ 宿主 → iframe：
     c6.init {token: rpc_token, nonce, theme, context}
iframe：SDK 收到 init → 保存 RPC token + nonce → 回 c6.ready {height, nonce}
插件：zhishi.call("/score") → POST /api/v1/plugins-ui/c6/rpc
       body {token: rpc_token, route, method, body}
宿主：校验 body/token/限流/会话/插件/路由 → 进程内调用插件 handler → {ok:true,data}
...
token 过期：SDK 收到 403 → postMessage c6.token {nonce}
           → 宿主校验 nonce、重新 index（服务端按会话复用 sid）、轮换 nonce
           → iframe 收 c6.token {token, nonce} → 自动重试一次
...
iframe 发生第二次 load（文档被导航走）→ 宿主不再注入 token、不再响应刷新，
           显示「非预期跳转」错误并销毁 iframe（用户点重试 = 重新 index 换新 token）
```

> `targetOrigin` 说明：宿主 → iframe 只能传 `"*"`（sandbox 文档 origin 是
> `"null"`）；**来源校验靠 `event.source === iframe.contentWindow`**。iframe → 宿主
> 同样用 `"*"`（宿主用 `event.source === parent` 校验）。**postMessage 不是保密
> 通道**：token/nonce 只保证"发给当前 iframe 文档"，文档内脚本能读到；安全前提是
> "插件自己能拿到 token"，且 token 绑定会话/账号、短 TTL、只授权本插件接口。

---

## 5. 服务端接口

### 5.1 签发入口（需要登录会话）

```
POST /api/v1/plugins-ui/c6/{plugin_id}/index?page={page_name}&sid={可选}
→ 200 {
    plugin_id, page, bundle, title, height,
    url,              // /api/v1/plugins-ui/c6/{plugin_id}/{static_token}/{bundle}
    token,            // 短期只读静态资源 token（不是用户 token）
    expires_at,       // unix 秒（静态 token，默认 180s，硬上限 300s）
    rpc_token,        // 短期 RPC token（只经 postMessage 注入，TTL 300s）
    rpc_expires_at,
    sid,              // 页面视图会话 id（刷新 token 时复用；限流按插件+sid 计数）
  }
```

- 只对「插件已加载 + 声明 `ui_c6` + 内置/verified/official + 页面真实声明 C6 +
  bundle 文件存在」的页面签发；否则 404（不区分原因）；
- **必须带本地登录会话 Cookie**（`/auth/login` 建立）；无会话 401，不签发任何 token；
- 两种 token 都是 HMAC-SHA256（进程级随机密钥，重启即失效；`reload` 不轮换密钥），
  但 **kind 不同、不能串用**：
  - 静态 token：`k="static"`，绑定 plugin + bundle 目录前缀 + 过期；
  - RPC token：`k="rpc"`，绑定 plugin + page + **sid** + bundle 目录前缀 +
    **本地会话 hash**（`sha256(session_token)`）+ **进程账号 key** + 过期；
- `sid` **由服务端生成**；刷新时传回旧 `sid` 只有在"同一登录会话登记过"时才复用
  （服务端内存 `sid → session_hash` 映射，跨会话/乱填一律发新 sid），所以客户端
  不能靠换 sid 重置限流桶；
- 响应带 `Cache-Control: no-store`（token 不能被缓存）。

### 5.2 SDK 静态文件（公开，无会话）

```
GET /api/v1/plugins-ui/c6/sdk.js
→ text/javascript；无 token/用户数据；no-store + nosniff
```

sandbox iframe 没有宿主 Cookie，所以这个 GET 走 `main.py` 的 C6 前缀放行，
内容是公开 JS。

### 5.3 RPC（凭 RPC token，无会话）

```
POST /api/v1/plugins-ui/c6/rpc
Content-Type: text/plain;charset=UTF-8   （SDK 用简单请求，避免 CORS 预检）
body: {"token":"<rpc_token>","route":"/score","method":"POST","body":{"score":128}}
```

响应：

```jsonc
// 成功（200）
{"ok": true, "data": <插件 handler 的返回值>}
// 失败（HTTP 状态 + 可读错误）
{"ok": false, "error": "C6 调用令牌无效或已过期", "code": "PLUGIN_C6_TOKEN_INVALID"}
```

| 情况 | HTTP | code |
|---|---|---|
| token 无效/过期/kind 不对 | 403 | `PLUGIN_C6_TOKEN_INVALID` |
| 登录会话已登出/过期 | 403 | `PLUGIN_C6_SESSION_INVALID` |
| 进程账号已切换（旧 token 不能落到新账号） | 403 | `PLUGIN_C6_SESSION_CHANGED` |
| 插件未加载/不可信/页面失效/token 与 bundle 不匹配 | 403 | `PLUGIN_C6_RPC_DENIED` |
| route 未注册 / method 不匹配 | 404 | `PLUGIN_C6_ROUTE_NOT_FOUND` |
| 请求体非法（JSON/字段/嵌套过深/方法不在范围） | 400 | `PLUGIN_C6_RPC_INVALID` |
| 请求体超 64KB / 返回值超 256KB | 413 | `PLUGIN_C6_RPC_TOO_LARGE` |
| 超过限流（每插件+sid 30 次/分钟） | 429 | `PLUGIN_C6_RATE_LIMITED`（带 `Retry-After`） |
| 未认证失败过多（坏 body/坏 token，按来源 IP） | 429 | `PLUGIN_C6_RATE_LIMITED` |
| RPC 线程池饱和（同步 handler 超时后线程仍未回收） | 503 | `PLUGIN_C6_RPC_BUSY`（带 `Retry-After`） |
| handler 抛异常 | 200 | `PLUGIN_C6_RPC_ERROR`（`{ok:false}`） |
| handler 返回值不可 JSON 序列化 | 200 | `PLUGIN_C6_RPC_BAD_RESULT` |
| handler 超 10s | 200 | `PLUGIN_C6_RPC_TIMEOUT` |

- **处理顺序**：流式限额读 body（chunked/无 Content-Length 也一样，超 64KB 立即
  413、不整体读入）→ JSON 解析（深嵌套 >32 层直接 400）→ token → **限流（立刻
  计数，坏 route/跨插件探测也占桶）** → 会话仍有效且账号一致 → 插件级门（线程池，
  不阻塞事件循环）→ route 精确匹配 → 调 handler；
- **handler 异常不用 401/403**：避免 SDK 误判 token 失效、把写接口重复执行一次；
- GET 无参调用 handler；POST/PUT/DELETE 传 `dict` body（缺失按 `{}`）；
- 限流：每「插件+sid」30 次/分钟（sid 服务端生成、token 内 HMAC 绑定）；未认证
  失败（坏 token/坏 body）按来源 IP 120 次/分钟，超限直接 429；
- 同步 handler 在**专用有界线程池**（4 worker）执行：超时不强杀线程（Python 无法
  安全强杀），槽位等 handler 真正结束才释放；打满时新请求 503，不会拖死 FastAPI
  的同步线程池；超时次数进 `c6.rpc` 观测日志；
- 审计日志 logger `zhishi.c6.audit`：只记 `plugin/page/route/method/status/耗时`，
  **不记 token / body**；token 本身也不出现在应用日志/错误文案里；
- 响应头：`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、
  `Referrer-Policy: no-referrer`、`Access-Control-Allow-Origin: null`
  （见 §5.7 的 CORS 说明与风险）。

### 5.4 静态资源（凭静态 token，不需要会话 cookie）

```
GET /api/v1/plugins-ui/c6/{plugin_id}/{token}/{path}
```

- token 在**路径段**里（相对子资源继承）；`path` 是插件目录内相对路径；
- 校验顺序（P2-4：先路径/token、后插件门，未鉴权请求不能靠状态码枚举插件/信任态）：
  路径语法 + MIME 白名单（404）→ token（签名/过期/跨插件/跨路径前缀/kind，统一
  403）→ 插件级门（仍加载 + `ui_c6` + 内置/verified/official，统一 403）→
  符号链接/真实路径黑名单（404）；
- 只允许 `GET`；只允许 6 种 MIME：`html/js/css/svg/png/json`；
- 不服务插件根部 `plugin.json`/`config.json`/`state.json`/`data/`；黑名单在
  **resolve 后的真实路径**上判定（Windows 尾点别名/junction 也会落到黑名单）；
- 响应头：严格 CSP（见下）、`nosniff`、`no-store`、`Referrer-Policy: no-referrer`。

### 5.5 CSP

```
sandbox allow-scripts; default-src 'none';
script-src 'unsafe-inline' <同源>; style-src 'unsafe-inline' <同源>;
img-src data: <同源>; font-src data: <同源>;
connect-src 'self' <同源>; media-src 'none'; object-src 'none';
frame-src 'none'; child-src 'none'; worker-src 'none';
base-uri 'none'; form-action 'none'
```

**为什么显式列同源**：sandbox 没开 `allow-same-origin` 时文档是 opaque origin，
CSP 的 `'self'` 匹配不到任何来源，同源 `<script src>` 会被拦掉；所以把请求实际
所在 origin 显式写进 `script-src`/`style-src`/`connect-src`（只有这一个来源）。
`connect-src` 从 v1 的 `'none'` 放宽为 `'self' <同源>`：iframe 需要 fetch 同源 RPC，
**没有外部域**。CSP 的 `sandbox allow-scripts` 对「用户直接把 iframe URL 粘到浏览器
打开」同样生效。

### 5.6 认证中间件的例外（实现细节）

`backend/src/main.py` 的会话中间件对以下路径放行（其它 `/api/v1/*` 仍要会话）：

- `GET /api/v1/plugins-ui/c6/` **前缀**（静态资源 + `sdk.js`）；
- `POST /api/v1/plugins-ui/c6/rpc`（**精确路径**；鉴权在端点内用 RPC token）。

签发 token 的 `POST .../c6/{id}/index` 仍然要求登录会话。

### 5.7 CORS：`Access-Control-Allow-Origin: null`

sandbox iframe 是 opaque origin，fetch 时浏览器发 `Origin: null`，并且是跨源请求：
响应必须带 `Access-Control-Allow-Origin: null` SDK 才能读到内容。

- RPC 鉴权是请求体里的短期 bearer token（HMAC、绑定 plugin/page/sid/bundle/会话/
  账号、TTL 300s），不依赖 Cookie；没有 token 一律 403；
- 宿主全局 CORS 白名单**不放行 `null`**（见 `main.py`）；SDK 用
  `Content-Type: text/plain` 发**简单请求**，不触发预检；因此不需要、也不应该
  在全局 CORS 配置里加 `null`；
- 想用 `fetch(..., {headers:{"Content-Type":"application/json"}})` 直接调 RPC 的行
  为**不支持**（预检会被全局 CORS 拦掉）；请用 SDK；
- **风险说明（P2-5）**：`ACAO: null` 本身不是未授权漏洞（没 token 一律 403），但它
  把"token 泄漏"的后果放大了——任意 opaque-origin 页面（其它网站的 sandbox iframe、
  `data:`、`file://`）拿到 token 后都能**读取** RPC 响应。因此 token 必须按"可能
  被插件文档内脚本外带"的威胁模型审核；缓解手段是 token 绑定会话/账号、TTL 300s、
  宿主只在预期首次 load 注入、refresh 需要一次性 nonce。

---

## 6. 前端宿主（已实现）

| 文件 | 作用 |
|---|---|
| `frontend/src/components/plugin/C6Frame.tsx` | `<iframe sandbox="allow-scripts">`、调 `c6Index` 换静态 token + RPC token、**只对预期首次 load** 注入带 nonce 的 `c6.init`；非预期二次 load 视为劫持（错误 + 销毁 iframe）；`c6.token` 校验/轮换 nonce 后刷新（复用服务端登记 sid）；`c6.toast`/`c6.openRoute` 转宿主能力；高度夹取、5s 超时 + 重试、卸载清理 |
| `frontend/src/components/plugin/PluginPage.tsx` | 接真实 C6Frame；`onToast` 用全局 sonner，`onOpenRoute` 用 react-router `navigate` |
| `frontend/src/lib/api.ts` | `pluginUiApi.c6Index(pluginId, pageName, sid?)`、`PluginC6IndexEntry` 类型 |
| 后端 `api/plugin_ui.py` / `plugins/c6.py` / `main.py` | index / sdk.js / rpc / 静态端点、token 原语（含会话+账号绑定）、限流 / 失败计数 / sid 归属、有界 RPC executor、CSP、中间件例外 |

宿主的硬性行为（reviewer 关注点）：

- iframe `sandbox="allow-scripts"`，**绝不加** `allow-same-origin`；
- RPC token 只在**预期的首次 load** 的 `c6.init` 里出现一次；不进 iframe URL、不写
  日志；init 之后 iframe 再 load 会显示错误并销毁 iframe（不再注入/续期）；
- `c6.token` 必须带回当前一次性 nonce，校验后立即轮换；错误/缺失 nonce 一律忽略；
- postMessage 只认 `event.source === iframe.contentWindow`，只处理 6 种 type，
  toast 净化 + 截断，高度夹取，`openRoute` 做 URL 归一化后只允许同源 `/plugins/`
  且拒绝 query/fragment/编码点段，未知消息忽略；
- `c6.token` 刷新由宿主发起（会话鉴权），服务端按会话复用 sid，并发合并；
- 卸载/切页移除 message 监听、清定时器、让在途刷新作废。

---

## 7. 安全边界

| 风险 | 措施 |
|---|---|
| iframe 偷宿主数据 | opaque origin（无 `allow-same-origin`），拿不到 cookie/localStorage/DOM；不注入用户身份 |
| iframe 被导航后第三方页面拿到 token | 宿主只在**预期的首次 load** 注入一次 `c6.init`（含 RPC token）；init 后再 load 视为劫持 → 不再注入/续期、显示错误并销毁 iframe；`c6.token` 刷新要求一次性 nonce 并轮换 |
| 恶意 bundle 调宿主任意接口 | RPC 只接受绑定当前 plugin+page+sid+bundle+会话+账号的 RPC token；route 必须是该插件**已注册**的 `(route, method)` 精确匹配；没有宿主 API 透传 |
| RPC token 泄漏 | TTL 300s、不进 URL/日志/错误文案；kind 与静态 token 分离；明文只存在于 iframe 文档脚本可见范围（postMessage 非保密通道，按"插件自己能拿到"审核）；泄漏后仍受会话/账号/限流约束 |
| 登出 / 换账号后旧 token | RPC token 绑定本地会话 hash + 进程账号 key；每次调用查会话表 + 比对当前账号，登出/换号立即 403（`SESSION_INVALID` / `SESSION_CHANGED`） |
| 插件停用/卸载后旧 token 仍可用 | RPC 每次请求都过 `c6_page_entry` 当前快照（插件加载 + `ui_c6` + 信任门 + 页面/bundle 存在），立即 403 |
| 恶意/泄漏 token 高频调用打爆宿主 | 每插件+sid 30 次/分钟（token 校验后立刻计数，坏 route 也计入）+ 未认证失败按来源 IP 120 次/分钟 + 同步 handler 有界线程池（饱和 503）+ 单请求 64KB / 单响应 256KB / handler 10s 上限；sid 服务端生成、按会话归属复用，不能换桶 |
| 恶意 bundle 发网络请求/外带数据 | CSP `connect-src 'self' <同源>`（无外部域）、`frame-src/object-src/form-action 'none'`、无 `allow-popups`；**CSP 不阻止 iframe 自导航**（见 §10），静态 token 按「可能被外带」设计 |
| 用户直接打开 bundle URL / RPC 被他人调用 | 响应级 CSP `sandbox allow-scripts`；RPC 无 token 一律 403；审计日志可追溯 |
| 未鉴权枚举插件/信任态 | 静态端点先判路径/MIME（404）再验 token（统一 403）再判插件门（统一 403），探测者无法用状态码区分插件是否存在/可信 |
| 未鉴权内存 DoS / 深嵌套 JSON 500 | RPC body 流式累计 ≤64KB（chunked 也一样）立即 413；JSON 嵌套深度 >32 预检 400；`RecursionError` 兜底 400 |
| iframe 消息伪造 | 宿主只认自己的 `contentWindow`；iframe 只认 `parent`；未知 type 忽略 |
| 未审核插件偷偷跑 JS | 信任门（内置/verified/official）是**发布策略**，不是安全边界；真正的边界是 sandbox + RPC 白名单 |

**审核要求**：C6 只开放给内置 / 台账 `verified`（sha256）/`official` 插件；上架
C6 必须人工 review bundle 与 RPC 使用的路由（是否读用户输入、是否把数据放进
`toast`/`openRoute`、是否申请多余权限）。

---

## 8. 完整示例：game-demo 的 2048 最高分

后端（`backend/tests_plugins/game-demo/__init__.py`）：

```python
_SCORE_NS, _SCORE_RID = "score", "best"

def register(api):
    @_guard                                     # AppError（未登录等）→ {ok:false,error}
    def get_score():
        return {"ok": True, "best": _best_score(api)}

    @_guard
    def post_score(body):
        value = int(body.get("score"))
        # ... 只在更高时写 api.data.set("score", "best", {"best": value})
        return {"ok": True, "best": value, "new_record": True}

    api.route("/score", get_score)
    api.route("/score", post_score, methods=("POST",))
```

前端（`ui/index.html` + `ui/app.js`）：

```html
<script src="/api/v1/plugins-ui/c6/sdk.js"></script>
<script src="./app.js"></script>
```

```js
var sdk = window.zhishi;

// 打开时读最高分
sdk.call("/score").then(function (data) {
  bestEl.textContent = String(data.best);
});

// 得分变化（合并 2.5s 内的变化，控制 RPC 频率 < 30 次/分钟）
sdk.call("/score", { method: "POST", body: { score: score } }).then(function (data) {
  if (data.new_record) sdk.toast("新纪录：" + data.best + " 分");
});
```

未登录时 handler 的 `_guard` 返回 `{ok:false,error:"插件数据需要先登录"}`，
C6 页面显示 0 分并继续可玩，不白屏、不 500。

---

## 9. 调试与排错

| 现象 | 原因 |
|---|---|
| 页面「加载失败/超时」 | bundle 没发 `c6.ready`（没用 SDK 时自己发）；JS 报错；RPC token 缺失 |
| 页面「发生了非预期跳转」 | iframe 文档被导航（外链/`location.href`/表单跳转）；宿主已阻止 token 重新注入，点重试会重新换 token |
| `zhishi.call` 401/403 后仍失败 | 登录会话已登出/过期（`SESSION_INVALID`）、账号已切换（`SESSION_CHANGED`）、或 route 未注册/插件不可信；重新登录/打开页面 |
| iframe 里 404/403 | 子资源用了绝对路径（不带静态 token 路径段）、MIME 不在白名单、静态 token 过期 |
| `zhishi.call` 返回 429 | 超过 30 次/分钟：合并/节流请求（如 game-demo 的 2.5s 合并 + 退避重试）；也可能是未认证失败过多（按来源 IP） |
| `zhishi.call` 返回 503 `PLUGIN_C6_RPC_BUSY` | 同步 handler 超时后线程仍未回收、专用线程池饱和；稍后重试/检查插件 handler |
| `openRoute` 没反应 | 归一化后不是 `/plugins/` 前缀、含 `..`/`%2e`/反斜杠/外链，或带 query/fragment |
| 设置页插件错误里有「C6 bundle 不存在」 | 页面声明的文件没打进安装包，或路径大小写/目录不对 |
| 设置页插件错误里有「信任级别不足」 | 外部插件 trust 是 `explicit`/`allow_unsigned`，C6 页面被丢弃 |

---

## 10. 明确未实现 / 已知残余风险

- **RPC token 的保密性只到"预期 iframe 文档"**：postMessage 不是保密通道，文档内
  脚本能读到 token。宿主已做到"只在预期首次 load 注入 + 二次 load 判定劫持 +
  刷新要一次性 nonce"，但**首次 load 之前就被导航**（bundle 在首屏同步
  `location.href=...`，load 事件已是攻击者页面）无法靠 load 计数区分；这类 bundle
  本身已具备插件全部 RPC 能力（恶意插件），对"正常插件 + 用户点外链"的威胁已覆盖。
  审核必须检查 bundle 是否有可疑同步跳转/外发逻辑。
- **RPC token 刷新依赖宿主会话**：iframe 自己拿不到会话，只能请求宿主重新 index；
  用户登出后刷新失败，重新打开页面/登录即可。登出/换账号时旧 token 由服务端
  会话表 + 账号比对立即失效（已修 P1-3）。
- **同步 handler 超时无法强杀**：Python 线程不能安全终止；超时后线程继续跑、占用
  专用 executor 的一个 worker 直到真正结束。已用有界线程池（4 worker）+ 饱和 503
  做背压，避免拖垮 FastAPI 同步线程池；但"超时后仍有写副作用"无法从宿主侧消除，
  插件 handler 应自己保证幂等/有超时。
- **CSP 不阻止 iframe 自导航**：恶意/被篡改 bundle 可以把静态 token 放进 URL 导航
  到外站（P2-2 残余风险）。现在 RPC token 不再随二次 load 重新注入，影响面比 v2
  初版小；静态 token 仍按"可能被外带"设计（只读、绑定插件目录、180s）。
- **`ACAO: null` 是 token 泄漏的放大器**（P2-5）：任意 opaque-origin 页面拿到 token
  即可读 RPC 响应；依靠 token 会话/账号绑定 + 短 TTL + 一次性 nonce 收敛。部署层
  不要给 `/api/v1/plugins-ui/c6/rpc` 开 `Access-Control-Allow-Credentials`。
- **静态 token 仍不绑定会话**（只读、短期）：登出后 180s 内仍可读该插件 bundle
  子目录；这是 v1 既有取舍，未在本轮改动。
- **没有媒体/文件签名 URL**（`media.url`、Range/206）、没有 `open-url` 确认弹窗、
  没有主题实时更新、没有 iframe 错误上报；需要这些能力时继续用 C2 或后续版本。
- **`verified` 只代表安装时 sha256**：运行期不重算 bundle 哈希；同用户写权限可替换
  `ui/*` 文件（P3-8 已知残余风险）。
- **静态端点整文件 read_bytes（≤4MB）/ RPC 无分布式限流**：持有 token 者可在 TTL
  内重复请求；生产建议在反代/网关对 `/api/v1/plugins-ui/c6/` 限流。
- **应用内日志脱敏只覆盖进程内 `uvicorn.access`**：反向代理/容器平台 access log 仍
  会记录静态 token 的完整 URL，部署清单需配置脱敏或关闭该路径记录。
- **Android WebView 的 sandbox/postMessage/fetch 行为**未逐一实测；桌面/移动浏览器
  已按标准实现。
- **审计日志只写进程日志**（不落库、不做速率聚合/告警、不含调用者身份/IP）；需要
  合规审计时另行接入。
- 前端 postMessage 未对 `c6.resize`/`c6.toast` 做节流（只消费标量并夹取/截断）；
  恶意 bundle 可高频刷新宿主渲染（仅表现层影响）。
- **game-demo 的分数是"读 best → 比较 → 写"**：多标签页并发提交时低分后写可能把
  最高分改小（仅示例数据，非安全问题）；宿主 `api.data` 暂无原子 max 语义。
- **CORS loopback 白名单（P3-6）** 是相邻既有问题：桌面模式本机其它端口页面可带
  cookie 读 GET 会话接口（不能伪造 C6 token，因为 index 有 Origin/Host 同源检查）；
  生产/桌面建议按环境关闭 CORS。
