# 知拾插件系统 P2 数据层对抗式审计报告

> 审计对象：F5（`plugin_data` + `api.data` / `api.state` / `api.data_dir`）+ F6（`data_sync`）+
> 相关 P1/P1.5（loader / 权限 / zip / official / market）+ zhixu `plugin:*` 放行。
>
> 审计立场：**对抗式**。不采信作者自评与"测试全绿"，只认代码、运行结果和契约。
>
> 审计方式：只读代码 + 运行只读测试 + 用**临时 SQLite / 临时 config** 写一次性复现脚本
> （不触碰 `backend/data`、不改仓库代码、不做 git 操作）。**本文件是唯一新增文件。**
> 代码基线为审计时工作区当前状态。

---

## 0. 结论（先给答案）

**P2 不能交付。** 不是"有几个小瑕疵"，而是 F6 的三条验收用例在当前实现下至少三条明确失败：

| F6 验收项（`docs/plugin-dev-playbook.md:147`） | 现状 | 证据 |
|---|---|---|
| 两实例 A 写 B 读到 | **失败**：`ext:question` 这类 namespace 从设计上就永远拉不下来；且没有任何自动拉取入口 | P0-1、P0-2 |
| 断网恢复 drain | **失败**：没有登录 drain、没有定时 push、没有重试调度；失败后只有"下一次插件写入"才会再推，且 push 只推一批 | P0-2、P1-5、P1-7 |
| tombstone 不复活 | **失败**：合并后的删除事件带的是**首次写入**的时间戳，服务器 LWW 会直接忽略该删除；`clear_plugin` 清掉删除事件、下一次 pull 还会把数据拉回来 | P0-3、P1-9 |

F5 本地读写/校验/账号隔离的主路径可用，但配额、`api.state` 并发、`data_dir` 迁移、卸载生命周期都有缺陷。

一个值得作者警惕的模式：**`plugins/data_sync.py` 是 `services/sync.py`（业务同步）的简化复制，
但把所有"上线后踩坑修出来"的保护全漏掉了**（见 §2.1 对照表）。业务同步的注释里写明了
`daily_tasks` 就是因为游标超前而丢过数据（`backend/src/services/sync.py:1868-1871`），
插件同步原样复刻了同一套游标却没有带容错窗口。

**建议的必修顺序（交付阻断项）：**

1. P0-1 namespace 含 `:` 的 pull 丢弃（一行 `split(":", 2)` 即可，但必须补测试）；
2. P0-2 同步触发接线（登录 bootstrap / 启动 / 5 分钟轮询 / 手动"立即同步"都要包含 plugin_data）+ push 循环排空；
3. P0-3 outbox 合并刷新 `created_at`（或改用 `PluginData.updated_at` 推送）+ 冲突后本地胜出回推；
4. P0-4 payload 必须是 dict（否则 zhixu 整批 422，永久毒化全部插件同步）+ 4xx 不许无限重试；
5. P1-5 / P1-6 / P1-7（单批 200 不排空、在途 push 删掉并发写入、游标无 slack）；
6. P1-9 卸载生命周期（连带删除/云端删除/`clear_plugin` 语义）；
7. 之后才是 P2 的配额、性能、state 锁、schema_version、market 哈希等。

---

## 1. 审计方法与基线

### 1.1 测试基线（作者"全绿"属实，但不代表正确）

```text
cd backend
python -m pytest tests -k plugin -q
# 94 passed, 242 deselected

python -m pytest tests/test_plugin_data_store.py tests/test_plugin_data_sync.py \
                 tests/test_plugin_p15_hardening.py tests/test_plugin_permissions.py -q
# 37 passed
```

现有测试只覆盖"调用 `_post` 并拿到假回执后删 outbox"这类 happy path，没有覆盖本文任何一条
P0/P1（见 §7 测试盲区）。

### 1.2 复现环境（不污染仓库）

所有复现脚本都用临时 config + 临时 SQLite，仓库 `data/` 与 `storage/` 完全没动：

```powershell
$tmp = Join-Path $env:TEMP ("zhishi-review-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tmp | Out-Null
$cfg = Join-Path $tmp "config.yml"
@"
database_url: sqlite:///$($tmp.Replace('\','/'))/test.db
storage_dir: $($tmp.Replace('\','/'))/storage
image_base_dir: $($tmp.Replace('\','/'))/images
max_concurrency: 1
"@ | Set-Content -Path $cfg -Encoding utf8
$env:ZHISHI_CONFIG = $cfg
```

Python 侧公共前缀（脚本用 `python -` 从 stdin 读入，不落文件）：

```python
import os, sys, json
sys.path.insert(0, os.path.join(os.getcwd(), "backend"))
from src.core.database import SessionLocal, init_db
init_db()
from src.plugins import data_store, data_sync
from src.models.plugin import PluginData, PluginDataOutbox
data_store._schedule_push = lambda: None      # 复现时关掉 Timer，保证确定性
db = SessionLocal()
```

下文每个问题给出关键代码片段与**实际运行输出**（控制台原始输出为 GBK 编码，这里转写为可读文本）。

### 1.3 工具/环境

- 客户端：`D:\development\projects\zhishi\backend`（测试与脚本均在此运行）。
- 服务端：`D:\development\projects\tinacode\zhixu-backend`（该 venv 缺依赖，无法直接跑其测试；
  只读代码 + 用仓库 `.venv` 的 pydantic 2.14.4 验证 schema 拒绝非 dict）。

---

## 2. 问题总表

