# 外部不可信插件进程隔离（E3 v1）

> 状态：**v1 已落地（2026-12）**。范围：`backend/src/plugins/sandbox/`、
> `registry.py` / `external.py` 的最小接线、`tests/test_plugin_sandbox.py`、
> `backend/tests_plugins/sandbox-demo/`。
>
> 一句话：**内置 / official / verified 插件仍在宿主进程内；explicit / allow_unsigned
> （不可信）插件的代码在独立 Python 子进程里执行，通过 JSON-lines RPC 与宿主通信。**
> 子进程崩溃/卡死（单次调用 >5s）只让该插件 `failed`，不影响宿主和其它插件。
>
> 但这不是 OS 级沙箱：**子进程与宿主同一 OS 用户、同一文件系统**，插件仍能读写
> 用户文件。v1 的安全承诺只有三条，见 §2，别按"完全隔离"理解。

---

## 1. 信任分层与加载方式

| 信任依据（`.trust.json` / 内置） | 加载位置 | 说明 |
|---|---|---|
| `builtin` | 宿主进程内 | 随主程序编译发布，等同官方 |
| `official` | 宿主进程内 | 服务端签发台账（`official_source=server` / `signed_by`），加载前校验目录树 |
| `verified` | 宿主进程内 | 安装时 sha256 校验通过；可信但非官方 |
| `explicit` | **子进程**（`python -I`） | 用户通过安装接口显式装的包（无 sha256 校验） |
| `allow_unsigned` | **子进程**（`python -I`） | `plugins.allow_unsigned: true` 时手写目录也加载 |

判定代码：`plugins/sandbox/__init__.py` 的 `SANDBOX_TRUST_BASES` /
`should_isolate()`；接在 `registry._load_external()` 第三阶段。

> `explicit` 是"用户点了安装、但没签名/哈希校验"的插件；它和 `verified` 的差别是
> **代码是否可被平台校验**，所以不能进宿主进程。`allow_unsigned` 同理。

**fail-closed**：沙箱起不来时（打包 exe 没有 Python 解释器、Android/Chaquopy、
`sys.executable` 不可用、runner 缺失）不可信插件直接 `state=failed`，
**绝不偷偷回退到宿主进程内执行**。错误原因写进 `status().errors` 和插件日志。

---

## 2. 安全边界（能 / 不能，如实写）

v1 **能保证**：

1. **代码不在宿主进程里跑**：插件模块由子进程 `import`，宿主的 `sys.modules`
   里没有插件模块；插件线程崩溃/`os._exit` 不会带走宿主。
2. **不 import 宿主业务模块、拿不到 Session/DB**：子进程不把宿主 `src` 加进 `sys.path`；
   `import src.core.database` / `src.core.config` / `src.plugins.registry` 一律
   `ModuleNotFoundError`。`api.data` / `api.state` / `api.data_dir` 必须经 RPC 回宿主、
   由宿主用当前账号执行。注意：子进程由 venv 的 Python 启动，venv `site-packages`
   中的第三方库在开发环境可能仍可 import；这**不是保证契约**（见 §7）。
3. **可硬中断**：单次调用 5s 超时 → 宿主杀子进程并标 `failed`；之前进程内插件
   "卡死线程杀不掉"的问题在这里有兜底。

v1 **不能保证**（重要，别谎报）：

| 风险 | 说明 |
|---|---|
| 同一 OS 用户 | 子进程与宿主同用户；插件能通过 `open()` 读写用户有权限的任何文件，包括 `storage/`、`plugin_data` 之外的业务文件 |
| 同一文件系统 | 能读 `data/zhishi.db`、`config.yml`、`.env`、其它插件目录；没有 FS 白名单/命名空间 |
| 环境变量 | 宿主只传最小 env（PATH/SYSTEMROOT/TEMP 等），但插件仍能读这些；不传宿主 token/配置 |
| 起自己的进程 / 网络 | 插件可 `subprocess` / `socket`；没有 seccomp / AppContainer / 网络策略 |
| 资源耗尽 | 没有 CPU/内存/文件句柄配额；恶意插件仍可 `sleep`/吃内存拖慢自身（宿主有 5s 调用超时，但进程级资源不设限） |
| 协议污染 | 插件 `print` 被重定向到 stderr；但若它直接写 `sys.__stdout__` 或 fd 1，仍可能写坏 JSON 协议（宿主会丢弃非协议行，最坏该插件自己 failed） |
| 数据面 | `api.data` 由宿主执行，插件拿不到 DB 连接；但插件可以把读到的数据外发（`network` 权限目前只是声明，未强制） |

