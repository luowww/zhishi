# 「知拾」C6 SDK v2 对抗性安全 / 代码审计

- 审查对象：`plugins/c6.py`（静态 token、RPC token、限流、内嵌 SDK_JS）、`api/plugin_ui.py`（index / sdk.js / rpc / 静态资源 / CSP）、`main.py`（会话中间件放行、日志脱敏）、`C6Frame.tsx`（宿主握手/刷新/能力桥）、`tests_plugins/game-demo`、`test_plugin_c6_sdk.py`(31)、`C6Frame.test.tsx`(17)
- 审查方式：逐行通读 + 只读动态验证（pytest / vitest / FastAPI TestClient 探针 / 直接调用 `plugins.c6` 原语）。**未修改任何实现代码，未执行 git。**
- 环境：Windows（本机桌面端是主目标之一）、Python 3.12、Chromium 语义；未做真实浏览器实测（见「测试盲区」）。
- 一句话结论：**鉴权原语（HMAC/kind/绑定/TTL/route 精确匹配）是扎实的，没有可直接伪造 token 或调用宿主任意接口的漏洞；但「RPC token 只经 postMessage 注入、插件/第三方页面拿不到」这条核心声明不成立——宿主在 iframe 每次 load 时都会把 RPC token 重新 postMessage 给当前文档，且 `targetOrigin="*"`，任何被导航进 iframe 的第三方页面都能收到并无限续期；此外 RPC 端点存在无会话、无上限的请求体读入（未鉴权内存 DoS）。这两条修掉前，不应按当前安全声明把 C6 开放给第三方 `verified` 插件。**

---

## 0. 结论速览

| 级别 | 数量 | 内容 |
|---|---|---|
| P0 | 0 | 未发现 token 伪造、跨插件/跨 kind 串用、route 绕过、无 token 直接读数据 |
| P1 | 3 | P1-1 iframe 导航后 RPC token 被重新注入当前文档（可被第三方页面拿走并续期）；P1-2 RPC 请求体对 chunked 无上限读入（未鉴权内存 DoS）；P1-3 RPC token 不绑定会话/用户，登出后仍可调用且 handler 用进程当前账号 |
| P2 | 5 | P2-1 限流缺口（坏 token/坏 route 不计；sid 客户端可换）；P2-2 深嵌套 JSON 未鉴权 500；P2-3 handler 超时不终止同步线程；P2-4 静态端点先判插件门导致未鉴权枚举插件/信任态；P2-5 `ACAO: null` 把泄漏 token 的读取面放大到任意 opaque origin |
| P3 | 7 | openRoute 编码点段绕过、RPC 在事件循环上做同步 registry 扫描、静态端点 4MB 无配额、日志脱敏覆盖面、game-demo 竞态/限流、CORS loopback 残留、测试盲区等 |

**必须修（阻塞「接第三方 C6 插件」）**：P1-1、P1-2、P1-3。
**建议同批**：P2-1、P2-2、P2-3、P2-4、P2-5。

---

## 0.1 本次实际执行过的验证

```
# 后端定向测试
.venv\Scripts\python.exe -m pytest backend/tests/test_plugin_c6_sdk.py -q
  -> 31 passed in 4.49s

# 前端定向测试
npx vitest run src/components/plugin/C6Frame.test.tsx
  -> 17 passed (src/components/plugin/C6Frame.test.tsx) 508ms

# 只读探针 1：未登录、深嵌套 JSON（只挂 plugin_ui router，不带 main 会话中间件）
POST /api/v1/plugins-ui/c6/rpc  body = "[" * 60000
  -> HTTP 500 Internal Server Error     # RecursionError 未被 except 住，见 P2-2

# 只读探针 2：chunked 大 body（不带 Content-Length）
POST /api/v1/plugins-ui/c6/rpc  Transfer-Encoding: chunked  约 28MB
  -> 先被完整读入内存，然后 HTTP 413 # 证明「先整体 await request.body() 再判长度」，见 P1-2
```

以下所有结论均可用文中 `file:line` 复核；涉及浏览器行为的结论（P1-1、P2-5、P3-1）是按 Chromium/HTML 规范推导，未做真实浏览器实测，已在测试盲区标注。

---

## P0

无。

---

## P1

### P1-1（最高优先级）宿主在 iframe **每次 load** 都把 RPC token 重新 postMessage 给当前文档，`targetOrigin="*"` —— 被导航进来的第三方页面可直接拿走 token 并无限续期

