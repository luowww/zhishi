# 官方插件分发 · 对抗式审计（预装常驻 + 可勾选 + 市场 official）

> 审计对象：工作区未提交改动（HEAD `15c8ca5`）+ 新增 `backend/official_plugins/`、
> `scripts/build_official_plugin.py`、`docs/plugins/official-plugin-distribution.md`、
> `backend/tests/test_plugin_official_distribution.py`、`plugin-server/tests/test_official.py`。
> 方式：只读代码 + 只读命令；`pytest` 与临时目录探针（不写仓库文件）。
> 已跑：`cd backend && python -m pytest tests/test_plugin_official_distribution.py -q`
> → **13 passed in 2.73s**；`scripts/build_official_plugin.py` 连打两次 sha256 一致。
> plugin-server 测试因本机无 PG 无法执行（整文件 skip），见 §5。

## 0. 结论摘要

| 级别 | 数量 | 一句话 |
|---|---|---|
| P0 | 0 | 没有发现无需本地写权限即可远程提权/接管官方的路径。 |
| P1 | 4 | 官方/verified 信任没有密码学锚点（默认 HTTP + 自洽 sha256 + official 与 verified 能力等价）；市场安装不校验包 id → 可覆盖预装官方；预装不自愈（台账丢/半删即永久失效）；冻结/Android 打包缺 `official_plugins` 时**静默**不预装。 |
| P2 | 10 | 台账与内容不绑定、official 版本级语义缺失、revoke/restore 不清 official、admin CSRF、源目录可写、市场 token 外带、前端完全没接 official/preinstalled、同 id 抢注降级、遮蔽预装无告警、测试盲区。 |
| P3 | 8 | 并发丢台账、staging 泄漏、打包跟随符号链接、`_` 开头 id 静默跳过等。 |

**总体判定：不能按文档宣称的「服务端签发 official」交付。** 功能主链路（预装 → 加载 → 启停 → 市场升级保留 data）实测成立，但安全边界是「本地文件写权限 = 完全信任」+「市场 JSON 布尔值 = official」，与文档 §4/§5 的措辞不符。必须修：**P1-2、P1-3、P1-4**；P1-1 要么补签名/强制 HTTPS，要么删掉「服务端签发/official 是安全边界」的表述并降级 UI 徽章语义。

---

## 1. P1（交付阻断 / 安全边界不成立）

### P1-1 `official`/`verified` 没有密码学锚点，且两者能力等价
- **位置**：`backend/src/plugins/market_client.py:24,76-117`；`backend/src/plugins/external.py:1237-1251,865-877`；`backend/src/plugins/host_ui.py:40`；`backend/src/api/system.py:846`；`docs/plugins/official-plugin-distribution.md:209-216,288`
- **触发条件**（任一）：
  1. 默认市场地址是 **`http://127.0.0.1:8790`**（`market_client.py:24`），`plugins.market_url`/环境变量可改成任意地址；official 仅取市场 JSON 的 `info["official"]`，sha256 也来自**同一个响应**（`x-plugin-sha256` / download-url 返回），中间人或被控市场可以换包 + 换哈希 + 打开 official，客户端「校验」全部自洽通过。
  2. `POST /system/plugins/install` 的 multipart 接受用户自填 `sha256`（`system.py:846`），本地 zip 自算哈希即写 `trust="verified"`（`external.py:1237-1240`）。
  3. `verify_signature` 恒返回 `skipped`（无 public_key）/`unsupported`，市场链路**从不传** public_key（`external.py:865-877`、`system.py:496-501`），签名实际未参与任何信任判定。
- **影响**：`HOST_TRUST_BASES = {"verified","official"}`（`host_ui.py:40`），即 unofficial 的 verified 与 official 拿到**同一套** host_ui / C6 / prompt / 技能 / plugin_context 能力；official 只是「徽章 + 不可卸载」。任何能 MITM 默认 HTTP 市场的人，或任何自填 sha 的本地安装，都能获得与官方等价的信任；official 徽章本身也只是市场 DB 里一个可被管理员/被控市场随意写的布尔值。文档「服务端签发」「official 只来自服务端」不成立。
- **建议修法**：市场 official 包必须走 HTTPS + 对 sha256 的 ed25519 签名（`verify_signature` 落地，公钥内置可轮换），验签失败一律 `official=False` 并拒绝安装 official；本地安装自填 sha 不得升 `verified`（verified 只能由市场签名/官方来源产生）；把 `verified` 从 `HOST_TRUST_BASES` 拆出，或至少在文档/设置页明确「official 不是密码学保证」。

