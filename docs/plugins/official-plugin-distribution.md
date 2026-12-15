> **当前状态（2026-12）**：本文描述的是官方插件分发机制，不是“开箱即用的官方商店”。
> 当前仓库 `backend/official_plugins/` 只有 `__init__.py`，没有随包 official 插件；市场/签名
> 需要单独部署 `plugin-server`、配置市场公钥与签名私钥。没有这条链路时，不要把
> official 当成安装版可用的现成路径；普通本地 zip 仍是 explicit（除非传 sha256 变为 verified）。
> 另：`verified` 与 `official` 的能力仍等价（受信能力）；本地自算 sha256 只代表完整性，
> 不是发布者认证，详见 §9 与 `plugin-development.md`。
>
# 官方插件分发：预装常驻 + 可勾选 + 市场 official（签名版）

> 相关：[plugin-development.md](./plugin-development.md)、[zhixu-plugin-management.md](./zhixu-plugin-management.md)、[english-plugin.md](./english-plugin.md)、[review-official-dist-adversarial.md](../archive/reviews/review-official-dist-adversarial.md)。

本轮把「官方插件」从**内置 Python 包**改成**随主程序预装的外部插件**，并给它加上
**Ed25519 签名**的密码学锚点：

```
backend/official_plugins/<id>/         scripts/build_official_plugin.py
        │                                │
        │ ① 首次启动预装（复制 + 台账 + 自愈）│ ② 打 zip（可复现 sha256）
        ▼                                ▼
storage/plugins/<id>/  ◄──────────  插件市场（上传 → 审核 → 管理员标记 official + 签名）
        │ ③ 加载（服务端台账 official）      ▲
        ▼                                  │ 客户端：https + 公钥验签 + sha256
设置页：官方/预装徽章、可勾选、预装不可卸载     └─ 市场安装写 official 台账（trust=official）
```

---

## 1. 三种「官方」

| 形态 | 位置 | 能停用 | 能卸载 | 能从市场升级 | 信任级别 |
|---|---|---|---|---|---|
| **内置插件**（builtin） | `backend/src/plugins/builtin/<id>/`（`english` 核心） | ✅ | ❌（PATCH 停用） | ❌ | `builtin`（api.official=True） |
| **预装官方插件** | `backend/official_plugins/<id>/` → 首次启动复制到 `storage/plugins/<id>/` | ✅ | ❌（DELETE 返回 400） | ✅（仅 official 渠道） | `official`（服务端台账） |
| **市场安装的官方插件** | 市场 zip → `storage/plugins/<id>/` | ✅ | ✅ | ✅ | `official`（服务端台账 + 验签） |

共同点：官方信任（`host_ui` / 提示词 / 技能 / override）只在
**服务端台账 `official_source="server"`** 时成立；区别是代码从哪来、能不能删。

> ⚠️ **包内 `plugin.json` 的 `"official": true` 不参与信任判定**（P4-1），打包脚本也会
> 把它从 zip 的清单里去掉。official 只来自：
> 1. 预装（随主程序发布 + 服务端写台账）；
> 2. 市场 official 版本（**Ed25519 签名验签通过**）。
>
> 本地安装的 `verified` 只代表「安装时 sha256 一致」，不是发布者认证；official 才是。

---

## 2. 预装机制（启动 + 自愈）

### 2.1 包源目录与路径解析

```
backend/official_plugins/
├── __init__.py                     # 只为让测试/脚本能 import official_plugins.*；不注册插件
└── english_wordbook/               # 目录名必须 == plugin.json 的 id
    ├── plugin.json                 # 与市场包同一套清单格式
    ├── __init__.py                 # entry：PLUGIN 元信息 + register(api)
    ├── routes.py  store.py  tools.py
    └── ui/                         # 可选：C6 前端包（build 脚本一起打进 zip）
```

路径**不用** `__file__.parents[2]`，而是 `core.paths.resource_dir() / "official_plugins"`，
和 `prompts` / `skills` 同一套运行环境：