| 分级 | 编号 | 问题 | 位置 |
|---|---|---|---|
| **P0** | P0-1 | `namespace` 含 `:`（设计指定的 `ext:question`）在 pull 时被 `split(":")` 丢弃，跨设备永远拉不到 | `backend/src/plugins/data_sync.py:206-209` |
| **P0** | P0-2 | 插件数据同步没有任何自动触发：登录 bootstrap、启动、5 分钟轮询、前端同步都不含 plugin_data；失败后也没有任何重试调度 | `backend/src/api/auth.py:251-262`、`backend/src/main.py:254-295`、`backend/src/plugins/data_sync.py:167-174` |
| **P0** | P0-3 | outbox 合并时不刷新 `created_at`，但推送把它当 LWW `updated_at`：新写入会被服务器判旧而丢弃；删除事件也带旧时间戳 → tombstone 被服务器忽略 | `backend/src/plugins/data_store.py:206-240`、`backend/src/plugins/data_sync.py:132` |
| **P0** | P0-4 | `api.data.set` 接受非 dict / None / list 载荷，推送出去被 zhixu `payload: Dict[str,Any]` 422 整批拒绝；客户端无限重试且该行永远排在最前 → 该账号**全部插件同步永久阻断** | `backend/src/plugins/data_store.py:42-51`、`backend/src/plugins/data_sync.py:126-143`、`zhixu-backend/app/schemas/sync.py:26` |
| **P1** | P1-5 | push 只推一批（≤200）就结束，不循环排空、不重排 Timer；批量导入 1000 条只同步前 200 | `backend/src/plugins/data_sync.py:104-164`、`296-304` |
| **P1** | P1-6 | push 在网络请求在途时并发写入同一记录：push 结束时无条件 `db.delete(row)`，把**更新后的 outbox 行**删掉，新值永远不推 | `backend/src/plugins/data_sync.py:145-157` |
| **P1** | P1-7 | pull 游标直接用 server_time，没有业务同步的 60s 容错窗口/未来游标钳制；server_ts 时间戳游标本身也有 clock step / 提交乱序漏行风险 | `backend/src/plugins/data_sync.py:217-221` vs `backend/src/services/sync.py:106-111,1868-1885`；`zhixu-backend/app/services/sync_service.py:245,284-285,376-378,407-412` |
| **P1** | P1-8 | 并发写同一条记录（同 key）撞唯一约束，抛 `IntegrityError`（插件收到 500），输的一方本地写入丢失；业务同步有重试，插件同步没有；配额检查-写入亦非原子 | `backend/src/plugins/data_store.py:81-115,206-240` |
| **P1** | P1-9 | 卸载/清空生命周期：`clear_plugin` 是**死代码**且语义错误（不 bump updated_at、丢掉删除事件、pull 会复活数据）；卸载插件不删本地 plugin_data / api.state / 用户 data_dir，也没有云端删除接口 | `backend/src/plugins/data_store.py:187-193`、`backend/src/plugins/external.py:1122-1161`、`backend/src/api/system.py:737-773`、`docs/plugin-extension-design.md:1155` |
| **P1** | P1-10 | 冲突（`skipped_ids`）后删 outbox、注释称"pull 会覆盖本地"，但定时 push 从不 pull，且 pull 又按"本地更新胜出"保留本地 → 本地更新的那条可能永远不回推；缺少业务同步的 `_LOCAL_WINS` 回推机制 | `backend/src/plugins/data_sync.py:152-157,251-257`、`backend/src/services/sync.py:119-133` |
| **P2** | P2-11 | pull 最多 10 轮（5000 行）且返回值不含 `has_more`，超过 5000 条的积压被静默截断，调用方无法得知要继续拉 | `backend/src/plugins/data_sync.py:180-232` |
| **P2** | P2-12 | pull 写入路径完全绕过 64KB / 50MB / key 格式校验：多设备各写 40MB 后同步到一台会突破 50MB；服务端可控 payload 直接落库 | `backend/src/plugins/data_sync.py:235-286` |
| **P2** | P2-13 | 客户端 64KB 用紧凑分隔符计量，zhixu 用 `json.dumps` 默认分隔符计量：客户端接受的 62KB payload 服务端按 93KB 拒绝 → 422 永久毒化 | `backend/src/plugins/data_store.py:42-51` vs `zhixu-backend/app/services/sync_service.py:185-191` |
| **P2** | P2-14 | `api.state` 读-改-写无锁（契约 §1.3 明确要求"进程内加锁（同一插件串行）"），并发 set 不同 namespace 会丢更新 | `backend/src/plugins/api.py:347-372` |
| **P2** | P2-15 | `_plugin_size` 每次写全表扫（O(n)/写，批量导入 O(n²)）；pull 逐行 SELECT（N+1） | `backend/src/plugins/data_store.py:54-65`、`backend/src/plugins/data_sync.py:245-249` |
| **P2** | P2-16 | 墓碑 payload 计入 50MB 配额且永不物理清理（契约要求 30 天清理），"删了也腾不出空间"，最终永久 413 | `backend/src/plugins/data_store.py:54-65,168-184`、`docs/plugin-a1-contract.md:155` |
| **P2** | P2-17 | 删除一条**本地不存在**的记录直接 no-op、不写墓碑：契约要求 `api.data.delete` 写 tombstone；跨端删除可能丢 | `backend/src/plugins/data_store.py:176-177` |
| **P2** | P2-18 | 插件表名最长 136 字符，服务端正则放行，但 `client_snapshots.table_name` 是 `String(64)` → Postgres 报错 500（非 422），客户端永久重试 | `zhixu-backend/app/models/sync.py:41`、`zhixu-backend/app/services/sync_service.py:96`、`backend/src/plugins/data_sync.py:45-46` |
| **P2** | P2-19 | 错误处理无分类：401/403/422/5xx 全按"网络失败"无限退避重试；没有 `attempts>12` 标记失败（契约 §1.2）；`last_error` 只写 "push failed"；无 dead-letter / 单行隔离 → 一行坏数据永久卡住全队列 | `backend/src/plugins/data_sync.py:138-143,167-174` |
| **P2** | P2-20 | `schema_version` 不参与同步：push 不带、pull 不恢复（新设备写 `""`），设计 §9.7 的"旧插件不许读新数据"门禁在跨设备数据上失效 | `backend/src/plugins/data_sync.py:126-136,267-286`、`docs/plugin-extension-design.md:849-857` |
| **P2** | P2-21 | `api.data_dir` 预加载时返回设备级、登录后返回用户级；没有任何迁移/重绑定，`_STORAGE_SKIP` 明确不搬 `plugins` → 老数据"消失"；插件缓存 Path 会跨账号写设备级目录 | `backend/src/plugins/api.py:133-151`、`backend/src/core/database.py:740-747` |
| **P2** | P2-22 | `base_rev` 是死字段：outbox 写入但 push 从不发送，A1 契约 §3.1 的幂等键/409 语义无法实现；也没有业务同步的"全量 repush 兜底" | `backend/src/models/plugin.py:67`、`backend/src/plugins/data_sync.py:126-136` |
| **P2** | P2-23 | market 安装的 sha256"校验"可空转：市场没给 hash 时用**下载内容自算的 hash** 当 expected，仍记 `trust="verified"`；默认市场地址是 http；download_url 允许绝对地址 | `backend/src/plugins/market_client.py:100-104`、`backend/src/api/system.py:370-377`、`backend/src/plugins/external.py:998-1040` |
| **P3** | P3-24 | `close()` 只拦注册类方法，`api.data` / `api.state` / `data_dir` 仍可用：加载超时后残留线程能继续写库 | `backend/src/plugins/api.py:68-73,133-178` |
| **P3** | P3-25 | `api.state.set` 非 JSON 可序列化 payload 抛 `TypeError`（500，不是 AppError）；`api.state` docstring 写"设备级"但实现是用户级 | `backend/src/plugins/api.py:176,347-372` |
| **P3** | P3-26 | 64KB 超限错误码用 `PLUGIN_DATA_TOO_LARGE`，契约 §4 规定 64KB/条应为 `PLUGIN_DATA_INVALID`(400) | `backend/src/plugins/data_store.py:47-51` vs `docs/plugin-a1-contract.md:216-224` |
| **P3** | P3-27 | `system.py` 的 config 端点直接 `external.plugin_dir(plugin_id)`，未校验 `_ID_RE`（当前因单段路径+需要目标 plugin.json 不可利用，但属该收口的漏网） | `backend/src/api/system.py:305-315,438-482` |
| **P3** | P3-28 | zip 解压跳过 `data/` 是大小写敏感的；Windows 下包内 `Data/` 可落进数据区/阻断旧数据搬移 | `backend/src/plugins/external.py:849-852,948-957` |
| **P3** | P3-29 | `ui.bundle` 只做词法校验（当前没有 M6 服务端代码，无实际绕过）；未来若做 URL decode 后再拼路径需重新审计 | `backend/src/plugins/external.py:194-207,274-283` |
| **P3** | P3-30 | `list_records` 直接 `int(limit)`，插件传 None/非数字会 500；`pull` 无逐行隔离，单行异常中断整轮 | `backend/src/plugins/data_store.py:157`、`backend/src/plugins/data_sync.py:203-221` |

> 总表按"能交付"视角排序；下面按分级展开。每条给：问题 / 触发 / 影响 / 修法 / 复现。

---

## 2.1 业务同步已经修过、插件同步漏掉的保护（高信息量对照）

`plugins/data_sync.py` 的注释与结构明显照抄 `services/sync.py`，但漏掉了下面这些**后者用生产事故换来的修复**：

| 业务同步（`backend/src/services/sync.py`） | 插件同步（`backend/src/plugins/data_sync.py`） | 后果 |
|---|---|---|
| `_refresh_outbox` 合并时 `row.created_at = _now()`（:1482） | `_enqueue` 合并时不动 `created_at`（`data_store.py:234-240`） | **P0-3** |
| `_push_lock` 非阻塞串行化（:1526-1538） | 无锁，Timer/手动可并发 push | **P1-6** 放大 |
| `drain_outbox` 循环推空（:2238-2247） | push 单批 200 条后结束 | **P1-5** |
| 登录 `bootstrap()`（`api/auth.py:255`）+ 启动/5 分钟 `_poll_sync`（`main.py:254-295`） | 只有写触发 Timer + 一个前端从不调用的手动 endpoint | **P0-2** |
| `_CURSOR_SLACK=60s` + "游标超前钳到 now"（:106-111, 1868-1885） | 精确使用 server_time 做游标，无 slack/无钳制 | **P1-7** |
| `_LOCAL_WINS` 拉后把本地胜出回推（:119-133） | 无 | **P1-10** |
| 401 时 `mark_revoked`（:1771） | 一律当网络错误退避重试 | **P2-19** |
| 单条写回 `begin_nested()` savepoint 隔离（:1810-1825） | 无 | **P3-30** |
| 全量 repush 兜底（契约 §3.6.2） | 无 | **P2-22** |

---

## 3. P0 详情

