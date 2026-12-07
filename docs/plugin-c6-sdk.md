# C6 插件自定义 UI：sandbox iframe + postMessage SDK（v1 已实现）

> 适用：需要在客户端里嵌入**自定义页面**（播放器、编辑器、可视化、波形、词级 diff 等
> C2 表达不了的交互）的内置 / 审核插件。
> 相关：[plugin-extension-design.md](./plugin-extension-design.md) §C6、
> [plugin-c2-page-api.md](./plugin-c2-page-api.md)（C2 声明式页面）。
> 示例代码：`backend/tests_plugins/c6-demo/`。
>
> **状态（P5，2026-12）：v1 已实现。** 与本文早期 v2 设计稿的差异：
> v1 **不给 iframe 任何宿主 API**（没有 `zhishi.api.*`、没有插件 token 调用插件路由、
> 没有签名媒体 URL、没有主题实时更新/open-url/token 刷新）。iframe 里能做的只有
> 「画自己的界面 + 用 postMessage 报高度/提示」。需要数据和宿主交互时，继续用 C2
> 页面/组件；后续版本再按 v2 设计逐步开放（见 §9）。

---

## 1. 它是什么（和 C2 的边界）

| | C2 声明式页面 | C6 自定义界面 |
|---|---|---|
| 插件给什么 | 组件树（数据） | 自己的 HTML/JS/CSS 文件（bundle） |
| 谁渲染 | 主程序渲染器（样式与原生一致） | 插件自己的 JS，跑在 **sandbox iframe** |
| 能注入 JS 吗 | 不能 | 能，但被 sandbox 关在 opaque origin 里 |
| 能访问宿主 cookie / DOM / 接口 | 不能（也不需要） | **不能**（无 `allow-same-origin`，v1 也没有 SDK） |
| 适合 | 列表/卡片/表单/按钮调用接口 | 播放器、编辑器、复杂可视化 |

**默认应该用 C2**：它更安全、样式统一、不需要审核前端代码。只有 C2 表达不了的交互
才上 C6。

---

## 2. 插件作者：写一个 C6 页面

### 2.1 目录结构

```
my-plugin/
├── plugin.json          # permissions 里要声明 "ui_page" 和 "ui_c6"
├── main.py              # register(api) 里用 api.page() 声明 {"type": "c6"}
└── ui/                  # 任意名字的子目录；bundle 必须是子目录内的 .html
    ├── index.html       # 入口（必需）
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
  "permissions": ["ui_page", "ui_c6"],
  "ui": { "bundle": "ui/index.html" }
}
```

### 2.2 在 `register(api)` 里声明页面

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
```

规则（**注册阶段**校验，非法直接让插件加载失败，不会半成品上线）：

- `bundle` 必须是**插件目录内子目录**里的 `.html` 相对路径（如 `ui/index.html`）；
  **禁止根目录入口**（`index.html`）：token 的作用域是 bundle 所在目录，根目录
  入口会让 token 覆盖整个插件目录，v1 直接拒绝；
  拒绝：`..` / `.` 路径段、绝对路径、Windows 盘符、反斜杠 `\`、URL
  （`https://` / `//host` / `%` 编码）、大写字母、非 ASCII（含 NFC/NFD 别名、
  全角、零宽字符）、空白、`?`/`#`、隐藏文件、`data/` 等插件根部保留目录、
  **段尾 `.`/空格**（Windows 会把 `data.` 当 `data`）、Windows 保留设备名
  （`con`/`nul`/`com1`…）；
- `height` 是 120~2000 的整数（前端仍会再夹一次）；
- 每页**最多 1 个** `c6` 组件（多个 iframe 会互相干扰；读路径也会再复核一次）；
- **v1 以页面声明里的 `bundle` 为准**；`plugin.json` 的 `ui.bundle` 只是清单声明
  （给审核/后续版本用），不参与实际加载——两处保持一致，避免误解；
- 需要 `ui_c6` 权限（`ui_page` 也要，因为这是一个页面）；
- **只有内置插件、安装台账 `trust=verified`（sha256 校验）或 `trust=official`
  （服务端签发）的外部插件**才能保留 C6 页面。手装未校验（`explicit`）、
  `allow_unsigned`、`untrusted` 的插件：C6 页面在注册期被丢弃 + warning，
  插件其它页面/路由照常可用；
- **bundle 文件必须存在**：缺失同样只降级该页面 + warning，不整插件失败。
  插件加载后文件被删除时，读路径也会把页面过滤掉（设置页错误列表 + 插件日志可查）。

> 页面里如果同时想给不支持 iframe 的环境留说明，再声明一个普通 C2 页面即可
> （见示例插件的 `fallback` 页）。

