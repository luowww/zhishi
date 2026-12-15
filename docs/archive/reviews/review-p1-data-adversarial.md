# 知拾插件 P1 数据层 对抗式审计报告

> 审计对象：P1 数据层（客户端 `data_store` / `data_sync` / `models/plugin` / `api/system.delete_plugin`
> + zhixu `sync_service` / `models.sync` / `sync.py` 路由 / 迁移 `20261207_client_snapshots_seq`）
> 审计立场：**对抗式**。只信代码、契约和运行结果；不采信作者说法与「测试全绿」。
> 审计方式：只读代码 + 跑只读测试 + 用**临时 config / 临时 SQLite**写一次性复现脚本（不碰 `backend/data`、不碰
> `storage/`、不改仓库代码、不做任何 git 操作）。**本文件是本次审计唯一新增文件。**
>
> 基线：
> - 客户端 `D:\development\projects\zhishi`，`feature/plugin-core`，`def552a feat(plugin): P3 界面层… + P1 数据层收尾`
> - zhixu `D:\development\projects\tinacode\zhixu-backend`，`test-merge`，`7e53199 feat(sync): 插件数据单调 seq 游标 + schema_version/base_rev + 幂等重试`
> - 契约：`docs/plugin-a1-contract.md`、`docs/plugin-extension-design.md §12.6`（§ 编号下同）
> - 上一轮审计：`docs/archive/reviews/review-p2-adversarial.md`（本轮声称修掉其中的 P0/P1 项，下文会对照）
>
> 行号说明：**所有 `file:line` 以上面两个基线 commit 为准**。审计期间其它并行改动仍在工作区进行
> （例如 `backend/src/plugins/api.py` 的 `data_dir` 已被并行的 P3 改动后移约 6 行），核对时以代码内容为准。

---

## 0. 结论（先给答案）

**不能交付。** 本轮不是「有几个小瑕疵」，而是**两个 P0 级别的语义不成立**，其中一个（卸载连带删数据）
恰好是设计 §12.6 写进用户确认框的承诺，另一个（seq 游标）则是本轮改动的**核心目的本身**：

| 编号 | 一句话 | 后果 |
|---|---|---|
| **P0-1** | 卸载「连带删除云端数据」没有实现服务端 delete-all（契约 §3.3 / 设计 §12.6），只把**本机已知**记录写成 delete 事件；且服务端 LWW 判冲突（`skipped_ids`）时客户端**把删除事件当成功删掉**，回执仍写「代码与数据均已删除」 | 用户确认「删除全部数据」后云端仍留着；重装/换设备数据复活；全程无报错 |
| **P0-2** | seq 迁移与发布顺序**没有一个安全窗口**：先迁移后滚动发布 → 旧 pod 写入的行 `seq=NULL`，新客户端 `seq IS NOT NULL` 过滤后**永远拉不到**；先发布后迁移 → 回填与新写入并发**撞号**，`seq > since` 游标会跳过重复序号的行 | 插件数据在升级窗口静默永久丢失/错乱——正是本轮要消灭的「时间戳游标漏行」的另一种形态 |

**必须修（交付闸门）：** P0-1、P0-2、P1-1（迁移大表锁）、P1-2（声称修好的续推实际不生效）、P1-3（卸载生命周期其余洞）、
P1-5（pull 绕过配额）。前两条不修，这轮改动的两个卖点（「卸载即删数据」「seq 不漏行」）都是假的。

本轮共确认 **P0 × 2、P1 × 6、P2 × 14、P3 × 12**（P2/P3 见下文）。测试方面：客户端 141 个插件相关用例全绿、
zhixu 纯逻辑 9 个全绿，**但上述 P0/P1 一条都没测到**（见 §8）。

---

## 1. 审计范围、基线与已跑测试

### 1.1 代码范围

客户端：
- `backend/src/plugins/data_store.py`（配额 size_bytes / 回填 / 墓碑归零 / 30 天清理 / `purge_plugin` / data_dir 迁移）
- `backend/src/plugins/data_sync.py`（seq 游标 / 批量本地查询 / 逐行隔离 / push 带 schema_version+base_rev / sync_now 续拉）
- `backend/src/models/plugin.py`（`size_bytes` + 索引、`PluginDataSyncState`）
- `backend/src/api/system.py:737-890`（`_purge_plugin_local_data` / `delete_plugin`）
- `backend/src/plugins/api.py:151-176`（`api.data_dir` 接线迁移）
- `backend/src/core/database.py:503-560`（老 SQLite 库补列/补索引，P1 回填依赖它）
- 测试：`tests/test_plugin_data_store.py`、`test_plugin_data_sync.py`、`test_plugin_uninstall_cleanup.py`

zhixu：
- `app/services/sync_service.py`（seq 分配 / 幂等 / 墓碑清理 / seq pull）
- `app/models/sync.py`、`app/schemas/sync.py`、`app/api/v1/sync.py`
- `alembic/versions/20261207_client_snapshots_seq.py`、`alembic/env.py`
- 测试：`test/test_plugin_sync_seq.py`、`test/test_plugin_sync_pg.py`

### 1.2 已执行命令与结果

```text
# 客户端（仓库根 .venv）
cd backend
python -m pytest tests/test_plugin_data_store.py tests/test_plugin_data_sync.py \
                 tests/test_plugin_uninstall_cleanup.py -q
→ 48 passed in 14.14s

python -m pytest tests/test_plugin_data_store.py tests/test_plugin_data_sync.py \
                 tests/test_plugin_uninstall_cleanup.py tests/test_plugin_pages.py \
                 tests/test_plugin_extensions.py tests/test_plugin_host_ui.py \
                 tests/test_plugin_page_demo.py -q
→ 141 passed in 19.14s

# zhixu（zhixu-backend/.venv 没装 pytest，用 tinacode/.venv）
cd zhixu-backend
python -m pytest test/test_plugin_sync_seq.py --noconftest -q
→ 9 passed
```

**未能验证：** `test/test_plugin_sync_pg.py` 需要 `TEST_DATABASE_URL`（真实 PG），本机没有配置（`test/conftest.py:17`
强制要求，名不合法会直接报错）。该文件是**本轮唯一覆盖 seq 落库路径的测试**，所以下面关于 zhixu 序列的结论以代码推理
+ SQL 语义为准，并明确标注「需 PG 复验」。这本身也是风险：**服务端的核心机制没有在本机被实际跑过**。

### 1.3 复现环境

所有复现脚本用临时 config + 临时 SQLite，不污染仓库（脚本见 §10）。运行产物输出见各条「证据」。

---

## 2. 问题总表