**结论**：v1 是"进程隔离 + 宿主 API 面收窄 + 硬超时"，不是"安全沙箱"。
开放社区插件前还应做 OS 级沙箱（seccomp / AppContainer / 降权用户 / FS 与网络
白名单）以及 E1/E4 的权限与数据使用声明强制。

---

## 3. 架构

```
宿主进程
  registry._load_external()
    ├─ trust=builtin/official/verified → external.load_plugin()（原进程内路径，行为不变）
    └─ trust=explicit/allow_unsigned
         └─ sandbox.manager.start(plugin_id, plugin_dir, entry, config, permissions)
              └─ SandboxClient ── stdin/stdout JSON-lines ──> 子进程
                                                               python -I sandbox/runner.py
                                                                 --plugin-dir … --entry … --plugin-id …
                                                                  ├─ 注入 shim: plugin_sdk / src.core.errors
                                                                  ├─ import 插件 entry
                                                                  ├─ register(api=SandboxAPI)
                                                                  └─ 读宿主请求，调用 handler
```

- `sandbox/runner.py`：**自包含**（只 import 标准库），`-I` 保证 cwd / 用户 site /
  `PYTHONPATH` 都不在 `sys.path`；插件目录由 runner 自己加进 `sys.path`。
- `sandbox/client.py`：宿主侧客户端（启动/握手/请求、reader 线程、崩溃标记、注册元数据应用）。
- `sandbox/manager.py`：进程级单例表（起停/重启计数/status 快照），`registry` 只跟它打交道。
- 一个插件一个子进程；同 id 重载时先停旧进程再起新的。

---

## 4. RPC 协议（JSON-lines）

stdin/stdout 各一行一个 JSON 对象，UTF-8。**stdout 是协议通道**，插件 `print`
被 runner 重定向到 stderr（宿主收进插件日志）。

### 4.1 宿主 → 子进程（请求/响应，`id` 关联）

| method | params | 用途 |
|---|---|---|
| `init` | `{config, permissions, trust_basis, plugin_id, plugin_dir, entry}` | 加载插件 + `register()`，返回注册元数据快照 |
| `ping` | `{}` | 健康检查 |
| `route` | `{route, method, query, body}` | 调用插件 route handler（FastAPI proxy 转入） |
| `tool` | `{tool, args}` | 调用插件工具（Tina Tools proxy 转入） |
| `hook` | `{handler, event, payload}` | 调用 `api.on` 钩子（可返回改写后的 payload） |
| `event` | `{handler, payload}` | 业务事件 `api.on_event` handler（返回值丢弃） |
| `lifecycle` | `{handler, event, context}` | `on_install/on_enable/on_disable/on_uninstall` |
| `shutdown` | `{}` | 停子进程（先回包再退出） |

响应：`{"id": N, "ok": true, "result": …}` 或
`{"id": N, "ok": false, "error": {"message", "status_code", "code", "kind"}}`。

### 4.2 子进程 → 宿主（通知 / 反向请求）

| 方向 | 消息 | 用途 |
|---|---|---|
| 通知 | `{id: null, method: "log", params: {level, message}}` | `api.log` → 宿主插件日志环形缓冲 |
| 通知 | `{id: null, method: "register", params: {kind, item}}` | `register()` 返回后的**延迟注册**（页面/路由/钩子/扩展槽等） |
| 反向请求 | `{id: N, method: "data.get"/"data.set"/"data.list"/"data.delete", params}` | `api.data` → 宿主当前账号 DB |
| 反向请求 | `{id: N, method: "state.get"/"state.set"/"state.delete"}` | `api.state` → 宿主用户级 state.json |
| 反向请求 | `{id: N, method: "plugin.data_dir"}` | `api.data_dir` → 宿主返回真实目录（插件直接写文件；见边界 §2） |