### P0-1 `namespace` 含 `:` 的插件数据永远拉不回来（跨设备静默丢数据）

**位置**：`backend/src/plugins/data_sync.py:203-209`

```python
for name, items in (resp.get("tables") or {}).items():
    ...
    parts = str(name).split(":")      # ← 这里
    if len(parts) != 3:
        continue                      # ← ext:question 直接丢弃，连日志都没有
    plugin_id, namespace = parts[1], parts[2]
```

**为什么这是真问题，而不是边角料**：
- 表名格式是 `plugin:<plugin_id>:<namespace>`，而客户端自己的 key 正则**明确允许 namespace 含 `:`**：
  `backend/src/plugins/data_store.py:23` `_KEY_RE = ^[A-Za-z0-9_.:-]{1,64}$`；
- `backend/src/models/plugin.py:29` 的注释把 `ext:question` 作为示例；
- 设计文档把 `ext:*` 定成主要用途：`docs/plugin-extension-design.md:696`
  "存 plugin_data（namespace = ext:question）"；
- 服务端正则**接受**这种表名（见复现：`plugin:demo:ext:question` 匹配
  `zhixu-backend/app/services/sync_service.py:96` 的 `PLUGIN_TABLE_RE`），所以 push 是成功的。
  也就是说：**写入端一切正常，只有读取端静默丢数据，最隐蔽的一种坏法。**

**触发**：任何插件用含 `:` 的 namespace（如 `ext:question`）写数据 → 推送成功 → 另一台设备
（或本机删库重装后）拉取时该表的行全部被 `continue` 跳过。

**影响**：
- F6 验收"两实例 A 写 B 读到"对扩展数据直接失败；
- 服务端有数据、本地永远没有，且没有任何日志/计数提示；
- 删除墓碑同样拉不到 → 其他设备永远不删。

**复现**（输出为实测）：

```python
name = data_sync.table_name("demo", "ext:question")   # plugin:demo:ext:question
print(name.split(":"))                                # ['plugin','demo','ext','question'] → len=4

data_store.set_record(db, "demo", "ext:question", "q1", {"x": 1})
# push 端正常（模拟成功），再清空本地模拟新设备
db.query(PluginData).delete(); db.commit()

def fake_get(path, token, params):
    return {"server_time": "2026-12-07T02:42:27Z", "has_more": False,
            "tables": {"plugin:demo:ext:question": [
                {"id": "q1", "updated_at": "2026-12-07T02:42:27Z",
                 "payload": {"x": 1}, "deleted": False}]}}
data_sync._get = fake_get
print(data_sync.pull(db))          # applied=0
print(db.query(PluginData).count())  # 0  ← 服务端有 1 行，本地 0 行
```

实测输出：
```
table_name = plugin:demo:ext:question | split(':') = ['plugin','demo','ext','question'] | len = 4
pull -> {'ok': True, 'applied': 0, 'deleted': 0, 'since': '2026-12-07T02:42:27Z', 'rounds': 1}
本地 plugin_data 行数 = 0
```

**修法**：
- `parts = str(name).split(":", 2)`（plugin_id 的正则不允许 `:`，所以第二个冒号之后全是 namespace）；
- 或把 table name 改成可逆编码（如 URL-safe base64 / 用 `|` 分隔）；
- 补测试：`test_pull_applies_ext_namespace`，并加"未知表名"告警日志而不是静默 continue。

---

### P0-2 插件数据同步没有接线：登录/启动/5 分钟循环/前端都不触发，失败后永远不重试

**位置**：
- `backend/src/plugins/data_sync.py:167-174`（`_retry_later` 只写 `next_retry_at`，**没有任何调度器**会再来推）；
- `backend/src/plugins/data_sync.py:296-304`（唯一的触发器是"写入后的 3s Timer"）；
- `backend/src/api/system.py:333-338`（`POST /plugins/data/sync` 是唯一手动入口，**前端全仓库无调用**；
  `grep -R "plugins/data/sync"` 只命中它自己）；
- `backend/src/api/auth.py:251-262`（登录后只 `sync_service.bootstrap(db)`，即**业务**同步）；
- `backend/src/main.py:254-295`（`_poll_sync` 启动/每 5 分钟只跑业务同步 + 业务 outbox）。

**触发**：
1. 插件写入时网络失败（离线/401/服务器 500）→ `_retry_later` 写回退时间 → **没有任何东西会到期重试**；
2. 用户关闭应用/切账号再回来 → 没有登录 drain、没有启动 drain；
3. 换设备登录 → 没有 pull（业务同步的 `bootstrap` 只拉业务白名单表，`_poll_sync` 只 push 业务）；
4. 前端"立即同步"按钮 → `api/sync.py` 的 `sync_all` 只有业务同步。

**影响**：
- F6 验收"断网恢复 drain"**直接失败**：断网期间写的数据，网络恢复后不会自己上去，
  只有"插件下一次写同一条/任意一条"才可能触发一次 push（且只推一批，见 P1-5）；
- 换设备后插件数据永远不出现，除非有人手动调一个前端根本没接的 HTTP 接口；
- `next_retry_at` / 退避机制在插件同步里事实上是**死代码**（写入时还会把 attempts 重置为 0，
  见 `data_store.py:238-240`，所以对活跃写入的插件连退避都保留不下来）。

**复现**（Timer 丢失唤醒，实测）：写入 A 触发 3s 防抖 push；push 在网途中时写 B；
push 完成后没有新 Timer，B 永远留在 outbox（等了 1s 无变化）：

```python
# push 第一次调用时阻塞（模拟慢网络/超时），期间写 b
data_store.set_record(db, "demo", "words", "a", {"v": 1})   # 触发 schedule_push
entered.wait(8)                                             # Timer 已触发、push 开始
data_store.set_record(db, "demo", "words", "b", {"v": 2})   # _timer.is_alive()==True → schedule_push 直接 return
release.set()
# 等 push 完成后检查
print(db.query(PluginDataOutbox).all())   # 只剩 b
print(data_sync._timer.is_alive())        # False —— 没有任何人再推 b
```

实测：
```
push 已开始，推送批次 = [{'plugin:demo:words': ['a']}]
push 完成后：调用次数 = 1 | 剩余 outbox id = ['b'] | 定时器存活 = False
再等 1s 确认无人补推：outbox 仍 = 1 条
```

**修法**：
1. 登录成功处（`api/auth.py` 的 bootstrap 段）加 `data_sync.sync_now()`（异步/线程里跑，别阻塞登录）；
2. `main.py:_poll_sync` 的 5 分钟循环里加 `data_sync.push/pull`（含启动时一次）；
3. `_run_scheduled_push` 推完如果 outbox 仍非空（或 push 返回 pending>0）要**主动再排一次 Timer**；
4. 失败退避需要"唤醒器"：要么固定 5 分钟循环兜底，要么按 `next_retry_at` 排 Timer；
5. 前端"立即同步"接上 `POST /api/v1/system/plugins/data/sync`；或在业务 `/sync/all` 里合并插件同步。

---

### P0-3 outbox 合并"保留最新一条"时时间戳没更新，LWW 用的是首次写入时间 → 新数据被判旧、删除被忽略

**位置**：
- `backend/src/plugins/data_store.py:206-240`：`_enqueue` 合并时更新 `op/payload/schema_version/base_rev/attempts/...`，
  **唯独不更新 `created_at`**；
- `backend/src/plugins/data_sync.py:132`：推送时 `"updated_at": _iso(row.created_at)` —— 把 outbox 的
  **首次入队时间**当成这条数据的写时间；
- 对照业务同步：`backend/src/services/sync.py:1479-1485` `_refresh_outbox` 里
  `row.created_at = _now()  # 保留最新一条：时间也刷新`。

**触发条件（很常见，不是罕见竞态）**：
- 3 秒防抖窗口内连续写同一条（例如进度/答题状态连写）；
- 离线期间多次修改同一条，outbox 行一直存在，payload 被覆盖但 `created_at` 停在第一次；
- 删除前已经有一条未推成功的写入：`delete_record` 合并后 op=delete，但 `created_at` 仍是**写入**的时间。

**影响**（三类，全部实测）：
1. **新写入被服务器判旧丢弃**：push 发 `client_ts = t1（首次写）`，服务器上若有 `t1 < ts < t2` 的版本，
   zhixu 直接 `skipped_ids`；客户端看到 skipped 就删 outbox（`data_sync.py:152-157`），
   本地 t2 的版本**永远不会再推** → 两端永久不一致。
