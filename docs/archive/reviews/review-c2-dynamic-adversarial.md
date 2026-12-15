# 知拾插件 C2 动态数据绑定对抗式审计报告

> 审计对象：C2 页面动态数据绑定（`list` / `stat` 从插件路由拉数据渲染）本轮改动：
> `backend/src/plugins/pages.py`、`backend/src/plugins/registry.py`、`frontend/src/lib/api.ts`
> （`isSafePluginSourceRoute` / `loadPluginSource`）、`frontend/src/components/plugin/PluginLayoutRenderer.tsx`、
> `frontend/src/components/plugin/PluginPage.tsx`、english_wordbook 页面、`tests_plugins/page-demo`。
>
> 审计立场：**对抗式**。不采信作者自述与「测试全绿」，只认代码、只读运行结果、文档承诺。
>
> 审计方式：只读代码 + 只读测试（pytest / vitest / tsc）+ stdin 一次性探测（python / node，临时输出全在 stdout，
> 不落仓库代码），未做 git 操作。**本文件是本次唯一新增文件。**

---

## 0. 结论（先给答案）

**未发现 P0；也没有找到任何能“构造出跳出插件前缀的直接 source.route 绕过”。**
后端 route 白名单、前端第二道防线、registry 存在性校验三层的组合是有效的；字段路径/响应渲染在只读语义下
没有原型污染与 XSS。作者在路由校验上的实现质量值得肯定。

但**「同源 GET、8s 超时、256KB 上限、不跟随跳转」这组安全承诺目前不成立**，且有 2 条会直接影响
真实用户（生词本页面）的数据说服力。结论：**功能链可以交付，但“动态数据安全边界”的宣传口径必须先修
P1-1 / P2-1；P2-2 需要产品决策并至少改文案/文档。**

| 编号 | 级别 | 一句话 |
|---|---|---|
| P1-1 | P1 | 8s 超时只覆盖到响应头；256KB 上限在「整段 body 读进内存之后」才检查——插件返回流式/挂起/gzip 炸弹响应可让插件页永远转圈或把标签页撑爆，与文档承诺直接矛盾 |
| P2-1 | P2 | `fetch` 默认跟随重定向且代码未限制：插件 handler 返回 3xx 即可跳出 `/api/v1/plugins/<id>` 前缀（同源打 `/api/v1/system/*`、别的插件、跨域盲请求），与文档「不跟随跳转、不跨域、不能借身份调别的插件接口」矛盾 |
| P2-2 | P2 | 生词本页 `stat`（`/stats` 的 total）与 `list`（`/words` 默认 limit=20）口径不一致，`cursor_path` 被声明/校验/文档化但前端静默忽略：>20 个词时用户看到「总词数 N + 只有 20 条」且没有任何“仅显示前 20 条/可加载更多”的提示；同 route 的 stat/list 也各发一次请求、无快照一致性 |

P3 共 10 条（含 3 条测试/文档类），见 §4、§5。

**必须修（交付口径）**：P1-1、P2-1（都是低风险、局部改动）。
**必须做决定**：P2-2（实现 cursor 分页 / 或拒绝 cursor_path + 页面文案与文档如实说明）。
**建议同轮**：P3-3（读路径静默降级的可观测性）、P3-6（pluginId 纵深防御）、P3-10（文档对齐）。

---

## 1. 审计基线与证据

### 1.1 测试基线（作者“全绿”属实）

```text
# backend（工作目录 backend/，项目根 .venv）
python -m pytest tests/test_plugin_c2_dynamic.py tests/test_plugin_page_demo.py -q   → 51 passed in 1.63s
python -m pytest tests/test_plugin_english_wordbook.py tests/test_plugin_pages.py \
                 tests/test_plugin_host_ui.py -q                                   → 125 passed in 29.78s
# frontend（工作目录 frontend/）
npx vitest run src/components/plugin/pluginSource.test.ts \
               src/components/plugin/PluginLayoutRenderer.test.tsx \
               src/components/plugin/PluginPage.test.tsx                           → 3 files / 25 tests passed
npx tsc -b                                                                         → exit 0
```

### 1.2 只读探测（本报告证据来源）

- Python（stdin）：`_validate_source_route` / `_validate_source_field_path` 对 37 组对抗输入的行为；
  与前端 `isSafePluginSourceRoute` 用同一语料逐条比对。
- Node（stdin）：
  1. `fetch` 默认跟随 302：实测 `status: 200, redirected: true, finalUrl: .../api/v1/system/secret`；
  2. 超时清除后 body 读取：服务器发完响应头即挂起 → `arrayBuffer()` 3s 后仍 pending；
     若 AbortController 信号仍有效，body 阶段会以 `AbortError` 中止（证明问题只在“定时器被提前清掉”）；
  3. WHATWG URL 规范化：`/./x → /x`、`/a//b` 保持、`/. → /`；`pluginId=".."` 时
     `/api/v1/plugins/../words → /api/v1/words`（见 P3-6）；
  4. `JSON.parse` 100k 层嵌套、200KB 单字符串在 256KB 内可正常解析（无递归爆栈，配合 §6.5）。
- 行号均来自当前工作区文件。

---

## 2. P1（必须修）

### P1-1 8s 超时只覆盖响应头；256KB 上限在整段读入内存后才检查

**位置**

- `frontend/src/lib/api.ts:1695-1712`：`setTimeout(() => controller.abort(), 8000)`；但 `await fetch(...)`
  一返回（**响应头到达**）就执行 `finally { clearTimeout(timer) }`。
- `frontend/src/lib/api.ts:1731-1744`：先看 `content-length`（chunked/gzip 时没有或只是压缩后大小），
  然后 `await res.arrayBuffer()` —— **把整个 body 无上限读入内存**，之后才比较 `buffer.byteLength > 256KB`。
- `frontend/src/lib/api.ts:1714-1728`：非 2xx 分支 `await res.text()` 同样**无大小上限、无超时**
  （第 1720 行），并把插件返回的 `detail` 直接作为错误文案。