| 级别 | 编号 | 问题 | 位置 |
|---|---|---|---|
| **P0** | P0-1 | 卸载不保证删除云端数据：无 §3.3 delete-all；`skipped_ids` 被当成功，删除事件被丢 | `backend/src/api/system.py:737-839,864-868`、`backend/src/plugins/data_sync.py:203-225`、zhixu 无对应路由 |
| **P0** | P0-2 | 迁移/发布顺序无安全窗口：NULL seq 永久漏拉；先发布后迁移会撞号并跳过 | `alembic/versions/20261207_client_snapshots_seq.py:38-86`、`app/services/sync_service.py:568`、`alembic/env.py:49-57` |
| **P1** | P1-1 | 迁移在已有大表上是**单事务全表重写 + ADD COLUMN 锁持有到提交 + 非 CONCURRENTLY 建索引**，会长时间阻塞全部同步；文档「可在线执行」错误 | `alembic/versions/20261207_client_snapshots_seq.py:51-86`、`alembic/env.py:56` |
| **P1** | P1-2 | 声称修好的「push 续推」实际不生效：Timer 回调里 `is_alive()` 恒真，`schedule_push` 直接 return | `backend/src/plugins/data_sync.py:539-561` |
| **P1** | P1-3 | 卸载生命周期其余洞：未登录卸载不清账号库/云；插件目录已被删时 404 直接跳过数据清理；清理失败仍回「代码与数据均已删除」；设备级目录删除会波及其它账号未迁移的遗留数据 | `backend/src/api/system.py:769-890`、`backend/src/core/database.py:256-303` |
| **P1** | P1-4 | data_dir 设备级→用户级迁移挂在 `api.data_dir` 上：插件缓存 Path / 持有文件句柄 / 多账号首访 / 并发访问 → 数据分叉、跨账号可见、`shutil.move` 异常直接冒泡成插件 API 500 | `backend/src/plugins/data_store.py:426-474`、`backend/src/plugins/api.py:151-176` |
| **P1** | P1-5 | `pull` 写本地完全绕过 50MB 配额：多端各自合规、合并后超限 → 本地永久 `PLUGIN_DATA_TOO_LARGE`，无法自愈 | `backend/src/plugins/data_sync.py:482-520`、`backend/src/plugins/data_store.py:207-211` |
| **P1** | P1-6 | 服务端无单插件总量配额、无单请求行数/表数上限、seq 分配用**全局单行锁**：一个异常/恶意客户端可长时间持锁，阻塞所有用户的插件同步；存储可被无限放大 | `app/services/sync_service.py:304-307,412-432`、`app/schemas/sync.py:41-46` |
| **P2** | P2-1 | 30 天墓碑双端物理清理 + 长期离线设备 → 数据复活（客户端离线 >30 天必现；服务端清除后离线端回推会重新插入） | zhixu `app/services/sync_service.py:434-464`、客户端 `backend/src/plugins/data_store.py:381-399` |
| **P2** | P2-2 | 客户端 pull **逐行吞异常 + 游标照常前进**：任何持续失败/被跳过的行（超 64KB、非 dict、坏 id）都会被永久静默丢弃 | `backend/src/plugins/data_sync.py:412-448,431-432,486-496` |
| **P2** | P2-3 | 服务端 push 是**整批**校验：一行非法 → 422 → 客户端当网络失败无限退避；老服务端（未支持 plugin 表）同样 422 无限重试，队列头被永久毒住 | `app/services/sync_service.py:179-208`、`backend/src/plugins/data_sync.py:189-199,241-248` |
| **P2** | P2-4 | 序列重置/DB 恢复到旧备份后，客户端 `last_pull_seq` 超前 → 新行 seq 更低，永久漏拉（无 reset 检测） | `backend/src/plugins/data_sync.py:275,312-332`、`app/services/sync_service.py:412-432` |
| **P2** | P2-5 | 一次 `sync_now` 的 push 不排空 + 续推又失效（P1-2）→ 批量导入 >2000 条只能靠 5 分钟轮询慢慢推（10000 条 ≈ 25 分钟） | `backend/src/plugins/data_sync.py:550-561,564-586`、`backend/src/main.py:290-311` |
| **P2** | P2-6 | 从 seq 模式**降级**回时间模式（服务端回滚/混合集群）时，`last_pull_at` 长期没更新 → 全量重拉所有插件行并反复 LWW 重写（rev 膨胀、流量放大） | `backend/src/plugins/data_sync.py:333-345`、`backend/src/plugins/data_sync.py:264-273` |
| **P2** | P2-7 | `_backfill_size_bytes` 会命中**升级前的老墓碑**（payload 未清），docstring「墓碑 payload 已归零，不会命中」错误；首次写大插件可能同步执行整插件 UPDATE | `backend/src/plugins/data_store.py:100-128,103` |
| **P2** | P2-8 | 客户端 `_seq_state_ready` 是进程级全局标志，而本地库按账号分库；一旦跨库建表失败会一直被当成已建表 | `backend/src/plugins/data_sync.py:57-58,100-114` |
| **P2** | P2-9 | 服务端墓碑保留完整 payload 30 天（只置 deleted_at），与客户端「墓碑归零」不一致，存储/带宽浪费；客户端拉到的墓碑 payload 白传 | `app/services/sync_service.py:365,369` |
| **P2** | P2-10 | 卸载后立刻 pull 会为已卸载插件**重建本地 plugin_data**（pull 不检查插件是否已安装），与 drain 竞态时可能出现「卸载了但本地又有数据」 | `backend/src/plugins/data_sync.py:412-520` |
| **P2** | P2-11 | `_check_plugin_id`（`^[a-z0-9][a-z0-9_-]{0,63}$`）比安装白名单 `external.py:_ID_RE`（`^[a-z0-9_-]{1,64}$`）严：合法 id `-x` / `_x` 的插件数据不能写/删/清理，pull 却能写进来 | `backend/src/plugins/data_store.py:41,67-71` vs `backend/src/plugins/external.py:70` |
| **P2** | P2-12 | 服务端 tombstone 清理在 **pull 读路径里 `await db.commit()`**（对只读请求有写副作用、多 worker 节流失效、失败不重试、可能和调用方事务耦合） | `app/services/sync_service.py:434-464,592` |
| **P2** | P2-13 | 迁移把所有业务表行也编号（`WHERE seq IS NULL` 无 `table_name` 过滤），业务行 seq 永远不用、只制造写放大 | `alembic/versions/20261207_client_snapshots_seq.py:60-75` |
| **P2** | P2-14 | `test_uninstall_without_data_is_noop` 把「本地无数据就**不**调云端删除」固化成断言，等于给 P0-1 上了一把锁 | `backend/tests/test_plugin_uninstall_cleanup.py:124-136` |
| **P3** | P3-1 | 惰性墓碑清理失败后仍写满 1 小时节流，失败不重试 | `backend/src/plugins/data_store.py:402-417` |
| **P3** | P3-2 | 墓碑清理只在写/拉路径触发；只读用户永不清理 | 同上 |
| **P3** | P3-3 | `get_record` / `list_records` 不校验 plugin_id，与 set/delete 不一致（读能读、写不能写） | `backend/src/plugins/data_store.py:241-293` |
| **P3** | P3-4 | `system.py` 通过 `data_store.PluginDataOutbox` 间接取模型（依赖 data_store 的 import），脆弱 | `backend/src/api/system.py:782` |
| **P3** | P3-5 | `PluginDataSyncState.last_pull_at` 是死字段（时间游标实际用业务 `SyncState`），容易误导后来者 | `backend/src/models/plugin.py:91-102` |
| **P3** | P3-6 | 客户端没做 `has_more` 无进展的保护计数（服务端异常时 `sync_now` 会连打 100 次 pull） | `backend/src/plugins/data_sync.py:320-325,573-582` |
| **P3** | P3-7 | `delete_plugin` 未 strip plugin_id：URL 带尾部空格时 uninstall 成功、数据清理打错 id（trailing-space 边界） | `backend/src/api/system.py:843-868` |
| **P3** | P3-8 | 迁移文件里 `CREATE INDEX IF NOT EXISTS` 若已有同名索引会跳过，但索引定义可能与模型不一致时无校验 | `alembic/versions/20261207_client_snapshots_seq.py:83-86` |
| **P3** | P3-9 | 客户端 `migrate_device_plugin_data_dirs` 每次 `api.data_dir` 访问都跑（含日志），skipped 文件永久残留、反复扫描 | `backend/src/plugins/data_store.py:426-474`、`api.py:171-175` |
| **P3** | P3-10 | 测试 `test_plugin_size_write_cost_does_not_grow_with_rows` 用裸 sqlite3 改 journal_mode=WAL，对同进程其它测试有副作用；性能断言脆弱 | `backend/tests/test_plugin_data_store.py:241-297` |
| **P3** | P3-11 | 服务端契约 §4 的 `PLUGIN_DATA_RATE_LIMITED`（10 次/分钟/插件）未实现；插件 push 无插件维度限流 | `app/services/sync_service.py`（通篇无插件维度限流） |
| **P3** | P3-12 | `data_store._check_plugin_id` 未用于 `clear_plugin`/`purge_tombstones`（内部调用方已校验，口径不统一） | `backend/src/plugins/data_store.py:325-354,381-399` |

---

## 3. P0 详情

### P0-1 卸载「连带删除云端数据」实际不成立，且失败静默（设计 §12.6 / 契约 §3.3）

**作者说法：** `delete_plugin` 连带清理 plugin_data/outbox/state/data_dir，云端删除走 sync delete 事件；离线保留 outbox。
**实际：**

**(A) 服务端没有 delete-all 能力，本机只会删「它知道的」记录。**
- 设计 §12.6（`docs/plugin-extension-design.md:1217`）明确要求「**并调用云端接口删除该插件的 `plugin_data`**」，契约 §3.3
  定义了 `DELETE /api/v1/me/plugins/{plugin_id}/data`。zhixu 侧**根本没有实现这个路由**（`app/api/v1/` 全目录搜不到
  plugins 路由，插件数据只走 `/sync/push|pull`）。
- 客户端 `_purge_plugin_local_data`（`backend/src/api/system.py:769-820`）只对**本地 `plugin_data` 里活着的行**
  `clear_plugin` → 写墓碑 → 入 outbox，再 `push`。本机从没拉到过、但云端存在的记录（新设备/换设备/离线期别人写的）
  **不会产生任何 delete 事件**。`test_uninstall_without_data_is_noop`（`backend/tests/test_plugin_uninstall_cleanup.py:124-136`）
  甚至断言「本地没数据就不该调云端删除」——把错误行为固化。
- 后果：用户看到确认框「将删除该插件的全部数据」（§12.6 要求写明）→ 实际云端数据保留 → 重装或换设备登录后数据复活。
  全程 200 OK。

**(B) 服务端 LWW 判冲突时，客户端把 delete 事件当成功删掉。**
`data_sync.push` 收到回执后：

```python
written_keys = {...}   # data_sync.py:203
skipped_keys = resp.get("skipped_ids") ...   # :204-205
...
if key in written_keys or key in skipped_keys:
    db.delete(row)      # :223-224  ← delete 事件被 skipped 也删掉
```

