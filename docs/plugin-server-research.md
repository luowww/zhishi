# 插件服务器（插件市场后端）调研与设计

> **结论先行：自研「小而专」，直接长在现有 zhixu FastAPI 应用里（复用同一个 PostgreSQL、同一套 JWT 用户体系），不引入任何外部系统。**
> P0（上传 + 审核 + 下载）约 6 人日，P1（统计 + 回滚 + 安装上报）约 4 人日，P2（签名 + 扫描）约 4 人日，总计约 2 周单人可交付。
>
> 状态：调研 + 设计定稿（可直接开工）
> 日期：2026-12-07
> 范围：**只做插件分发**（包存储、版本、审核、下载、统计）。不含商店/订单/支付，不含插件运行时沙箱，不含在线 IDE。
> 关联文档：
> - [zhixu-plugin-management.md](./zhixu-plugin-management.md)：更早的「目录 + 商店」草案。本文是它 §2 / §3.3 的**实现级替代**（表名、状态机、端点都以本文为准；商店部分本文不做）。
> - [plugin-extension-design.md](./plugin-extension-design.md)：E1 权限、E2 签名与信任、E4 数据使用声明、E5 路由鉴权。
> - [插件开发手册.md](./插件开发手册.md) §7.7 / §7.8：客户端信任边界与远端协议草案。
> - [plugin-implementation-plan.md](./plugin-implementation-plan.md) §3.3：zhixu 侧代码布局（`app/models`、`app/api/v1`、`alembic`）。

---

## 0. 事实基线与调研方法

### 0.1 本仓库已确认的事实（不是假设）

| 事实 | 证据 |
| --- | --- |
| 插件包格式 = **zip，根目录或唯一子目录里有 `plugin.json`** | `backend/src/plugins/external.py:875-889`（`_find_manifest_root`） |
| 客户端解压上限 **20MB / 5000 个条目**，且**按实际写入字节**计（防 zip 炸弹） | `backend/src/plugins/external.py:77-78`、`:857-871` |
| `plugin.json` 必填：`id / name / version / api_version / entry`；`id` 必须 `^[a-z0-9_-]{1,64}$` | `backend/src/plugins/external.py:70,74`、`:344-363` |
| 清单可选字段（服务端必须原样校验并入库）：`platforms / depends / pages / ui.bundle / data_usage / permissions / requires / min_app_version / official / signature` | `backend/src/plugins/external.py:335-451` |
| 客户端安装时会**校验 sha256**，并把 trust / official 写进 `.trust.json` 台账 | `backend/src/plugins/external.py:64,998-1003,1044-1055`；`trust_of` 在 `:768-783` |
| **签名目前只有钩子，算法未实现**（返回 `unsupported`，安装直接失败） | `backend/src/plugins/external.py:788-798` |
| 客户端远端安装是**空骨架**，`install_from_remote` 直接 `NotImplementedError` | `backend/src/plugins/external.py:1093-1114` |
| 远端协议草案：`GET <server>/plugins/index.json` → `{plugins:[{id,name,latest_version,api_version,download_url,sha256,...}]}` | [插件开发手册.md:1369-1403](./插件开发手册.md) |
| 插件安装目录是**设备级**的，不随账号搬迁（`storage/plugins` 在迁移时被跳过） | `backend/src/core/database.py:747`（`_STORAGE_SKIP = {"plugins","skills","chroma"}`） |
| zhixu 云端 API 前缀 `/api/v1`，认证是 **OAuth2 password → Bearer token** | `backend/src/core/zhixu_client.py:27,168-210,250-252` |
| 客户端把 zhixu 的 JWT **明文**存本地 `zhixu_accounts.access_token`，请求带 `Authorization: Bearer <token>` | `backend/src/models/auth.py:69-81`；`backend/src/services/sync.py:252-301` |
| zhixu 后端布局（团队约定）：`backend/server.py` + `app/api/v1/router.py` + `app/models/*` + `app/services/*` + `alembic/`；错误体 `{"detail","code"}` | [DEV_GUIDE.md:36,283-300](./DEV_GUIDE.md)、[IMPLEMENTATION.md:70,264-278](./IMPLEMENTATION.md)、[zhixu-sync-contract.md:68](./zhixu-sync-contract.md) |

> ⚠️ **调研限制**：zhixu 云端后端（FastAPI + PostgreSQL）的源码**不在本仓库**，本文中出现的 `backend/app/...` 路径是按上表团队约定推断的，落地时按实际仓库微调。另外「zhixu 是否已有 admin/role 字段」无法从本仓库确认——本文默认**没有**，用独立的 `plugin_admins` 表解决（见 §6.3）。

### 0.2 外部调研方法

- GitHub REST API 被共享 IP 限流（403），改用 `ungh.cc` 取 star / 最近推送、`raw.githubusercontent.com` 取 LICENSE 原文、官方文档取行为描述。
- star 数与「最近推送」采样时间 **2026-12-07**；许可证**以仓库 LICENSE 文件为准**（不采信 README 自述）。
- 重点看的是**仓库结构 / 数据模型 / 部署依赖**，不是官网宣传语。

---

## 1. 结论先行

### 1.1 三选一：**自研小而专**（不基于任何开源市场二次开发）

| 选项 | 判断 | 理由 |
| --- | --- | --- |
| A. 直接采用（部署 Modrinth / Open VSX / Harbor / Verdaccio 之一） | ❌ | 没有一个同时满足「审核队列原生 + 可嵌进 FastAPI + 单机 PG + 身份复用」。最接近的 Modrinth 是 AGPL-3.0 + Rust + PG + Elasticsearch + Redis + S3 的全家桶；Verdaccio 的审核是 v7 实验特性且是 npm 语义。 |
| B. 基于 X 二次开发（fork Modrinth / 改 Verdaccio 插件 / 在 Strapi 上搭） | ❌ | 二次开发的成本集中在你**不想要**的地方：Java/Rust/Node 运行时、第二套用户与权限、再写桥接层。真正要复用的只有「数据模型形状」，那部分直接抄，不需要 fork。 |
| **C. 自研小而专（推荐）** | ✅ | 需求面窄到可枚举：**6 张表 + 12 个端点 + 1 个状态机**。而「校验 + 安装 + 台账 + 验签」客户端**已经写完了**（`external.py` 1160 行），服务端只缺「审核 + 分发 + 统计」。 |

### 1.2 为什么两周能落地（不是乐观估计）

因为我们**不是在造一个 registry**，而是在补三个动作：

1. **收一个 zip**：校验逻辑直接复用客户端 `external.py` 的 `validate_manifest` / `_extract_zip` / `_find_manifest_root`（同仓库、同语言、同一份规则），服务端只需加「流式落盘 + sha256 + 上限检查」。
2. **加一次状态迁移**：`pending → approved / rejected`，一次 `UPDATE ... WHERE status='pending'`，不需要工作流引擎。
3. **发一个文件**：内容寻址 blob（`sha256` 做文件名）+ 短时签名 URL，客户端已有 `expected_sha256` 校验入口（`install_package`）。

### 1.3 从开源项目里「拿什么、不拿什么」