- 位置：
  - `frontend/src/components/plugin/C6Frame.tsx:359-378` `handleFrameLoad()`：每次 iframe `load` 都执行
    `target.postMessage({ type: "c6.init", token: entry.rpc_token, context, theme }, "*")`
    （token 在 `:368-377`，`targetOrigin="*"`）
  - `frontend/src/components/plugin/C6Frame.tsx:302-357`：message 监听只校验 `event.source === frame.contentWindow`，**对当前文档 URL/origin 没有任何约束**（opaque origin 下也确实无法约束）
  - `frontend/src/components/plugin/C6Frame.tsx:345-348` + `:270-300`：任何来自该 contentWindow 的 `c6.token` 都会让宿主用**会话**重新 `c6Index` 并把**新 RPC token** 再 postMessage 回同一个 contentWindow
  - SDK 侧同样不设防：`backend/src/plugins/c6.py:814-830` 只认 `event.source === window.parent`
- 触发条件：iframe 内文档发生任意一次导航到第三方页面即可。sandbox 没有 `allow-top-navigation` 不阻止**文档自身**导航；CSP 也没有（也基本没有浏览器实现）`navigate-to`：
  - 插件 bundle 里的普通外链（`<a href="https://third-party/">`，用户点击即导航）、
  - 插件脚本的 `location.href=...` / 被篡改或被供应链污染的 bundle、302/跳转逻辑。
  - 导航后 `load` 事件照常触发 → `handleFrameLoad` 把 `rpc_token` 发给**新文档**；新文档脚本 `addEventListener("message")` 就能收到。
- 影响（这是本次最实质的安全问题）：
  1. **第三方页面拿到 RPC token**。iframe 的 `sandbox="allow-scripts"` 对后续加载的文档同样生效，所以这个第三方页面本身就是 opaque origin，它 `fetch(POST /c6/rpc)` 时浏览器发 `Origin: null`，而端点回 `Access-Control-Allow-Origin: null`（`api/plugin_ui.py:190-209`）→ **能读响应**；再用自身 `location` 导航把数据带出去（自导航不受 CSP 限制）。
  2. **不是 300s 窗口，而是可无限续期**：第三方页面发 `postMessage({type:"c6.token"})`，宿主会用用户会话重新 `c6Index`（复用一个 sid）并把新 token 回给它。只要宿主页面还开着、iframe 没被卸载，攻击者页面就持续持有该插件全部 RPC 能力（读+写该插件注册的接口）。
  3. 由于 handler 运行在宿主的**当前账号**上下文（见 P1-3），拿到的不是"攻击者自己的数据"，而是**当前登录用户的插件数据**。
- 与作者声明的冲突：`c6.py:665-673`、`c6.py:682-684`、`docs/plugins/plugin-c6-sdk.md` §7 均声称"不暴露 RPC token（token 只在闭包里）"、"RPC token 只经 c6.init 注入、不写 URL/日志"。**实际上任何 bundle 内脚本（以及任何被导航进 iframe 的页面）都能通过 `message` 监听拿到它**——`postMessage` 不是保密通道。
- 建议修法（按优先级）：
  1. **只在首次 load 注入 token**：用 `loadCountRef` / `expectedLoadRef` 记录"这次 load 是不是宿主自己触发的重载"；第二次及以后的非预期 load 一律视为被导航 → `setStatus("error")` 并**卸载/重建 iframe**（重建时重新 index，换新 token；旧 token 在 TTL 内仍有效，但不会再交给入侵文档，且第三方页面无法再续期）。
  2. **`c6.token` 刷新只在"预期文档"上响应**：用一个宿主生成的一次性 `nonce` 放进初始化握手——例如宿主第一次 load 前生成 `nonce`，只在收到"带 `nonce` 的 ready"后才允许后续 token 刷新；nonce 只发给首个文档（可通过 `srcdoc` 注入第一段脚本、或 bundle 约定 `c6.hello` 时回传 `document.currentScript` 里的 nonce）。被导航的第三方页面拿不到 nonce，刷新被拒。
  3. 保留 `targetOrigin="*"` 可以（opaque origin 别无选择），但**不能每次 load 都重发**；同时把"未预期导航"变成可见的失败态，而不是静默继续。
  4. 文档/注释纠正："RPC token 对 iframe 文档内所有脚本可见"，不要把 postMessage 当保密边界；第三方插件必须按"token 可被插件自身拿到"的威胁模型审核。

- 测试缺口：`frontend/src/components/plugin/C6Frame.test.tsx:120-150` 只 `fireEvent.load(frame)` 一次，且断言 `targetOrigin === "*"`，没有任何"第二次 load"用例——这正是回归测试该补的地方。

### P1-2 RPC 端点对 chunked / 无 Content-Length 的请求体**无上限读入内存**，且该路径免会话 —— 未鉴权内存 DoS

- 位置：`backend/src/api/plugin_ui.py:386-399`
  ```python
  declared = request.headers.get("content-length")
  if declared is not None:             # 只有带 Content-Length 才早拒
      ... if declared_bytes > c6.MAX_RPC_REQUEST_BYTES: 413
  raw = await request.body()           # 没有 Content-Length 时整体读入，无上限
  if len(raw) > c6.MAX_RPC_REQUEST_BYTES: 413
  ```
  配套：`backend/src/main.py:323-324` 对 `POST /api/v1/plugins-ui/c6/rpc` **免会话**（设计如此，靠 body 里的 token），所以这个读入发生在**任何未登录请求**上。
