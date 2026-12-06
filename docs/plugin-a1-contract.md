# A1 插件数据同步契约（v1 草案）

> 目的：把「插件能存数据、多端同步」定成可直接写代码的一页契约。
> 设计背景见 [plugin-extension-design.md](./plugin-extension-design.md) §2 A1 / §9.2 / §9.7。
> **状态：D1–D5 全部已定；文档已定稿，暂不开工（等排期）。**

## 0. 待拍板的决策

| # | 决策 | 选项 | 建议 |
|---|---|---|---|
| D1 | 插件加载时机 | **已定：启动预加载 + 加载队列 + 依赖拓扑排序** | 启动时用户未登录，插件模块先加载（注册路由/工具/钩子），**用户级能力等登录后激活**；`register()` 里访问 `api.data` 抛 `PLUGIN_DATA_NOT_LOGGED_IN` |
| D2 | `api.data_dir` 作用域 | **已定：用户级** | `users/<key>/plugins/<id>/data/`；**代码现状设备级**（`config.device_storage_dir`），待改 |
| D3 | `api.state` 是否本期实现 | **已定：本期做** | token 类数据必须有地方放；随 A1 一起实现 |
| D4 | 本地表是否保留 `user_key` 列 | **已定：不留** | 本地库已按用户分目录/分库，再存一列等于两处一致性；同步时从账号表取 `zhixu user_id` |
| D5 | 同步引擎 | **已定：队列独立、复用现有工具函数** | 见 §6.1 |

### 0.1 加载队列与"什么时候能用什么"

```
启动
 └─ 扫描本地已装插件 → 依赖解析 → 拓扑排序（基础插件先）
    └─ 逐个：loading → loaded（注册路由/工具/钩子/提示词、跑 startup）
       └─ 全部结束 → ready（用户级能力未激活）

登录成功
 └─ 激活用户级能力：api.data / api.state / 用户目录
    └─ 拉云端安装清单 → 提示安装/更新 → drain 待推送队列

退出登录
 └─ 停用用户级能力（不卸载模块）→ 清用户态缓存 → 回 ready
```

| 阶段 | `api.route/tool/on/prompt_section/config/data_dir` | `api.data` / `api.state` | 说明 |
|---|---|---|---|
| 启动预加载中 | ✅ 可用 | ❌ `PLUGIN_DATA_NOT_LOGGED_IN` | 插件别在 `register()` 里读用户数据 |
| ready（未登录） | ✅ | ❌ | 插件页面可见，但数据接口报未登录 |
| 登录后 | ✅ | ✅ | 正常 |
| 退出登录 | ✅ | ❌ | 不卸载插件，只停用用户级能力 |

**加载队列规则**

| 规则 | 值 |
|---|---|
| 排序 | 依赖拓扑序；同层按 `official` → 内置 → 外部 |
| 状态 | `queued → loading → loaded → ready`；异常 `failed`；依赖不满足 `blocked` |
| 单插件超时 | 5s，超时记 `failed`，不阻塞队列 |
| 失败隔离 | 一个插件异常不影响其它；依赖它的 `blocked` |
| 重载范围 | 只重载受影响子树（依赖闭包），不整队列重跑 |
| 可观测 | `GET /api/v1/system/plugins` 返回每个插件的状态与失败原因 |

## 1. 本地存储

### 1.1 表 `plugin_data`

```sql
CREATE TABLE plugin_data (
  plugin_id      TEXT NOT NULL,
  namespace      TEXT NOT NULL,
  record_id      TEXT NOT NULL,
  payload        TEXT NOT NULL,          -- JSON 文本，按 UTF-8 字节计 ≤ 64KB
  schema_version TEXT NOT NULL DEFAULT '', -- 写入方的 plugin_version
  rev            INTEGER NOT NULL DEFAULT 0, -- 本地修订号，每次写 +1
  updated_at     TEXT NOT NULL,          -- 本地 UTC ISO8601（LWW 以服务端时间为准）
  deleted        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (plugin_id, namespace, record_id)
);
CREATE INDEX idx_plugin_data_ns ON plugin_data(plugin_id, namespace, updated_at);
```

约束：

- `namespace` / `record_id`：`^[A-Za-z0-9_.:-]{1,64}$`
- `payload` 序列化失败 → `PLUGIN_DATA_INVALID`
- 单插件总量 > 50MB → 拒绝写入（`PLUGIN_DATA_TOO_LARGE`）

