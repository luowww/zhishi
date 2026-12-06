# zhixu 插件管理与商店服务

> 服务端侧设计。客户端侧见 [plugin-extension-design.md](./plugin-extension-design.md) 与
> [plugin-developer-guide.md](./plugin-developer-guide.md)。

## 1. 职责边界

| 谁管 | 什么 |
|---|---|
| **客户端** | 插件的加载/隔离/执行、数据上传下载、验签、UI 渲染 |
| **zhixu（本文）** | 插件目录与版本、包分发、审核、依赖解析、多端状态、商店订单与授权 |

一句话：**客户端不问"该装什么"，只问 zhixu；zhixu 不执行插件代码，只管分发与状态。**

---

## 2. 数据模型

```
-- 目录与版本
plugin_catalog(plugin_id, name, summary, official, platforms[], created_at)
plugin_versions(plugin_id, version, platform, file_key, sha256, signature,
                api_version, size, requires[], status, published_at, changelog)
plugin_dependencies(plugin_id, version, depends_on, version_range, optional)
plugin_reviews(plugin_id, version, reviewer_id, status, note, reviewed_at)

-- 账号级意图
user_plugins(user_id, plugin_id, desired_version, enabled, updated_at)

-- 设备级实况
user_plugin_devices(user_id, plugin_id, device_id, platform,
                    installed_version, state[installed|declined|failed],
                    alias, last_seen_at)
user_plugin_dismissals(user_id, plugin_id, device_id, version, dismissed_at)

-- 商店
store_products(product_id, title, publisher, price_cents, currency, status)
store_skus(sku_id, product_id, format[ebook|paper|bundle], price_cents, stock)
store_orders(order_id, user_id, sku_id, amount_cents, status, out_trade_no, created_at)
store_payments(order_id, channel[wechat|alipay], transaction_id, paid_at, raw)
store_entitlements(user_id, product_id, order_id, granted_at, revoked_at)
store_credentials(order_id, token_hash, device_id, expires_at, claimed_at)  -- 一次性购买凭据
store_shipments(order_id, address_json, tracking_no, carrier, status)
```

设备身份复用 `auth_sessions.device_id` / `platform` / `device_model`（已有设备指纹）。

---

## 3. 接口

### 3.1 目录与下载（客户端可读）

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/v1/plugins/catalog` | 可装插件 + 最新已审版本 + 支持平台 |
| GET | `/api/v1/plugins/{id}/versions` | 版本列表（changelog、是否可回滚） |
| GET | `/api/v1/plugins/{id}/versions/{v}/download` | 下载包（返回签名 URL 或流） |
| GET | `/api/v1/plugins/runtime` | 客户端内置依赖清单（Python/平台/包） |

### 3.2 账号与设备状态

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/v1/me/plugins` | 本账号启用清单 |
| PUT | `/api/v1/me/plugins/{id}` | 启用/停用/设期望版本 |
| POST | `/api/v1/me/plugins/{id}/device` | 上报本机状态（版本 / declined / failed） |
| GET | `/api/v1/me/plugins/sync?device_id=` | **多端提示**（含依赖闭包） |
| POST | `/api/v1/me/plugins/resolve` | **安装计划**（依赖 + 连带升级 + 冲突） |
| DELETE | `/api/v1/me/plugins/{id}/data` | 卸载时清云端 plugin_data |

### 3.3 发布与审核（运营）

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/api/v1/plugins/{id}/versions` | 发布新版本（进审核队列） |
| POST | `/api/v1/admin/plugins/{id}/review` | 通过/驳回（管理员） |
| POST | `/api/v1/admin/plugins/{id}/revoke` | 下架某版本（安全事件） |

### 3.4 商店

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/v1/store/products` | 商品列表（**允许未登录**，只读） |
| GET | `/api/v1/store/products/{id}` | 详情 |
| POST | `/api/v1/store/orders` | 下单（**价格以服务端为准**） |
| POST | `/api/v1/store/orders/{id}/claim` | 兑换一次性凭据 → 返回下载签名 URL |
| GET | `/api/v1/store/orders` | 我的订单 |
| POST | `/api/v1/store/webhook/{channel}` | 支付回调（验签 + 幂等） |

---

## 4. 多端提示与安装计划

### 4.1 sync 返回

```json
{
  "install":  [{ "plugin_id": "english", "version": "1.2.0",
                 "installed_on": [{"device_id": "...", "alias": "平板"}],
                 "reviewed": true, "official": true }],
  "update":   [{ "plugin_id": "english", "from": "1.0.0", "to": "1.2.0" }],
  "incompatible": [{ "plugin_id": "demo", "reason": "api_version=2 需要客户端 >= 0.9" }],
  "dismissed": [{ "plugin_id": "demo", "version": "0.3.0" }],
  "blocked":  [{ "plugin_id": "english-ext", "reason": "依赖 dict-core 不支持本端" }],
  "revoked":  [{ "plugin_id": "demo", "version": "0.3.0",
                 "reason": "安全下架", "revoked_at": "..." }]
}
```

### 4.2 resolve（安装计划）

```
POST /api/v1/me/plugins/resolve
{ "install": ["english-ext"], "device_id": "...", "platform": "android" }
→ {
    "plan": [
      { "id": "dict-core",   "action": "install", "to": "1.4.0" },
      { "id": "english-ext", "action": "install", "to": "1.2.0" }
    ],
    "conflicts": [{ "id": "english", "reason": "升级 dict-core 需 english>=1.2", "blocking": true }],
    "total_size": 24117248
  }
```

