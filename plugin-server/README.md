# 知拾插件市场服务器（plugin-server）

一个**独立部署**的最小插件市场：上传 zip → 审核队列 → 通过后才能被下载安装。
不依赖 zhixu；**数据库用 PostgreSQL**，包体走本地内容寻址目录（以后可换 S3）。

设计来源见 [../docs/plugins/zhixu-plugin-management.md](../docs/plugins/zhixu-plugin-management.md)：
- 状态机抄 **Modrinth**（pending / approved / rejected / withdrawn / revoked）
- 四眼原则抄 **Verdaccio**（上传者不能审自己的包）
- 存储用**内容寻址**（`blobs/<sha256[:2]>/<sha256>.zip`，天然去重）
- 下载用**短签名 URL**（600s，每次重新查库，下架立即失效）

## 运行

先建库（示例）：

```sql
CREATE ROLE plugin_market LOGIN PASSWORD '...' CREATEDB;
CREATE DATABASE plugin_market OWNER plugin_market;
CREATE DATABASE plugin_market_test OWNER plugin_market;
```

启动：

```bash
cd plugin-server
python -m venv .venv && .venv\Scripts\pip install -r requirements.txt
$env:PLUGIN_SERVER_DATA="./data"
$env:PLUGIN_SERVER_DATABASE_URL="postgresql://plugin_market:***@127.0.0.1:5432/plugin_market"
$env:PLUGIN_SERVER_ENV="production"                 # dev / test / production（其它值按 production 处理）
$env:PLUGIN_SERVER_ADMIN_TOKEN="change-me-admin-token"   # ≥16 字符
$env:PLUGIN_SERVER_DEV_TOKEN="change-me-dev-token"       # ≥16 字符
$env:PLUGIN_SERVER_HMAC_SECRET="change-me-hmac-secret"   # ≥16 字符
$env:PLUGIN_SERVER_SIGNING_KEY="<base64 32 字节种子 或 PKCS8 PEM>"  # official 签名私钥（保密）
$env:PLUGIN_SERVER_SECURE_COOKIES="auto"            # auto / true / false
uvicorn app.main:app --host 127.0.0.1 --port 8790
```

默认（开发）token：`dev-admin-token`（管理员）、`dev-user-token`（开发者）。
**上线必须用环境变量换掉**：`PLUGIN_SERVER_ENV=production` 时，若仍是默认 token/密钥或
长度 <16，服务会**拒绝启动**（fail-fast）；开发环境只会打 warning。

**token 轮换**：每次启动都会按环境变量 upsert 种子账号（`token_hash`/`is_admin` 一起更新），
所以改 `PLUGIN_SERVER_ADMIN_TOKEN` 后重启，旧 token 立即失效、新 token 立即生效。
轮换 `PLUGIN_SERVER_HMAC_SECRET` 只会让已签发的**下载链接**失效；审核后台会话是
服务端 PG 会话表（opaque sid），不受 HMAC 轮换影响，请用后台「退出登录」或删除
`admin_sessions` 行来吊销。

### official 插件签名（对外发布必读）

官方身份不是数据库里的布尔值：管理员在后台点「设为官方」时，市场用 **Ed25519 私钥**
对 **当前 latest approved 版本** 的 `plugin_id|version|sha256` 签名，签名随公开详情
/download-url 返回；客户端必须用本地配置的公钥验签通过才写 official 台账。

1. 生成密钥（仓库根目录）：

   ```bash
   python scripts/generate_plugin_signing_key.py
   ```

   把输出的 `PLUGIN_SERVER_SIGNING_KEY` 配到市场环境变量（**保密**），把
   `plugins.market_public_key` 配到客户端 `config.yml`（可公开，**不要**通过网络下发）。
2. 生产环境（`PLUGIN_SERVER_ENV` 非 dev）使用代码里的开发默认种子会**拒绝启动**。
3. 轮换密钥：重新生成 → 市场换私钥并重新标记 official（旧签名对旧版本仍有效，但
   客户端新公钥只认新签名）→ 客户端更新公钥。旧版本不会继承新标记。
