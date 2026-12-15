# 知拾「侧栏动态入口 + 插件市场审核后台」对抗式审计报告

> 审计对象（本轮两个交付）：
> - **A. 插件页面侧栏动态入口（前端）**：`frontend/src/features/settings/pluginNav.ts`、
>   `frontend/src/components/layout/Sidebar.tsx`、`frontend/src/features/settings/pluginNav.test.ts`、
>   `frontend/src/components/layout/Sidebar.pluginNav.test.tsx`、`docs/plugins/plugin-nav.md`
> - **B. 插件市场审核后台（plugin-server）**：`plugin-server/app/admin.py`、`plugin-server/app/main.py`、
>   `plugin-server/tests/test_admin.py`
>
> 审计立场：**对抗式**。不采信作者自述和「测试全绿」，只认代码、只读运行结果、文档承诺。
>
> 审计方式：只读代码 + 只读命令 + stdin 一次性探测（python / 临时 FastAPI 应用），
> **未改任何代码、未做 git 操作；本文件是本次唯一新增文件。**
> 行号均来自当前工作区。

---

## 0. 结论（先给答案）

**未发现 P0。** 侧栏入口的注入/路由穿越面基本堵死（上游白名单 + 后端正则 + 前端二次过滤），
审核后台的认证判定、XSS、CSP、SQL 注入也没有找到可直接利用的绕过——这两块实现质量高于平均。

但两个交付的**证据链和边界都有明显缺口**：

- **侧栏（A）可以交付**，没有 P0/P1；两个 P2 是「每切一次页就重新拉一次接口 + 侧栏分组闪一下」和
  「同页内启停/卸载插件不刷新」，都是低风险局部改动。
- **审核后台（B）在「只监听 127.0.0.1 / 单人内网运维」的前提下可以交付**；一旦按 README 设想的
  「独立部署 + HTTPS 反代给值班同学用」，**必须先修 B-P1-1，并处理 B-P2-1/2/3**，否则
  `Secure` 会静默丢失、登出后会话 8 小时内仍可重放、登录端可无限暴力尝试。
- **B 的「17 例测试全绿」在本机不成立**：没有 PostgreSQL 时 `test_admin.py` 整模块 skip
  （本次实测 `1 skipped`），这 17 例在本次审计里**一条都没有真正执行**（见 §1）。

| 编号 | 级别 | 一句话 |
|---|---|---|
| B-P1-1 | P1 | `Secure` 由 `request.url.scheme` 决定（`admin.py:829`）；HTTPS 反代不在 `FORWARDED_ALLOW_IPS` 白名单（容器/异地反代默认不在）时 scheme 仍是 `http`，会话 cookie **静默不带 Secure**，与 README 承诺相反 |
| A-P2-1 | P2 | Sidebar 是每个页面各自渲染的，切页即重挂载：每次导航都重新 `GET /api/v1/system/plugins`，且「插件页面」分组先消失再出现（布局跳动）；文档「保留上一次成功条目」跨挂载不成立 |
| A-P2-2 | P2 | 只监听 `window focus`：在 `/plugins` 页里启停/卸载插件后（同页、焦点未离开）侧栏不刷新，残留入口只能靠切页/重新聚焦清理 |
| B-P2-1 | P2 | 登出只删浏览器 cookie，服务端无会话状态：**登出后旧 cookie 仍可重放到 8h 过期**（本次实测重放返回 200） |
| B-P2-2 | P2 | 登录接口无限流、无锁定、无失败审计；管理员 token 无强度校验（`admin_token` 直接来自环境变量） |
| B-P2-3 | P2 | 默认 `PLUGIN_SERVER_ADMIN_TOKEN`/`HMAC_SECRET` 无 fail-fast；且 `upsert_seed_user` 对已存在用户**不更新 token_hash** → 轮换管理员 token 不生效、泄漏的旧 token 永久有效 |
| B-P2-4 | P2 | 下架/审核状态机有洞：`revoke` 只撤 `latest_version_id`（其它 approved 版本仍是 approved），而 `approve` 无条件把插件改回 `active` → 新版本一过审，已下架插件和此前已批准版本全部复活；后台也没有 revoked 视图 |
| B-P2-5 | P2 | 公开接口 `GET /api/v1/plugins/{id}` 把 `review_note`（内部审核备注）下发给匿名用户（`main.py:62,117-135`） |
| B-P2-6 | P2 | 审核 JSON 接口（reviews/stats）没有 `Cache-Control: no-store`，HTML 页面却有；含 uploader_id/sha256 的队列可能被浏览器/代理缓存 |
| B-P2-7 | P2 | 驳回/下架备注**服务端不强制**（`main.py:306,352`）：UI 必填，curl 可空备注驳回；设计文档 T3/T6 要求理由必填，审计记录因此可为空 |
| B-P2-8 | P2 | 测试脚手架：`main.py:449` 模块级 `create_app()` 在 **import 时连库建表/seed**，`test_admin.py:22` 用 `setdefault` 不覆盖已存在的 `PLUGIN_SERVER_DATABASE_URL` → 环境里若残留生产连接串，跑测试会连生产库建表/写默认账号 |

P3 共 26 条（A 8 条在 §2 末尾、B 18 条在 §3 末尾）；「已排除/误报」单列于 §4，测试盲区见 §5。

**交付门槛（必须修哪几条）**

| 部署形态 | 结论 | 必须先修 |
|---|---|---|
| A 侧栏入口 | **可交付** | 无强制项；建议同轮修 A-P2-1、A-P2-2 |
| B 审核后台仅 `127.0.0.1` 单人使用 | **可交付** | B-P2-3（默认凭据/轮换）、B-P2-7（审计备注）；要用「下架」则 B-P2-4 必须修 |
| B 审核后台对外网 / HTTPS 反代（README 的既定用法） | **不可交付** | B-P1-1、B-P2-1、B-P2-2 + 上面 3 条 |
| 测试口径 | **不成立** | 不能在无 PG 的机器上用「17 例通过」作为认证安全证据；需在 CI 里真跑并补 §5 的用例 |

---

## 1. 审计基线与证据

### 1.1 只读测试（作者自述的核对）

```text
# 前端（工作目录 frontend/）
npx vitest run src/features/settings/pluginNav.test.ts src/components/layout/Sidebar.pluginNav.test.tsx
→ Test Files 2 passed / Tests 23 passed（pluginNav 15 + Sidebar 8，与交付说明一致）

# 后端（工作目录 plugin-server/，项目根 .venv）
python -m pytest tests/test_admin.py -q
→ 1 skipped（没有 PLUGIN_SERVER_TEST_DATABASE_URL / 本机无 PostgreSQL）
```