### 1.2 表 `plugin_data_outbox`

```sql
CREATE TABLE plugin_data_outbox (
  id            TEXT PRIMARY KEY,
  plugin_id     TEXT NOT NULL,
  namespace     TEXT NOT NULL,
  record_id     TEXT NOT NULL,
  op            TEXT NOT NULL,            -- upsert | delete
  payload       TEXT,                     -- delete 时为 NULL
  schema_version TEXT NOT NULL DEFAULT '',
  base_rev      INTEGER NOT NULL DEFAULT 0,
  attempts      INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT,
  last_error    TEXT,
  created_at    TEXT NOT NULL,
  UNIQUE (plugin_id, namespace, record_id)  -- 同一记录只留最新一条
);
```

- 同一 `(plugin_id, namespace, record_id)` 的多次写入**合并为一条**（覆盖 payload）
- 批量上传 200 条/次，按 `created_at` 升序
- 退避：3s / 9s / 27s / 81s / 243s，上限 1h；`attempts > 12` 标记失败但保留
- 未登录时保留队列，登录后自动 drain

### 1.3 `api.state`（设备+用户级文件）

路径：`users/<key>/plugins/<plugin_id>/state.json`

```json
{ "auth": { "token": "…", "expires_at": "…" } }
```

- 原子写：写 `state.json.tmp` → `os.replace`
- 进程内加锁（同一插件串行）
- 单文件 ≤ 256KB

## 2. 插件 API 签名

```python
class PluginAPI:
    # 已实现（现状）
    def route(self, path: str, handler: Callable, methods=("GET",)) -> None: ...
    def tool(self, fn=None): ...
    def on(self, event: str, fn=None, priority: int = 100): ...
    def prompt_section(self, text: str) -> None: ...
    @property
    def config(self) -> dict: ...
    @property
    def data_dir(self) -> Path: ...

    # A1 新增
    class data:
        @staticmethod
        def set(namespace: str, record_id: str, payload: dict, *,
                schema_version: str | None = None) -> None: ...
        @staticmethod
        def get(namespace: str, record_id: str) -> dict | None: ...
        @staticmethod
        def list(namespace: str, *, limit: int = 100,
                 cursor: str | None = None) -> list[dict]: ...   # [{record_id, payload}]
        @staticmethod
        def delete(namespace: str, record_id: str) -> None: ...   # 写 tombstone

    class state:
        @staticmethod
        def set(namespace: str, payload: dict) -> None: ...
        @staticmethod
        def get(namespace: str) -> dict | None: ...
        @staticmethod
        def delete(namespace: str) -> None: ...
```

**行为约定**

| 场景 | 行为 |
|---|---|
| 未登录时调 `api.data.*` | 抛 `AppError("PLUGIN_DATA_NOT_LOGGED_IN")`，**不写入匿名库** |
| `api.data.list` 分页 | `cursor` = 上一页最后一条 `record_id`；返回按 `record_id` 升序 |
| `api.data.delete` | 写 `deleted=1` 的 tombstone，保留 30 天后物理删除 |
| `api.data_dir` | `users/<key>/plugins/<id>/data/`（D2 决定后实现） |
| `api.state` | 不参与同步；换设备不带走 |

## 3. 服务端契约（zhixu）

### 3.1 上传

```
POST /api/v1/me/plugins/data
{
  "device_id": "...",
  "items": [
    { "plugin_id": "english", "namespace": "words", "record_id": "hello",
      "payload": {...}, "schema_version": "1.2.0", "op": "upsert" },
    { "plugin_id": "english", "namespace": "words", "record_id": "old",
      "op": "delete", "base_rev": 3 }
  ]
}
→ 200
{
  "applied": 1,
  "conflicts": [ { "record_id": "hello", "server_payload": {...}, "server_updated_at": "..." } ],
  "invalid":   [ { "record_id": "x", "code": "PLUGIN_DATA_INVALID" } ],
  "seq": 12345
}
```

- 批量 ≤ 200 条、payload ≤ 64KB/条
- 幂等键：`(plugin_id, namespace, record_id, device_id, base_rev)`；重复提交同 `base_rev` 直接成功
- 冲突：服务端时间戳更新的胜出；客户端 payload 被拒时进 `conflicts` 并返回服务端值

### 3.2 增量拉取