- 触发条件：`POST /api/v1/plugins-ui/c6/rpc`，用 `Transfer-Encoding: chunked`（或 HTTP/1.0 close-delimited body）持续发数据，不设 `Content-Length`；`await request.body()` 会把全部字节拼进 `bytes` 后才判 64KB。
- 证据（TestClient 只读探针）：
  ```
  POST /api/v1/plugins-ui/c6/rpc  Transfer-Encoding: chunked  40×700KB
  -> request.headers: content-length=None, transfer-encoding=chunked
  -> 响应 413（PLUGIN_C6_RPC_TOO_LARGE），但请求体已被完整读入内存
  ```
- 影响：桌面模式只绑 `127.0.0.1`（危害=本机任意网页/本地进程可打），非桌面/容器/LAN 部署绑 `0.0.0.0`（`main.py:686`）→ **局域网未鉴权攻击者可把后端内存打满**（uvicorn 不限制 body，Caddy 默认也不限制）。同时该端点没有全局速率限制（见 P2-1），可放大成持续 DoS。属于"反向暴露、不需要任何凭据"的问题。
- 建议修法：像 `main.py:193-211` 的 `_read_plugin_form_body` 那样**流式累计、超 64KB 立刻 413 并丢弃剩余数据**；无 `Content-Length` 时也应流式读取而不是 `await request.body()`。另外建议在反向代理限 `/api/v1/plugins-ui/c6/` 的请求体上限。

### P1-3 RPC token 不绑定会话/用户：登出后 TTL 内仍可调用；handler 使用**进程当前账号**（不是 token 所属账号）

- 位置：
  - `backend/src/plugins/c6.py:476-516`、`:519-541`：RPC token payload 只有 `p/g/s/d/e`（plugin/page/sid/bundle/exp），**没有 user/session 字段**
  - `backend/src/api/plugin_ui.py:360-552`：整个 RPC 端点**不读** `request.state.user`，也不校验会话；`backend/src/main.py:323-324` 直接放行
  - 插件 handler 的数据访问走进程全局上下文：`backend/src/plugins/api.py:297-315`（`_require_login`/`current_user_key()`）→ `backend/src/core/user_context.py:29-31`（进程级全局 `_key`，非 thread-local）
  - 登出不改账号上下文：`backend/src/api/auth.py:125-133` `/auth/logout` 只 `delete_session` + 清 cookie；换账号才 `switch_user`（`services/zhixu_auth.py:243`）
- 触发条件与事实：
  1. 用户已登录 → 打开任意 C6 页面 → 拿到有效 RPC token；
  2. 用户点「退出登录」（前端 `Topbar.tsx:163` `logout().finally(navigate("/login"))`）；
  3. 该 token 在 `e` 之前（≤300s）仍能调 `POST /c6/rpc`；插件 handler 里任何走 `api.data` / `api.state` / DB 的代码**仍以登出前那个账号的身份执行**（因为 `/auth/logout` 没切库）。
  - 作者在 `backend/src/plugins/c6.py:43-48` 与文档 §10 已把它列为"已知残余风险"。但它和 P1-1 组合后是完整攻击链：**第三方页面拿 token → 用户登出/离开 → 攻击者仍在 300s 内以原账号身份读写插件数据**；若期间换了 zhixu 账号，旧 token 会作用到**新账号**的库（进程级 `current_user_key`），属于跨账号数据错配。
- 影响：会话生命周期被绕过（登出不是安全边界）；多账号/换账号场景可能跨账号读写；token 泄漏后的爆炸半径比文档描述的大。
- 建议修法：
  1. 签发 RPC token 时把**会话标识摘要**（或 `user_key` + 会话表 id）放进 payload（`u`/`sid_hash` 字段），RPC 端点在 token 校验后 `auth_service.resolve_session(db, cookie)` **或**按 token 里的会话 id 查会话表，确认会话仍存在且 user 匹配；登出删除会话即同时失效（这正是现有 `/auth/logout` 已经做的事，只是 RPC 没接）；
  2. 若要保留"iframe 无 cookie"的设计，可在 index 时把**服务端生成的 sid 与会话/用户绑定**（进程内 map），RPC 校验 sid 仍属于该会话；登出/换账号时清掉对应 sid；
  3. handler 侧理想上应显式接收"调用者用户"，而不是靠进程全局 `current_user_key()`；至少 RPC 路径要在校验会话后 `switch_user`/断言一致，禁止"token 无主"执行。
- 测试缺口：`test_plugin_c6_sdk.py` 的 RPC 测试全部在**无会话**的 `_client()` 上跑（`:98-102`），反而证明端点不校验会话；没有任何"登出后 token 仍可用"或"换账号后 token 操作到新账号"的测试。

---

## P2