**结论：侧栏 23 例属实且全部通过；审核后台 17 例在本机被整模块 skip，本次审计没有拿到
任何一条来自这 17 例的执行证据。** `tests/test_admin.py:20-27` 的 skip 分支使 CI 里没有 PG 时
「测试全绿」是假象；同时 `test_admin.py:127-146` 的函数名写着 `secure_cookie_attributes`，
**却根本没有断言 `Secure` 属性**（只查 HttpOnly/SameSite/Path/Max-Age）——这正是 B-P1-1
能带病过测试的原因。

`npx tsc -b` 未运行（会产生 `.tsbuildinfo` 构建产物，与「只读」约束冲突），类型层面只做了静态阅读。

### 1.2 stdin 只读探测（本报告一手证据）

1. **会话解析/伪造**（直接 import `app.admin`，不连库）：
   - 过期、篡改、空 user_id、`uid` 含 `.`（→4 段）全部拒绝；`hmac` 用 `compare_digest`。
   - `expires_at` 解析偏宽松：`+1000`、`1_000`、` 1000`、阿拉伯数字 `١٠٠٠` 都被 `int()` 接受，
     但签名按整数算，**不等价于绕过**（需要密钥）。
   - **默认密钥可直接造会话**：`sign_session("dev-hmac-secret", "anyid", now+100)` →
     `verify_session("dev-hmac-secret", …)` 返回 `anyid`（是否可利用见 B-P2-3）。
2. **FastAPI 请求体处理**（真实 `Body`/`dict` 形态）：`application/json` → 200；
   `text/plain` / `x-www-form-urlencoded` / `multipart/form-data` → **全部 422**。
3. **用假 DB 跑真实 `create_admin_router` + 真实 `make_admin_auth`**：
   - `Set-Cookie`（http）：`HttpOnly; Max-Age=28800; Path=/; SameSite=lax`；
     （https）：同上 **+ `Secure`** → 证明 Secure 完全取决于 ASGI `scheme`。
   - 登录 → 登出 → 拿旧 cookie 重放 `GET /api/v1/admin/reviews` → **200（未吊销）**。
   - 非管理员 Bearer → 403；非管理员 cookie → 403；无效 Bearer → 401；
     `Bearer(dev) + 管理员 cookie` → 403（Bearer 优先、不回退）；`Basic + 管理员 cookie` → 401。
   - **CSP**：两次 `GET /admin` 的 nonce 不同（22 字符 base64url）；`style/script` 均带同一 nonce；
     `Cache-Control: no-store`；**无** `Strict-Transport-Security`、**无** `X-Frame-Options`
     （`frame-ancestors 'none'` 已覆盖现代浏览器）。
   - 登录页 401 + HTML；管理员 Bearer 访问 `/admin` → 200 控制台；非管理员 Bearer → 401 登录页。
4. **XSS 渲染探针**（直接调 `_pending_row` / `_render` / `_login_page`）：
   - `<img src=x onerror=…>` → `&lt;img …&gt;`；`" onmouseover="` 属性逃逸被 `html.escape(quote=True)` 吃掉；
   - 用户数据里写 `__NONCE__ __STAT_PENDING__` 不会被 `_render` 二次替换（单遍 `re.sub`，安全）；
   - 登录页实测无 `__X__` 残留；控制台 `_dashboard_page` 的 16 个占位符一次性全部传入，
     假 DB 渲染 `GET /admin` 返回 200 且模板正常。
5. **uvicorn 代理头默认值**（本机 0.54.0 源码）：`proxy_headers=True`，
   `forwarded_allow_ips` 默认读 `FORWARDED_ALLOW_IPS`，未设时 `"127.0.0.1,::1"`。

---

## 2. A. 侧栏动态入口（前端）

### A-P2-1 切页即重挂载：每次导航重复拉 `/api/v1/system/plugins`，侧栏分组闪烁

**位置**

- `frontend/src/components/layout/Sidebar.tsx:172`（`useState({items:[],total:0})` 初值）、
  `:188-194`（挂载时 `queueMicrotask(loadPluginNav)`）。
- `frontend/src/routes/index.tsx:104-127`：每个路由元素都是「`RequireServer` + 具体页面组件」，
  `AppShell`/`Sidebar` 在页面组件内部渲染（如 `frontend/src/components/layout/AppShell.tsx:90`，
  `PluginPage.tsx:164`，`PluginsPage.tsx:736`，全仓 38 处 `<AppShell`）。
- `docs/plugins/plugin-nav.md:109`（「组件挂载时一次」）、`:115`（「请求失败静默，保留上一次成功的条目」）。

**触发条件**：用户正常点侧栏切换任意页面。路由元素类型不同 → React 必然卸载旧页面子树、
挂载新页面子树 → `Sidebar` 新实例、`pluginNav` 回到空初值 → 再发一次请求。

**影响**

1. 每次切页多一次 `/api/v1/system/plugins`（该接口要遍历全部内置/外部插件、对 C6 页面做静态文件
   解析，并不廉价；在 `/plugins`、`/plugins/:id/page/:name` 页里还会和页面自己的
   `getPlugins()` 重复请求同一接口）。
2. 有插件页面的用户，每次切页都会看到「插件页面」分组先消失、约一帧~几百 ms 后再出现在
   「个人」之前 → 「个人」分组上下跳一次；慢网络下更明显。
3. **文档第 115 行的承诺只在单次挂载内成立**：切页后新实例没有上一次数据，
   此时接口若失败，之前显示的入口会**直接消失**（不是保留）。

**建议修法**：把插件状态提到模块级缓存（stale-while-revalidate：模块变量里留最后一次
`PluginsStatus`，`Sidebar` 初值直接读缓存，挂载只做后台刷新）；或把 `AppShell/Sidebar` 提到
路由布局层（`<Route element={<AppLayout/>}>`）避免逐页重挂载。缓存修法同时能消掉重复请求和闪烁。

---

### A-P2-2 同页内启停/卸载不刷新，「残留入口」点击只有错误页兜底

**位置**：`Sidebar.tsx:195-198`（只监听 `window focus`）；`docs/plugins/plugin-nav.md:104-122`（刷新时机）；
`frontend/src/features/settings/PluginsPage.tsx:182`（`setPluginEnabled` 成功后只改本页 state）、
`:210`（`uninstallPlugin` 同上）、全仓无 `plugin*` 变更后 `window.dispatchEvent`。

**触发条件**：用户在 `/plugins`（或 `/plugins/market`）**同一个标签页**里停用/卸载插件，
然后直接点侧栏那个已失效的插件页面入口（尚未触发 focus）。

**影响**