- `frontend/src/components/plugin/PluginLayoutRenderer.tsx:327-334`：`loading` 态只有转圈、**没有重试按钮**；
  一旦 body 挂起，用户既等不到错误态也点不了重试。
- 文档承诺：`docs/plugins/plugin-c2-page-api.md:217-219`（「8s 超时、256KB 响应上限」）、`:431`（同）。

**触发条件**

1. 插件 handler 返回 `StreamingResponse`/生成器，先发 headers、body 很慢或永不结束（例如插件把某个大文件/慢接口
   封成路由）；或浏览器到插件的连接在 body 阶段卡住；
2. 插件返回无 `content-length` 的超大 body（chunked），或 gzip 压缩炸弹（`content-length` 很小、解压后极大）。

**影响**

- 动态组件**永远停在「加载中…」**，没有超时、没有重试入口；只能刷新页面；
- 超大/gzip 炸弹 body 在字节上限检查之前就已完整驻留内存，可把 WebView/标签页撑爆（移动端尤其明显）；
- 错误响应体同样无上限，一个 500 + 巨量 body 也能造成同样问题；
- 与代码注释「插件页面不能因为一个接口卡住一直转圈」（`api.ts:1651-1652`）和文档安全承诺直接矛盾。

**证据（实测）**

```text
# Node 复刻 loadPluginSource：服务器 writeHead(200) + write 部分 body 后永不结束
headers received, timer cleared; body read after 3s: STILL_HANGING_AFTER_3s elapsed: 3001 ms
若信号在 body 阶段仍有效，会 reject 为: AbortError
```

即：定时器本身有效，只是 `finally` 提前清掉了它。

**建议修法**

1. **把定时器保持到 body 读完**（`arrayBuffer()`/流读取结束）再 `clearTimeout`；或直接
   `signal: AbortSignal.timeout(8000)`（信号生命周期覆盖整个 fetch）；
2. 用 `res.body.getReader()` 流式读取，**累计字节数超 256KB 立即 `controller.abort()` 并抛“响应过大”**，
   不要先整段 `arrayBuffer()`；`content-length` 只作为早失败优化；
3. 错误分支 `res.text()` 也套同样的超时 + 体积上限（例如 `res.body` 读取前 64KB 或直接用有界 reader）；
4. 组件卸载时 abort 在途请求（`loadPluginSource` 增加可选 `signal`，渲染器 cleanup 里 abort，见 P3-7）；
5. 补测试：headers 后 body 挂起 8s 必须 reject「超时」；chunked 超大 body 必须在累计超限时中止；
   非 2xx 巨量 body 必须有界。

---

## 3. P2（建议本轮修）

### P2-1 `fetch` 默认跟随重定向：可跳出插件前缀 / 跨域（与文档「不跟随跳转」矛盾）

**位置**

- `frontend/src/lib/api.ts:1699-1704`：`fetch` 未设置 `redirect`，也未检查 `res.redirected` / `res.url`；
  默认值即 `redirect: "follow"`。
- 插件 handler 是任意 ASGI/FastAPI 响应：`backend/src/plugins/registry.py:1008-1017`
  用 `router.add_api_route(path, handler, ...)` 挂载，`register()` 里就能 `return RedirectResponse(...)`
  （或 `HTTPException(307/302)`）。
- 文档承诺：`docs/plugins/plugin-c2-page-api.md:206-209`（「前端把它拼成同源的 `/api/v1/plugins/<plugin_id><route>`，
  **不跟随跳转、不跨域、不能借插件身份调别的插件接口**」）。

**触发条件**

插件 `source.route` 指向的 GET handler 返回 3xx（或该路由被中间件 3xx 化），`Location` 为：

- 同源任意路径：`/api/v1/system/*`、`/api/v1/plugins/<别的插件>/*`、`/api/v1/plugins-ui/*` 等；
- 任意跨域 URL（含内网地址）。

**影响**

- **插件前缀/命名空间隔离被打破**：初始请求确实在 `/api/v1/plugins/<id>`，但重定向后的响应来自宿主
  其它 API 或别的插件，并被插件页按 `items_path/item/value_path` 渲染展示（confused deputy 读取用户数据）；
- 跨域重定向让**用户浏览器**对插件指定 URL 发一次带 `credentials: include` 的 GET（盲请求/beacon，
  Referer/IP 暴露；目标若允许 CORS 还能被解析成插件数据）；
- 文档的「不跨域、不借身份调别的插件接口」不再成立。

**证据（实测）**

```text
# server: /api/v1/plugins/demo/go → 302 Location: /api/v1/system/secret；/api/v1/system/secret 返回 HOST_DATA
status: 200 redirected: true finalUrl: .../api/v1/system/secret
body: {"secret":"HOST_DATA", ...}
```

说明 `loadPluginSource` 当前会把「插件前缀之外」的响应当成插件数据。

**建议修法**

1. `fetch(..., { redirect: "error" })`（或 `"manual"` 后主动拒绝 3xx）；再校验
   `res.redirected === false` 且 `res.url` 属于预期前缀（`new URL(res.url)` 与预期 origin+path 前缀比较）；
2. 补测试：mock/真 HTTP 返回 `RedirectResponse` 时必须报错且不渲染；同源/跨域两种 Location 都要覆盖；
3. 同类问题也存在于按钮的 `request()`（`api.ts:340-345` 默认 follow，`PluginLayoutRenderer.tsx:180`
   的 `RouteActionButton` 用它）——属于既有 C2 按钮能力，建议顺手一起加白名单（本轮 scope 可只记录）。

### P2-2 生词本 `stat` 与 `list` 数据口径不一致；`cursor_path` 静默不实现

**位置**

- `backend/src/plugins/builtin/english_wordbook/__init__.py:109-133`：`stat` 绑 `GET /stats` 的 `total`
  （全量词数），`list` 绑 `GET /words` 并声明 `"cursor_path": "next_cursor"`。