### P2-1 限流只覆盖"已通过 token + 路由精确匹配"的请求：坏 token / 坏 route 完全不计数；sid 客户端可换

- 位置：`backend/src/api/plugin_ui.py:491-499`（限流在 416 token 校验、427 插件门、444-477 路由匹配**之后**才调用）；`backend/src/plugins/c6.py:496-516,559-590`
- 事实与缺口：
  1. **无效 token 请求不计数**：未登录攻击者可无限打 `POST /c6/rpc` 做 P1-2/TLS/CPU/审计日志刷屏（每次还会写一条 `zhishi.c6.audit` INFO：`plugin_ui.py:416-421`）。
  2. **路由不存在/方法不对不计数**：持 token 者可以无限打 404/400，而这类请求同样会先做 `c6_page_entry()`（见 P3-2 的同步扫描）与 HMAC 校验。
  3. **sid 是客户端在 index 时自选的**：`plugin_ui.py:268-272,315` `sid if c6.is_valid_rpc_sid(sid) else new_rpc_sid()`。任何持会话的调用方（例如用户自己写的脚本、或拿到会话的本地页面——注意 index 有 CSRF Origin 检查，跨站不可铸造）都能每次换 sid 得到新桶，"不能靠换 sid 绕过限流"只对宿主自己的刷新成立；对"拿到会话的滥用者"不成立。
  4. 文档/注释"刷新复用同一 sid，不能靠换 sid 绕过"（`plugin_ui.py:280-285`）说过头了。
- 影响：限流无法防 DoS（只防"插件自己的正常页面刷接口"），未鉴权流量可无限放大；审计日志可被未鉴权刷爆（8MB×3 轮转，见 `main.py:618-620`）。
- 建议修法：token 校验失败、body 解析失败、route 不存在也应按来源计数（IP / 全局桶）；限流至少前移到"读完受限 body 之后、任何 registry 扫描之前"；sid 改为服务端生成并与会话/用户绑定（见 P1-3 建议 2），拒绝未知 sid。

### P2-2 深嵌套 JSON 触发未捕获 `RecursionError` → 未鉴权 500（+ 异常栈日志刷屏）

- 位置：`backend/src/api/plugin_ui.py:400-403`
  ```python
  try:
      payload = json.loads(raw.decode("utf-8"))
  except (UnicodeDecodeError, ValueError):   # RecursionError 是 RuntimeError 子类，不被捕获
  ```
- 触发条件：`POST /c6/rpc` body = `"[" * 60000`（≤64KB，免会话）。
- 证据：TestClient（只挂 plugin_ui router）→ **HTTP 500 `Internal Server Error`**；`json.loads` 抛 `RecursionError: maximum recursion depth exceeded while decoding a JSON array`，不是 `ValueError`。
- 影响：未鉴权请求即可制造 500 + uvicorn 异常栈日志（可刷日志、可当探针确认版本）；不是进程崩溃。属于低危但明确的"未鉴权可控异常"。
- 建议修法：`except (UnicodeDecodeError, ValueError, RecursionError)`；或先做深度/嵌套上限预检（例如限制 `[`/`{` 连续深度 ≤ 32），统一按 400 `PLUGIN_C6_RPC_INVALID` 返回。

### P2-3 `asyncio.wait_for` + `run_in_threadpool` 的 10s 超时**不会终止同步 handler 线程**：线程泄漏 / 响应后仍写数据

- 位置：`backend/src/api/plugin_ui.py:501-528`（同步分支 `:508-511`）
- 事实：
  - `asyncio.wait_for(run_in_threadpool(handler, *args), 10)` 超时只取消 await；anyio 线程里的插件函数**继续跑**。插件一个 `while True: time.sleep(...)` 的 handler 每次调用永久占一个 anyio worker（默认总 40，与 FastAPI 同步端点共用）。
  - 只靠限流 30 次/分钟，持续 2 分钟即可把线程池打满，宿主所有同步接口（大量 `def` 路由/DB）开始排队；而 RPC 侧仍在给插件返回"执行超时"。
  - 另一面：超时后才真正完成的 handler 的**写副作用**仍会发生，前端已收到 `ok:false/PLUGIN_C6_RPC_TIMEOUT`，可能自行重试 → 写入语义不一致。
- 注意：插件 Python 代码本来就不在 sandbox 里（可在宿主进程内做任何事），所以"恶意插件"不是这个问题的核心；核心是**任何被泄漏/重放的 token** 都能触发它（配合 P1-1/P1-3），以及一个写得差的同步 handler 会拖垮整个宿主。
- 建议修法：对 RPC handler 用**独立、有并发上限的 executor**（例如专用 `ThreadPoolExecutor(max_workers=4)`），并在插件被限流/超时多次后熔断（返回 503/降级该插件）；异步 handler 用 `asyncio.wait_for` 合理，但要意识到插件协程可吞 `CancelledError`。

