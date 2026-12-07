# C6 插件前端 SDK 与鉴权协议（v2）

> 适用：需要在客户端里嵌入**自定义页面**（播放器、编辑器、可视化）的官方/审核插件。
> 相关：[plugin-extension-design.md](./plugin-extension-design.md) §C2 / §C6 / §E5。
> **状态：设计稿，尚未实现。v2 修正了 v1 的路径拼接、媒体鉴权、nonce 等错误。**
>
> **P3（2026-12）补充：本轮只落地了 C2 声明式页面（`api.page`）+ 宿主扩展槽
> （`api.extensions`），C6 iframe/SDK 按计划**未开始**。原因写在
> [plugin-extension-design.md](./plugin-extension-design.md) 的 C6 小节：
> 需要静态托管、token 签发、签名媒体 URL、postMessage 握手、Android WebView
> 沙箱实测，是一个独立的 8–10 人天里程碑（M6），不适合塞进界面层切片。
> 本文件描述的协议不变，等 M6 实现时按此执行。**

## 1. 为什么需要 SDK

C6 插件跑在 sandbox iframe 里。因为不开启 `allow-same-origin`，**cookie 不会随请求发送**，
插件无法用普通 `fetch` 访问自己的路由。

没有 SDK 时，每个插件都要自己处理：握手、拿 token、加 header、401 刷新、主题同步。
大约 60–100 行样板代码，每个插件重复一遍，且容易写错（token 泄漏、刷新死循环）。

**SDK 的作用：把上述协议变成一行调用。**

```js
const audios = await zhishi.api.get("/audios")   // → GET /api/v1/plugins/<id>/audios
```

## 2. 整体结构

```
主程序（父页面）
  ├─ 创建 iframe：<iframe sandbox="allow-scripts" src="/plugin-ui/<id>/index.html?page=...">
  ├─ 签发插件 token：POST /api/v1/plugins/{id}/token
  ├─ postMessage 握手（带 token + expiresAt + nonce + context）
  └─ 转发主题 / 刷新 token / 接收 resize、toast、error

iframe（插件 bundle + SDK）
  └─ window.zhishi：ready / api / fetch / media / ui / context / on
```

## 3. 握手协议

### 3.1 消息类型总表

| 方向 | type | 载荷 | 说明 |
|---|---|---|---|
| 父 → 子 | `zhishi:init` | `{token, expiresAt, baseUrl, pluginId, apiVersion, nonce, context, theme}` | 首条消息 |
| 父 → 子 | `zhishi:token` | `{token, expiresAt, reqId}` | 响应刷新请求 |
| 父 → 子 | `zhishi:theme` | `{mode, colors, font, radius}` | 主题变化 |
| 父 → 子 | `zhishi:navigate` | `{pageId, params}` | 切换页面参数 |
| 子 → 父 | `zhishi:ready` | `{sdkVersion}` | 握手完成 |
| 子 → 父 | `zhishi:resize` | `{height}` | 内容高度变化（父页面调高度） |
| 子 → 父 | `zhishi:toast` | `{message, level}` | 弹提示 |
| 子 → 父 | `zhishi:open-url` | `{url, reqId}` | 打开外链（父页面确认） |
| 子 → 父 | `zhishi:open-url-result` | 父→子 `{reqId, result: "opened"\|"cancelled"\|"blocked"}` | 结果回传 |
| 子 → 父 | `zhishi:token-refresh` | `{reqId}` | 请求新 token |
| 子 → 父 | `zhishi:error` | `{message, stack?}` | 未捕获异常 |
| 子 → 父 | `zhishi:auth-error` | `{reason}` | 刷新失败/被踢，宿主应提示重新登录 |

### 3.2 时序

```
父：iframe.append()
父 → 子：zhishi:init（token + expiresAt + nonce + context）
子：校验 nonce → 存 token → resolve zhishi.ready → postMessage zhishi:ready
父：收到 ready → 隐藏 loading（带 5s 超时，超时显示"插件加载失败"）
...
子：在 80% TTL 时主动发 zhishi:token-refresh（90 秒防抖，single-flight）
父 → 子：zhishi:token（同 reqId）
...
子：token 过期且刷新失败 → zhishi:auth-error → 宿主提示重新登录
```

### 3.3 安全约束（含 targetOrigin 说明）