- `backend/src/plugins/builtin/english_wordbook/routes.py:35`：`def list_words(limit: int = 20, ...)`；
  `store.py:385,393`：默认 `limit=20`，`MAX_PAGE_LIMIT=200`。
- `frontend/src/components/plugin/PluginLayoutRenderer.tsx:497-514`：动态 list 只把
  `route/method/items_path` 传给组件，**`cursor_path` 被直接丢弃**；`:385-389` 渲染时最多 100 条；
  `:382,433`：stat 与 list 各自 `useDynamicSource`、**各发一次请求**，无页级缓存/合并。
- `frontend/src/lib/api.ts:1683-1751`：请求 URL 不带任何 query/分页参数（`source` 也没有该字段）。
- 文档：`docs/plugins/plugin-c2-page-api.md:190`（「v1 只取第一页」）、`:217-220`。

**触发条件**

用户生词数 > 20（示例词懒播种后很快会发生）。打开生词本页：stat 显示「总词数 600」，
list 只显示 `/words` 第一页的 20 条（且按 `record_id` hash 排序，不是字母序），页面没有任何
「仅显示前 20 条」或「加载更多」的提示。

**影响**

- 用户会认为“词丢了/没同步”（这是真实产品页，不是 demo）；
- `cursor_path` 通过校验、被写进文档示例与官方参考插件，但前端完全不消费，属于**声明了却没实现的能力**，
  对插件作者是误导；
- 同 route 的 stat/list（page-demo 的 `/items` 被 stat+list 各请求一次）也没有快照一致性，
  数据变化时会显示「count=3 但列表 2 条」这类自相矛盾。

**建议修法（需要产品决策，三选一以上组合）**

1. **实现**：按 `cursor_path` 做「加载更多」（页级去重、请求中禁用、追加去重），或
2. **拒绝**：`cursor_path` 在 v1 直接不校验/不允许（fail fast，报“分页暂不支持”），文档删掉该字段，
   官方页面去掉该声明；或
3. **如实呈现**：页面/组件支持一段“共 N 条，仅显示前 20 条”的说明（可由 `count` 字段 bind），
   并允许 `source` 带受校验的 `limit`/`query`（仍受 256KB 上限约束），让 list 能取到合理一页；
4. 页级按 `(route, method)` 复用同一份响应，stat/list 同 route 时只请求一次（顺带修复重复请求）。

**补充**：文档 `:223-224` 说「每个动态组件只是一次页面级只读请求，不改插件状态」，但生词本
`GET /stats`、`GET /words` 的 handler 会 `store.ensure_seeded_safely(api)` **懒播种写插件数据**
（`routes.py` 顶部 docstring 也承认）。语义上无安全问题（种子词是设计），但与文档承诺不一致，建议一并写清。

---

## 4. P3（加固 / 一致性 / 体验）

- **P3-1 动态数据与错误文案没有走静态文本同款控制符/双向字符过滤**
  （`PluginLayoutRenderer.tsx:241-250` 的 `displayText` 只截断 200 字；`:302` 错误消息来自后端
  `detail`，`api.ts:1718-1728` 原样透传）。静态页面文本是被 `pages.py:132-153/197-220` 严拒
  `U+202A-202E`、零宽、C0/C1 的；动态响应字段却可以带 RLO/零宽字符，在插件页内做视觉伪装
  （如反转「已同步」、伪装成宿主文案）。建议前端 `displayText`/错误文案复用同一套过滤（或后端对
  动态数据响应做输出过滤），并补测试。

- **P3-2 字段路径允许 `__proto__` / `constructor` / `prototype`**
  （`backend/src/plugins/pages.py:125` 的 `SOURCE_FIELD_PATH_RE`、`:382-398` 的校验；
  `PluginLayoutRenderer.tsx:229-239` 的 `readField`）。实测后端对
  `items_path="__proto__"`、`"constructor.prototype"`、`"toString"` 全部放行；前端也能读到
  `Object.prototype` 之类的继承属性（当前只会被 `displayText` 归一成空/「—」，**没有写入，所以无原型污染**，
  见 §6.3）。但同文件 `FORBIDDEN_CONTEXT_KEYS`（`pages.py:130`）已经对上下文键做了黑名单，
  字段路径不设防属于标准不一致，且一旦未来出现“按字段路径写回/合并”的链路就是现成的地雷。
  建议 `_validate_source_field_path` 拒绝这三个 key，前端 `readField` 同步拒绝，并补测试。

- **P3-3 读路径降级是静默的，插件作者无任何诊断**
  （`registry.py:484-502` 的 `_visible_pages` 直接过滤；对比加载期 `:549-563` 会写
  `errors/log_buffer/logger.warning`）。`register()` 返回后延迟注册的页面若引用未注册接口，页面在
  `/plugins-ui/pages`、`status` 里直接消失，没有日志；文档 `:213` 只承诺“会再过滤一次”。建议读路径
  首次过滤时记一次 warning（可带 plugin/page 去重），或在 `status` 里加降级原因。

- **P3-4 存在性校验（声明）与实际挂载（运行时）不是同一坐标系**
  - method：`registry.py:513-517` 把声明 methods **大写**后比较；`mount_routes` `:1012-1013` 原样
    `methods=list(methods)` 挂载。插件若写 `methods=("get",)`，页面过校验但真实请求 405。
  - path：`pages.py` 的 route 正则允许 `.`（实测 `/.`、`/./items` 放行）；registry 按**字符串精确相等**
    比对 `api.routes`。插件注册 `api.route("/./items")` 时校验能过，但浏览器请求会把 `/./items`
    规范化成 `/items` → 404。反过来页面写 `/items/` 而注册是 `/items` 时页面会被降级（虽然 FastAPI
    `redirect_slashes` 本来会 307 到可用路径）。
  - 建议：route 校验与 `api.route` 注册都规范化（禁 `.`/`..` 段、统一去尾斜杠），或改为对照
    **挂载后的路由**（`mount_routes` 之后）校验，并在文档写清“必须与 `api.route` 声明完全一致”。