而 `skipped_ids` 的语义是「服务端版本更新（`client_ts` 不够新）」——对 **upsert** 来说跳过是正确的（pull 会把服务端版本拉回来）；
对 **delete** 来说，卸载是「用户意图」，不是 LWW 数据竞争，跳过等于**云端永远保留**。随后
`_purge_plugin_local_data` 看到 `push_ok=True, pending=0` → `stats["cloud"]="deleted"`（`system.py:798-802`）→
`keep_outbox=False` → `purge_plugin` 把 outbox 也清掉（`system.py:809-816`）→ **删除意图彻底消失**，且回执
`result["message"]="已卸载 …，代码与数据均已删除"`（`system.py:864-868`）。

触发条件（任一即可，且都现实存在）：
1. 本机时钟比最近一次写入的设备慢（LWW 比较的是**客户端** `updated_at`），卸载 delete 的 `client_ts` 不够新；
2. 另一台设备在卸载前刚编辑过该记录（服务端 client_ts 更新）；
3. 该记录是**另一台设备**写入的（本机拉下来时的行 `updated_at` 是远端时间，但 delete 事件用的是本机 now——通常能赢，
   所以这条主要对应 1/2）。

**证据（复现脚本 B，实际运行输出）：**

```text
B) 卸载时云端 delete 被服务端判冲突(skipped)：删除事件会不会被静默丢掉
   stats: {'records_tombstoned': 1, 'records_purged': 1, 'outbox_purged': 0,
           'cloud': 'deleted', 'dirs_removed': []}
   剩余 delete 事件数: 0   ← 删除事件被丢弃；云端数据仍在；界面显示“已删除”
```

**建议修法（按优先级）：**
1. **实现 zhixu `DELETE /api/v1/me/plugins/{plugin_id}/data`（契约 §3.3）**：按 `user_id + table_name LIKE 'plugin:<id>:%'`
   落墓碑（保留 30 天）/删除，返回 `deleted` 计数；客户端卸载时无论本地有没有数据都调它（离线则入独立「卸载删除」队列，
   重试到成功）。这是唯一能真正兑现「删除该插件全部数据」的做法。
2. 在 1 落地前，客户端至少：delete 事件遇到 `skipped` **不能删 outbox**，要升级为「强制删除」语义（例如把 delete 的
   client_ts 改成 max(本地 now, 服务端 client_ts + 1)），并在回执里如实反映 `cloud: conflict` 而不是 `deleted`。
3. `delete_plugin` 的回执/前端提示不能在 `cloud != "deleted"` 时写「数据均已删除」；删掉 `test_uninstall_without_data_is_noop`
   的错误断言。

---

### P0-2 seq 迁移与发布顺序没有一个安全窗口：NULL seq 永久漏拉 / 撞号被游标跳过

**核心事实：**
- 客户端 seq pull 只拉 `seq IS NOT NULL`（`app/services/sync_service.py:566-570`，`seq.is_not(None)`）；`seq` 为 NULL 的行
  **在 seq 模式下永远不可见**（时间游标路径只服务老客户端）。
- 迁移只对**执行语句那一刻快照里可见**的 `seq IS NULL` 行编号（`alembic/versions/20261207_client_snapshots_seq.py:60-75`），
  并且 `UPDATE sync_sequences SET value = MAX(seq)`（:76-80）没有和新的分配器协同。
- 迁移是**单事务**（`alembic/env.py:49-57` 的 `context.begin_transaction()`，alembic 默认 `transaction_per_migration=False`
  且 PostgreSQL transactional DDL），DDL 锁持有到整个迁移提交。

**失败模式 A：先 `alembic upgrade head`，再滚动发布新代码（文档推荐顺序 `:20-21`）**

1. 迁移提交前，旧 pod 的 plugin push 被 `client_snapshots` 的 ACCESS EXCLUSIVE 锁挡住/超时，客户端退避重试——这段一般没事；
2. 迁移提交后、旧 pod 全部退出前，旧 pod 的 ORM 不认识 `seq` 列 → **INSERT 省略 seq → NULL**；
3. 这些行被提交成功。新客户端 pull 只拉 `seq IS NOT NULL` → **永远拉不到**；而它们已经通过 /sync/push 200 落库，
   客户端以为同步成功。静态插件数据（设置、单词本快照）从此在该用户的新客户端/重装后缺失，**除非该行之后又被写一次，
   否则不会补齐，没有任何报错、没有补偿任务**。

**失败模式 B：先发布新代码，再跑迁移（文档说「可在线执行」，很容易这么干）**

1. 迁移第 1 步建好 `sync_sequences(value=0)`、第 2 步加列；此时新代码已经在跑；
2. 新代码 push：`_reserve_seqs` 从 value=0 分配 `1..n` 并提交；
3. 回填语句执行瞬间的快照里 `MAX(seq)` 仍是 0（新代码刚提交的行是否能被这条语句看见取决于提交时机），
   把旧行编成 `1..M` → **和步骤 2 的行序号重复**；
4. 客户端 `ORDER BY seq LIMIT …`，`next_seq=本批最后一行 seq`；一旦分页边界切在重复序号中间，`seq > since` 会
   把另一半**永久跳过**；
5. 第 4 步 `UPDATE sync_sequences SET value=MAX(seq)` 还可能把分配器**改小**（若高 seq 行已被墓碑清理），之后新行拿到
   低于某些客户端游标的号 → 同样永久漏。

**影响：** 与 P2 之前的「时间戳游标漏行」同级别的静默数据丢失，而且**由本轮声称修掉它的迁移引入**。
**建议修法（任一 + 组合）：**
1. **发布流程写死**：停旧 pod（或关同步入口）→ 迁移 → 起新 pod；不允许滚动发布期间写 `client_snapshots`；
2. 迁移后**再跑一次幂等回填脚本/迁移**（在新代码已全量接管后）：
   `SELECT ... FOR UPDATE` 推进分配器到 `MAX(seq)`，再 `UPDATE ... SET seq = <allocator+row_number> WHERE seq IS NULL AND table_name LIKE 'plugin:%'`；
3. 代码兜底：seq pull 除 `seq IS NOT NULL` 外，把「NULL seq 且 `server_ts > 某水位`」的行也返回（按 server_ts 排序），
   并在客户端把它们当作一次性的全量重拉；或给 pull 响应加 `server_seq_floor`，客户端检测到「服务端没有该插件的任何 seq」
   时主动走一次时间游标全量；
4. 分配器加一个 `epoch`/`reset` 字段，客户端落 `last_pull_seq` 时同时落 epoch，服务端重置后客户端能检测到并重置游标（也顺带修 P2-4）。

---

## 4. P1 详情

### P1-1 迁移在已有大表上：单事务全表重写 + 长时间 ACCESS EXCLUSIVE 锁；「可在线执行」说法错误

`alembic/versions/20261207_client_snapshots_seq.py:8-18` 写「ADD COLUMN 只改元数据，不重写表，可在线执行」，但同一事务里：
- `ADD COLUMN`（:51-57）拿的 ACCESS EXCLUSIVE 锁**持有到事务提交**（不是语句结束）；
- 回填 `UPDATE client_snapshots SET seq=... WHERE seq IS NULL`（:60-75）是**全表重写**（`client_snapshots` 含所有业务
  快照行，不是只有插件行），产生等量 WAL/死元组，表体积接近翻倍；
- `CREATE INDEX`（:83-86）不是 `CONCURRENTLY`，建索引期间阻塞写。

在 `client_snapshots` 有百万级行的生产库上：**整个迁移期间 /sync/push（业务 + 插件）和部分 pull 都会阻塞**，可能几十分钟，
然后还要等 vacuum。这已经不只是「同步慢」，是**全量客户端同步停摆**。
**修法：** 回填只针对 `table_name LIKE 'plugin:%' AND seq IS NULL`，按 id/ctid 分批 commit；索引走
`CREATE INDEX CONCURRENTLY`（在独立的非事务迁移/`op.execute` 外执行）；发布窗口安排低峰并提前演练耗时；把「在线执行」
这句从迁移 docstring 删掉。

### P1-2 声称「已修 P1-5 续推」实际不生效：Timer 回调里 `schedule_push` 恒被静默丢弃

```python
# backend/src/plugins/data_sync.py:539-547
def schedule_push(delay=DEBOUNCE_SECONDS):
    global _timer
    with _lock:
        if _timer is not None and _timer.is_alive():
            return                      # ← 回调线程里 _timer 就是“自己”，is_alive()==True
        _timer = threading.Timer(delay, _run_scheduled_push); _timer.daemon = True; _timer.start()

# :550-561
def _run_scheduled_push():
    ...
    result = push(db)
    if result.get("ok") and int(result.get("pending") or 0) > 0:
        schedule_push(0.5)              # ← 永远 no-op
```