### P2-4 静态资源端点"先判插件门、再判路径"：未鉴权可枚举插件是否存在/是否 C6 可信（与自身 P3-3 声明矛盾）

- 位置：`backend/src/api/plugin_ui.py:570-582`
  ```python
  if not plugin_registry.c6_static_allowed(plugin_id):     # 不存在/不可信 -> 403
      raise HTTPException(403, "C6 资源不可用")
  rel_path = c6.normalize_static_path(path)
  if rel_path is None: raise HTTPException(404, "资源不存在")   # 存在且可信 -> 404
  ```
- 触发条件：未登录、任意 token：
  - `GET /api/v1/plugins-ui/c6/<plugin_id>/x/BadPath` → 插件可信且加载：**404**；插件不存在/不信任：**403**。
  - 403/404 的 `detail` 文案一致不存在，但**状态码**已经把"插件 id 是否存在 + 是否加载 + 有 ui_c6 + 通过 C6 信任门"告诉探测者。
- 影响：未鉴权插件枚举 + 信任状态探测；同时 `c6_static_allowed` 会触发 `_ensure_builtin/_ensure_external`（`registry.py:646-657`），未鉴权请求可触发 registry 工作（轻量，已加载时缓存）。
- 建议修法：**先语法/MIME（404）→ token 校验（统一 403）→ 插件门（统一 403/404）**，或所有失败统一 404/403 且不区分"插件不存在/不可信/token 无效"；`c6_static_allowed` 放到 token 通过之后。

### P2-5 `Access-Control-Allow-Origin: null`：单看无法未授权利用，但把任何 token 泄漏的读取面放大到**任意 opaque origin**，且无 `Sec-Fetch-Site`/Origin 约束

- 位置：`backend/src/api/plugin_ui.py:190-209`（所有 RPC 响应，包括 403/404/429，都带 `Access-Control-Allow-Origin: null`、`Vary: Origin`）
- 事实：
  - 无 token 时确实拿不到任何数据/能力（403，且 token 是 HMAC，不可猜）——**这一点不是漏洞**；
  - 但任一 opaque-origin 文档（任意网站的 `<iframe sandbox="allow-scripts">`、`data:` 页面、`file://` 页面）只要拿到 token，就能**读取** RPC 响应；配合 P1-1 的"token 被交给被导航页面"，泄漏即读；
  - 端点不区分 `Origin`：真实 origin 的跨站页面可以**发送**请求（`text/plain` 简单请求不预检）但读不到响应（ACAO null 不匹配其 origin）→ 可做盲写/盲 CSRF（前提仍是拿到 token）。
- 影响：token 泄漏后的可利用性被放大；这基本是 token 泄漏问题的放大器，本身不独立成灾。
- 建议修法：给 RPC 增加二级约束——例如要求请求头带宿主注入的 `X-C6-Init` 一次性值（SDK 从 `c6.init` 拿到，不和 token 等价但可以配合短窗口），或校验 `Sec-Fetch-Site: same-origin`（opaque origin 下该头是 `cross-site`/`none`，需实测）并在文档中明确"token 即能力、泄漏即失守"；至少把 `ACAO: null` 注释从"不会放大能力"改成"token 泄漏即放大"。

---

## P3

### P3-1 `c6.openRoute` 的 `/plugins/` 校验可被百分号编码点段绕过（同源任意路径导航）
- 位置：`frontend/src/components/plugin/C6Frame.tsx:92-99`（`safePluginRoute` 只查字面 `".."`/`"\\"`/`"://"`）；SDK 侧 `backend/src/plugins/c6.py:963-971` 同样只查字面 `".."`
- 触发：`{"type":"c6.openRoute","path":"/plugins/%2e%2e/%2e%2e/api/v1/pwa-reset"}`。WHATWG URL 解析器会把 `%2e%2e` 当 `..` 段归一化 → 宿主 `navigate()`/`location.assign()` 实际导航到 `/api/v1/pwa-reset`（`main.py:546-568`，GET，返回 `Clear-Site-Data: '"cache", "storage"'`）。
- 影响：插件可强制宿主 SPA 跳到 `/plugins/` 之外的**同源**路径（不能外链）。可触发 `pwa-reset`（清 service worker/cache/storage）或任意宿主页面；属校验绕过而非跨域，P3。
- 修法：对 path 做 URL 归一化后校验（`new URL(path, location.origin)`，要求 `origin` 相同且 `pathname` 以 `/plugins/` 开头，拒绝 `%2e/%2f/%5c`）；或只允许 `/plugins/<plugin_id>/...` 且各段匹配严格正则。