1. 侧栏残留条目在「不切走再切回」期间一直显示，用户会以为入口可用；
2. 点击后 `PluginPage.tsx:66-92` 先 `getPlugins()`：插件已卸载 → 「插件不存在或未加载」；
   插件只是停用 → `pages=[]` → 「这个插件没有声明页面」（文案误导，实际是停用）；
3. 由 A-P2-1 可知切页会重新挂载并刷新，**但已经落到错误页**，用户需要自己再点一次。

**建议修法**：`PluginsPage` 的启停/卸载/安装成功回调里 `window.dispatchEvent(new Event("plugins-changed"))`，
Sidebar 监听同一事件（文档 `plugin-nav.md:119-121` 已经写出这个方案，只是没做）；兜底再监听
`document.visibilitychange`。成本一行。

---

### A-P3（侧栏）

| 编号 | 位置 | 触发/影响 | 建议修法 |
|---|---|---|---|
| A-P3-1 | `pluginNav.ts:131-140` | `isPluginUsable` 只排除 `enabled===false`、`state` 为 `failed/blocked`；`state==="loading"/"queued"` 且 `enabled` 缺失/true 时仍会生成条目。当前后端 `enabled` 由 `_apis` 派生、加载中为 false，所以只是「依赖后端不变量」的防御缺口 | 明确只放行 `enabled===true`（旧后端兼容改为 `enabled !== false && state !== "loading" && state !== "queued"`），并把不变量写进注释 |
| A-P3-2 | `pluginNav.ts:201-212` + `Sidebar.tsx:213-217` | 两个不同插件同名（或同插件两页同 `title`）时，`label` 完全相同、折叠态 `title` 也相同，用户无法区分；`label` 不包含 `plugin_id`/来源 | 同名冲突时追加 `plugin_id` 后缀或 `title` 工具提示；`NavItem` 加 `title` 字段 |
| A-P3-3 | `pluginNav.ts:111-114`（注释「都编码，防止特殊字符把路径带歪」）、`docs/plugins/plugin-nav.md:99` | **声明不准确**：`encodeURIComponent("..") === ".."`，本来就不会编码 `..`；真正拦住 `/plugins/../../x` 的是 `isSafePluginId` 与 `PAGE_NAME_RE`（`pluginNav.ts:74,134`）以及后端 `external._ID_RE`/`pages.PAGE_NAME_RE`。函数本身被单独复用时没有防护 | 要么在 `pluginPagePath` 内再断言 id/pageName 合法（不合法抛错/返回 null），要么把注释与文档改成「调用方必须先过滤，编码只防 `/`、空格、中文」 |
| A-P3-4 | `pluginNav.ts:127` | `title.includes(plugin)` 用子串判断「已包含插件名」；插件名很短（如 `a`、`AI`）时会误吞前缀，`生词本` vs `生词本进阶` 这类正常组合也可能展示成不像预期 | 改成 `title === plugin \|\| title.startsWith(plugin + " ") \|\| title.startsWith(plugin + "·")` 之类的白名单式判断 |
| A-P3-5 | `Sidebar.tsx:175-186` | 请求不可取消；`seq` 只决定「接不接受结果」——先发的请求若在后发请求失败后返回，会被丢弃（成功结果白扔）；`focus` 连续触发无去抖；卸载清理后微任务里仍会发一次请求 | 加 `AbortController`（`request()` 目前不支持 signal，可给 `getPlugins` 加可选参数）或 300ms 去抖；失败时不要无条件丢弃更早的成功响应 |
| A-P3-6 | `Sidebar.tsx:176-182` + `PluginPage.tsx:66` + `PluginsPage.tsx:73` | 同一会话里侧栏、插件页、插件设置页各自 `getPlugins()`，无共享缓存；插件页一次打开会打两次同一接口 | 与 A-P2-1 的模块级缓存合并解决（`useSyncExternalStore` 或 SWR 式封装） |
| A-P3-7 | `Sidebar.tsx:26-36,267-299` | a11y：「插件页面」分组标题是普通 `div`，不与列表做 `aria-labelledby` 关联；折叠态可访问名只剩 `title`（与现有导航一致，非新增问题）；分组动态出现/消失无 live region，屏幕阅读器不会感知 | 给分组容器加 `aria-label`，或把标题与列表用 `aria-labelledby`/`aria-describedby` 关联；折叠态保留 `title` 即可 |
| A-P3-8 | `pluginNav.test.ts` / `Sidebar.pluginNav.test.tsx` | 见 §5 测试盲区（竞态、卸载、重挂载、超限当前页、同名、a11y 全未覆盖） | 补用例 |

> 补充（非缺陷但要知道）：在 `/plugins` 页里点「更多」不会额外拉数据；「更多」用 `end:true`，
> 在插件页面不会高亮（`Sidebar.tsx:219-221`，已由 `Sidebar.pluginNav.test.tsx:124-145` 覆盖）。

---

## 3. B. 插件市场审核后台（plugin-server）

### B-P1-1 HTTPS 反代下 `Secure` 会静默丢失（cookie 可被明文请求带出）

**位置**：`plugin-server/app/admin.py:829`（`secure=request.url.scheme == "https"`）；
`plugin-server/README.md:77`（「HTTPS 访问时自动加 Secure」）；
`plugin-server/tests/test_admin.py:127-146`（测试名含 secure、实际未断言 Secure）；
`plugin-server/README.md:26-33`（启动方式只有 uvicorn，完全没有反代/`--forwarded-allow-ips` 说明）。

**触发条件**：按 README 的思路把市场服务器放到 HTTPS 反代后面运行，且反代来源 IP 不在 uvicorn
`FORWARDED_ALLOW_IPS` 白名单里——**容器网络（Caddy/nginx 在另一个容器或另一台机器）就是这种
情况**，uvicorn 的默认白名单只有 `127.0.0.1,::1`（本机 uvicorn 0.54.0 源码确认）。此时
`X-Forwarded-Proto: https` 不被信任、`request.url.scheme` 仍是 `http`，签发的会话 cookie
**没有 `Secure`**；本次探测已用 http/https 两个 base_url 复现出同一条 Set-Cookie 有无 `Secure` 的差别。

**影响**：管理员浏览器会把这个 cookie 带到任何指向该主机的 `http://` 请求上（用户手输 http、
被降级链接、同主机的明文探活、MITM 劫持的 http 子资源等）。8 小时有效的管理员会话以明文出网
即可被截获，直接等价于管理员权限。同时与 README 的承诺相反，测试也测不出来。

**建议修法**（任一，建议全做）：

1. 配置化：`Settings.secure_cookies: bool = True`（生产默认 true；本地 http 开发显式关），
   `secure=settings.secure_cookies`；或 `secure=settings.secure_cookies or request.url.scheme == "https"`；