反向请求由宿主 reader 线程执行后回包；子进程主线程在 handler 里等回包时，
遇到宿主并发请求会就地处理（单进程内是"单线程交互"模型）。

### 4.3 超时与错误语义

| 场景 | 宿主行为 |
|---|---|
| `init` > `REGISTER_TIMEOUT`（10s） | 杀子进程，插件 `failed`（等价进程内加载失败） |
| 任意调用 > `CALL_TIMEOUT`（5s） | 杀子进程，插件 `failed`，本次 route 返回 503 / 工具抛超时错误 |
| 子进程 `os._exit` / 崩溃 | reader 线程标记 `failed`，在途请求立刻失败（fail-fast），其它插件不受影响 |
| 插件抛 `AppError` | 原样回传：route 映射为对应 HTTP 状态码，工具/钩子抛 `RuntimeError` 由上层吞掉 |
| 插件抛普通异常 | route 500 / 工具返回"工具执行失败"；进插件日志 |

**超时后为什么直接杀进程**：Python 线程杀不掉（进程内路径的历史问题），
子进程是唯一能真正中断的地方；杀掉后该插件进入 `failed`，需要 `reload` 才能
重新拉起（见 §6）。

---

## 5. 沙箱里可用的插件 API

子进程侧 `SandboxAPI` 是宿主 `PluginAPI` 的**能力子集**，分两类：

### 5.1 注册类（上报元数据，宿主用真 `PluginAPI` 复核）

`api.route` / `api.tool` / `api.on` / `api.on_event` / `api.lifecycle` /
`api.on_install|on_enable|on_disable|on_uninstall` / `api.prompt` /
`api.prompt_section` / `api.skill` / `api.page` / `api.extensions` /
`api.material_kind` / `api.material_handler`。

**关键设计：信任门不绕过。** 子进程只上报"插件声明了什么"，宿主收到后用**真的**
`PluginAPI` 逐条重放，所以既有规则全部照旧：

- 权限（`plugin_data` / `ui_page` / `prompt` / `skill` / `material` / `events` …）
  未声明 → 403 / 加载失败；
- 提示词 / 技能 / host 页面 / C6 页面 / 资料类型的信任门照旧——`explicit` 插件
  在沙箱里仍然**用不了**这些能力（丢弃 + warning，插件本体可用）；
- 组件树校验、页面数据源/表单上限、C6 bundle 存在性、`kind_id` 全局唯一等
  守卫都在宿主侧跑，沙箱不改变它们。

### 5.2 运行期类（RPC 回宿主执行）

| API | 实现 |
|---|---|
| `api.data.set/get/list/delete` | 宿主 `PluginAPI.data`（当前账号 DB + outbox 同步） |
| `api.state.get/set/delete` | 宿主 `PluginAPI.state`（用户级 state.json） |
| `api.data_dir` | 宿主 `PluginAPI.data_dir`（真实用户目录，字符串下发） |
| `api.log.info/warning/error/debug` | 宿主插件日志环形缓冲（`GET /system/plugins/{id}/logs` 可查） |
| `api.config` | `init` 时由宿主注入（manifest settings + 用户 config.json） |
| `api.permissions` / `has_permission` / `require` | 本地按 `init` 下发的权限表判定（宿主侧还会再校验） |
| `api.pages` / `api.tools` | 只读视图（兼容既有插件写法） |

### 5.3 不可用 / 不保证

- `Depends(get_db)` / 直接 `SessionLocal()`：**没有**（这才是隔离的意义）；
- `from src.core.database import …`：`ModuleNotFoundError`；
- 资料处理 handler 的 `ctx`（含 `ctx.llm` 等不可序列化对象）无法过 RPC：沙箱里的
  `api.material_handler` 只会上报，宿主信任门对不可信插件本来就会丢弃；