- **P3-5 `build_page` 接受“看起来是绝对路径”的 route，错误延迟到 registry 才以“页面被丢弃”出现**
  （`pages.py:335-367` 只按字符集校验，`/api/v1/plugins/other/secret` 这类字符串合法；
  `registry.py:519-530` 才因不在本插件 `api.routes` 而丢弃页面）。文档 `:187` 明确 route 是
  “本插件相对路径”。建议 `_validate_source_route` 直接拒绝 `/api/` 开头（或至少给出
  “不要写 `/api/v1/plugins/...` 前缀”的可读错误），减少“声明通过、页面却消失”的困惑。

- **P3-6 `loadPluginSource` 不校验 `pluginId`，docstring 的“一定落在 plugins 命名空间”对 `..` 不成立**
  （`api.ts:1678` 注释、`:1683-1694` 拼 URL）。实测 `encodeURIComponent("..") === ".."`，
  `"/api/v1/plugins/.." + "/words"` 经 URL 规范化变成 `/api/v1/words`。当前唯一调用方
  `PluginPage.tsx:103-106` 的 pluginId 来自 registry 状态里匹配过的 id（后端 `external._ID_RE`
  `^[a-z0-9_-]{1,64}$`，`external.py:73`），所以**今天不可达**；但这是导出函数、注释又承诺了边界，
  建议顺手加 `PLUGIN_ID_RE` 校验（或 `encodeURIComponent` 后仍检查无 `.` 段）并补测试。

- **P3-7 渲染器的“按外部输入防御”上限不完整**（`PluginLayoutRenderer.tsx:114-121` 只限了深度/字段长度/条数；
  `PluginPage.tsx:103-106` 注入 loader）：
  - 没有限制动态组件数量（后端 `MAX_DYNAMIC_NODES_PER_PAGE=3` 在 `pages.py:80,885-891` 生效，但若页面数据
    来自被直接改写/未来的未校验来源，渲染器会按声明数量发 N 个请求）；
  - 没有限制 `items_path`/`value_path`/`item` 映射的字符串长度（后端上限 200，`pages.py:99`）；
  - `loadPluginSource` 没有取消入口，组件卸载/切页后请求继续跑（`useDynamicSource` 的 seq 只挡 setState，
    `:282-314`），配合 P1-1 的挂起请求会一直占着连接；
  - React 18/19 StrictMode 下 effect 双执行会双发请求（仅开发环境）。
  建议：渲染器限制动态节点数；字段路径长度截断/校验；loader 接受 `AbortSignal`，cleanup abort；
  如果在意一致性，加页级 `(route,method)` Promise 缓存。

- **P3-8 registry 读路径对“直接写入 `api.pages` 的畸形页面”缺少兜底**
  （`pages.py:813-842` 的 `dynamic_source_entries` 是无深度上限的递归；`registry.py:494-501`
  在每次 `page_entries/status` 都会走它）。插件在 `register()` 返回后直接
  `api.pages.append({"layout": <超深嵌套>})`（绕过 `api.page` 校验）时，递归可抛
  `RecursionError` → `/api/v1/plugins-ui/pages`、`status` 500，**影响所有插件的页面列表/设置页**。
  前端渲染器有 `MAX_RENDER_DEPTH=8` 兜底，registry walker 没有。
  建议 walker 加深度/节点上限，或读路径对 `api.pages` 做防御性校验（畸形页面跳过+warning）。

- **P3-9 静态 `list` 会静默吞掉 `empty`/`item` 非法值**
  （`pages.py:172-186` 的 `_ALLOWED_KEYS["list"]` 允许这两个 key，但 `:654-668` 静态分支既不校验也不保留；
  测试 `test_plugin_c2_dynamic.py:270-276` 只测了「动态 list 混 items」被拒）。`{"type":"list","items":["a"],"item":{"html":"x"}}`
  会被接受并丢弃 `item`，与文档「属性也是白名单：未知属性会直接报错」（`docs:178-179`）不一致。
  建议静态分支对 `empty`/`item` 直接报错（或校验后忽略并文档说明）。

- **P3-10 文档与实现/测试口径不一致（汇总，逐条对齐本报告）**
  - `docs/plugins/plugin-c2-page-api.md:217-219`、`:431`：8s/256KB 不成立（P1-1）；
  - `:206-209`：不跟随跳转/不跨域不成立（P2-1）；
  - `:190`：`cursor_path` “v1 只取第一页”本身诚实，但官方页面声明了它、UI 无任何截断提示（P2-2）；
  - `:223-224`：动态请求“不改插件状态”，与生词本懒播种矛盾（P2-2 补充）；
  - `:137-138`：“校验失败插件会被标成加载失败”与动态 source 缺失时“只降级页面”（`:210-213`）两种策略并存，
    建议明确区分“页面声明非法（整插件失败）”与“动态接口缺失（只降级页面）”；
  - `:221-222`：“未登录显示错误态/重试”实际会被 `UNAUTHORIZED_EVENT` → `AuthContext.refreshAuth`
    （`frontend/src/context/AuthContext.tsx:122-129`）跳到登录页，错误态基本看不到；建议改文案。

---

## 5. 测试盲区（现有“43 + 25”为何漏掉上述问题）

### 5.1 后端

- **route 语料不完整**：`tests/test_plugin_c2_dynamic.py:148-177` 的 11 个用例没有
  `%2e%2e`、`%2F`、`@`、`;`、`=`、NUL、`U+200B`、全角字符、大小写、500/501 边界；
  这些本次探测都表现为正确拒绝，但**没有被钉住**，未来改正则无回归保护。
- **前后端两套正则没有“同源”测试**：`pages.py:120-125` 与 `api.ts:1655-1673` 是两份独立实现，
  没有共享 fixture / 契约测试。本次用同一 37 条语料逐条比对结果完全一致（见 §6.13），但属于**手工结论**，
  一方漂移不会被现有测试发现。