`threading.Timer` 是 `Thread` 子类，`is_alive()` 在 `run()` 执行 function 期间返回 True，所以 `_run_scheduled_push`
里调用 `schedule_push` 100% 被 return 掉（`_timer` 也从没被置 None）。**「P1-5 续推」这行代码是死的**，
批量导入 >2000 条只能等 `main.py:290-311` 的 5 分钟轮询（每次 `sync_now` 只 push 一轮）。
**证据（复现脚本 A）：**

```text
A) _run_scheduled_push 续推：Timer 回调里 schedule_push 是否真的排下一轮
   push 被调用次数 (期望 >=3 才算续推生效): 1
```

**修法：** 回调入口先 `_timer = None`（业务同步 `services/sync.py:1502-1505` 就是这个写法，插件同步抄漏了），
并且「续推」条件应同时要求 `pushed>0`（有进展）而不是仅 `pending>0`，否则修好后会变成 0.5s 的忙轮询。

### P1-3 卸载生命周期剩余洞

1. **未登录/已登出时卸载 = 不清账号库、不清云**（`backend/src/api/system.py:769-820`）：
   插件数据/outbox 在**账号库**（`core/database.py:256-303` 按账号分库）；`switch_user(None)` 后 `SessionLocal()`
   绑到匿名库，`clear_plugin` 清的是空库，`roots` 只含设备级目录（`system.py:822-827`）。账号库里的 `plugin_data`、
   `outbox` 原封不动；重新登录后数据还在（本地 + 云端）。
2. **插件目录已不存在时数据永远不清理**：`delete_plugin` 先 `external.uninstall(plugin_id)`（`system.py:858`），
   该函数在安装目录不存在时抛 404（`external.py:1130-1132`）→ 后面的 `_purge_plugin_local_data` 根本不会执行，
   本地/云端数据永久残留。用户手动删过插件目录、或安装失败残留都会踩到。
3. **清理失败仍撒谎**：`_purge_plugin_local_data` 的异常全部被 try/except 吞成日志（`system.py:772-775,803-805,808-818`），
   回执在 `data_kept` 分支无条件改写成「代码与数据均已删除」（`system.py:864-868`），不检查 `data_cleanup["error"]` /
   `cloud` 是否是 `deleted`。
4. **设备级目录删除的账号语义**：`roots` 无条件加 `config.device_storage_dir` 并 rmtree `<device>/plugins/<id>`
   （`system.py:822-838`）。设备级 `data/` 是「未登录/旧版本」写的共享目录，P2-21 的迁移是**谁先访问归谁**；
   在这里删除会连带删掉其它账号尚未迁移的遗留数据（设计上说「别的账号的数据归他们自己」，但设备级数据没有归属）。
**修法：** 未登录时拒绝卸载插件数据（提示先登录）或把待清理任务记到账号维度；数据清理不依赖 `external.uninstall`
成功（先清理数据再删代码，或 uninstall 失败也继续清理）；回执按真实结果拼 message；设备级目录删除前先按账号做
「迁移或备份」策略。

### P1-4 `api.data_dir` 上的懒迁移：插件缓存路径 / 文件句柄 / 多账号 / 并发

`data_store.migrate_device_plugin_data_dirs`（`backend/src/plugins/data_store.py:426-474`）唯一触发点是
`api.data_dir` 属性（`backend/src/plugins/api.py:151-176`）。问题：

1. **插件缓存 Path**：插件最常见的写法是 `register()` 里 `self.dir = api.data_dir`。启动预加载时未登录 → 拿到
   **设备级**路径并缓存；登录后宿主再也不会替它改绑定（迁移只在插件下一次访问属性时发生）。于是：
   - 插件继续往设备级写 → 用户级目录只有迁移那一刻的快照，**数据分叉**；
   - 若某次访问触发了迁移，插件缓存的（设备级）路径下的文件被 `shutil.move` 走 → 插件**读到自己目录里的数据消失**。
2. **多账号同设备**：设备级目录没有归属，**第一个登录后访问 data_dir 的账号**把数据「抢」走；后登录的账号看不到
   （且此后各账号数据物理隔离，行为不一致）。
3. **并发/文件句柄**：迁移没有锁（没走 `_WRITE_LOCK`），两个线程同时 `data_dir` → `dest.exists()` TOCTOU →
   第二次 `shutil.move` 抛 `FileNotFoundError`；插件在 `data_dir` 里放 SQLite/日志文件并持有句柄时，Windows 下
   `shutil.move` 抛 `PermissionError`、POSIX 下 rename 后旧句柄写进孤儿 inode（等于丢数据）。异常会从属性里直接冒泡，
   插件 API 500。
4. 迁移失败/跳过没有补偿：`skipped` 文件永久留在设备级目录，每次访问都重扫重试（P3-9）。
**修法：** 迁移改挂在 `switch_user()`/登录成功回调（一次性、可重入、加锁），而不是 `data_dir` 属性；`data_dir` 属性只读
当前账号路径；迁移期间禁止插件写入（或对目录做原子 rename 后再通知插件）；迁移结果写 `plugin_data_migration` 记录，
跳过/失败的文件在 UI 上可见。

### P1-5 `pull` 写本地完全绕过 50MB 配额

`data_store._set_record_locked` 有配额检查（`backend/src/plugins/data_store.py:203-211`），但
`data_sync._merge_remote`（`backend/src/plugins/data_sync.py:451-520`）直接 `db.add/row.payload=…`，从不检查
`MAX_PLUGIN_BYTES`。服务端没有单插件总量配额（见 P1-6），所以：
两台设备各写 ~40MB **不同**记录（各自本地合规）→ 两端都能 push → 合并后云端 ~80MB → 任意设备 pull 下来本地 ~80MB →
之后该插件**任何 `set_record` 都 413**（插件若不处理 `PLUGIN_DATA_TOO_LARGE`，功能直接全废），且没有自动清理/告警路径。
**证据（复现脚本 C，把上限缩到 200B 演示同一逻辑）：**

```text
C) pull 导入的数据绕过本地 50MB 配额：导入后插件再也写不进去
   pull: {'applied': 3, 'mode': 'seq', 'last_seq': 3}
   本地已用字节: 264  上限: 200
   → 之后任何 set_record 都失败: PLUGIN_DATA_TOO_LARGE 插件数据总量超过 0MB
```

**修法：** `_merge_remote` 走同一个配额入口（导入前 SUM + 新行体积判断；超限时跳过并落一条 `plugin_data_quota`
日志/UI 提示）；服务端加 per-(user,plugin) 总量上限（P1-6），从源头杜绝；`data_sync` 把跳过的行记进 pull 结果。

### P1-6 服务端：无插件总量配额、无单请求上限、seq 全局单行锁可被单客户端长时间占住

- `SyncPushRequest.tables`（`app/schemas/sync.py:41-46`）对**表数量/总行数**没有任何上限；`_validate_push`
  （`app/services/sync_service.py:179-208`）只限单表 500 行、单行 64KB。一个已登录账号可以构造一个
  `tables={"plugin:x:n1":[500 行 × 64KB], ... 几千个表}` 的请求 → 一次请求写数百 MB、并且 `_reserve_seqs` 会为它
  **预留几百万 seq**、**持有全局 `sync_sequences` 那一行的锁直到整个请求提交**（`app/services/sync_service.py:304-307,412-432`）。
  期间**所有用户的所有插件 push 全部阻塞**（锁在 `_reserve_seqs`，不是按用户）。
- 服务端对插件数据没有任何**单插件/单用户总量**上限（只看单行 64KB），存储可被无限放大（也放大 P1-5 的本地超限）。
- 契约 §4 的 `PLUGIN_DATA_RATE_LIMITED`（10 次/分钟/插件）没有实现。
**修法：** 请求级 cap（表数 ≤ K、总行数 ≤ 200，和客户端 BATCH_LIMIT 对齐）；服务端 per-(user,plugin) 总量配额；
限流；序列分配改「短事务预分配 + 未使用号段回收/跳号容忍」，或按 `(user_id)` 分序列行降低锁竞争。

> 注：另有一个「删除事件被 `skipped` 当成功丢弃」的入口在 `backend/src/plugins/data_sync.py:203-225`，已并入 P0-1(B)，
> 不重复计数。

---

## 5. P2 详情（择要，全部给了位置和修法方向）

**P2-1 30 天墓碑双端物理清理 vs 长期离线设备 → 复活。**
服务端按 `deleted_at < now-30d` 物理删（`app/services/sync_service.py:434-464`）；客户端按本地 `updated_at` 删
（`backend/src/plugins/data_store.py:381-399`）。设备 B 离线 >30 天期间 A 删了记录：B 回来 pull 不到墓碑，本地仍是活数据；
B 的任何一次 push（甚至只是 outbox 里的旧 upsert 重试）在服务端**找不到墓碑行 → 直接插入新快照**（`sync_service.py:353-365`），
于是 A/新设备也会拉回来。契约 §2 接受「30 天」，但**没有任何文档说明复活语义**，也没有缓解手段。
修法：物理删墓碑时保留一条极小的「墓碑标记/水位」（或按插件保留 `tombstone_watermark`），push 遇到标记丢弃旧 upsert。

