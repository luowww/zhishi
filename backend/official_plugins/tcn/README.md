# 可信认知网络（`tcn`）核心插件

知拾 C 端「可信认知网络」后端核心能力，随客户端预装为 `official` 信任态、默认启用、不可卸载、只能暂停。
实现以 `docs/guides/TCN_COGNITIVE_BACKEND_HANDOFF.md` 与前端契约
`frontend/src/features/learning/cognitive/{api,types}.ts` 为准。

## 路由

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/plugins/tcn/summary` | 综合掌握度 / LVR / 学科汇总；`only_user_related`、`refresh` |
| GET | `/api/v1/plugins/tcn/gaps` | 薄弱点；`domain`（空串等同 None）、`limit`、`threshold` |
| GET | `/api/v1/plugins/tcn/vulnerabilities` | 脆弱点；字段归一为 `vulnerability_score` / `weak_prereqs` |
| GET | `/api/v1/plugins/tcn/lvr` | 先修违例；`lvr_level` 统一 none/low/medium/high |
| GET | `/api/v1/plugins/tcn/graph` | 单学科先修 DAG；`domain` 必填、`only_visited` |
| GET | `/api/v1/plugins/tcn/node` | 节点详情；`node_id` 一律 Query（支持含 `/` 的 ID） |
| GET | `/api/v1/plugins/tcn/sync-status` | 同步状态；可选 `session_id` |
| POST | `/api/v1/plugins/tcn/check` | 主动探活；附加 `covered_domains` |
| POST | `/api/v1/plugins/tcn/verify` | Tina 核验写回；仅 `evidence_type=tina_check` |
| GET | `/api/v1/plugins/tcn/footprint-graph` | 已接触节点子图（P2） |

## 数据与写入

- 图谱拓扑：随插件打包的 `assets/domains/*.json`（21 学科、1116 节点、先修边与跨学科边）；
- 用户数据：云端 KT 代理或（配置 `TCN_API_KEY` 时）直连 TCN；
- `user_hash` 从云端 `/api/v1/kt/summary` 响应读取，客户端不展示；
- 本地作答：订阅 `answer.graded`，后台队列做 tags → 节点匹配 → `POST /v1/user/predict`，
  幂等去重、按账号隔离缓存、停用即停；
- 读缓存按 `account_key` 隔离，TTL 10s，成功上报后清空。

## 环境变量（仅本地/部署环境读取，不入库、不进 git）

- `TCN_API_KEY`：TCN 服务密钥（配置后读写均直连 TCN；未配置时读取走云端 KT 代理）；
- `TCN_BASE_URL`：TCN Base URL，默认 `http://47.82.118.95:8001`。

## 权限与红线

- 权限：`events`（订阅判题事件）；不注册 C2 页面、不注入侧栏插件位；
- 未登录 → `401 AUTH_REQUIRED`；沙箱受限 → `403 SANDBOX_RESTRICTED`；
  `sync-status` / `check` 始终 `200` 并用 `mode` 表达状态；
- 任何响应/日志都不出现 `TCN_API_KEY`、`user_hash`、云端 URL、Token、traceback；
- 第三方包自声明 `tier: core` / `hide_from_market` 一律无效，只有官方预装来源生效。

## 测试

```bash
cd backend
../.venv/Scripts/python.exe -m pytest tests/test_tcn_*.py -q
```