### P1-2 市场安装不绑定「请求的 plugin_id」与「包内 manifest.id」→ 可覆盖预装官方插件
- **位置**：`backend/src/api/system.py:470-501`（下载 X、official 取 X）；`backend/src/plugins/external.py:1205-1227`（plugin_id 取自**包内** manifest）、`:1242-1251`（official 只看 source+sha）
- **触发条件**：市场（或 MITM，见 P1-1）对「安装 demo」请求返回 `plugin.json id=english_wordbook` 的 zip；`install_package` 用包内 id 落盘、`_replace_atomically` 直接把预装官方目录替换，并写 `{source:"market", official:true, official_source:"server"}`（official 来自 demo 的插件级标记）。探针实测：请求 id 写成 `some_other_plugin` 时实际安装并写 official 的是 `english_wordbook`。
- **影响**：攻击者代码以官方身份常驻；`preinstall` 因 target 已存在不再修复；且 `source` 变 `market` 后「预装不可卸载」保护也一并失效。用户界面上看到的是「安装 demo 成功」。属 confused deputy，客户端少一行校验。
- **建议修法**：`install_from_zip(..., expected_plugin_id=plugin_id)`，在 `install_package` 里断言 `manifest["id"] == expected_plugin_id` 否则 400；目标 id 已有 preinstalled official 台账时，非 official 包拒绝安装（或前端强制二次确认）；市场侧把 official 插件 id 与 owner/官方账号绑定（见 P2-7）。

### P1-3 预装不自愈：台账丢失 / 半删除 / 写台账失败 = 官方插件永久失效，且文档声称会重试
- **位置**：`backend/src/plugins/external.py:770-776`（`_record_install` 吞 `OSError` 只 warning）、`:1103-1134`（target 存在就 skip，只有「本次复制」才写台账）；`docs/plugins/official-plugin-distribution.md:98`（「复制/写台账失败 … 下一次启动重试」）、`:101`（「手工删掉目录 → 重新预装」）
- **触发条件**：首次预装 `copytree/os.replace` 成功后台账写失败（磁盘满/ACL）；`.trust.json` 损坏/被清；用户在两次启动之间只删代码留 `data/`（或进程/杀毒留下半删目录）；进程在 replace 与 ledger 之间崩溃。
- **探针实测**：
  - 删掉条台账后再次预装：`installed=[] skipped=["安装目录已存在…"]`，`trust_of=(False,"untrusted")` → 官方插件被当成未签名插件 blocked，永远不会恢复。
  - 只留 `storage/plugins/english_wordbook/data/keep.txt`：预装 skip、`iter_external` 扫不到 → **插件凭空消失，且无任何 error**（用户/QA 无感）。
- **影响**：英文生词本这一旗舰功能会因一次写盘失败或一次手工清理永久消失；文档的「可自愈/会重试」为假。
- **建议修法**：`target.exists()` 分支也要自愈：读源清单与 `sha256`，台账缺失/损坏且 target 与源一致 → 重建官方台账；target 是 data-only 残留 → 重新复制代码并把 `data/` 搬回；`_record_install` 失败必须进 `report.errors` 且下次启动重试（不可吞）；以上情况至少 `status.errors` + 前端可见。修完后补对应测试（现状完全没有）。

### P1-4 冻结/Android 打包缺 `official_plugins` 时**静默**不预装；路径用 `__file__.parents[2]` 而非项目统一机制
- **位置**：`backend/src/plugins/external.py:112-118`（`Path(__file__).resolve().parents[2] / "official_plugins"`）、`:1076-1078`（源目录不存在 → 直接 `return report`，无 warning）；`backend/packaging/zhishi-backend.spec:35`；`Dockerfile:43`；`android-probe/app/src/main/python/`（只同步了 `src/` 与 `prompts/`，无 `official_plugins`）
- **触发条件**：Android/Chaquopy 构建（`official_plugins` 未进 APK python 资源）；任何漏掉 spec `datas` 的桌面变体；或 `__file__` 在冻结模块下的相对层级与预期不一致（PyInstaller 的 PYZ 模块 `__file__` 布局未在本仓库测试覆盖，Android AssetFinder 下更不可靠）。
- **影响**：这些构建里官方插件**整体不存在**，但因为 `source_root.is_dir()` 直接 return，没有任何 warning、`status.errors`、前端提示 → 完全静默。桌面万一打包漏了也会同样静默。
- **建议修法**：改用 `backend/src/core/paths.py::resource_dir() / "official_plugins"`（与 `prompts`/`skills` 同一套冻结/Android 机制），Android 构建补同步；源目录缺失时 `logger.warning` + `status.errors` 一条可观测错误；补一条「冻结布局/Android 布局」测试。

---

## 2. P2（应在交付前修 / 需要产品决策）