| 风险 | 措施 |
|---|---|
| iframe 偷父页面数据 | 不开启 `allow-same-origin`，iframe 是 opaque origin |
| 伪造 token 刷新响应 | 每次刷新带 `reqId`，只认匹配的响应 |
| token 泄漏影响面 | 作用域限该插件，TTL 600s，绑定 user_id |
| 插件发恶意请求 | 后端校验 token 的 `plugin_id` |
| iframe 无限高 | 父页面限制 max-height |
| 外链钓鱼 | `open-url` 由父页面确认并显示域名 |

**targetOrigin**：

- 父 → 子：**只能用 `"*"`**。因为 iframe 是 opaque origin，`event.origin` 为 `"null"`，
  无法用具体 origin 限定；靠 `e.source === iframe.contentWindow` 校验来源。
- 子 → 父：**必须用 `baseUrl`**（真实 origin），不能写 `"*"`——否则 token 刷新请求可被第三方窗口截获。

## 4. 服务端：插件 token 与媒体 URL

### 4.1 token

```
POST /api/v1/plugins/{id}/token       （需登录会话）
→ { "token": "...", "expiresAt": 1733500000 }

payload: { sub: user_id, plugin_id, exp, jti }
```

插件路由鉴权中间件（我们实现一次）：

```
1. Cookie 存在 → 走正常会话
2. Authorization: Bearer <token> → 校验签名 + 未过期 + plugin_id 与路由一致
3. 否则 401 PLUGIN_ROUTE_UNAUTHORIZED
```

### 4.2 媒体 URL（关键）

`<audio src>` / `<img src>` **不能携带 Authorization 头**，而 C6 又没有 cookie。
所以媒体必须用**短期签名 URL**：

```
GET /api/v1/plugins/{id}/media/{ref}?exp=...&sig=...
→ 校验 sig（HMAC：plugin_id + ref + exp）→ 返回文件，支持 Range
```

SDK 提供：

```js
const url = await zhishi.media.url({ ref: "papers/p1/audio/1", ttl: 3600 })
// → "/api/v1/plugins/english/media/papers%2Fp1%2Faudio%2F1?exp=...&sig=..."
audioEl.src = url
```

| 约束 | 值 |
|---|---|
| TTL | 默认 3600s（听力会话可能很长，不能只有 10 分钟） |
| 作用域 | `ref` 必须在插件自己的目录下，防路径穿越 |
| Range | 服务端必须支持 `Range` 与 `206`（否则长音频 seek 会整段下载） |
| 一次性 | 不需要（媒体会被反复请求） |

## 5. SDK 接口

```ts
interface ZhishiSDK {
  ready: Promise<{ pluginId: string; apiVersion: string; theme: Theme }>
  apiVersion: string
  context: { pageId?: string; params?: Record<string, string> }

  api: {
    get<T = any>(path: string, params?: Record<string, string>): Promise<T>
    post<T = any>(path: string, body?: any): Promise<T>
    put<T = any>(path: string, body?: any): Promise<T>
    del<T = any>(path: string): Promise<T>
  }
  fetch(path: string, init?: RequestInit): Promise<Response>   // 需要流/特殊 header 时用

  media: { url(input: { ref: string; ttl?: number }): Promise<string> }

  ui: {
    toast(message: string, level?: "info" | "warn" | "error"): void
    resize(height: number): void        // 播放器页请用 fixedViewport: true
    openUrl(url: string): Promise<"opened" | "cancelled" | "blocked">
    loading(on: boolean): void
  }

  on(event: "theme-change" | "navigate" | "auth-error", cb: (p: any) => void): () => void
}
```

**命名说明**：`api.*` 是"插件自己的后端"（自动拼 `/api/v1/plugins/<id>`），`fetch` 是裸请求。
不再提供 `data.*`——插件数据统一走自己的 route + `api.data`（Python 侧），C6 不直接碰 A1。

## 6. 参考实现（骨架）

### 6.1 SDK（iframe 内）

