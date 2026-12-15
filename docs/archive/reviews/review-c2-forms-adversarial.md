# C2 表单组件（插件页面增删改）对抗式代码审计

> 审计对象：C2 `form` 组件端到端链路（后端声明校验 → registry 路由守卫 → 前端渲染/提交 → 插件写路由）
> 审计方式：只读静态审计 + 只读探针（pytest / vitest / 一次性 `python -` 脚本，均未修改仓库代码）
> 代码基线：`HEAD=15c8ca5`，工作区包含本任务的未提交改动；本报告是本次唯一写入的文件
> 结论摘要：**无 P0 / P1；3 个 P2、11 个 P3。核心安全边界成立，但"文档宣称的服务端请求体校验"并不存在，另有 2 个契约/边界问题建议交付前修复。**

---

## 0. 范围、方法与实测结果

### 0.1 审计范围（实现声明中列出的文件）

| 层 | 文件 |
|---|---|
| 声明/校验 | `backend/src/plugins/pages.py`（`form` 校验、`count_forms`/`form_submit_entries`/`submit_source_entries`） |
| 守卫 | `backend/src/plugins/registry.py`（`_apply_page_source_guard`、`_visible_pages`、`_registered_route_pairs`） |
| 路由挂载/鉴权 | `backend/src/plugins/registry.py::_sync_routes`、`backend/src/plugins/api.py::page/route`、`backend/src/main.py`（会话中间件/CORS） |
| 读接口 | `backend/src/api/plugin_ui.py` |
| 前端 | `frontend/src/components/plugin/PluginForm.tsx`、`PluginLayoutRenderer.tsx`、`PluginPage.tsx`、`frontend/src/lib/api.ts`（`submitPluginForm`） |
| 示例插件 | `backend/tests_plugins/page-demo/{main.py,plugin.json}` |
| 测试 | `backend/tests/test_plugin_c2_forms.py`、`backend/tests/test_plugin_page_demo.py`、`frontend/src/components/plugin/{PluginForm.test.tsx,pluginSubmit.test.ts}` |
| 文档 | `docs/plugins/plugin-c2-page-api.md` §1.6 |

### 0.2 已执行的只读命令

- 后端：`pytest tests/test_plugin_c2_forms.py tests/test_plugin_page_demo.py` → **81 passed**
- 后端：`pytest tests/test_plugin_c2_dynamic.py tests/test_plugin_c6.py tests/test_plugin_host_ui.py tests/test_plugin_c2_forms.py` → **289 passed, 1 skipped**
- 前端：`vitest run PluginForm.test.tsx pluginSubmit.test.ts PluginLayoutRenderer.test.tsx PluginPage.test.tsx` → **49 passed**
- 探针：用 `tempfile` 临时 `ZHISHI_CONFIG`（不碰真实 `data/`、`storage/`）导入 `src.main.app` / `PluginRegistry`，通过 `TestClient` 复现真实 HTTP 链路；用于验证请求体、CSRF、读路径注入、延迟注册等行为（结果见各条目"证据"）。

### 0.3 严重度定义

- **P0**：远程/未认证即可越权或执行代码，或可稳定窃取凭证/删除全部数据。
- **P1**：已登录即可越权、跨插件/跨用户读写宿主接口，或核心写入链路可被稳定绕过。
- **P2**：安全边界与文档不符，或可造成数据完整性/隐私/可用性实质问题（有现实触发路径）。
- **P3**：纵深防御缺口、契约不一致、鲁棒性/可观测性问题，不阻塞交付但应进 backlog。

---

## 1. P0（无）

未发现。

## 2. P1（无）

本次重点攻击面中"提交绕过到宿主接口/跨插件"这一类**没有找到可利用路径**，因此不虚报 P1。理由与证据集中在 §6.1：

1. `submit.route` 只能是"相对本插件的相对路径"：后端 `_validate_source_route` 拒绝协议/域名、`//host`、`..`、`.`/`..` 段、反斜杠、`?`/`#`、空白和非 `A-Za-z0-9/_.-` 字符（`backend/src/plugins/pages.py:409-443`，测试矩阵 `backend/tests/test_plugin_c2_forms.py:327-377`）；
2. 前端再按同一套白名单兜一次（`frontend/src/components/plugin/PluginForm.tsx:137-146`），且 URL 只由宿主用**已校验的 pluginId** 拼成（`frontend/src/lib/api.ts:2042-2050`），`/api/v1/plugins/<id>` 前缀不可被字符串拼接逃逸（pluginId 白名单 `backend/src/plugins/external.py:73` + `frontend/src/lib/api.ts:1660,1695`）；
3. registry 在加载期和读路径各做一次 `(route, POST)` 精确存在性校验（`backend/src/plugins/registry.py:764-784,786-832,719-726`），指向非本插件路由 = 整页降级；
4. 写请求要过主程序会话鉴权（`backend/src/main.py:166-204`），且 `SameSite=Lax` 会话 Cookie（`backend/src/api/auth.py:54-63`）挡住浏览器跨站携带。

---

## 3. P2（建议交付前修复）

### P2-1 服务端完全不做表单请求体校验；`MAX_FORM_BODY_BYTES` 是死常量；文档/注释宣称的"后端同口径校验"不成立