**P2-2 pull 逐行吞异常 + 游标照常前进：坏行永久静默丢。**
`_apply_remote_batch`（`data_sync.py:412-448`）对单行 `except Exception: continue`，可这些被跳过的行包括
「超 64KB」「payload 非 dict」「record_id 非法」（`:431-432,486-496`）。跳过之后本批 `db.commit()` 并把
`last_pull_seq` 推进到本批末尾（`:312-332`）→ **该行以后永远不会再拉**。契约要求的是「逐行隔离」（隔离=不影响其它行，
但要有 invalid 回执/重试），不是静默丢弃。
修法：把被跳过行写入 `plugin_pull_invalid` 表并暴露到 UI/日志；或对「可恢复错误」不推进游标（重试有限次后进 dead-letter）。

**P2-3 服务端 push 整批校验，一行非法毒住整条队列。**
`_validate_push` 在写库前对整批抛 `SyncError(422)`（`:179-208`）；客户端 `data_sync.push` 把任何 HTTP 异常当网络失败
退避重试（`:189-199,241-248`），`attempts` 无上限、无 dead-letter。**一行非法数据会毒住整条插件队列**；另外，
还没支持 `plugin:*` 表的更老服务端对插件 push 同样 422 → 客户端升级早于服务端时每 300s 重试到天荒地老
（outbox 按 `created_at` 排序，毒行永远是第一个）。契约 §3.1 的回执里本来就有 `invalid` 列表，服务端没实现。
修法：服务端按契约返回 `invalid` 并在写库前只拒绝坏行；客户端把 4xx（非 408/429）标为永久失败、单独存 dead-letter
（业务同步 `services/sync.py` 已有类似分类，插件同步抄漏了）。

**P2-4 服务端序列重置/DB 恢复到旧备份 → 客户端游标超前，永久漏拉。**
`_reserve_seqs` 从 `sync_sequences.value` 单调分配（`:412-432`）。恢复旧库/手工 reset 会让 value 回退，新行 seq 低于
客户端 `last_pull_seq`，`seq > since` 永远拿不到。修法：给序列加 epoch，pull 响应带 `seq_epoch`，客户端不匹配时重置
`last_pull_seq=0` 做一次全量重拉。

**P2-5 push 不排空 + 续推失效（P1-2）的叠加后果。**
`sync_now` 一次只 `push` 一轮（`data_sync.py:570`），`push` 内部最多 `max_batches=10` 批 = 2000 行；续推又是死的 →
>2000 行只能等 5 分钟轮询（`main.py:290-311` 每轮再 2000 行）。修法：修 P1-2；`sync_now` 在 `pending>0` 且
`pushed>0` 时循环 drain 到空或到达上限。

**P2-6 seq→时间模式降级时全量重拉。**
客户端 seq 模式从不更新 `SyncState.last_pull_at`（`data_sync.py:312-332`）；服务端回滚/混合集群落到时间分支时
（`:333-345`）会带着很旧（或 None）的 since 全量拉所有插件行，逐行 LWW 重写（rev 膨胀 + 流量）。修法：seq 模式也顺手
把 `server_time` 落 `last_pull_at`（服务端 `_pull_plugins_by_seq` 已经返回了 `server_time`，见 `sync_service.py:594`）。

**P2-7 回填命中旧墓碑，docstring 错误。**
`_backfill_size_bytes` 的过滤是 `size_bytes==0 AND payload!=''`（`data_store.py:111-127`）；升级前写入的墓碑
（`deleted=1` 且 payload 保留）会被回填，和 docstring 第 103 行「墓碑 payload 已被归零，不会命中」不符。对配额无影响
（SUM 只算 `deleted==0`），但首次写大插件会同步执行整插件 UPDATE（含墓碑 payload 大小计算），可能卡住一次写入。
修法：过滤加 `deleted==0`，或先把旧墓碑 payload 归零再回填。

**P2-8 `_seq_state_ready` 进程级全局 vs 按账号分库。**
`data_sync.py:57-58,100-114`：`_seq_state_ready` 不区分 DB/账号；若某账号库首次 `create` 失败，标志仍置 True，
之后每次 pull 都在 `db.get` 上炸。当前 `switch_user()` 会 `_init_engine` 建表，正常流程不会缺表，但这是脆弱的隐式依赖。
修法：去掉 create 兜底（靠 `init_db` 保证），或按 engine 缓存就绪状态。

**P2-9 服务端墓碑保留 payload 30 天。**
`sync_service.py:365` 无条件 `snapshot.payload = row.payload or {}`，即使 `row.deleted=True`；客户端已归零，服务端没有。
浪费存储/带宽，且 pull 回传墓碑 payload 被客户端丢弃。修法：`snapshot.payload = {} if row.deleted else (row.payload or {})`。

**P2-10 卸载后 pull 重建本地数据。**
`pull`/`_merge_remote` 不检查插件是否已安装（`data_sync.py:412-520`）；卸载与 5 分钟轮询的 pull 竞态时，会把服务端
还没删干净的记录写回本地（outbox 删事件已发完，之后没有本地墓碑再触发删除；只有下一次 pull 拿到墓碑才会再删）。
修法：pull 跳过未安装插件的表（读注册表），或卸载后写「该插件已卸载」的 tombstone watermark。

**P2-11 `_check_plugin_id` 与安装白名单不一致。**
`external.py:70` 允许 `-x`/`_x` 形态的插件 id，`data_store.py:41` 要求首字符 `[a-z0-9]`；这类插件的 `api.data.set/delete`
（以及 `purge_plugin`/`migrate`）会抛 `PLUGIN_DATA_INVALID`，但 pull 又能把数据写进来（`data_sync` 的正则更宽）。
修法：三处正则统一（建议以安装白名单为准，在 data_store 放宽/兜底）。

**P2-12 服务端在 pull 读路径里 `await db.commit()` 做清理。**
`_maybe_purge_plugin_tombstones`（`sync_service.py:434-464`）在 `_pull_plugins_by_seq` 末尾调用（`:592`），内部
`await db.commit()`。副作用：① 对只读 GET 请求产生写提交，若调用方（现无）在会话里有未提交变更会被一起提交；
② 多 worker 时「进程内每小时」节流失效，实际是 worker 数 × 每小时；③ 失败被吞且 1 小时不重试。
修法：改后台任务或「先读后清」独立会话；多 worker 用 DB 侧 advisory lock/时间戳节流。

**P2-13 迁移给业务行也编号。**
`20261207_client_snapshots_seq.py:60-75` 的 `WHERE seq IS NULL` 没有 `table_name LIKE 'plugin:%'`，把全表（含业务
快照）都 UPDATE 一遍；业务行 seq 永远不用。修法：加表名过滤（也直接缓解 P1-1 的写放大）。

**P2-14 测试固化了错误行为。**
`test_uninstall_without_data_is_noop`（`tests/test_plugin_uninstall_cleanup.py:124-136`）断言本地无数据时**不该**调云端
删除——与设计 §12.6「调用云端接口删除该插件的 plugin_data」直接矛盾。修 P0-1 前必须先改这条测试。

---

## 6. P3 详情（一行一条，均已核对位置）

- `_maybe_purge_tombstones` 失败后仍然写节流时钟（`data_store.py:402-417`）→ 一次磁盘错误 1 小时内不再尝试。
- 墓碑清理只挂在写/拉路径：只读账号的墓碑永不清理（`:237,321,348`）。
- `get_record`/`list_records` 不校验 plugin_id（`data_store.py:241-293`），与 set/delete 口径不一致。
- `system.py:782` 用 `data_store.PluginDataOutbox` 取模型，依赖 data_store 的 import 顺序。
- `PluginDataSyncState.last_pull_at`（`models/plugin.py:101`）死字段，时间游标实际在业务 `SyncState`。
- `sync_now` 对「has_more 但 next_seq 不前进」没有退避（`data_sync.py:320-325,573-582`）：服务端异常时连打最多 100 次 pull。
- `delete_plugin` 不 strip `plugin_id`（`system.py:843-890`）：URL 尾部空格会让 uninstall 成功、清理 id 不匹配。
- 迁移 `CREATE INDEX IF NOT EXISTS` 与模型索引一致性无校验（`20261207_client_snapshots_seq.py:83-86`）。
- `migrate_device_plugin_data_dirs` 每次 data_dir 访问都执行并可能重复打 info 日志（`data_store.py:426-474`、`api.py:175`）。
- `test_plugin_size_write_cost_does_not_grow_with_rows` 用裸 sqlite3 设置 WAL，污染同进程别的测试；性能断言依赖机器（`tests/test_plugin_data_store.py:232-297`）。
- 契约 §4 `PLUGIN_DATA_RATE_LIMITED` 未实现（zhixu 插件 push 无插件维度限流）。
- `data_store.clear_plugin`/`purge_tombstones` 未做 plugin_id 校验，内部依赖调用方，口径不统一（`data_store.py:325-354,381-399`）。