4. 下架（revoke）会清空 official 与签名；restore 不恢复 official，需要重新标记。
5. 客户端只接受 **https 或本机 loopback** 市场的 official；明文远程市场一律降级为
   `verified`。

### HTTPS 反向代理（对外部署必读）

审核后台的会话 cookie 只在 HTTPS 下带 `Secure`。有两种正确配置方式：

1. **让 uvicorn 信任代理**（推荐）：反代转发 `X-Forwarded-Proto: https`，并启动
   `uvicorn app.main:app --proxy-headers --forwarded-allow-ips=<反代 IP>`
   （或环境变量 `FORWARDED_ALLOW_IPS=<反代 IP>`）。默认只信任 `127.0.0.1,::1`，
   容器网络/异地反代必须显式配置，否则 scheme 仍是 http，`Secure` 会静默丢失。
2. **显式强制**：`PLUGIN_SERVER_SECURE_COOKIES=true`，不依赖代理头。

Caddy/nginx 示例：Caddy 默认转发 `X-Forwarded-Proto`；nginx 需
`proxy_set_header X-Forwarded-Proto $scheme;`。应用不直接提供 TLS，也建议在反代层加 HSTS。

> 登录限流按 `request.client.host` 计数；同样需要 uvicorn 信任代理（上面的
> `--proxy-headers --forwarded-allow-ips`），否则反代后所有访问者会被当成同一个代理 IP。


## API

| 方法 | 路径 | 谁能调 | 说明 |
|---|---|---|---|
| GET | `/health` | 公开 | 探活 |
| GET | `/admin` | 管理员 | **审核后台**单页 HTML（未登录返回登录页，401） |
| POST | `/api/v1/admin/login` | 公开（需 admin token） | `{"token":"..."}` → 签发 HttpOnly 会话 cookie（同一 IP 失败 5 次锁 5 分钟） |
| POST | `/api/v1/admin/logout` | 管理员 | 退出，**服务端吊销**当前会话并清 cookie |
| GET | `/api/v1/plugins?q=` | 公开 | 已上架插件列表 |
| GET | `/api/v1/plugins/{id}` | 公开 | 详情 + 已通过版本（**不含**内部审核备注 `review_note`） |
| POST | `/api/v1/plugins/{id}/versions` | 开发者 | 上传 zip（multipart：`file` + `changelog`）→ 进审核队列 |
| GET | `/api/v1/me/plugins` | 开发者 | 自己的插件与全部版本状态（含 `review_note`） |
| POST | `/api/v1/plugins/{id}/versions/{v}/withdraw` | 上传者 | 撤回待审版本 |
| GET | `/api/v1/admin/reviews?status=pending` | 管理员 | 审核队列（status 也支持 approved / rejected / revoked） |
| POST | `/api/v1/admin/reviews/{version_id}` | 管理员 | `{"action":"approve"\|"reject","note":"..."}`；**reject 时 note 必填** |
| POST | `/api/v1/admin/plugins/{id}/revoke` | 管理员 | 下架：**所有 approved/pending 版本一起 revoked**；note 必填 |
| POST | `/api/v1/admin/plugins/{id}/restore` | 管理员 | 恢复被下架插件（只解封插件，**不复活历史版本、不恢复 official**） |
| POST | `/api/v1/admin/plugins/{id}/official` | 管理员 | `{"official": true/false}`：对 latest approved 版本签名/取消 official；写接口校验 Origin |
| GET | `/api/v1/admin/stats` | 管理员 | 统计（plugins/versions/pending/approved/rejected/revoked/downloads） |
| GET | `/api/v1/plugins/{id}/versions/{v}/download-url` | 登录 | 拿 600s 签名下载链接 |
| GET | `/api/v1/download/{id}/{v}?exp=&sig=` | 登录 | 实际下载（校验签名 + 查库状态） |