2. **删除被服务器忽略（"删了又回来"）**：删除事件的 `updated_at` 是写入时间，服务器 LWW 认为它旧，
   保留另一台设备的 upsert；本机墓碑又比服务器版本新，pull 也不覆盖 → 本机删除、云端/其他设备仍在，
   设备重装后记录复活。这直接违反 F6 验收"tombstone 不复活"。
3. 顺带：服务器把"最后一次写入的 payload"存成"第一次写入的时间"，后续所有 LWW 比较都偏移。

**复现 1（新写入被丢）**：

```python
data_store.set_record(db, "demo", "words", "hello", {"n": 1})
data_store.set_record(db, "demo", "words", "hello", {"n": 2})   # 合并，created_at 不变
row = db.query(PluginData).filter_by(record_id="hello").one()
ob  = db.query(PluginDataOutbox).filter_by(record_id="hello").one()
print(ob.created_at, row.updated_at)         # .551739 vs .572244
# 模拟服务器上有中间时刻的版本：push 被判 skipped，outbox 被删
data_sync._post = lambda *a, **k: {"written": {}, "skipped_ids": {"plugin:demo:words": ["hello"]}}
print(data_sync.push(db))                    # {'ok': True, 'pushed': 0, 'conflicts': 1}
print(db.query(PluginDataOutbox).count())    # 0  ← 本地更新的版本再也不会推
# 再 pull：服务器版本(中间时刻) < 本地 updated_at → 本地胜出、不覆盖、也不回推
print(data_sync.pull(db))                    # applied=0
```

实测：
```
outbox.created_at = 2026-12-07 02:42:25.551739 | row.updated_at = 2026-12-07 02:42:25.572244
outbox payload = {"n":2} | 推送 updated_at 用的是: 2026-12-07 02:42:25.551739
push -> {'ok': True, 'pushed': 0, 'conflicts': 1}
push 后 outbox 行数 = 0
pull -> applied=0 | 本地 payload = {"n":2} | outbox = 0
→ 本地 W2 永远不回推，服务器停在 n=1.5，两端永久分歧
```

**复现 2（删除被忽略）**：

```python
data_store.set_record(db, "demo", "words", "d", {"v": 1})
data_store.delete_record(db, "demo", "words", "d")   # outbox 合并为 delete，created_at 仍是写入时间
# 服务器上已有中间时刻的另一台设备版本 → skipped
data_sync._post = lambda *a, **k: {"written": {}, "skipped_ids": {"plugin:demo:words": ["d"]}}
print(data_sync.push(db))         # conflicts=1, outbox=0
# 结果：本地 deleted=1，服务器/其他设备仍是 {"v":1}
```

实测：
```
写入 updated_at = ...02:46:45.188005 | 删除 updated_at = ...02:46:45.216006
outbox op = delete | outbox.created_at(将作为删除的 updated_at) = ...02:46:45.191006
push -> {'ok': True, 'pushed': 0, 'conflicts': 1}
push 后 outbox = 0 | 本地 deleted = 1
→ 其他设备/服务器仍是 v=1，本设备 pull 也不会拉回（本地墓碑更新），tombstone 没上去
```

**修法**：
- 合并时刷新 `created_at`（与业务同步一致），或者更彻底：推送直接读
  `PluginData.updated_at`（它才是记录的真实写时间），outbox 只存 op/payload；
- 收到 `skipped_ids` 时不能"删掉了事"：要么把本地版本按"服务器时间"重新入队，要么立即 pull
  并按 LWW 合并（本地时钟更新时回推，见 P1-10）；
- 补测试：写入两次后断言 push body 的 `updated_at == PluginData.updated_at`；删除→push 断言
  `updated_at == 删除时间`。

---

### P0-4 非 dict 载荷 → zhixu 422 整批拒绝 → 该账号全部插件同步永久阻断

**位置**：
- `backend/src/plugins/data_store.py:42-51`：`_encode` 只检查"能否 JSON 序列化"，**不检查 payload 是 dict**；
- `backend/src/plugins/api.py:261`：`api.data.set(... payload)` 原样交给 `set_record`；
- `backend/src/plugins/data_sync.py:126-143`：`json.loads(row.payload)` 后原样放进 `payload` 字段；
- 服务端：`zhixu-backend/app/schemas/sync.py:26` `payload: Dict[str, Any]` → FastAPI/Pydantic
  在进入 `sync_service.push` 之前就返回 **422**（整请求，不是单行）；
- 客户端把任何异常都当网络失败：`_retry_later` → 无限重试（`data_sync.py:138-143,167-174`）。

**触发**：插件里任何一次"看起来合法"的调用，例如
`api.data.set("list", "all", ["a","b"])`、`api.data.set("meta", "x", None)`、`api.data.set(..., "hello")`。
契约签名写的是 `payload: dict`，但实现完全不拦——插件作者很容易踩。

**影响**：
- 该 outbox 行永远 422；因为 push 按 `created_at` 升序取 200 条，坏行是最老的时**每次都进第一批**，
  导致该账号**所有插件、所有记录**的同步永久卡死（head-of-line blocking）；
- 本地一切正常，用户完全无感，只有另一台设备永远看不到新数据；
- 客户端没有 dead-letter/单行隔离，也没有把 4xx 当永久错误。

**复现**：

```python
data_store.set_record(db, "demo", "words", "bad", "plain-string")  # 执行成功
for i in range(5): data_store.set_record(db, "demo", "words", "good%d" % i, {"i": i})

def fake_post(path, token, body):   # 模拟真实 FastAPI：payload 不是 dict 就 422 整请求
    rows = [r for v in body["tables"].values() for r in v]
    if any(not isinstance(r["payload"], dict) for r in rows):
        raise RuntimeError("HTTP 422: payload must be a dict")
    return {"written": {k: [r["id"] for r in v] for k, v in body["tables"].items()}, "skipped_ids": {}}
data_sync._post = fake_post
for _ in range(3):
    db.query(PluginDataOutbox).update({PluginDataOutbox.next_retry_at: None, PluginDataOutbox.attempts: 0})
    db.commit(); print(data_sync.push(db))
```

实测：
```
outbox payload 文本: ['{"x":1}', '"plain-string"', 'null']
push body payload 类型: [('s1','str','plain-string'), ('s2','NoneType',None), ('s3','dict',{'ok':True})]
第1次 push -> {'ok': False, 'reason': 'HTTP 422...', 'pushed': 0} | 仍在队列 = 6
第2次 push -> 同上 | 仍在队列 = 6
第3次 push -> 同上 | 仍在队列 = 6
→ bad 行 created_at 最早，永远在第一批，后面的 good 行永远推不上去
```

另外用仓库 `.venv` 的 pydantic 2.14.4 验证 `Dict[str, Any]` 行为：`'hello' / None / [1,2]` 全部
`ValidationError`，只有 dict 通过。

**修法**（两处一起）：
1. `_encode` 拒绝非 dict（`PLUGIN_DATA_INVALID`），或者像业务同步 `services/sync.py:1371-1372`
   那样包成 `{"value": payload}`；
2. push 的异常处理分类：422/400/401/403 属于"设备/数据问题"，应标记失败（契约 §1.2 attempts>12
   标记失败但保留）并跳过坏行/隔离到 dead-letter，不能无限重试拖住整队；
3. 服务端 `_validate_push` 失败时最好返回错误行 id（现在只给 code/message，客户端无法定位坏行）。

---

## 4. P1 详情

### P1-5 push 只推一批 200 条，不循环排空；批量导入大量数据时只同步前 200

**位置**：`backend/src/plugins/data_sync.py:104-164`（`limit=BATCH_LIMIT=200` 调一次 `_post` 后即返回）。
对照：业务同步 `drain_outbox` 循环（`backend/src/services/sync.py:2238-2247`），
契约 §6.1 明确要求"批处理循环 push() 里的 limit 分批 + 失败重排（sync.py:1517）……新增 drain_plugin_outbox()，逻辑相同"
（`docs/plugin-a1-contract.md:264-268`），§1.2 也写"批量上传 200 条/次"。