**位置**
- `backend/src/plugins/pages.py:96-97`：注释"提交体只有 ≤10 个键，**后端也按同一上限校验请求体**"
- `backend/src/plugins/pages.py:109-110`：`MAX_FORM_BODY_BYTES = 16 * 1024` —— **全仓库只有定义、没有任何引用**（`grep MAX_FORM_BODY_BYTES` 仅 pages.py:110）
- `backend/src/main.py:166-204`：会话中间件只做鉴权 + Origin 比较，**没有任何请求体大小/Content-Type 校验**
- `backend/src/plugins/registry.py:1273-1283`：插件 handler 直接 `add_api_route`，没有包一层 body 校验
- `docs/plugins/plugin-c2-page-api.md:378-381`："`text`/`textarea`/`select` 值为字符串（**前后端都会 trim 后校验**）"（后端没有 trim/校验）
- `docs/plugins/plugin-c2-page-api.md:400-401`：把"≤10 字段、单值 ≤2000 字符、序列化 ≤16KB"写成**安全边界**

**触发条件**
任意已登录客户端绕过浏览器（curl/脚本/改过的客户端）直接 `POST /api/v1/plugins/<id>/<submit.route>`。前端 `buildPluginFormBody`（`frontend/src/lib/api.ts:1982-2014`）的限制完全在客户端，不构成服务端边界。

**证据（真实 `src.main.app` + verified 安装态 `page-demo`，已登录会话）**
- 11 个字段的 JSON → 200，handler 收到 11 个键（`pluginSubmit` 的前端 10 字段限制形同虚设）；
- 嵌套对象 / `__proto__` / `constructor` 键 → 200，原样进 handler（Python dict 无原型链问题，但"扁平标量"契约未被宿主强制）；
- 单个字段 ~1MB、~900KB 请求体 → **没有任何 413**，请求体被完整读入内存后才到 handler（本例是插件 handler 自己因业务规则返回 400，宿主本身放行）；
- `Content-Type: text/plain` + JSON 文本，handler 用 `await request.json()` → **200 并被正常解析**（裸 app + 同一挂载逻辑实测；主程序中间件里同样没有任何 Content-Type 校验，"JSON-only"并非宿主强制）；
- 极深嵌套 JSON（3000 层 `[`）→ **500 Internal Server Error**（`json` 递归错误未被转成 4xx；全局问题，非表单专属）。

**影响**
1. 文档把"字段数/单值/16KB"当作安全边界，插件作者若按文档信任宿主（同节又写"必须重新校验业务规则"，语义自相矛盾）会写出对任意 JSON 形态不设防的 handler；
2. 宿主没有通用请求体上限：同一网络内任何持有会话的客户端可发超大 JSON 造成内存压力（实测无 413）；
3. 审计口径失真：评审/后续维护者会以为这条链路已有服务端约束。

**建议修法**
- 在 `_auth_guard` 或独立中间件里对 `/api/v1/plugins/` 的写方法增加硬上限（读 `Content-Length` + 流式累计，建议 64KB~256KB，超限 413），并强制 `Content-Type: application/json`；
- 若要兑现"≤10 字段/扁平标量/≤2000 字"，提供可复用的 FastAPI 依赖（如 `form_body()`）给插件作者；或明确删掉该常量并把文档改成"仅前端体验限制，服务端不校验"；
- 修正 `pages.py:96-97` 与 docs:378-381、400-401 的虚假表述。

---

### P2-2 非必选 `select` 静默提交第一个选项；`placeholder` 对非必选 select 被忽略；与文档"可选字段为空时不发送该键"矛盾

**位置**
- `frontend/src/components/plugin/PluginForm.tsx:236-238`：非必选 select 初始值 = `field.options?.[0] ?? ""`
- `frontend/src/components/plugin/PluginForm.tsx:441-459`：只有 `field.required` 才渲染空选项（`placeholder || "请选择"`），非必选 select **既没有空选项、也不使用 placeholder**
- `frontend/src/components/plugin/PluginForm.tsx:288-331`：`collectPayload` 只会省略"空字符串"的文本类字段；上面的初始值让 select 永远非空
- `docs/plugins/plugin-c2-page-api.md:380`："可选字段为空时**不发送该键**（checkbox 例外）"
- `docs/plugins/plugin-c2-page-api.md:306-308`：文档示例的 `kind` select 就是非必选

**触发条件**
页面声明 `{"type":"select","options":[...]}`（不写 `required`）→ 用户不碰下拉框直接提交。

**影响**
- 用户"没选"被静默替换成第一个选项写入，插件 handler 无法区分"用户选了第一项"和"用户没选"；对"分类/目标/状态/动作"这类字段会造成静默写错数据（C2 表单是唯一写入口，写错代价高）；
- 文档协议与实现矛盾，示例本身踩坑；插件作者按文档预期 handler 里 `body.get("kind")` 缺键，实际永远有值。

**建议修法**
非必选 select：初始值改为 `""`，渲染一个空选项（`placeholder || "不选择"`），提交时按约定省略该键；或者明确引入 `default` 字段并在文档写清"非必选 select 默认第一项、总会发送"。前后端/文档三处一起改。

---

### P2-3 16KB 请求体上限小于"合法声明 + 合法输入"的最坏情况 → 提交必然失败，且提示无法定位

**位置**
- `frontend/src/lib/api.ts:1671`：`PLUGIN_FORM_MAX_BODY_BYTES = 16 * 1024`
- `frontend/src/lib/api.ts:1997-2013`：单值 ≤2000 字符、`JSON.stringify` 后 >16KB 直接抛"表单内容过大"
- `backend/src/plugins/pages.py:97,105,758-768`：允许最多 10 字段、`maxLength` 最大 2000（**均为合法声明**）

**触发条件（合法声明 + 合法输入，不越任何上限）**
- 10 个 `text/textarea`，各 `maxLength: 2000`，用户各填满 2000 个 ASCII → 序列化 **20081B > 16384B**；
- 6 个 `textarea` 各填 1000 个汉字（UTF-8 3 字节）→ **18049B > 16384B**。