### P2-1 `official` 台账与安装内容不绑定：改代码/换目录仍 official
- **位置**：`external.py:788-826,833-846`（`trust_of` 只读 `.trust.json`）、`:1280-1296`（安装时写 sha256，但加载/签发从不比对）；`registry.py:355-356,442-449`
- **触发/实测**：预装后向 `storage/plugins/english_wordbook/__init__.py` 追加任意代码，`trust_of` 仍 `(True,"official")`；若 official 台账还在而目录被换成恶意目录（手工删除后又放回，或源目录缺失导致预装没修复），同样直接复用 official 信任。
- **影响**：官方徽章与 host/AI 信任可被「安装后篡改」保留；台账是用户目录里的普通 JSON，同用户可写。**注意**：任何本机写权限本就等于完全信任（插件是进程内 Python），所以这是「信任信号完整性」问题，不是远程提权。
- **修法**：台账记录关键文件哈希并在加载前校验（失败 fail-closed 降级/拒绝）；至少把 C6 bundle 与入口文件纳入；文档写清「verified 是安装时校验，不是运行期」。

### P2-2 official 是插件级、任意历史 approved 版本继承；`version` 参数可钉旧版本；审计无法定位版本
- **位置**：`plugin-server/app/main.py:81`（`target_version = version or latest`，客户端可指定）、`:135-154`（返回全部 approved 版本）、`:437-470`（插件级 UPDATE + 审计用 `latest_version_id`）；`backend/src/api/system.py:485`（body 的 `version` 原样透传）
- **触发**：插件 v1.0 按普通插件审核通过 → 之后 v2.0 干净、管理员标记 official → 用户 `POST market/install {"plugin_id":..., "version":"1.0"}` 装 v1.0，客户端写 official 台账。审计表只记 `version_id=latest_version_id`（甚至可能是空串），无法回答「哪个版本被标官方」。
- **影响**：管理员以为「标记的是当前 latest」，实际所有历史 approved 版本都自动获得 official 身份；供应链面变大。
- **修法**：official 标记落到 version 级（或标记后要求重新审核/重新批准该版本）；安装时只允许 official 的 latest（或显式 official_version 列表）；审计写 `plugin_id + version + sha256`。

### P2-3 `revoked` 与 `official` 无联动：下架不清官方，restore 后官方自动复活；revoked 插件也能被标 official
- **位置**：`plugin-server/app/main.py:378-411`（revoke 只改 status）、`:413-435`（restore 只改 status）、`:437-470`（不检查插件 status）
- **触发**：官方插件因安全问题被 revoke（含所有 approved 版本）→ 管理员 restore → 插件回 active，`official` 仍为 1；期间也可对 revoked 插件调用 official 接口。
- **影响**：安全处置（下架）与「官方信任」脱钩；一次 restore 后官方徽章/不可卸载语义原样回来，容易误传「已重新认证」。客户端虽然不会自动降级已装官方（文档 §9 已承认），但新安装会重新拿到 official。
- **修法**：revoke 时清 official（或至少标记 `official_suspended`）；restore 后要求显式重新标 official；`set_plugin_official` 对 `status=="revoked"` 返回 409。

### P2-4 预装源目录可写 + 复制跟符号链接、无大小上限 → 源注入即 official
- **位置**：`external.py:112-118`（包源在程序目录/`__file__` 旁）、`:991-1003`（`shutil.copytree` 默认 `symlinks=False`，follow 链接；无大小上限）、`:1086-1149`
- **触发/实测**：本机开发/按用户安装（非 Program Files 只读）时 `backend/official_plugins` 可写（探针 `source writable: True`）；往源里塞 `__init__.py` 后删掉安装目录，下次启动预装即把该代码以 official 写入台账；源里的符号链接/链接目录会被跟随复制（可把源外文件带进安装目录，且体积不受 20MB zip 限制）。
- **影响**：源目录写权限 = 铸造官方插件。若桌面安装包是 per-user 布局或 PyInstaller `_MEIPASS`（同用户可写），本地其它程序可篡改源；同一用户本地攻击者本就有进程内权限，但如果产品把 official 当「发布者认证」展示，这里必须说明/加固。
- **修法**：源目录哈希/签名在构建期钉死（`official_source` 带签名），运行期只认签名而非路径；`copytree(symlinks=True)` 或显式拒绝链接 + 大小上限；文档写清「official 只对未篡改安装环境成立」。

### P2-5 市场 `download_url` 允许绝对地址，Bearer token 会发到任意主机
- **位置**：`backend/src/plugins/market_client.py:72-95`（`client` 全局 `headers=_headers()`；`path=download_url` 绝对 URL 直接 `client.get(path)`）
- **触发**：市场（或 HTTP MITM）把 `download_url` 指到 `https://attacker/...`；httpx 对绝对 URL 同样携带 `Authorization: Bearer <market_token>`。
- **影响**：市场 token 外泄（可继续冒充该用户下载/枚举），且与 P1-1 组合后中间人既能换包又能拿 token。
- **修法**：只接受与 `market_url` 同 host 的 URL（或单独用无 Authorization 的 client 下载），强制 https；对绝对 URL 做 scheme/host 白名单。