| 拿 | 不拿 |
| --- | --- |
| Modrinth 的**状态枚举**：`draft / processing / approved / rejected / withheld / unlisted / private / scheduled / archived`，以及 `requested_status` + `queued_at`（提交审核时间）+ 审核线程 + `moderator_message` 的组合 —— 证明「审核 = 状态 + 队列时间 + 审计消息」三件套就够（[Modrinth API: get project](https://docs.modrinth.com/api/operations/getproject/)） | 它的 Rust/Actix 栈、Elasticsearch、Redis、S3 依赖，以及 AGPL-3.0 的传染性 |
| Open VSX 的**管理端权限拆分**思路：`manage_extensions`（删/清版本）、`manage_scans`（看扫描结果、做处置）、`manage_publishers`（吊销发布者）—— 我们的 admin 权限可以照这个粒度留扩展位（[Open VSX doc/permissions.md](https://github.com/eclipse-openvsx/openvsx/blob/main/doc/permissions.md)） | 它的 Java/Spring + PostgreSQL + **Elasticsearch** 三件套（官方部署文档明确要求 ES），以及 OAuth2 登录体系（身份要重做桥接） |
| Verdaccio 的**四眼原则**：`stage` 与 `publish` 拆成两个权限，提交人不能自己批（[Staged publishing](https://www.verdaccio.org/docs/staged-publishing/)） | 它的 npm 协议、`.stage` 目录、以及「实验特性、单进程、不过期」这些限制 |
| Harbor 的**供应链安全清单**：内容信任（cosign）、漏洞扫描（Trivy）、不可变标签、配额 —— 作为我们 P2 的「安全检查项对照表」 | 它的 OCI 语义、PostgreSQL + Redis + registry + jobservice + core 的多进程拆分 |
| HF Hub 的**仓库/版本/卡片/门控（gated）**心智模型：版本不可变、README/卡片是元数据、门控是「对方审批」 | 它本身：**Hub 服务端不开源**，只有客户端 SDK（`huggingface_hub`，Apache-2.0）；自建不可行 |

一句话：**抄数据结构，不抄运行时。**

---

## 2. 候选对比

### 2.1 总表（star / 推送时间为 2026-12-07 采样）

| 候选 | 技术栈 | 许可证（LICENSE 原文核实） | Star | 最近推送 | 审核队列原生？ | 与 FastAPI/PG 集成成本 | 单机运维复杂度 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Modrinth** (`modrinth/code`，含 `apps/labrinth`) | Rust + Actix；PG + Elasticsearch + Redis + S3/本地 + SMTP | **AGPL-3.0**（`apps/labrinth/LICENSE.txt`；monorepo 根无统一 LICENSE） | ≈2.6k | 2026-12-06 | ✅ **原生**：项目 `status` + `requested_status` + `queued` 时间 + 审核线程 + `MODERATION_DISCORD_WEBHOOK` 推送待审项目 | **高**（生态完全不同，只能抄模型） | **高**（4 个外部依赖 + Rust 构建 + sqlx 迁移） | ❌ 不采用；**抄状态模型** |
| **Open VSX** (`eclipse-openvsx/openvsx`) | Java 17 / Spring Boot；PG + **Elasticsearch**；对象存储（S3/Azure/GCS/本地） | **EPL-2.0** | ≈2.1k | 2026-12-04 | ⚠️ **无发布前审批门**：发布即上架；命名空间匹配是**发布后异步**校验；有发布后扫描 + 管理员处置（`manage_scans` / `manage_extensions`） | **高**（Java + 另一套 OAuth2 身份 + ES） | **高**（JVM + PG + ES + webui 两个镜像 + Flyway 迁移） | ❌ 不采用；参考权限粒度 |
| **Harbor** | Go；core + registry + jobservice + portal + **PG** + **Redis**（+ 可选 trivy / notary） | **Apache-2.0** | ≈29.9k | 2026-12-05 | ❌ 无审批流。有漏洞扫描、cosign 签名校验策略、不可变 tag、RBAC、配额 | **中低**（可共用 PG，但它是独立系统，插件语义要自己叠一层） | **高**（K8s 推荐；compose 也需 6+ 容器、≥2C4G） | ❌ 明显过度；参考供应链清单 |
| **zot**（轻量 OCI registry，补充调研） | Go，**单二进制**；本地或 S3 存储；cosign/notation 签名校验扩展 | **Apache-2.0** | ≈3.1k | 2026-12-04 | ❌ 无 | 中（OCI Distribution 语义，客户端要会 OCI 拉取） | 中低（单进程 + 可选 PG/S3） | ❌ 语义不匹配（我们发的是 zip，不是 OCI manifest） |
| **Verdaccio** | Node.js / TypeScript；本地或插件化存储；可代理 npmjs | **MIT** | ≈18.0k | 2026-12-06 | ⚠️ **v7 才有 `stage`**：`npm stage publish/approve/reject` + 四眼权限模型；官方明确「**实验特性、不建议生产**」；6.x 完全没有 | 中（要写 auth 插件把 zhixu 用户映射过去；npm 协议只认 tarball + package.json） | 中（单 Node 进程，但多实例共享存储不支持 staging） | ❌ 不采用；**抄四眼原则** |
| **Backstage** | TypeScript / Node（前端框架 + catalog 后端） | **Apache-2.0** | ≈35.0k | 2026-12-05 | ❌ 无。它是**开发者门户/目录**，插件是编进门户的 npm/TS 包，不是可下载制品 | 高（要另跑一个 Node 应用 + 另写全部分发逻辑） | 中高（Node + catalog + 一堆插件依赖） | ❌ 只是前端目录，与需求错位 |
| **Strapi** | Node / TypeScript；PG/MySQL/SQLite | Community 部分 **MIT**；`ee/` 目录是**商业许可**；**Review Workflows 仅 Enterprise 付费** | ≈73.7k | 2026-12-06 | ⚠️ 审批工作流要付费版（社区版只能用第三方插件 `strapi-plugin-review-flow` 之类） | 中高（身份/权限体系独立，要桥接；zip 上传/哈希/下载要自写） | 中（Node + PG，可共用 PG） | ❌ 为了一个状态机引入整套 CMS |
| **Directus** | Node / TypeScript；PG/MySQL/SQLite | **MSCL-1.0-GPL**（自定义许可，**非 OSI**；含「竞品使用」限制；4 年后转 GPL-3.0） | ≈38.9k | 2026-12-05 | ⚠️ 用 Flows 拼审批，无内置审核队列 | 中高（同 Strapi，且许可有风险） | 中 | ❌ 许可 + 过度 |
| **Payload** | TypeScript / Next.js；PG/Mongo | **MIT** | ≈46.2k | 2026-12-06 | ⚠️ 有 drafts/versions（近似），**没有**审核队列，要自己写 hooks | 中高（多一个 Next.js 运行时 + 身份桥接） | 中 | ❌ 只为了 drafts 引入一整套框架 |
| **Temporal** | Go server + 多语言 SDK；需 PG/Cassandra | **MIT** | ≈24.9k | 2026-12-05 | ❌ 提供的是「持久化工作流引擎」，审核队列要自己在其上建模 | 高（另起服务 + 独立 DB + worker） | **高**（4 个服务 + 版本化工作流） | ❌ 典型过度设计 |
| **Windmill** | Rust + Go + PG + worker 池 | **AGPL-3.0**（含企业目录） | ≈19.0k | 2026-12-05 | ⚠️ 能拼审批流，但为「脚本/工作流平台」 | 高 | 高 | ❌ 过度 |
| **Camunda** | Camunda 7：Java/Tomcat（**Apache-2.0**）；Camunda 8：Zeebe + ES + Keycloak（商业平台） | Camunda 7 Apache-2.0；8 商用 | ≈4.4k（`camunda/camunda`） | 2026-12-06 | ✅ BPMN 建模能力有，但**不是**「插件审核队列」 | 很高（JVM + BPMN 建模 + 表单） | 高 | ❌ 过度，且团队无 Java |
| **Hugging Face Hub** | 服务端**闭源**；客户端 `huggingface_hub` Python（Apache-2.0）；有第三方最小复刻（如 `hf-local-hub`，Go） | 客户端 Apache-2.0；服务端不可得 | ≈4.1k（客户端仓库） | 2026-12-06 | ❌ 公开模型无平台审核；「gated repo」是**仓库所有者**审批访问，不是平台审核 | 不可用（无服务端代码） | 不可用 | ❌ 不可复用；仅作**版本/卡片/门控**概念参考 |
| **Warehouse（PyPI，补充调研）** | Python（Pyramid）+ PG + Redis + Celery + 对象存储 | **Apache-2.0** | ≈4.2k | 2026-11-18 | ❌ 无发布前审核；有管理员 quarantine/prohibited | 中（Python 同栈，但框架不同、依赖重） | 高（Celery/Redis/对象存储） | ❌ 不部署；**值得读它的上传校验** |
| **本方案（自研）** | FastAPI + PG + 本地内容寻址存储 | 自有 | — | — | ✅ 原生 | **零**（同一个应用、同一个库、同一套 JWT） | **低**（1 进程 + 1 个目录） | ✅ **推荐** |

### 2.2 逐项说明（关键判断依据）

**Modrinth —— 模型最好，运行时最不合适。**
`labrinth` 是 Rust/Actix 后端，本地起一个实例要 PostgreSQL(5432) + Elasticsearch(9200) + Mailpit(1025)，再加 `cargo` 构建与 `sqlx` 迁移；配置项里明确有 `MODERATION_DISCORD_WEBHOOK`「projects **pending approval** 会推到这个 webhook」——说明它的审核队列是**一等公民**。API 里项目状态枚举 `approved / archived / rejected / draft / unlisted / processing / withheld / scheduled / private / unknown`，还有 `requested_status`（提交审核时想变成什么）、`queued`（送审时间）、`thread_id`（审核对话线程）、`moderator_message`。这套「状态 + 队列时间 + 审核对话」正是我们要的，直接抄形状即可。**但 AGPL-3.0 对闭源商业产品是硬约束**，而且 Rust 栈与团队（Python）不匹配，二次开发等于重写。

**Open VSX —— 没有发布前审核，不是我们要的「门」。**
2026-10 的 Eclipse 官方博客明确说命名空间匹配检查「**不是**同步的发布前闸门，也**不阻塞**你的首次发布，而是发布后的异步安全网」（[Eclipse blog](https://blogs.eclipse.org/post/brian-king/stronger-safety-nets-vs-code-marketplace-namespace-matching-open-vsx)）。它的管理端是「权限驱动」的：`manage_extensions`（删除/清理任意扩展版本）、`manage_scans`（看扫描结果、重试扫描任务、做扫描决策、维护文件允许/阻止名单）、`manage_publishers`（吊销发布者 token/贡献）。这套**权限拆分**值得抄，但它的「先上架后扫描」与需求 3「pending 通过后才能被下载」相反，且 Java + ES 的运维成本与「一台 PG + 一台应用服务器」直接冲突。

**Harbor / OCI —— 把插件当 artifact 是可行但不划算。**
Harbor 能力很全（漏洞扫描 Trivy、cosign 内容信任、不可变 tag、RBAC、配额），但它是**容器镜像仓库**：要用 OCI Distribution 协议推/拉，客户端得会说 OCI（或引入 oras），zip 要包成 artifact manifest。我们的客户端已经有一套「zip + plugin.json + sha256 + 本地 atomic 安装」的既有实现（`external.py`），为它引入 OCI 语义是**给客户端加负担换服务端少写 300 行代码**。运维上 Harbor 是 core/registry/jobservice/portal/db/redis 六件套，官方推荐 K8s。轻量替代 `zot` 是单二进制，但 OCI 语义不匹配的问题一样存在。**结论：Harbor 的「安全检查项」当 checklist 用，不当基础设施用。**

**Verdaccio —— 最接近的「私有包仓库 + 审核」，但语义与成熟度都不够。**
v7 的 staged publishing 设计得很对：`npm stage publish` 上传但不可安装 → maintainer `npm stage approve/reject` → approve 才真正发布；权限上把 `stage` 与 `publish` 拆开就能形成**真四眼**（提交人不能自批）。但官方文档自己写了四条硬限制：**实验特性、不建议生产**；**只有单进程能保证一致性**（多实例共享存储不支持）；**staged 条目不过期、不自动清理**；**approve 时把 tarball 整个读进内存**。再加上它是 npm 协议（包必须能装成 node_modules，`plugin.json` 对它没有意义），我们要的 `platforms / api_version / ui.bundle` 语义全部要在外面另存。**结论：抄「stage/publish 权限分离」这一条设计，不部署。**

**Backstage / Strapi / Directus / Payload —— 都是「为了一个状态机买一套 CMS」。**
Backstage 是开发者门户，插件是**编进门户的 npm 包**，根本没有「下载 zip」这一层；Strapi 的 Review Workflows 在 Enterprise 计划里（社区版要用第三方插件补齐）；Directus 许可证是自定义 MSCL-1.0-GPL（非 OSI，含竞品限制，4 年后转 GPL-3.0），对商业产品是真实风险；Payload 是 MIT、drafts/versions 很好用，但它是 Next.js 全栈应用，等于为了「草稿/版本」再养一个 Node 运行时，而且用户体系、权限、下载鉴权仍要自己写。这四家的共同问题是：**它们提供的是「内容管理」，我们缺的是「制品分发 + 审核门」**，用它们要写的新代码不比自研少，还多背一套身份桥接和运行时。

**工作流引擎（Temporal / Windmill / Camunda）—— 明确过度。**
我们的流程是**一个 4 状态的有限状态机**（`pending → approved | rejected`，`approved → revoked`），迁移动作只有 4 个、每个都是一条带 `WHERE status='...'` 的 UPDATE，外加一条审计插入。引入 Temporal 要多养 4 个服务 + 版本化工作流代码，Windmill 是 AGPL + Rust/Go，Camunda 要 JVM + BPMN 建模。等真出现「多级会签 / 超时自动升级 / 跨系统补偿」再谈，现在上就是给自己造运维债。

**Hugging Face Hub —— 不可自建，只能当概念参考。**
Hub 服务端不开源（社区长期在问「webserver 源码在哪」，答案是没有；开源的只有 `huggingface_hub` 客户端和 `hub-docs`）。它的相似点是：版本不可变、模型卡（README metadata）承载审核信息、gated repo 需要**仓库所有者**批准访问。这三点映射到我们的设计就是：**版本不可变 + manifest 即元数据 + 审核状态即门控**，但实现完全自己写。

---

## 3. 推荐方案：数据模型与状态机

### 3.1 定位（先消歧）

- **服务端不执行插件代码、不安装插件**。「安装」发生在客户端本机（`storage/plugins/<id>/`，设备级，见 `backend/src/core/database.py:747`）。服务端只负责：**收包 → 审核 → 分发 → 记账**。
- 一个 `plugin_id` 对应**一个作者（owner）**，版本不可变；「最新版」只是一个**指针**，所以回滚 = 改指针。
- 包内容寻址存储：同一个 `sha256` 的 blob 只存一份，DB 行只记引用。这样「防重复上传」是存储层的自然结果。

```
zhixu user ──1:N── plugins ──1:N── plugin_versions ──1:N── plugin_reviews(审计)
                                    │                └──1:N── plugin_downloads_daily
                                    └── plugins.latest_version_id → 指向某个 approved 版本
zhixu user + device ──1:N── plugin_installs ──→ plugin_versions
```

### 3.2 PostgreSQL DDL（可直接建表）

> 约定：表名统一 `plugin_*` 前缀以避免与 A1 的 `plugin_data` / `plugin_data_outbox` 冲突；主键用 `uuid`（`gen_random_uuid()` 需 PG13+，否则应用侧 `uuid4()`）；时间统一 `timestamptz`（UTC）；`user_id` 用 zhixu 现有用户主键类型（**假设是 text/uuid，落地时对齐**），**不建跨模块外键**，避免与现有用户表强耦合。

```sql
-- 1) 插件主体：目录 + 所有者 + 最新指针
CREATE TABLE plugins (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    slug              text NOT NULL,                  -- = manifest.id，^[a-z0-9_-]{1,64}$
    owner_user_id     text NOT NULL,                  -- zhixu 用户 ID
    name              text NOT NULL,
    summary           text NOT NULL DEFAULT '',       -- 列表页一句话
    description       text NOT NULL DEFAULT '',       -- 详情页正文（markdown）
    homepage          text,
    license           text,                           -- SPDX 标识，如 MIT / AGPL-3.0
    official          boolean NOT NULL DEFAULT false, -- **只能服务端写**
    status            text NOT NULL DEFAULT 'active'
                      CHECK (status IN ('active','hidden','revoked')),
    platform          text[] NOT NULL DEFAULT '{}',   -- 空 = 全平台（android/desktop）
    latest_version_id uuid,                           -- 回滚就改这里（不加 FK，避免环依赖）
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now(),
    UNIQUE (slug)
);
CREATE INDEX idx_plugins_owner  ON plugins (owner_user_id);
CREATE INDEX idx_plugins_status ON plugins (status, updated_at DESC);

-- 2) 版本：不可变（blob + manifest 一旦提交不改）
CREATE TABLE plugin_versions (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    plugin_id       uuid NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
    version         text NOT NULL,                       -- 语义化版本，客户端 _VERSION_RE 同规则
    api_version     text NOT NULL,                       -- 主版本须与服务端 PLUGIN_API_VERSION 一致
    status          text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','approved','rejected','withdrawn','revoked')),
    zip_sha256      char(64) NOT NULL,                   -- 小写 hex
    zip_size        bigint NOT NULL
                    CHECK (zip_size > 0 AND zip_size <= 20971520),  -- 20MB 硬上限
    blob_key        text NOT NULL,                       -- 'blobs/sha256/ab/abcdef....zip'
    manifest        jsonb NOT NULL,                      -- 校验并规范化后的 plugin.json
    min_app_version text,
    platforms       text[] NOT NULL DEFAULT '{}',
    changelog       text NOT NULL DEFAULT '',
    scan_status     text NOT NULL DEFAULT 'skipped'
                    CHECK (scan_status IN ('skipped','pending','clean','warn','fail')),
    scan_report     jsonb,
    submitted_by    text NOT NULL,
    submitted_at    timestamptz NOT NULL DEFAULT now(),
    reviewed_by     text,
    reviewed_at     timestamptz,
    review_note     text,
    download_count  bigint NOT NULL DEFAULT 0            -- 冗余计数，明细在 daily 表
);
-- 版本号唯一；但「被驳回」的行不占用版本号，允许同版本号重新提交（产生新行、旧行留审计）
CREATE UNIQUE INDEX uq_versions_plugin_version_live
    ON plugin_versions (plugin_id, version)
    WHERE status <> 'rejected';
CREATE INDEX idx_versions_status  ON plugin_versions (status, submitted_at);
CREATE INDEX idx_versions_plugin  ON plugin_versions (plugin_id, submitted_at DESC);
CREATE INDEX idx_versions_sha     ON plugin_versions (zip_sha256);

-- 3) 审核审计：只增不删（合规要求：谁、何时、理由）
CREATE TABLE plugin_reviews (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    version_id  uuid NOT NULL REFERENCES plugin_versions(id) ON DELETE CASCADE,
    reviewer_id text NOT NULL,
    action      text NOT NULL
                CHECK (action IN ('approve','reject','revoke','restore','withdraw','set_latest')),
    from_status text NOT NULL,
    to_status   text NOT NULL,
    note        text NOT NULL DEFAULT '',
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_reviews_version ON plugin_reviews (version_id, created_at DESC);
CREATE INDEX idx_reviews_queue   ON plugin_reviews (action, created_at DESC);

-- 4) 下载统计：按 (版本, 天) 聚合，避免热行
CREATE TABLE plugin_downloads_daily (
    version_id uuid NOT NULL REFERENCES plugin_versions(id) ON DELETE CASCADE,
    day        date NOT NULL,
    count      bigint NOT NULL DEFAULT 0,
    PRIMARY KEY (version_id, day)
);
-- 可选（P1，仅用于风控/作弊排查，30 天清理）：
-- CREATE TABLE plugin_download_events (
--     id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
--     version_id uuid NOT NULL, user_id text NOT NULL, device_id text,
--     ip_hash char(64), created_at timestamptz NOT NULL DEFAULT now());

-- 5) 安装实况（设备级上报；与客户端 storage/plugins 对齐）
CREATE TABLE plugin_installs (
    user_id          text NOT NULL,
    device_id        text NOT NULL,
    plugin_id        uuid NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
    version_id       uuid REFERENCES plugin_versions(id),
    state            text NOT NULL
                     CHECK (state IN ('installed','declined','failed','removed')),
    first_reported_at timestamptz NOT NULL DEFAULT now(),
    last_seen_at     timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, device_id, plugin_id)
);

-- 6) 管理员（不碰现有用户表；bootstrap 用 CLI/SQL 插一行）
CREATE TABLE plugin_admins (
    user_id    text PRIMARY KEY,
    role       text NOT NULL CHECK (role IN ('reviewer','admin')),
    granted_by text,
    created_at timestamptz NOT NULL DEFAULT now()
);

-- 7) 上传幂等（客户端超时重试时，同一 key 直接回放上次响应）
CREATE TABLE plugin_idempotency (
    user_id       text NOT NULL,
    key           text NOT NULL,          -- 请求头 Idempotency-Key（uuid）
    request_hash  char(64) NOT NULL,      -- 方法+路径+body 的 sha256
    response_code smallint NOT NULL,
    response_body jsonb NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, key)
);
```

**为什么不用 DB 存 zip（`bytea`）**：20MB 单包、几十上百个版本，`bytea` 会把 PG 的 WAL、备份、`pg_dump` 全拖慢，且流式下载要走应用内存。文件系统 + `sha256` 文件名是最省事的方案（§5.1）。

### 3.3 状态机

**插件级（`plugins.status`）**

```
                ┌──────── unhide ────────┐
                ▼                        │
  active ──hide──────────────► hidden ───┘
    │                            │
    │ revoke(reason)             │ revoke(reason)
    ▼                            ▼
              revoked  ──restore(admin)──► active
```

- `revoked` = 整个插件下架（安全事件）：所有版本一律不可下载，客户端 sync 收到后强制禁用。
- `hidden` = 运营隐藏（作者自己不想展示）：不可被新用户发现，但已安装用户的下载/更新仍可用（**P1 可配置**）。
- 只有 **admin** 能 `revoke/restore`；`hidden` 的开关走 `PATCH /api/v1/plugins/{slug}` 的 `{"hidden": true|false}`（P1，owner 与 admin 都可以；**不能用它代替下架**）。

**版本级（`plugin_versions.status`）—— 核心**

```
                    ┌──────── withdraw（作者撤回）────────► withdrawn（终态）
                    │
 pending ──approve──┴──────────────► approved ──revoke(admin)──► revoked（终态）
    │                                   ▲   │
    │ reject(admin)                     │   │ restore(admin)  ← P2，可选
    ▼                                   │   ▼
 rejected（终态：版本号可重新提交，产生新行）      （approved 不可回 pending）
```

**迁移表（权限 + 前置条件 + 副作用）**

| # | 动作 | from → to | 谁能做 | 前置条件 | 副作用 |
| --- | --- | --- | --- | --- | --- |
| T1 | 上传新版本 | — → `pending` | owner（且插件未 `revoked`） | manifest 校验通过、sha256 落库、版本号未被 live 行占用 | 发审核通知（P1：邮件/站内） |
| T2 | 通过 | `pending → approved` | reviewer/admin，**且不是提交人** | 插件 `status='active'`；zip 存在且 sha256 匹配 | 写 `plugin_reviews`；若 `plugins.latest_version_id` 为空或是更低版本 → 指向本版本 |
| T3 | 驳回 | `pending → rejected` | reviewer/admin，**且不是提交人** | — | 写审计 + `review_note`（必填） |
| T4 | 撤回 | `pending → withdrawn` | 提交人本人 | — | 写审计；blob 保留（可复用） |
| T5 | 下架版本 | `approved → revoked` | admin | 理由必填 | 写审计；若它正是 `latest_version_id` → 指针回退到下一个最高 approved；客户端下次 sync 强制禁用 |
| T6 | 下架插件 | `plugins.status: * → revoked` | admin | 理由必填 | 全部版本视为不可下载；写审计 |
| T7 | 设最新/回滚 | 改 `plugins.latest_version_id` | admin | 目标版本 `approved` 且属于该插件 | 写审计（`action='set_latest'`）；**不改变任何版本状态** |

**不变量（写进代码 + 测试）**

1. **只有 `approved` 的版本可下载**；插件 `revoked` 时即使版本是 `approved` 也不可下载（双重检查）。
2. **版本不可变**：`(plugin_id, version)` 一旦落库，`zip_sha256 / blob_key / manifest` 不允许被 UPDATE（用代码断言 + DB 触发器可选）。
3. **`official` 只能服务端写**：上传接口忽略请求里的 `official`；只有 `POST /admin/.../official` 或内置 seed 能置位。
4. **提交人不能审自己的提交**（四眼），`reviewer_id != submitted_by` 强制。
5. `latest_version_id` 必须指向**本插件**的 **approved** 版本（或 NULL），每次变更校验。
6. `plugin_reviews` 行**永不删除、永不 UPDATE**。
7. 审核后台**不执行**上传的 Python 代码（不 import、不 `eval`），只做静态读。

---

## 4. API 草案

### 4.1 统一约定

| 项 | 约定 |
| --- | --- |
| 前缀 | 目录/作者/设备：`/api/v1/plugins`、`/api/v1/me/plugins`；管理：`/api/v1/admin/plugins` |
| 认证 | `Authorization: Bearer <zhixu JWT>`（沿用现有 OAuth2 password 流程，`core/zhixu_client.py:168-210`）；管理端点额外要求 `plugin_admins` 里有 `reviewer/admin` |
| 错误体 | `{"detail": "...", "code": "PLUGIN_..."}`（与 zhixu 现有约定一致，见 `docs/zhixu-sync-contract.md:68`） |
| 分页 | `?limit=50&cursor=<opaque>`，返回 `{"items": [...], "next_cursor": null}`；列表按 `updated_at DESC, id` 稳定排序 |
| 幂等 | 上传要求 `Idempotency-Key: <uuid>`（同 key 同 body 回放 201 响应；同 key 不同 body → 409 `IDEMPOTENCY_KEY_REUSED`）；其他写操作靠 DB 唯一约束天然幂等 |
| 时间 | ISO-8601 UTC（`2026-12-07T09:31:46Z`） |
| 缓存 | 目录接口支持 `ETag` + `If-None-Match`；`index.json` 由 `max(updated_at)` 派生版本号 |
| 限流 | 上传 5 次/小时/用户、20 次/天；下载 60 次/分钟/用户（`slowapi` 进程内即可，单机无 Redis） |

### 4.2 端点总表

| # | 方法 | 路径 | 权限 | 幂等 | 说明 |
| --- | --- | --- | --- | --- | --- |
| 1 | GET | `/api/v1/plugins` | 登录 | 只读 | 目录：仅 `active` 插件 + 有 approved 版本；支持 `q/platform/sort` |
| 2 | GET | `/api/v1/plugins/{slug}` | 登录 | 只读 | 详情（含最新 approved 版本摘要、下载量） |
| 3 | GET | `/api/v1/plugins/{slug}/versions` | 登录 | 只读 | 版本列表：默认只返回 approved；owner/admin 可 `?include=pending,rejected` |
| 4 | GET | `/api/v1/plugins/{slug}/versions/{version}` | 登录 | 只读 | 单版本详情（manifest 全量 + sha256 + size + 审核状态） |
| 5 | GET | `/api/v1/plugins/{slug}/versions/{version}/download` | 登录 | 读 | **302 → 短时签名 URL**；`?format=stream` 直接流式返回 |
| 5b | GET | `/api/v1/plugins/blobs?token=...` | 签名 token（非 Bearer） | 读 | 实际下发 blob；校验签名 + 版本状态；可用 nginx `X-Accel-Redirect` 卸载 |
| 6 | GET | `/api/v1/plugins/index.json` | **匿名**（兼容客户端协议） | 只读 | 客户端 `install_from_remote` 用；带 ETag |
| 7 | POST | `/api/v1/plugins` | 登录 | 天然（slug 唯一） | 建插件（草稿）：`{slug,name,summary,description,license,homepage}` |
| 8 | PATCH | `/api/v1/plugins/{slug}` | owner | 覆盖幂等 | 改元数据（`name/summary/description/license/homepage/platform`）；P1 可加 `hidden`（owner/admin）；**改不了 `official`，也改不了 `revoked`** |
| 9 | POST | `/api/v1/plugins/{slug}/versions` | owner | `Idempotency-Key` | **上传 zip**（multipart）→ 进 `pending` |
| 10 | POST | `/api/v1/plugins/{slug}/versions/{version}/withdraw` | owner | 幂等（已 withdrawn → 200） | 作者撤回待审版本 |
| 11 | GET | `/api/v1/me/plugins` | 登录 | 只读 | 我的插件（含 pending/rejected 与驳回理由） |
| 12 | POST | `/api/v1/me/plugins/installs` | 登录 | 幂等（upsert） | 客户端上报安装实况（批量 ≤200） |
| 13 | GET | `/api/v1/admin/plugins/reviews` | reviewer/admin | 只读 | **审核队列**：`?status=pending&limit=&cursor=` |
| 14 | POST | `/api/v1/admin/plugins/versions/{id}/review` | reviewer/admin | 幂等（同结果 200） | `{action: approve\|reject, note, expected_status}` |
| 15 | POST | `/api/v1/admin/plugins/{slug}/revoke` | admin | 幂等 | `{scope: plugin\|version, version?, reason}` |
| 16 | POST | `/api/v1/admin/plugins/{slug}/restore` | admin | 幂等 | 恢复 `revoked` → `active` |
| 17 | POST | `/api/v1/admin/plugins/{slug}/latest` | admin | 覆盖幂等 | **设最新/回滚**：`{version, reason}` |
| 18 | POST | `/api/v1/admin/plugins/{slug}/official` | admin | 覆盖幂等 | `{official: true\|false}` |
| 19 | GET | `/api/v1/admin/plugins/stats` | reviewer/admin | 只读 | `?days=30`：待审积压、日下载、Top 插件、失败扫描 |

> `{slug}` 与旧的 `{plugin_id}` 二选一：**URL 里用 slug**（可读、可写进 index.json），DB 主键仍是 uuid；内部解析 `slug → id`。
>
> **路由注册顺序**：`/plugins/index.json`、`/plugins/blobs` 是固定段，必须注册在 `/plugins/{slug}` 之前（FastAPI 按声明顺序匹配，否则会被 `{slug}` 吃掉）；同理 `/me/plugins/installs` 要早于 `/me/plugins/{plugin_id}`。

### 4.3 关键请求/响应

**#9 上传（multipart）**

```http
POST /api/v1/plugins/english/versions
Authorization: Bearer <jwt>
Idempotency-Key: 6f1c2a3e-...
Content-Type: multipart/form-data

file            = english-1.2.0.zip   (≤20MB)
changelog       = "修复单词卡错位"
expected_sha256 = 9f2c...             (可选；给了就必须匹配)
```

```json
// 201 Created
{
  "version_id": "0b7c...",
  "slug": "english",
  "version": "1.2.0",
  "status": "pending",
  "api_version": "1",
  "sha256": "9f2c...",
  "size": 1834244,
  "platforms": ["android", "desktop"],
  "manifest": { "id": "english", "name": "英语", "version": "1.2.0", "entry": "main.py", "ui": {"bundle": "ui/dist/index.html"} },
  "submitted_at": "2026-12-07T09:31:46Z"
}
```

错误码总表（所有端点共用，`{"detail","code"}`）：

| 场景 | HTTP | code |
| --- | --- | --- |
| 不是 zip / 找不到 plugin.json / 多个插件目录 | 400 | `PLUGIN_ZIP_INVALID` |
| manifest 缺字段 / id 非法 / version 非法 / `manifest.id != slug` | 400 | `PLUGIN_MANIFEST_INVALID` |
| `api_version` 主版本不匹配 | 422 | `PLUGIN_API_VERSION_MISMATCH` |
| 依赖的插件/版本不存在（服务端已知 approved 集合） | 422 | `PLUGIN_DEPENDENCY_UNRESOLVED` |
| zip > 20MB | 413 | `PLUGIN_PACKAGE_TOO_LARGE` |
| 解压总量 > 20MB 或条目 > 5000（zip 炸弹） | 413 | `PLUGIN_PACKAGE_TOO_LARGE` |
| 同一 version 已存在（pending/approved/revoked） | 409 | `PLUGIN_VERSION_EXISTS` |
| 给了 `expected_sha256` 但不等 | 409 | `PLUGIN_SHA256_MISMATCH` |
| 不是 owner | 403 | `PLUGIN_NOT_OWNER` |
| 插件级已 `revoked`（整插件下架） | 403 | `PLUGIN_REVOKED` |
| 版本不是 `approved`（pending/rejected/withdrawn） | 403 | `PLUGIN_NOT_APPROVED` |
| 版本已 `revoked`（单版本下架） | 403 | `PLUGIN_VERSION_REVOKED` |
| 审核人 = 提交人（四眼） | 403 | `PLUGIN_SELF_REVIEW` |
| 审核/撤回时状态不符（CAS 失败） | 409 | `PLUGIN_STATE_CONFLICT` |
| `Idempotency-Key` 相同但 body 不同 | 409 | `IDEMPOTENCY_KEY_REUSED` |
| 超限流 | 429 | `PLUGIN_RATE_LIMITED` |
| 超配额（P1） | 429 | `PLUGIN_QUOTA_EXCEEDED` |
| 插件/版本不存在 | 404 | `PLUGIN_NOT_FOUND` / `PLUGIN_VERSION_NOT_FOUND` |

**#3 版本列表 / #6 index.json（客户端协议兼容）**

```http
GET /api/v1/plugins/english/versions
→ 200
{
  "items": [
    {"version":"1.2.0","status":"approved","api_version":"1","platforms":["android","desktop"],
     "sha256":"9f2c...","size":1834244,"changelog":"修复单词卡错位",
     "downloads":1234,"published_at":"2026-12-05T02:10:00Z","is_latest":true}
  ],
  "next_cursor": null
}
```

```json
// GET /api/v1/plugins/index.json  —— 与 docs/插件开发手册.md:1369-1403 的协议对齐
{
  "generated_at": "2026-12-07T09:31:46Z",
  "plugins": [
    {
      "id": "english",
      "name": "英语",
      "latest_version": "1.2.0",
      "api_version": "1",
      "platforms": ["android", "desktop"],
      "download_url": "https://api.zhixu.app/api/v1/plugins/english/versions/1.2.0/download",
      "sha256": "9f2c...",
      "size": 1834244,
      "signature": null,
      "min_app_version": "0.1.0"
    }
  ]
}
```

> ⚠️ **协议 v2 注意**：手册里写「插件服务器不需要登录」，但那是指**匿名本地服务器**。`index.json` 我们保持**匿名可读**（只有元数据），而 `download_url` **要求 Bearer**。客户端实现 `install_from_remote` 时必须带上本机 `zhixu_accounts.access_token`（`backend/src/models/auth.py:75`）。这一点要同步进 `插件开发手册.md`（本次不改其它文件）。

**#14 审核**

```http
POST /api/v1/admin/plugins/versions/0b7c.../review
Authorization: Bearer <admin jwt>
{ "action": "approve", "note": "权限声明与调用一致", "expected_status": "pending" }
```

```json
// 200
{
  "version_id": "0b7c...",
  "from_status": "pending",
  "to_status": "approved",
  "reviewed_by": "u_123",
  "reviewed_at": "2026-12-07T09:40:00Z",
  "plugin_latest_version": "1.2.0"   // 若本次通过触发了 latest 指针更新
}
```

- 幂等：`expected_status` 不匹配且当前已是目标状态 → 200 回放（`"noop": true`）；当前是别的状态 → 409 `PLUGIN_STATE_CONFLICT`。
- 四眼：`reviewer_id == submitted_by` → 403 `PLUGIN_SELF_REVIEW`。

**#5 下载（签名 URL）**

```http
GET /api/v1/plugins/english/versions/1.2.0/download
Authorization: Bearer <jwt>
→ 302 Location: https://api.zhixu.app/api/v1/plugins/blobs?token=<payload>.<sig>
```

- token = `base64url({version_id,user_id,device_id?,exp,nonce})` + HMAC-SHA256 截断；TTL 600s；密钥 `PLUGIN_DOWNLOAD_SECRET`（可带 `key_id` 轮换）。
- blob 端点校验签名 + `exp` + 版本仍 `approved` + 插件未 `revoked`，然后 `FileResponse`（或 nginx `X-Accel-Redirect`）。
- 响应头带 `X-Checksum-Sha256`、`Content-Length`，方便客户端二次校验（客户端已有 `expected_sha256` 逻辑，`external.py:998-1003`）。

**#17 设最新/回滚**

```http
POST /api/v1/admin/plugins/english/latest
{ "version": "1.1.0", "reason": "1.2.0 在安卓上白屏，先回退" }
→ 200 { "slug":"english", "latest_version":"1.1.0", "previous":"1.2.0", "updated_at":"..." }
```

**#15 下架**

```http
POST /api/v1/admin/plugins/english/revoke
{ "scope": "version", "version": "1.2.0", "reason": "读取联系人，与声明不符" }
→ 200 { "slug":"english", "revoked_versions":["1.2.0"], "latest_version":"1.1.0" }
```

### 4.4 权限矩阵

| 资源/动作 | 匿名 | 登录用户 | owner | reviewer | admin |
| --- | --- | --- | --- | --- | --- |
| 看目录 / 详情 / 版本列表（approved） | ✅ | ✅ | ✅ | ✅ | ✅ |
| `index.json` | ✅ | ✅ | ✅ | ✅ | ✅ |
| 下载 approved 版本 | ❌（302 前要 Bearer） | ✅ | ✅ | ✅ | ✅ |
| 看 pending/rejected 版本 | ❌ | ❌ | ✅（自己） | ✅ | ✅ |
| 建插件 / 传版本 | ❌ | ✅（slug 未占用） | ✅ | ✅ | ✅ |
| 改元数据 | ❌ | ❌ | ✅ | ❌ | ✅ |
| 撤回自己的 pending | ❌ | ❌ | ✅ | ✅ | ✅ |
| 审核队列 / approve / reject | ❌ | ❌ | ❌ | ✅（不能审自己） | ✅（不能审自己） |
| revoke / restore / 设最新 / 置 official | ❌ | ❌ | ❌ | ❌ | ✅ |
| 上报安装实况 | ❌ | ✅（自己设备） | ✅ | ✅ | ✅ |
| 统计 | ❌ | ❌ | 自己插件 | ✅ | ✅ |

> 权限实现建议：一个 `require_admin(role: Literal["reviewer","admin"])` FastAPI 依赖函数，读 `plugin_admins`（缓存 60s）；owner 校验用 `plugins.owner_user_id == current_user.id`。

---

## 5. 存储与安全

### 5.1 包放哪

```
<data_root>/plugin-market/
├── blobs/sha256/9f/9f2c…（zip，内容寻址，权限 0600）
├── tmp/                     # 上传临时文件（先写这里，校验通过后 os.replace 到 blobs/）
└── quarantine/              # 扫描/人工标记的可疑包（P2）
```

- **内容寻址**：文件名 = `sha256`，同一份内容天然去重；DB 里 `blob_key` 只是相对路径。
- **原子落盘**：上传写到 `tmp/<uuid>.zip` → 全部校验通过 → `os.replace()`（同盘原子）→ 写 DB。DB 写失败只留孤儿 blob，由每日清理任务按「无引用的 blob」回收（P1）。
- **为什么不 S3**：现在只有一台应用服务器，本地盘 + 备份最省事；把访问抽成 `BlobStore` 接口（`put_stream / open / delete / exists`），将来换 S3/MinIO 只换实现 + 加一个 `storage_backend` 配置。**不要**在 P0 引入 MinIO（多一个进程和一套凭证）。
- **容量估算**：100 个插件 × 平均 8 个版本 × 平均 2MB ≈ 1.6GB；极端 20MB × 800 版本 ≈ 16GB。给盘留 50GB 足够。

### 5.2 上传校验流水线（顺序固定，失败即拒）

1. **大小门**：`Content-Length > 20MB` 直接 413（流式读时再兜底计数，防伪造头）。
2. **落 tmp**：流式写盘（1MB chunk），同时增量算 `sha256`，落完比对 `expected_sha256`。
3. **zip 结构门**（复用客户端规则，`external.py:823-889`）：
   - 合法 zip；非目录条目 ≤ 5000；
   - 拒绝：绝对路径、含 `..`、`\` 反斜杠、**符号链接**（`external_attr` 判 `S_ISLNK`，客户端没查，服务端补上）；
   - 跳过（与客户端一致，`external.py:840-842`）：`__MACOSX/`、`.DS_Store`、`Thumbs.db`；
   - 跳过（不报错）：包内 `data/`（运行期数据不该进包，`external.py:847-850`）；
   - 解压**实际字节**累计 ≤ 20MB（不信 zip 头里的 `file_size`，客户端就是这么做的）。
4. **定位 manifest 根**：根目录有 `plugin.json`，或唯一子目录有；多个 → 400。
5. **manifest 校验**（直接复用 `validate_manifest`，`external.py:335-451`）：必填字段、id/version 正则、`api_version` 主版本、`entry` 必须存在、`ui.bundle` 必须存在且 ≤2MB、`platforms` 白名单、`depends` 结构、`permissions` 白名单、`requires` ≤50 项、`data_usage` 结构。
6. **语义校验（服务端新增）**：
   - `manifest.id == URL 里的 {slug}`（否则 400 `PLUGIN_MANIFEST_INVALID`，沿用客户端「目录名必须等于插件 id」的同款规则，`external.py:606-614`）；
   - `slug` 未被他人占用（`plugins.slug` 唯一）；
   - 归属：`owner_user_id == 当前用户`；
   - `depends` 里的插件必须在服务端有 approved 版本且版本区间可满足（用客户端同一份 `version_satisfies`，`backend/src/plugins/loader.py:51-113`）；
   - 静态扫描（P2 接钩子，见 §5.4）只产 `scan_status`，**不阻塞审核**（人对结果负责）。
7. **入库**：`blobs/` 落定 → `plugin_versions` 插 `pending` 行 → 返回 201。（提交动作本身由 `submitted_by / submitted_at` 记录，不额外写 `plugin_reviews`；该表只记审核侧动作。）

### 5.3 哈希、签名、下载令牌

| 层 | P0 | P1 | P2 |
| --- | --- | --- | --- |
| 内容完整性 | `sha256`（必做；DB + 下载响应头 + index.json） | 同上 | 同上 |
| 下载授权 | HMAC 签名 URL（600s）+ 每次校验版本状态 | 可选一次性 token（`plugin_download_tokens` 表） | 设备绑定 + 配额 |
| 包签名 | **不做**（客户端本来也不支持：`verify_signature` 返回 `unsupported`） | 设计定稿 | **ed25519** 签名 `sha256(zip)`，`plugin_versions.signature` + `key_id`；公钥随 index.json 下发或客户端内置；服务端提供 `POST /admin/plugins/keys` 管理（轮换） |
| 官方徽标 | `official` 服务端写 | 同上 | 同上 |

**明确不采用 cosign / OCI 签名**：cosign 是给 OCI artifact 用的（签名存为同仓库的 OCI artifact），我们不是 OCI registry，只为它引入一套 OCI 元数据不划算。用最朴素的 **ed25519 对 sha256 签名**（~30 行 Python，`cryptography` 已在很多环境里），客户端 `external.verify_signature` 补一个实现即可（`backend/src/plugins/external.py:788-798`）。

**签名覆盖什么**（定稿）：`sha256(zip 字节)`。不签 manifest 字段——manifest 在 zip 内，签整个 zip 已覆盖。`plugin.json.signature` 字段弃用（服务端以 DB 里的签名为准），避免「包内自声明可信」的老问题（手册 §7.7 已明确不信任包内 `official`）。

### 5.4 扫描钩子（P2）

```python
class PackageScanner(Protocol):
    name: str
    def scan(self, *, archive: zipfile.ZipFile, manifest: dict) -> list[Finding]: ...

@dataclass
class Finding:
    rule: str          # "dangerous_api" | "network_undeclared" | "obfuscated" | "native_binary"
    severity: str      # "info" | "warn" | "block"
    file: str
    line: int | None
    message: str
```

- **必做（P2）**：AST 静态扫描危险 API —— `eval/exec/compile/__import__/os.system/os.popen/subprocess/ctypes/socket`、`.pth` 文件、base64 长串（混淆特征）、`requests`/`httpx` 里出现**未在 `data_usage.third_party` 声明**的域名。
- **可选**：ClamAV（`clamd` socket）扫已知恶意样本 —— 有则跑，无则跳过（`scan_status='skipped'`），**不因为没装杀毒就让整个上传失败**。
- **不做 Trivy**：Trivy 扫的是容器镜像/文件系统层，对「一个插件 zip」没有额外价值；别为了对齐 Harbor 硬塞。
- 结果进 `scan_report jsonb`，审核页展示；`severity=block` 的规则在 P2 可以配置为「自动拒绝」，但**默认仍进人工队列**（扫描器误报率不低，且插件是进程内 Python，误放行的代价极高——人工审核必须保留）。

### 5.5 防重复上传 / 防滥用

| 手段 | 实现 |
| --- | --- |
| 内容去重 | blob 用 sha256 命名；重复内容不重复占盘 |
| 版本唯一 | `UNIQUE(plugin_id, version) WHERE status <> 'rejected'` |
| 请求幂等 | `Idempotency-Key` + `plugin_idempotency` 表（同 key 同 body 回放 201） |
| 频率限制 | 上传 5/小时、20/天/用户；下载 60/分钟/用户（slowapi 内存计数，单机足够） |
| 配额 | 每用户 blob 总量 ≤ 500MB（P1，超限 429 `PLUGIN_QUOTA_EXCEEDED`） |
| slug 抢注 | slug 唯一 + 建插件即占位；**不自动释放**（P2 加 90 天无版本自动释放） |
| 恶意内容溯源 | `submitted_by` + 可选 `ip_hash`（下载事件表） |

### 5.6 下载安全

- 强制 `approved` + 插件非 `revoked`（**每次请求都查**，不只看 token）。
- 签名 token 绑定 `user_id`（防转发）；P2 可加 `device_id`。
- 只允许 `GET/HEAD`；blob 路径由 DB 的 `blob_key` 决定，**绝不拼接用户输入**。
- 下架立即生效：revoke 后同一 token 也失效（因为 token 里带 `version_id`，校验时读 DB 状态）。
- 客户端行为对齐（已设计）：revoke 后下次 sync 收到 `revoked`，强制禁用（`docs/zhixu-plugin-management.md:138`）。

---

## 6. 与 zhixu 的集成路径

### 6.1 方案 A：同一个 FastAPI 应用（**推荐**）

```
backend/
├── server.py                       # 只加 1 行 include_router（或 router.py 里加）
├── app/
│   ├── models/plugin_market.py     # 7 张表的 SQLAlchemy 模型
│   ├── services/plugin_market.py   # 状态迁移 / 查询 / 校验编排
│   ├── services/plugin_market_storage.py  # BlobStore 本地实现 + 签名 URL
│   ├── api/v1/plugin_market.py     # 端点 #1-#12
│   ├── api/v1/admin_plugin_market.py # 端点 #13-#19
│   └── api/v1/router.py            # include 两个 router
└── alembic/versions/xxxx_plugin_market.py
```

**复用**：`get_db`（现有 SQLAlchemy session）、`get_current_user`（现有 JWT 依赖）、`AppError`/错误体约定、`config`（新增 3 个配置项）、Alembic 迁移链。
**新增依赖**：`python-multipart`（FastAPI 上传，通常已有）、`slowapi`（限流，可选）、P2 加 `cryptography`（已可能被其它依赖带入）。
**改动面**：1 个 router include + 1 个 alembic revision + 3 个配置项 + 1 个 storage 目录。**不碰现有任何表、任何业务路由。**

**与现有「A1 插件数据同步」的关系**：A1 的表是 `plugin_data / plugin_data_outbox`，端点是 `/api/v1/me/plugins/data`；本方案的 `plugins / plugin_versions / ...` 与它**无重叠**，端点命名也不冲突（`/me/plugins/installs` 是固定段，需注册在 `/me/plugins/{plugin_id}` 之前）。两者共享同一套「插件 id」语义，正好互补：**本方案管「装什么」，A1 管「装完后的数据往哪同步」**。

### 6.2 方案 B：独立服务 + 反向代理（不推荐作为起点）

- 独立 FastAPI 进程 + 同一 PG（不同表前缀）+ 共享 JWT 签名密钥 + Caddy 反代 `plugins.zhixu.app`。
- 优点：故障隔离、可独立扩容、审核后台可以给别人运维。
- 缺点：多一份部署/迁移/日志/监控；跨服务查用户要再写一层；单机情况下**没有任何收益**。
- **触发拆分**的条件（写下来，避免拍脑袋）：日下载 > 5 万次、上传峰值打满应用进程、或审核后台要有独立值班团队。届时把 `plugin_market*` 模块整体搬走即可（本来就是独立路由 + 独立表）。

### 6.3 管理员与权限引导

- `plugin_admins(user_id, role)` 独立表，不动现有 `users`。
- 引导方式（二选一，建议都留）：
  1. SQL/CLI：`python -m app.scripts.plugin_admin grant <email> admin`（可重复执行）；
  2. 环境变量白名单：`PLUGIN_ADMIN_EMAILS=a@x.com,b@x.com` 启动时 upsert（适合只有 1-2 个管理员）。
- **待确认**（落地前必须问）：zhixu 现有用户表是否已有 `is_admin` / `role` 字段；若有，直接复用，省一张表。

### 6.4 客户端侧要补的活（不在本次服务端范围内，但必须排期）

| 改动 | 文件 | 工时 |
| --- | --- | --- |
| 实现 `install_from_remote`：GET index.json → 选版本 → 带 Bearer 下载到临时文件（流式 + 上限）→ `install_package(..., expected_sha256=...)` → `plugin_registry.reload()` | `backend/src/plugins/external.py:1093-1114`（骨架已在） | 0.5 天 |
| 设置页「浏览插件市场」列表 + 安装/更新按钮（调本机 `/api/v1/plugins/...` 代理到 zhixu） | `frontend/src/...`（新增） | 1 天 |
| 安装/卸载后上报 `POST /api/v1/me/plugins/installs`（可选，P1） | `backend/src/plugins/registry.py` + `services/sync.py` | 0.5 天 |

> 建议顺序：**服务端 P0 先上 → 用 curl 造 2 个内置插件验证全链路 → 再写客户端**。这样服务端不需要等客户端联调。

### 6.5 迁移与部署

```bash
# 1) 迁移（幂等）
alembic upgrade head

# 2) 配置（环境变量）
PLUGIN_MARKET_ROOT=/srv/zhixu-storage/plugin-market   # 存储根
PLUGIN_DOWNLOAD_SECRET=<32+ 字节随机>                  # 下载签名
PLUGIN_ADMIN_EMAILS=ops@zhixu.app
PLUGIN_MAX_UPLOAD_MB=20
PLUGIN_REQUIRE_SIGNATURE=false                         # P2 才可能开

# 3) 反向代理（Caddy，仓库已有 Caddyfile 风格）
#   上传 body 上限调到 25MB；下载可选 X-Accel-Redirect 卸载
```

- **备份**：`pg_dump`（表很小，分钟级）+ `rsync` blobs（增量）。RPO 24h / RTO 1h 足够；blob 是内容寻址，可反复校验（`sha256sum -c` 脚本 P1 提供）。
- **目录归属**：`PLUGIN_MARKET_ROOT` 与 `data/` 分开，避免被「清数据/迁移」流程误删。
- **监控**：`GET /health` 增加 `plugin_market: {pending_reviews: N, storage_bytes: N}`；日志打 `event=review|upload|download`（结构化），便于以后接指标。
- **冷启动**：服务端不需要预热；审核队列就是一条 SQL（`WHERE status='pending' ORDER BY submitted_at`）。

---

## 7. 分阶段实施

> 排期假设：1 人，熟悉现有代码；不含客户端 UI 联调（可并行）。

### P0 —— 最小可用（**6 人日**）：上传 + 审核 + 下载

| 任务 | 产出 | 人日 |
| --- | --- | --- |
| 建表 + Alembic | 7 张表、索引、部分唯一索引 | 0.5 |
| BlobStore + 签名 URL | `put_stream/open/exists/delete`、HMAC token | 0.5 |
| 校验流水线 | 复用 `validate_manifest` / zip 安全检查；错误码映射 | 1.0 |
| 上传/撤回/我的插件 | 端点 #7-#11 | 1.0 |
| 目录/详情/版本/下载 | 端点 #1-#5 | 1.0 |
| 审核队列 + 审核动作 | 端点 #13-#14，四眼 + CAS | 0.5 |
| 下架/设最新/index.json | 端点 #6、#15、#17 | 0.5 |
| 自动测试 | pytest：10 条验收用例（见下） | 1.0 |
| 手工冒烟 + 文档 | curl 脚本 2 条（正常/异常包） | 0.5 |

**P0 验收用例（必须全过）**

1. 传合法 zip → 201 `pending`；blob 存在且 `sha256sum` 对得上。
2. `GET /api/v1/plugins` **看不到** pending 插件；非 owner 查 pending 版本 → 404。
3. approve → 目录可见、`index.json` 出现、下载 200 且响应头 sha256 正确。
4. reject（带 note）→ 下载 403 `PLUGIN_NOT_APPROVED`；`plugin_reviews` 有审计行。
5. 同版本同 sha256 重传（同 Idempotency-Key）→ 回放 201，不新增 blob；同版本不同 sha256 → 409 `PLUGIN_VERSION_EXISTS`。
6. 非 owner 传版本 / 改元数据 → 403 `PLUGIN_NOT_OWNER`。
7. revoke 版本 → 下载 403 `PLUGIN_VERSION_REVOKED`；`latest_version_id` 自动回退到上一个 approved。
8. 设最新回滚到 1.1.0 → `index.json.latest_version == "1.1.0"`，且 1.2.0 仍可显式下载（approved 未撤销）。
9. 恶意包：`../etc/passwd` 条目 / 解压炸弹 / 缺 plugin.json / 多插件目录 → 400/413，错误码正确，DB 无残留行。
10. `index.json` 用客户端 `install_from_remote` 的解析逻辑（或等价断言）能跑通。

### P1 —— 统计 / 回滚完善（**4 人日**）

- `plugin_downloads_daily` 聚合 + `plugin_versions.download_count` 原子自增（`UPDATE ... SET download_count = download_count + 1`）。
- `POST /api/v1/me/plugins/installs`（批量 upsert）+ `GET /admin/plugins/stats`（积压、日下载、Top、DAU 设备数）。
- owner 自助：`withdraw`、看自己插件的驳回理由、看自己下载量。
- 目录 ETag / `If-None-Match`；`q` 搜索（`name/summary ILIKE` + `pg_trgm` 可选）。
- 最小审核后台：`sqladmin` 挂一个只读+两个动作（approve/reject）的页面（约 0.5 天，可砍）。
- 配额 + 上传限流 + 孤儿 blob 清理任务。

### P2 —— 签名 / 扫描（**4 人日**）

- ed25519：`POST /admin/plugins/keys`（生成/轮换/停用）、上传时可选 `signature` 字段校验、`index.json` 下发 `key_id + signature`、客户端 `verify_signature` 实现（跨仓库 0.5 天）。
- 静态扫描器（AST 规则 ~10 条）+ 可选 ClamAV 钩子；`scan_status / scan_report` 落库，审核队列显示 risk 标记。
- `plugin_download_events`（30 天保留）+ 异常下载告警。
- `restore` 被 revoke 的版本（需二次确认 + 审计）。

**总计 ≈ 14 人日 ≈ 2 周（含 1 天缓冲）。**

---

## 8. 明确「不做什么」

| 不做 | 理由 |
| --- | --- |
| 部署 Modrinth / Open VSX / Harbor / Verdaccio 任何一个 | 运行时/许可证/身份三重成本，都比自研 6 张表高（§2） |
| 引入 OCI / Harbor / oras / cosign | 客户端已定「zip + sha256 + 本地安装」，换 OCI 是给客户端加负担 |
| 引入 Temporal / Windmill / Camunda 等工作流引擎 | 4 状态状态机不需要引擎；引入 = 多 4 个服务 + 版本化工作流 + 运维债 |
| 把 Backstage / Strapi / Directus / Payload 当后端 | 它们是内容管理/门户，不是制品分发；身份、下载鉴权、审核门仍要自己写 |
| 独立 IdP / OAuth / 用户表 | 必须复用 zhixu 现有 JWT 用户体系，否则客户端要维护两套登录 |
| 在服务端执行插件代码（含「上传时自动跑一遍」） | 插件是进程内 Python = 完全信任（`external.py:21-26`）。服务端执行上传代码等于把服务器交给投稿人 |
| 自动扫描通过即上线（绕过人工） | 扫描器误报/漏报都真实存在；P2 也默认「扫描只产信号，人工拍板」 |
| 在线构建 / 在线 IDE / 依赖安装 | 超出分发范畴；且需要沙箱与资源隔离（K8s 级） |
| P0/P1 的付费商店、订单、支付、发货 | 已有 `docs/zhixu-plugin-management.md` 的 store 设计，属于另一条线；**P0 不做**，避免把审核和订单耦合 |
| 评论 / 评分 / 举报工单 | P2 之后再议；先把「审核 + 分发」跑顺 |
| CDN / 多区域 / 多副本存储 | 单机单盘，签名 URL + 302 足够；等日下载过 5 万再谈 |
| 自建前端审核后台（React 页面） | P0 用 Swagger UI + curl；P1 用 sqladmin（0.5 天）。审核是低频操作，不值得一个前端 |
| 插件运行沙箱 / 进程隔离（E3） | 属于客户端（`docs/plugin-extension-design.md` E3，P2）；服务端只做静态审核 |
| 给每个账号单独 schema / 多租户隔离 | 单库单 schema，权限靠 `owner_user_id` + 端点校验 |

---

## 附录 A：证据索引

**本仓库（代码/文档行号）**

- `backend/src/plugins/external.py`：`:21-26` 信任边界（进程内 = 完全信任）；`:64` `.trust.json`；`:74` 必填字段；`:77-78` 20MB/5000 条上限；`:335-451` `validate_manifest`；`:768-783` `trust_of`；`:788-798` `verify_signature`（未实现）；`:823-889` 解压/防穿越/防炸弹/找 manifest 根；`:998-1003` sha256 校验；`:1093-1114` `install_from_remote` 骨架。
- `backend/src/plugins/loader.py:51-113`：semver 区间判定（服务端依赖校验可直接复用）。
- `backend/src/plugins/api.py:30-52`：`ALL_PERMISSIONS`（`plugin_data / storage:write / kb:read / kb:write / network / parser / upload_source / ui_bundle / microphone`）。
- `backend/src/core/database.py:747`：`_STORAGE_SKIP = {"plugins","skills","chroma"}` → 插件安装物是设备级。
- `backend/src/core/zhixu_client.py:27`（`/api/v1`）、`:168-210`（OAuth2 password 登录）、`:250-252`（`/auth/users/me` Bearer）。
- `backend/src/models/auth.py:54-88`：`zhixu_accounts`（`access_token` 明文、`api_key`、`base_url`）。
- `docs/插件开发手册.md:1335-1367`（信任边界 + 签名未实现）、`:1369-1403`（`index.json` 远端协议草案）。
- `docs/zhixu-plugin-management.md:22-25`（表名草案）、`:74-79`（审核/下架端点）、`:161-164`（状态机草案）。
- `docs/plugin-implementation-plan.md:313-315`：zhixu 布局 `app/models`、`app/api/v1`、`alembic/versions`。
- `docs/DEV_GUIDE.md:36,283-300`：`server.py` + `app/api/v1/router.py` + `/api/v1` 前缀。
- `docs/zhishi-cloud-architecture.md:33`：插件数据当时「未接入云端」。

**外部仓库/文档（2026-12-07 访问）**

- Modrinth：<https://github.com/modrinth/code>（star ≈2.6k，push 2026-12-06）；后端说明 <https://docs.modrinth.com/contributing/labrinth/>（Rust/Actix，需 PG + Elasticsearch + Mailpit，`MODERATION_DISCORD_WEBHOOK` 收「projects pending approval」）；许可证 `apps/labrinth/LICENSE.txt` = **AGPL-3.0**；项目状态枚举与 `requested_status/queued/thread_id` 见 <https://docs.modrinth.com/api/operations/getproject/>。
- Open VSX：<https://github.com/eclipse-openvsx/openvsx>（star ≈2.1k，push 2026-12-04，仓库已迁至 `eclipse-openvsx/openvsx`）；README 声明 **EPL-2.0**；部署需 **PostgreSQL + Elasticsearch**（`doc/deployment.md`）；管理员权限拆分见 `doc/permissions.md`（`manage_extensions / manage_scans / manage_publishers`）；「命名空间匹配是发布后异步」见 <https://blogs.eclipse.org/post/brian-king/stronger-safety-nets-vs-code-marketplace-namespace-matching-open-vsx>。
- Verdaccio：<https://github.com/verdaccio/verdaccio>（star ≈18.0k，push 2026-12-06）；LICENSE = **MIT**；staged publishing 为 v7 实验特性、四眼、单进程、不过期：<https://www.verdaccio.org/docs/staged-publishing/>。
- Harbor：<https://github.com/goharbor/harbor>（star ≈29.9k，push 2026-12-05）；LICENSE = **Apache-2.0**；Trivy 扫描 <https://goharbor.io/docs/2.15.0/administration/vulnerability-scanning/>。
- zot：<https://github.com/project-zot/zot>（star ≈3.1k，push 2026-12-04）；LICENSE = **Apache-2.0**。
- Backstage：<https://github.com/backstage/backstage>（star ≈35.0k，push 2026-12-05）；LICENSE = **Apache-2.0**。
- Strapi：<https://github.com/strapi/strapi>（star ≈73.7k，push 2026-12-06）；LICENSE 根文件 = 社区部分 MIT + `ee/` 商业许可（`packages/core/admin/ee/LICENSE`）；Review Workflows 仅 Enterprise：<https://docs.strapi.io/cms/features>。
- Directus：<https://github.com/directus/directus>（star ≈38.9k，push 2026-12-05）；LICENSE = **MSCL-1.0-GPL**（自定义，非 OSI，4 年后转 GPL-3.0）：<https://github.com/directus/directus/blob/main/license>。
- Payload：<https://github.com/payloadcms/payload>（star ≈46.2k，push 2026-12-06）；LICENSE = **MIT**。
- Temporal：<https://github.com/temporalio/temporal>（star ≈24.9k，push 2026-12-05）；LICENSE = **MIT**。
- Windmill：<https://github.com/windmill-labs/windmill>（star ≈19.0k，push 2026-12-05）；AGPL-3.0（企业目录另有商业条款）。
- Camunda：`camunda/camunda-bpm-platform` LICENSE = **Apache-2.0**；Camunda 8 平台为商业授权。
- Hugging Face：`huggingface_hub` 客户端 LICENSE = **Apache-2.0**（<https://github.com/huggingface/huggingface_hub>，star ≈4.1k）；Hub 服务端**不开源**（社区讨论：<https://p.lemdro.id/post/lemdro.id/657074>）；第三方最小复刻示例 `hf-local-hub`（Go，PyPI）。
- Warehouse（PyPI）：<https://github.com/pypi/warehouse>（star ≈4.2k，push 2026-11-18）；LICENSE = **Apache-2.0**。

> 说明：GitHub REST API 因共享出口 IP 触发限流（403），star / 推送时间改用 `ungh.cc` 采集，许可证逐仓库拉 `LICENSE` 原文核对；staged publishing、Review Workflows、命名空间异步校验等行为以官方文档原文为准，未采信第三方博客转述。

---

## 附录 B：开放问题（落地前拍板）

| # | 问题 | 建议默认值 |
| --- | --- | --- |
| 1 | zhixu 用户表是否已有 `is_admin/role`？ | 无则用独立 `plugin_admins`；有则复用，删掉该表 |
| 2 | `user_id` 的实际类型（text/uuid/bigint）？ | 跟现有用户表一致，DDL 里 `text` 需替换 |
| 3 | 下载是否允许匿名？ | **P0 要求登录**（便于统计与风控）；`index.json` 匿名 |
| 4 | 被驳回后是否允许「同版本号重新提交」？ | 允许，但产生**新行**（旧行留审计），靠部分唯一索引实现 |
| 5 | `hidden` 状态下已安装用户能否继续下载/更新？ | P1 定：默认**能**（运营隐藏不等于安全下架；安全用 `revoked`） |
| 6 | 是否需要「每平台独立 latest」（android/desktop 各一个最新）？ | P0 只做一个全局 latest；客户端按 `platforms` 自行过滤；P1 再拆 |
| 7 | 前端 bundle 是否单独成文件（客户端 `ui.bundle`）？ | 打进同一个 zip，服务端只校验存在与大小（≤2MB） |
| 8 | 签名公钥怎么分发？ | P2：随 `index.json` 下发 + 客户端内置指纹双保险 |