- 开发：`backend/official_plugins`；
- PyInstaller：`sys._MEIPASS/official_plugins`（`backend/packaging/zhishi-backend.spec`
  的 `datas` 带上该目录）；
- Docker：`Dockerfile` 的 `COPY backend/official_plugins ...`；
- Android（Chaquopy）：构建需把 `official_plugins/` 复制到 Python 资源根（和 `src/` 同级）；
- 特殊布局可用环境变量 `ZHISHI_OFFICIAL_PLUGINS_DIR` 覆盖。

**源目录缺失/不可读不再静默**：`report.errors` + 进程 warning + `status().errors` 一条
「官方插件包源目录不存在（打包/Android 资源可能漏了 official_plugins）」。

代码约定：包内互相引用用相对导入（`from . import store`）；需要主程序异常时写
`from src.core.errors import AppError`；不要 `from src.plugins.builtin...` / `from ....core...`。

### 2.2 启动流程

`plugins/registry.py::_load_external()` 在扫描外部插件前调用
`external.preinstall_official_plugins()`（`mount_routes()` / `warmup_async()` /
`reload()` 都会触发）：

1. 遍历包源，读并校验 `plugin.json`（id 必须等于目录名），拒绝符号链接、套 20MB/5000 文件上限；
2. **健康检查** `_preinstall_repair_reason()`：
   - 目标不存在 → 全新预装；
   - 目标存在但台账缺失/非 official、缺 `plugin.json`、只剩 `data/`、或**代码树摘要与
     台账 sha256 不一致**（被篡改）→ 用包源自愈覆盖（`force=True`，保留 `data/`）；
   - 市场官方升级过的目录（台账 `source=market`）→ 跳过，不降级覆盖；
3. 复制到 `storage/plugins/` 下临时目录（跳过 `data/`、`__pycache__`、`*.pyc`）→
   原子替换；失败回滚；
4. 写安装台账（读-改-写在同一把锁内，并发不丢条目；写失败进 `report.errors`，下次启动重试）：
5. 校验台账已写入且 sha256 与目录一致，否则报错（下次启动自愈）。

```json
{
  "english_wordbook": {
    "version": "0.1.0",
    "api_version": "1",
    "source": "preinstalled",
    "trust": "official",
    "official": true,
    "official_source": "server",
    "sha256": "<包内容树摘要：按相对路径排序，不含 data/ 与 pycache>",
    "installed_at": "2026-12-07T10:00:00+00:00"
  }
}
```

加载时 `trust_of()` 对 `source=preinstalled` 的记录**再算一次树摘要**：与台账不一致 →
按 `untrusted` 处理（fail closed）。预装的正常路径会先自愈，所以这层兜的是「预装与加载
之间被并发篡改」。

### 2.3 幂等 / 失败 / 默认启停

| 场景 | 行为 |
|---|---|
| 目录健康 | **跳过**（不覆盖、不改台账/用户数据） |
| 台账 `.trust.json` 丢失/损坏 | **自愈**：目录健康则重建官方台账；代码也坏则从包源恢复 |
| 只剩 `data/` / 缺 `plugin.json` | **自愈**：重新复制代码，`data/` 搬回 |
| 安装后代码被篡改 | **自愈**：树摘要不符 → 包源覆盖 + 重写台账（加载前也是 fail-closed） |
| 市场官方升级过（source=market） | 跳过（升级是用户意图，不降级覆盖） |
| 复制/写台账失败 | 只 warning + `report.errors`/`status.errors`，**不阻断启动**，下次启动重试 |
| 首次预装 | **不写** `plugins.external.<id>` → 外部插件默认启用 |
| 用户停用后重启 | 开关仍在 → 不会重新启用（预装只保证代码/台账，不碰用户意图） |
| 用户手工删掉目录 | 下次加载自愈重装（常驻语义） |
| 与内置插件同 id | 跳过预装（交给内置加载） |

---