### P2-6 前端根本没有接 `official`/`preinstalled`：预装官方显示成「第三方」且仍显示卸载按钮
- **位置**：`frontend/src/features/settings/PluginsPage.tsx:360`（`isExternal ? "第三方" : "官方"`）、`:408`（external 一律渲染卸载按钮）、`:788`（分组标题「第三方」）；`frontend/src/lib/api.ts:2335`（只有 `official?: boolean`，`PluginItem` 没有 `preinstalled`）
- **触发**：打开设置 → 插件，预装 `english_wordbook` 出现在「第三方」组、徽章「第三方」，点卸载 → 后端 400「预装官方插件只能停用」（`system.py:1131-1137`）→ toast 报错。
- **影响**：本轮的「官方身份 + 可停用不可卸载」在真实 UI 上完全不可见；`registry.py:1503` 注释「前端可据此隐藏删除按钮」未兑现。这是产品验收级缺陷（不是安全问题）。
- **修法**：`PluginItem` 加 `preinstalled`，渲染「官方」徽章/分组；`preinstalled` 或 `official` 时隐藏（或禁用并说明）卸载按钮；official 徽章用后端 `official` 字段而不是 `source`。

### P2-7 市场同 id 抢注/降级：任意开发者可先占官方插件 id，普通包即可替换预装官方
- **位置**：`plugin-server/app/main.py:193-201`（插件不存在即由当前用户创建，无 official id 保留/owner 绑定）；`external.py:1242-1251`（市场非 official 包照样覆盖同 id 目录并写 `verified`）
- **触发**：`english_wordbook` 未在市场创建时，任意登录开发者上传同名 id（若市场已有则 owner 不同会被 403）；用户从市场「升级」同名插件 → 预装官方被替换为 verified 代码（host/AI 信任等价，见 P1-1），official 徽章丢失、`source` 变 market 后**变成可卸载**；若管理员再误标 official，则攻击者代码彻底拿到官方身份。
- **影响**：供应链替换预装官方插件；「不可卸载」保护可被一次安装降级绕过。
- **修法**：市场侧 official 插件 id 与官方 owner/签名绑定，非管理员不能创建/覆盖；客户端对「预装官方 id 的升级」只接受 `official=true` 的包，否则要求显式二次确认并保留官方备份。

### P2-8 市场管理后台 CSRF：只有 SameSite=Lax，没有 Origin/CSRF token
- **位置**：`plugin-server/app/admin.py:1139-1147`（`samesite="lax"`）、`:163-208`（admin 依赖接受 cookie）；新接口 `plugin-server/app/main.py:437-470`（`POST .../official`，标官方=给客户端信任）
- **触发**：平台部署在 `localhost:8790` 等场景时，本机其它端口的页面与它是 **same-site**（SameSite 不看端口），`fetch(...,{credentials:"include"})` 会带 cookie（无 CORS 只阻止读响应，不阻止请求发出）；子域被控时同理。没有任何 CSRF token / Origin 校验。
- **影响**：已登录管理员的浏览器可被同 site 恶意页面代发「设为官方/下架/恢复」，官方标记直接转化为客户端 official 信任。
- **修法**：所有 admin 写接口校验 `Origin`/`Referer` 与自身 host，或加 CSRF token（页面已由服务端渲染，易塞 token）；cookie 改 `SameSite=Strict` 并评估后台链接/书签体验。

### P2-9 target 已存在但内容/台账可疑时静默 skip，遮蔽预装且只报「未签名」
- **位置**：`external.py:1103-1108`（`target.exists()` → skip，不校验内容）
- **触发**：手工/其它安装流程在 `storage/plugins/english_wordbook/` 留下同名目录（非官方、无台账）；预装跳过；该目录按未签名 blocked，设置页只显示「未签名」而不是「官方预装被同名目录遮蔽」。
- **影响**：运维/用户无法判断官方插件为什么「没装」；也给「故意放同名目录挡住官方预装」留下可用性攻击面（本地写权限者可用；同类写权限者本可做更多，但属于可观测性缺陷）。
- **修法**：skip 前对比台账/源 sha；不一致时写 `status.errors` 与 warning，并在设置页提示「检测到同名非官方目录，官方预装已跳过」。