### 2.3 必须遵守的 bundle 约定

1. bundle 跑在 `sandbox="allow-scripts"` 的 iframe 里，**没有** `allow-same-origin`：
   - 拿不到宿主的 cookie / localStorage / DOM / 路由；
   - 文档 origin 是 opaque（`event.origin === "null"`）；
   - 不能打开弹窗、不能提交表单、不能跳转顶层页面。
2. 通过 **postMessage** 和宿主说话（协议见 §3），否则宿主不知道插件准备好了、
   内容多高、要不要弹提示。
3. **子资源用相对地址**（`./app.js`、`style.css`）：iframe 的 URL 形如
   `/api/v1/plugins-ui/c6/<plugin_id>/<token>/ui/index.html`，相对地址会继承
   `<token>` 路径段；写成绝对路径（`/app.js`）会 404/403。子资源同样只允许
   6 种类型：`html` / `js` / `css` / `svg` / `png` / `json`。
4. 不要依赖 `fetch` / `XMLHttpRequest` 访问宿主后端：v1 的 CSP 是
   `connect-src 'none'`（外加没有 token/宿主 API）。需要数据请在 C2 页面里用
   `list`/`stat`/按钮，或后续版本的 C6 SDK。
5. 外部资源（CDN 字体、图片、wasm、媒体）一律**不允许**：CSP 只允许
   `data:` 的图片/字体和同源静态文件。需要图标就放进 bundle（svg/png）。
   **注意**：CSP 拦的是 `fetch`/`WebSocket`/`beacon` 这类网络请求；它**不能**
   阻止 bundle 自己 `location.href = "https://..."` 或点击链接**导航离开**
   （`navigate-to` 主流浏览器未实现）。因此 token 按「可能被外带」设计：范围
   只到 bundle 子目录、TTL 180s、不能读 `data/`；发布审核必须检查 bundle 里
   有没有可疑跳转/外发逻辑。
6. 内容高度变化时发 `c6.resize`（宿主夹到 120~2000）；首屏加载完先发
   `c6.ready`，否则 5s 后宿主显示「加载失败 + 重试」。

---

## 3. postMessage 协议（v1）

### 3.1 消息总表

| 方向 | `type` | 载荷 | 说明 |
|---|---|---|---|
| 宿主 → iframe | `c6.init` | `{apiVersion, theme: {mode}, context: {pluginId, page}}` | iframe `load` 后发送；`mode` 是 `"light"` / `"dark"` |
| iframe → 宿主 | `c6.ready` | `{height?}` | 握手完成；可选上报首屏高度 |
| iframe → 宿主 | `c6.resize` | `{height}` | 内容高度变化（数字，宿主夹到 120~2000） |
| iframe → 宿主 | `c6.toast` | `{message}` | 让宿主弹一行提示；≤200 字符，控制符会被剥掉 |

**v1 不发送用户 token / cookie / 用户身份**，也不提供 `c6.theme` 实时更新、
`open-url`、token 刷新。未定义的消息类型宿主直接忽略（插件不能借此影响宿主）。

### 3.2 时序

```
宿主：POST /api/v1/plugins-ui/c6/{plugin_id}/index?page=demo（会话鉴权）
     ← {url, token, expires_at, height}
宿主：<iframe sandbox="allow-scripts" src=url>   // url 里已带短期 token
iframe load → 宿主 → iframe：c6.init
iframe：校验 event.source === parent，读 data.theme.mode，开始渲染
iframe → 宿主：c6.ready
宿主：隐藏 loading（5s 没收到 → 「加载失败」+ 重试）
...
iframe → 宿主：c6.resize（内容高度变化）
iframe → 宿主：c6.toast（可选）
```

iframe 内的最小实现（`ui/index.html`）：

```html
<script>
  window.addEventListener("message", function (event) {
    if (event.source !== parent) return          // 只认宿主
    var data = event.data
    if (!data || data.type !== "c6.init") return
    document.documentElement.dataset.theme = data.theme.mode
    loadMyAssets()                               // 相对地址，自动带路径里的 token
    parent.postMessage({ type: "c6.ready", height: document.documentElement.scrollHeight }, "*")
  })
</script>
```

> `targetOrigin` 说明：宿主 → iframe 只能传 `"*"`（sandbox 文档的 origin 是 `"null"`，
> 无法用具体 origin 限定）；**来源校验靠 `event.source === iframe.contentWindow`**。
> iframe → 宿主同样用 `"*"`（宿主也是通过 `event.source === parent` 校验），
> 消息里不要放敏感数据。

---

## 4. 服务端接口