### P3-2 RPC 在 asyncio 事件循环上做同步 registry 扫描/文件 stat
- 位置：`backend/src/api/plugin_ui.py:427` `entry = plugin_registry.c6_page_entry(...)`（async 端点内直接调同步函数）→ `registry.py:619-644` → `page_entry()` → `page_entries()` → `_visible_pages()` → 对**所有**插件的**所有** C6 页面 `resolve_static_file()`（逐段 `is_symlink()` + `resolve(strict=True)`，`c6.py:604-659`）。
- 影响：每次 RPC 都是一次全量页面遍历 + 多次文件系统调用，全部阻塞事件循环；插件/页面越多越慢，其它请求被拖住。目前被限流掩盖（30/min/sid），但 P2-1 的"坏 route 不计费"可以绕过限流放大。
- 修法：`await run_in_threadpool(plugin_registry.c6_page_entry, ...)`；或缓存"plugin+page → bundle 前缀"并在 reload 时失效（注册/读路径已经有快照，避免每请求全量扫）。

### P3-3 静态资源整文件 `read_bytes()`（≤4MB）+ 无请求配额
- 位置：`backend/src/api/plugin_ui.py:586-591`；`c6.py:81-82,604-659`。作者文档 §10 已列为已知残余风险（"静态端点整文件 read_bytes / RPC 无分布式限流"）。
- 影响：持静态 token 者可在 token TTL 内反复拉 4MB 文件；无 Range/ETag、无 per-token 请求数上限。插件自己就能做，token 泄漏时会放大。
- 修法：反向代理层对该路径加请求/带宽限制；或对静态 token 桶内按请求数限流。

### P3-4 日志脱敏只覆盖进程内 `uvicorn.access`
- 位置：`backend/src/main.py:632-668`（仅给 `uvicorn.access` 日志器挂 filter；正则 `_C6_TOKEN_IN_LOG_RE` 只处理 token 在路径段的形态）。
- 事实：静态 token 在 iframe URL 路径段（设计使然），应用内日志已脱敏且有测试；但反向代理（Caddy `log`）会记录完整 URL（文档 §10 已承认）。另：正则对 `/c6/sdk.js` 这类单段路径可能误伤（`sdk.js` 被拆成 `sdk.j<redacted>` 之类），仅观感问题。
- 建议：部署清单加"关闭/脱敏该路径 access log"；正则锚定 `/{token}/{rest}` 两段以上形态。

### P3-5 game-demo：最高分读改写竞态、限流与保存频率不匹配、429 重试放大
- 位置：`backend/tests_plugins/game-demo/__init__.py:55-61,141-169`；`ui/app.js:38-84`
- 事实/影响：
  1. `post_score` 是 `读 best → 比较 → 写`，非原子；两个标签页并发提交不同分数时，低分后写可把最高分**改小**（数据退化，非安全）。
  2. `app.js` 每 1.2s 合并一次保存 → 快速连击时理论写入可达 ~50 次/分钟 > 宿主 30 次/分钟；命中 429 后 3s 重试一次、且 429 不占桶（`c6.py:577-579`）——最终能恢复，但快速游戏时会看到持续 429/丢保存。
  3. SDK 只在 401/403 重试写接口，`text/plain` 网络失败不重试；game-demo 自己的 `pendingScore` 重试不会重复写（同值幂等），当前无重复写风险——但这是 game-demo 自己保证的，不是宿主保证的。
- 建议：插件数据用"仅当更大才写"的原子条件更新（数据层 CAS）或在宿主侧提供 `api.data.max` 语义；demo 节流放宽到 >2s 或改为只在游戏结束时保存一次。

### P3-6 CORS loopback 正则 + `allow_credentials=True` 的残留（相邻问题，非 C6 引入）
- 位置：`backend/src/main.py:92-127`
- 事实：`_CORS_LOOPBACK_ORIGIN_RE` 放行 `http(s)://127.0.0.1:<任意端口>`/`localhost:<任意端口>`/`[::1]`，且 `allow_credentials=True`。桌面模式绑 `127.0.0.1`，本机其它 web 应用/开发服务器（同 site）可带 cookie 读取全部 **GET** 会话接口（`/api/v1/plugins-ui/pages` 等）。
- 为什么 C6 的 token 铸造没被顺走：`POST .../c6/{id}/index` 会过 `main.py:330-337` 的 Origin/Host 同源检查（跨端口 netloc 不等 → 403），所以恶意本地页面无法用 CORS 直接换 token。**但**只要本地页面能触发同源请求（或存在宿主 XSS），这条就是会话读数据面。
- 建议：桌面模式不需要 CORS，按环境关闭；dev 模式把 loopback 端口收紧到实际 dev 端口。

### P3-7 审计与体积边界的小问题
- `backend/src/api/plugin_ui.py:229-250`：审计只有 plugin/page/route/method/status/耗时，**无调用者身份**（与 P1-3 同源问题）；`invalid_token` 只记 `plugin=-`，无法追攻击来源（无 IP）。文档 §10 已列"只写进程日志、不落库、无告警"。
- `c6.py:365-375` `_check_expiry` 允许签名 token 的 `e` 到 `now + ttl_cap + 60`（宽限 60s）。签名不可伪造，仅影响"实现写错签长生 token"的回归范围，P3 记录。
- `c6.py:281` 后缀计算写法绕（`rsplit` 嵌套），可读性风险，非安全。