**影响**
合法配置的页面在"用户真的写满"时出现 100% 失败的提交死路：前端在发请求前就抛"表单内容过大"，表单内只显示这一句，不指出哪个字段/还差多少字节；用户只能删内容重试。文档 400 行把 16KB 写成边界、却未说明它与字段上限的组合关系。

**建议修法**
- 把请求体上限提高到与声明上限自洽（建议 `字段数 × maxLength × 3 + JSON 开销`，例如 64KB，与成功响应体上限一致），或把 `MAX_FIELD_MAX_LENGTH` 降到与 16KB 自洽；
- 文档补一句"组合上限"；
- 前端错误文案带出"内容总大小/上限"，便于用户知道怎么减。

---

## 4. P3（不阻塞，但应进 backlog；按建议优先级排序）

### P3-1 加载期守卫"一次性删除页面"，延迟注册的路由无法恢复；文档说读路径"兜住延迟注册"会误导

**位置**
- `backend/src/plugins/registry.py:786-832`：`_apply_page_source_guard` 直接把缺 route 的页面从 `api.pages` **永久删除**
- `backend/src/plugins/registry.py:656-727`：读路径 `_visible_pages` 只会**再过滤**，不会把被删页面恢复
- `docs/plugins/plugin-c2-page-api.md:398`："读路径会再过滤一次（兜住加载完成后延迟注册/畸形页面）"

**触发条件**
插件在 `register()` 返回后的线程/异步回调里注册 `submit.route` 对应的 POST 路由（或页面/路由注册顺序跨线程竞态）。

**证据（探针 D）**
`api.page(form)` 先注册、路由后注册：加载期守卫把页面删掉（warning 正常记录）；随后补注册 `POST /add`，`api.pages` 仍为空，`_visible_pages` 也不会恢复 → 页面永久消失直到 reload。

**影响**
表单页依赖线程调度才可能出现/消失；作者按文档以为"读路径会兜住"，实际读路径只负责降级。功能问题，不涉及安全。

**建议修法**
加载期只 `warning` 不删除（全部交给读路径判定），或在 `_sync_routes` 之后统一再校验一次；文档改成"读路径只过滤、不恢复；路由必须在 `register()` 内同步注册"。

### P3-2 读路径不复查 form 数量/字段数/节点数/页面体积（与 C6 的读路径复查标准不一致）

**位置**
- `backend/src/plugins/registry.py:697-718`：读路径只复查了 C6 信任、C6 节点数、bundle 存在性
- `backend/src/plugins/registry.py:719-726`：表单只查路由存在性，**没有 `count_forms`/字段数/节点数/页面字节复查**
- `backend/src/plugins/pages.py:1319-1325`、`:76-110`、`:828-829`：这些上限只在 `build_page`（注册期）生效

**证据（探针 A/F，HTTP 实测）**
插件在 `register()` 返回后直接改写 `api.pages`：单页塞 100 个 `form`，`_visible_pages` 保留，`GET /api/v1/plugins-ui/pages/<id>/<page>` 返回 200 且含 100 个 form；塞 11 字段 form 也照样下发（前端解析时因 MAX_FIELDS 会整块跳过，但服务端没有拦截）。

**影响**
与 `_visible_pages` docstring 声明的"兜住畸形页面"不一致；单页可渲染上百个写表单（前端成本/误导用户）。由于插件本身是进程内任意代码，这属于纵深防御缺口而非真实越权。

**建议修法**
读路径复用 `count_forms` + 字段数上限（walker 成本很低）；或在 `page` 上记录 `build_page` 的校验指纹，发现被改写就重新校验/降级。

### P3-3 畸形 layout 仍可把 `/plugins-ui/pages/{id}/{name}` 打成 500（违背"畸形页面不能 500"的目标）

**位置**
- `backend/src/plugins/registry.py:666-668`：docstring 声称畸形页面不能把 `/plugins-ui/pages` 打成 500
- `backend/src/api/plugin_ui.py:97-103`：`get_page` 直接把 registry 的 entry 交给 FastAPI 序列化

**证据（探针 E）**
插件直接改写 `api.pages` 塞自引用 layout：`_visible_pages` 正常（walker 有深度上限），但 `GET /api/v1/plugins-ui/pages/cyc/cycpage` 返回 **500**（JSON 序列化递归）。同理 bytes/自定义对象等不可序列化值也会 500。

**影响**
单个插件可让"打开插件页面"入口持续 500（设置页/`status()` 只回摘要，不受影响）。需要插件主动改写 `api.pages`，非诚实注册路径可达。

**建议修法**
读路径返回前做一次 `json.dumps`/`jsonable_encoder` 防御性校验（失败 → 降级该页 + warning），或在注册后缓存 `build_page` 的序列化 payload 并校验指纹。

### P3-4 双向/不可见字符过滤集不全：U+061C(ALM)/U+2060/U+00AD/U+180E 等仍可进入表单文案与错误详情

**位置**
- `backend/src/plugins/pages.py:181-202`（`_FORBIDDEN_FORMAT_CHARS` 白名单集合）
- `backend/src/plugins/pages.py:271-316`（`_reject_forbidden_chars` / `_clean_text`）
- `frontend/src/components/plugin/PluginForm.tsx:117-122`（`sanitizeText`，用于服务端 `detail`）
- `docs/plugins/plugin-c2-page-api.md:348,411`：声称拒绝控制字符/双向字符