---

## 7. 已排除 / 误报（明确不是问题，或不足以算 bug）

1. **「seq 分配顺序 == 提交顺序」本身成立（在 `push` 路径内）。**
   `_reserve_seqs` 用 `INSERT ... ON CONFLICT DO UPDATE value=value+count RETURNING`（`sync_service.py:422-432`）拿
   `sync_sequences` 行锁，锁持有到 `await db.commit()`（`:393-394`），且插件行 seq 只在同一事务内赋值（`:371-388`）。
   后一个事务必须等前一个提交才能拿到锁 ⇒ 任何已提交行的 seq 都小于后续事务的 seq ⇒ `seq > since` 不会跳过
   「先分配后提交」的行。**我没找到该机制本身的反例**；问题出在迁移/发布窗口和外部写入（P0-2），不是锁设计。
2. **「先 apply 后写游标」的顺序是 at-least-once，不会漏行。**
   `_apply_remote_batch` 先 commit（`data_sync.py:447`），再 set/commit `last_pull_seq`（`:325-329`）。中间崩溃只会重放，
   LWW 幂等；反过来才可能漏。
3. **`_plugin_size` 里 `db.expire_all()` 不会丢未提交修改。**
   调用点在 `_set_record_locked` 修改 `row` 之前（`data_store.py:198-211`），且 `_PluginDataAPI` 每次新开 Session，
   调用时没有 pending 变更。
4. **size_bytes 不会为负/漂移。**
   任何活行写入都设 `size_bytes`（`data_store.py:219,228`、`data_sync.py:505,515`）；墓碑/清空归零（`:316-317,339-340`）；
   SUM 只算 `deleted==0`。只要所有写入口都过这两处（已 grep 确认没有第三处创建 `PluginData`），不会负。
   覆盖写先减旧值的逻辑也正确（`expire_all` 后 `row.size_bytes` 是回填后的新值）。
5. **老客户端（无 since_seq）+ 新服务端仍然可用。**
   `since_seq is None` → 走时间游标分支（`sync_service.py:519-520`），语义与升级前一致；`plugin:*` 表仍在白名单。
6. **新客户端 + 老服务端有回退。**
   老服务端忽略未知 query 参数 `since_seq`、响应无 `next_seq` → 客户端走时间游标（`data_sync.py:333-345`）；测试覆盖。
7. **业务表同步没被 seq 改动影响。**
   只有 `is_plugin_table()` 的 push 才预留/分配 seq（`sync_service.py:304-307`）；seq pull 分支只在
   `since_seq is not None and _is_plugin_only_request(table_list)` 时进入（`:519`）；业务表继续 `server_ts` 时间游标
   （测试 `test_business_tables_keep_time_cursor`）。
8. **迁移回填不会与「已有 seq 的已编号行」重复。**
   `WHERE seq IS NULL` + 从 `MAX(seq)` 之后编号，重复执行安全。**只有与并发新写入组合才撞号**（P0-2 模式 B）。
9. **`_enqueue` 合并刷新 `created_at`（上一轮 P0-3）已修好，时间戳语义正确。**
   `data_store.py:519-524`；push 用 `outbox.created_at` 当 LWW `updated_at`（`data_sync.py:180`）。
10. **push 在途改写保护正确。**
    快照比较 `(created_at, payload, op)`（`data_sync.py:187,210-224`），在途新版本不会被旧回执删。
11. **`_load_local_rows` 分块不会撞 SQLite 变量上限。**
    100 行 × 3 条件 = 300 变量 < 默认 999。
12. **服务端幂等（idempotent retry）不会误判：** 要求 `device_id` 相同 + `base_rev` 相同 + `client_ts` 微秒级相同（`:318-331`），
    三个都撞的概率可忽略；且幂等分支不写 seq，不会制造额外游标跳动。
13. **`schema_version` 截断 40 / `base_rev` clamp int32 是合理的**（`:376-386`），避免整批 422。
14. **alembic 链没有分叉：** `20261207_client_snapshots_seq` 的 down_revision 是 `20261207_plugin_sync_table_name`，
    而后者接 `20261203_llm_gateway`，链是线性的；`alembic upgrade head` 不会因多 head 失败。
15. **`migrate_device_plugin_data_dirs` 的目标优先（不覆盖）语义本身没丢数据**：跳过文件留在源目录，没有覆盖。
    问题在「懒触发 + 无锁 + 缓存路径」（P1-4），不是「覆盖」。
16. **客户端 `_seq_state` 正常流程不会缺表**：`switch_user` → `_init_engine` → `create_all` 已建表；
    全局标志的问题只在异常路径（P2-8）。

---

## 8. 测试盲区（对照本轮声称的修复项）

本轮新增/修改的测试（客户端 48 个、zhixu 9+7 个）覆盖的是 **happy path**，下面这些**一条都没有**：

| 声称修复 | 无测试的场景 |
|---|---|
| 「删除语义」 | 卸载时服务端 `skipped_ids`/`written` 冲突 → 删除事件是否保留（P0-1B） |
| 同上 | 本地无数据但云端有数据 → 是否调用云端 delete-all（P0-1A；现有测试反而断言「不该调」） |
| 同上 | 未登录/已登出时卸载；插件目录缺失时卸载（P1-3） |
| 同上 | 30 天墓碑清理后，离线 >30 天的设备回推（P2-1） |
| 「seq 正确性」 | 迁移后旧 pod 写入的 NULL seq 行是否可见（P0-2A） |
| 同上 | 迁移与在线写入并发时 seq 是否唯一（P0-2B，PG 测试也没有） |
| 同上 | 事务回滚/409 之后 seq 是否复用/跳号；并发 push 的提交顺序（PG 测试缺） |
| 同上 | 服务端序列重置/DB 恢复后客户端游标检测（P2-4） |
| 同上 | `since` 与 `since_seq` 同时出现的行为（老时间游标状态 + 新服务端） |
| 同上 | `next_seq` 不前进但 `has_more=true` 的分支（`data_sync.py:320-325`） |
| 同上 | `last_pull_seq` 写库失败/崩溃后的重放（至少进程级模拟） |
| 「push 续推」 | `_run_scheduled_push` 在 Timer 回调里是否真的排下一轮（P1-2，现有测试只测 `push` 本身） |
| 「离线重试」 | 4xx（含老服务端 422）不应无限退避/毒住队列（P2-3） |
| 「配额」 | pull 导入绕过配额、超限后的恢复路径（P1-5） |
| 「配额」 | 老库含**旧墓碑**时的回填（P2-7） |
| 「迁移」 | data_dir 迁移的多账号、插件缓存 Path、并发访问、文件被打开（P1-4） |
| 「迁移」 | 大表迁移的锁/时长（P1-1；至少给个 `EXPLAIN`/行数量级说明） |
| 「兼容」 | 老客户端（无 since_seq）从**新服务端**拉 plugin 表的时间游标路径（PG 测试只测业务表） |
| 「卸载」 | 卸载与 5 分钟轮询 pull/push 的竞态（P2-10） |

另外两个测试自身的问题：`test_uninstall_without_data_is_noop` 固化错误行为（P2-14）；
`test_plugin_size_write_cost_does_not_grow_with_rows` 直接对共享 SQLite 文件改 WAL，有跨用例副作用（P3-10）。

---

## 9. 兼容矩阵（本轮实际行为）

| 组合 | 插件 pull | 插件 push | 结论 |
|---|---|---|---|
| 新客户端 + 新服务端 | seq 游标 ✅ | 带 schema_version/base_rev、幂等 ✅ | 主路径成立，但注意 P0-2 的迁移窗口 |
| 新客户端 + 老服务端（无 seq） | 回退时间游标（60s slack）✅ | `/sync/push` 认 `plugin:*` 才通；更老的服务端会 422 无限重试（P2-3） | 可用但 push 无自愈 |
| 老客户端 + 新服务端 | 时间游标（`since`）✅ 语义不变 | 不传新字段 → 服务端按 None 存 ✅ | 成立 |
| 混合集群（部分 pod 新/旧） | 每次请求可能切模式；seq 模式不更新 `last_pull_at` → 降级时全量重拉（P2-6） | 旧 pod 写 NULL seq → P0-2A | **不成立，必须避免混合窗口** |
| 业务表同步 | 时间游标不变 ✅ | 不预留 seq、不加锁 ✅ | 成立（但 P1-1 迁移期间整体不可写） |

---

## 10. 复现脚本