- **字段路径没有 `__proto__`/`constructor`/`prototype` 用例**（`:232-255`）；如果产品决定允许（当前）应显式
  钉住行为，如果决定拒绝（建议）应有拒绝用例。
- **guard 与真实挂载的差异没测**：method 大小写、`/.`、尾斜杠差异（P3-4）；也没有
  “延迟注册 page 被过滤时是否有 warning/errors”断言（`:345-364` 只断言被过滤，P3-3 的静默正是没人断言）。
- **真实 HTTP 只覆盖 page-demo 且是裸 FastAPI**：`tests/test_plugin_page_demo.py:50-54` 用
  `FastAPI() + include_router(plugin_ui_router)`，`:220-268` 用另一个裸 `FastAPI` 挂插件的 `/items`，
  **没有 `main.py` 的 `_auth_guard` 中间件**（所以“未登录 401 → 前端错误态”“CORS/credentials”“真实
  main app 挂载顺序”都没覆盖）。内置 `english_wordbook` 的动态页**从未在真实 HTTP 上取过数据**
  （只断言了页面字段形状，`test_plugin_english_wordbook.py:245+`）。
- **trust 安装态只测 verified**：`test_plugin_page_demo.py:26-33` monkeypatch
  `trust_of → verified`（因为 split 页需要 host）。动态页本身不含 host，理论上在 `explicit`/
  `allow_unsigned` 下也应保留、而 `split` 被丢弃；这个“混合页面 + 低信任”的组合没有用例。
- **没有“真实 handler 返回 RedirectResponse”的用例**（P2-1）；也没有 `StreamingResponse`/
  超大 body 的 host 侧用例（P1-1）。

### 5.2 前端

- `pluginSource.test.ts:106-121` 的“超时”只覆盖 **fetch 尚未返回响应头** 的情况；body 阶段挂起
  （P1-1 的真实形态）没有用例；`:99-104` 的“超大响应”用例恰好把“整段读入后再判断”的现状固化了，
  应改成流式超限中止。
- 没有重定向用例（同源/跨域 Location 都应报错，P2-1）。
- 没有 `content-length` 早失败、错误响应体超限、非 2xx 巨量 body 的用例。
- `PluginLayoutRenderer.test.tsx:244-260` 的截断/条数用例只测正常 ready 数据；没有
  “卸载后迟到响应不 setState”、动态节点数量上限、`loadSource` 身份变化（切页/切插件）时的请求次数、
  同一 route 多组件是否去重。
- 没有“前端拼出的 URL 与后端挂载路径一致”的跨栈契约测试：后端用例手写
  `/api/v1/plugins/page-demo/items`，前端用例手写 `/api/v1/plugins/page-demo/items`，
  两边各写一份字面量，任一侧拼错都测不出来（建议由页面声明 + loader 生成 URL 再做一次端到端断言）。
- `PluginPage.test.tsx` 只 mock 了 `loadSource` 的正常/失败，没有 401（`UNAUTHORIZED_EVENT` 派发）、
  跨页切换竞态、多页动态节点复用实例的用例。

---

## 6. 已排除 / 误报（对抗式核查后确认不是问题）

1. **route 语法绕过（URL 编码/Unicode/大小写/空字符/`%2e%2e`/`@`/`#`/`?`/超长/反斜杠）**：
   后端 `_validate_source_route`（`pages.py:335-367`）与前端 `isSafePluginSourceRoute`
   （`api.ts:1665-1673`）对同一 37 条语料**结果完全一致**：`/../x`、`/%2e%2e/x`、`//x`、
   `/a/..`、`/x?y`、`/x#f`、`/x\y`、`/@x`、`/x:80`、`/中文`、`/\u200b`、`/\x00`、`/\x7f`、
   `/..%2f`、`/%`、`/a;b`、`/a=b`、`/a&b`、`/a+b`、`/a%20b`、`/a\tb`、`/a\nb`、超 500 全部拒绝；
   `/.`、`/./x`、`/a//b` 放行但 WHATWG URL 规范化后仍在本插件前缀内
   （实测 `/./x → /x`、`/. → /`，`/a//b` 原样保留）。**没有找到任何跳出前缀的 route 字符串。**
2. **`source.route` 直接打到宿主其它 API / 别的插件**：不能。`source.route` 只能是相对路径；
   前端只拼 `/api/v1/plugins/<pluginId>` 前缀；registry 要求 `(route, method)` 精确等于本插件
   `api.routes`（`registry.py:506-530`）；`api.route` 只能把 handler 挂在**本插件前缀**下
   （`registry.py:1008-1017`）。`pluginId` 由后端严格正则限定，且 `PluginPage` 只在
   `/api/v1/system/plugins` 返回的 id 匹配后才渲染页面。**唯一突破口是重定向（P2-1），不是 route 字符串。**
3. **原型污染（`__proto__`/`constructor`/`prototype`）**：没有找到写链路。后端 `_validate_item_mapping`
   只允许 `title/subtitle/badge` 且值必须是字符串字段路径；`validate_flat_context` / 页面 `props`
   对 `__proto__` 等键名直接拒绝（`pages.py:130`、`:307-311`）；前端 `itemMappingOf` 固定 key、
   `readField` 只读不写、host 动作的 `context[key] = raw` 只接受标量（把 `__proto__` 赋成标量会被
   setter 忽略，赋对象会被过滤）。**P3-2 只是与上下文键黑名单的标准不一致，不是漏洞。**
4. **非对象/数组/null/循环引用**：`readField` 每步 `isRecord` 检查，`mapRecord` 对标量/对象/数组/`null`
   分别处理，`JSON.parse` 产物不可能循环引用；脏数据只会显示空态/「—」/跳过，不崩。现有测试
   `PluginLayoutRenderer.test.tsx:262-277` 也覆盖了。✔
5. **恶意 JSON：超深嵌套 / 超长字符串 / 巨大数组**：`JSON.parse` 外层 `try/catch` 捕获一切异常
   （`api.ts:1746-1750`）；实测 100k 层嵌套、256KB 内 200KB 单字符串都能解析；`readField` 每次
   `path.split(".")` 且路径长度 ≤200（后端限制），`displayText` 截 200 字、list 截 100 条，
   渲染量有界。**注意**：这些结论以 P1-1 修好“256KB 真正生效”为前提。✔