鉴权：`Authorization: Bearer <token>`；审核后台的管理 API 也接受登录后拿到的会话 cookie。
所有 `/admin` 与 `/api/v1/admin/*` 响应都带 `Cache-Control: no-store, private`。

## 审核后台（/admin）

启动服务后，浏览器打开 **http://127.0.0.1:8790/admin**，输入管理员 token（即
`PLUGIN_SERVER_ADMIN_TOKEN` 的值，开发默认 `dev-admin-token`）登录。

页面能力：

- **待审队列**：插件名 / 版本 / 上传者 / changelog / 大小 / sha256 前 12 位 / 提交时间 /
  插件当前状态；插件已下架时「通过」按钮禁用（服务端也会 409）
- **通过**：确认后立即审核通过，列表自动刷新，并显示成功/失败提示
- **驳回**：弹窗填写备注；备注**前端 + 服务端双重必填**（空备注返回 400）
- **已通过 / 已驳回 tab**：复用 `GET /api/v1/admin/reviews?status=...`；展示历史审核备注；
  已通过 tab 可**下架**插件（下架备注必填，取消弹窗则中止）
- **已下架 tab**：展示被 revoke 的版本，可对「插件仍为 revoked」的插件执行**恢复上架**
  （restore 只解封插件，历史版本保持 revoked，需新版本重新过审）
- **统计**：插件 / 版本 / 待审 / 已通过 / 已驳回 / 已下架 / 下载数
- **退出登录**：服务端吊销会话（旧 cookie 立即 401，不可重放）

认证与会话：

- 登录签发 `market_admin_session` cookie：**opaque 随机 sid**（`secrets.token_urlsafe(32)`），
  服务端 `admin_sessions` 表存 `sha256(sid)` / user_id / expires_at / revoked，
  **可单独吊销**；有效期 **8 小时**，`HttpOnly` + `SameSite=Lax` + `Path=/`
- `Secure` 由 `PLUGIN_SERVER_SECURE_COOKIES` 控制：`auto` 时按 ASGI scheme 或
  `X-Forwarded-Proto: https`；反向代理部署见上一节
- 每次请求查会话表 + 回库确认用户仍是管理员；退出/过期/被吊销的旧 cookie 立即失效
- 前端 JS **不保存 token**：token 只在登录请求体里出现一次，之后靠 HttpOnly cookie
- curl/自动化仍可用 `Authorization: Bearer <admin token>` 调管理 API（两种方式都支持）
- 登录防爆破：同一来源 IP 连续失败 5 次 → 锁定 5 分钟（进程内计数），失败写审计日志；
  锁定期间返回 429 + `Retry-After`

安全措施：

- 除 login 外所有 admin API 都要求管理员身份：未登录 `401`，非管理员 `403`
- 页面 CSP：`default-src 'none'`；`script-src`/`style-src` 只允许本次请求的 **nonce**，
  **不放开** `'unsafe-inline'`；无外链资源、无内联事件属性（`onclick` 等）；
  额外 `X-Frame-Options: DENY`、`Permissions-Policy`、`Referrer-Policy: no-referrer`
- 插件名 / changelog / 上传者 / sha256 / 时间 / 审核备注等所有动态字段服务端 `html.escape`，
  前端刷新时用 `textContent` 重建 DOM，双保险防 XSS
- 管理后台全部响应 `Cache-Control: no-store, private` + `Pragma: no-cache`；
  `SameSite=Lax` 缓解 CSRF（写操作均为 JSON POST）
- 公开详情接口不下发 `review_note`（仅管理员与上传者可见）

截图路径（占位，未生成）：`docs/screenshots/plugin-market-admin.png`。

> 注意：`/admin` 未登录时返回 **401 + 登录页 HTML**（浏览器仍会渲染），登录后同一
> URL 返回 200 控制台；这样页面本身也满足「admin 路由必须鉴权」。401 响应不带
> `WWW-Authenticate`，不会触发浏览器 Basic 认证弹窗。