### P2-10 测试盲区（真实 reload/重启、Windows、并发、回滚都没覆盖）
- **位置**：`backend/tests/test_plugin_official_distribution.py:45-57`（monkeypatch `plugins_root`）、`:177-193`（只 mock「一上来就抛」）、`:224-247`（「模拟重启」= in-process reload + 手工写 config）；`plugin-server/tests/test_official.py:27-33`（无 PG 整文件 skip）；`:224-239`（用不存在的 9.9.9 验 404，未造 pending 版本）
- **缺口清单**：无真实进程重启；无冻结/Android 路径；Windows 路径分隔符/大小写；并发 preinstall/install；copytree 中途失败、`os.replace` 失败、台账写失败的回滚；安装后篡改仍 official（探针已证实，无测试）；台账丢失自愈；data-only 残留；market manifest.id ≠ 请求 id；`revoked`+official；CSRF；前端 official/preinstalled 渲染。
- **修法**：至少给 P1-2/P1-3 补回归测试；plugin-server 测试在 CI 无条件提供 PG（否则 official 链路 0 覆盖）；加一条 pending 版本不可下载的用例。

---

## 3. P3（可排期）

| # | 位置 | 问题 | 建议 |
|---|---|---|---|
| P3-1 | `external.py:770-776` | `_record_install` 读-改-写不在同一把锁内（`_write_ledger` 内才有锁），并发安装/预装会丢台账条目 → 插件下次启动变 untrusted | 把 read-modify-write 整体放进 `_ledger_lock` |
| P3-2 | `external.py:991-1003,1111-1118`；`install_package:1175-1194` | `copytree` 中途失败时 `cleanup_root` 尚未赋值，`.staging-*` 隐藏目录残留（扫描会跳过，但长期堆积） | `_stage_from_dir` 内部失败即自清，或创建 staging 后立即 try/finally |
| P3-3 | `scripts/build_official_plugin.py:106-118`；`backend/official_plugins/english_wordbook/plugin.json:7` | 打包无文件白名单：会把源目录里的隐藏文件/编辑器备份打进去；`copytree`/`read_bytes` 跟随符号链接；包内仍写 `"official": true`（虽不参与信任，容易误导） | 白名单后缀/显式排除 dotfile，拒绝链接；从包内 manifest 去掉 official；sha 输出已有，可加 `--verify` |
| P3-4 | `external.py:1087`；`build_official_plugin.py:179-181` | `_ID_RE` 允许 `_` 开头，但预装/打包都跳过 `_` 开头的目录 → 合法 id 静默不预装/不打包 | 统一：要么禁止 `_` 开头 id，要么不跳过 |
| P3-5 | `external.py:991-1003` | 预装复制无大小/文件数上限（只有 zip 有 20MB/5000 条） | 预装也做大小上限 + 拒绝链接 |
| P3-6 | `external.py:849-862`；`api/system.py:1131` | `is_preinstalled_official` 只读台账：台账删/坏后预装官方立刻变成「可卸载」，DELETE 会连带清数据 | 结合 `official_plugins_source_root()/id` 存在性 + manifest 判定，台账缺失时仍保护 |
| P3-7 | `plugin-server/app/main.py:463-469` | 审计 `version_id` 用 `latest_version_id or ""`，无 approved 版本时写空串；审计只有插件级 | 审计行加 plugin_id/version/sha256 字段 |
| P3-8 | `external.py:946-949`（zip）/`:1001`（copytree） | `data/` 排除大小写敏感：Windows 下包内 `Data/` 会落进安装目录，与「data/ 是运行期数据」语义冲突（旧 P3-28 未修） | 大小写不敏感比较首段 |

---

## 4. 已排除 / 误报（逐条回答题面）