以下脚本只写临时目录（`%TEMP%`），不碰仓库 `data/`、`storage/`（本次审计实际执行版本）。核心片段：

```python
import os, pathlib, sys, tempfile, time
tmp = pathlib.Path(tempfile.mkdtemp(prefix="zhishi-p1-repro-"))
(tmp / "config.yml").write_text(
    "database_url: sqlite:///" + (tmp / "t.db").as_posix() + "\n"
    "storage_dir: " + (tmp / "storage").as_posix() + "\n"
    "image_base_dir: " + (tmp / "images").as_posix() + "\nmax_concurrency: 1\n",
    encoding="utf-8")
os.environ["ZHISHI_CONFIG"] = str(tmp / "config.yml")
sys.path.insert(0, r"D:\development\projects\zhishi\backend")

from datetime import datetime, timezone
from src.core.database import SessionLocal, init_db
init_db()
from src.plugins import data_store, data_sync
from src.models.plugin import PluginData, PluginDataOutbox
now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")

# A) 续推失效：Timer 回调里 schedule_push 被 is_alive() 拦住
calls = []
class Dummy:
    def close(self): pass
data_sync.SessionLocal = lambda: Dummy()
data_sync.push = lambda db: (calls.append(1) or {"ok": True, "pending": 5})
data_sync.schedule_push(0.02); time.sleep(0.6)
print("A) push 调用次数（>=3 才算续推生效）:", len(calls))   # 实际输出 1

# B) 卸载时 delete 被服务端判冲突 → 删除事件被丢
import importlib; importlib.reload(data_sync)
db = SessionLocal(); data_store._schedule_push = lambda: None
data_store.set_record(db, "demo", "words", "a", {"v": 1})
data_sync.device_id = lambda: "dev-a"
data_sync._access_token = lambda _db: "token"
data_sync._post = lambda p, t, b: {"accepted": 0, "written": {},
                                   "skipped_ids": {"plugin:demo:words": ["a"]}}
from src.api.system import _purge_plugin_local_data
print("B)", _purge_plugin_local_data("demo"))
print("B) 剩余 delete 事件:", db.query(PluginDataOutbox).filter_by(plugin_id="demo").count())  # 0
db.close()

# C) pull 绕过本地配额
db = SessionLocal()
data_store.MAX_PLUGIN_BYTES = 200
data_sync._access_token = lambda _db: "token"
data_sync._get = lambda *a, **k: {"next_seq": 3, "has_more": False, "server_time": now,
    "tables": {"plugin:demo:words": [
        {"id": f"r{i}", "updated_at": now, "payload": {"t": "x" * 80}} for i in range(3)]}}
data_sync.pull(db)
print("C) 已用:", data_store._plugin_size(db, "demo"), "上限:", data_store.MAX_PLUGIN_BYTES)  # 264 > 200
try:
    data_store.set_record(db, "demo", "words", "new", {"x": 1})
except Exception as exc:
    print("C) 之后写入:", getattr(exc, "code", type(exc).__name__))  # PLUGIN_DATA_TOO_LARGE
db.close()
```

实际运行输出（摘）：

```text
A) push 被调用次数 (期望 >=3 才算续推生效): 1
B) stats: {'records_tombstoned': 1, 'records_purged': 1, 'outbox_purged': 0,
           'cloud': 'deleted', 'dirs_removed': []}
B) 剩余 delete 事件数: 0
C) 本地已用字节: 264  上限: 200 → 之后任何 set_record 都失败: PLUGIN_DATA_TOO_LARGE
```

（P0-1A 的「本地无数据/云端有数据」不需要脚本：代码路径 `system.py:791-805` 的 `if stats["records_tombstoned"] or
pending_outbox` 不成立时直接跳过 push，stats 返回 `cloud: "no_data"`。）

---

## 11. 交付结论与必修顺序

**结论：不能交付。**

本轮把「配额」「墓碑」「seq 游标」「卸载删数据」四个点都写进了注释/提交信息，但：
- **卸载删数据**：云端 delete-all 没做，冲突时删除事件还会被丢，回执却撒谎 → P0-1；
- **seq 不漏行**：迁移在真实发布流程里会再造一次静默漏行（NULL / 撞号），且服务端 PG 测试在本机跑不了 → P0-2；
- **push 续推**：声称修好的那行代码在 Timer 回调里是死代码 → P1-2；
- **配额**：本地写路径的配额变干净了，但同步导入路径完全绕过它 → P1-5。

**必须修（按顺序）：**
1. **P0-1**：实现 zhixu `DELETE /me/plugins/{id}/data`（契约 §3.3）+ 客户端卸载无论本地有没有数据都调它；在落地前，
   delete 事件的 `skipped` 绝不能当 ack，回执不能写「已删除」。同时删掉/改写 `test_uninstall_without_data_is_noop`。
2. **P0-2 + P1-1**：迁移改成「只编号 plugin 行 + 分批 + 索引 CONCURRENTLY + 明确维护窗口/停写顺序」，并在发布后补一次
   NULL seq 的幂等回填；给序列加 epoch（顺带修 P2-4）。
3. **P1-2**：`_run_scheduled_push` 回调入口置 `_timer=None`（或直接复用业务同步的 `_run_debounced_push` 写法），
   `pending>0 && pushed>0` 才续排。
4. **P1-3**：卸载数据清理不依赖 `external.uninstall` 成功；未登录时拒绝/排队；回执按真实 cloud 状态写。
5. **P1-5 / P1-6**：pull 导入走配额入口；服务端加 per-(user,plugin) 总量 + 单请求行数/表数上限 + 限流。
6. 然后才是 **P1-4**（data_dir 迁移挂到登录回调、加锁、处理缓存路径）和 P2 清单。

**可以后置但要在发布说明里写死的风险：** 30 天墓碑与离线设备（P2-1）、seq 重置（P2-4）、混合集群降级（P2-6）、
服务端墓碑 payload（P2-9）。其中 P2-1 建议至少在 README/契约里写明「离线超过 30 天的设备可能把已删数据带回来」，
否则出问题时会变成「删了又回来」的用户投诉。

---

## 12. 修复状态（第二轮修复，2026-12-07）

> 状态：✅ 已修+有测试 / 🟡 部分修（说明原因）/ ❌ 本轮未修（原因+后续建议）。
> 测试：客户端 `pytest backend/tests -q -p no:cacheprovider` → **495 passed**；
> zhixu 不依赖 DB 单测 `test/test_plugin_sync_seq.py --noconftest` → **13 passed**，
> `python -m compileall app alembic/versions` 通过；PG 用例 `test/test_plugin_sync_pg.py`
> 本机无 `TEST_DATABASE_URL` 未执行（远程命令见 §12.1）。

