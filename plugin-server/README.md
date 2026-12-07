# 知拾插件市场服务器（plugin-server）

一个**独立部署**的最小插件市场：上传 zip → 审核队列 → 通过后才能被下载安装。
不依赖 zhixu；**数据库用 PostgreSQL**，包体走本地内容寻址目录（以后可换 S3）。

设计来源见 [../docs/plugin-server-research.md](../docs/plugin-server-research.md)：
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
$env:PLUGIN_SERVER_ADMIN_TOKEN="change-me-admin"
$env:PLUGIN_SERVER_DEV_TOKEN="change-me-dev"
$env:PLUGIN_SERVER_HMAC_SECRET="change-me-hmac"
uvicorn app.main:app --host 127.0.0.1 --port 8790
```

默认（开发）token：`dev-admin-token`（管理员）、`dev-user-token`（开发者）。
**上线必须用环境变量换掉**。

## API

| 方法 | 路径 | 谁能调 | 说明 |
|---|---|---|---|
| GET | `/health` | 公开 | 探活 |
| GET | `/api/v1/plugins?q=` | 公开 | 已上架插件列表 |
| GET | `/api/v1/plugins/{id}` | 公开 | 详情 + 已通过版本 |
| POST | `/api/v1/plugins/{id}/versions` | 开发者 | 上传 zip（multipart：`file` + `changelog`）→ 进审核队列 |
| GET | `/api/v1/me/plugins` | 开发者 | 自己的插件与全部版本状态 |
| POST | `/api/v1/plugins/{id}/versions/{v}/withdraw` | 上传者 | 撤回待审版本 |
| GET | `/api/v1/admin/reviews?status=pending` | 管理员 | 审核队列 |
| POST | `/api/v1/admin/reviews/{version_id}` | 管理员 | `{"action":"approve"\|"reject","note":"..."}` |
| POST | `/api/v1/admin/plugins/{id}/revoke` | 管理员 | 下架（立即阻断下载） |
| GET | `/api/v1/admin/stats` | 管理员 | 统计 |
| GET | `/api/v1/plugins/{id}/versions/{v}/download-url` | 登录 | 拿 600s 签名下载链接 |
| GET | `/api/v1/download/{id}/{v}?exp=&sig=` | 登录 | 实际下载（校验签名 + 查库状态） |

鉴权：`Authorization: Bearer <token>`。

## 状态机

```
version: pending ──approve──► approved ──revoke──► revoked
             │
             ├──reject──► rejected   （可重传同版本）
             └──withdraw► withdrawn  （可重传同版本）

plugin:  active ──revoke──► revoked
```

不变量：

1. 只有 `approved` 版本能被下载
2. 上传者不能审核自己的版本（四眼）
3. 同一 `(plugin_id, version)` 只允许一条未驳回记录（SQLite 部分唯一索引）
4. `plugin.latest_version_id` 指向当前上架版本 → **回滚 = 改指针**
5. manifest 里的 `official` 服务端不认，官方标记只能由服务端写（预留）

## 上传校验

- zip ≤ 20MB（按**实际字节**，不信 zip 头）、≤ 5000 条目
- 拒绝绝对路径 / `..` / 盘符 / 反斜杠
- `plugin.json` 在根目录或唯一顶层目录；`entry` 指向的文件必须存在
- `id` 必须与上传路径一致（防止占别人的 id）
- 同版本重复上传 → 409

## 数据布局

```
PostgreSQL: users / plugins / plugin_versions / reviews / downloads
data/
└─ blobs/ab/<sha256>.zip     # 内容寻址，天然去重
```

## 测试

测试**也跑 PostgreSQL**（每个用例 `DROP SCHEMA public CASCADE` 后重建，互不干扰）：

```bash
cd plugin-server
$env:PLUGIN_SERVER_TEST_DATABASE_URL="postgresql://plugin_market:***@127.0.0.1:5432/plugin_market_test"
python -m pytest tests -q
```

没设这个环境变量时测试会 skip（不会偷偷退回 SQLite）。

覆盖：上传进队列、审核前不可下载、四眼拦截、通过后可下载、驳回后可重传、
重复版本 409、撤回、下架后下载 404、manifest id 不一致、zip 穿越、坏包、过期签名、未登录。

## 与客户端对接（待做）

客户端已有安装器（`backend/src/plugins/external.py`），缺一个 `install_from_remote`：

```
1. GET  {market}/api/v1/plugins            → 目录
2. 用户点安装 → GET .../download-url       （带 zhixu access_token）
3. 下载 zip → 校验 X-Plugin-Sha256
4. 走本地安装流程（validate_manifest + 原子替换 + 台账）
```

> 注意：下载需要登录。这与旧文档《插件开发手册》里「插件服务器不需要登录」冲突，
> 以本服务为准：目录公开、下载要求身份（审核/统计需要）。

## 明确不做

- 不做 OCI/Harbor、不接工作流引擎、不引 Elasticsearch
- 服务端不执行插件代码（扫描只做静态检查，后续接 AST 钩子）
- P0 不做付费商店、不做 React 审核后台（先 curl / 后续再加极简页面）