`platform` 参与解析：依赖不支持该平台的，直接进 `blocked`，不进 plan。

---

## 5. 版本策略

| 场景 | 策略 |
|---|---|
| 本机 < 账号期望 | 官方/已审 → 客户端自动更新（可关）；已审非官方 → 提示 |
| 本机 > 账号期望 | **以本机为准**，但**默认不改账号期望**（避免 beta 污染），除非用户显式"设为账号默认" |
| 版本相同但 sha256 不同 | 拒绝 + 告警 |
| `api_version` 不兼容 | 标"当前端不支持"，不提示更新 |
| 被 `revoked` | 强制禁用；离线时按 `offline_grace_hours` 宽限 |

---

## 6. 发布校验与审核

### 6.1 发布时自动校验

| 检查 | 失败 |
|---|---|
| manifest schema + `api_version` 兼容 | 拒绝 |
| `plugin_id` 冲突（不同作者抢名） | 拒绝，人工 |
| 版本号单调递增 | 拒绝 |
| 插件包 ≤ 20MB、前端 bundle ≤ 2MB（**书本包是资料，走 200MB 上限**） | 拒绝 |
| `requires` 里的库是否都在客户端内置清单 | 拒绝（安卓尤其重要） |
| `sha256` **不一致** | 拒绝 |
| 签名校验 | 拒绝 |
| 静态扫描（eval/exec/subprocess/ctypes/远程 script/未声明域名） | 标记风险 → 人工 |
| 权限声明与实际调用一致 | 不一致驳回 |
| 依赖存在、版本可解析、无环、不依赖社区插件 | 拒绝 |

### 6.2 审核状态机

```
draft → reviewing → approved → (revoked)
                 ↘ rejected
```

- 只有 `approved` 可被下载
- `revoked`：已装设备下次 sync 收到强制禁用
- 审核记录永久保留（谁、何时、理由）

---

## 7. 依赖解析（服务端权威）

```
plugin_dependencies(plugin_id, version, depends_on, version_range, optional)
```

解析步骤：

1. 取目标插件的依赖闭包（BFS，带环检测）
2. 逐个匹配本机已装版本 + 可用版本，生成 install/upgrade 动作
3. 升级前检查**反向依赖**：升级后是否有依赖方区间不再满足
4. 有阻塞冲突 → 返回 `conflicts`，不生成 plan
5. 输出拓扑序 plan + 总体积

客户端不自己算依赖，只执行 plan（保证两端结果一致）。

---

## 8. 商店服务（购买 → 入库 → 发货）

### 8.1 购买流程

```
1. 下单    POST /store/orders            → 服务端按实时价格创建订单
2. 拉起支付 客户端 open_url(支付页)        → 微信/支付宝
3. 回调    POST /store/webhook/{channel}  → 验签 + 幂等（out_trade_no）+ 校验金额
4. 发放    写 store_entitlements + 生成一次性 order_token（绑定 user+order+device，支付成功后才生成）
5. 兑换    POST /store/orders/{id}/claim  → 校验未用过/未过期/归属 → 返回签名下载 URL
6. 下载    客户端拿 URL 下载 → 校验 sha256 → api.kb.import（parsed_bundle 优先）
```

**约束**

- 价格以服务端为准；下单后价格变动需重新确认
- `order_token` **一次性**，兑换后立即失效
- 签名 URL 10 分钟有效、一次性、按 `user_id + order_id + device_id` 签发
- 下载后客户端校验 sha256，不匹配删包并上报失败

### 8.2 支付状态机

```
created → pending → paid → delivered
              ↘ failed / expired
paid → refunded
```

- webhook 幂等键 = 商户订单号；重复回调直接返回成功
- 必须校验回调金额与订单金额一致
- 退款不删已下载的书，只停止后续下载与更新

### 8.3 授权与多端

- 授权粒度**按用户**（不是按设备）：任何登录设备都能下载
- 同时在线下载设备数上限：**3**（待与服务商确认后调整）
- 实体发货：地址加密存储、物流单号回填、售后走工单

---

## 9. 供应链安全（服务端职责）

| 事项 | 做法 |
|---|---|
| 包完整性 | 每个版本存 `sha256` + 签名；下载时校验 |
| 内置依赖 | 构建时出 SBOM；`pip-audit` 扫 CVE；新增库走评审 |
| 插件扫描 | 发布时静态扫描（危险 API、混淆特征、未声明域名） |
| 审核 | 人工复核权限、数据声明、依赖、bundle 行为 |
| official 标记 | **只由服务端写入**；发布接口忽略外部提交的 `official` 字段 |
| 下架 | `revoke` → 客户端强制禁用；保留审计记录 |
| 防重放 | 下载 URL 短期 + 一次性；order_token 一次性 |

---

## 10. 性能与容量

| 场景 | 注意点 |
|---|---|
| `sync` 每次启动被调用 | 结果按 `(user, device)` 缓存 60s；依赖闭包按 `(plugin, version)` 缓存 |
| catalog 大列表 | 分页 + ETag；客户端做本地缓存 |
| 下载 | 走对象存储签名 URL，不经过应用服务器 |
| plugin_data 同步 | 批量 200 条/次；单条 ≤64KB；单插件 ≤50MB |

---

## 11. 待定项

1. 授权粒度与同时在线设备数（与服务商确认）
2. 审核后台形态（先脚本 + 人工，还是做 UI）
3. 插件包存储位置（对象存储 vs DB bytea）
4. 发票与退款流程（商务）
5. 未成年人购买限制（合规，视渠道要求）