**触发**：插件一次导入/写入 >200 条（生词本、错题批量导入、扩展数据回填都很容易）。
**影响**：多出来的行只能等"下一次插件写入"再推 200 条；用户不操作就永远不通。
**复现**：写入 250 条 → `push` 一次 → 服务器收到 200，outbox 剩 50，无任何自动续推：

```
写完后 outbox = 250
push 一次 -> {'ok': True, 'pushed': 200, 'conflicts': 0} | 每批行数 = [200] | 剩余 outbox = 50
```

**修法**：`push` 内 `while rows: ...` 循环直到空/未登录/本轮失败；`_run_scheduled_push` 循环后
若仍有 `pending` 再排 Timer。

---

### P1-6 在途 push 会删掉并发写入的 outbox 行（静默丢更新，无 CAS/无 push 锁）

**位置**：`backend/src/plugins/data_sync.py:145-157`

```python
written_ids = {...}; skipped_ids = {...}
for row in rows:                       # rows 是网络请求之前的快照（ORM 对象）
    key = (table_name(row.plugin_id, row.namespace), row.record_id)
    if key in written_ids or key in skipped_ids:
        db.delete(row)                 # ← 不校验这一行在网络期间是否已被改写
db.commit()
```

**触发**：网络请求在途（超时 15s 内都可能）时，插件又写了同一 `(plugin_id, namespace, record_id)`。
`_enqueue` 会更新同一行（payload/op 变了、`created_at` 不动，见 P0-3），push 回来照样按主键删。
**影响**：新写入既不进服务器、也没有 outbox 记录，**永久不同步**；用户只在别的设备上发现"少了一条"。
**复现**（实测，完整脚本可直接跑）：

```python
import threading
from src.core.database import SessionLocal
from src.models.plugin import PluginData, PluginDataOutbox

db = SessionLocal()                      # 见 §1.2 公共前缀
data_store.set_record(db, "demo", "words", "race", {"v": 1})

entered, release, sent = threading.Event(), threading.Event(), {}
def fake_post(path, token, body):
    sent.update(body)
    entered.set(); release.wait(10)      # 模拟网络在途
    return {"written": {"plugin:demo:words": ["race"]}, "skipped_ids": {}}
data_sync._access_token = lambda _db: "token"
data_sync._post = fake_post

result = {}
def run_push():
    s = SessionLocal()
    try: result["r"] = data_sync.push(s)
    finally: s.close()
t = threading.Thread(target=run_push); t.start(); entered.wait(5)

# push 读 outbox 之后、删 outbox 之前，插件又写同一记录（真实 API 调用线程）
db2 = SessionLocal(); data_store.set_record(db2, "demo", "words", "race", {"v": 2}); db2.close()
release.set(); t.join(10)

db.expire_all()
print("服务器收到 =", sent["tables"]["plugin:demo:words"][0]["payload"])
print("outbox 剩余 =", db.query(PluginDataOutbox).count(),
      "| 本地 payload =", db.query(PluginData).filter_by(record_id="race").one().payload)
```

```
push 结果 = {'ok': True, 'pushed': 1}
服务器收到的 payload = {'v': 1}
push 后 outbox 行数 = 0 | 本地 payload = {'v': 2}
→ v2 从未推送且 outbox 已被删
```

**修法**：
- 删除前重新读一次 outbox 行并比较 `payload/op/created_at`（CAS），变了就保留/再推；
- push 期间用 `_push_lock`（业务同步 `:1526`）串行化，且写路径在 push 期间不覆盖（或 writer 自增版本号）；
- 更简单可靠的方案：outbox 行带 `rev`，push 成功后 `DELETE ... WHERE id=? AND rev=?`，影响行数为 0 就别删。

---

### P1-7 游标没有业务同步的 60s 容错窗口；server_ts 时间戳游标存在已知漏行模式

**位置（客户端）**：`backend/src/plugins/data_sync.py:217-221` 原样保存 server_time 到
`sync_state.last_pull_at`，下一轮 `since` 用它。
**位置（业务同步的修复）**：`backend/src/services/sync.py:106-111`
`_CURSOR_SLACK = timedelta(seconds=60)`；`:1868-1885`
注释明写："**服务器返回的 server_time 是这一批的最后一个，可能晚于某些表里实际数据的 server_ts……
直接用它会把这批里更早的行永久跳过——实测 daily_tasks 就是这么丢的**"，并额外做"游标超前钳到 now"。
**位置（服务端）**：`zhixu-backend/app/services/sync_service.py:245,284-285` 用
`datetime.utcnow() + tick` 分配 `server_ts`；`:376-378` 用 `server_ts > since` 做增量；
`:407-412` 游标 = 本批最后一行的 server_ts。

**问题（两段，都可论证）**：
1. **客户端漏了 slack**：服务端在事务开始就分配 `server_ts`，但行在提交后才对 pull 可见。
   一次 push 事务 T1 先开始（server_ts 较小）、提交晚于一次 pull 的查询；pull 返回的 cursor
   来自别的更晚开始的事务（server_ts 更大），客户端把它精确存为游标 → T1 的行
   `server_ts <= cursor`，**之后永远不会再被拉到**。业务同步用 60s 回看窗口消化这个窗口，
   插件同步没抄——这正是业务同步注释里说"实测 daily_tasks 丢过"的同一类 bug。
2. **服务端用时间戳而不是 seq**：A1 契约 §3.2 明确写"游标用单调递增的 seq（bigint），不用时间戳：
   并列时间不会漏数据"（`docs/plugin-a1-contract.md:203`），实施计划风险清单也写
   "zhixu seq 并发 → 行锁或数据库序列，不用时间戳"（`docs/plugin-implementation-plan.md:119`）。
   现在实现用 wall clock（`datetime.utcnow()`）。**服务器时钟回拨（NTP step / 容器迁移 / 时钟校正）**
   后，新写入的 `server_ts` 会小于已保存游标 → 这些行永久无法拉取，客户端无任何报错。
   并发 push 的提交乱序也会造成同样窗口（比业务同步更窄，但真实存在）。

**影响**：静默永久丢行（pull 端数据缺失），且不会自愈。
**复现/论证**（最小模型，说明"游标越过未提交行"）：

```python
# T1 push 事务开始：server_ts=100，尚未提交
# pull 查询：看不到 T1；看到 T2 的行 server_ts=150 → cursor=150 返回给客户端
# T1 提交（server_ts=100）
# 下次 pull: since=150 → WHERE server_ts > 150 → T1 的行永久跳过
```

**修法**：
- 短期（与业务同步对齐）：客户端保存 `cursor = server_time - 60s`，并做"游标 > 本机 now 则钳到 now"；
- 中期（推荐）：服务端给每个用户一条单调 `seq`（DB sequence / 自增列），pull 用 `seq > since`，
  彻底摆脱时间戳；这也是契约要求；
- 补测试：模拟"row 在 pull 查询之后提交"（可在服务端单测里按事务顺序构造）。

---

### P1-8 并发写同一条记录抛 IntegrityError（500 + 丢写）；配额检查与写入非原子

**位置**：`backend/src/plugins/data_store.py:88-115`（先查后插）、`:206-240`（outbox 先查后插）；
对照业务同步 `services/sync.py:1450-1462` 对 `IntegrityError` 做了"回滚后按更新再来一次"。
**触发**：同一插件两个线程/两个 hook 并写同一 `(plugin_id, namespace, record_id)`（新记录）。
**影响**：输的一方收到 500，且它那一份本地写入随事务回滚**丢失**；插件作者会看到偶发写失败。
**复现**（实测，barrier 强制两边都在对方提交前查询）：

```
异常 = ['IntegrityError: ... UNIQUE constraint failed: plugin_data.plugin_id, ...']
最终 plugin_data 行数 = 1 | outbox = 1 -> 输的一方 500 且写入丢失
```

同一处还有一个较轻的竞态：`_plugin_size` 检查后再写不是原子操作，两个并发写可以同时通过检查，
把总量顶过 50MB（实测把 cap 调小后 1012 > 1000）。单条 ≤64KB，所以超限量级有限（≤(并发数-1)×64KB），
不会无限突破，但契约"超 50MB 拒绝写入"并非严格成立。