2. 文档写清反代要求：`uvicorn --proxy-headers --forwarded-allow-ips=<代理IP>` 或
   `FORWARDED_ALLOW_IPS`，并给出 Caddy/nginx 的 `X-Forwarded-Proto` 配置；
3. 测试补 `TestClient(app, base_url="https://testserver")` 断言 `Secure` 存在、http 下按配置断言；
4. 加 HSTS（反代层或应用层）。

---

### B-P2-1 登出不吊销会话：旧 cookie 8 小时内仍可重放

**位置**：`admin.py:54-60`（会话值是纯 `uid.exp.sig`，无随机、无服务端状态）；
`admin.py:63-87`（verify 只验 HMAC 与过期）；`admin.py:834-841`（logout 只 `delete_cookie`）；
`admin.py:16-19` 的注释与 README 给人的「登录/退出」直觉不一致。

**触发条件**：攻击者拿到一次有效管理员 cookie（共享电脑、排障时导出的 cookie、日志/代理里泄漏、
浏览器同步），管理员随后点了「退出登录」。

**影响**：退出后旧 cookie 仍然通过校验（本次实测：登出后重放 → **200**），直到 8h 过期或
`PLUGIN_SERVER_HMAC_SECRET` 轮换（那会让全部会话一起失效）。对高权限后台来说「无法吊销单个会话」
是明确短板。

**建议修法**：会话改为 `secrets.token_urlsafe` 的 opaque id，服务端存
`admin_sessions(id_hash, user_id, expires_at, revoked_at)`（或复用 DB `users` 加 `session_version`），
logout 删除/标记；角色撤销已经靠「每请求回库」实现（保留即可），opaque 会话只是补上
「单个会话可被吊销」这一块。

---

### B-P2-2 登录接口无限流、无锁定、无失败审计

**位置**：`admin.py:805-818`（`POST /api/v1/admin/login` 每次尝试 = 一次 token 哈希 + 一次 DB 查询，
无任何计数/延迟/锁定/日志）；`config.py:37-39`（token 直接来自环境变量，无长度/强度校验）。

**触发条件**：`/api/v1/admin/login` 对公网可达，攻击者在线穷举管理员 token（或用泄漏的短 token 字典）。

**影响**：在线暴力破解无任何摩擦；单次尝试成本极低（sha256 + 参数化查询），且成功即拿到 8h
管理员会话。另外登录成功/失败都没有审计记录，事后无法发现爆破。

**建议修法**：按 IP + 全局双维度限流（slowapi 进程内即可，设计文档 §5.5 已经列了限流方案）；
失败计数 + 指数退避/锁定；写一条登录审计（时间、结果、来源 IP hash）；启动时拒绝
`admin_token` 长度 < 16 或仍是默认值（与 B-P2-3 合并）。

---

### B-P2-3 默认凭据/密钥无 fail-fast，且 seed 逻辑让「轮换」失效

**位置**：`config.py:37-39`（`PLUGIN_SERVER_ADMIN_TOKEN`/`DEV_TOKEN`/`HMAC_SECRET` 缺省
`dev-admin-token`/`dev-user-token`/`dev-hmac-secret`）；
`main.py:73-74`（每次启动 `upsert_seed_user`）；
`db.py:131-139`（按 name 查到已存在用户就 `return existing`，**不更新 token_hash / is_admin**）。

**触发条件/影响**

1. 生产忘设环境变量 → 任何人都能用 README 里写明的 `dev-admin-token` 登录（且无需猜测），
   HMAC 默认密钥也公开在源码里；应用没有任何启动告警/拒绝。
2. 更隐蔽的运维陷阱：token 一旦落库，**再改 `PLUGIN_SERVER_ADMIN_TOKEN` 不会更新 DB 里的 hash**：
   新 token 登录不上（管理员被锁死），旧 token（可能已泄漏）却永久有效；`is_admin` 同理不会
   随环境变量变化。这与「撤销管理员权限后旧 cookie 立刻失效」的良好设计形成反差。

**建议修法**：启动时若 `admin_token`/`hmac_secret` 等于默认值 → `raise RuntimeError`（或至少醒目
WARNING）；`upsert_seed_user` 改成真正的 upsert（`ON CONFLICT(name) DO UPDATE SET token_hash=…,
is_admin=…`），并在 README 写明轮换流程与「轮换 HMAC_SECRET 会让所有会话失效」。

---

### B-P2-4 下架/审核状态机：下架可被「新版本过审」静默复活，且只撤最新版本

**位置**：`main.py:346-366`（revoke）：
`UPDATE plugins SET status='revoked'` 后**只**把 `latest_version_id` 对应的版本置 `revoked`；
`main.py:319-335`（approve）：过审后 `if latest is None or 新版本>=latest: UPDATE plugins SET
latest_version_id=?, status='active'` —— **不检查插件当前是否 revoked**。

**触发条件/影响**

1. 管理员下架插件 P（`status='revoked'`，latest=v2 revoked）。开发者立刻上传 v3（上传路径对 revoked
   插件没有任何限制），待审队列里出现 v3；值班同学只看到「待审版本」，不知道这个插件刚被下架，
   点「通过」→ 插件变回 `active`、v3 可直接下载，**下架被静默撤销**。
2. 更糟的是 revoke 只撤 latest：若 P 曾批准过 v1 和 v2，下架只把 v2 置 revoked，v1 仍是 approved。
   一旦因 1) 复活，v1（可能正是恶意/有问题的版本）也重新可下载，而此时「下架该插件」的审计里
   没有任何痕迹说明 v1 被重新上架。
3. 后台 UI 只有「待审/已通过/已驳回」三个 tab（`admin.py:424-431`），没有 revoked 视图，
   也没有在 pending 行上提示「该插件当前已下架」——审核员根本没有判断依据。

设计文档明确要求另一种语义：`docs/plugin-server-research.md:278`「revoked = 整个插件下架（安全事件）：
所有版本一律不可下载」、`:303` T6「下架插件：全部版本视为不可下载」。**实现与设计不一致。**

**建议修法**

- revoke：`UPDATE plugin_versions SET status='revoked' WHERE plugin_id=? AND status IN ('approved','pending')`
  （或至少 all approved），并为每个版本写审计；
- approve：前置条件加 `plugins.status != 'revoked'`（revoked 插件只能通过显式 `restore` 接口恢复，
  设计文档 T6 也预留了 restore）；
- 后台加「已下架」tab，或至少在 pending 行标出插件的当前 status；
- 补测试：revoke → 新版本上传 → 审核 → 断言插件仍不可用（现在是漏的）。

---

### B-P2-5 公开详情接口泄漏 `review_note`（内部审核备注）