**证据（探针）**
在 form `title`/字段 `label` 中插入：`U+202E/200E/2028/200B/2066/FEFF` → 拒绝；`U+061C`（ARABIC LETTER MARK，双向控制）、`U+2060`（WORD JOINER）、`U+00AD`（软连字符）、`U+180E` → **全部被接受**。前端 `sanitizeText` 的区间（`200B-200F/2028-202E/2066-2069/FEFF`）同样漏掉这些。

**影响**
与"拒绝双向控制符防视觉欺骗"的既定目标不符：ALM 可改变 RTL 混排文本的视觉顺序，用于伪造标签/错误文案；软连字符/word joiner 是隐形字符，常用于隐藏分叉文案/复制粘贴伪装。影响面为插件声明文案（可信度较高的插件）与服务端 `detail`（动态内容）。

**建议修法**
前后端同步扩展黑名单（至少 `U+061C`、`U+2060-U+206F`、`U+00AD`、`U+180E`、`U+FFF9-U+FFFB`），或基于 `unicodedata.category(ch) == "Cf"` 并显式白名单允许 `U+200C/200D` 等必需字符；补参数化测试。

### P3-5 CSRF 防护的真实依据与文档不符（"JSON-only"不是实际防线；缺 Origin 时放行）

**位置**
- `backend/src/main.py:194-203`：仅当 `Origin` 和 `Host` **都存在**时才比较；缺 Origin 直接放行
- `backend/src/api/auth.py:54-63`：真正的主防线是 `SameSite=Lax`
- `docs/plugins/plugin-c2-page-api.md:405-406,423`：把"JSON-only 请求体"写成 CSRF 防护

**证据（真实 app 探针）**
- 无 Origin 的 POST（真实 `src.main.app` + 会话）→ 200；
- `Origin: https://evil.example` → 403「跨站请求被拒绝」；`Origin: null` → 403（真实 app）；
- `Content-Type: text/plain` + JSON 文本、handler 用 `await request.json()` → 200（裸 app + 同一路由挂载逻辑；说明"JSON-only"未被宿主强制，取决于插件 handler 怎么写）。

**影响**
当前浏览器场景下跨站 `<form>` 因 Lax 不带 Cookie，实际不可利用（因此不是 P1/P2）。但威胁模型写错：若未来 (a) Cookie 改 `SameSite=None`、(b) 插件写接口不读 JSON body（只读 query 或无 body）、(c) 个别客户端/代理丢 Origin，保护会失效。

**建议修法**
对 `/api/v1/plugins/*` 的写方法强制要求 `Origin` 且与 Host 同源（缺 Origin 拒绝）；或加 double-submit CSRF token；文档改成真实依据（SameSite=Lax + Origin 校验），删掉"JSON-only"作为卖点。

### P3-6 8s 超时/网络错误后的"请重试"文案 + 无幂等键 → 重复写入

**位置**
- `frontend/src/lib/api.ts:2068-2081`：超时/取消/网络失败文案
- `frontend/src/components/plugin/PluginForm.tsx:354-358`：错误原样展示
- `docs/plugins/plugin-c2-page-api.md` §1.6：未提 at-least-once 语义

**触发条件**
服务端已写入成功，但响应超过 8s / 连接中断；用户按提示再点提交。

**影响**
重复新增/重复扣减类操作；`page-demo` 的 add 会因重名 400，但删除/计数/积分类接口无法区分。属于写链路的固有风险，文档未警示。

**建议修法**
提交体附 `request_id`（uuid，作为 header 或 body 保留键之外的字段）并在文档要求 handler 幂等去重；至少文档标注"超时 ≠ 失败，插件应自行幂等"。

### P3-7 测试盲区：唯一的"真实 HTTP"表单 POST 测试跑在裸 FastAPI app 上，还断言了与生产不一致的 405

**位置**
- `backend/tests/test_plugin_page_demo.py:52-56`：`_client()` 只挂 `plugin_ui_router`
- `backend/tests/test_plugin_page_demo.py:347-403`：表单 POST 测试另建裸 `FastAPI()`，**不经过 `src.main.app` 的鉴权/CSRF/SPA 兜底中间件**
- `backend/tests/test_plugin_page_demo.py:398-399`：断言 GET 到 POST-only 路由 = 405
- `backend/tests/test_plugin_c2_forms.py:457-556`：直接调 `plugin_registry` 私有方法，无 HTTP 层
- 前端：`PluginForm.test.tsx` mock 掉 `submitForm`、`pluginSubmit.test.ts` mock 掉 `fetch`、`PluginPage.test.tsx` mock 掉 `pluginUiApi.submitForm` → **没有任何一条测试把 `PluginForm` → `submitPluginForm` → `fetch` 串起来**

**证据（真实 `src.main.app`，frontend/dist 存在 → SPA fallback 已注册）**
- GET `/api/v1/plugins/page-demo/form/add`（POST-only 路由）→ **404**（被 SPA fallback 的 `api/` 分支吃掉），不是测试断言的 405。即该断言验证的是"裸 app fixture 的实现细节"，不是生产行为；
- 表单 POST 的 **401（未登录）/ 403（跨站 Origin）** 在主链路 **0 测试覆盖**；
- 上述 P2-3（16KB 组合）这类前后端组合 bug 因为层层 mock 完全测不到；
- 没有"form + c6 混合页面"测试（`ui_c6` 页 + 表单同页在注册/读路径都合法，但没有覆盖）。

**建议修法**
- 用 `src.main.app` + 真实会话（`/auth/setup` 或 login）+ Origin 头补一条表单 POST 集成测试，覆盖 200 / 401 / 403、以及"POST-only 路由被 GET"的真实状态码语义；
- 加一条 `PluginForm` + `submitPluginForm`（真实 fetch mock 只到最外层）的组合测试；
- 补 form+c6 混合页、延迟注册路由的回归测试。