---

## 已排除 / 误报（已核对，不作为问题）

| 检查项 | 结论 | 依据 |
|---|---|---|
| token 伪造/篡改/多 base64 表示/版本错 | 已排除 | `c6.py:316-362` 严格 base64url 规范编码 + `hmac.compare_digest`；`test_plugin_c6_sdk.py:247-260` |
| 跨 kind（static↔rpc）串用 | 已排除 | `c6.py:456,527` kind 严格判；测试 `:263-272` |
| 跨 plugin / 跨 page / 跨 bundle 前缀 | 已排除 | `c6.py:458,471,529-541` + RPC 端点 `plugin_ui.py:431-438`；测试 `:426-445` |
| 静态 token 路径穿越（`..`/`%`/反斜杠/绝对路径/尾点/Win32 保留名/junction/symlink） | 已排除 | `c6.py:204-262,604-659`；v1 测试 `test_plugin_c6.py:142-216,320,696-729` |
| RPC route 精确匹配绕过（大小写/尾斜杠/参数/路径穿越/编码） | 已排除 | `plugin_ui.py:444-477`：`path == route` 精确比较 + method 大写后在注册 methods 内；route 只做字典键，不拼文件系统。`/ping/`、`/ping?x=1`、`../ping` 均 400/404（测试 `:391-409`） |
| GET/POST/PUT/DELETE 与 registry 注册差异 | 已排除为安全问题 | 只允许 `c6.RPC_METHODS` 且须与注册方法精确匹配；签名/参数注入差异会 `TypeError` → 200 `ok:false`（非鉴权问题）。P3 记录：RPC 绕过 FastAPI 参数注入，handler 若依赖 `Request`/Query 注入会运行期失败 |
| 插件停用/卸载/页面移除后旧 token 继续可用 | 已排除 | 每次 RPC 用当前 registry 快照 `c6_page_entry` 重新判 trust/permission/page/bundle；测试 `:443-455` |
| CSP `connect-src 'self' + 同源` 引入外部域 | 已排除 | `plugin_ui.py:63-93` 只加请求实际 origin；`script-src` 无 `data:`/外域，`frame-src/object-src/form-action/base-uri` 全 none；`sandbox allow-scripts` 响应头级 sandbox 对直接打开 URL 也生效 |
| `ACAO: null` 单独构成未授权 CSRF/数据泄漏 | 排除（但见 P2-5 放大器） | RPC 无 cookie 鉴权，token 在 HMAC body 里，跨站页面无法替受害者生成；`ACAO: null` 只对 opaque origin 生效 |
| 请求/响应体积、method、token 长度、handler 异常可读化 | 基本有效 | 64KB/256KB/route 256/token 1024 均判；异常/不可序列化转 200 `ok:false`（防 SDK 重试写接口）；**例外**：chunked 读入 P1-2、深 JSON P2-2 |
| 审计日志记录 token/body | 已排除 | `plugin_ui.py:229-250` 只记元数据；测试 `:534-548`；异常只记 `type(exc).__name__` |
| token 进 URL / Referrer / 浏览器缓存 | 静态 token 进 URL 是设计（相对子资源），已配 `Referrer-Policy: no-referrer` + `Cache-Control: no-store` + uvicorn 脱敏；RPC token 不进 URL。**RPC token 经 postMessage 泄露见 P1-1** | `plugin_ui.py:190-209,595-606`；`main.py:632-668`；C6Frame iframe `referrerPolicy="no-referrer"` |
| `Access-Control-Allow-Credentials` 误带 | 已排除 | RPC 响应不设 ACAC；全局中间件在无 ACAO 时删 ACAC（`main.py:130-143`） |
| 插件 bundle MIME/源码泄露 | 已排除 | `c6.py:106-115` 6 种 MIME 白名单（`.json` 允许，但需在 bundle 子目录且非 `plugin.json/config.json/state.json`）；`data/` 等根部保留名双层黑名单 |
| 前端 `validateEntry` 入口校验 | 已排除 | `C6Frame.tsx:133-171` 校验 plugin/page/url 前缀/两个 token/sid/height |
| 前端 toast/resize/openRoute 注入（DOM/XSS） | 已排除（除 P3-1 路径绕过） | toast 走文本节点；高度夹 [120,2000]；openRoute 仅交给宿主路由/location.assign 且只允许同源 `/plugins/` 前缀（编码点段见 P3-1） |
| 卸载清理/并发刷新合并 | 已排除 | `C6Frame.tsx:254-262,270-300` 有 seq 失效 + refreshPromise 合并；测试 `:326-338` |

---

## 对作者安全声明的逐条核对