**位置**：`main.py:54-64`（`_public_version` 返回 `review_note`），
`main.py:117-135`（`GET /api/v1/plugins/{plugin_id}` 匿名可访问，`versions[]`/`latest` 直接复用它）。

**触发条件**：任何一次「带 note 的通过」——目前后台 UI 的通过不带 note，但 `POST
/api/v1/admin/reviews/{id}` 的 API 允许（`main.py:305-306`），curl/自动化以及未来 UI 增强都会填。
审核员在 note 里写「这版仍有私有域名请求，先过，下版再看」这类内部判断，会原样出现在公开详情页。

**影响**：内部审核备注/风险判断公开披露，属于审核后台的信息泄漏。

**建议修法**：公开序列化去掉 `review_note`（和 `reviewed_at`），需要给 owner 看的走
`/api/v1/me/plugins`（那边本来就有 `review_note`）。

---

### B-P2-6 审核 JSON 接口没有 `Cache-Control: no-store`

**位置**：`main.py:270-297`（`/api/v1/admin/reviews`）、`main.py:368-375`（`/api/v1/admin/stats`）
均未设置缓存头；对比 `admin.py:742-752` 的 HTML 页面明确 `no-store`。

**触发条件**：共享设备/浏览器历史/公司代理缓存，或未来被 CDN 前置。

**影响**：队列响应含插件名、`uploader_id`、`sha256`、changelog，属于审核后台数据；无缓存指令时
行为依赖各层默认策略，不够可预期。

**建议修法**：给 `/api/v1/admin/*` 统一加响应头 `Cache-Control: no-store, private`、
`Pragma: no-cache`；用 FastAPI 依赖/中间件一次搞定。

---

### B-P2-7 驳回/下架备注服务端不强制（审计记录可为空）

**位置**：`main.py:306`（`note = str(body.get("note") or "")[:2000]`，reject 不校验非空）、
`main.py:352`（revoke 同样不校验）；`admin.py:674-682`（前台 `prompt` 必填只是前端校验）；
设计文档 `docs/plugin-server-research.md:300,303` 要求 T3/T6「理由必填」。

**触发条件**：绕开后台页面，直接 `POST /api/v1/admin/reviews/{id} {"action":"reject"}` 或
`POST .../revoke {}`。

**影响**：`reviews` 审计表里出现无理由的拒绝/下架记录；对「市场审核」这种需要追责的场景，
事后无法解释处置依据。后台 UI 的已驳回 tab 也不展示 `review_note`（`admin.py:236-247`），
审核员复审同一版本时看不到上次为什么驳回。

**建议修法**：服务端对 `reject`/`revoke` 强制 `note.strip()` 非空（400）；已驳回/已通过行展示
`review_note`；`reviews` 表已有 note 字段，直接用。

---

### B-P2-8 测试脚手架会连到 `PLUGIN_SERVER_DATABASE_URL` 指向的库

**位置**：`main.py:449`（`app = create_app()` 模块级执行）；`test_admin.py:20-27`
（`os.environ.setdefault("PLUGIN_SERVER_DATABASE_URL", TEST_DB)`）；`test_admin.py:46-64`
（每个用例 `DROP SCHEMA public CASCADE`）。

**触发条件**：测试机/CI 的环境里已经存在 `PLUGIN_SERVER_DATABASE_URL`（例如部署脚本 source 过生产
.env）同时又设了 `PLUGIN_SERVER_TEST_DATABASE_URL`。`setdefault` 不会覆盖已存在的值，于是
`from app.main import create_app` 触发模块级 `create_app()`，**连的是生产库**：`CREATE TABLE IF NOT
EXISTS` + `upsert_seed_user("admin", hash_token(默认token))` 直接在生产库建表并写入默认账号。

**影响**：测试运行可能污染/改写生产库（虽然建表是 IF NOT EXISTS、seed 是幂等，但这是不可接受的
测试副作用）；若 `TEST_DATABASE_URL` 本身被误配成生产库，fixture 的 `DROP SCHEMA public` 会直接
清库。

**建议修法**：`main.py` 的模块级 `app = create_app()` 改成惰性/工厂化的 ASGI 入口
（`uvicorn app.main:create_app --factory`），测试只 import `create_app`；测试前显式
`os.environ["PLUGIN_SERVER_DATABASE_URL"] = TEST_DB` 并校验二者不同；加一层「测试库名必须以
_test 结尾」的保护。

---

### B-P3（审核后台）