### P3-8 文档"form 是插件页面唯一的写能力"与既有 `button` route action 支持 POST 矛盾

**位置**
- `docs/plugins/plugin-c2-page-api.md:20-22`："**这是插件页面唯一的写能力**"
- `backend/src/plugins/pages.py:665-670`：`_validate_route_action` 允许 `GET/POST`
- `frontend/src/components/plugin/PluginLayoutRenderer.tsx:229-246,705-710`：按钮 route 动作支持 POST（无请求体）

**影响**
文档对安全模型/能力边界描述不准确，评审和新作者会误判"只有 form 能写"。

**建议修法**
改为"表单是唯一的**带字段校验的声明式写入口**；button 的 route 动作也允许 POST（无请求体）"。

### P3-9 关联（非本次新增）：同一页面顶部展示的 `plugin_name` 未做控制字符/双向字符校验

**位置**
- `backend/src/plugins/external.py:442-448`：manifest `name` 只 `strip()`，无长度/控制符校验
- `backend/src/plugins/registry.py:1323-1332`：`_plugin_name` 直接下发
- `frontend/src/components/plugin/PluginPage.tsx:193-200`：页面标题/副标题直接渲染

**影响**
与 form 的 label/title（严格拒绝控制符/双向字符、限长）标准不一致；插件可用 RLO/ALM 做插件名视觉伪装。属既有 C2 宿主页问题，但恰好与表单文案同屏。

**建议修法**
manifest `name`/`description` 走与 `pages._clean_text` 同级校验（长度 + 控制符 + bidi），或在前端 `displayText` 统一净化。

### P3-10 关联（示例/文档，非组件缺陷）：示例 form 页把业务数据放闭包内存，跨账号/reload 不隔离也不持久

**位置**
- `backend/tests_plugins/page-demo/main.py:33-38,73-107`：`form_items` 闭包列表，`POST /form/add|delete` 直接改它
- `backend/src/plugins/registry.py`：账号切换（`core/database.py::switch_user`）不会 reload 插件，插件内存状态进程级
- `docs/plugins/plugin-c2-page-api.md` §1.6：未提示"路由/内存状态跨账号共享，业务数据请用 `api.data`"

**触发条件**
同一设备 A 账号用表单写入 → 退出 → B 账号登录 → 打开同一个 form 页，`GET /form/items` 仍是 A 写入的数据（插件内存未清）；reload 后数据清空。

**影响**
示例是文档推荐写法（"示例代码：backend/tests_plugins/page-demo/"）且其 docstring 声明"也可装进真实实例看效果"；照抄的插件作者会做出跨账号隐私泄漏 + 数据丢失的写链路。宿主无法强制隔离插件内存（插件是进程内代码），但示例/文档可以堵住这个坑。

**建议修法**
示例改用按用户的 `api.data`（`_PluginDataAPI`）存储；文档 §1.6 明确加一段"插件路由是全局的、进程内存跨账号共享；业务数据用 api.data 并自行做用户隔离；reload 会丢内存态"。

### P3-11 `number` 字段语义：>2^53 静默丢精度、无整数/min/max 约束

**位置**
- `frontend/src/components/plugin/PluginForm.tsx:302-313`：`Number(text)` 后直接放进提交体
- `frontend/src/lib/api.ts:1997-1999`：只校验 `Number.isFinite`
- `backend/src/plugins/pages.py:233-239`：number 字段白名单没有 min/max/integer

**触发条件**
用户输入 `9007199254740993`（>2^53）→ 实际发送 `9007199254740992`；输入小数给"期望整数"的业务字段。

**影响**
静默精度损失/类型偏差，插件 handler 收到的是 JS double。低风险，但写操作会落库错值。

**建议修法**
文档写明 number = IEEE754 double，业务约束（整数/范围）由插件校验；后续版本给字段加 `integer/min/max` 声明。

---

## 5. 关于"isSafeRoute / 请求安全"的补充结论

前端第二道防线本身经复核是结实的：

- `isSafePluginSourceRoute` / `isSafeRoute` 拒绝 `//host`、`://`、`..`、`.`/`..` 段、反斜杠、`?`/`#`、空白、非白名单字符（`frontend/src/lib/api.ts:1707-1716`、`frontend/src/components/plugin/PluginForm.tsx:137-146`）；
- `buildPluginFormBody` 拒绝非对象、>10 键、非法/保留字段名、非标量、非有限数、单值 >2000、序列化 >16KB（`frontend/src/lib/api.ts:1982-2014`，测试 `pluginSubmit.test.ts:108-134`）；
- `submitPluginForm` 是"同源绝对 URL + `credentials: include` + `redirect: "error"` + `res.redirected/res.url` 复核 + 8s 覆盖 body + 成功 64KB/错误 8KB 流式上限"（`frontend/src/lib/api.ts:2029-2167`），测试覆盖充分（`pluginSubmit.test.ts`）。

**但**：`buildPluginFormBody` 的 16KB 上限与"后端允许的字段/maxLength 组合"不自洽（P2-3），且服务端不设防（P2-1）。

---

## 6. 已排除 / 误报（逐条给证据）

### 6.1 提交绕过（全部排除）