## 3. 可勾选（启用 / 停用 / 卸载）

### 3.1 启用 / 停用（现有 PATCH）

```
PATCH /api/v1/system/plugins/{plugin_id}   {"enabled": false}
```

停用：`disable` 生命周期钩子 → 写 `plugins.external.<id>: false` → reload（路由/工具/
页面/技能/事件整体摘掉，代码与 data/ 不动）；启用反之。设置页开关直接用它。

前端（`PluginsPage`）现在按后端字段展示：

- `official: true` 的外部插件归到「官方」分组，显示「官方」徽章；
- `preinstalled: true` 显示「官方 · 预装」，**不渲染卸载按钮**，提示「只能停用」；
- 第三方插件保持原样；市场 official（可卸载）显示「官方」但仍可卸载。

### 3.2 卸载语义

| 插件 | `DELETE /api/v1/system/plugins/{id}` |
|---|---|
| 内置（`english`） | 400「内置插件，不能卸载；要停用请用 PATCH」 |
| **预装官方**（台账 `source=preinstalled`） | **400「预装官方插件只能停用不能卸载」**（`code=OFFICIAL_PLUGIN_PREINSTALLED`） |
| 台账丢失但包源里有同 id 官方包 | 同样 400（不能靠删台账绕过保护） |
| 市场安装的官方 | ✅ 允许卸载（删代码 + 清本地/云端插件数据） |
| 普通外部插件 | ✅ 允许卸载 |

拒绝发生在生命周期钩子 / detach / 数据清理之前，代码、台账、数据保持原样；
`external.uninstall()` 还有一层同样兜底。

---

## 4. 市场发布链路（official + 签名）

### 4.1 生成签名密钥（一次性）

```bash
python scripts/generate_plugin_signing_key.py            # 人类可读
python scripts/generate_plugin_signing_key.py --json     # 脚本化
```

输出：

```bash
PLUGIN_SERVER_SIGNING_KEY=<base64 32 字节种子>     # 市场进程环境变量，保密
plugins:
  market_public_key: "<base64 32 字节公钥>"        # 客户端 config.yml，公开
```

- 私钥只放市场服务器环境变量（也支持 PKCS8 PEM），**不要**提交/下发客户端；
- 公钥由客户端**本地配置**（环境变量 `ZHISHI_PLUGIN_MARKET_PUBLIC_KEY` 或
  `config.yml` 的 `plugins.market_public_key`），不通过网络获取，中间人无法替换；
- 生产环境 `PLUGIN_SERVER_ENV` 非 dev 时使用开发默认种子会**拒绝启动**；轮换密钥 =
  重新生成 → 市场换私钥并重新标记 official → 客户端更新公钥。

### 4.2 打包

```bash
python scripts/build_official_plugin.py english_wordbook
python scripts/build_official_plugin.py --all --out build/market
```

- 输出 JSON：`{"ok": true, "built": [{"plugin_id","version","sha256","size","path"}]}`；
- zip 内容 = 包源（跳过 `data/`、`__pycache__`、`*.pyc`、隐藏文件；**拒绝符号链接**）；
  清单里的 `official` 字段会被移除（避免误导）；
- 固定 zip 时间戳 + 排序 → 同源码构建同 sha256（可复现、可核对）。

### 4.3 上传 → 审核 → 标记 official（plugin-server）

1. 上传 zip → `pending`；管理员审核 → `approved`，成为 `latest_version`（流程不变）；
2. 管理员在后台点「设为官方」（或
   `POST /api/v1/admin/plugins/{id}/official {"official": true}`）：
   - 只对 **当前 latest approved 版本** 生效（版本级 `plugin_versions.official`）；
   - 市场用 Ed25519 私钥对 `plugin_id|version|sha256` 签名，签名存
     `plugin_versions.official_signature`，公开详情/download-url 返回；
   - 审计行记录 `plugin_id + version + sha256`；
   - **没有 approved 版本 → 400**；**插件已下架 → 409**；
   - 写接口校验 `Origin`/`Referer` 与后台同源（SameSite=Lax 之外再挡一层 CSRF）。