- C6 RPC（`window.zhishi.call`）在宿主侧直接调 handler；不可信插件的 C6 页面
  已被信任门丢弃，所以走不到沙箱 proxy；
- route 只转发单值 query 与 JSON body（不转发原始 HTTP headers / 多值 query）。

---

## 6. 生命周期、状态与运维

### 6.1 状态字段

`GET /api/v1/system/plugins` 顶层新增：

```json
"sandbox": {
  "enabled": true,
  "policy": ["allow_unsigned", "explicit"],
  "call_timeout_seconds": 5.0,
  "register_timeout_seconds": 10.0,
  "isolated": ["sandbox-demo"],
  "count": 1,
  "starts": {"sandbox-demo": 2},
  "plugins": {"sandbox-demo": {...}},
  "boundary": {"process": true, "same_os_user": true, "same_filesystem": true,
               "host_modules": false, "host_db": false, "os_level_sandbox": false}
}
```

被隔离的插件在 `external[]` 里多一个字段：

```json
"isolation": {
  "mode": "subprocess", "transport": "jsonl", "python": "3.12.13",
  "pid": 12345, "launcher_pid": 12300, "alive": true, "ready": true,
  "failed": false, "exit_code": null, "last_error": "", "timeouts": 0,
  "crashes": 0, "starts": 1
}
```

- `pid` 是**真正执行插件的 Python 进程**；Windows 上某些 venv（如 uv）的
  `python.exe` 是 launcher，`launcher_pid` 是它的 pid（两者不同属正常）。
- 插件状态仍走原有 `state` 字段：`ready` / `failed` / `blocked`；子进程崩溃后
  `state=failed`，`state_error` 有原因。
- 插件日志：沙箱 `api.log`、`print`/stderr、宿主侧失败原因都会进环形缓冲；
  前端"设置 → 插件 → 日志"照旧可用。

### 6.2 停用 / 卸载 / 重载

| 操作 | 行为 |
|---|---|
| 停用（PATCH enabled=false） | 先跑 `on_disable`，再 `reload`；`reload` 开头 `sandbox.manager.stop_all()` 停子进程 |
| 卸载 | `run_lifecycle(uninstall)` → `detach_plugin()`（**停子进程** + close api + 摘监听）→ 清数据/删代码 |
| 重载（`POST /system/plugins/reload` 或安装后） | 停所有沙箱子进程 → 重新扫描加载 → 重新起子进程（崩溃的插件因此恢复） |
| 崩溃/超时后 | 插件 `failed`；路由/工具调用 fail-fast（503 / 错误字符串）；**重载即重启** |

> 没有单插件热重启 API：重启 = `reload`（与其它插件一致，成本可接受）。
> 子进程被杀的退出码、超时次数可在 `isolation` 里观察。

---

## 7. 运行环境约束

- 需要真实的 Python 解释器：开发态 / 桌面端（带 Python）可用；**PyInstaller
  打包 exe 与 Android/Chaquopy 没有子进程解释器 → 不可信插件 fail-closed 不加载**。
  这两类端要支持社区插件，必须把「解释器 + runner」作为资源带进包（后续工作）。
  注意：当前正式 Android APK 是 Chaquopy 独立包（内嵌 FastAPI/前端/WebView）；
  它虽然有内嵌 Python，但不提供沙箱所需的独立子进程解释器，所以 explicit 仍 fail-closed；
  内置/受信插件随内嵌后端运行。旧 Capacitor 远程壳已废弃。
- runner 用 `python -I` 启动；宿主只传最小环境变量（不传 token/config/PYTHONPATH）。
- 保证契约：标准库 + 插件自己的目录。开发环境里宿主 venv 的第三方库（如 `fastapi`）
  可能因 Python 环境而可见，但**不要依赖**；换宿主/打包环境不保证存在。
  原生扩展/系统命令仍不允许作为社区插件依赖。