| 编号 | 状态 | 修复内容 | 测试 |
|---|---|---|---|
| **P0-1** | ✅ | zhixu 新增 `DELETE /api/v1/me/plugins/{plugin_id}/data`（service `delete_plugin_data`：按 user+plugin 全删、写墓碑、分配新 seq、payload 归零、幂等）；客户端 `data_sync.delete_plugin_data_remote` + 卸载时已登录先调云端；未登录/失败 → `cloud="pending"`+本地清理+账号级待删队列+设备级标记，登录后 `sync_now` 重试；`push` 对 skipped：upsert 删 outbox、**delete 保留并刷新 `created_at` 强制删除**；删掉旧的错误测试并补「云端有本机未知数据也能删」「delete skip 重试」用例 | `test_plugin_uninstall_cleanup.py`（10）、`test_plugin_data_sync.py`（skip/重试）、PG `test_delete_plugin_data_*` |
| **P0-2** | ✅ | 服务端 seq pull 先**自愈 `seq IS NULL`** 的插件行（按 server_ts 补号，`floor=since_seq`，补完 commit 再查询）；新迁移 `20261207_plugin_seq_selfheal`：只编号 `plugin:%` 行、按用户分批 1 万/批、`GREATEST` 保证分配器只增不减、并发索引 `autocommit_block`；旧迁移只留建表/加列（避免全表编号） | PG `test_pull_self_heals_null_seq_rows`、迁移源码单测 |
| **P1-1** | ✅ | 迁移拆成「加列（元数据）」+「分批回填/自愈迁移」；索引 `CREATE INDEX CONCURRENTLY`；文档不再写「可在线执行」，改为§12.1 的发布顺序建议 | 迁移源码断言 |
| **P1-2** | ✅ | `_run_scheduled_push` 入口 `_timer=None` 再 push；`pending>0 && pushed>0` 才续排；`sync_now` 循环 drain（上限 50 轮） | `test_run_scheduled_push_*`、`test_sync_now_*` |
| **P1-3** | ✅ | 清理先于删代码（uninstall 404 也继续清数据并幂等成功）；未登录清**所有**本机账号库+匿名库+用户 storage/设备目录；未登录/失败登记设备级标记+账号级待删队列，各账号登录后补删云端；清理异常进 `errors`，回执按真实 `cloud` 生成，不写「均已删除」 | `test_plugin_uninstall_cleanup.py`（未登录/404/异常/pending） |
| **P1-4** | 🟡 | `migrate_device_plugin_data_dirs`：单文件 `shutil.move` 失败只记 errors 不冒泡、加进程内锁、并发幂等、测试覆盖；**触发点仍在 `api.data_dir`**（api.py 属 P3 文件，未改），「插件不得缓存 Path」已写入§12.2 发布说明 | `test_migrate_device_plugin_data_dirs_*`（错误/并发） |
| **P1-5** | ✅ | pull 导入走 50MB 配额（按插件累计、覆盖写先减旧体积），超限行跳过+日志，`pull.skipped_quota` 计数 | `test_pull_skips_rows_over_plugin_quota` 等 |
| **P1-6** | ✅ | 服务端单请求表数 ≤500、总行数 ≤2000；per-plugin 64MB / per-user 512MB 配额（413）；seq 分配器改**按用户**一行（`plugin:<user_id>`），不再全局单行锁 | `test_push_request_caps`、PG `test_push_uses_per_user_sequence_row`、`test_plugin_quota_rejected` |
| P2-1 | 🟡 | 30 天墓碑双端物理清理 + 离线 >30 天设备可能复活已删数据：只写进§12.2 发布说明，未实现 tombstone watermark（需要新表/协议，后续单独立项） | — |
| P2-2 | ❌ | pull 被跳过行仍只记日志（配额行有 `skipped_quota` 计数，其它坏行无 invalid 回执/重试）；建议后续加 `plugin_pull_invalid` 表 | — |
| P2-3 | 🟡 | 客户端 outbox 增加重试上限 `MAX_OUTBOX_ATTEMPTS=12` + 死信（保留行、停止自动重试、新写入重置）；4xx 分级隔离未做 | `test_outbox_attempts_cap_*` |
| P2-4 | ❌ | seq epoch/reset 检测未实现；发布说明要求「恢复旧库时不要把 `sync_sequences` 回退/或清客户端 `plugin_data_sync_state`」 | — |
| P2-5 | ✅ | `sync_now` push drain 到空/无进展（修 P1-2 的叠加问题） | `test_run_scheduled_push_*` |
| P2-6 | ❌ | seq→时间模式降级的全量重拉未优化（不影响正确性，仅流量） | — |
| P2-7 | ✅ | `_backfill_size_bytes` 过滤 `deleted==0`，老墓碑不回填 | `test_backfill_ignores_legacy_tombstones` |
| P2-8 | 🟡 | `_seq_state_ready` 仍为进程级标志；正常 `switch_user` 建表路径下安全，异常路径未改（低风险） | — |
| P2-9 | ✅ | 服务端墓碑 payload 归零（push 删除、delete-all 都写 `{}`） | PG `test_delete_plugin_data_all_rows` |
| P2-10 | 🟡 | 未装插件时 pull 仍可能重建数据；已用「登录先补删云端 → pull 拿到墓碑」缓解，未做 registry 过滤/watermark | — |
| P2-11 | ✅ | `data_store` 插件 id 正则统一为安装白名单 `^[a-z0-9_-]{1,64}$`（`_x`/`-x` 可写） | `test_plugin_id_matches_install_whitelist` |
| P2-12 | 🟡 | pull 读路径仍可能 `commit`（seq 自愈必须落库；已限定只在该用户有 NULL 行时触发） | — |
| P2-13 | ✅ | 迁移只编号 `plugin:%` 行 | 迁移源码断言 |
| P2-14 | ✅ | `test_uninstall_without_data_is_noop` 已删除，改为「云端未知数据也要删」正向用例 | `test_logged_in_cloud_has_data_unknown_locally_still_deleted` |
| P3 | 🟡 | 顺手修：插件 id 可带首字符 `_`/`-`、`delete_plugin` strip id、`clear_plugin` 校验 id、`system.py` 直接 import `PluginDataOutbox`；其余 P3（惰性清理失败重试、只读用户清理、rate limit 等）未做 | — |

### 12.1 部署（zhixu 测试服）

**改动/新增文件（scp，路径相对 `zhixu-backend/`）：**

```bash
scp app/models/sync.py                 ubuntu@HOST:/home/ubuntu/zhixu-test/app/models/
scp app/schemas/sync.py                ubuntu@HOST:/home/ubuntu/zhixu-test/app/schemas/
scp app/services/sync_service.py       ubuntu@HOST:/home/ubuntu/zhixu-test/app/services/
scp app/api/v1/sync.py                 ubuntu@HOST:/home/ubuntu/zhixu-test/app/api/v1/
scp app/api/v1/plugins_data.py         ubuntu@HOST:/home/ubuntu/zhixu-test/app/api/v1/
scp app/api/v1/router.py               ubuntu@HOST:/home/ubuntu/zhixu-test/app/api/v1/
scp alembic/versions/20261207_client_snapshots_seq.py   ubuntu@HOST:/home/ubuntu/zhixu-test/alembic/versions/
scp alembic/versions/20261207_plugin_seq_selfheal.py    ubuntu@HOST:/home/ubuntu/zhixu-test/alembic/versions/
scp test/test_plugin_sync_seq.py test/test_plugin_sync_pg.py ubuntu@HOST:/home/ubuntu/zhixu-test/test/
```

**执行 / 验证：**

```bash
cd /home/ubuntu/zhixu-test
.venv/bin/alembic upgrade head          # head = 20261207_plugin_seq_selfheal
.venv/bin/alembic current
sudo systemctl restart zhixu-test

# 需要独立 *test* 库的 TEST_DATABASE_URL（pgutil 会建随机 schema）
TEST_DATABASE_URL='postgresql+asyncpg://<user>:<pwd>@<host>:5432/<test_db>' \
  .venv/bin/pytest test/test_plugin_sync_seq.py test/test_plugin_sync_pg.py test/test_sync_core.py -q

# 冒烟（登录 token 后）
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" https://HOST/api/v1/me/plugins/demo/data
# 期望 {"deleted": N}，重复调用 {"deleted": 0}
curl -s -H "Authorization: Bearer $TOKEN" "https://HOST/api/v1/sync/pull?tables=plugin:*&since_seq=0&limit=5"
```

**发布顺序（两种都安全，建议低峰）：**
1. 先 `alembic upgrade head`，再滚动发布新代码：迁移窗口内旧 pod 写入的行 `seq=NULL`，新代码 pull 会自愈补号，不漏行；
2. 或先发布新代码、再跑迁移：新代码按用户序列分配，迁移用 `GREATEST` 只增不减、不撞号。
   若测试服曾跑过旧版 `20261207_client_snapshots_seq`（全表编号/普通索引），直接 `upgrade head` 即可，
   旧迁移给业务表编的 seq 无害（业务表不走 seq 拉取）。

### 12.2 发布说明 / 运维注意（必须写进 release notes）

1. **30 天墓碑与离线设备（P2-1）**：服务端和客户端都在 30 天后物理删除墓碑。离线超过 30 天的设备不会
   知道这期间发生的删除，其旧数据再 push 会「复活」已删记录（契约 §2 接受的代价）。后续建议加
   `tombstone_watermark` 拒绝过期 upsert。
2. **seq 游标重置（P2-4）**：`sync_sequences` 只增不减由迁移/代码保证；若从旧备份恢复 DB，不得把
   `sync_sequences` 回退，否则客户端 `last_pull_seq` 超前会永久漏拉；恢复后如无法保证，需清空客户端
   `plugin_data_sync_state`（触发一次全量重拉）。升级后不要长期混跑新旧 pod（混合集群每次请求可能切模式）。
3. **卸载语义**：已登录 → 调 `DELETE /me/plugins/{id}/data` 真删云端；失败/未登录 → 回执 `cloud="pending"`，
   本地清理照常，云端删除由设备级标记 + 账号级队列在**各账号下次登录 `sync_now`** 时重试；多账号设备上
   其它账号会在各自登录后补删自己的云端数据。重装同一插件会清除待删标记。
4. **data_dir**：插件**不得缓存** `api.data_dir` 返回的 Path（登录前后路径不同），每次使用都要重新取；
   设备级旧目录迁移挂在 `api.data_dir` 访问上，搬移失败只记日志并保留源文件、下次访问重试。
5. **服务端配额**：单插件 64MB / 单账号 512MB / 单请求 2000 行/500 表；超限 push 返回 413（客户端会退避重试，
   需要插件/用户清理数据）。契约 §4 的 `PLUGIN_DATA_RATE_LIMITED` 仍未实现。
6. **迁移耗时**：`20261207_plugin_seq_selfheal` 只为 `plugin:%` 行回填并按用户分批（1 万/批），索引
   `CONCURRENTLY`；大表仍建议低峰执行并预留时间。