| 编号 | 位置 | 触发/影响 | 建议修法 |
|---|---|---|---|
| B-P3-1 | `admin.py:54-60` | 会话值明文携带 `user_id` + 过期时间且**确定性**（同一秒两次登录 cookie 相同，实测）；cookie 一旦出现在日志/排障记录里即泄漏 user_id，且无随机性无法区分会话实例 | opaque 随机 session id（与 B-P2-1 一起改） |
| B-P3-2 | `admin.py:57` + `security.py:64-66` | 同一 `hmac_secret` 同时签会话与下载 URL，无 domain separation | 派生密钥：`HMAC(secret, "session")` / `HMAC(secret, "download")` |
| B-P3-3 | `admin.py:822-830` | cookie 无 `__Host-` 前缀；`Path=/`。若挂在同一个反代的子路径（如 `/market/`）后面，cookie 会发给同主机的其它应用；同域子域可做 cookie tossing（同名 cookie 覆盖导致 401，非提权） | 用 `__Host-` 前缀（要求 Secure + Path=/ + 无 Domain）；子路径部署时按前缀限制 Path 并文档化 |
| B-P3-4 | `admin.py:115-117` | 任何非 `Bearer` 的 `Authorization` 头都会让 cookie 认证直接 401。反代/SSO 注入 `Authorization: Basic …` 的部署里，后台完全不可用；前端 JS 收到 401 会 `window.location.reload()`（`admin.py:508-511`），叠加 Header 注入会形成刷新环 | 只有能解析出 Bearer 时才走 Bearer 分支，否则回落 cookie；或在文档里明确「不要给该服务注入 Authorization」 |
| B-P3-5 | `admin.py:800-802` | 未登录的 `/admin` 用 401 返回登录页 HTML；个别代理/浏览器对 401 有特殊行为（弹认证框的条件是 `WWW-Authenticate`，目前没有，所以一般可用）。监控/健康检查也会把它当失败 | 保持 200 渲染登录页 + 由登录态决定内容，或保留 401 但在文档/监控白名单里写清 |
| B-P3-6 | `admin.py:274-279` | `_render` 对模板里**未传值**的 `__X__` 静默保留（测试靠 `re.search` 兜底）；以后加字段漏传会在生产页面露出 `__STAT_FOO__` | 渲染后显式检测未替换占位符并 `raise`（或构建期检查） |
| B-P3-7 | `admin.py:236-247,700-709` | 后台无「已下架」tab、行内不显示 `review_note`、面板不显示插件 `status`；审核员看不到处置历史（与 B-P2-4 联动） | 增加 revoked tab + 备注列 |
| B-P3-8 | `admin.py:742-752` | 无 `Strict-Transport-Security`、无 `Permissions-Policy`、无 `X-Frame-Options`（`frame-ancestors` 覆盖现代浏览器） | 反代层补 HSTS；应用补 `Permissions-Policy: camera=(), microphone=(), geolocation=()` |
| B-P3-9 | `admin.py:664-698` | 写操作按钮不禁用、无幂等键/`expected_status`：双击「通过」会发两次请求（第二次 409 的 toast 可能覆盖第一次成功提示）；双管理员并发审核无乐观锁（后端最终状态仍一致） | 请求期间禁用按钮；请求体带 `expected_status: "pending"` 并在 UPDATE 里 `WHERE status='pending'` |
| B-P3-10 | `admin.py:684-689` | 下架流程第二个弹窗是「下架备注（可选）」`prompt`，**点「取消」返回 null → `|| ""` → 继续执行下架**（确认弹窗已点过，所以不是误触主因，但行为不一致：驳回的取消是中止，下架的取消是继续） | `var note = window.prompt(...); if (note === null) return;` |
| B-P3-11 | `admin.py:145-151,759-782` | 后台首屏把三种状态的**全部**行服务端渲染进 HTML，JS 刷新也一次拉 3 个全量队列 + stats；没有分页/上限，审计积压多时页面重、审核员滚动查找 | 队列加 `limit` + 分页/游标（设计文档已经预留 `?limit=&cursor=`） |
| B-P3-12 | `main.py:117-121` | 插件被下架（`status='revoked'`）后，公开详情接口只判 `status == 'hidden'` 才 404，因此 revoked 插件的名称/版本/sha256 仍公开可见（下载已阻断） | 明确产品语义：要么 revoked 也 404，要么文档写「元数据保留」 |
| B-P3-13 | `admin.py:805-818` | 登录等 JSON 端点未限制请求体大小，未认证请求可发超大 JSON body 触发内存/CPU 消耗（反向代理通常兜底，但没有文档要求） | 反代 `client_max_body_size`；FastAPI 层对 admin body 设上限（如 64KB） |
| B-P3-14 | `admin.py:423-431,700-709` | a11y：`role="tab"` 缺 `aria-controls`、tabpanel 缺 `aria-labelledby`，无方向键漫游/roving tabindex；表格 `<th>` 无 `scope="col"` | 补齐 ARIA 关联与键盘交互 |
| B-P3-15 | `main.py:299-366` + `admin.py:788-841` | 无 `Origin`/`Sec-Fetch-Site` 校验（纵深防御，**不是可利用漏洞**，见 §4 第 9 条） | 写操作加 `Origin`/`Referer` 白名单校验，或要求自定义头 |
| B-P3-16 | `security.py:20-21` + `db.py:19` | 管理员 token 只做单次 sha256 存库（无盐/无慢哈希）；DB 一旦泄漏，弱 token 可离线爆破 | 用 `hmac(hmac_secret, token)` 或慢 KDF；加 token 强度要求 |
| B-P3-17 | `admin.py:145-151` | `_queue_rows` 用 INNER JOIN users/plugins：若上传者用户被删/数据不一致，pending 版本会**从队列里消失**却仍计入 `/stats` 的 pending 数，审核员永远看不到它 | 用 LEFT JOIN + 空值兜底，或加一致性检查 |
| B-P3-18 | `admin.py:154-165` vs `main.py:368-375` | 统计逻辑有两份实现、字段不一致（admin.py 有 approved/rejected，main.py 没有；前端 JS 用队列长度补），容易漂移 | 抽一个 `stats()` 服务函数两处复用 |

---

## 4. 已排除 / 误报

以下项经代码/探测确认**不构成**问题（或前提不成立），列出来避免下一轮重复审：

### A（侧栏）

1. **`..` / `/` / 空格 / 中文的 plugin_id/pageName 注入/路由穿越——不可达。**
   前端 `isSafePluginId`（`api.ts:1673-1676`，`^[a-z0-9_-]{1,64}$`）+ `PAGE_NAME_RE`
   （`pluginNav.ts:74`）先过滤；后端 `external._ID_RE`、`pages.PAGE_NAME_RE`
   （`backend/src/plugins/pages.py:128`）在注册期就拒绝；上传路径也校验 id（`main.py:146`）。
   `pluginPagePath` 里的 `encodeURIComponent` 并不编码 `..`，但被上游白名单挡住；
   即便构造出来，React Router 只会命中 catch-all 或插件页错误态，**到不了 `/plugins/../../x`**。
   （注：这一点对「单独复用 `pluginPagePath`」不成立，见 A-P3-3。）
2. **插件停用/卸载后 focus 刷新是正确的。** `status()` 的 pages 不是注册期快照：它是
   「`_apis` 里还在的插件 + `_visible_pages` 实时过滤」（`backend/src/plugins/registry.py:1352-1452`），
   停用时 `enabled` 由 `api is not None` 派生为 false；卸载走 `detach_plugin`（`:1513-1537`）
   先 `pop` 再 `close`。所以 focus 后的数据会正确变少（残留窗口只到下一次刷新，见 A-P2-2）。
3. **同名页面 / 多插件重名去重成立。** 去重键 `plugin_id::pageName`（`pluginNav.ts:201-203`）；
   React key 用 `to`（`Sidebar.tsx:288`），不同插件/页面的 `to` 必然不同。
   内置与外部插件同 id 的情况后端已经在加载期跳过（`registry.py:329`），前端去重只是二道保险。
   「展示名重复不可区分」是 UX（A-P3-2），不是数据错误。
4. **快速切页旧响应覆盖——已处理。** `pluginNavSeq` 递增序号（`Sidebar.tsx:175-186`），
   卸载时 `+= 1` 让在途响应失效（`:199-203`）。没有发现竞态导致的错数据
   （A-P3-5 是「丢弃过早成功」的次要问题，不是覆盖）。
5. **`end` 高亮不会误伤。** React Router 的 `NavLink` 按路径**段**匹配，`page/dyn` 不会匹配
   `page/dyn2`；插件页面里把父级 `/plugins` 临时设 `end`（`Sidebar.tsx:282-285`）是正确的让位逻辑。
   （超限页面的父级高亮/无当前条目属于 A-P3 体验问题。）