| 攻击假设 | 结论 | 证据 |
|---|---|---|
| `submit.route` 指向宿主接口（`/api/v1/...`） | 排除 | 后端拒绝绝对/协议 URL（`pages.py:409-443`）；即便写成 `/api/v1/...`，前端也只会拼成 `/api/v1/plugins/<合法 pluginId>/api/v1/...`，仍在插件命名空间，且必须命中本插件 `(route, POST)`，否则整页降级（`registry.py:764-784`）。实测 page-demo 的 form 页能生成的只有 `/form/add`、`/form/delete` |
| `//host`、`https://`、协议相对 | 排除 | 后端 + 前端双重拒绝（`pages.py:427-430`、`PluginForm.tsx:140-142`），测试矩阵 `test_plugin_c2_forms.py:327-353` |
| `..`、`.` 路径段、反斜杠、`?`/`#`、空白 | 排除 | `pages.py:431-442`，测试同上与 `:363-377` |
| 编码变体（`%2e%2e`、`%2f`、Unicode 斜杠） | 排除 | 路由白名单只允许 `A-Za-z0-9/_.-`（`SOURCE_ROUTE_RE` `pages.py:159`），`%`/Unicode 字符直接 400；前端同套正则 |
| 指向其它插件的路由 | 排除 | `_registered_route_pairs(api)` 只取**本插件** `api.routes`（`registry.py:751-762`） |
| method 非 POST / GET 提交 | 排除 | 声明期只接受 POST 并归一化（`pages.py:798-801`）；前端非 POST 整块跳过（`PluginForm.tsx:212-213`）；`submitPluginForm` 硬编码 POST（`api.ts:2087`） |
| 同名路由只注册 GET | 排除 | `(route, "POST")` 精确匹配；测试 `test_plugin_c2_forms.py:477-486` |
| 延迟注册/篡改 `api.pages` 后残留表单 | 排除（但见 P3-1/2/3） | 读路径按当前 `api.routes` 再过滤（`registry.py:719-726`）；被降级的页面从 `api.pages` 移除，`GET /pages/{id}/{name}` 404；探针 D/F 验证 |
| pluginId / pageName 注入 | 排除 | pluginId 白名单 `^[a-z0-9_-]{1,64}$`（`external.py:73`、`api.ts:1660,1695`）；pageName 由后端精确匹配（`registry.py:1366-1371`） |

### 6.2 请求安全（客户端侧排除，服务端缺口见 P2-1）

| 攻击假设 | 结论 | 证据 |
|---|---|---|
| `__proto__`/`constructor`/`prototype` 原型污染 | 排除 | 字段名黑白名单双层（`pages.py:687-699`、`PluginForm.tsx:106-110,152-153`、`api.ts:1677-1683,1992-1994`）；`values/errors` 的键均来自已校验字段名；`buildPluginFormBody` 在赋值前拒绝保留名 |
| 嵌套对象/数组注入 | 排除（客户端） | `buildPluginFormBody` 只接受 string/finite number/boolean（`api.ts:1995-2007`）；`PluginForm` 只构造声明字段（`PluginForm.tsx:288-331`） |
| 超长/超量请求体 | 客户端排除、服务端缺失（P2-1） | 前端 16KB/10 字段/2000 字；服务端无校验（探针 1MB→200、无 413） |
| NaN / Infinity | 排除 | `PluginForm.tsx:307-312` 本地 `Number.isFinite`；`api.ts:1997-1999` 再校验；测试 `pluginSubmit.test.ts:118-120` |
| checkbox 布尔/required | 排除 | 永远发送 boolean，必选未勾本地拦截（`PluginForm.tsx:295-300`） |
| 空字段 | 部分排除 | 文本/数字空 → 省略键（文档一致）；**非必选 select 例外 → P2-2** |
| number 超精度 | 见 P3-11 | `Number()` + JSON double |
| 深层嵌套 / 非对象 JSON | 客户端不会产生；直接 HTTP 可打 500（`P2-1` 证据） | 服务端无扁平校验 |

### 6.3 响应渲染（全部排除）

- **无 `innerHTML`/`dangerouslySetInnerHTML`/`eval`/`new Function`**：在 `frontend/src/components/plugin/` 全目录 grep 无匹配；heading/text/card/list/stat/form 的成功/失败文案全部是 React 文本节点（`PluginLayoutRenderer.tsx:593-833`、`PluginForm.tsx:376-514`）；
- `success_text` 为**静态页面声明**，注册期经 `_clean_text`（单行、拒绝控制符/换行、≤200）且前端 `safeText` 再净化/截断（`pages.py:802-809`、`PluginForm.tsx:117-129,224-225`）；
- 服务端 `detail` 只从 ≤8KB 的响应体里取，`safeText` 剥控制/双向/零宽字符后截断 200（`api.ts:2117-2135`、`PluginForm.tsx:354-358`）；测试 `PluginForm.test.tsx:164-187` 覆盖 RLO/ZWSP；
- 403/401：401 派发 `UNAUTHORIZED_EVENT`（`api.ts:2114-2116`），403/其它错误把 `detail` 显示在表单内、不 `alert`；测试 `pluginSubmit.test.ts:169-211`。

> 保留：过滤集不全（P3-4）。

### 6.4 CSRF / 凭证（浏览器实际利用性排除；文档问题见 P3-5）

- 会话 Cookie `httponly=True, samesite="lax"`（`backend/src/api/auth.py:54-63`）：现代浏览器跨站 POST 不携带 Cookie；
- 额外 Origin/Host 同源校验（`main.py:194-203`）：跨站 Origin/`null` 实测 403；
- CORS 只允许本机回环/Capacitor 本地壳 + 显式 `ZHISHI_CORS_ORIGINS`，且不反射 `null`/`*`（`main.py:97-127`，`backend/tests/test_cors.py`）；
- **未发现可从浏览器页面稳定触发的 CSRF 路径**；"JSON-only"不是实际防线（P3-5）。

