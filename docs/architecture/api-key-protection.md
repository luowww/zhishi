# 知拾 API Key 保护方案

> 调研 + 可落地方案（只读代码，未改实现）。
> 代码基线：本仓库 2026-12-07 工作区。
> 范围：知拾客户端保存的 **zhixu 账号 `access_token`** 与 **LLM 网关 `api_key`** 被提取后直接使用、被反向代理白嫖的问题。
> 说明：zhixu 服务端 / 网关代码不在本仓库，第 4 章的接口与表结构是**给 zhixu 的接口设计**，不是对现有实现的描述。

---

## 1. 结论先行

**推荐目标架构（一句话）**：客户端不再持有任何长期可用的网关密钥；登录只换到 **短期、可吊销、绑定设备与会话** 的 access / gateway 令牌和一枚**只存哈希、每次轮换**的 refresh token，网关按会话计费并做配额、并发与异常检测。这样即使令牌被提取，攻击者最多获得**小时级、限额内、可归因**的用量，而不是一把可以转卖的长期 key。

**最重要的三条改动（按收益/成本排序）**：

1. **服务端托管上游密钥，客户端只拿短期会话令牌。** 登录不再下发长期 `api_key`（`sk-zhixu-...`）；业务 API 用 15 分钟的 `access_token`，LLM/OCR 网关用 15 分钟的 `gateway_token`，两者都可按会话/设备/用户吊销。客户端只持久化 refresh token，且 refresh 必须轮换 + 重用检测。
2. **设备绑定 + 反代检测，把“一把 key 到处用”变成“一个会话一台设备”。** 服务端签发 `device_id`，绑定平台/机型/应用版本/公钥指纹；网关校验 token 里的 `sid`/`did` 与请求头一致，并对同一 token 的多 IP、多 UA、异常并发、异常用量做评分/阶梯处置。Android 加 Play Integrity，桌面端明确接受“较低保证”，靠 refresh 轮换 + 配额 + 风控兜底。
3. **把“发现后止损”做成一等能力，而不是事后补丁。** 网关必须有：按用户/设备/会话的日配额与并发上限、每会话的速率与用量基线、可审计的 token 前缀/jti/设备/IP 记录、自动降级/封禁/通知、以及一键吊销整个会话族。被提取无法完全避免，但可以在**分钟级**发现、**小时级**止损、**可追责**。

**先说清楚上限（很重要）**：

- 只要客户端能在本地自行调用网关，**任何客户端持有的密钥/令牌都能被同一权限的攻击者提取或使用**；差别只是“提取成本”和“泄露后的损失上限”。
- 因此本方案不承诺“防住提取”，只承诺：**提取到的东西不再长期有效、不能无限用、不能匿名用、不能轻易转卖**。
- 能真正做到“提取了也没用”的只有一种：**上游密钥永远不出服务端**（本方案的核心），加上**硬件隔离的持有证明**（Android Keystore / TPM）把重放也堵住。

### 1.1 现状证据（只列与本问题直接相关的代码事实）

| 事实 | 代码位置 | 对本问题意味着什么 |
|---|---|---|
| 网关 key 与 access token 都以**明文**存本地 SQLite | `backend/src/models/auth.py:54-86`；`backend/src/services/zhixu_auth.py:109-153` | 拿到本地库文件（恶意软件、root、备份、共享电脑、插件）即可直接读 |
| 登录把 zhixu 返回的 `api_key` 写入本地；本地没有 key 时还会主动**新建一把** | `backend/src/api/auth.py:206-238`；`backend/src/core/zhixu_client.py:254-265` | 每次登录/每台设备都可能多一把长期 key，泄露面扩大；且 `POST /api-keys` 用 access token 就能铸新 key，撤销单把 key 不够 |
| LLM / OCR 用这把 key 以 `Authorization: Bearer` 直连网关 | `backend/src/services/gateway.py:113-122`、`:214-248`、`:282-303`；`backend/src/core/llm.py:359-387` | key 在进程内存中（tina `BaseAPI` 持有），可被内存 dump、调试器、Frida、`py-spy` 观察 |
| access token 被同步服务直接当 Bearer 用，且有裸 SQL 读取 | `backend/src/services/sync.py:252-280`、`:301` | token 明文落库 + 多线程读取；没有统一刷新/吊销入口 |
| 客户端配置默认 `http://127.0.0.1:8765`，也可配局域网地址 | `backend/src/core/config.py:287-294`；`docs/architecture/zhixu-sync-contract.md:29-35` | 自部署用户常先走 HTTP/USB 反代；同网段可被中间人或嗅探 |
| 本地后端在非桌面模式下监听 `0.0.0.0` | `backend/src/main.py:412` | 局域网可直连；本地会话是唯一门禁，Cookie 共享/反代暴露会放大“一台客户端多人用” |
| 本地 API 只有同源 CSRF 与本地会话，没有按设备的强认证 | `backend/src/main.py:113-145` | 反代把本地后端暴露出去后，拿到一个浏览器会话的人可共用同一份网关凭据 |
| 受信任插件（内置/official/verified）是**进程内 Python**，可读整个数据库；`explicit` 插件走子进程沙箱但并非 OS 级隔离 | [plugin-development.md](../plugins/plugin-development.md)、[plugin-sandbox-isolation.md](../plugins/plugin-sandbox-isolation.md) | 内置/受信插件是本地 key 的直接读取面；沙箱只降低风险，不能把插件当安全边界 |
| 客户端不跟踪 token 过期时间，也不刷新 | `backend/src/core/zhixu_client.py:168-210`；`backend/tests/test_zhixu_auth.py:83-90` | 现状默认 access token 与 api_key 都按“长期有效”对待；无法做短 TTL 下的自动续期 |
| 当前正式 APK 是 Chaquopy 独立包（内嵌 Python + WebView；debug 构建 `minifyEnabled false`，Python `src` 直接打进 APK）；旧 Capacitor 远程壳已废弃 | `docs/archive/android-capacitor/README.md`；`android-probe/app/build.gradle` | 客户端代码可逆向；key 虽非硬编码，但登录/存储/调用流程可被完整还原 |
| zhixu 已有 `auth_sessions.device_id/platform/last_seen_at` 与平台限额（安卓 2 / 桌面 1） | `docs/architecture/zhishi-cloud-architecture.md:35-42`；`docs/plugins/zhixu-plugin-management.md:46` | 设备绑定不是从零开始，可以复用会话表与踢人逻辑 |

> 补充：zhixu 服务端签发 token 的 TTL/刷新实现不在本仓库，客户端也不解析 `exp`；因此**现状必须按“access token 也可能是长期可用”来设计**，不能假设“只要 api_key 短期就安全”。

**两个容易被忽略、但会决定方案成败的事实**：

1. **access token 本身能铸新 api_key。** `POST /api/v1/api-keys` 用当前用户的 Bearer token 即可创建一把新的长期 key（`backend/src/core/zhixu_client.py:254-265`）。所以“只吊销泄露的 api_key”不够：如果 access token 也泄露，攻击者能再建一把。**登录/刷新/铸 key 必须绑定设备与会话，并且铸 key 不再对普通客户端开放。**
2. **“客户端加密 key”不是防护。** 解密逻辑和材料都在客户端；本地恶意程序能调用同一个解密函数，插件也能。它只提高“随手 `strings`/看配置文件”的门槛，不改变威胁模型。

---

## 2. 威胁模型

### 2.1 攻击者与路径

| 攻击方式 | 怎么发生（结合知拾） | 拿到什么 | 影响 | 现有防线 | 缺口 |
|---|---|---|---|---|---|
| **本地文件读取** | 恶意软件、共享电脑、`%APPDATA%`/Android 私有目录备份、root 后直接读 SQLite；第三方插件进程内读库 | `access_token`、`api_key`、`base_url`、`refresh`（未来） | 直接调网关烧额度/成本；调同步 API 读写用户数据 | APK 沙箱、系统文件权限 | 本地 SQLite 明文；插件无沙箱；备份/root 场景沙箱失效 |
| **进程内存 dump** | 调试 Python 进程、`py-spy`/`gdb`/Frida、崩溃转储；tina `BaseAPI` 里持有 key | 运行时明文 key/token | 同“本地文件读取”，且拿到的是当前有效令牌 | 无明显防线 | 密码学无法保护“正在使用中的明文”；只能在 TTL/吊销/设备绑定上兜底 |
| **抓包 / MITM** | 用户先配 `http://` 地址（USB 反代、局域网、自建服务器），或设备装了恶意 CA；WebView 与 Python httpx 各自出网 | Authorization 头里的 token/key；请求内容 | 直接重放；窃取用户资料 | 正式部署要求 HTTPS（`Caddyfile`、`DEPLOY_FRONTEND.md`） | 默认地址是 HTTP；自部署可配 HTTP；客户端没有 pinning；`X-Forwarded-Proto` 依赖反代正确配置 |
| **APK / Electron 逆向** | 解包 APK（Python 字节码、JS、asar）、反编译、动态调试；还原登录与存储流程 | 客户端逻辑、接口地址、任何客户端内嵌的“秘密”（如果有） | 知道去哪里拿 token；若有固定 HMAC/加密密钥则直接复用 | 无（`minifyEnabled false` 的 probe 构建更直接） | 任何“客户端内置密钥”都等于公开；混淆只能提高时间成本 |
| **反代 / 转发白嫖（A：key 被提出去后自建代理）** | 攻击者拿到 key/token，搭一个转发服务，把网关当免费 LLM/OCR 后端卖给多人；请求来自大量不同 IP/UA | 一份长期 key 服务 N 个用户 | 成本爆炸、额度耗尽、内容滥用、账号被封 | 网关侧可能只有 key→用户映射 | key 不绑定设备/会话；无多 IP/并发/用量检测；key 泄露后无归因 |
| **反代白嫖（B：把知拾本地后端放到公网反代后面）** | 自部署用户把 `127.0.0.1:7777` 用 Caddy/nginx 暴露，多人共用一个本地会话/一个 zhixu 账号 | 所有使用者共享同一网关 key；网关只看到**一个出口 IP** | 同上，且 IP 维度检测失效 | 本地 Cookie 会话 + 同源 CSRF | 本地后端是单用户设计；没有按终端用户的本地账号/配额；网关看到的是反代出口 |
| **用户主动共享/转卖** | 用户把 key 发给朋友、贴到群里、卖“共享账号” | 长期 key | 直接白嫖；无法区分“本人”和“买家” | ToS、平台设备限额（安卓 2/桌面 1） | key 本身不绑定设备；设备限额只约束会话，不约束 key 直连 |
| **同一账号多设备/多实例** | 用户或攻击者在多台设备上复用同一 token/key；或同一台机器开多个实例 | 一份凭据多处使用 | 绕过设备限额；行为像反代 | zhixu 会踢掉同平台最旧会话 | 如果走 key 直连，不经过会话；客户端 device_id 只是文件里的随机 UUID，可复制 |
| **插件/第三方代码** | 安装一个第三方插件；插件进程内可读 DB、可发网络请求 | 本地全部凭据 | 静默偷 key，甚至回传 | 安装门禁、来源/哈希、`allow_unsigned=false` | 加载后完全信任；没有数据边界；插件能改 `config.yml` |
| **服务端/上游泄露** | zhixu DB 备份、日志、上游 LLM provider key 管理不当 | 全量 key/token | 批量滥用 | 未知（服务端不在本仓库） | 客户端无法解决；只能要求服务端密钥托管/KMS、日志脱敏、最小权限 |
| **供应链** | 依赖投毒、自动更新被劫持、安装包被替换 | 执行任意代码/拿到凭据 | 全量 | 代码签名（若有）、哈希 | Electron/APK 更新链、第三方依赖；属于客户端可信度问题，不能靠 key 保护单独解决 |

### 2.2 拿到之后能做什么

1. **直接调网关**：`POST {llm_base_url}/chat/completions`（OpenAI 兼容）与 `POST {llm_base_url}/ocr`。成本/额度直接由受害者承担。
2. **铸新 key**：用泄露的 `access_token` 调 `POST /api/v1/api-keys`，生成新的长期 key，绕过“只吊销旧 key”。
3. **读/改用户数据**：用 `access_token` 调同步/业务 API，读取学习资料、笔记、题目、聊天等，或写入脏数据。
4. **转卖/共享**：把 key 包装成“低价 API”卖给别人，或放在反代后面给多人用；请求可来自任意地区、任意客户端，难以归因。
5. **规避封禁**：如果只有一把可吊销的 key，攻击者可以反复铸新 key；如果 token 不绑定设备，换机器继续用。
6. **内容与合规风险**：用受害者账号生成违规内容，封号/投诉落在受害者身上。

### 2.3 现有防线与缺口（按层）