### 本轮对抗审查（B 部分）修复状态

| 编号 | 状态 | 修复 |
|---|---|---|
| B-P1-1 Secure cookie | ✅ 已修 | `PLUGIN_SERVER_SECURE_COOKIES=auto/true/false`；auto 认 scheme + `X-Forwarded-Proto`；README 写清 `--proxy-headers --forwarded-allow-ips`；测试覆盖 http/https/反代头/显式配置 |
| B-P2-1 登出重放 | ✅ 已修 | opaque sid + `admin_sessions` 服务端会话表；logout 置 `revoked=1`；旧 cookie 重放测试 401 |
| B-P2-2 登录限流 | ✅ 已修 | 同 IP 连续失败 5 次锁 5 分钟（进程内）；429 + `Retry-After`；失败写审计日志 |
| B-P2-3 默认凭据/轮换 | ✅ 已修 | 非 dev 环境默认/短密钥 fail-fast；`upsert_seed_user` 真 upsert（token_hash/is_admin 更新）；轮换测试 |
| B-P2-4 下架被复审复活 | ✅ 已修 | revoke 撤销全部 approved/pending 版本；revoked 插件 approve 返回 409；新增显式 restore（不复活历史版本）；后台增「已下架」tab + 插件状态列 |
| B-P2-5 review_note 泄漏 | ✅ 已修 | 公开 `_public_version` 移除 `review_note`；admin/owner 仍可见 |
| B-P2-6 管理 JSON 缓存头 | ✅ 已修 | `/admin` 与 `/api/v1/admin/*` 中间件统一加 `no-store, private` + `Pragma` |
| B-P2-7 备注必填 | ✅ 已修 | reject / revoke 服务端强制 note 非空（400）；后台展示审核备注 |
| B-P2-8 测试脚手架 | ✅ 已修 | `app.main` 改惰性 `__getattr__`（import 不连库）；测试显式覆盖 env；库名必须 `_test` 才允许 DROP SCHEMA |
| B-P3-1 会话可预测 | ✅ 已修 | 随机 opaque sid（不再是 `uid.exp.sig` 确定性值） |
| B-P3-10 下架取消 | ✅ 已修 | 下架/恢复弹窗点取消即中止 |
| B-P3-6 占位符漏传 | ✅ 已修 | `_render` 发现模板占位符没传值直接 `RuntimeError` |
| B-P3-8 安全响应头 | ⚠️ 部分 | 应用补 `X-Frame-Options` / `Permissions-Policy`；HSTS 建议在反代层加（应用不直接提供 TLS） |
| B-P3-11 队列分页 | ❌ 未做 | 队列仍全量渲染；大批量审计积压时需后续加 `?limit=&cursor=` |
| B-P3-13 登录 body 大小 | ❌ 未做 | 未在应用层限制 JSON body；依赖反代 `client_max_body_size` |
| B-P3-15 Origin 校验 | ❌ 未做 | 未加 `Origin`/`Sec-Fetch-Site` 白名单（CSRF 已由 JSON-only + SameSite=Lax + 无 CORS 阻断） |
| B-P3-12 revoked 元数据可见 | ⚠️ 保留 | 下架后公开详情仍可看到插件元数据（下载已阻断）；产品语义未调整 |

## 状态机

```
version: pending ──approve──► approved ──revoke──► revoked
             │
             ├──reject──► rejected   （可重传同版本）
             └──withdraw► withdrawn  （可重传同版本）

plugin:  active ──revoke──► revoked ──restore──► active
```

不变量：

1. 只有 `approved` 版本能被下载，且插件必须是 `active`
2. 上传者不能审核自己的版本（四眼）
3. 同一 `(plugin_id, version)` 只允许一条未驳回记录（PostgreSQL partial unique index）
4. `plugin.latest_version_id` 指向当前上架版本 → **回滚 = 改指针**
5. manifest 里的 `official` 服务端不认，官方标记只能由服务端写（预留）
6. `revoke` 是插件级安全处置：插件下架时**所有 approved/pending 版本一起 revoke**；
   `revoked` 插件的新版本 `approve` 会被 409 拒绝，必须先显式 `restore`