### 6.5 状态（全部排除或已列为已知限制）

| 攻击假设 | 结论 | 证据 |
|---|---|---|
| 提交中重复点击/并发提交 | 排除 | `busy` state + 按钮 `disabled` + `handleSubmit` 的 `busy` 守卫；再次提交前 `abort` 旧 controller（`PluginForm.tsx:333-345,367,481-500`） |
| 卸载/切页丢失 abort / 迟到响应 setState | 排除 | 卸载 `abort` + `mounted` ref（`PluginForm.tsx:275-282,345,355,359-362`）；宿主 `submitPluginForm` 外层 signal 会真正 abort fetch（`api.ts:2052-2067`） |
| "切页后表单残留上一页的值" | **误报** | `PluginPage.load()` 在每次切页先 `setPage(null)` + `setLoading(true)`（`PluginPage.tsx:59-66,223-232`），`PluginLayoutRenderer` 整体卸载 → `PluginForm` 重挂载、`useState` 重新初始化；跨页实例复用不成立 |
| 成功后不刷新动态列表 | 文档已承认（`docs/plugins/plugin-c2-page-api.md:413-415`），列为已知限制，不是缺陷 | 同页 `list/stat` 是独立只读请求 |
| `reset` 语义 | 排除 | 成功且 `reset=true` 才清空（`PluginForm.tsx:350-353`），失败不清空 |
| 页面降级后残留表单 | 排除 | 页面从 `api.pages` 删除、端点 404（探针 D/F） |

### 6.6 其它排除

- **C6 iframe 提交表单**：C6 文档 CSP `sandbox allow-scripts`（opaque origin）、`form-action 'none'`、`connect-src 'none'`（`backend/src/api/plugin_ui.py:50-76`），无法带 Cookie 提交宿主表单；与 C2 form 无共享状态；
- **`form` 与 `c6` 混合页面**：注册/读路径规则相互独立、都能通过；未发现功能冲突（仅测试缺失，见 P3-7）；
- **按钮 route 动作**也可 POST 是既有能力，与表单并行不构成新风险（文档表述问题见 P3-8）；
- **跨源部署**（用户在设置页填远程服务器地址）下所有写请求因 Origin≠Host 被 403：这是**预存在**的架构限制，Android 壳已改用 `server.url` 同源方案（`frontend/capacitor.config.ts:3-10` 明确说明），不属于 C2 表单引入的问题，故不列入 P 级；
- **`page-demo` handler 的类型松弛**（`str(body.get("word"))` 会把 dict 变字符串、`bool("false") == True`）：是示例插件的业务代码质量问题，宿主契约要求插件自行校验；仅提示，不单列 P 级。

---

## 7. 测试覆盖评估（与"测试盲区"攻击面对应）

**已覆盖且有效**

- 声明校验矩阵：字段名/类型/属性白名单、`maxLength`/`options` 约束、字段重复、≤10 字段、单页 ≤2 form、文本安全、submit 只 POST、route 与 source 同一矩阵（`backend/tests/test_plugin_c2_forms.py`）；
- 守卫：缺 route/GET-only/存在 POST 三态、读路径延迟页面过滤、warning 去重、真实外部插件安装态降级（同上 + `test_plugin_page_demo.py`）；
- walker 深度防御（3000 层不 RecursionError）；
- 前端：字段渲染、必填/长度本地拦截、扁平 payload、成功/失败/reset、busy、卸载 abort、脏数据整块跳过（`PluginForm.test.tsx`）；
- 提交加载器：白名单/非 POST/重定向/8s/64KB/8KB/204/非 JSON/401/取消（`pluginSubmit.test.ts`）。

**真实盲区（详见 P3-7）**

1. 没有任何测试经过 `src.main.app` 的表单 POST（鉴权 401、CSRF 403、SPA fallback 的真实状态码语义）；
2. 唯一"真实路由"测试断言 GET→405，但生产实际是 404（探针）；
3. 前端三层 mock，没有 `PluginForm → submitPluginForm` 组合测试，P2-3 这类上限组合 bug 天然测不到；
4. 无服务端请求体上限测试（因为功能本身不存在）；
5. 无 form+c6 混合页测试；
6. 无多账号切换下插件内存状态测试（P3-10）；
7. 无 `success_text` 净化测试（只测了错误路径），无 403 detail 渲染测试。

---

## 8. 交付结论

**能否交付：有条件可以交付。** 未发现 P0/P1；route 白名单 + 插件命名空间前缀 + `(route, POST)` 存在性守卫 + 会话鉴权 + SameSite=Lax + 纯文本渲染这套核心边界是成立的，表单组件本身的前端防御（扁平 body、白名单、abort、超时/体积上限、无 innerHTML）实现质量较高。

**必须修（建议阻塞交付）**

1. **P2-1**：服务端补请求体大小/JSON 上限（至少通用 64KB~256KB 硬上限 + 强制 `application/json`），删除未使用的 `MAX_FORM_BODY_BYTES` 或真正实现它，修正 `pages.py:96-97` 与 docs:378-381/400-401 的虚假表述；
2. **P2-2**：非必选 select 的空值/默认值语义与文档对齐（推荐初始为空并渲染空选项；或明确 `default` 并改文档），同时修 placeholder 被忽略的问题。

**建议同批修（成本低、收益高）**

3. **P2-3**：把 16KB 上限调到与"10 字段 × 2000 字符 × UTF-8"自洽（或下调字段上限），文档补组合上限说明；
4. **P3-5**：写请求强制 Origin（或 CSRF token）+ 修正文档对 CSRF 的描述（纯文档 + 几行中间件）；
5. **P3-7**：补一条走 `src.main.app` 的真实会话表单 POST 集成测试（200/401/403），并修正 405 断言。