3. 公开接口：

```http
GET /api/v1/plugins
{"plugins": [{"plugin_id": "english_wordbook", "official": true, ...}]}

GET /api/v1/plugins/english_wordbook
{"official": true,
 "latest": {"version": "0.2.0", "sha256": "...", "official": true,
            "official_signature": "<base64 Ed25519>"},
 "versions": [{"version": "0.2.0", "official": true, "official_signature": "..."},
              {"version": "0.1.0", "official": false, "official_signature": null}]}

GET /api/v1/plugins/english_wordbook/versions/0.2.0/download-url
{"url": "...", "sha256": "...", "official": true, "official_signature": "..."}
```

4. **版本级语义**：标记只签 latest；新版本过审成为 latest 时，插件级 official 自动
   失效（需管理员重新标记）；旧 approved 版本不会继承 official。
5. **revoke/restore**：下架清空插件级 + 版本级 official 与签名；restore 只恢复
   上架状态，**不恢复 official**（需重新标记）。
6. 数据库：`plugins.official`、`plugin_versions.official/official_signature`，schema 用
   `CREATE TABLE IF NOT EXISTS` + `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` 兼容老库。

---

## 5. 客户端安装链路（市场 → 验签 → official 台账）

```
POST /api/v1/system/plugins/market/install {"plugin_id": "...", "version": "..."}
  → market_client.download_package()
       GET /plugins/{id}            → 目标版本的 sha256 / official / official_signature
       GET .../download-url         → sha256 必须与版本详情一致；**URL 必须与市场同源**
       下载 + 本地重算 sha256       → 不一致直接丢弃（Bearer token 不会外带）
  → official 判定（四条全过才 True）：
       ① 市场 URL 是 https（本机 loopback 例外，开发用）
       ② 配置了 plugins.market_public_key
       ③ 该版本 official=true 且有签名
       ④ Ed25519 验签 "plugin_id|version|实际sha256" 通过
  → 系统层：只读解析 zip 的 plugin.json，id 必须 == 请求 plugin_id（否则 400）
  → external.install_from_zip(source="market", expected_sha256, official, expected_plugin_id)
       - install_package 再校验 manifest.id == expected_plugin_id（双重绑定）
       - official 只在 source=="market" + sha256 校验通过时生效，否则降级 verified
       - 预装官方 id 拒绝非 official 包覆盖（只能官方渠道升级）
  → 台账写 {trust: "official", official: true, official_source: "server",
            source: "market", sha256}
  → 清卸载标记 → reload → 跑 install 生命周期钩子
```

降级时：安装照常完成（`trust=verified`），响应带
`official=false`、`official_declared=true`、`official_reason`（例如「市场不是 https」
「未配置市场公钥」「签名校验失败」），客户端日志 warning。

---

## 6. 升级语义（同 id）

市场安装入口对同 id 走 `_replace_atomically`：

1. 新包解压到 `storage/plugins/` 下临时目录（同一文件系统）；
2. 旧目录备份为 `<id>.bak` → 新目录原子替换 → 失败回滚；
3. **旧 `data/` 搬进新目录**（安装包里的 `data/` 会被跳过）；
4. 台账更新为新版本/新 sha256/official 状态；reload + `install` 钩子（`first_install=false`）。

预装官方插件的「升级」= 从市场装同 id 新版本（必须是 official + 验签通过）：代码替换、
data/ 保留、台账 `source` 从 `preinstalled` 变 `market`（此后允许卸载），`official`
保持。**非 official 包不能覆盖预装官方 id**（400）。

---

## 7. 可观测 / 排查

- `GET /api/v1/system/plugins`：外部插件带 `source/trust/official/preinstalled/state/
  state_reason`；预装应为 `trust=official`、`official=true`、`preinstalled=true`、`state=ready`；