| 声明（出处） | 核对结果 |
|---|---|
| "RPC token 只经 postMessage 注入 SDK，不写 URL、不写日志"（`c6.py:38-41`） | **部分不成立**：确实不进 URL/应用日志，但会被宿主在**每次 iframe load** 时发给当前文档（P1-1）；且 bundle 内任意脚本都能通过 `message` 监听拿到（"只在闭包"不成立） |
| "两种 token 都不绑定会话：登出后 TTL 内仍可用，属已知残余风险"（`c6.py:43-48`） | 事实成立，但**不应按"已知风险"接受**：这与"RPC 是会话能力"矛盾，登出不是边界；建议按 P1-3 修 |
| "刷新复用同一 sid，避免靠换 sid 绕过限流"（`plugin_ui.py:280-285`） | 只对宿主自己的刷新成立；sid 由客户端在 index 时自选（P2-1） |
| "connect-src 从 none 放宽为 self + 同源，没有外部域" | 成立；但 CSP 不拦 iframe 自导航（作者 §10 已承认静态 token 外带），P1-1 进一步说明 RPC token 也会被重新注入 |
| "错误文案不包含 token/不让探测者枚举插件"（`plugin_ui.py:571` 注释） | token 不泄露成立；**插件/信任态枚举不成立**（P2-4 的 403/404 状态码差） |
| "服务进程重启旧 token 全失效；reload 不轮换密钥" | 成立 |
| "handler 异常/返回值不可序列化 → 200 ok:false，避免 SDK 误重试写接口" | 成立且设计正确 |
| "SDK 用 text/plain 简单请求，不触发 CORS 预检；ACAO null 是必要且不放大能力" | 简单请求成立；"不放大能力"在 token 泄漏前提下**不成立**（P2-5） |

---

## 测试盲区（现有 31 + 17 全绿，但覆盖不到本轮 P1/P2）

1. **无真实浏览器/CORS 验证**：`C6Frame.test.tsx` 是 jsdom，`MessageEvent.source` 是手工塞的；`Origin: null`、简单请求实际不预检、`postMessage` 到 opaque origin、跨源导航后 load 事件，全部未实测。建议至少一组 Playwright：真实 Chromium 里跑 iframe + RPC + 外部导航。
2. **P1-1 无回归测试**：没有"iframe 二次 load/跨源导航后是否仍注入 token"用例，且现有测试把 `targetOrigin === "*"` 写死为预期。
3. **P1-3 无测试**：RPC 测试都在无会话的 `_client()` 上跑；没有"登出后 token 仍可调"、"换账号后 token 打到新账号"、"handler 实际以哪个用户执行"的用例（后者当前设计下无法用测试保证）。
4. **P1-2/P2-2 无测试**：没有 chunked/无 Content-Length 大 body、深嵌套 JSON、超长 URL 的用例。
5. **并发/重复写**：没有并发刷新（多个 `c6.token` 同时到）、两标签页同插件、401/403 重试与写接口组合的用例。
6. **Windows/Android**：路径别名/保留名有单测但未在 Windows 真机跑 C6 全链路；Android WebView 的 sandbox/postMessage/fetch 行为未实测（作者文档 §10 也承认）。
7. **信任台账真实路径**：SDK 测试全部 `monkeypatch trust_of` 为 `verified`，没有走真实 install ledger / official 签名路径的 C6 用例。
8. **限流**：只测了"30/分钟"原语与端点 429，没有测"坏 token/坏 route 不计数"的绕过面。

---

## 最后结论

**能不能交付：按当前安全声明"RPC token 只在 SDK 闭包里、iframe 页面拿不到、登出即失效"——不能交付。** token 原语和 RPC 的 route/权限门是好的，但"token 保密性"这一条被宿主自己的 `onLoad` 重发机制推翻，且 RPC 端点存在无鉴权的资源上限缺口。若产品定位只是内置/审核过的官方插件 demo（game-demo），风险可控；一旦按现状开放给 `verified`（sha256 即可）外部 C6 插件，P1-1 就是可被第三方页面利用的真实数据通道。

**必须修（阻塞交付）**
1. **P1-1**：`C6Frame` 只在首次/宿主预期 load 注入 token；非预期 load 视为被导航 → 失败/重建 iframe；`c6.token` 刷新绑定一次性握手 nonce。并改掉"token 不可被文档内脚本看到"的文档表述。
2. **P1-2**：RPC body 流式读取、超 64KB 立即 413（含 chunked / 无 Content-Length），反向代理同步加 body 上限。
3. **P1-3**：RPC token 绑定会话（或服务端 sid→会话映射），RPC 端点校验会话仍有效且用户一致；登出/换账号立即失效。

**同批建议修**：P2-1（限流前移 + 未鉴权/坏 route 计数 + sid 服务端生成）、P2-2（catch `RecursionError`/限深）、P2-3（RPC handler 独立 executor + 熔断）、P2-4（统一失败状态码）、P2-5（文档与二级约束）。

**可以接受并记录**：P3 全部；其中 P3-1（openRoute 编码点段）、P3-5（game-demo 竞态）建议随手修。