**修法**：
- 对 `IntegrityError` 做与业务同步相同的"回滚 → 改走 update"重试；
- 配额用 SQL `SUM(length(payload))` + 事务内写（SQLite 里用 `BEGIN IMMEDIATE` 或串行化写入），
  或者维护每插件 `used_bytes` 计数列并原子加减。

---

### P1-9 卸载/清空生命周期缺失：`clear_plugin` 是死代码且语义错误，卸载不清理任何数据

**位置**：
- `backend/src/plugins/data_store.py:187-193`：
  ```python
  for row in rows: row.deleted = 1          # 不 bump updated_at / rev
  db.query(PluginDataOutbox).filter_by(plugin_id=plugin_id).delete()  # 删除事件直接丢
  ```
- `grep` 全仓库：`clear_plugin` **没有任何调用方**（只有定义）；
- `backend/src/plugins/external.py:1122-1161`/`backend/src/api/system.py:737-773`：卸载只删代码目录，
  不碰 `plugin_data`、`plugin_data_outbox`、`api.state`、用户级 `data_dir`，也没有云端删除；
- 设计要求：`docs/plugin-extension-design.md:1155` "**卸载插件 → 连带删除数据**：本地 plugin_data +
  data_dir + api.state，并调用云端接口删除该插件的 plugin_data"；
  A1 契约 §3.3 也有 `DELETE /me/plugins/{id}/data`（zhixu 目前**没有这个接口**）。

**影响**（按严重度）：
1. 卸载后重装，旧数据/旧 `api.state`（可能含第三方 token）原样回来——用户以为"删干净了"；
2. 卸载后另一个插件用同一个 id（manifest 允许）会**继承前任的数据**；
3. `clear_plugin` 清掉 outbox 的删除事件 = 云端和其他设备永远不知道要删；
4. 即使调用 `clear_plugin`，因为它不改 `updated_at`，紧接着一次 pull 会把墓碑**复活**（见复现）；
5. 用户级 `data_dir` 在卸载后永久残留（每个账号一份），没有清理入口。

**复现**（实测）：

```python
data_store.set_record(db, "demo", "words", "c1", {"v": 1})
saved_ts = db.query(PluginData).filter_by(record_id="c1").one().updated_at
db.query(PluginDataOutbox).delete(); db.commit()      # 模拟已推送成功
data_store.clear_plugin(db, "demo")                    # deleted=1，但 updated_at 没变，outbox=0
# 拉一次服务器（client_ts == 本地旧 updated_at）
print(pull_result)   # deleted=1 的行被恢复成 deleted=0
```

实测：
```
clear_plugin -> 1 | deleted = 1 | updated_at 未变 = True | outbox = 0 (删除事件丢弃)
pull -> applied=1 | deleted=0 payload={'v':1}  -> 清掉的数据被拉回复活
```

**修法**：
- 卸载时（在 `system.delete_plugin` 里）：先对每条记录写"墓碑 + outbox delete"（bump updated_at/rev），
  push 一次，再删本地行/outbox/state/用户 data_dir，并调用云端删除接口；
- `clear_plugin` 要么删除，要么改成"逐条 delete_record 语义 + 保留 30 天墓碑"；
- 云端补 `DELETE /me/plugins/{id}/data`（A1 契约 §3.3）。

---

### P1-10 冲突后"本地更新胜出"的写入不会回推；scheduled push 也从不 pull

**位置**：
- `backend/src/plugins/data_sync.py:152-157`：收到 `skipped_ids` → 直接删 outbox，注释
  "服务器版本更新（LWW 以服务器为准，pull 会覆盖本地）"；
- 但 `backend/src/plugins/data_sync.py:251-257`：pull 时"本地 updated_at 更新则不覆盖"；
- 且 `_run_scheduled_push`（`:307-314`）只 push 不 pull；只有手动 `sync_now` 才 push+pull。
- 对照业务同步：`backend/src/services/sync.py:119-133` 的 `_LOCAL_WINS` + 写回函数里的
  `_record_local_win(...)`（如 `:884`）会在拉取结束后把本地胜出的记录**反向入队推上去**。

**触发**：任何一次 push 被判 `skipped`（stale 或 same client_ts）。
**影响**：本地更新（尤其是 P0-3 里被误判的更新）在本地看得到、云端/其他设备看不到；
如果用户再也不改这条，就永久分歧。注释宣称的"pull 会覆盖本地"在"本地更新"分支下是**反的**。
**修法**：skipped 后立即拉该记录并合并；如果本地胜出，重新入队（带新的、正确的 `updated_at`）；
补业务同步同样的 local-wins 回推。

---

## 5. P2 / P3 详情

### P2-11 pull 最多 10 轮且不返回 has_more，积压 >5000 行时静默截断

`backend/src/plugins/data_sync.py:180-232`：`max_rounds=10`、`PULL_LIMIT=500` → 单次最多 5000 行；
返回值 `{ok, applied, deleted, since, rounds}` **不含 has_more**，`sync_now` 也不会续拉。
业务同步的续拉上限是 200 批（`services/sync.py:113-116`）且会传精确 server_time 续拉（`:1837-1857`）。
实测：服务器有 15 批数据（每批 1 行）→ 一次 `pull` 只取 10 行，返回值看不出还剩 5 条。

**修法**：返回 `has_more`；`sync_now` 循环到 `has_more=false`；或抓完一轮后若 has_more 再排 Timer。

### P2-12 pull 写入完全绕过配额 / 64KB / key 校验

`backend/src/plugins/data_sync.py:235-286` 直接 `db.add(PluginData(...))`，不调用任何校验。
实测（把 cap 调小）：pull 一条 5019 字节的行，本地总量 5019 > cap 1024，照单全收。
真实后果：两台设备各接近 50MB 时互相同步会突破单插件配额；服务端/其他客户端注入的超大 payload
也会直接落本地库。**修法**：`_apply_remote` 复用 `_check_key/_encode/配额`；失败时跳过该行并告警/隔离。

### P2-13 客户端/服务端 64KB 计量口径不一致 → 边界数据永久 422

客户端 `data_store.py:44` 用 `separators=(",", ":")`（紧凑）；服务端
`zhixu-backend/app/services/sync_service.py:186` 用 `json.dumps(row.payload or {}, ensure_ascii=False)`
（默认带空格）。实测 `{"data": [0]*31000}`：compact **62010B**（客户端接受），default **93010B**
（服务端 >65536 → `payload_too_large` 422 整批）。真实插件 payload 通常含大量小字段，
相差 ~10–15%，**接近 64KB 的合法写入就可能被服务端拒绝**，又叠加 P0-4 的无限重试 → 整队卡死。
**修法**：两端用同一个序列化器/直接按 HTTP body 字节数计量；或服务端把 64KB 放宽到 96KB 并注明。

### P2-14 `api.state` 读-改-写无锁，并发丢 namespace

契约 §1.3 要求"进程内加锁（同一插件串行）"（`docs/plugin-a1-contract.md:109-111`）。
实现 `api.py:347-372` 是 `data = self._read()` → 修改 → 原子写文件，没有锁。实测两线程同时 set
`auth`/`cursor`，最终 `state.json` 只剩一个 key。**修法**：按 plugin_id 维护 `threading.RLock`（进程内）。

### P2-15 性能：`_plugin_size` 全表扫 + pull N+1

- `data_store.py:54-65`：每次写都把该插件**所有记录的 payload** 拉进内存求和（O(n)），
  批量导入 n 条 = O(n²)。实测 5000 条（2.3MB）时单次写 31–40ms；按 50MB cap、500B/条 ≈ 10 万行，
  单次写要扫 10 万行。
- `data_sync.py:245-249`：pull 每行一次 `SELECT`。实测 300 行 = 300 次对 plugin_data 的 SELECT。
**修法**：`SELECT COALESCE(SUM(length(payload)),0)` 或维护计数列；pull 先按 record_id 批量取本地行
（一次 `IN` 查询）再合并。

### P2-16 墓碑计入配额且永不物理清理

`_plugin_size` 不过滤 `deleted`；`delete_record` 保留 payload；契约 §2 要求"墓碑保留 30 天后物理删除"
（`docs/plugin-a1-contract.md:155`），代码里没有任何清理任务。实测删除后 `_plugin_size` 不变（408B）。
后果：用户删光数据后仍然无法写入（永久 `PLUGIN_DATA_TOO_LARGE`）。**修法**：配额排除墓碑
（或墓碑只存 key 不存 payload）+ 加清理任务。