6. **无页面不留空组 / 分组位置正确。** `mergePluginGroup` 空数组直接返回原分组
   （`Sidebar.tsx:25-36`），且渲染层再兜底 `items.length===0 → null`（`:269`）。
7. **图标/上限/排序规则与文档一致**，`pluginNav.test.ts` 覆盖到位；`total` 是截断前数量。
8. **移动端抽屉无新增缺陷**：抽屉复用同一 Sidebar（`AppShell.tsx:78-91`），点击条目即
   `setMobileMenuOpen(false)`（`Sidebar.tsx:165,290`）。

### B（审核后台）

9. **CSRF（跨站伪造写操作）不成立。** 写接口只接受 `application/json`（FastAPI `dict`
   请求体），实测 `text/plain`/`urlencoded`/`multipart` 全部 422——<form> 永远发不出 JSON；
   `fetch(..., {mode:"no-cors"})` 的 Content-Type 被限制在 CORS 安全集内，同样到不了 JSON。
   加上 cookie `SameSite=Lax`（跨站 POST 不带 cookie）与无 CORS 中间件（跨域 JSON fetch 先触发
   preflight 且无 ACAO 应答），三层叠加，**没有可利用的 CSRF**。缺 Origin 校验属于 P3 纵深防御。
10. **cookie 签名不能伪造。** HMAC-SHA256 + `hmac.compare_digest`；token 必须是 `uid.exp.sig`
    三段，`uid` 含 `.` 直接判格式错（探测确认 `a.b` 签名被拒），不存在拼接歧义；
    过期用 `expires_at <= now` 严格拒绝。**唯一例外是「密钥仍是默认值且已知管理员 user_id」**，
    已归入 B-P2-3（user_id 是 uuid4，公开接口不泄漏，所以默认密钥单独不足以伪造）。
11. **Bearer 回退没有绕过，反而更严。** 只要 `Authorization` 出现（哪怕格式不对/是别的
    scheme），就**不会**回落到 cookie；非管理员 Bearer/合法 cookie 都是 403、无效 Bearer/过期
    cookie 是 401（实测）。不存在「Bearer 失败 → 用 cookie 提权」路径。B-P3-4 是可用性问题，不是绕过。
12. **XSS 不成立（服务端 + 客户端双路径）。** 所有 DB 字段过 `html.escape(quote=True)`；
    属性/文本上下文都安全（探针验证 `<img>`、`" onmouseover="`、`<script>` 全部被转义）；
    `_render` 单遍替换，用户数据里的 `__NONCE__` 不会二次替换；CSP `default-src 'none'` +
    仅 nonce 的 script/style，无 `unsafe-inline`、无内联事件属性；JS 刷新路径全部
    `textContent`/`dataset` 赋值，无 `innerHTML`。**没找到可执行 XSS。**
13. **CSP nonce 每次随机、不泄漏。** `secrets.token_urlsafe(16)` 每请求新值（实测两次不同），
    页面无外链资源、`Referrer-Policy: no-referrer`；nonce 只出现在 CSP 头和本次页面标签里。
14. **SQL 注入不成立。** 全部 parameterized（`db._q` 把 `?` 转 `%s`，参数走 psycopg），
    `/api/v1/admin/reviews?status=` 也是参数绑定；`_stats` 全是常量 SQL。
15. **「已通过版本再次审核」被正确拒绝**（`main.py:313-314` 要求 `status == 'pending'` → 409）；
    **「驳回后重传同版本」是既有语义**（`main.py:184-190` 与部分唯一索引都排除 rejected/withdrawn，
    `test_admin.py:311-313` 覆盖），不是漏洞。
16. **四眼原则按账号语义成立**：`uploaded_by == admin.id` 即 403（`main.py:315-317`）。
    单管理员 + 已知 dev token 的「同一人两账号自审」是 token 身份体系的固有局限，不算绕过。
17. **下架立即阻断下载成立**：下载前 `_approved_version` 每次查 `plugins.status == 'active'`
    且版本 `approved`（`main.py:379-389`），revoke 后立刻 404（既有测试 `test_api.py:167-177`）。
    问题在「下架可被复活」（B-P2-4），不是「下架后还能下载」。
18. **`/api/v1/admin/stats` 不越权**：走 `make_admin_auth`（`main.py:368-370`），匿名/非管理员拿不到。
19. **市场服务跨源访问**：服务端没有 CORS 中间件（默认拒绝跨源读），管理页同源相对路径；
    桌面端 `market_client.py` 是服务端到服务端 httpx 调用，不涉及浏览器 CORS。没有新增跨源面。
20. **`/admin` 登录页/控制台都带 `no-store`、`nosniff`、`no-referrer`、`frame-ancestors 'none'`**，
    不含 token，浏览器不缓存（探测确认）。

---

## 5. 测试盲区（重点）

### A（侧栏）——23 例覆盖了「规则」，没覆盖「时序/挂载」

- **没有竞态/乱序响应测试**：`pluginNavSeq` 是核心承诺（`Sidebar.tsx:180-181`），但测试没有
  「先慢后快」双请求用例，删掉序号逻辑测试仍全绿。
- **没有卸载安全测试**：`Sidebar.tsx:199-203` 的 cleanup 失效逻辑无覆盖。
- **没有重挂载测试**：A-P2-1 的「切页重新拉取 + 分组闪烁」没有任何用例（测试只渲染一次）。
- **没有超限 + 当前路由**：`Sidebar.pluginNav.test.tsx:124-145` 只测数量，没测「当前页是第 6 个
  （未显示）时哪个条目高亮」。
- **没有同名/同 title 展示测试**（A-P3-2）。
- **没有 `pluginPagePath` 对抗输入**：`..`、`/`、中文只测了空格；也没有断言
  `isSafePluginId` 过滤后不会进入 `pluginPagePath`。
- **没有手机抽屉（<1024）测试**：只有 1100px（折叠图标栏）用例；“移动端抽屉”这一条是交付说明里
  明确的范围，但测试没碰。
- **没有 a11y 断言**（可访问名/`aria-current` 有部分，但分组标题/折叠 title 语义没有）。
- 测试对实现细节有耦合：`pluginGroup()` 用 `heading.parentElement`（`Sidebar.pluginNav.test.tsx:77-80`），
  改分组结构就碎，但不影响本轮结论。

### B（审核后台）——17 例「跑不起来」，且关键安全项没断言

先强调：**本机 `test_admin.py` 整模块 skip（1 skipped），下面这些问题连现状基线都没有被验证。**

- `test_admin.py:127-146` 名字叫 `..._secure_cookie_attributes`，**没有断言 `Secure`**、
  没有 https scheme 用例 → B-P1-1 直接漏网。