```
GET /api/v1/me/plugins/data?since=<seq>&limit=200
→ 200
{
  "items": [
    { "plugin_id": "english", "namespace": "words", "record_id": "hello",
      "payload": {...}, "schema_version": "1.2.0", "deleted": false,
      "updated_at": "...", "seq": 12346 }
  ],
  "next_seq": 12346,
  "has_more": false
}
```

- **游标用单调递增的 `seq`（bigint），不用时间戳**：并列时间不会漏数据
- `since` 闭区间、`has_more` 为真时用 `next_seq` 续拉
- 客户端保存 `last_seq` 到本地 `sync_state`

### 3.3 删除插件数据

```
DELETE /api/v1/me/plugins/{plugin_id}/data?namespace=
→ { "deleted": 137 }
```

幂等：不存在也返回 200 + `deleted: 0`。

## 4. 错误码（A1 新增）

| 码 | HTTP | 含义 |
|---|---|---|
| `PLUGIN_DATA_INVALID` | 400 | namespace/record_id 非法、payload 不能序列化、超 64KB |
| `PLUGIN_DATA_TOO_LARGE` | 413 | 单插件总量超 50MB |
| `PLUGIN_DATA_NOT_LOGGED_IN` | 401 | 未登录调用 `api.data` |
| `PLUGIN_DATA_CONFLICT` | 409 | 冲突且客户端要求强制覆盖 |
| `PLUGIN_DATA_RATE_LIMITED` | 429 | 上传过快（默认 10 次/分钟/插件） |

## 5. 验收用例（两条，必须过）

**用例 1：单机读写**

```
登录 → api.data.set("words","hello",{"meaning":"你好"})
→ api.data.get("words","hello") 返回同样内容
→ 未登录时调用抛 PLUGIN_DATA_NOT_LOGGED_IN
```

**用例 2：多端同步**

```
实例 A：set words/hello → drain outbox → 服务端 seq=N
实例 B：GET /me/plugins/data?since=0 → 收到 hello → 本地可见
实例 A：delete words/hello → 实例 B 再拉 → 看不到（tombstone）
```

**用例 3：账号隔离**

```
账号 A 写 words/hello → 切账号 B → api.data.list("words") 为空
```

## 6. 与现有同步的关系

- **不复用**业务 `sync_outbox`（表名白名单 + 数据量特征不同）
- **复用** `sync.py` 的退避/批处理工具函数（D5，见下）
- 冲突计数写 `plugin_data_conflict` 日志（可观测），不阻塞写入

### 6.1 D5 说明：什么复用、什么自己写

**要写自己的**：表（`plugin_data_outbox`）、SQL 读写、上传/拉取协议对接、错误分类。

**直接复用 `sync.py` 的现成函数，不重写**：

| 工具 | 现有实现 | 复用方式 |
|---|---|---|
| 退避计算 | `backoff_seconds(attempts)`：3s 起，×3 递增，上限 300s（`sync.py:178-181`） | 直接 import 调用 |
| 防抖常量 | `DEBOUNCE_SECONDS = 3.0`（`sync.py:78`） | 同值，同一套常量 |
| 防抖定时器 | `threading.Timer` + `_run_debounced_push`（`sync.py:1491-1502`） | 抄同一个模式（做成公共函数后共用） |
| 批处理循环 | `push()` 里的 `limit` 分批 + 失败重排（`sync.py:1517`） | 抄同一个模式 |
| 登录后 drain | `drain_outbox()` | 新增 `drain_plugin_outbox()`，逻辑相同 |

**不动的东西**：业务 `sync_outbox` 的写入路径、`SYNC_TABLES` 白名单、pull 游标逻辑。

### 6.2 为什么不直接共用一张 outbox 表

1. 业务 outbox 有 `table_name` 白名单校验，插件数据没有表名
2. 业务同步失败会挡住业务数据；插件数据量大（几千个单词）会拖慢它
3. 两者的限流/并发要求不同（业务 100 条/次，插件 200 条/次）

### 6.3 触发时机

| 事件 | 动作 |
|---|---|
| 写入 `api.data` 后 | 防抖 3s → 批量上传 |
| 登录成功 | `drain_plugin_outbox()` 立即推空 |
| 前台每 5 分钟 | 增量拉（`since=last_seq`） |
| 应用退出 | 尽力 drain 一次（best-effort，不阻塞退出） |

## 7. 本期不做

- 字段级合并（只做 LWW）
- 插件间共享命名空间
- 大数据（>64KB/条）分块
- 压缩传输