### P2-17 删除不存在的记录直接 no-op（不写墓碑）

`data_store.py:176-177`：`if row is None or row.deleted: return False`。
契约 `api.data.delete` 的语义是"写 tombstone"。如果设备 A 因为 P2-11/P0-1 还没拉到某条记录，
用户在 A 上触发删除（例如插件按远端列表展示、按 id 删除）→ 什么都不发生，其他设备永远保留。
**修法**：记录不存在时也写墓碑行（payload 空）并入队 delete；或明确文档化"只能删本地已知记录"。

### P2-18 表名长度：客户端 136 字符 vs 服务端列 `String(64)`

客户端 `data_sync.table_name` 可拼出最长 `7+64+1+64=136` 字符；服务端正则
`PLUGIN_TABLE_RE`（`sync_service.py:96`）也只校验各段长度，不校验总长；但
`zhixu-backend/app/models/sync.py:41` 的 `table_name = Column(String(64))` 是 64。
实测：`plugin:` + 40 字符 id + 30 字符 namespace = 78 字符，正则接受但 Postgres 插入会报
`value too long for type character varying(64)` → 500（不是 422）。客户端当网络错误永久重试。
**修法**：服务端 `if len(table_name) > 64: SyncError("table_name_too_long", 422)`；
客户端也校验 `len(plugin_id)+len(namespace) <= 56`。

### P2-19 错误处理无分类 / 无终态 / 无 dead-letter

`data_sync.py:138-143,167-174`：所有异常（网络、401、403、409、422、500、JSON 解析）都
`_retry_later`，`attempts` 无限增长（上限 300s 后一直重试），没有契约 §1.2 的
"attempts > 12 标记失败但保留"，`last_error` 只写死字符串 "push failed"（真正原因只进 logger）。
叠加 P0-4/P2-13，任何一行坏数据都会永久阻塞整个队列。
**修法**：区分可重试（网络/5xx/409）与终态（400/401/403/422）；终态行标记 failed 并隔离，
让后续行继续推；`last_error` 记录服务端 code/message。

### P2-20 `schema_version` 不参与同步

`plugin_data.schema_version` 只存在本地（`data_store.py:99,107`）；push body 只有
`id/updated_at/payload/deleted`（实测字段列表）；pull 新建行时写 `""`（`data_sync.py:274`）。
设计 §9.7 要求"读之前校验本机插件版本 >= 数据 schema_version"（`docs/plugin-extension-design.md:849-857`），
跨设备数据丢失 schema_version 后，旧插件会直接解析新版本数据（或门禁永远看到 `""` 放行）。
**修法**：把 schema_version 放进 payload（`payload["_schema_version"]`）或服务端快照加列；
`api.data.list/get` 暴露出来。

### P2-21 `api.data_dir` 设备级 → 用户级没有迁移，且预加载/登录后路径不同

- `api.py:133-151`：未登录（启动预加载）返回 `config.device_storage_dir / plugins/<id>/data`；
  登录后返回 `config.user_storage_dir(key) / plugins/<id>/data`。实测两个路径不同。
- `backend/src/core/database.py:740-747` `_STORAGE_SKIP = {"plugins","skills","chroma"}`：
  `adopt_anonymous_data` 明确**不搬** `plugins` 目录 → 老版本写在设备级 `plugins/<id>/data/` 的数据
  升级后插件看不到（"数据丢了"）。
- 如果插件按官方文档在 `register()`（未登录）里取一次 `api.data_dir` 并缓存 Path，登录后仍然写设备级目录
  → **账号 A/B 共享同一目录**（用户级隔离失效）。
- 卸载也不会清理用户级 `data_dir`（见 P1-9）。
**修法**：首次登录时把设备级 `plugins/*/data` 迁到 `users/<key>/storage/plugins/*/data`（或明确"以用户目录为准，
旧目录归档"）；`data_dir` 返回"每次访问现算"的 Path，文档里禁止缓存；预加载期间建议只允许 mkdir 不允许写业务数据。

### P2-22 `base_rev` 死字段；无全量 repush 兜底

outbox 有 `base_rev`（`models/plugin.py:67`），`_enqueue` 会写（`data_store.py:231,237`），
但 push 从不发送（`data_sync.py:126-136`）。A1 契约 §3.1 的幂等键
`(plugin_id, namespace, record_id, device_id, base_rev)` 与 409 语义因此无法实现。
另外业务同步有"一次性全量 repush"兜底（契约 §3.6.2，见 `services/sync.py` 的
`repush_once_detached` / `REPUSH_ONCE_KEY` 与 `bootstrap` 里的补推逻辑），
插件数据没有：outbox 一旦被误删（P1-6/P1-9）本地数据无法整体补推。
**修法**：决定是否保留字段（不保留就从模型删掉，避免误导）；加 `repush_plugin_data()` 兜底入口。

### P2-23 market sha256 "校验"可空转，却记 `verified`

`backend/src/plugins/market_client.py:100-104`：`expected = payload.get("sha256") or resp.headers.get(...)`；
若市场两个都没给，`expected` 为空**直接跳过**，随后返回 `sha256 = actual`（客户端自算）。
`backend/src/api/system.py:370-377` 又把这个 `actual` 当 `expected_sha256` 传给
`external.install_from_zip`；`external.py:1034-1040` 因此把它记为 `trust="verified"`。
即："市场没给 hash"时，安装台账照样显示 verified，而实际没有任何独立校验。
另外默认市场地址是 `http://127.0.0.1:8790`（`market_client.py:24`），配置成远端 http 时是明文；
`download_url` 允许任意绝对地址（`market_client.py:87-93`），市场被攻破时可引导客户端请求任意主机。
**修法**：市场没提供 hash 时不要标 verified（标 explicit）；生产强制 https + 仅允许同源/白名单下载地址。

### P3 级

- **P3-24** `PluginAPI.close()` 只拦 `route/tool/on/prompt_section`（`api.py:68-73`）；`data`/`state`/`data_dir`
  不受 `_closed` 限制。加载超时后残留插件线程仍可写用户数据（`registry.py:388-399` 判失败并 unload 模块，
  但线程不会死）。建议 `data`/`state` 在 `_closed` 时抛错。
- **P3-25** `api.state.set` 对不可 JSON 序列化 payload 抛 `TypeError`（500 而非 AppError）；
  `api.py:176` docstring 写"设备级"，实现是用户级文件，且要求登录。
- **P3-26** 单条 >64KB 用 `PLUGIN_DATA_TOO_LARGE`，契约 §4 规定应为 `PLUGIN_DATA_INVALID`(400)
  （`docs/plugin-a1-contract.md:218-224`）。
- **P3-27** `system.py:305-315,438-482` 的 `plugin_id` 直接进 `external.plugin_dir()`，没走 `_ID_RE`。
  当前因"单段路径 + 需要目标目录里有合法 plugin.json"不可利用，但应统一收口校验（`uninstall` 里已有校验）。
- **P3-28** `_extract_zip` 跳过 `data/` 用 `parts[0] == "data"`（大小写敏感，`external.py:849-852`）；
  Windows 文件系统大小写不敏感，包内 `Data/xxx` 会落进数据区/导致旧数据不搬（`:948-957`）。
- **P3-29** `ui.bundle` 词法校验（`external.py:194-207,274-283`）当前无绕过：没有 M6 服务端静态托管代码；
  但校验允许 `a:b.js`（ADS）/非首段的冒号，未来做 URL decode + 拼接时要重新审计。
- **P3-30** `list_records` 直接 `int(limit)`（`data_store.py:157`）可被插件传坏值打成 500；
  `pull` 无逐行 savepoint，单行异常会中断整轮（业务同步 `:1810-1830` 有隔离）。

---

## 6. 设计取舍 / 需要拍板的点（不是"偷偷的 bug"）

1. **LWW 用客户端时钟**：服务端 `sync_service.py:5-9` 注释"比较的是客户端 updated_at，不是服务器时间"，
   但 A1 契约 §1.1/设计 §2 写的是"LWW（服务端时间戳后写覆盖）"（`docs/plugin-a1-contract.md:63`、
   `docs/plugin-extension-design.md:115`）。当前实现 = "客户端时钟大者胜出"，不是"后写胜出"：
   设备时钟偏慢的一方，其更晚的真实修改会被判旧、被覆盖（并删 outbox，见 P1-10）。
   这是继承业务同步的既有取舍，但对"插件数据跨端一致"的验收是真实风险。
   建议：至少先修 P0-3（用真实本地写入时间）；中期用服务端 seq/revision 做冲突判定。