7. `restore` 只解封插件（`status='active'`），**不复活历史版本**；需要新版本重新审核通过
8. 公开详情不下发 `review_note`；仅管理员审核接口与上传者 `/api/v1/me/plugins` 可见
9. `reject` / `revoke` 必须带非空备注（服务端 400），审计表 `reviews.note` 因此不会为空

## 上传校验

- zip ≤ 20MB（按**实际字节**，不信 zip 头）、≤ 5000 条目
- 拒绝绝对路径 / `..` / 盘符 / 反斜杠
- `plugin.json` 在根目录或唯一顶层目录；`entry` 指向的文件必须存在
- `id` 必须与上传路径一致（防止占别人的 id）
- 同版本重复上传 → 409

## 数据布局

```
PostgreSQL: users / plugins / plugin_versions / reviews / downloads / admin_sessions
admin_sessions: sha256(sid) / user_id / expires_at / revoked / created_at  ← 审核后台服务端会话
data/
└─ blobs/ab/<sha256>.zip     # 内容寻址，天然去重
```

## 测试

测试**也跑 PostgreSQL**（每个用例 `DROP SCHEMA public CASCADE` 后重建，互不干扰）；
为防误删生产库，连接串的库名**必须以 `_test` 结尾**，否则 fixture 直接断言失败：

```bash
cd plugin-server
$env:PLUGIN_SERVER_TEST_DATABASE_URL="postgresql://plugin_market:***@127.0.0.1:5432/plugin_market_test"
& <仓库根>/.venv/Scripts/python.exe -m pytest tests -q
```

没设这个环境变量时测试会 skip（不会偷偷退回 SQLite）。最近一次本地实测：
`48 passed`（`test_api.py` 13 + `test_admin.py` 35）。

覆盖：

- 原有 API：上传进队列、审核前不可下载、四眼拦截、通过后可下载、驳回后可重传、
  重复版本 409、撤回、下架后下载 404、manifest id 不一致、zip 穿越、坏包、过期签名、未登录
- 审核后台：登录成功/失败、cookie 属性（HttpOnly/SameSite/Max-Age）、未登录 401、
  非管理员 403、会话过期/篡改/登出后重放 401、**HTTPS/反代/显式配置下的 Secure**、
  **登录失败 5 次锁定 + 失败审计**、**默认凭据 fail-fast / token 轮换生效**、
  通过/驳回/下架/恢复流程、**revoke 全版本 + 已下架插件不可复审**、
  **公开详情无 review_note**、**admin JSON no-store**、驳回/下架备注必填、
  XSS 转义（插件名/changelog/审核备注含 `<script>`）、严格 CSP、nonce 每次不同、
  模板占位符漏传报错、import 不建库（惰性 ASGI 入口）


## 与客户端对接（待做）

客户端已有安装器（`backend/src/plugins/external.py`），缺一个 `install_from_remote`：

```
1. GET  {market}/api/v1/plugins            → 目录
2. 用户点安装 → GET .../download-url       （带 zhixu access_token）
3. 下载 zip → 校验 X-Plugin-Sha256
4. 走本地安装流程（validate_manifest + 原子替换 + 台账）
```

> 注意：下载需要登录。这与旧文档里「插件服务器不需要登录」的说法冲突，
> 以本服务为准：目录公开、下载要求身份（审核/统计需要）。

## 明确不做

- 不做 OCI/Harbor、不接工作流引擎、不引 Elasticsearch
- 服务端不执行插件代码（扫描只做静态检查，后续接 AST 钩子）
- P0 不做付费商店；审核后台不做 React/构建链，只有无依赖的单页 `/admin`（v1）