```js
(function () {
  const PLUGIN_PREFIX = "/api/v1/plugins/"
  let token = null
  let expiresAt = 0
  let baseUrl = ""
  let pluginId = ""
  let nonce = null
  let ctx = {}
  let theme = { mode: "light", colors: {}, font: {}, radius: 8 }
  let resolveReady
  const ready = new Promise((r) => (resolveReady = r))
  const listeners = {}

  const apiBase = () => PLUGIN_PREFIX + encodeURIComponent(pluginId)

  function post(type, payload, target = baseUrl || "*") {
    parent.postMessage({ type, ...payload }, target)
  }

  let refreshing = null
  function refreshToken() {
    if (refreshing) return refreshing          // single-flight
    const reqId = crypto.randomUUID()
    refreshing = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        window.removeEventListener("message", onMsg)
        reject(new Error("token refresh timeout"))
      }, 10000)
      const onMsg = (e) => {
        if (e.source !== parent) return
        const m = e.data || {}
        if (m.type === "zhishi:token" && m.reqId === reqId) {
          clearTimeout(timer)
          window.removeEventListener("message", onMsg)
          token = m.token
          expiresAt = m.expiresAt
          resolve(token)
        }
      }
      window.addEventListener("message", onMsg)
      post("zhishi:token-refresh", { reqId })
    }).finally(() => (refreshing = null))
    return refreshing
  }

  async function rawFetch(path, init = {}, retried = false) {
    const res = await fetch(apiBase() + path, {
      ...init,
      headers: { ...(init.headers || {}), Authorization: "Bearer " + token },
    })
    if (res.status === 401 && !retried) {
      await refreshToken()
      return rawFetch(path, init, true)
    }
    return res
  }

  async function jsonFetch(path, init) {
    const res = await rawFetch(path, init)
    if (!res.ok) {
      const body = await res.text().catch(() => "")
      throw new Error(`HTTP ${res.status} ${path} ${body.slice(0, 200)}`)
    }
    return res.status === 204 ? null : res.json()
  }

  window.addEventListener("message", (e) => {
    if (e.source !== parent) return
    const m = e.data || {}
    if (m.type === "zhishi:init") {
      token = m.token
      expiresAt = m.expiresAt
      baseUrl = m.baseUrl
      pluginId = m.pluginId
      nonce = m.nonce
      ctx = m.context || {}
      theme = m.theme || theme
      window.__zhishiTheme = theme
      post("zhishi:ready", { sdkVersion: "1.0.0" })
      resolveReady({ pluginId, apiVersion: m.apiVersion, theme })
      // 80% TTL 主动刷新（并发请求共享同一个刷新）
      const lead = Math.max(30, Math.floor((expiresAt * 1000 - Date.now()) * 0.2 / 1000))
      setInterval(() => {
        if (Date.now() / 1000 > expiresAt - lead) {
          refreshToken().catch(() => post("zhishi:auth-error", { reason: "refresh-failed" }))
        }
      }, 30000)
    }
    if (m.type === "zhishi:theme") {
      theme = m
      window.__zhishiTheme = theme
      notify("theme-change", theme)
    }
    if (m.type === "zhishi:navigate") {
      ctx = { pageId: m.pageId, params: m.params }
      notify("navigate", ctx)
    }
    if (m.type === "zhishi:open-url-result") notify("open-url-result", m)
  })

  function notify(ev, payload) {
    ;(listeners[ev] || []).forEach((cb) => cb(payload))
  }

  window.zhishi = {
    ready,
    apiVersion: "1.0.0",
    get context() { return ctx },
    api: {
      get: (p, q) => jsonFetch(p + (q ? "?" + new URLSearchParams(q) : "")),
      post: (p, b) => jsonFetch(p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b ?? {}) }),
      put: (p, b) => jsonFetch(p, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b ?? {}) }),
      del: (p) => jsonFetch(p, { method: "DELETE" }),
    },
    fetch: rawFetch,
    media: {
      url: async ({ ref, ttl = 3600 }) =>
        (await jsonFetch(`/media-url?ref=${encodeURIComponent(ref)}&ttl=${ttl}`)).url,
    },
    ui: {
      toast: (message, level = "info") => post("zhishi:toast", { message, level }),
      resize: (height) => post("zhishi:resize", { height }),
      openUrl: (url) =>
        new Promise((resolve) => {
          const reqId = crypto.randomUUID()
          const on = (e) => {
            if (e.source !== parent) return
            if (e.data?.type === "zhishi:open-url-result" && e.data.reqId === reqId) {
              window.removeEventListener("message", on)
              resolve(e.data.result)
            }
          }
          window.addEventListener("message", on)
          post("zhishi:open-url", { url, reqId })
        }),
      loading: (on) => post("zhishi:loading", { on }),
    },
    on: (ev, cb) => {
      ;(listeners[ev] = listeners[ev] || []).push(cb)
      return () => (listeners[ev] = listeners[ev].filter((f) => f !== cb))
    },
  }

  window.addEventListener("error", (e) => post("zhishi:error", { message: e.message }))
  window.addEventListener("unhandledrejection", (e) =>
    post("zhishi:error", { message: String(e.reason) }),
  )
})()
```