### 4.1 签发入口（需要登录会话）

```
POST /api/v1/plugins-ui/c6/{plugin_id}/index?page={page_name}
→ 200 {
    plugin_id, page, bundle,
    title, height,
    url,          // /api/v1/plugins-ui/c6/{plugin_id}/{token}/{bundle}
    token,        // 短期只读静态资源 token（不是用户 token）
    expires_at,   // unix 秒
  }
```

- 只对「插件已加载 + 声明 `ui_c6` + 内置/verified/official + 页面真实声明 C6 +
  bundle 文件存在」的页面签发；否则 404（不区分原因）。
- token 有效期 **180s，硬上限 300s**；HMAC 绑定 `plugin_id` + 过期时间 +
  bundle **所在子目录**前缀（根目录入口已禁止，所以前缀永远非空）。
  签名密钥是**进程级随机**：**服务进程重启**后旧 token 全部失效；
  **插件 reload 不轮换密钥**（避免正在显示的 iframe 子资源突然 403），
  插件停用/卸载由插件级门立即 403。token **不绑定会话**，登出后在其
  TTL 内仍可读该插件 bundle（只读、短期，属已知残余风险）。
- 该接口 **不走** C6 静态资源的免会话通道，仍要求登录。

### 4.2 静态资源（凭 token，不需要会话 cookie）

```
GET /api/v1/plugins-ui/c6/{plugin_id}/{token}/{path}
```

- token 在**路径段**里（不是 query）：sandbox iframe 内的相对子资源会继承路径
  前缀，query 不会。`path` 是插件目录内的相对路径。
- 校验顺序：插件仍加载且可信（否则 403）→ 路径语法 + MIME 白名单（否则 404）
  → token（签名/过期/跨插件/跨路径前缀，否则 403）→ 逐段拒绝符号链接、
  `resolve()` 后必须仍在插件目录内、**对真实路径再判一次黑名单**（否则 404）。
  **任何失败都不会读文件**；403 统一文案，不给无会话探测者区分原因。
- 只允许 `GET`；只允许 6 种 MIME：`html/js/css/svg/png/json`；
- 不服务插件根部 `plugin.json`/`config.json`/`state.json`/`data/`；黑名单判定
  在 **resolve 后的真实路径**上执行，所以 Windows 尾点/空格别名
  （`data.` → `data`）和 junction 到 `data/` 都会落在黑名单上（P2-1 修复）。