6. **XSS / HTML 注入**：插件目录下没有 `dangerouslySetInnerHTML`/`innerHTML`/`eval`（grep 为空）；
   所有动态字段都走 JSX 文本节点（`<p>{row.title}</p>` 等）；按钮返回 JSON 用 `<pre>{result}</pre>`；
   链接仍走既有 `safeLinkKind`。✔
7. **无限重试 / 并发风暴**：没有自动重试；重试按钮只在 `error` 态出现，点击后立即进入 `loading`
   （按钮消失）；每个动态组件单请求，后端限制每页 3 个（`pages.py:80,885-891`）；没有定时器。
   ✔（dev StrictMode 双发交付前无影响，见 P3-7。）
8. **组件卸载后 setState**：`useDynamicSource` 的 `seq` 递增 + cleanup 递增（`PluginLayoutRenderer.tsx:282-314`），
   迟到响应被丢弃；没有 React 警告。✔（但请求本身未 abort，见 P1-1/P3-7。）
9. **Registry 降级语义**：
   - 延迟注册的页面由读路径 `_visible_pages` 兜住（`registry.py:484-502`，测试
     `test_plugin_c2_dynamic.py:345-364`）；
   - 页面被移除后错误进 `status["errors"]`（`:560,1264-1269`），测试
     `test_plugin_c2_dynamic.py:468-478` 覆盖；
   - **重复 reload 不会重复累积 warning**：`reload()` 每次清空 `_builtin_errors`/`_external_errors`
     （`registry.py:1456-1459`），重新加载后恰好一条；不是问题；
   - 读路径对畸形 source 的“fail-open”（如 `source` 不是 dict/没有 route 字段 → 页面保留）是安全的：
     前端 `isRecord(source) && typeof route === "string"` 不成立时不会发请求（`PluginLayoutRenderer.tsx:499-501,538-543`）。
10. **host_ui 页面与动态页面混合**：两者校验互相独立——信任不足只丢弃含 host 的页面
    （`api.py:669-681`），动态 source 缺失只丢弃该页（`registry.py:532-567`），互不拖累。
    动态页不含 host 时在 `explicit`/`allow_unsigned` 下也会保留（代码如此；只是没测试，见 §5.1）。
11. **未登录 401 泄漏**：`/api/v1/*` 由 `main.py:113-133` 中间件统一 401 `{"detail":"未登录"}`，
    前端 `api.ts:1714-1717` 派发 `UNAUTHORIZED_EVENT`，`AuthContext.tsx:122-129` 重新查状态并跳登录页；
    不泄漏 token/用户数据。插件 handler 自己 `HTTPException(401)` 只会触发一次 auth 刷新（仍是已登录），
    不构成伤害；只是文档“显示错误态/重试”与实际跳登录不一致（P3-10）。
12. **`item` 映射字段名只能取字符串**：后端 `_validate_item_mapping`（`pages.py:434-450`）要求值是
    `_validate_source_field_path` 的字符串；前端 `itemMappingOf` 只接受非空字符串值，其余丢弃。✔
13. **前后端两套 route 正则当前不一致？** 不一致**没有发生**：`pages.py:122` 与 `api.ts:1656` 的字符集
    完全相同（`^/[A-Za-z0-9/_.-]*$`），长度上限都是 500，`..`/`//`/`://`/`?`/`#`/`\`/空白两边的拒绝顺序
    不同但结果等价（37 条语料逐条一致）。**问题是“双份实现 + 无契约测试”会漂移**，见 §5.1，不是现存 bug。
14. **每页动态组件 ≤3 生效**：`pages.py:885-891` 注册期拒绝 + `test_plugin_c2_dynamic.py:282-310` 覆盖。✔
15. **cursor_path 本身安全**：`_validate_source_field_path` 校验，不参与 URL 拼接，无注入面；
    问题只是“校验了但没实现”（P2-2）。✔
16. **范围外**：`backend/src/main.py:91-97` 的 CORS `allow_origin_regex=".*"` + `allow_credentials=True`
    是既有配置（会话 Cookie 为 `SameSite=Lax`，`api/auth.py:55-63`，跨站 XHR 不带 Cookie），
    与 C2 动态绑定无关，未在本轮展开。

---

## 7. 交付结论与修复顺序

**结论：** 声明式动态绑定的主链路（route 白名单、registry 存在性降级、前端渲染/错误态、XSS、原型、
响应解析）实现质量不错，**没有 P0，也没有可构造的直接路由穿越**。但**不能按现状对外宣传
「同源 GET、8s 超时、256KB 上限、不跟随跳转」**：P1-1 让这两个资源上限形同虚设，P2-1 让
“同源/前缀/不跨域”三条边界同时失效；P2-2 让官方生词本页给用户看自相矛盾的数据。

**必须修（不修不能把“动态数据安全绑定”当安全能力交付）：**

1. **P1-1**（`api.ts:1695-1744`）：定时器覆盖到 body 结束；流式读取累计超 256KB 立即 abort；
   错误响应体同样有界 + 超时；组件卸载 abort；补 stalled-body / chunked-oversize 测试。
2. **P2-1**（`api.ts:1699-1704`）：`redirect: "error"`（或 manual+拒绝 3xx）+ `res.redirected`/`res.url`
   校验；补同源/跨域 RedirectResponse 测试；按钮 `request()` 的同类问题建议顺手处理。

**必须做决定（二选一，不能维持现状）：**

3. **P2-2**：实现 cursor 分页（前端消费 `cursor_path` + 加载更多 + 去重）**或** v1 拒绝 `cursor_path`
   并从文档/官方页面移除；同时给生词本页加“共 N 条，当前显示前 20 条”的如实提示，并考虑页级
   `(route,method)` 请求复用。

**建议同轮：**

4. P3-3（读路径降级记 warning）、P3-6（pluginId 校验）、P3-10（文档对齐 §0 的承诺：
   超时/上限/重定向/cursor/“不改插件状态”）。

**可排下一轮：** P3-1、P3-2、P3-4、P3-5、P3-7、P3-8、P3-9。

**修完需要补的最小测试集**：stalled body 超时、chunked/gzip 超限中止、错误响应体超限、
3xx（同源/跨域）拒绝、前后端 route 语料同源契约（含 `%2e%2e`/`@`/NUL/Unicode/边界 500）、
`__proto__` 字段路径行为、读路径静默降级有 warning、route 与挂载规范化一致、低信任
（explicit/allow_unsigned）下动态页保留而 host 页丢弃、真实 `main` app（含 `_auth_guard`）下
插件动态接口 200/401、卸载后动态组件不 setState、多动态节点请求次数/去重。

---

## 9. 闭环复核（修复后独立验证）

> 复核时间：2026-12-07。**§0–§7 保留为修复前快照，结论以本节为准。**
> 复核方式：只读代码 + 只读测试 + **独立探针**（不新增仓库代码、不改业务代码、不写 git）：
> 用 Node 以 Vite `ssrLoadModule` **直接加载真实的 `frontend/src/lib/api.ts`**，配本地 HTTP server
> 对 `loadPluginSource` 做端到端攻击/故障注入；后端用 stdin 一次性 python 探测页面校验器与 registry 读路径。

### 9.1 复核基线（全绿）

```text
# backend（backend/ 目录，项目根 .venv）
pytest tests -q -p no:cacheprovider                      → 808 passed in 205.34s
pytest tests/test_plugin_c2_dynamic.py \
       tests/test_plugin_page_demo.py \
       tests/test_plugin_english_wordbook.py -q          → 110 passed in 33.69s