- `status.errors`：预装源目录缺失、复制/写台账失败、加载失败、信任门降级（含
  「代码与台账不一致」）都会进这里；
- `GET /api/v1/system/plugins/{id}/logs`：插件日志；
- 安装台账：`storage/plugins/.trust.json`（排查为什么被信任 / 为什么不是 official）；
- 市场审计：`reviews` 表（official/unofficial 行含 plugin_id/version/sha256）；
- 打包脚本输出 sha256，可和市场后台/台账逐字节核对。

---

## 8. 测试

> 下表是历史测试清单；已删除的 `test_plugin_english_wordbook.py`、
> `test_plugin_official_distribution.py` 不再存在，当前以实际测试文件为准。

| 文件 | 覆盖 |
|---|---|
| `backend/tests/test_english_plugin_merged.py`（合并后） | 迁移后官方插件行为不变（84 用例：页面/工具/技能/数据/时区/账号隔离） |
| `backend/tests/test_market_client_official.py` | Ed25519 验签：正确→official；篡改包/sha/跨 id/跨版本/无公钥/坏公钥→降级；明文远程市场→不授予；http loopback→允许；download_url 跨源→拒绝；版本级不继承 |
| `plugin-server/tests/test_official.py` | 版本级签名、签名可验、无 approved 版本 400、新版本不继承、旧版本不继承、revoke 清 official、restore 不恢复、revoked 标记 409、Origin/CSRF、非法输入、审计含版本/sha、后台按钮、pending 不可下载 |
| `frontend/src/features/settings/PluginsPage.official.test.tsx` | 官方/预装徽章、预装隐藏卸载并提示「只能停用」、市场 official 可卸载、第三方不变 |
| `plugin-server/tests/test_api.py` / `test_admin.py` | 原有上传/审核/下载/后台安全回归 |

跑法：

```bash
cd backend && python -m pytest tests -q -p no:cacheprovider
cd plugin-server && \
  PLUGIN_SERVER_TEST_DATABASE_URL=postgresql://plugin_market:***@127.0.0.1:5432/plugin_market_test \
  python -m pytest tests -q
cd frontend && npx tsc -b && npx vitest run
```

---

## 9. 未实现项 / 边界（诚实登记）

- **official 的边界**：签名解决「市场响应被替换」；本机写权限仍然等于进程内完全信任
  （插件是 Python 代码）。预装源目录在开发/单机安装布局下用户可写——如果被本地篡改，
  预装自愈 + 加载前树摘要校验会 fail closed，但**不能防御同权限本地攻击者**。
- **`verified` 与 `official` 能力仍等价**：`HOST_TRUST_BASES = {verified, official}`，
  本地自填 sha256 的安装仍是 verified（安装完整性，不是发布者认证）。若要把 verified
  降级为「不可用 host/AI」，需要另开产品决策（会影响现有手工安装插件的能力）。
- **自动更新**：市场有新版不会自动推送；用户在设置页/市场显式点安装升级。账号级启用
  状态与「自动安装官方/已审插件」未接 zhixu `user_plugins`。
- **下架联动**：市场 revoke 后已安装客户端不会自动禁用/卸载（无轮询）；但新安装/升级
  拿不到 revoked 版本，且官方身份已在新一轮标记中清空。
- **离线宽限**：`security.offline_grace_hours` 只有声明字段，未执行校验。
- **账号级启停**：停用是设备级 `config.yml`（`plugins.external.<id>`），不随账号同步。
- **预装失败重试**：只在下次进程启动/`reload` 时重试，没有后台重试队列。
- **插件数据 schema 版本校验**（设计 §9.7）未实现；升级需插件自己保证数据兼容。
- **Android/PyInstaller 真机**：路径已改为 `resource_dir`，本仓库确认了 Docker/spec 的
  `datas`/COPY；Android 构建脚本不在本仓库，需构建侧把 `official_plugins/` 同步进
  Python 资源根（缺失时会有一条可观测 warning，不再静默）。