2. **外部插件是进程内完全信任**：`external.py:21-26` 明确写了；因此 `api.data` 的权限检查、
   manifest 里自报 `"*"` 权限（`validate_manifest` 不拒绝、`backend/tests/test_plugin_permissions.py:29-32` 还断言 wildcard 生效）
   对恶意插件没有硬约束。F3"社区插件默认没有 network"在代码里也没有实际拦截点（只有 data/data_dir 实现了 require）。
   这是既定信任边界，不是本层要修的漏洞，但文档不应把它说成"权限强制"。
3. **复用通用 `/sync/push|pull` 而不是 A1 契约的 `/me/plugins/data`**：换来的是不需要新表/新接口，
   代价是：没有云端删除接口（P1-9）、没有 `schema_version`/`base_rev`（P2-20/22）、
   server 端 plugin 表无独立清理与配额（墓碑永久保留）、服务端测试为零（§7）。
   如果这是既定方案，需要把 A1 契约 §3 标记为"已被替代"，否则后续会按旧契约来验收。
4. **插件安装设备级、数据用户级**：代码与设计一致（`docs/plugin-extension-design.md:95-111`）；
   但预加载（未登录）把 `data_dir` 解析到设备级（`api.py:143-151`），见 P2-21 的隔离风险。
5. **服务端 pull 的 `server_ts` 游标 + 同刻拆分**：`_drop_split_timestamp_group`（`sync_service.py:215-231`）
   对"分页边界切断同 server_ts 组"处理是正确的；"整页 >500 行同微秒"退化为满页（注释承认实际不会发生），
   属于可接受的理论残留。

---

## 7. 误报 / 已排除（看起来可疑，验证后没问题）

1. **`threading.Timer` 里拿不到当前用户 / 用错库** —— ❌ 不是 bug。`core/user_context.py:5-13`
   明确是**进程级全局状态**而非 contextvar；`SessionLocal()` 在 Timer 线程里取 `current_user_key()`
   仍是当前账号。真正的问题是"切账号时旧 outbox 失去 drain 时机"（P0-2），不是用错库。
2. **`since` 的时区/精度** —— ❌ 正常。客户端 `_iso` 统一 UTC `Z`、
   `_parse_dt` 兼容 `Z/+08:00/naive`，SQLite 存微秒；服务端 `_to_naive_utc` 也会归一化。
3. **pull 分页同 server_ts 边界** —— ✅ 服务端处理正确（`_drop_split_timestamp_group`），
   `has_more` 循环在客户端也会正确推进游标（问题只在 P1-7 的并发提交/时钟，以及 P2-11 的轮数上限）。
4. **SQL 注入 / record_id / namespace 注入** —— ❌ 不存在。所有查询走 SQLAlchemy 参数化；
   服务端 table_name 只做格式正则 + 参数化 LIKE；客户端拼表名用的是已校验的 plugin_id/key。
5. **`api.data_dir` 路径穿越** —— ❌ 从 `api` 侧不可达：`PluginAPI.plugin_id` 来自 manifest 校验
   （`_[a-z0-9_-]{1,64}`）或内置 id；`data_store` 的 namespace/record 只是 DB key。
   （`system.py` config 端点未做 id 校验的问题见 P3-27，但不可实际穿越。）
6. **zip 符号链接 / zip-slip** —— ❌ 没有绕过：`_extract_zip` 只用 `zf.open()` 把内容写成普通文件，
   不会创建 symlink；`..` + `resolve().relative_to(dest)` 双重校验；大小按**实际写入字节**计数
   （20MB 上限抗 zip bomb 头伪造）。
7. **`ui.bundle` 校验绕过** —— 当前没有绕过点：没有 M6 的静态托管/解引用代码；词法上拒绝绝对路径、
   `..`、反斜杠、URL、首段盘符。未来做 URL decode/`Content-Type` 时需复查（P3-29）。
8. **`api.state` 文件权限** —— ✅ POSIX 下 `tempfile.mkstemp` 创建 0600，`os.replace` 后仍 0600；
   同机其他本地用户读不到。Windows 上 ACL 由系统默认，未发现额外问题。
9. **official 自声明** —— ❌ 没有提权：`trust_of` 只认安装台账/allow_unsigned；
   手工丢目录写 `"official": true` 不会被信任（`test_plugin_p15_hardening.py:19-27` 也验证了）。
   通过安装接口写入的台账 `official` 只是显示用途（安装本身已等价 explicit 信任）。
10. **插件间读数据** —— ❌ 通过 `api.*` 不可达：`_PluginDataAPI`/`_PluginStateAPI` 的
    plugin_id 固化在句柄上；直接 import `data_store` 是进程内完全信任的既有边界（设计如此）。
11. **SQLite 跨线程 Session** —— ✅ 每次 `SessionLocal()` 新建、NullPool、`check_same_thread=False`、
    WAL + busy_timeout；push Timer 用独立 Session，未发现串库/串线程问题（并发正确性问题见 P1-6/P1-8）。
12. **`api.data`/`state` 的 require 时机** —— 属性访问和每个方法都做了 `_require_login()`/`require`；
    未发现绕过（wildcard 权限见"设计取舍 2"）。

---

## 8. 测试盲区（现有测试没覆盖、但契约/验收要求的行为）

客户端（`backend/tests/test_plugin_data_store.py` + `test_plugin_data_sync.py`，全部 green）：

1. 没测 **push body 的 `updated_at` 是否等于记录真实写入时间**（P0-3 直接逃逸）；
2. 没测 **删除→推送的时间戳**（P0-3 的 tombstone 场景）；
3. 没测 **`skipped_ids` 之后本地更新如何恢复**（P1-10）；
4. 没测 **push >200 条 / drain 到空**（P1-5）；
5. 没测 **push 在途并发写同一记录**（P1-6）；
6. 没测 **namespace 含 `:`**（P0-1；而设计主用 `ext:question`）；
7. 没测 **非 dict/None payload 对服务端 schema 的影响**（P0-4）；
8. 没测 **pull 的 has_more/多轮/10 轮上限/返回值**（P2-11）；
9. 没测 **pull 绕过配额**（P2-12）；
10. 没测 **pull 后本地胜出是否回推**；
11. 没测 **`api.state` 并发**（P2-14）；
12. 没测 **配额竞态**（单线程测试永远过）；
13. 没测 **`clear_plugin`**（死代码，0 覆盖）、**卸载数据清理**（P1-9）；
14. 没测 **登录/启动/5 分钟轮询是否触发插件同步**（P0-2）；
15. 没测 **schema_version 跨端**（P2-20）；
16. 没测 **data_dir 预加载→登录的迁移/缓存**（P2-21）；
17. 没测 **401/403/422 的终态处理**（P2-19）；
18. 没测 **表名长度/服务端列宽**（P2-18）。

服务端（`zhixu-backend/test/test_sync_core.py`）：
19. **完全没有 `plugin:*` 表用例**：没有 `plugin:english:ext:question`、没有 64KB 边界、
    没有 plugin 表分页、没有 plugin 表并发 push；`_validate_push` 的 plugin 分支与
    `PLUGIN_TABLE_WILDCARD` 拉取逻辑都是 0 覆盖。
20. 没有"pull 查询与 push 提交并发"的游标测试（P1-7 的服务端部分）。

---

## 9. 其他证据与备注

- 复现全部在临时库完成；`backend/data/zhishi.db`、`backend/storage/` 未触碰。
- 控制台输出为 GBK 编码，本文已转写为可读中文；时间/数字均为原值。
- 本文只报"能复现或能从代码路径论证"的问题；对无法确认的猜测（例如 Windows 上 zip 大小写行为）
  已标为 P3 并说明未实际构造。
- 优先级建议再强调一次：**P0-1 是最便宜也最致命的（一行修复）**；
  **P0-2/P0-3/P0-4 是"F6 不可交付"的直接原因**；先修这四条，再谈配额/性能/state/迁移。