| 层 | 已有 | 缺口 |
|---|---|---|
| 网络 | 正式部署 HTTPS（Caddy）、同源 Cookie、CSRF Origin 校验 | 默认/自部署可 HTTP；无 pinning；反代可改写转发头 |
| 认证 | zhixu 账号密码、JWT、平台设备限额、被踢提示 | access token 无短 TTL/刷新；api_key 长期有效；`device_id` 可复制；无设备公钥/证明 |
| 客户端存储 | 本地 SQLite、APK 沙箱、Electron `contextIsolation` | 明文存 key；插件无沙箱；备份/root/共享电脑；`contextIsolation` 不防本机用户 |
| 网关 | key→用户映射、可能已有基础限流（服务端未知） | 无会话/设备身份；无多 IP/并发/用量异常检测；无审计归因；无按设备配额 |
| 运营 | 设备上限、踢人、账号封禁（人工） | 缺自动风险处置、告警、用户可见的会话管理、泄露后的快速吊销流程 |

**威胁模型结论**：把“客户端”当作**完全不可信**。任何“客户端能自己用”的秘密，都应视为“攻击者也能用”；安全设计必须建立在**服务端托管 + 短期凭据 + 设备/会话绑定 + 限额与检测**之上。

---

## 3. 方案对比与行业做法

### 3.1 方案对比表

> 成本按“1 名熟悉本仓库的后端 + 1 名客户端”估算；效果指“对提取后直接使用 / 反代白嫖 / 重放”的综合效果，不是“能否 100% 防住”（没有方案能）。

| 方案 | 成本（人日 / 改动面） | 效果（提取 / 反代 / 重放） | 对现有架构的改动 | 是否伪安全 | 阶段 |
|---|---|---|---|---|---|
| **短期 access + gateway token，服务端托管长期 key** | 服务端 5–7 + 客户端 4–5；改动中 | **高**：提取到的最多 15 min 有效；根除长期 key | 中：登录响应/网关鉴权/客户端存储 | 否 | **P0** |
| **refresh token 轮换 + 重用检测** | 2–3；改动小 | **高**：refresh 泄露一次即被发现/吊销；配合短 TTL | 小：新增 `/auth/refresh` + 表 | 否 | **P0** |
| **设备绑定（服务端 device_id + 公钥 + Play Integrity）** | 5–8；改动中 | **高（Android）/ 中（桌面）**：复制 token 换设备不可用 | 中：设备注册、证明、网关校验 | 否 | **P1** |
| **每请求 DPoP（硬件/OS 私钥）** | 3–5；改动中 | **中高**：只偷 Bearer 不能重放；反代转发困难 | 中：客户端密钥 + 网关验签 | 否（单独用不够） | **P1/P2** |
| **HMAC + timestamp + nonce（每会话 key）** | 2–4；改动小 | **中**：防网络重放/转发；不防本地库整体被拷 | 小：签名头 + nonce 表 | 否（固定 key 才是伪安全） | **P1** |
| **反代检测 / 风险评分（多 IP、并发、用量、UA）** | 3–5；改动小 | **中**：能发现/限速/封禁，不能阻止首次使用 | 小：统计、规则、告警 | 否 | **P1** |
| **配额 / 限速 / 自动封禁** | 2–3；改动小 | **中**：把单次泄露损失限制在预算内 | 小：网关中间件 | 否 | **P0** |
| **TLS pinning / 证书固定** | 1–2；改动小但运维风险 | **低–中**：只防 MITM；不防提取；可被 Frida 绕过 | 小（但自部署域名/证书轮换会误伤） | 单独当唯一防线 = 伪安全 | P2（官方域名） |
| **客户端加固（混淆/字符串加密/反调试）** | 2–5；改动中 | **低**：只提高逆向时间；不改变“能用即可提取” | 中：构建/维护成本 | 单独当防线 = 伪安全 | P2 |
| **审计 / 请求级水印** | 1–2；改动小 | **低–中**：可追责/威慑，不能阻止 | 小：日志字段 | 否（内容水印单独用 = 伪安全） | **P0/P1** |
| **本地加密存储（固定内置密钥）** | 0.5–1；改动小 | **极低**：解密逻辑也在客户端；插件/恶意软件可调用 | 小 | **是** | 不做 |
| **客户端自生成 device_id 当绑定** | 0.5；改动小 | **极低**：文件可复制 | 小 | **是** | 不做 |
| **固定 HMAC / 内置共享密钥** | 0.5；改动小 | **极低**：等于换一种 Bearer | 小 | **是** | 不做 |
| **自研全量加密协议 / 所有请求自定义信封** | 10+；改动大 | **低–中**：密钥仍在客户端；破坏兼容；收益不匹配 | 大 | 单独用收益很低 | 不做 |

**按成本/收益排序的采用顺序**：

1. **先做 P0：短期 token + refresh 轮换 + 配额限速 + 审计**。这一步把“长期 key 直接白嫖”变成“15 分钟 + 限额 + 可追责”，是收益最大、风险最低的。
2. **再做 P1：设备绑定 + 反代检测 +（DPoP 或 HMAC）**。Android 用 Play Integrity + DPoP；桌面先用 HMAC/DPAPI 并接受较低保证。
3. **最后做 P2**：TLS pinning、客户端加固、硬件证明、插件隔离。它们是纵深/威慑，不是根因修复。

**结论**：**只有“服务端托管长期 key + 客户端短期令牌”是根因修复**；设备绑定/签名/检测/配额是“泄露后的损失控制”；加密/混淆/pinning 是“提高门槛”；固定密钥/自生成 device_id 是伪安全。

### 3.2 行业做法：长期 key 不进客户端

#### 3.2.1 主流 API 厂商的态度