# frontend（frontend/ 目录）
npx vitest run                                           → 28 files / 259 tests passed in 7.69s
npx tsc -b                                               → exit 0
```

### 9.2 逐项闭环核对

| 编号 | 状态 | 关键落点 | 独立证据 |
|---|---|---|---|
| **P1-1** 超时/体积上限 | ✅ **已关闭** | 定时器改成覆盖整个读取（`api.ts:1849-1856`，finally 在 `:1939-1941`）；成功 body 用 `res.body.getReader()` 流式累计超限立即中止（`:1739-1792`）；错误 body 只读 8KB（`:1890-1912`）；外层 `signal` 取消（`:1833-1848`）；渲染器卸载 abort（`PluginLayoutRenderer.tsx:348-390`） | 真实模块探针：header 到达后 body 挂起 → **8011ms 抛「超时」**（修复前永远挂起）；流式 64KB×N → **27ms 抛「响应过大」**，服务端只写出 327,680B 就被取消；500 + 巨量 body → 抛 HTTP 500 且仅读 **16,384B**；卸载 abort → **264ms 抛「已取消」**；修复前 3s 仍 pending。对应作者用例 `pluginSource.test.ts:239-283`、`PluginLayoutRenderer.test.tsx:379-389` 全绿 |
| **P2-1** 重定向越界 | ✅ **已关闭** | `fetch` 加 `redirect:"error"` + `res.redirected===false` + `res.url===expectedUrl` 双层校验（`api.ts:1864-1888`）；`pluginId` 白名单 `^[a-z0-9_-]{1,64}$`（`:1812-1814`） | 真实模块探针：同源 `302 → /api/v1/system/secret` 被拒绝且 **secretHits=0**；跨域 `302 → 另一端口` 被拒绝且 **crossHits=0**；同场景 plain `fetch` 对照组能跟随并拿到 `HOST_DATA`（证明探针有效）。`pluginId=".."` / 非法 params 在**发请求前**拒绝。作者用例 `pluginSource.test.ts:129-181` 全绿 |
| **P2-2** stat/list 口径 + cursor | ✅ **已关闭**（按「v1 不做 cursor」决策） | `cursor_path` 从允许键移除，声明即 400（`pages.py:171-178`、`:463-495`）；新增受校验 `params`（≤5、扁平标量、`[A-Za-z0-9_.-]{1,64}`，`:423-460`）与 `total_path`（`:491-494`）；生词本 `/words` 返回 `total`（`routes.py:32-56`），页面 `params.limit=100` + `total_path=total`（`__init__.py:114-131`）；渲染器按 `total_path` 显示「共 M 条，已显示前 N 条」、超 100 条显示截断提示（`PluginLayoutRenderer.tsx:477-486`） | 后端探针：6 个参数/非法 key/非法 value/空值/嵌套/inf/nan/non-dict 全部 400；`limit=100`/`flag=true`/`n=1.5` 归一化成字符串；`cursor_path` 声明被拒（报「不支持属性」）；`params/total_path` 正常页通过。口径核对：≤100 词时 list 全量显示、与 stat 的 total 一致（无需提示）；**>100 词**时显示「共 N 条，已显示前 100 条」（用例覆盖 150/600、600/2、120 条截断三态，`PluginLayoutRenderer.test.tsx:272-320`）；`/words` 返回 total 用例 `test_plugin_c2_dynamic.py:572-586`、页面声明 110 passed。文档 `plugin-c2-page-api.md:189-202` 已与实现一致 |
| **P3** 控制符/bidi | ✅ 已关闭 | `sanitizeDynamicText` 剥离 C0/C1、U+2028/2029、双向控制符、零宽、孤立代理项；动态字段与错误文案都过（`PluginLayoutRenderer.tsx:248-261,288-298,415`） | 用例「动态字段剥离控制符/双向字符，错误文案同样净化」通过（`:350-365`）；探针侧错误文案不再带 RLO |
| **P3** 原型链字段 | ✅ 已关闭 | 后端 `_validate_source_field_path` 拒绝 `__proto__/constructor/prototype` 段（`pages.py:397-420`）；前端 `safeFieldPath` 同步拒绝（`PluginLayoutRenderer.tsx:241-274`），`readField/itemMappingOf` 全部走它 | 后端探针：5 种原型路径全 400，正常路径仍通过；前端用例「item 字段映射拒绝 __proto__/constructor/prototype」通过（`:367-377`） |
| **P3** 读路径降级 warning | ✅ 已关闭（去重） | `_visible_pages` 首次过滤时 `_warn_page_source_degraded` 写 registry errors + 插件日志 + logger，`_page_source_warnings` 去重、reload 清空（`registry.py:488-543,1518-1519`）；畸形页面对象也跳过并记 warning | 独立探针：同一 late 页连续读两次 `_visible_pages`，`warning_count=1`（第二次不刷屏）；畸形页（字符串/缺 layout/非法 layout）被跳过且不影响好页面。作者用例 `test_plugin_c2_dynamic.py:449-502` 通过 |
| **P3** walker 深度上限 | ✅ 已关闭 | `MAX_LAYOUT_WALK_DEPTH=12`，`dynamic_source_entries / count_dynamic_nodes / count_host_nodes / layout_uses_host` 全部带 depth 止损（`pages.py:103-106,801-919`） | 独立探针：3000 层嵌套页面树 → **无 RecursionError**，entries=[]、dynamic=0、host=0、uses_host=False；浅层仍识别 1 个动态节点。作者用例 `:505-520` 通过 |
| **P3** 文档 6 处对齐 | ✅ 已关闭（C2 主文档） | `plugin-c2-page-api.md`：失败语义区分（`:137-142`）、source 表去掉 cursor、加 params/total_path（`:189-202`）、安全边界 1–9 条（`:216-252`，含 redirect/超时/流式上限/8KB/卸载 abort/无副作用/读路径 warning/深度上限）、`loadPluginSource` 一览（`:459`）、示例与测试清单（`:466-491`） | 逐段与代码比对一致；全文 grep 不再有「cursor_path」旧承诺 |

**附带关闭**（原 §7「建议同轮」里的 P3-6）：`loadPluginSource` 增加 `isSafePluginId`（`api.ts:1659-1676,1812-1814`），`pluginId=".."` 探针实测「插件 id 不合法」且不发请求。

### 9.3 新引入缺陷核查（结论：无新 P0/P1）

重点排查了修复本身可能带来的回归，均未构成 P0/P1：

1. `res.url === expectedUrl` 严格相等：核对过三种部署形态——① 后端托管前端同源（`getApiBase()==""`）；② 设置页配置远程地址（`normalizeApiBase` 去尾斜杠、`new URL` 归一化后 `fetch` 的 `res.url` 同样归一化）；③ Capacitor 壳用 `server.url` 把页面 origin 设为后端 origin（`capacitor.config.ts`，未启用 CapacitorHttp 原生 fetch patch）——均走标准 `fetch`，`res.url` 由浏览器写入；探针实测 query 拼接 `?limit=100&flag=true` 与预期 URL 完全一致。
2. 流式读取的 abort/释放：超时、外层取消、超限三条路径都由 `Promise.race` + `signal` 驱动，`finally` 移除监听、`releaseLock`；探针未出现 unhandled rejection，定时器/监听器均清理。
3. 外层 abort 先于请求、React StrictMode 双 effect：`abortReason()` 区分「超时/取消/网络」；cleanup 先 `seq+=1` 再 abort，迟到 resolve/reject 不 setState（`:369-390`）。
4. registry 读路径 warning 现在会在 `status()/page_entry()` 期间写 errors：去重集合保证只记一次；reload 清空，无跨 reload 重复。
5. 生词本 `/words` 为算 `total` 多了一次全量扫描：与 `/stats` 同口径，量级可接受；不是回归到「列表 20 条+无提示」的旧行为。

### 9.4 非阻断遗留（不要求本轮修，记录以免误认为回归）

1. 上一轮 P3 中未列入本轮修复的项保持原状（原本就判「可排下一轮」）：
   - P3-4 部分：`.`/`..` 段已前后端拒绝，但 registry 的 `(route, method)` 精确字符串比较与挂载时的 method 大小写/尾斜杠差异仍在（fail-closed，只影响插件作者误配的可观测性）。
   - P3-5：`build_page` 仍接受 `/api/v1/...` 形式 route，之后由 registry 以「页面被降级」处理（不是漏洞，错误信息可更早给出）。
   - P3-7 部分：卸载 abort/字段路径长度上限已补；渲染器仍不自行限制动态组件数量（后端每页 ≤3 已限制）。
   - P3-9：静态 `list` 仍会静默忽略 `empty`/`item` 键（不参与渲染，无安全影响）。
2. 文档残留（非 C2 主文档）：`docs/plugins/english-wordbook-plugin.md:224,303,379-380` 仍写「页面不做动态数据绑定」、`/words` 响应示例缺 `total`；`docs/plugin-implementation-plan.md:305` 仍把「页面动态数据」列为后续增强。属文档口径落后，不影响功能与安全，建议随下轮文档清理。
3. 体验小点：`redirect:"error"` 时浏览器抛的是 TypeError，用户看到的是「加载插件数据失败，请检查网络后重试」而非「不允许重定向」（错误态本身正确）；`params` 键名 `__proto__` 后端放行、前端对象赋值会静默丢参（无安全影响）。
4. P1-1 的流式分支依赖 `res.body.getReader()`；没有 `ReadableStream` 的极老环境会退回 `arrayBuffer()`（代码有上限检查但无法边读边中止），现代浏览器/WebView 不走该分支。

### 9.5 交付结论（复核后）

**C2 动态数据绑定可以交付。** 复核实测：P1-1、P2-1、P2-2 三项必修/决策项均已真实关闭（不是“测试全绿”式的口头关闭，而是用真实 `loadPluginSource` + 本地服务端探针复现了原攻击/故障并确认被拦截）；P3 清单 5 项 + pluginId 白名单也已关闭；**未发现修复引入的新 P0/P1**。剩余为非阻断的 P3 遗留与文档残留，建议排下轮。