1. **包内 `plugin.json` 写 `"official": true` 能否自封官方**：**不能**。`trust_of` 只读台账并经 `_server_official`（`external.py:788-846`）；探针实测 `(False, "untrusted")`。
2. **手工放同名目录再启动会不会拿到 official 台账**：**不会**。target 存在时预装只 skip 不写台账；无台账即 untrusted（除非 `plugins.allow_unsigned: true`，但仍不是 official）。注意：若台账是**陈旧 official**（手工删目录后未重装、源目录又缺失），再放同名目录会直接复用 official —— 这是 P2-1/P1-3 的组合，不是「仅放目录」。
3. **`permissions: ["*"]`**：`api.has_permission` 接受 `"*"`（`api.py:161-163`），manifest 写 `permissions:["*"]` 即声明全部权限。但本轮权限不是能力门（host/C6/AI 全由信任级别控制），不构成本功能新增提权；仍建议权限白名单化（旧结论，非本轮引入）。
4. **DELETE 预装官方 400 是否在钩子/detach/清理前**：**是**。`system.py:1131-1137` 在 `run_lifecycle`/`detach_plugin`/`_purge_plugin_local_data` 之前返回；`external.uninstall` 在删目录前再兜一层（`external.py:1388-1394`）。实测代码/台账/数据保持原样。
5. **停用后重启不复活**：**成立**。预装不写 `plugins.external`，`_external_enabled` 未配置默认 True（`registry.py:112-117`）；PATCH 落盘 config.yml（`core/config.py:82-106`），重启后读到 false。测试为 in-process 模拟（见 P2-10），但语义正确。
6. **公开接口泄漏 `review_note`**：**不泄漏**。`prime-server/app/main.py:54-65` 的 `_public_version` 不含 review_note，list/detail 都用它；`/admin/reviews`、`/me/plugins` 分别需管理员/本人。
7. **official 是否绕过审核**：**不绕过**。下载必须 `plugin.status=="active"` 且版本 `status=="approved"`（`main.py:486-496,515-527`）；official 只是元数据。但「标记 official 不要求新审核」见 P2-2。
8. **同 id 升级保留 data/ 且 official 保持**：**升级保留 data/ 成立**（`external.py:1045-1056`，测试通过）；official 保持**仅当市场仍标记 official**，否则降级为 verified（P2-7）。市场升级后再卸载**允许且会清数据**（DELETE 语义，不是「保留数据卸载」）。
9. **打包产物**：实测两次构建 sha256 相同（`e2fde23f8111…`），zip 内 5 个文件（`__init__.py/plugin.json/routes.py/store.py/tools.py`），**无 data/、无 `__pycache__`、无绝对路径字符串**；固定 zip 时间戳 + 排序 + 固定 attr，可复现。符号链接/隐藏文件问题见 P3-3。
10. **Dockerfile/spec 是否含 official_plugins**：**是**（`Dockerfile:43`、`zhishi-backend.spec:35`）；`.dockerignore` 已排除 `**/__pycache__`、`**/*.pyc`。缺的是 Android，见 P1-4。
11. **市场 official 谁能设置**：**仅管理员**（`admin_user` 依赖，Bearer 或会话 cookie；测试 401/403）。CSRF 见 P2-8。
12. **并发预装是否产生半装 official 目录**：单进程内 `_ensure_external` 由 `registry._lock` 串行（`registry.py:185-198`），不会；多进程竞争只会让后到者报一次安装失败并吞进 errors，不会覆盖成半装。台账并发丢更新见 P3-1。

---

## 5. 实测证据（只读/临时目录）

```
$ python -m pytest tests/test_plugin_official_distribution.py -q
13 passed in 2.73s

probe（临时目录，monkeypatch plugins_root，不碰真实 storage）：
[1] 预装后篡改安装目录 __init__.py → trust_of = (True, 'official')        ← P2-1
[2] 删掉 .trust.json 再预装 → installed=[] / skipped=[已存在] / trust=(False,'untrusted') ← P1-3
[3] 只留 data/ 残留 → installed=[] / iter_external 扫不到该插件             ← P1-3
[4] 手放同名目录 + manifest official:true、无台账 → (False,'untrusted')     ← 误报排除
[5] 手写 .trust.json {official:true, official_source:server} → (True,'official') ← 本地写权限=全信任
[6] 请求 id=some_other_plugin、包内 id=english_wordbook 且 market+sha → 安装 id=english_wordbook, official=True ← P1-2
[7] 本地 source=local + 自填 sha256 → trust='verified'（与 official 同 host/AI 能力） ← P1-1
[8] source_root 存在且当前用户可写 ← P2-4
```

未执行：`plugin-server` pytest（本机无 `PLUGIN_SERVER_TEST_DATABASE_URL`，整文件 skip）；未做 PyInstaller/Android 真机打包（P1-4 基于 spec/源码/构建目录证据，建议打包后实测 `_MEIPASS` 下 `official_plugins` 是否存在）。

---

## 6. 最终结论

- **能否交付**：**不能按当前文档的安全叙事交付**。功能闭环（预装/加载/启停/市场升级保留 data/打包）基本可用，13 个后端用例全绿；但「official 是服务端签发的安全信任」不成立（P1-1），且市场安装可覆盖预装官方（P1-2）、预装会永久失效（P1-3）、打包漏文件时静默缺失（P1-4）。
- **交付前必须修（最小集）**：
  1. **P1-2**：`install_package` 校验 `manifest.id == 请求 plugin_id`；预装官方 id 的升级需 official 包（或强确认）。
  2. **P1-3**：预装自愈（台账缺失重建、data-only 残留恢复、`_record_install` 失败可重试/可见）+ 回归测试。
  3. **P1-4**：改用 `core.paths.resource_dir()`、Android 打包补 `official_plugins`、源目录缺失必须告警。
  4. **P1-1**：要么实现 ed25519 签名 + 强制 HTTPS 的市场 official，要么把文档/UI 的「服务端签发」改成「市场元数据 + 安装时 sha256」，并把 official 徽章降级为产品标签；同时把自填 sha256 从 `verified` 判定里去掉。
- **强烈建议同批修**：P2-1（加载校验哈希/fail-closed 文档）、P2-2/P2-3（official 版本级 + revoke 清 official）、P2-6（前端 official/preinstalled 展示与卸载按钮——否则本轮「可勾选/官方可见」验收不过）、P2-8（admin CSRF）。
- **可接受的风险登记**：P2-4/P2-5、P3 系列可排期，但需在文档 §9「未实现项/边界」里写实：official 不是密码学保证、本地写权限=完全信任、下架不联动已安装客户端。