- **OpenAI**：官方明确“**切勿在浏览器或移动应用等客户端环境中部署你的密钥**……请求应始终通过你自己的后端服务器路由，以确保 API key 安全。”同时建议 key 设置过期时间、轮换、监控用量、设消费上限、IP allowlist。([OpenAI: Best practices for API key safety](https://help.openai.com/en/articles/5112595-best-practices-for-api-key-safety))
- **Anthropic**：把 API key 比作“账号的信用卡号”，泄露会以你的名义产生费用；建议监控用量、设消费上限、按用途分 key、定期轮换（例如 90 天）、用 KMS/加密 secret 存储。([Anthropic: API key best practices](https://support.claude.com/en/articles/9767949-api-key-best-practices-keep-your-keys-safe-and-secure))
- **Stripe**：publishable key 可以放网页/App，**secret key 必须留在服务端**；泄露会导致未授权扣款、客户数据访问或集成被破坏。([Stripe: Best practices for managing secret API keys](https://docs.stripe.com/keys-best-practices))
- **Google Cloud**：标准 API key **不认证 principal**，只把请求关联到项目做计费和配额；API key 随请求发送，容易受 MITM 影响，安全性低于短期 token/签名请求。([Google Cloud: Manage API keys](https://docs.cloud.google.com/docs/authentication/api-keys?hl=en)；[Google Cloud API Gateway: Use API Keys](https://docs.cloud.google.com/api-gateway/docs/authenticate-api-keys))

**结论**：这些厂商的产品设计（以及它们对开发者的要求）都是“**长期 key 只在服务端；客户端要么走你的后端，要么拿短期、受限的临时凭据**”。

#### 3.2.2 客户端直连的例外：短期临时凭据

不是所有场景都必须“所有流量回后端”。行业里被接受的例外是**服务端铸短期 token 给客户端直连**，例如 OpenAI Realtime 的 client secret：

- 官方定义：“Client secrets are **short-lived tokens** that can be passed to a client app … without leaking your main API key”，默认 TTL **600 秒**，可配置 10–7200 秒。([OpenAI: Create client secret](https://developers.openai.com/api/reference/resources/realtime/subresources/client_secrets/methods/create))
- 关键点：短期 token 由**后端**用长期 key 铸；TTL 很短；可附加 session 配置；泄露窗口有限。

这正好对应知拾的 LLM/OCR：**不需要改 OpenAI 兼容协议**，只需要把“长期 `sk-zhixu-...`”换成“网关签发的短期 `gateway_token`”，网关仍是 OpenAI 兼容的 Bearer。

#### 3.2.3 OAuth / 原生客户端 / 桌面端的标准结论

- **RFC 8252（OAuth 2.0 for Native Apps）**：原生 App 是 **public client**；“statically included shared secret”不能当机密，因为任何一个用户都能检查自己的副本；不应要求 native app 用共享 client secret 做客户端认证。([RFC 8252 §8.5](https://www.rfc-editor.org/rfc/rfc8252.html))
- **RFC 9700（OAuth 2.0 Security BCP，2025）**：public client 的 refresh token **必须**做发送方约束（sender-constrained）或 **refresh token rotation**；access token 建议用 mTLS 或 **DPoP** 做发送方约束，防止被盗 token 重放。([RFC 9700 §2.2](https://www.rfc-editor.org/rfc/rfc9700.html))
- **DPoP（RFC 9449）**：用客户端持有的非对称私钥对每个请求签名，服务端把 token 绑定到公钥指纹（`cnf.jkt`）；被盗的 Bearer token 离开私钥就不能用，是比“固定 HMAC 密钥”更干净的方案。([RFC 9449](https://www.rfc-editor.org/rfc/rfc9449.html))
- **Microsoft Windows App SDK 文档**：“**Desktop apps are public clients and must not embed client secrets.** … A native desktop app cannot protect a client secret from extraction — use the public client pattern with PKCE instead.”([Microsoft: Implement OAuth 2.0 in Windows apps](https://learn.microsoft.com/en-us/windows/apps/develop/security/oauth2))
- **Electron 官方安全指南**：Electron 应用拥有比浏览器大得多的权限；`contextIsolation`/sandbox 的目的是隔离**不可信内容**，不是把秘密藏在本机用户之外。([Electron: Security](https://www.electronjs.org/docs/latest/tutorial/security))

**对知拾的含义**：客户端（Python 后端 / Electron / APK）本质上都是 public client。**不要把“客户端密钥”当秘密**；把长期凭据留在 zhixu；客户端只持短期 token + 可轮换 refresh。

#### 3.2.4 移动端/桌面端常见做法

| 平台 | 常见做法 | 知拾可用性 |
|---|---|---|
| Android | 短期 token + **Play Integrity** 证明“真机/真 App”；敏感操作加 **Android Keystore** 硬件密钥做 DPoP；root 检测只作风险信号 | 高。已有 APK 形态；Play Integrity 需要 Google Cloud 项目与 Play 分发（侧载可用 classic/带 project number） |
| iOS | **App Attest / DeviceCheck**；Keychain 存 refresh | 目前无 iOS 客户端，未来可复用同一套服务端模型 |
| Windows 桌面 | 没有 Play Integrity 对等物；常见做法是代码签名 + 自动更新 + DPAPI 保护本地 key + 服务端风控 + 配额；企业场景才用 TPM/Azure Attestation/MDM | 中低。桌面只能“提高门槛 + 降损”，不能声称强设备证明 |
| 跨平台 App | 代理到自家后端；短期 token；设备注册；证书固定作为纵深 | 高。最符合知拾现状：网关本来就是 zhixu 自家服务 |

**平台证明的边界**：

- Play Integrity 返回的是“设备/应用完整性判定”，**不是稳定的设备 ID**；它证明“这次请求来自真机上的真 App”，需要服务端用 nonce 防重放，再和自己的设备注册表/公钥绑定。([Play Integrity verdicts](https://developer.android.com/google/play/integrity/verdicts?hl=en))
- **SafetyNet Attestation 已于 2022 年弃用、2025 年 1 月完全关闭**，应使用 Play Integrity。([SafetyNet deprecation](https://developer.android.com/privacy-and-security/safetynet/deprecation-timeline?hl=en))
- Play Integrity 默认 **10,000 次/天** 配额（classic 与 standard 共享），需要更高要申请提额。([Play Integrity setup](https://developer.android.com/google/play/integrity/setup?hl=en)) 所以**不要每个请求都验**：登录/刷新/风险挑战时验一次即可。
- Windows 上 TPM/Azure Attestation 主要面向企业/MDM/机密计算，不是普通 Electron 消费应用可低成本接入的方案；不要为了“对齐 Android”硬造一个假证明。([Microsoft Azure Attestation](https://learn.microsoft.com/en-us/azure/attestation/overview))
- 客户端加固（混淆、反调试、字符串加密）的官方定位也是“提高逆向成本”，OWASP MASVS-RESILIENCE 明确说“**缺少这些措施本身不构成漏洞**”，它们是纵深，不是安全边界。([OWASP MASVS-RESILIENCE](https://mas.owasp.org/MASVS/11-MASVS-RESILIENCE/))

---

## 4. 推荐方案详述

### 4.1 目标架构：谁持有 key

```
┌───────────────────── 用户设备（不可信） ─────────────────────┐
│  WebView / UI                                                   │
│    │ 本地 Cookie 会话（本地后端鉴权）                            │
│    ▼                                                            │
│  知拾本地 Python 后端（FastAPI）                                │
│   ├─ access_token      15 min，内存 + 加密缓存                  │
│   ├─ gateway_token     15 min，内存（LLM/OCR 用）               │
│   ├─ refresh_token     30 d，OS keystore / DPAPI 加密后落库      │
│   └─ device_key        Android Keystore / DPAPI（P1）           │
│         │ HTTPS + Bearer + 设备头/DPoP                          │
└─────────┼───────────────────────────────────────────────────────┘
          ▼
┌───────────────────── zhixu（可信） ──────────────────────────────┐
│  /api/v1/auth/token       登录 → access + gateway + refresh      │
│  /api/v1/auth/refresh     轮换 → 新三元组                         │
│  /api/v1/auth/logout      吊销会话族                              │
│  /api/v1/sync/* 等        校验 access_token（aud=zhixu-api）       │
│  /v1/chat/completions     校验 gateway_token（aud=zhixu-gateway）  │
│  /v1/ocr                  同上 + OCR 页数额度                     │
│  PostgreSQL：sessions / refresh / devices / usage / audit         │
│  上游 LLM / OCR key：只在服务端/KMS，永不下发                     │
└───────────────────────────────────────────────────────────────────┘
```

| 角色 | 持有 | 不持有 |
|---|---|---|
| zhixu 服务端 | 上游 LLM/OCR key、JWT 签名私钥、refresh token 哈希、设备公钥、用量/审计 | 用户明文密码（只存哈希） |
| 知拾本地后端 | 短期 access/gateway token、refresh token（加密）、设备私钥/DPAPI key | 长期 `sk-zhixu-...` 网关 key |
| WebView / 前端 | 本地会话 Cookie | 任何 zhixu token 明文（前端接口只回状态） |
| 第三方插件 | 只能访问插件自己的数据（目标） | 本地账号库/凭据（目标；当前不满足，见 §7） |

**请求链路（目标态）**：

1. 用户在客户端登录 zhixu（邮箱/密码；未来可换成 OAuth/设备码）。
2. zhixu 校验密码 + 设备信息（+ 可选 Play Integrity），创建/复用 `auth_session`，返回：
   - `access_token`（aud `zhixu-api`，15 min）
   - `gateway_token`（aud `zhixu-gateway`，15 min）
   - `refresh_token`（opaque，30 d，rotating）
   - `llm_base_url`、`device_id`、`session_id`、`expires_in`
3. 本地后端把 refresh 加密存 OS keystore/DPAPI；access/gateway 放内存，必要时加密缓存以便重启。
4. 同步/业务请求带 `Authorization: Bearer <access_token>`；LLM/OCR 带 `Authorization: Bearer <gateway_token>` + `X-Zhixu-Device-Id` + `X-Zhixu-Session-Id`。
5. 网关校验 JWT 签名、`aud`、`exp`、`jti`、`sid` 未吊销、`did` 与请求头/设备注册一致；做配额/并发/风险检查；写 usage/audit；再转发上游。
6. 到期前 5 分钟本地后端用 refresh 换新三元组；refresh 一次性、旧 token 标记已用，**重用即吊销整个会话族**。
7. 用户登出/丢设备/风控挑战：服务端吊销 `session` 或 `family`，网关在 TTL 内（理想 < 30 s 缓存）拒绝旧 token。

### 4.2 令牌模型

#### 4.2.1 Token 一览

| 令牌 | 格式 | TTL | 存放 | 受众 | 吊销 | 关键字段 |
|---|---|---|---|---|---|---|
| `access_token` | JWT（ES256/EdDSA，`kid`） | **15 min** | 本地后端内存；可选加密缓存 | `zhixu-api` | 按 `sid`/`jti` 吊销；短 TTL 自然过期 | `sub`、`sid`、`did`、`scope`、`iat`、`exp`、`jti` |
| `gateway_token` | JWT（同上） | **15 min** | 本地后端内存（LLM/OCR 用） | `zhixu-gateway` | 同上；网关按 `sid` 检查会话 | 同上 + `quota`、可选 `cnf.jkt`（DPoP） |
| `refresh_token` | 32 字节随机，base64url | **30 d**（滑动，绝对上限 90 d） | OS keystore / DPAPI 加密；服务端只存 SHA-256 | 仅 `/auth/refresh` | 轮换；重用检测吊销族；登出/丢设备吊销 | `token_hash`、`family_id`、`sid`、`device_id`、`expires_at`、`used_at` |
| `device_key`（P1） | EC P-256 私钥；Android Keystore/DPAPI | 长期（设备生命周期） | 硬件/OS 保护；服务端存公钥 JWK | DPoP 证明 | 设备注册吊销 | `jkt`（JWK thumbprint）、平台、机型、App 证书摘要 |
| `session_sig_key`（P1 备选） | 32 字节随机 | 15–30 min，随 refresh 轮换 | 本地后端内存/加密缓存 | HMAC 请求签名 | 随会话吊销 | 仅用于 HMAC 方案；**不是长期密钥** |

#### 4.2.2 JWT claims（示例）

`access_token`：

```json
{
  "iss": "https://api.zhixu.app",
  "sub": "u_123",
  "aud": "zhixu-api",
  "sid": "sess_7f3c...",
  "did": "dev_9a1b...",
  "scope": "sync:rw profile:r",
  "iat": 1790000000,
  "exp": 1790000900,
  "jti": "at_4f2a..."
}
```

`gateway_token`：

```json
{
  "iss": "https://api.zhixu.app",
  "sub": "u_123",
  "aud": "zhixu-gateway",
  "sid": "sess_7f3c...",
  "did": "dev_9a1b...",
  "scope": "llm:chat llm:ocr",
  "quota": {
    "daily_cost_micros": 2000000,
    "max_concurrency": 2
  },
  "cnf": { "jkt": "NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs" },
  "iat": 1790000000,
  "exp": 1790000900,
  "jti": "gt_8b31..."
}
```

> `cnf.jkt` 是可选的 DPoP 绑定；P0 可先不实现，P1 加。`quota` 只是服务端配额快照，**限额以服务端数据库为准**，不能信任客户端。

**生命周期状态**：

```
issued ──使用──► active ──到期前5min──► refresh ──► 旧 refresh 标记 used / 新 refresh issued
   │                 │                                      │
   │                 └──登出/丢设备/风险──► revoked ◄────────┘
   └──超过 exp────────────────────────────► expired（只能重新登录）
```

- access/gateway 无状态、短 TTL；吊销通过 `sid` 吊销表/缓存即时生效。
- refresh 有状态；每次使用都轮换；`used_at` + `replaced_by` 构成族链，重用即整族吊销。
- 设备注册独立于 token；设备吊销后，该设备所有 session/token 一并失效。

#### 4.2.3 为什么 access 和 gateway 分开

- **受众隔离**：业务 API 拒绝 `aud=zhixu-gateway` 的 token；网关拒绝 `aud=zhixu-api` 的 token。即使一个泄露，也不能跨面使用。
- **独立限流/计费**：网关按 `sid` 计费，业务 API 不产生模型成本。
- **独立吊销**：可以只冻结网关 token（例如风控），不影响用户同步。
- **兼容 OpenAI 协议**：网关仍然只认 `Authorization: Bearer`，不需要改 LLM 请求体。

> 如果 zhixu 的 API 与网关是同一个进程/同一个信任域，也可以简化成**一枚 15 分钟 access token，`aud` 同时包含两者**；但长期看建议按上面拆开，尤其是网关要独立部署/独立扩容时。

#### 4.2.4 Refresh token 轮换与重用检测

```text
refresh(raw) → 服务端:
  hash = sha256(raw)
  row = SELECT * FROM auth_refresh_tokens WHERE token_hash = hash
  if row is None: 401 REFRESH_INVALID
  if row.expires_at < now: 401 REFRESH_EXPIRED
  if row.used_at is not None:
      # 重用：要么是攻击者，要么是客户端并发 bug
      if now - row.used_at <= 30s and same device and same session:
          # 幂等窗口：返回上一次替换出的三元组（避免并发刷新误伤）
          return cached_replacement(row)
      revoke_family(row.family_id, reason="refresh_reuse")
      # 同时写安全事件、通知用户
      401 REFRESH_REUSED
  new = issue_tokens(row.user_id, row.session_id, row.device_id)
  UPDATE auth_refresh_tokens SET used_at=now, replaced_by=sha256(new.refresh)
  INSERT auth_refresh_tokens(new)
  return new
```

约束：

- refresh 必须**一次性**；每次刷新都返回新 refresh。
- **重用检测的代价**：谁先用了被偷的 refresh，谁就“赢”；正常用户下一次刷新会触发重用并导致整族吊销（强制重新登录 + 安全提示）。这是安全优先的取舍，但必须把提示文案做好。
- 绝对过期（90 d）强制重新登录，避免无限续期。
- refresh 请求必须带 `device_id` + 设备证明（DPoP/HMAC）；IP 变化只做风险评分，不硬拒（移动网络切换）。
- 服务端只存哈希，永不存明文 refresh。
- 并发刷新用**单飞锁** + 30 秒幂等窗口；否则两个线程同时刷新会触发“重用”误杀。

### 4.3 服务端数据模型（zhixu PostgreSQL 设计）

> 下面是**建议字段**，不是现有表结构；具体迁移用 alembic。

```sql
-- 现有 auth_sessions 扩列（字段名可调整；若已有同名列则只补缺列）
ALTER TABLE auth_sessions ADD COLUMN device_id        text;
ALTER TABLE auth_sessions ADD COLUMN platform         text;   -- android / windows / web
ALTER TABLE auth_sessions ADD COLUMN device_model     text;
ALTER TABLE auth_sessions ADD COLUMN os_version       text;
ALTER TABLE auth_sessions ADD COLUMN app_version      text;
ALTER TABLE auth_sessions ADD COLUMN client_version   int;
ALTER TABLE auth_sessions ADD COLUMN device_key_jkt   text;   -- DPoP 公钥指纹
ALTER TABLE auth_sessions ADD COLUMN attestation      text;   -- none/play_basic/play_device/play_strong
ALTER TABLE auth_sessions ADD COLUMN last_ip          inet;
ALTER TABLE auth_sessions ADD COLUMN last_seen_at     timestamptz;
ALTER TABLE auth_sessions ADD COLUMN risk_score       int NOT NULL DEFAULT 0;
ALTER TABLE auth_sessions ADD COLUMN revoked_at       timestamptz;
ALTER TABLE auth_sessions ADD COLUMN revoke_reason    text;

-- refresh token：只存哈希，按族吊销
CREATE TABLE auth_refresh_tokens (
  token_hash     bytea PRIMARY KEY,              -- sha256(raw)
  user_id        uuid NOT NULL,
  session_id     uuid NOT NULL REFERENCES auth_sessions(id) ON DELETE CASCADE,
  family_id      uuid NOT NULL,
  device_id      text NOT NULL,
  issued_at      timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  used_at        timestamptz,
  replaced_by    bytea,
  ip             inet,
  user_agent     text
);
CREATE INDEX ix_refresh_session ON auth_refresh_tokens(session_id);
CREATE INDEX ix_refresh_family  ON auth_refresh_tokens(family_id);

-- 设备注册：服务端签发的 device_id + 公钥 + 证明状态
CREATE TABLE device_registrations (
  device_id        text PRIMARY KEY,             -- 服务端生成，不用客户端 UUID
  user_id          uuid NOT NULL,
  platform         text NOT NULL,
  model            text,
  app_version      text,
  public_key_jwk   jsonb,                        -- DPoP 公钥
  key_thumbprint   text,                         -- cnf.jkt
  attestation      text,                         -- play_strong/play_device/none/...
  attestation_at   timestamptz,
  first_seen_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at     timestamptz,
  revoked_at       timestamptz
);
CREATE INDEX ix_device_user ON device_registrations(user_id);

-- 用量聚合 + 审计（审计不要存 prompt 原文）
-- 注：按 user+device+day 聚合；per-session 的并发/小时用量放 Redis/内存，不放大表。
CREATE TABLE gateway_usage_daily (
  user_id          uuid NOT NULL,
  device_id        text NOT NULL,
  day              date NOT NULL,
  requests         int NOT NULL DEFAULT 0,
  prompt_tokens    bigint NOT NULL DEFAULT 0,
  completion_tokens bigint NOT NULL DEFAULT 0,
  ocr_pages        int NOT NULL DEFAULT 0,
  cost_micros      bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, device_id, day)
);

CREATE TABLE gateway_audit_log (
  id               bigserial PRIMARY KEY,
  ts               timestamptz NOT NULL DEFAULT now(),
  user_id          uuid NOT NULL,
  session_id       uuid,                          -- legacy_key 可为空
  device_id        text,
  auth_kind        text NOT NULL,                 -- jwt / legacy_key
  token_jti        text,                          -- legacy_key 可为空
  key_prefix       text,                          -- 旧 key 迁移期：sk-zhixu-xxxx
  ip               inet,
  asn              text,
  user_agent       text,
  path             text,
  model            text,
  prompt_tokens    int,
  completion_tokens int,
  cost_micros      bigint,
  latency_ms       int,
  risk_flags       text[],                        -- 命中的规则 id
  request_id       text
);
CREATE INDEX ix_audit_user_ts ON gateway_audit_log(user_id, ts);
CREATE INDEX ix_audit_jti     ON gateway_audit_log(token_jti);

-- HMAC 方案（P1 备选）的 nonce 去重；用 Redis 更合适，没有 Redis 就用 PG + TTL 清理
CREATE TABLE gateway_nonces (
  session_id  uuid NOT NULL,
  nonce       text NOT NULL,
  expires_at  timestamptz NOT NULL,
  PRIMARY KEY (session_id, nonce)
);

-- 旧 api_keys 不再存明文
ALTER TABLE api_keys ADD COLUMN key_hash   bytea;   -- HMAC-SHA256(pepper, key)
ALTER TABLE api_keys ADD COLUMN prefix     text;    -- sk-zhixu-xxxx
ALTER TABLE api_keys ADD COLUMN last_used_at timestamptz;
ALTER TABLE api_keys ADD COLUMN revoked_at  timestamptz;
ALTER TABLE api_keys ADD COLUMN created_via text;   -- console/legacy/login
ALTER TABLE api_keys ADD COLUMN expires_at  timestamptz;
```

**关键原则**：

- 上游 LLM/OCR key 放 KMS/环境变量/密钥管理服务，**只允许网关服务进程读**；不写进数据库明文、不写进日志。
- 旧 `api_keys` 用哈希 + 前缀查表；撤销即 `revoked_at`；不再返回明文。
- 审计日志记录 `jti/prefix/device/ip/asn/usage`，**不记录 prompt/response 原文**；需要排障时用 `request_id` 关联短期调试开关。
- 用量表按天聚合，明细保留 30–90 天（按隐私政策），聚合保留 1 年。

### 4.4 接口设计（zhixu）

#### 4.4.1 端点清单

| 方法 | 路径 | 认证 | 用途 |
|---|---|---|---|
| POST | `/api/v1/auth/token` | 邮箱/密码 + 设备头 | 登录；返回 access + gateway + refresh + device/session |
| POST | `/api/v1/auth/refresh` | refresh token + 设备证明 | 轮换三元组；重用检测 |
| POST | `/api/v1/auth/logout` | refresh token 或 access token | 吊销当前会话族 |
| GET | `/api/v1/auth/sessions` | access token | 列出本账号活跃设备/会话（供设置页） |
| DELETE | `/api/v1/auth/sessions/{sid}` | access token（敏感操作建议再验证密码） | 吊销指定会话 |
| POST | `/api/v1/auth/sessions/revoke-all` | 密码 + 可选 MFA | 全端下线（改密/丢设备） |
| POST | `/api/v1/auth/device/attest` | access token + Play Integrity token + 公钥 | P1：注册/刷新设备证明 |
| GET | `/api/v1/auth/gateway/usage` | access token | 返回今日/本月用量、剩余配额、并发上限（给客户端展示） |
| POST | `/api/v1/auth/session/upgrade` | **推荐**旧 access token；旧 api_key 仅在迁移期、要求设备信息且一次性 | P0 迁移：换新令牌并吊销旧 key；有风险，建议仅短期开放、严格限流 |
| POST | `/api/v1/api-keys` | **仅控制台/服务账号** | 不再对普通客户端开放；返回一次明文后只存前缀+哈希 |
| POST | `/v1/chat/completions` | gateway_token | 现有 OpenAI 兼容路径；网关校验后转发 |
| POST | `/v1/ocr` | gateway_token | 现有 OCR 路径；计页数、限流 |

> 网关路径沿用现状（`llm_base_url` 已带 `/v1`）；**不要求改 OpenAI 兼容协议**，只换 Bearer 的含义。

#### 4.4.2 登录响应（新客户端）

```json
{
  "access_token": "eyJhbGciOiJFUzI1NiIsImtpZCI6IjIwMjYtMTIifQ...",
  "token_type": "bearer",
  "expires_in": 900,
  "gateway_token": "eyJhbGciOiJFUzI1NiIsImtpZCI6IjIwMjYtMTIifQ...",
  "gateway_expires_in": 900,
  "refresh_token": "3Jk9...（32 字节 base64url）",
  "refresh_expires_in": 2592000,
  "llm_base_url": "https://api.zhixu.app/v1",
  "device_id": "dev_9a1b7c...",
  "session_id": "sess_7f3c...",
  "api_key": null,
  "attestation_required": false
}
```

- **新客户端**（带 `X-Zhixu-Client: zhishi/1.4.0` 且 `X-Zhixu-Client-Version: 2`）不接收、不保存 `api_key`。
- **旧客户端**（无版本头）为兼容可继续返回 `api_key`，但服务端标记 `created_via=legacy`、加短过期、降低配额，并在响应头给弃用提示；60 天后关闭。**不能长期保留旧行为**，否则新客户端升级了、旧客户端仍在漏。
- 前端（WebView）**永远不接收** access/gateway/refresh；本地后端只向前端返回 `gateway_ready`、`expires_at`、`usage` 等状态。

#### 4.4.3 Refresh 请求/响应

```http
POST /api/v1/auth/refresh HTTP/1.1
Content-Type: application/json
X-Zhixu-Device-Id: dev_9a1b7c...
DPoP: eyJ0eXAiOiJkcG9wK2p3dCIs...

{"refresh_token": "3Jk9...", "device_id": "dev_9a1b7c..."}
```

```json
{
  "access_token": "...",
  "expires_in": 900,
  "gateway_token": "...",
  "gateway_expires_in": 900,
  "refresh_token": "new...",
  "refresh_expires_in": 2592000,
  "session_id": "sess_7f3c..."
}
```

错误码（建议统一）：

| HTTP | code | 含义 | 客户端动作 |
|---|---|---|---|
| 401 | `TOKEN_EXPIRED` | access/gateway 过期 | 先 refresh，再重试一次 |
| 401 | `TOKEN_INVALID` | 签名/受众/格式不对 | 清 token，重新登录 |
| 401 | `SESSION_REVOKED` | 会话被踢/被吊销 | 标记 `revoked`，提示“已在其他设备登录/已下线” |
| 401 | `REFRESH_EXPIRED` / `REFRESH_INVALID` | refresh 过期/无效 | 清 token，重新登录 |
| 401 | `REFRESH_REUSED` | refresh 重用，族已吊销 | 清 token，提示安全事件，重新登录 |
| 403 | `DEVICE_MISMATCH` | token 的 did 与请求头/设备注册不一致 | 清 token，重新登录；上报安全事件 |
| 403 | `ATTESTATION_REQUIRED` | 需要 Play Integrity/设备证明 | 触发证明流程；失败则降级/限制 |
| 403 | `RISK_CHALLENGE` | 风控要求二次验证 | 重新登录/设备证明；不要无限重试 |
| 429 | `RATE_LIMITED` | 速率超限 | 退避；显示人话 |
| 429 | `CONCURRENCY_LIMIT` | 并发超限 | 排队/重试；不要并发重试风暴 |
| 429 | `DAILY_QUOTA_EXCEEDED` | 日配额用完 | 提示明日再来/升级套餐；可回退本地模型 |
| 413 | `PAYLOAD_TOO_LARGE` | OCR 文件过大 | 提示压缩（现有 200MB 限制） |

#### 4.4.4 网关请求头与校验顺序

```http
POST /v1/chat/completions HTTP/1.1
Authorization: Bearer <gateway_token>
X-Zhixu-Device-Id: dev_9a1b7c...
X-Zhixu-Session-Id: sess_7f3c...
X-Zhixu-Client: zhishi/1.4.0 (android 14; sdk 34)
X-Zhixu-Client-Version: 2
DPoP: <proof jwt>            # P1
Content-Type: application/json
```

服务端校验顺序（任何一步失败都**不进上游**）：

```python
def authenticate_gateway(req):
    claims = verify_jwt(req.bearer, audience="zhixu-gateway", jwks=cache)
    if claims.exp < now: raise 401("TOKEN_EXPIRED")
    sess = get_session(claims.sid)
    if sess is None or sess.revoked_at: raise 401("SESSION_REVOKED")
    if get_device(claims.did) is None: raise 403("DEVICE_MISMATCH")
    if req.headers.get("X-Zhixu-Device-Id") != claims.did: raise 403("DEVICE_MISMATCH")
    if req.headers.get("X-Zhixu-Session-Id") != claims.sid: raise 403("DEVICE_MISMATCH")
    if claims.cnf: verify_dpop(req, claims)      # P1
    enforce_quota(claims.sub, claims.sid, claims.did)   # 配额/并发/速率/预算
    audit(claims, req)                           # 先记账再放行
```

> **不要用请求头当身份**。身份只来自 JWT 的 `sub/sid/did`；请求头只做一致性校验（防反代/拼装请求）。反代可以伪造头，但改不了 JWT 签名。

**业务 API 的校验点**（`/api/v1/sync/*` 等）：同样校验 JWT 签名、`aud=zhixu-api`、`exp`、`sid` 未吊销；但不做模型配额，只做账户级限流。它和网关共用同一套 `sid` 吊销状态，**登出/封禁时两边一起失效**。

#### 4.4.5 旧 `api_key` 的兼容与退役

- 服务器同时支持“JWT gateway token”和“legacy api_key”一段时间，用 feature flag 控制；legacy key 只允许 `llm:chat/llm:ocr`，**不允许铸新 key**。
- legacy key 每次使用都记 `key_prefix`、`ip`、`asn`、`usage`，并按更严格的配额限流；异常时可直接吊销。
- 新客户端登录后删除本地 `api_key`；服务端在 `X-Zhixu-Client-Version >= 2` 时不再返回明文。
- 旧客户端会用 `POST /api-keys` 在“登录没给 key”时自建：**服务端必须按客户端版本拒绝**（例如 `X-Zhixu-Client-Version >= 2` → `403 CLIENT_KEY_CREATION_DISABLED`），否则新客户端代码删了、旧客户端还在造 key。
- 退役时间线：P0 上线后 30 天标记 deprecated，60 天停止新发，90 天 legacy key 全部失效并提示升级。给旧客户端一个可读的 401 `LEGACY_KEY_RETIRED`，避免静默失败。
- **新客户端连旧服务端（自部署/未升级）**：如果登录响应里没有 `refresh_token`/`gateway_token`，客户端应回退到旧 `api_key` 模式（否则直接不可用），同时在设置页提示“服务端版本较旧，无法启用新安全机制，请升级 zhixu”。这是兼容必需，但要显式暴露风险，不能静默降级。

### 4.5 每请求签名 / DPoP / HMAC

> 签名解决的是“**令牌被复制后的重放**”和“**反代转发**”，不是“客户端被完全控制后提取密钥”。要真正有效，签名私钥必须**不跟令牌放在一起**（Android Keystore / TPM/DPAPI 至少提高门槛）。

#### 4.5.1 推荐：DPoP（非对称、无共享秘密）

- 客户端首次登录时生成 EC P-256 密钥：
  - Android：`Android Keystore`，别名 `zhixu_device_key`；优先 StrongBox，失败回退 TEE；私钥**不可导出**。可要求用户认证（`setUserAuthenticationRequired`），但后台同步会受影响，建议仅高风险操作要求。
  - Windows：DPAPI 保护私钥（用户作用域），或用 CNG/TPM（P2）；**明确它不是硬件不可导出**，只提高门槛。
- 登录/设备注册时把公钥 JWK 发给服务端；服务端存 `public_key_jwk` 和 `jkt`。
- 每个网关请求带 `DPoP` proof（或仅在 refresh/高风险请求带，按性能取舍）：

```json
// header
{"typ": "dpop+jwt", "alg": "ES256", "jwk": {"kty": "EC", "crv": "P-256", "x": "...", "y": "..."}}
// payload
{
  "jti": "proof_...",
  "htm": "POST",
  "htu": "https://api.zhixu.app/v1/chat/completions",
  "iat": 1790000000,
  "exp": 1790000060,
  "ath": "base64url(sha256(gateway_token))"
}
```

- 服务端校验：签名、`htm/htu` 与真实请求完全一致、`iat` 在 ±120 s、`jti` 未用过（缓存 5 min）、`ath` 等于当前 token 哈希、`jkt` 等于 token 的 `cnf.jkt`。
- **收益**：只偷到 Bearer token 的攻击者无法重放；反代即使转发 token 也过不了 proof（除非它同时控制了设备私钥）。
- **上限**：root/Frida 可以驱动 App 的签名能力（“签名 oracle”），所以仍需 Play Integrity + 配额 + 风控。

#### 4.5.2 备选：HMAC + timestamp + nonce（成本更低）

如果没有条件做 Keystore/DPoP，P1 可先上 HMAC，但要说清它只防重放/转发，不防“本地库被整体拷走”：

- 登录/刷新时服务端下发 `session_sig_key`（32 字节，随 refresh 轮换）；客户端存内存/加密缓存。
- 请求头：

```http
X-Zhixu-Timestamp: 1790000000
X-Zhixu-Nonce: 9f2c1b7a4e6d8c03
X-Zhixu-Signature: base64url(HMAC-SHA256(session_sig_key, canonical))
```

- `canonical = method + "\n" + path + "\n" + timestamp + "\n" + nonce + "\n" + hex(sha256(body))`。
- 服务端：
  - `abs(now - timestamp) <= 120s`；
  - `nonce` 在 `(session_id, nonce)` 上 300 秒内唯一；
  - 常量时间比较签名；
  - `session_sig_key` 随 refresh 轮换，旧 key 保留 5 分钟处理在途请求。
- **refresh 请求本身也必须签名**（用当前 `session_sig_key`）；否则只偷到 refresh 的人可以直接换新 key。
- **不要**把 HMAC key 固定编译进 APK/Electron；固定 key = 伪安全（见 §7）。
- 如果客户端并发高，nonce 表用 Redis，别用 PG 热表；没有 Redis 时接受单机 PG + 定期清理。

#### 4.5.3 选择建议

| 场景 | 建议 |
|---|---|
| Android P1 | **DPoP + Keystore**；Play Integrity 在登录/挑战时做，不每请求做 |
| Windows P1 | 先 HMAC（session key 加密存 DPAPI）或 DPoP（DPAPI 私钥）；两者都承认“同用户恶意软件可绕过” |
| 只想防网络重放/反代转发 | HMAC 足够；但必须有短 TTL + 设备一致性 |
| 想防“本地 DB 被拷走” | 只有服务端托管 + 硬件密钥 + 配额/风控组合；HMAC 无用 |

### 4.6 设备绑定与平台证明

#### 4.6.1 绑定什么

| 绑定项 | 来源 | 用途 | 备注 |
|---|---|---|---|
| `device_id` | **服务端签发**（`dev_...`） | token/session 绑定，设备列表 | 不用客户端随机 UUID 当唯一依据（可复制）；迁移期可把现有 `X-Device-Id` 当 hint，但绑定以服务端签发值为准 |
| 平台/机型/OS/App 版本 | 登录头 + 服务端记录 | 风险评分、审计、兼容 | 现状已上报（`core/zhixu_client.py:182-198`） |
| 应用签名证书摘要 | Android `PackageManager`（P1） | 防改包/重打包 | 与 Play Integrity 的 `appIntegrity` 互相印证 |
| 设备公钥 `jkt` | 客户端生成、服务端注册 | DPoP、防复制 token | Android Keystore 不可导出；桌面 DPAPI 仅提高门槛 |
| Play Integrity verdict | Google Play（P1） | 真机/真 App 证明 | 有配额，按登录/挑战频次使用 |
| IP/ASN/UA | 请求头/连接信息 | 反代检测 | **不是身份**，只做风险信号 |

#### 4.6.2 Android：Play Integrity 的接入方式

**流程**：

1. 服务端在登录/设备注册时下发一次性 `nonce`（或客户端请求 `/auth/device/nonce`）。
2. App 调 Play Integrity（standard 或 classic）拿到 integrity token；如果是侧载/非 Play 分发，classic 请求要带 Cloud Project Number；standard 请求在 Play 外分发时也要带 project number。([Play Integrity standard request](https://developer.android.com/google/play/integrity/standard?hl=en)；[classic request](https://developer.android.com/google/play/integrity/classic?hl=en))
3. 客户端把 `integrity_token` + 公钥 JWK + 设备信息 POST 到 `/api/v1/auth/device/attest`。
4. 服务端用 Google Play 的 decode API 验证（service account），校验：`requestDetails.nonce` 一致、包名/证书摘要一致、时间新鲜、`appIntegrity`/`deviceIntegrity`/`accountDetails` 符合策略。
5. 服务端保存 verdict + 公钥，签发/绑定 `device_id` 与 session。

**判定策略（起点值，按成本调整）**：

| 证据 | 档位 | 权益 |
|---|---|---|
| `MEETS_STRONG_INTEGRITY`（Android 13+）+ `PLAY_RECOGNIZED` + 硬件密钥 DPoP | 高 | 完整额度、可 OCR 大文件、较长会话 |
| `MEETS_DEVICE_INTEGRITY` + `PLAY_RECOGNIZED` | 中 | 正常额度 |
| 仅 `MEETS_BASIC_INTEGRITY` 或 `UNEVALUATED` | 低 | 低额度、无高成本 OCR、频繁重新验证 |
| `appLicensingVerdict = UNLICENSED` | 低 | 低额度、提示从官方渠道安装 |
| 无证明 / 侧载 / 模拟器 | 最低 | 仅基础功能；高风险操作需重新登录/验证 |

**关键注意**：

- Play Integrity **不是设备唯一 ID**；不要拿它当 `device_id`。它只回答“这次请求的真实性”，要用服务端 nonce + 设备注册来防重放。
- 默认 10k 次/天，**按登录/挑战/每日一次验证**，不要每请求调用；否则用户量一大就超额。
- Android 13+ 的 verdict 依赖硬件安全信号；老设备/无 Play 服务的设备可能 `UNEVALUATED`，不能一刀切封禁——降级配额即可。
- 如果 APK 是侧载（自部署/开源用户），Play Integrity 可能拿不到 `PLAY_RECOGNIZED`；产品上要允许“低保证模式”，不能把自部署用户全部挡掉，但额度/功能要与官方渠道区分。

#### 4.6.3 Android：Keystore 硬件密钥（P2 加强）

- 生成 EC P-256 密钥于 TEE/StrongBox；`KeyGenParameterSpec` 设 `PURPOSE_SIGN`、`DIGEST_SHA256`、`setIsStrongBoxBacked(true)`（失败回退）。
- 用 Android Key Attestation 验证证书链到 Google root，检查 `attestationSecurityLevel` 为 TEE/StrongBox、`verifiedBootState` 等；服务端绑定公钥。
- 即使私钥不可导出，root/Frida 仍可把 App 当签名 oracle；所以它是**提高门槛**，不是绝对防护。

#### 4.6.4 Windows 桌面：没有对等方案，明确降级

- **不要假装** Windows 有 Play Integrity。Windows Hello/TPM/Azure Attestation 主要服务企业/MDM/机密计算；普通 Electron 消费应用接入成本高、覆盖差。
- 可做的：
  1. 代码签名（Authenticode）+ 自动更新验签/哈希；
  2. DPAPI（用户作用域）加密 refresh/私钥，至少防其他用户读取；
  3. 设备注册 + 会话绑定 + refresh 轮换 + 异常 IP/并发/用量检测；
  4. 更严格的桌面配额（例如桌面端 OCR 页数/并发低于 Android 高保证档）；
  5. 高风险操作（改密、查看/导出数据）要求重新输入密码。
- 结论：**桌面端的保证等级低于 Android**，这是产品可接受的风险；用“降损”而不是“强证明”兜底。

#### 4.6.5 设备数量/换设备策略

- 复用现有平台限额（安卓 2 / 桌面 1，`docs/architecture/zhishi-cloud-architecture.md:35-42`）；新设备登录踢掉同平台最旧会话，并给旧设备一个 `revoked` 提示（现有逻辑）。
- **换设备默认需要重新授权**：新设备 = 新 `device_id` + 新公钥 + 重新登录；不允许把旧设备的 token/DB 直接拷过去继续用（DPoP/设备绑定会拒绝）。
- 新增设备列表（`GET /auth/sessions`）：显示设备名/平台/最后活跃/IP 地区/当前设备，可单独下线；新设备登录给用户发通知（防账号被盗用）。
- 改密/疑似泄露 → `revoke-all`；新设备首次登录可要求邮箱验证码/设备证明（按风险）。
- 同一 `device_id` 出现在多个账号下 → 风险信号（设备农场/共享）。

### 4.7 反代检测规则

> 反代检测的价值是**发现和止损**，不是阻止。它必须和短 TTL、设备绑定、配额一起用；单独做检测，攻击者换个 IP 就绕了。

#### 4.7.1 两类反代，检测能力不同

**A. key/token 被提取后，攻击者自建转发服务直连网关**：网关能看到大量不同 IP/ASN/UA，**IP 维度有效**。

**B. 知拾本地后端被放到公网反代后面，多人共用**：所有请求从**同一个反代出口 IP** 到网关，IP 维度**失效**。此时：

- 网关只能看到“一个出口 + 一个会话/设备 + 很大的用量/并发”；
- 真正的修复在本地后端/产品层：**每个终端用户必须有自己的本地账号/zhixu 账号**，不能共享一个会话；本地 API 要加并发/速率限制；
- 对自部署用户，明确 ToS：一个账号一台设备/一个家庭，不允许作为公共服务转售；
- 对托管产品，走云端后端，每个用户独立会话，从架构上消除“一个本地后端服务多人”。

> **不要把“IP 检测”当成万能**。如果反代在客户端前面，网关看到的 IP 是反代出口；如果攻击者用住宅代理池，IP 也分散。规则要组合使用，并以配额/成本上限作为最后防线。

#### 4.7.2 规则表（起点阈值）

| 编号 | 信号 | 触发条件（起点值） | 动作 | 误伤说明 |
|---|---|---|---|---|
| S1 | 设备不一致 | token `did` ≠ 请求头 / 设备注册 | **403 拒绝**（硬） | 正常客户端不会发生；升级/迁移期用告警 |
| S2 | 会话已吊销 | `sid` 在吊销表/缓存 | **401 拒绝** | 无 |
| S3 | 同一 token 多 IP | 10 min 内 ≥3 个不同公网 IP，或 24 h 内 ≥6 个 | 评分 +40；二次触犯升档 | 移动网络切换/CGNAT 可能触发，先 challenge |
| S4 | 同一 /24 或 ASN 多 token | 10 min 内同一 /24（或同一 ASN）出现 ≥5 个不同 `sid` | 评分 +30；对相关账号限流 | 公司/学校 NAT；只降速不封 |
| S5 | 不可能旅行 | 连续请求地理距离 >800 km 且间隔 <30 min | 评分 +50 | VPN/代理会误判；要求 step-up |
| S6 | UA/客户端不一致 | 同一 token 出现 ≥2 种显著不同的 UA/客户端版本；或 UA 与注册平台不符 | 评分 +30 | 版本升级窗口；以 `X-Zhixu-Client` 为准 |
| S7 | 并发异常 | 同一 `sid` 同时 2 个以上流式请求（免费档 >1，付费档 >4） | **429 `CONCURRENCY_LIMIT`** | 用户多标签/重试；阈值按套餐调 |
| S8 | 速率/用量基线 | 请求/分钟 > 7 天同用户 p95 的 3 倍；或 token/小时 > 5 倍 | 评分 +30；限速 | 考试周/批量导入可能上升；先告警 |
| S9 | 配额突发 | 一个会话在 1 h 内花掉日预算的 60%；或 OCR >100 页/h | 评分 +40；降速/暂停高成本模型 | 大文件 OCR 合法；给提示 |
| S10 | 设备/账号扇入 | 同一 `device_id`/`jkt` 关联 >1 个账号；或同 IP 出现 >5 个账号登录 | 评分 +50；人工/自动审核 | 家庭共用设备；需申诉通道 |
| S11 | 机房 ASN | 请求来自云厂商/托管 ASN，且无 Play Integrity/DPoP | 评分 +20（不单独封） | 自建反代/服务器；只降额 |
| S12 | 无证明/证明过期 | Android 应有证明但 `UNEVALUATED`/过期 | 降档配额 + 触发重新证明 | 侧载/老设备；不要直接封 |
| S13 | TLS 指纹异常（可选） | JA3/JA4 与注册客户端长期不符 | 评分 +20 | 反代可伪装；实现成本高，P2 再做 |
| S14 | 缺少客户端头 | 新版本要求 `X-Zhixu-Device-Id/Session-Id`，缺失或格式错 | **403/400 拒绝** | 旧客户端兼容期白名单 |

#### 4.7.3 评分与处置阶梯

| 分数 | 处置 | 用户可见 |
|---|---|---|
| 0–29 | 正常；只记录 | 无 |
| 30–59 | 降速/降配额；要求设备证明/重新登录（step-up）；告警 | “为保护账号，请验证设备” |
| 60–89 | 429 `RISK_CHALLENGE`；暂停高成本模型/OCR 1 h；记录安全事件 | “请求异常，请稍后重试/完成验证” |
| ≥90 或硬规则 | 吊销会话族，暂停账号 24 h；人工复核；通知 | “账号存在异常使用，已暂停” |
| 重复/确认转卖 | 永久封禁 + 保留证据 + 必要时法律手段 | 按 ToS |

**原则**：

- **先 challenge，后封禁**；只有硬规则（设备不一致、会话吊销、明确多账号扇入）才立即拒绝。
- 每条规则都要有 `risk_flags` 写入审计，便于误伤申诉和阈值调优。
- 阈值必须按真实分布调，不要拍脑袋；先 shadow mode 跑 2 周，只告警不处置。
- 对移动网络/VPN/旅行/公司 NAT 做白名单/降级处理，不因 IP 直接永久封。

#### 4.7.4 数据与实现

- 计数：Redis（推荐）或 PG 窗口聚合；单机小规模可先用 PG 物化表。
- GeoIP/ASN：MaxMind GeoLite2 或云厂商 IP 库；记录 ASN/国家，不记录精确坐标（隐私）。
- 告警：同一用户 5 min 内命中 ≥3 条规则、或日成本超 80% 预算、或单会话并发异常 → 企业微信/邮件/值班。
- 反代识别辅助（可选）：要求 `X-Zhixu-Client` 格式严格、版本与 UA 一致；对同一 IP 的多个账号登录做聚类；对注册/登录做设备指纹（不追求唯一，只做风险）。
- **隐私合规**：IP/设备信息属于个人信息，需在隐私政策说明用途、保存期限、访问权限；审计日志访问要最小化。

### 4.8 吊销与密钥轮换

#### 4.8.1 吊销场景

| 场景 | 服务端动作 | 传播 | 客户端动作 |
|---|---|---|---|
| 用户主动登出 | 吊销当前 `sid` + refresh family；删除/标记 gateway token | 网关查 `sid` 吊销表（缓存 ≤30 s） | 清本地 token/refresh；提示已退出 |
| 丢设备/换机 | 用户在设置页下线旧设备；服务端吊销该 `sid` | 同上；旧设备下次请求 401 `SESSION_REVOKED` | 旧设备标记 `revoked`，提示重新登录 |
| 改密 | `revoke-all`（保留当前会话可选） | 立即写吊销；所有 access/gateway 失效 | 其他端重新登录 |
| refresh 重用 | 吊销整个 family + 记录安全事件 | 立即 | 当前端也退出，要求重新登录 |
| 检测到反代/转卖 | 吊销 family + 暂停账号 + 人工复核 | 立即 | 提示异常 |
| 网关 token 泄露（用户上报） | 吊销 `sid`；必要时轮换 JWT 签名 key | 网关 JWKS 缓存 5 min；短 TTL 兜底 | 重新登录 |
| 上游 provider key 泄露 | 服务端轮换上游 key（KMS） | 无需客户端感知 | 无 |
| 全站签名 key 泄露 | 紧急轮换 `kid`，旧 key 保留 ≤ 2×TTL 后停用 | JWKS 多 key 并存 | 自动通过 JWKS 拉新 key |

#### 4.8.2 JWT 签名与旧 key

- 用非对称签名（ES256/EdDSA），`kid` 标识；JWKS 端点 `GET /.well-known/zhixu-jwks.json`；网关缓存 5 min，支持多 key 并存。
- 常规轮换 90 天；紧急轮换立即，旧 key 只保留一个 TTL（15 min）以便在途请求完成。
- **不要**用 HS256 + 共享密钥在多个服务间分发（泄露面大、轮换麻烦）；除非只有单进程。
- 旧 `api_keys`：哈希存储（HMAC-SHA256 + pepper），前缀 `sk-zhixu-xxxx` 用于展示/审计；撤销即 `revoked_at`；禁止再返回明文。
- 上游 key：放 KMS/secret manager，按环境/用途分离，设置预算告警；不写代码/仓库/日志。

#### 4.8.3 泄露事件响应 Runbook（建议）

1. **发现**：告警（成本/并发/规则命中）或用户上报；确认 `sid/jti/prefix`。
2. **止血**：吊销 session family / legacy key；必要时暂停账号；网关拒绝该 `sid`。
3. **取证**：拉取 `gateway_audit_log`（jti、prefix、device、ip、asn、ua、usage）；不要动原始日志。
4. **评估**：影响范围（是否读数据/是否产生内容/是否涉及付费）；是否涉及其他账号。
5. **通知**：用户（站内信/邮件）、必要时合规/法务；说明已采取动作和需要用户做的（改密/重新登录）。
6. **恢复**：重新签发设备/令牌；要求新设备证明；加强该用户配额观察 7 天。
7. **复盘**：根因（客户端泄露/反代/插件/服务端）、规则是否漏报、阈值是否调整。
8. **改进**：补规则、补审计字段、更新 ToS/隐私政策、必要时安全评审。

#### 4.8.4 审计 / 水印的定位

- **审计**：每次网关请求记录 `user/session/device/jti/prefix/ip/asn/ua/model/tokens/cost/risk_flags/request_id`；这是“泄露后可追责”的基础。
- **水印**：
  - LLM 输出做“用户级隐形水印”不可靠、可被改写/翻译破坏，且可能影响质量；**不建议作为主要手段**。
  - 对 OCR/导出 PDF 可加可见/不可见标识做威慑；但只能**追责**，不能阻止复制。
  - 更实用的是“**请求级审计水印**”：每个请求带唯一 `jti/request_id`，泄露的日志/请求可定位到会话和设备。

### 4.9 客户端改动清单（知拾仓库）

> 目标：客户端不再保存长期 `api_key`；只保存短期 token + refresh；所有网关调用走统一 token 获取/刷新入口。

| 文件 | 改什么 | 说明 |
|---|---|---|
| `backend/src/core/zhixu_client.py` | `login()` 解析并返回新字段（access/gateway/refresh/expiry/device/session）；新增 `refresh(refresh_token, device_id)`；新增 `attest_device()`（P1）；删除/禁用 `create_api_key()`（`254-265`） | 设备头已有（`182-198`），补 `X-Zhixu-Client`/`X-Zhixu-Client-Version`、`DPoP`（P1） |
| `backend/src/models/auth.py` | `ZhixuAccount` 增加 `access_token_expires_at`、`gateway_token`、`gateway_token_expires_at`、`refresh_token_enc`、`refresh_token_expires_at`、`session_id`、`server_device_id`、`device_key_alias`、`client_version`；`api_key` 保留但只读/迁移，不再写新值 | SQLite 已有 `_sync_sqlite_schema` 自动补列；需要迁移旧行（清空/保留用于一次性升级） |
| `backend/src/services/zhixu_auth.py` | `save_account()` 改为保存新 token 字段；新增 `ensure_access_token(db)`、`ensure_gateway_token(db)`（带单飞锁、提前 5 min 刷新、401 重试一次）；`clear_account()` 调远端 `/auth/logout`；`mark_revoked()` 保留 | `_upsert_account`（`109-153`）不要再从登录响应写 `api_key`；refresh 用 DPAPI/Keystore 加密 |
| `backend/src/services/gateway.py` | `gateway_credentials()` → `gateway_token()`，返回 `(token, base_url, expires_at)`；`resolve_llm_config()` 用短期 token；`gateway_status()` 只暴露脱敏/过期时间；`_ocr_request()` 用 token；401 触发刷新并重试一次 | 现有 `113-122`、`125-159`、`214-248`、`282-303` 是主要改点 |
| `backend/src/api/auth.py` | `zhixu_login` 保存新字段，删除 `create_api_key` 回退（`221-238`）；`zhixu_status` 的 `gateway_ready` 基于 token+过期；`api_key_hint` 删除/仅迁移期；新增 `POST /auth/zhixu/logout`（吊销远端）和会话列表透传 | 前端仍只看到 `gateway_ready`/过期时间，不接触 token |
| `backend/src/services/sync.py` | `_access_token()`（`252-280`）改为 `zhixu_auth.ensure_access_token(db)`；`_zhixu_request` 遇到 401 刷新一次后重试；不要裸 SQL 读 token | 同步/业务请求统一走刷新入口，避免各处 token 过期 |
| `backend/src/core/llm.py` | `resolve_llm_config()` 返回短期 token；`create_llm()` 不感知 key 来源；不需要改 tina 协议 | `359-387` 只改凭据来源 |
| `backend/src/core/config.py` | 非 loopback 强制 `https://`；新增 `security` 开关（legacy key 接受、attestation 要求）；默认地址仅 dev | 自部署 HTTP 给明确警告/拒绝；避免 MITM 直接拿 token |
| `backend/src/main.py` | 本地模式 `host=127.0.0.1`；需要公网托管时显式 `ZHISHI_HOST` + 反代 + 认证；本地 API 加并发/速率限制；安全响应头 | `412` 现在非桌面绑 `0.0.0.0`；`135-143` 仅 CSRF，不够 |
| `backend/src/core/device_info.py` + Android 工程 | 增加设备公钥/Play Integrity 桥（P1）；上报 App 签名证书摘要；DPAPI/Keystore 辅助 | Chaquopy 调 Java Keystore；旧 Capacitor 壳已废弃 |
| `frontend` | 设置页显示“当前设备/活跃会话/网关到期/今日用量”；“下线其他设备”；不展示 token/key | 只调本地后端新端点 |
| 测试 | 更新 `backend/tests/test_gateway_client.py`、`test_zhixu_auth.py`、`test_gateway_stream_guard.py` 的 fixture/断言；新增 refresh 轮换、重用、设备不一致、配额、401 重试 | 现有测试明确断言 `api_key` 保存/脱敏（`test_gateway_client.py:455-533`），需要同步改 |

**客户端实现要点**：

1. **单飞刷新锁**：多线程/多任务同时发现 401 时只允许一个 refresh；其他等结果。避免 refresh 重用误杀。
2. **提前刷新**：`expires_at - 5 min` 定时/惰性刷新；使用服务端 `expires_in` + 单调时钟，避免本机时钟漂移。
3. **重启恢复**：access/gateway 可以只存内存；重启后先用 refresh 换新（或从加密缓存读，检查过期）。离线启动不阻塞本地功能，联网时再刷新。
4. **旧用户迁移**：启动时若本地只有 `api_key`、没有 refresh：
   - 优先调 `POST /auth/session/upgrade`（旧 access_token 或旧 api_key 一次性换新，并吊销旧 key）；成功则删除本地 `api_key`；
   - 失败/服务端不支持 → 提示“请重新登录一次以启用新的安全机制”（一次性，不影响后续）。
5. **安全存储**：
   - Android：refresh/私钥放 Keystore/EncryptedSharedPreferences；不要用普通 SQLite 明文。
   - Windows：DPAPI 加密后存 SQLite；密钥派生/加密失败时拒绝保存并提示。
   - 任何“固定内置密钥加密”都不算安全（见 §7）。
6. **日志**：绝不打印 token/key/refresh；错误日志只打前缀/`jti`/状态码；上线前 grep 日志。
7. **tina 的客户端实例会“记住”旧 api_key**：`create_llm()` 创建 `BaseAPI` 时把 key 固定进实例（`core/llm.py:369-386`），`get_files_api()` 还是进程级单例（`:539-551`）。token 轮换后旧实例仍带旧 token → 401。处理方式：
   - 优先保持**每个请求/每轮对话重建** `create_llm`（现状多数路径如此）；
   - 对长生命周期 agent，在 401 时丢弃并重建 agent/LLM 客户端；
   - `get_files_api()` 在 token 变化/401 时清空单例重建；
   - 或者把 gateway token TTL 设到覆盖单次会话（例如 30–60 min），并接受“token 泄露窗口稍长”的权衡。

### 4.10 服务端改动清单（zhixu，接口设计）

| 模块 | 改动 |
|---|---|
| 认证服务 | 登录/刷新/登出/会话列表；JWT 签发（`kid`、`aud`、`sid`、`did`、`jti`）；refresh 哈希/轮换/重用检测；设备注册 |
| 网关中间件 | JWT 验签 + `aud`/`exp`/`jti`/`sid` 吊销检查；设备一致性；DPoP/HMAC；配额/并发/速率；审计；OpenAI 兼容转发 |
| 数据库 | 上述表/列；旧 `api_keys` 哈希迁移；刷新 token 清理任务；审计/用量保留策略 |
| JWKS | `GET /.well-known/zhixu-jwks.json`；90 天轮换 + 紧急轮换；网关缓存 |
| 配额/计费 | 按用户/设备/会话日预算；OCR 页数；并发；模型 allowlist；超额 429 + 友好文案；预算告警 |
| 风控 | 规则引擎（S1–S14）；shadow mode；评分/阶梯；人工审核队列；申诉 |
| 管理台 | 查会话/设备/IP/用量；下线；封禁；审计检索；导出（脱敏） |
| 兼容 | legacy `api_key` 开关/过期/降额；`X-Zhixu-Client-Version` 分流；`/api-keys` 权限收紧；弃用响应头 |
| 可观测 | 指标：登录/刷新成功率、401/403/429 比例、每用户成本、并发、规则命中；日志脱敏；告警 |
| 安全 | 上游 key KMS/轮换；JWT 私钥隔离；审计日志访问控制；备份加密；渗透测试 |

**服务端实现注意**：

- 网关验签要**本地缓存 JWKS**，不要每请求打认证服务；吊销检查用本地 TTL 缓存（≤30 s）+ 事件失效。
- `sid` 吊销最好走“吊销列表/版本号”而不是每请求查库；大规模时用 Redis。
- 配额扣减要**原子**（`UPDATE ... WHERE used + n <= limit` 或 Redis Lua），避免并发超卖。
- 流式 LLM 在**开始请求时**验 token/配额；中途不因 token 过期中断；长流允许完成，下一次请求用新 token。
- 上游错误不要回显 provider key/原始错误体；只回 `request_id` + 人话。

---

## 5. 分阶段实施

### 5.1 P0：两周内（先堵住“长期 key 直接可用”）

**目标**：新客户端不再持有长期 `api_key`；access/gateway 15 min；refresh 轮换；网关按会话计费；旧 key 兼容但降额/限期。

| # | 任务 | 负责 | 人日 | 验收 |
|---|---|---|---|---|
| P0-1 | JWT 签发/验签、`kid`/JWKS、claims（`sub/sid/did/aud/exp/jti`） | 服务端 | 2 | 单测覆盖过期/受众/篡改 |
| P0-2 | `auth_sessions` 扩列 + `auth_refresh_tokens` + `device_registrations` 迁移 | 服务端 | 1 | 可灰度/可回填；新表有索引 |
| P0-3 | `/auth/token` 新响应、`/auth/refresh` 轮换/重用、`/auth/logout`、`/auth/sessions` | 服务端 | 2 | 并发刷新不误杀；重用必吊销 |
| P0-4 | 网关中间件：JWT/aud/exp/sid、设备一致性、配额/并发、审计 | 服务端 | 2 | 429/403 路径；OpenAI 兼容不变 |
| P0-5 | legacy api_key 兼容/降额/过期、`/api-keys` 权限收紧、版本分流 | 服务端 | 1 | 新客户端不返回 key；旧客户端可用但受限 |
| P0-6 | 客户端 model/迁移、token 存取（加密） | 客户端 | 1 | 重启后能恢复；无明文 key |
| P0-7 | 客户端 login/refresh/单飞、gateway/OCR 改造、sync 刷新、401 重试 | 客户端 | 2 | 聊天/OCR/同步全链路 |
| P0-8 | 旧用户升级/重新登录 UX、状态页、错误文案 | 客户端 | 1 | 不阻塞本地功能；提示可理解 |
| P0-9 | 测试/联调/压测/灰度 | 双方 | 2 | 关键路径 e2e；错误率/延迟可接受 |

**P0 验收标准**：

- 新客户端本地 SQLite / 配置 / 日志中**搜不到** `sk-zhixu-` 明文；`zhixu_accounts.api_key` 为 NULL 或仅迁移残留。
- 任意 access/gateway 过期后请求返回 401，客户端自动 refresh 后成功；登出后旧 token 立即失效。
- 同一 refresh 被使用两次 → family 吊销，两个端都退出。
- 同一 token 换设备/换 `device_id` → 403；5 个不同 IP 使用同一 token → 限流/告警。
- 日配额/并发上限生效，错误码/文案可读。
- 旧客户端仍能工作到 sunset（降额）；新客户端不再调用 `/api-keys`。

**风险与对策**：

| 风险 | 对策 |
|---|---|
| 长流/大 OCR 超过 15 min | 入口验 token；流不中断；OCR 上传完成即可，后续结果拉取用新 token |
| 本机时钟不准 | 用 `expires_in` + 单调时钟；服务端返回 `Date`/`server_time`；提前 5 min 刷新 |
| 多线程刷新冲突 | 单飞锁 + 服务端 30 s 幂等窗口 |
| 旧客户端无法升级 | 保留 legacy 窗口 + 降额 + 强制更新提示；不要长期双轨 |
| 自部署用户拒绝 HTTPS | 非 loopback 拒绝 HTTP；给出明确报错和文档 |

**P0 后的残余风险（必须知道）**：P0 只做“短期 token + refresh 轮换 + 配额 + 审计”，**还没有强设备绑定**。如果攻击者把整个本地库（含 refresh）拷到另一台机器，在 refresh 过期前仍可能用；此时靠 IP/UA/用量异常 + 用户手动下线 + 配额兜底。**P1 的 Play Integrity/DPoP/设备公钥才是把这条路堵上的关键**，不要把 P0 当成终点。

### 5.2 P1：一个月（设备绑定 + 风控 + 签名）

**目标**：Android 有真机/真 App 证明；每个 token 绑定设备；每请求签名（DPoP 或 HMAC）；异常检测/阶梯处置上线；旧 key 退场。

| # | 任务 | 负责 | 人日 | 依赖 |
|---|---|---|---|---|
| P1-1 | Android Play Integrity 接入（登录/挑战）、`/auth/device/attest`、verdict 策略 | 服务端+Android | 4 | P0 |
| P1-2 | 服务端设备注册/公钥/JWK thumbprint；`device_id` 服务端签发 | 服务端 | 2 | P1-1 |
| P1-3 | DPoP（Android Keystore；桌面 DPAPI）或 HMAC + nonce 表 | 客户端+服务端 | 4 | P0 |
| P1-4 | 风控规则 S1–S12（先 shadow mode）、评分/阶梯/告警 | 服务端 | 3 | P0 审计 |
| P1-5 | 配额/预算/并发/模型 allowlist/OCR 页数；`/auth/gateway/usage` | 服务端 | 2 | P0 |
| P1-6 | 会话管理 UI / 设备列表 / 下线；风险提示/二次验证 | 客户端+前端 | 2 | P0 |
| P1-7 | JWKS 轮换、旧 key 退役、`/api-keys` 关闭普通客户端 | 服务端 | 1 | P0 |
| P1-8 | 测试：设备伪造/重放/并发/多 IP/refresh 重用；压测；灰度 | 双方 | 3 | 全部 |
| P1-9 | 隐私政策/ToS 更新（IP、设备信号、审计留存） | 产品/法务 | 1 | — |

**P1 验收**：

- 把 Android token 复制到另一台设备（或改 `X-Device-Id`）→ 403/挑战失败。
- 重放旧请求（timestamp/nonce/DPoP）→ 401；同一 nonce 二次使用被拒。
- 反代模拟：同一 token 5 个 IP / 高并发 → 降速/挑战/告警，且不影响正常移动网络切换。
- Play Integrity `UNEVALUATED` 设备可用但降额；不会一刀切。
- 旧 legacy key 在 sunset 后全部失效，客户端有明确升级提示。

### 5.3 P2：长期（硬件证明 + 纵深 + 自动化）

| # | 任务 | 说明 | 预估 |
|---|---|---|---|
| P2-1 | Android Key Attestation / StrongBox 强化 | 验证证书链/安全级别；高风险操作要求硬件密钥 | 5 人日 |
| P2-2 | Windows CNG/TPM/Windows Hello（可选） | 只在有明确需求时做；否则 DPAPI + 风控足够 | 5 人日 |
| P2-3 | 插件隔离（子进程/独立进程 + 能力白名单） | 解决“插件读全库/偷 key”的根因；工作量大，独立项目 | 大 |
| P2-4 | 行为异常模型/设备指纹聚类 | 在规则之上做 ML/图分析；注意隐私 | 5–10 人日 |
| P2-5 | 上游 key KMS/自动轮换/预算硬闸 | 成本安全；跨环境隔离 | 3 人日 |
| P2-6 | 正式安全评审/渗透测试/红队 | 验证设备绑定、反代、签名、配额绕过 | 5 人日 |
| P2-7 | 证书固定（仅官方域名） | 见 §7：只做纵深，不做唯一防线；自部署域名不能 pin | 2 人日 |
| P2-8 | 弃用 legacy `api_key` 全链路、清理旧代码 | 删除 `create_api_key` 客户端路径/服务端兼容 | 1 人日 |

**总工作量粗估**：P0 约 12–15 人日（含联调/灰度，2 人并行排 2 周）；P1 约 20–24 人日（约 3–4 周）；P2 视插件隔离/CNG 是否做，约 3–6 周。**P0 不依赖 Android 工程改动，能最快上线**。

---

## 6. “防不住时”的降损措施

> 假设最坏情况：攻击者已经拿到有效 token，且设备绑定/签名被绕过。此时唯一还能保护业务的是**限额、检测、隔离、追责**。

### 6.1 事前：把单次泄露的损失上限钉死

| 措施 | 起点值（按成本模型调） | 说明 |
|---|---|---|
| 每用户日预算 | 免费 ¥2/日；付费按套餐 | `cost_micros` 原子扣减；超限 429，不偷偷超卖 |
| 每设备日预算 | 为用户预算的 60% | 防单设备被当代理 |
| 每会话并发 | 免费 1–2；付费 2–4 | 流式请求计数；超限排队/429 |
| 每会话速率 | 30–60 req/min；OCR 20 req/h | 突发桶 + 滑动窗口 |
| 单请求上限 | max tokens / 上下文 / 模型 allowlist | 防止一次烧完；`deepseek-flash` 等低成本模型优先 |
| OCR | 500 页/日（现有）、200MB/次（现有） | 保留现有 `gateway.py:45-49` 限制 |
| 新设备/新 IP 冷启动 | 前 24 h 配额减半 | 降低“刚泄露就爆发”的损失 |
| 上游预算硬闸 | 全局/每环境日预算 | 即使网关被刷，也不会把上游账户刷爆 |

### 6.2 事中：分钟级发现、小时级止损

- 成本/用量告警：单用户 1 h 成本 > 日预算 60%、或同比 >5 倍 → 告警 + 自动降速。
- 并发/429 突增、同一 `sid` 多 IP、同 IP 多 `sid` → 风控规则（§4.7）。
- 自动处置阶梯：降速 → 挑战 → 暂停高成本模型 → 吊销会话 → 封号（人工复核）。
- **快速吊销**：管理台一键按用户/设备/会话/前缀吊销；给客服/值班明确入口。
- **降级不宕机**：可疑时先限制“高成本/高风险”能力，保留基础功能；客户端已有本地 `tina.env` 和本地 MinerU 回退路径（`gateway.py:10-17`、`mineru.py`），可提示用户切换本地模型/解析。
- **隔离**：把免费/高风险用户与付费用户分池；网关按池限流，避免一个被刷影响全部。

### 6.3 事后：可归因、可追责、可恢复

- **审计**：`jti + session + device + ip/asn + prefix + usage`；泄露可定位到“哪个会话/设备/时间段”。
- **用户可见**：登录设备列表、最近用量、异常通知；让用户自己下线陌生设备。
- **通知**：检测到异常 → 站内信/邮件；“你的账号在某地/某设备有异常使用，已限制，请验证”。
- **证据**：保留审计日志（脱敏）用于申诉/法务；明确留存期限。
- **经济**：套餐/ToS 写清“账号共享/转售”责任；对确认转卖者封禁；必要时保留法律手段。
- **恢复**：改密 + 全端下线 + 重新设备证明 + 观察期；避免“一封了之”伤到正常用户。

### 6.4 不依赖“防住”的产品设计

- 把“云端模型/OCR”设计成**可降级**能力：本地模型、本地 MinerU、离线功能仍然可用；网关被限时用户不丢核心学习数据。
- 关键数据（资料/笔记/题目）以云端账号为边界，**不要**把其他用户的敏感数据放在共享客户端/共享 key 后面。
- 对高价值操作（导出、批量 OCR、长上下文）单独配额/二次验证；即使 token 泄露，也不能一次性搬空。
- 定价上把“模型成本”与“账号”绑定，避免“无限量包月 + 可共享 key”这种天然被白嫖的组合。

---

## 7. 明确不做 / 伪安全清单

### 7.1 伪安全（单独使用时不解决问题）

| 做法 | 为什么不行 | 正确做法 |
|---|---|---|
| **把 api_key 用固定密钥 AES 加密后存本地 SQLite** | 解密密钥/算法都在客户端；攻击者/插件能调用同一解密函数；只防“随手看文件” | 不存长期 key；短期 token + OS keystore/DPAPI（仅提高门槛） |
| **把密钥拆成多段/异或/Base64 藏在代码里** | 逆向即可还原；`strings`/动态调试都能拿到 | 同上；不要把任何长期秘密放客户端 |
| **PyArmor / DexGuard / JS 混淆 / 字符串加密作为主防线** | 提高逆向时间，不改变“客户端可用即可提取”；OWASP 明确“缺少这些措施本身不构成漏洞”；Python 字节码/JS 可还原 | 作为纵深/威慑可以，但不能替代服务端托管与限额 |
| **固定 HMAC 密钥编译进客户端** | 等于把 Bearer 换成“可签名的 Bearer”；密钥提取后可无限签 | 用**每会话**短期签名 key（随 refresh 轮换）或 DPoP 硬件密钥；明确上限 |
| **只用 TLS pinning 当唯一防线** | 只防 MITM；Frida/objection 等可绕过 pinning；证书轮换/企业代理/自部署域名会误伤；完全不防本地提取 | 作为纵深；官方域名可 pin，自部署域名不要强 pin；核心仍是短期 token + 设备/配额 |
| **客户端自生成 `device_id` 当设备绑定** | 文件可复制；换机器拷贝同一个 ID 即可“冒充同一设备” | 服务端签发 + 设备公钥/Play Integrity 绑定；`device_id` 只作索引 |
| **root/越狱/模拟器检测作为准入门禁** | 可被 Magisk/Frida 绕过；误伤开发者和合法用户 | 只作风险信号（降额/挑战），不做唯一门禁 |
| **把 key 藏在 Electron main process / preload** | main 与 renderer 都在用户机器上；本机用户/恶意软件都能读 | 客户端不持长期 key；短期 token + 服务端限额 |
| **短 TTL 但不做 refresh 轮换/重用检测** | 攻击者偷到 refresh 可无限续期；短 TTL 只保护 access | refresh 一次性轮换 + 重用吊销族 + 绝对过期 |
| **给消费级客户端配 IP allowlist** | 手机/家庭/公司网络 IP 会变；自部署/旅行必误伤 | IP 只作风控信号；服务端-to-服务端场景才用 allowlist |
| **把 key 放环境变量/注册表/隐藏文件** | 同一用户权限可读；只是换个位置 | 同上；本地只放短期 token/refresh（OS 保护） |
| **只做“前端脱敏显示”（`sk-zhixu****abcd`）** | 只保护 UI；本地 DB/内存仍是明文；`api/auth.py:338` 已经这样做，但没用 | 不存长期 key 才是修复；脱敏只防误展示/日志 |
| **内容水印当防泄露** | 可被改写/翻译/截图裁剪；影响质量；只能威慑/追责 | 审计 + 请求级归因；水印只作辅助 |
| **自研全量加密协议/所有请求自定义信封** | 改造成本大、破坏 OpenAI 兼容、密钥仍在客户端；收益有限 | 保持 HTTP/TLS + Bearer/JWT + 可选 DPoP；只改凭据模型 |

### 7.2 明确不做（本方案的边界）

- **不要求所有请求走自研协议/自研加密**：保持 OpenAI 兼容 + 标准 HTTP 头；只换 token 模型。
- **不把 TLS pinning 作为唯一防线**：只对官方固定域名做纵深；自部署域名不强制，避免用户无法换服务器。
- **不追求“客户端绝对防提取”**：这是不可能的；目标是最小化泄露后的可用性/损失/归因。
- **不做“设备指纹唯一 ID”**：Android/Windows 的稳定硬件 ID 受隐私限制且可伪造；用服务端注册 + 公钥/证明。
- **不对自部署/侧载用户一刀切封禁**：提供低保证模式 + 降额；否则伤害开源/自部署体验。
- **不做每请求 Play Integrity**：配额 10k/天且耗电/耗时；按登录/挑战/每日验证。
- **不把插件当可信边界**：内置/official/verified 插件进程内完全信任；explicit 子进程沙箱也不是 OS 级隔离（见 [plugin-sandbox-isolation.md](../plugins/plugin-sandbox-isolation.md)）。key 保护不能依赖“插件不会读”；长期要 OS 级隔离（P2）。
- **不在日志/审计中记录 prompt/response 原文**：隐私风险；只记元数据/哈希/用量。
- **不在客户端内置任何长期上游 key**（包括“混淆后的”）。

### 7.3 如果已经被泄露，先做什么（最小动作）

1. 立即在 zhixu 侧**吊销该用户所有 session + 旧 api_key**（不要只吊销一把）。
2. 开启该用户的强制重新登录/设备证明；观察 7 天用量。
3. 若确认转卖/反代：按 ToS 封禁 + 保留审计证据。
4. 若大面积泄露（同一客户端版本/同一渠道）：考虑**全站 JWT 签名 key 轮换** + 强制升级客户端。
5. 修复泄露源（插件/本地文件权限/日志/反代暴露），再恢复。

---

## 8. 验收清单（可直接拿去做 PR 检查）

### 8.1 安全验收

- [ ] 新客户端本地 DB/配置/日志中无 `sk-zhixu-` 明文；`api_key` 字段为 NULL/空。
- [ ] 客户端启动/登录/聊天/OCR/同步全链路只使用短期 token；无长期 key 分支。
- [ ] access/gateway TTL ≤ 15 min；refresh 一次性、轮换、重用吊销族、绝对过期。
- [ ] 登出/改密/丢设备可一键吊销；旧 token 在 30 s 内失效（缓存上限）。
- [ ] 同一 token 换设备/换 `device_id` → 403；同一 token 多 IP/高并发 → 限流/挑战。
- [ ] 每个网关请求有 `sid/did/jti` 审计；可按用户/设备/前缀检索。
- [ ] 日配额/并发/速率/模型 allowlist/OCR 页数生效；429 文案可读。
- [ ] 旧 `api_key` 有 sunset 时间；`/api-keys` 普通客户端不可用。
- [ ] 非 loopback 强制 HTTPS；日志无 token/key/密码。
- [ ] 隐私政策/ToS 覆盖 IP/设备/审计数据。

### 8.2 功能/兼容验收

- [ ] 旧客户端在 sunset 前仍可登录/聊天/同步（降额），提示升级。
- [ ] 新客户端离线启动不影响本地功能；联网后自动刷新。
- [ ] 长流式聊天/大 OCR 不被 TTL 中断；下一次请求用新 token。
- [ ] 多设备（安卓 2/桌面 1）登录/踢人行为符合现有产品预期。
- [ ] 自部署/自定义 `base_url` 仍可用（HTTPS）；官方域名可 pin。
- [ ] 错误提示不泄露内部信息（不返回上游 key/堆栈）。

### 8.3 测试建议

- 单测：JWT 过期/受众/篡改；refresh 轮换/重用/并发；配额原子扣减；设备不一致；nonce/DPoP 重放。
- 集成：旧客户端 → 新服务端；新客户端 → 旧服务端（降级）；网络断开/恢复；时钟偏移 ±10 min。
- 压测：网关验签/配额/审计开销；1k 并发下的 429 行为；JWKS 缓存。
- 安全测试：改包/重打包、Frida hook、内存 dump、反代、重放、并发、多账号扇入。
- 回归：`backend/tests/test_gateway_client.py`、`test_zhixu_auth.py`、`test_gateway_stream_guard.py` 必须同步更新。

---

## 9. 参考资料

### 厂商与行业

- [OpenAI — Best practices for API key safety](https://help.openai.com/en/articles/5112595-best-practices-for-api-key-safety)（客户端不得部署 key；后端路由；轮换/监控/限额/IP allowlist）
- [OpenAI — Create client secret](https://developers.openai.com/api/reference/resources/realtime/subresources/client_secrets/methods/create)（短期 client secret，默认 600 s，最长 7200 s）
- [Anthropic — API key best practices](https://support.claude.com/en/articles/9767949-api-key-best-practices-keep-your-keys-safe-and-secure)（key 即账号信用卡；轮换/监控/分 key/KMS）
- [Stripe — Best practices for managing secret API keys](https://docs.stripe.com/keys-best-practices)（publishable 可公开，secret 必须在服务端）
- [Google Cloud — Manage API keys](https://docs.cloud.google.com/docs/authentication/api-keys?hl=en)（标准 API key 不认证 principal）
- [Google Cloud API Gateway — Use API keys](https://docs.cloud.google.com/api-gateway/docs/authenticate-api-keys)（API key 随请求发送、易受 MITM、安全性低于短期 token/签名请求）

### 标准与规范

- [RFC 8252 — OAuth 2.0 for Native Apps](https://www.rfc-editor.org/rfc/rfc8252.html)（native app 是 public client；不能把内置 shared secret 当机密）
- [RFC 9700 — OAuth 2.0 Security BCP](https://www.rfc-editor.org/rfc/rfc9700.html)（refresh token rotation / sender-constrained；DPoP）
- [RFC 9449 — OAuth 2.0 DPoP](https://www.rfc-editor.org/rfc/rfc9449.html)（发送方约束 token、防重放）
- [Microsoft — Implement OAuth 2.0 in Windows apps](https://learn.microsoft.com/en-us/windows/apps/develop/security/oauth2)（desktop 是 public client；不能保护内置 secret）
- [Electron — Security](https://www.electronjs.org/docs/latest/tutorial/security)（Electron 安全边界与不可信内容）
- [OWASP API Security Top 10 2023](https://api-security.owasp.org/editions/2023/en/0x11-t10/)（API2 Broken Authentication / API4 Unrestricted Resource Consumption）

### 移动端平台证明与加固

- [Play Integrity — Integrity verdicts](https://developer.android.com/google/play/integrity/verdicts?hl=en)（device/app/account verdict）
- [Play Integrity — Make a standard API request](https://developer.android.com/google/play/integrity/standard?hl=en)
- [Play Integrity — setup & quotas](https://developer.android.com/google/play/integrity/setup?hl=en)（默认 10,000 次/天，classic/standard 共享）
- [SafetyNet Attestation deprecation](https://developer.android.com/privacy-and-security/safetynet/deprecation-timeline?hl=en)（2025-01 完全关闭，迁移到 Play Integrity）
- [Android — Verify hardware-backed key pairs with key attestation](https://developer.android.com/privacy-and-security/security-key-attestation?hl=en)
- [Apple — DeviceCheck / App Attest](https://developer.apple.com/cn/documentation/devicecheck)（未来 iOS 可复用）
- [Microsoft Azure Attestation](https://learn.microsoft.com/en-us/azure/attestation/overview)（TPM/TEE 证明主要面向企业/机密计算，不是消费桌面 App 的通用方案）
- [OWASP MASVS-RESILIENCE](https://mas.owasp.org/MASVS/11-MASVS-RESILIENCE/)（混淆/反调试只提高成本；缺少不构成漏洞）
- [OWASP MASTG-TECH-0064 — Bypassing Certificate Pinning](https://mas.owasp.org/MASTG/techniques/ios/MASTG-TECH-0064/)（pinning 可被 Frida/objection 等绕过）

### 本仓库参考

- `backend/src/models/auth.py`（`ZhixuAccount` 的 `access_token`/`api_key` 明文字段）
- `backend/src/services/zhixu_auth.py`（凭据 upsert/切库/保留旧 key）
- `backend/src/api/auth.py`（登录落 key、`create_api_key` 回退、`api_key_hint` 脱敏）
- `backend/src/core/zhixu_client.py`（登录/设备头/`create_api_key`）
- `backend/src/services/gateway.py`（网关凭据/OCR 调用）
- `backend/src/core/llm.py`（key 进入 tina `BaseAPI`）
- `backend/src/services/sync.py`（裸 SQL 读 access_token、Bearer 调用）
- `backend/src/core/config.py` / `backend/src/main.py`（默认 HTTP、`0.0.0.0` 监听）
- `docs/architecture/zhixu-sync-contract.md`（§2.3 明确 v1 明文存 token）
- `docs/architecture/zhishi-cloud-architecture.md`（设备/会话现状）
- [plugin-development.md](../plugins/plugin-development.md) / [plugin-sandbox-isolation.md](../plugins/plugin-sandbox-isolation.md)（插件信任与隔离边界）
- `android-probe/app/build.gradle`、`docs/archive/android-capacitor/README.md`（当前 APK 与旧 Capacitor 方案）

---

## 10. 一页速查（给评审/老板）

- **问题本质**：一把长期 key + 明文存客户端 + 网关不认设备/会话 + 没有限额和审计 = 提取即白嫖，且无法追责。
- **最有效的动作**：服务端托管 key，客户端只拿 15 min token；refresh 轮换；设备绑定；网关配额/并发/风控告警；一键吊销。
- **不要做的**：客户端加密 key、混淆当安全、固定 HMAC 密钥、TLS pinning 当唯一防线、自生成 device_id 当绑定、root 检测当门禁。
- **预期效果**：token 泄露 → 最多 15 min + 配额上限；refresh 泄露 → 一次使用即被发现/吊销；反代 → 多 IP/并发/用量触发限流/封禁；无法完全防提取，但**不可长期白嫖、可归因、可止损**。
- **落地节奏**：P0 两周（短期 token + refresh + 配额 + 审计 + 旧 key 退役），P1 一个月（设备绑定 + Play Integrity + DPoP/HMAC + 风控），P2 长期（硬件证明 + 插件隔离 + 自动化）。