### 6.2 父页面（主程序）

```ts
const nonce = crypto.randomUUID()
const iframe = document.createElement("iframe")
iframe.sandbox = "allow-scripts"          // 关键：不加 allow-same-origin
iframe.src = `/plugin-ui/${pluginId}/index.html?page=${pageId}`

const { token, expiresAt } = await api.post(`/api/v1/plugins/${pluginId}/token`)

iframe.onload = () => {
  iframe.contentWindow!.postMessage(
    {
      type: "zhishi:init",
      token, expiresAt, baseUrl: location.origin, pluginId,
      apiVersion: "1", nonce,
      context: { pageId, params },
      theme: currentTheme,
    },
    "*",                                   // opaque origin，只能 "*"，靠 source 校验
  )
}

const readyTimer = setTimeout(() => showError("插件加载超时"), 5000)

window.addEventListener("message", async (e) => {
  if (e.source !== iframe.contentWindow) return
  const m = e.data || {}
  switch (m.type) {
    case "zhishi:ready":
      clearTimeout(readyTimer)
      hideLoading()
      break
    case "zhishi:resize":
      iframe.style.height = Math.min(Number(m.height) || 0, 4000) + "px"
      break
    case "zhishi:toast":
      toast(m.message, m.level)
      break
    case "zhishi:open-url":
      iframe.contentWindow!.postMessage(
        { type: "zhishi:open-url-result", reqId: m.reqId, result: await confirmOpen(m.url) },
        "*",
      )
      break
    case "zhishi:token-refresh":
      try {
        const t = await api.post(`/api/v1/plugins/${pluginId}/token`)
        iframe.contentWindow!.postMessage(
          { type: "zhishi:token", token: t.token, expiresAt: t.expiresAt, reqId: m.reqId },
          "*",
        )
      } catch {
        // 刷新失败：通知插件，并让宿主提示重新登录
        iframe.contentWindow!.postMessage({ type: "zhishi:auth-error", reason: "refresh-failed" }, "*")
      }
      break
    case "zhishi:error":
      reportPluginError(pluginId, m)
      break
  }
})
```

### 6.3 插件里怎么用（听力页示例）

```js
await zhishi.ready
const { audios } = await zhishi.api.get("/papers/p1/audios")
const src = await zhishi.media.url({ ref: `papers/p1/audio/${audios[0].id}` })
audioEl.src = src
audioEl.play().catch(() => zhishi.ui.toast("请先点击播放", "info"))
zhishi.ui.resize(document.body.scrollHeight)
```

## 7. 错误、空态与加载态（统一约定）

| 状态 | 插件应该做什么 | 宿主配合 |
|---|---|---|
| 加载中 | 不渲染空白页；骨架屏或 loading | 父页面 5s 未收到 ready → 显示"插件加载失败"+重试 |
| 空数据 | 明确文案（"暂无音频/暂无字幕"），不白屏 | — |
| 401 且刷新失败 | `zhishi:auth-error` | 宿主提示"登录已过期"+跳登录 |
| 媒体 404/403 | 显示"音频不在本机（不参与同步）" | — |
| 未捕获异常 | SDK 自动上报 `zhishi:error` | 宿主记录并展示"插件出错"占位 |
| token 过期在播放中 | SDK 主动刷新，播放不中断 | 刷新失败则暂停并提示 |

## 8. 版本与 MVP

| 项 | 约定 |
|---|---|
| SDK 版本 | 与 `api_version` 对齐；init 带 `apiVersion` |
| 分发 | 主程序托管 `/plugin-sdk/<version>.js`，插件**引用**而不是自己 bundle，避免版本漂移 |
| MVP | `ready` / `api.get` / `media.url` / `ui.toast` / `ui.resize` |
| 明确不做（MVP） | `data.*`（走 Python 侧 `api.data`）、多页切换、插件间通信 |

> MVP 的目标只有一个：让「英语听力播放器」这个真实页面能跑起来。

## 9. 验收

- [ ] iframe 内 `zhishi.api.get` 命中 `/api/v1/plugins/<id>/...`（不是根路径）
- [ ] `<audio src={await zhishi.media.url(...)}>` 能播放，支持 seek（服务端 206）
- [ ] token 过期后自动刷新且播放不断
- [ ] iframe 取不到 `document.cookie`
- [ ] 父页面忽略来自其它窗口的消息
- [ ] 未收到 ready 时 5s 超时提示
- [ ] 插件抛异常时宿主显示占位而非白屏