报告文件：`docs/archive/reviews/review-official-dist-adversarial.md`（唯一写入文件；未改动代码，未执行 git 操作）。

---

## 7. 第二轮修复状态（2026-12-07）

按 lead 指令修复 P1 全部 + P2 关键项。**复测命令与结果**：

```
cd backend && python -m pytest tests -q -p no:cacheprovider
  → 1146 passed, 2 skipped（含新增 test_market_client_official.py /
     test_plugin_official_distribution.py 扩展）
cd plugin-server && PLUGIN_SERVER_TEST_DATABASE_URL=...plugin_market_test
  python -m pytest tests -q -p no:cacheprovider
  → 62 passed（真实 PG）
frontend: npx tsc -b（exit 0）+ npx vitest run → 36 files / 334 tests passed
（新增 PluginsPage.official.test.tsx）
```

| 编号 | 状态 | 修复内容 | 测试 |
|---|---|---|---|
| **P1-1** | ✅ 已修 | 市场加 Ed25519 签名（`app/signing.py`，`PLUGIN_SERVER_SIGNING_KEY` 种子/PEM，生产拒默认）；管理员标记时对 `plugin_id\|version\|sha256` 签名，公开详情/download-url 返回 `official_signature`；客户端 `plugins.market_public_key`（base64/PEM）验签，**https 或 loopback 之外不授予 official**，无公钥/验签失败/篡改→降级 verified + warning；`scripts/generate_plugin_signing_key.py` + README 密钥流程 | `test_market_client_official.py`（正确签名→official；篡改包/sha/跨 id/跨版本/无公钥/坏公钥→降级；明文远程不授予；http loopback 允许；跨源下载拒绝）；plugin-server `test_admin_marking_signs_latest_version` 用公钥独立验签 |
| **P1-2** | ✅ 已修 | 市场安装：下载后只读解析 zip `plugin.json`，`id != 请求 plugin_id` → 400；`install_package(expected_plugin_id=...)` 再校验一次（防 peek 与安装之间换包）；测试请求 A 返回 B 的包被拒且预装目录不变 | `test_market_install_endpoint_rejects_cross_id_package`、`test_install_package_rejects_manifest_id_mismatch` |
| **P1-3** | ✅ 已修 | 预装自愈：台账缺失/非 official、缺 plugin.json、只剩 data/、代码树摘要与台账不符 → 包源 `force` 原子覆盖 + 重写台账（`data/` 搬回）；`_record_install` 失败进 `report.errors` 下次启动重试；台账写入后再校验 sha256；加载 `trust_of` 对预装目录**再算一次树摘要**，不符 fail-closed；DELETE 保护在台账丢失时仍生效 | `test_preinstall_self_heals_*`（篡改/台账丢失/data-only）、`test_real_reload_self_heals_tampered_preinstalled_plugin`、`test_delete_guard_survives_missing_ledger`、`test_preinstall_does_not_downgrade_market_official_upgrade` |
| **P1-4** | ✅ 已修 | 源路径改 `core.paths.resource_dir()/official_plugins`（开发/PyInstaller `_MEIPASS`/Android 资源根同一机制，支持 `ZHISHI_OFFICIAL_PLUGINS_DIR` 覆盖）；Dockerfile 与 PyInstaller spec 已含该目录；源目录缺失 → `report.errors` + logger warning + `status().errors`（不再静默） | `test_preinstall_missing_source_is_visible_not_silent` |
| **P2-1** | ✅ 已修 | 台账记录安装目录**代码树摘要** `tree_sha256`（不含 data/）：预装台账 sha256 即树摘要；市场安装也补记 tree_sha256；加载 `trust_of` 校验，不符 → `untrusted`（fail-closed），预装启动自愈。历史无 tree_sha256 的台账按旧行为兼容 | `test_market_official_tampered_code_fails_closed`、自愈/篡改用例 |
| **P2-2** | ✅ 已修 | official 落到**版本级**（`plugin_versions.official/official_signature`）；只签 latest approved；新版本过审成为 latest 时插件级 official 自动失效（需重新标记）；旧 approved 版本不继承；`download-url` 按版本返回 official/签名 | plugin-server `test_official_requires_approved_latest_version`、`test_new_approved_version_does_not_inherit_official`、`test_old_approved_version_never_inherits_official` |
| **P2-3** | ✅ 已修 | revoke 清插件级+版本级 official 与签名；restore 不恢复 official；revoked 插件标记 official → 409 | `test_revoke_clears_official_and_restore_does_not_restore_it`、`test_cannot_mark_revoked_plugin_official` |
| **P2-4** | ✅ 已修（复制侧） | 预装/本地目录安装拒绝符号链接；源目录套 20MB/5000 文件上限；构建期签名仍是私钥锚点（不依赖运行期源目录路径） | `test_preinstall_rejects_symlink_in_source` |
| **P2-5** | ✅ 已修 | `download_url` 必须与市场同源（scheme+host+port），跨源直接拒绝，Bearer token 不外带 | `test_download_url_cross_origin_rejected` |
| **P2-6** | ✅ 已修 | 前端 `PluginsPage`：external 按 `official` 分到「官方」组并显示徽章；`preinstalled` 显示「官方 · 预装」、**不渲染卸载按钮**、提示「只能停用」；市场 official 可卸载；第三方不变 | `PluginsPage.official.test.tsx`（3 用例） |
| **P2-7** | ✅ 已修 | 非 official 包（本地/无签名市场包）不得覆盖预装官方 id → 400 `OFFICIAL_PLUGIN_REQUIRES_OFFICIAL_UPGRADE` | `test_non_official_install_cannot_replace_preinstalled_official` |
| **P2-8** | ✅ 已修 | admin 所有写接口（official/review/revoke/restore）校验 `Origin`/`Referer` 与后台同源（`null`/跨源 403），无 Origin 的 Bearer/自动化放行；写接口审计仍写库 | `test_admin_write_endpoints_reject_cross_site_origin`、`test_admin_dashboard_renders_official_button_and_column` |
| **P2-9** | ✅ 已修 | 预装不再「target 存在就 skip」：健康才跳过；否则自愈并在 `status.errors`/report 给出原因（缺清单/台账/篡改） | 自愈用例 |
| **P2-10** | ✅ 部分 | 新增真实 `reload()` 自愈、篡改、并发台账、跨 id、pending 版本、CSRF、签名篡改等用例；plugin-server 测试真实 PG 全绿。仍无「真实进程重启」（in-process reload 模拟）与 Android/PyInstaller 真机打包验证 | 见上 |
| P3-1 | ✅ 已修 | `_record_install`/`_forget_install` 读-改-写放进同一把锁 | `test_ledger_record_is_concurrency_safe` |
| P3-2 | ✅ 已修 | `_stage_from_dir` 失败自清 staging；预装 cleanup 包住整个 stage 流程 | — |
| P3-3 | ✅ 已修 | 打包跳过隐藏文件、拒绝符号链接、移除包内 `official` 字段；sha256 可复现（同源两次构建一致） | `test_build_zip_has_no_self_declared_official_field`、打包脚本冒烟 |
| P3-4 | ✅ 保持 | `_` 开头目录仍跳过（与 id 正则一致为「保留」约定）；未改语义 | — |
| P3-5 | ✅ 已修 | 预装源目录套 20MB/5000 文件上限 | — |
| P3-6 | ✅ 已修 | 台账丢失时 DELETE 仍按「包源里有同 id 官方包」保护 | `test_delete_guard_survives_missing_ledger` |
| P3-7 | ✅ 已修 | official 审计行写 `plugin_id/version/sha256` | `test_marking_official_is_audited_with_version_details` |
| P3-8 | ✅ 已修 | zip/copy 的 `data/` 排除大小写不敏感 | — |