**可进 backlog（交付后按顺序）**

P3-1（延迟注册语义）→ P3-2/P3-3（读路径与 C6 标准对齐）→ P3-4（bidi 过滤集）→ P3-6（幂等）→ P3-8/P3-9/P3-10/P3-11（文档/示例/语义）。

---

*本报告为只读审计产物：审计过程中未修改任何代码，仅执行测试与一次性探针；唯一写入文件为本报告。*

---

## 9. 修复状态（round 2，c2-forms agent 交付前修复）

本轮修复针对 §3/§4 中「必须修 + 建议同批修 + 低成本」项，所有改动均有测试：

| 项 | 状态 | 修复内容 | 测试 |
|---|---|---|---|
| **P2-1** 服务端不校验表单请求体 | ✅ 已修 | 前端 `submitPluginForm` 带 `X-Zhishi-Plugin-Form: 1`；`backend/src/main.py::_auth_guard` 对该头 POST 强制 `application/json`、Origin 同源、body ≤64KB（Content-Length 早拒 + 无长度时流式累计超限即停 → 413）、顶层对象、≤10 字段、字段名白名单/保留名、值仅 str/有限数字/bool、字符串 ≤2000；不带头的普通插件 POST 行为不变。文档同步为「宿主真实强制」 | `test_plugin_c2_forms_http.py`（401/403、400/413 矩阵、chunked 413、正常 200、普通 POST 不变）；`test_plugin_c2_forms.py::test_validate_form_request_body_*` |
| **P2-2** 非必选 select 静默提交第一项 | ✅ 已修 | 所有 select 初始为空；非必选渲染「未选择」空选项，未选**不发送该键**；必选保持「请选择」+ required 校验；`placeholder` 作为空选项文案 | `PluginForm.test.tsx::非必选 select 默认「未选择」且不发送该键` |
| **P2-3** 16KB 上限小于合法输入 | ✅ 已修 | 前后端上限统一提高到 **64KB**；前端超限文案带实际字节数/上限；文档补「组合上限」说明 | `test_plugin_c2_forms_http.py::test_form_post_accepts_legal_max_combination`（10×2000≈20KB）、`pluginSubmit.test.ts::64KB 上限自洽`（10×2000 中文≈60KB 可提交） |
| **P3-5** CSRF 文档失真 | ✅ 已修 | 文档改写真实防线（`SameSite=Lax` + 表单请求 Origin 强制同源 + JSON-only 是结果不是依据）；带 form 头的请求缺 Origin 直接 403 | `test_plugin_c2_forms_http.py::test_form_post_requires_same_origin`（缺 Origin / 跨站 403） |
| **P3-7** 真实 HTTP 测试盲区 | ✅ 已修 | 新增真实 `src.main.app` 表单 POST 集成测试（401/403/400/413/200）；修正 page-demo 裸 app 的 GET→405 断言（生产 SPA 兜底为 404，由真实 app 测试覆盖）；新增 `PluginForm → submitPluginForm → fetch` 组合测试；新增 form+c6 混合页测试 | `test_plugin_c2_forms_http.py`、`PluginForm.test.tsx::与真实 submitPluginForm 组合`、`test_plugin_c2_forms.py::test_form_and_c6_can_share_a_page` |
| P3-2 读路径复查 form 数量/字段数 | ✅ 已修（低成本项） | `pages.form_limits_problem()` + registry `_visible_pages` 降级 + 去重 warning；篡改 `api.pages` 塞 3+ 表单 / 11 字段表单不再下发 | `test_plugin_c2_forms.py::test_read_path_degrades_page_with_too_many_forms/…_fields` |
| P3-4 bidi/不可见字符集不全 | ✅ 已修（低成本项） | 前后端同步补齐 U+061C / U+2060-U+2064 / U+00AD / U+180E / U+FFF9-U+FFFB | `test_plugin_c2_forms.py::test_form_text_rejects_newly_covered_invisible_chars`；前端 detail 净化用例 |
| P3-1 延迟注册文档口径 | ✅ 文档已修（低成本项） | 明确「加载期守卫会永久删除缺路由页面；读路径只过滤不恢复；路由必须在 register() 内同步注册」 | `test_read_path_filters_late_registered_form_page` 等既有用例 |
| P3-8 「唯一写能力」表述 | ✅ 文档已修（低成本项） | 改为「唯一带字段校验的声明式写入口；button route 也允许 POST（无请求体）」 | — |
| P3-10 page-demo 内存态跨账号 | ✅ 文档/示例已标注（低成本项） | page-demo docstring + 文档明确「闭包内存跨账号共享、reload 清空；真实插件用 api.data 按用户隔离」 | — |
| P3-6 超时≠失败/幂等 | ✅ 文档已补（低成本项） | §1.6 增加 at-least-once 语义说明，要求插件按业务键幂等 | — |
| P3-11 number 语义 | ✅ 文档已补（低成本项） | 写明 number = IEEE754 double；>2^53 丢精度；整数/范围约束由插件校验 | — |
| P3-3 畸形 layout 500 / P3-9 manifest 插件名净化 | ⏳ 仍为 backlog | 需插件主动改写 `api.pages`/manifest 名称，非本轮表单交付范围；已记录在本报告 §4 | — |

**验证**：`pytest backend/tests -q -p no:cacheprovider`、`npx tsc -b`、`npx vitest run` 全绿（见 task-11 交付报告）。