- **没有登出后重放测试**（`test_admin.py:172-182` 只验证客户端 jar 被清）→ B-P2-1 漏网。
- **没有非管理员会话 cookie → 403**（只测了非管理员 Bearer，`:223-232`）、
  没有 `Bearer + cookie` 优先级用例。
- **没有 CSRF/Origin/content-type 用例**（本次探针补了：form 类 422、JSON 任意 Origin 200）。
- **没有 revoke 与 approve 的交叉状态机用例**：revoke → 新版本上传 → 通过 → 插件复活（B-P2-4）；
  revoke 只撤 latest 而其它 approved 仍可下载（多版本场景）。
- **没有 `review_note` 公开泄漏用例**（B-P2-5）。
- **没有 admin JSON `no-store` 断言**（B-P2-6）。
- **没有登录限流/失败审计用例**（B-P2-2，当前实现也不存在）。
- **XSS 只测了服务端首屏**：`test_admin.py:330-356` 用恶意插件名/changelog 断言
  HTML 转义；但**JS 刷新路径（`textContent`）没有测**，`version`/`uploader` 字段没有恶意输入，
  `data-*` 属性上下文没有用例（本次探针确认是安全的，但属于「没测」）。
- **nonce 唯一性**只验证了单次页面里的 nonce 与 CSP 一致，没有两次请求必须不同的断言。
- **`/admin` 的认证分支**：非管理员 Bearer → 登录页 401、管理员 Bearer → 控制台，均无用例。
- **并发/幂等**无用例。
- 测试基座脆弱：`client.app.state.db`（`:234,305`）依赖内部属性；`DROP SCHEMA public CASCADE`
  （`:48-50`）没有「这是测试库」的保护（B-P2-8）。
- 认证安全测试建议补一个**独立的「无 PG 也能跑」的单元层**：`sign_session/verify_session`、
  cookie 属性、CSP 头、`_render` 转义完全可以不连库（本次审计就是这么做的），
  不应该被 PG 依赖整体 skip 掉。

---

## 6. 最终结论

### A. 侧栏动态入口

**可以交付。** 逻辑纯函数实现干净，过滤/排序/去重/上限/图标回退都有测试且通过；
注入与路由穿越不可达；高亮与布局规则正确；空分组处理正确。

**建议同轮修**（都不是阻断项）：A-P2-1（模块级缓存，消掉每页一次请求和分组闪烁，
顺手让「失败保留旧条目」真正成立）、A-P2-2（启停/卸载后派发事件，成本一行）；
顺手改 A-P3-3 的注释/文档措辞（`encodeURIComponent` 防不了 `..`，别写错安全依据）。

### B. 插件市场审核后台

**只在「仅本机 127.0.0.1、单人、内网运维」的前提下可以交付。**
认证判定、XSS/CSP、SQL 注入、上传校验这几块经对抗探测是站得住的；但**会话生命周期与部署配置
这一层还没有达到「可以放到 HTTPS 反代后面给值班同学用」的标准**：

**必须修（对外暴露前）**

1. **B-P1-1**：`Secure` 不能只看 `request.url.scheme`（重写为显式配置 + 文档写 `FORWARDED_ALLOW_IPS`/`--proxy-headers`），并补 https 测试断言；
2. **B-P2-1**：登出要能吊销服务端会话（opaque session + 会话表/版本号）；
3. **B-P2-2**：登录限流/锁定/失败审计 + token 强度要求；
4. **B-P2-3**：默认凭据/密钥 fail-fast；`upsert_seed_user` 改成真正 upsert（否则轮换不生效）。

**要用「下架」功能就必须修**

5. **B-P2-4**：revoke 要把该插件所有 approved（乃至 pending）版本一并 revoke；approve 要拒绝
   revoked 插件（或只允许显式 restore）；后台显示 revoked 状态。这是与设计文档
   （`docs/plugin-server-research.md:278,303`）的直接背离，且现状下「下架」会被一次
   常规审核静默抵消。

**审计口径必须修**

6. **B-P2-7**：驳回/下架理由服务端强制非空（一次 3 行改动）；后台显示历史备注；
7. **B-P2-5**：公开详情去掉 `review_note`；
8. **B-P2-6**：admin JSON 加 `no-store`；
9. **B-P2-8**：测试不要在 import 时连 `PLUGIN_SERVER_DATABASE_URL`，并加「测试库必须是 _test 库」保护。

**最后一句不客气的**：这两块代码本身写得比文档和测试宣称的要好，但**「17 例通过」在本机根本
没跑起来**、`test_login_success_sets_secure_cookie_attributes` 又恰好漏了唯一该断言的 `Secure`，
所以本轮不能拿测试当安全性背书；先把 §5 里 B 的关键用例变成真跑，再谈上线。


---

## 修复状态（2026-12-07，提交 `15c8ca5` 及后续）

| 编号 | 状态 | 证据 |
|---|---|---|
| A-P2-1 切页重复拉接口/分组闪烁 | ✅ 已修 | 模块级 SWR 缓存 + single-flight（`pluginNavCache.ts`） |
| A-P2-2 同页启停不刷新 | ✅ 已修 | `zhishi:plugins-changed` 事件由 PluginsPage/MarketPage 广播，Sidebar 监听 |
| B-P1-1 HTTPS 反代 Secure 丢失 | ✅ 已修 | `config.secure_cookies` auto + `X-Forwarded-Proto` 判定（`admin.py`） |
| B-P2-1 登出后旧 cookie 可重放 | ✅ 已修 | `admin_sessions` 表存 sha256(sid)/revoked；logout 吊销 |
| B-P2-2 登录无限流/无锁定 | ✅ 已修 | `LoginRateLimiter`（429 + Retry-After） |
| B-P2-3 默认凭据/轮换失效 | ✅ 已修 | 非 dev 默认 token fail-fast；`upsert_seed_user` 更新 token_hash |
| B-P2-4 revoke 可被新版本过审复活 | ✅ 已修 | revoked 下 approve 返回 409；新增 restore 端点 |
| B-P2-5 公开详情泄漏 review_note | ✅ 已修 | 公开接口不再返回；仅管理员/上传者可见 |
| B-P2-6 审核 JSON 无 no-store | ✅ 已修 | 管理 JSON 接口统一 `Cache-Control: no-store, private` |
| B-P2-7 驳回备注可空 | ✅ 已修 | 服务端强制驳回/下架备注 |
| B-P2-8 测试脚手架误连生产库 | ✅ 已修 | `test_admin.py` 显式覆盖 `PLUGIN_SERVER_DATABASE_URL`，并校验库名 `_test` 结尾 |
| 额外 | ✅ | 管理写接口新增 Origin/Referer 同源校验（`check_admin_origin`） |

验证：`plugin-server` 62 passed（真实 PG）。