- 失败响应（403/404/401/405）也统一带 `Cache-Control: no-store`、
  `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、
  `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`。
- 响应头（200）：
  - `Content-Security-Policy: sandbox allow-scripts; default-src 'none';
    script-src 'unsafe-inline' <同源>; style-src 'unsafe-inline' <同源>;
    img-src data: <同源>; font-src data: <同源>; connect-src 'none';
    media-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none';
    form-action 'none'`（`sandbox` 指令对所有加载方式生效，包括用户直接打开 URL）
  - `X-Content-Type-Options: nosniff`
  - `Cache-Control: no-store`
  - `Referrer-Policy: no-referrer`
  - `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=(), fullscreen=()`
- 单文件上限 4MB。

**CSP 为什么这么写**（实现理由）：sandbox 没开 `allow-same-origin` 时文档是
opaque origin，CSP 的 `'self'` 匹配不到任何来源，同源 `<script src>` 会被拦掉；
所以把请求实际所在的 origin 显式写进 `script-src`/`style-src`（仅此一个同源来源，
没有外部域），并允许 bundle 的首屏内联脚本（`'unsafe-inline'`）。
`connect-src 'none'` 是关键：即便 iframe 里的 JS 想发网络请求/偷数据也出不去。
CSP 里还带 `sandbox allow-scripts`：它是**响应级**的 sandbox，对「用户把 iframe
URL 直接粘到浏览器打开」同样生效，避免同一份 bundle 在顶层上下文里变成同源页面。

### 4.3 认证中间件的例外（实现细节，插件作者不用管）

`backend/src/main.py` 的会话中间件对
`GET /api/v1/plugins-ui/c6/` **前缀放行**（只 GET），因为 sandbox iframe 可能
不带会话 Cookie；鉴权由端点内的 HMAC token 完成。签发 token 的 POST 以及其它
`/api/v1/*` 接口仍然要求会话。放行范围写死在 `_C6_STATIC_PREFIX`，并有测试
覆盖「其它 `/api/v1` 无会话仍 401」。

### 4.4 CORS 白名单（P1-1 修复）

旧版对任意 Origin 反射 `Access-Control-Allow-Origin` 并允许凭证，会让同 site
恶意页面（本机其它端口 / 同注册域子域）读走整个会话，也让泄漏的 C6 token 对任意
origin 可读。现在只允许：

- 本机回环：`http(s)://127.0.0.1[:port]`、`http(s)://localhost[:port]`、
  `http(s)://[::1][:port]`；
- Capacitor / Ionic 本地壳：`capacitor://localhost`、`ionic://localhost`；
- 额外 origin 必须显式配置环境变量 `ZHISHI_CORS_ORIGINS`（逗号分隔、精确匹配，
  `null`/`*`/通配一律忽略）。

非白名单 Origin 的响应不带 `Access-Control-Allow-Origin` /
`Allow-Credentials`；预检请求返回 400。生产同源部署不需要 CORS，建议保持默认。

---

## 5. 前端宿主（已实现）

| 文件 | 作用 |
|---|---|
| `frontend/src/components/plugin/C6Frame.tsx` | `<iframe sandbox="allow-scripts">`、调 `c6Index` 换 token、postMessage 握手（ready/resize/toast）、高度夹取（120~2000）、5s 超时 + 重试、卸载清理监听 |
| `frontend/src/components/plugin/PluginLayoutRenderer.tsx` | 白名单识别 `{"type":"c6"}`，通过注入的 `renderC6` 交给宿主；bundle 前缀/路径二次校验，脏数据整块跳过 |
| `frontend/src/components/plugin/PluginPage.tsx` | 接真实 C6Frame（pluginId/pageName/bundle/title/height），换插件/页面自动重挂载 |
| `frontend/src/lib/api.ts` | `pluginUiApi.c6Index()`、`PluginC6IndexEntry` 类型 |

宿主的硬性行为（reviewer 关注点）：

- iframe `sandbox="allow-scripts"`，**绝不加** `allow-same-origin`；
- 宿主不向 iframe 传用户 token / cookie / 用户身份；`c6.init` 只有
  apiVersion/theme/context；
- postMessage 只认 `event.source === iframe.contentWindow`，只认 3 种 type，
  toast 文案净化 + 截断，高度夹取，未知消息忽略；
- 卸载/切页移除 message 监听、清定时器，iframe 随组件卸载销毁。

---

## 6. 安全边界（给审核/发布流程用）

| 风险 | v1 措施 |
|---|---|
| iframe 偷宿主数据 | opaque origin（无 `allow-same-origin`），v1 无宿主 SDK / 无 token / 无 cookie |
| 恶意 bundle 发网络请求 | CSP `connect-src 'none'`、无外部来源、`frame-src/object-src/form-action 'none'`、无 `allow-popups` |
| 恶意 bundle **自导航**外带数据/token | CSP **不阻止** `location.href`/点击链接离开（`navigate-to` 主流浏览器未实现）。token 按「可能被外带」设计：只到 bundle 子目录、禁根目录入口、`data/` 黑名单、180s TTL；发布审核必须检查 bundle 有无可疑跳转（P2-2 残余风险） |
| 用户/第三方直接打开 bundle URL（离开 sandbox iframe） | 响应级 CSP `sandbox allow-scripts`：文档仍是 opaque origin，拿不到宿主 cookie/localStorage |
| 静态文件越权读取 | token 只读、HMAC 绑定 plugin+过期+子目录前缀；路径白名单/符号链接检查/**真实路径黑名单复核**；只 6 种 MIME；不服务根部清单/data；根目录 bundle 被禁止 |
| token 泄漏 | 180s（≤300s）、进程级随机密钥、只读且只能读该插件 bundle 子目录；token 不写应用日志/错误文案；传输只在同源路径里；**反代/平台 access log 需自行脱敏**（应用内只覆盖 uvicorn.access） |
| 未审核插件偷偷跑 JS | **信任门是发布策略**（不是安全边界）：只有内置/verified/official 的 C6 页面才保留；不可信插件注册期丢弃 + warning；读路径再过滤一次。真正的安全边界仍是 iframe sandbox |
| 安装后被本地篡改 bundle | `verified` 是**安装时** sha256 校验；运行期不重算哈希。同用户写权限可替换 `ui/*` 文件，属已知残余风险（P3-8） |
| 一页多个 iframe | 注册期限制 1 个；读路径（插件运行期改写 `api.pages`）再复核一次，超限整页降级 |
| 恶意 HTML 长期驻留 | 每次打开页面重新签发 token；服务进程重启后 token 全失效 |
| 白屏/挂死 | 宿主 5s 未收到 `c6.ready` 显示失败 + 重试；bundle 缺失/页面降级不影响插件其它页面 |

**审核要求**（v1 没有自动化沙箱/人工审核流水线，先按规则执行）：

- C6 只开放给**内置插件**和台账 `verified`（sha256）/`official`（服务端签发）的插件；
- 上架 C6 的插件必须人工 review bundle 的 HTML/JS（是否读用户输入、是否把数据
  放进 `c6.toast`、是否有明显误导 UI），并确认 `permissions` 里**只**申请
  `ui_page`/`ui_c6` 等必要权限；
- 插件升级后 sha256 变化 → 信任依据仍需重新校验，不要给 `allow_unsigned` 实例
  安装带 C6 的包。

---

## 7. 完整示例

`backend/tests_plugins/c6-demo/`（可安装到真实实例看效果）：

- `plugin.json`：`permissions: ["ui_page", "ui_c6"]`、`ui.bundle`
- `main.py`：`api.page("demo", {"type": "c6", "bundle": "ui/index.html",
  "title": "C6 演示（sandbox iframe）", "height": 420})` + 一个普通 C2 说明页
  `fallback`（降级用）
- `ui/index.html`：等待 `c6.init` → 套主题 → 动态加载 `style.css`/`app.js` →
  发 `c6.ready`
- `ui/app.js`：插入一块内容并发 `c6.resize`
- `ui/style.css`：`data-theme="dark"` 的暗色样式

安装：把插件目录放进 `storage/plugins/c6-demo/`（或走安装接口），在
设置 → 插件里启用，打开 `/plugins/c6-demo/page/demo`。

---

## 8. 调试与排错

| 现象 | 原因 |
|---|---|
| 页面显示「插件界面加载失败/超时」 | bundle 没发 `c6.ready`；JS 报错；或 `c6.init` 前就访问了宿主数据 |
| iframe 里 404/403 | 子资源用了绝对路径（不带 `<token>` 路径段）、MIME 不在白名单、token 过期（>180s 后才懒加载） |
| 设置页插件错误里有「C6 bundle 不存在」 | 页面声明的文件没打进安装包，或路径大小写/目录不对 |
| 设置页插件错误里有「信任级别不足」 | 外部插件 trust 是 `explicit`/`allow_unsigned`，C6 页面被丢弃；重新按 sha256 校验安装 |
| 样式全丢/脚本不跑 | 用了外部 CDN；CSP 不允许。把资源打进 bundle 并用相对地址 |
| 图标/图片不显示 | `img-src` 只允许 `data:` 和同源；外部图片被拦 |

---

## 9. 明确未实现 / 已知残余风险（留给后续版本，按 v2 设计）

- iframe 内 SDK（`window.zhishi`）：受控的插件自身路由调用（`api.get`、token
  刷新）、签名媒体 URL（`media.url`、Range/206）、`open-url` 确认、主题实时更新、
  `navigate`、错误上报；
- 审核/签名流水线（目前信任门只依赖安装台账的 `verified`/`official`；且 `verified`
  只代表**安装时** sha256 校验，运行期不重算 bundle 哈希）；
- Android WebView 上的 sandbox/postMessage 实测与降级策略；
- iframe 多页面切换、插件间通信、C6 页面出现在侧栏（侧栏走 C2 页面摘要）；
- token 刷新（当前 iframe 加载后超过 token 有效期再懒加载子资源会 403，
  重新打开页面即可换新 token）；token 不绑定会话，登出后 TTL 内仍可读 bundle；
- **CSP 不阻止 iframe 自导航**：恶意/被篡改 bundle 可以把 token 放进 URL 导航到
  外站（P2-2 残余风险）。当前靠「token 范围最小（禁根 bundle、禁 data/、180s）」+
  人工审核 bundle 跳转来收敛；
- 静态端点仍是整文件 `read_bytes`（≤4MB），未做 Range 流式/限速：持有 token 者
  可在 180s 内重复请求放大 CPU/内存（P3-5），建议部署层对
  `/api/v1/plugins-ui/c6/` 限流；
- 应用内日志脱敏只覆盖进程内 `uvicorn.access`；反向代理/容器平台的 access log
  仍会记录完整 URL（含 token），部署清单需配置脱敏或关闭该路径记录（P3-11）；
- 前端 postMessage 对 `c6.resize`/`c6.toast` 未做节流、对超大 payload 未做硬上限
  （只消费 height/message 两个标量并夹取/截断），恶意 bundle 可高频刷新宿主渲染
  或占用内存；影响仅表现层，后续版本补节流与 payload 上限（P3-9）。

> v1 的目标是「把基础设施和协议打通、安全边界收紧」，先让自定义界面能安全地
> 跑起来；数据/宿主能力等 M6 后续按 v2 逐项开放。