---

## 8. 测试

`backend/tests/test_plugin_sandbox.py`（17 个用例）+ `backend/tests_plugins/sandbox-demo/`：

| 验收点 | 用例 |
|---|---|
| 信任分层（explicit/allow_unsigned 隔离；verified 进程内不变） | `test_trust_tiers_choose_isolation` / `test_verified_plugin_stays_in_process` |
| 沙箱加载 + route 可用 + 页面保留 + 提示词门照旧 | `test_explicit_plugin_runs_in_subprocess_and_route_works` |
| 工具调用穿过沙箱 | `test_tool_call_crosses_sandbox` |
| 子进程无法 import 宿主模块（DB/config/registry） | `test_child_cannot_import_host_business_modules` |
| 健康检查 + status 快照 + 安全边界字段 | `test_health_check_and_status_snapshot` |
| `api.on` 同步钩子（可改写 payload）经 RPC 往返 | `test_sync_hook_crosses_sandbox` |
| `api.data` / `api.state` / `api.data_dir` RPC 代理 | `test_data_state_and_data_dir_proxy` / `test_data_proxy_reports_not_logged_in` |
| 崩溃隔离（宿主存活、其它插件正常、failed） | `test_crash_isolated_and_other_plugins_unaffected` |
| 5s 调用超时 + 杀进程 + failed | `test_call_timeout_5s_marks_failed_and_kills` / `test_tool_timeout_isolated` |
| 卸载 / detach 清理子进程 | `test_unload_stops_sandbox_process` / `test_detach_stops_sandbox_process` |
| reload 重启崩溃插件 | `test_reload_restarts_crashed_sandbox_plugin` |
| 生命周期 / 业务事件在沙箱里可用 | `test_sandbox_lifecycle_and_events` |
| 沙箱不可用时 fail-closed | `test_sandbox_unavailable_fails_closed` |

回归命令：`pytest tests -k plugin`（测试数随代码变化，不在此写死通过数）。
安装信任注入相关用例在 `tests/test_plugin_p4_fixes.py` 等文件中。

---

## 9. 残余风险清单（v1 明确不做）

1. **不是 OS 级沙箱**：同用户、同文件系统、可读写用户文件；没有 seccomp /
   AppContainer / 降权用户 / 只读挂载。见 §2 表。
2. **没有资源配额**：CPU/内存/句柄/子进程数不限制；只有单次调用 5s 超时。
3. **网络/文件系统策略未实现**：`network` 权限只是声明；插件可直接 `socket`/`open`。
   E1 运行时强制与 E4 数据使用声明/同意仍需落地。
4. **Android / 打包 exe 不支持**：不可信插件 fail-closed（不加载），需要后续把
   解释器与 runner 打进包，或另做原生沙箱。
5. **C6/RPC 的进程内假设未改写**：`api/plugin_ui.py` 的 C6 RPC 直接调用
   `api.routes` handler；目前不可信插件没有 C6 页面（信任门丢弃）所以不可达，
   但若未来放宽 C6 信任，需要给沙箱 route 加一条"直接调用体"的兼容路径。
6. **数据面外发**：`api.data` 内容由插件决定，插件可以把数据发到网络/文件；
   宿主只保证它拿不到 DB 连接，不保证数据不外泄（E4 同意流程要补）。
7. **子进程清理的极端情况**：Windows 上用 `taskkill /T` 杀进程树；POSIX 只
   `terminate` launcher。若插件自己 `setsid` 脱离进程树，可能留下孤儿（v1 不处理）。
8. **协议健壮性**：插件直接写 fd 1 / 关闭 stdout 会破坏协议；宿主会丢弃非协议行
   并把该插件标 failed，但不会保护自身以外的进程。

后续建议顺序：① E1 运行时权限强制 + E4 数据声明；② 资源配额与进程组清理；
③ OS 级沙箱（Windows AppContainer / Linux seccomp + 降权 + FS/网络白名单）；
④ 打包形态（exe/Android）的隔离方案。