**仍未解决 / 明确登记**：

- `verified` 与 `official` 能力仍等价（`HOST_TRUST_BASES={verified,official}`）；本地自填 sha256
  的安装仍是 verified（安装完整性 ≠ 发布者认证）。要彻底拆分需产品决策（会让现有手工安装
  插件失去 host/AI 能力），本轮未改，已在分发文档 §9 写实。
- 自动更新 / 下架联动已安装客户端 / 账号级启停同步 / 离线宽限 / 插件数据 schema 版本仍
  未实现（文档 §9）。
- Android 构建脚本不在本仓库，仅保证路径走 `resource_dir` 且缺失有告警；真机打包未实测。
- 市场管理员密钥泄露的处置流程只有文档（轮换 + 重新标记），无自动吊销已安装客户端。

**新增/修改文件（本轮）**：`plugin-server/app/{signing.py(新),db.py,main.py,admin.py,config.py}`、
`backend/src/plugins/{external.py,market_client.py}`、`backend/src/api/system.py`、
`backend/official_plugins/__init__.py`（路径说明）、`backend/requirements.txt`、
`scripts/{build_official_plugin.py,generate_plugin_signing_key.py}`、
`frontend/src/features/settings/PluginsPage.tsx`、新增测试
`backend/tests/test_market_client_official.py`、扩展
`backend/tests/test_plugin_official_distribution.py`、`plugin-server/tests/test_official.py`、
`frontend/src/features/settings/PluginsPage.official.test.tsx`、文档（分发文档重写 + 本表）。

