# 知拾文档

本目录是当前有效的文档入口。根目录只保留本索引和分类子目录；旧的设计稿/计划/调研/教程已删除，历史审查与 QA 记录归档到 `archive/`。

## 按角色找文档

| 你要做什么 | 先看 |
|---|---|
| 第一次跑起来 / 开发环境 | [guides/DEV_GUIDE.md](./guides/DEV_GUIDE.md)、[guides/DEPLOY_FRONTEND.md](./guides/DEPLOY_FRONTEND.md) |
| 写插件 | [plugins/plugin-development.md](./plugins/plugin-development.md) |
| 看功能、用法、实现与设计 | [guides/FEATURES.md](./guides/FEATURES.md)、[guides/KNOWN_ISSUES.md](./guides/KNOWN_ISSUES.md) |
| 看 API / 同步 / 多用户 / 安全 | 下方 architecture 列表 |
| 看 UI / 交互设计 | [design/](./design/) |
| 看桌面端打包/Electron | [guides/electron-开发现状.md](./guides/electron-开发现状.md)、[guides/DEPLOY_FRONTEND.md](./guides/DEPLOY_FRONTEND.md) |
| 看测试怎么跑 | [guides/测试指引.md](./guides/测试指引.md) |
| 查历史审查 / QA | [archive/](./archive/)（仅历史记录，不作为当前依据） |

## 推荐阅读顺序

1. [guides/DEV_GUIDE.md](./guides/DEV_GUIDE.md) — 后端/前端结构、开发流程、API 写法。
2. [guides/FEATURES.md](./guides/FEATURES.md) — 当前已实现能力。
3. [plugins/plugin-development.md](./plugins/plugin-development.md) — 插件开发方式与当前限制。
4. [architecture/API.md](./architecture/API.md) — 完整接口清单。
5. [guides/KNOWN_ISSUES.md](./guides/KNOWN_ISSUES.md) — 已知问题和修复状态。

## 目录结构

```text
docs/
├─ README.md                 # 本索引
├─ guides/                   # 开发、部署、打包、测试、功能、问题
├─ plugins/                  # 插件开发与各扩展点参考
├─ architecture/             # API、同步、多用户、云架构、安全
├─ product/                  # 产品定位/市场研究
├─ design/                   # UI/UX、视觉、Tina 工作区设计
├─ tina/                     # Tina/LLM/Agent 参考手册
├─ archive/
│  ├─ reviews/               # 历史对抗审查报告
│  ├─ qa/                    # 历史 QA 验收记录
│  ├─ english/               # English 合并前文档/早期规划
│  └─ android-capacitor/     # 已废弃的 Capacitor 远程壳方案
```

## guides/ — 开发与运维

| 文档 | 内容 |
|---|---|
| [DEV_GUIDE.md](./guides/DEV_GUIDE.md) | 开发环境、代码结构、API 写法 |
| [DEPLOY_FRONTEND.md](./guides/DEPLOY_FRONTEND.md) | 前端构建与部署 |
| [electron-开发现状.md](./guides/electron-开发现状.md) | Electron 桌面端现状与打包 |
| [公开资料书架.md](./guides/公开资料书架.md) | 公开资料/开放教材的 catalog 结构、发布流程、合规红线与测试 |
| [FEATURES.md](./guides/FEATURES.md) | 功能全景、使用方式、逐功能实现拆解与设计说明 |
| [IMPLEMENTATION.md](./guides/IMPLEMENTATION.md) | 实现总览 |
| [PLAN.md](./guides/PLAN.md) | 计划/待办 |
| [TEAM.md](./guides/TEAM.md) | 协作与分工约定 |
| [测试指引.md](./guides/测试指引.md) | 测试入口和回归方式 |
| [KNOWN_ISSUES.md](./guides/KNOWN_ISSUES.md) | 已知问题、风险、修复状态 |

## plugins/ — 插件

先读 [plugin-development.md](./plugins/plugin-development.md)。它说明：

- 内置插件 / official+verified / external explicit 三种路径；
- Windows 安装版和 Android 上 explicit 插件目前 fail-closed；
- manifest、权限表、信任门、打包与测试步骤；
- 当前仍保留的详细参考文档。

详细参考：

| 文档 | 内容 |
|---|---|
| [plugin-c2-page-api.md](./plugins/plugin-c2-page-api.md) | C2 声明式页面/host 组件/数据绑定/表单/动作 |
| [plugin-c6-sdk.md](./plugins/plugin-c6-sdk.md) | C6 sandbox iframe + postMessage SDK |
| [plugin-sandbox-isolation.md](./plugins/plugin-sandbox-isolation.md) | explicit 子进程隔离与安全边界 |
| [plugin-nav.md](./plugins/plugin-nav.md) | 插件页面侧栏入口 |
| [plugin-material-pipeline.md](./plugins/plugin-material-pipeline.md) | 资料类型与处理流水线 |
| [plugin-prompt-skill-api.md](./plugins/plugin-prompt-skill-api.md) | 提示词槽位/技能 API |
| [official-plugin-distribution.md](./plugins/official-plugin-distribution.md) | 官方插件预装/市场/签名分发 |
| [zhixu-plugin-management.md](./plugins/zhixu-plugin-management.md) | 云端插件管理与市场服务端 |
| [english-plugin.md](./plugins/english-plugin.md) | 当前 English 内置插件结构（生词本已合并） |
| 旧 English 文档 | 归档在 [archive/english/](./archive/english/) |

## architecture/ — 架构与协议

| 文档 | 内容 |
|---|---|
| [API.md](./architecture/API.md) | 后端 HTTP API 完整清单 |
| [zhixu-sync-contract.md](./architecture/zhixu-sync-contract.md) | 与 zhixu 的同步契约 |
| [同步机制.md](./architecture/同步机制.md) | 本地同步实现说明 |
| [zhishi-cloud-architecture.md](./architecture/zhishi-cloud-architecture.md) | 云端/设备架构 |
| [多用户隔离.md](./architecture/多用户隔离.md) | 多用户/多账号隔离 |
| [api-key-protection.md](./architecture/api-key-protection.md) | API Key 保护与威胁模型 |

## product/ — 产品

| 文档 | 内容 |
|---|---|
| [PRODUCT_HOSTED.md](./product/PRODUCT_HOSTED.md) | 托管产品形态 |
| [知拾市场可行性深度研究报告.md](./product/知拾市场可行性深度研究报告.md) | 市场研究（历史研究，供参考） |

## design/ — 设计与体验

| 文档 | 内容 |
|---|---|
| [UI_DESIGN_SYSTEM_V2.md](./design/UI_DESIGN_SYSTEM_V2.md) | UI 设计系统 |
| [VISUAL_DESIGN.md](./design/VISUAL_DESIGN.md) | 视觉规范 |
| [UI_UX_BACKLOG.md](./design/UI_UX_BACKLOG.md) | UI/UX 待办 |
| [tina-workspace.md](./design/tina-workspace.md) | Tina 工作区设计 |
| [tina-workspace-ux-review.md](./design/tina-workspace-ux-review.md) | Tina 工作区体验评审 |

## tina/ — Tina / LLM / Agent 参考

| 文档 | 内容 |
|---|---|
| [fast-start.md](./tina/fast-start.md) | 快速开始 |
| [agent.md](./tina/agent.md) | Agent 参考 |
| [llm.md](./tina/llm.md) | LLM 参考 |
| [tools.md](./tina/tools.md) | 工具参考 |
| [官方示例.md](./tina/官方示例.md) | 官方示例 |

## archive/ — 历史归档（不再维护）

- [archive/reviews/](./archive/reviews/)：历史对抗审查/审计报告（`review-*.md`）。
- [archive/qa/](./archive/qa/)：历史 QA 验收记录（`QA_*.md`）。
- [archive/english/](./archive/english/)：English 合并前文档/早期规划。
- [archive/android-capacitor/](./archive/android-capacitor/)：已废弃的 Capacitor 远程壳方案（旧 APK CI）。

这些文档里可能还在引用已删除的旧文档、旧行号或旧 API；它们保留用于追溯，**不要作为当前开发依据**。当前依据是上面的 guides / plugins / architecture / design 和代码本身。

## 文档维护约定

1. **当前有效文档**放对应分类目录；不要再往 `docs/` 根目录堆文件。
2. 插件开发入口只有一个：[plugins/plugin-development.md](./plugins/plugin-development.md)；具体 API 细节放对应参考文档。
3. 新文档至少在本索引里登记一行。
4. 被替代的整篇文档直接删除（Git 历史可查）；只有审查/验收记录放 `archive/`。
5. 文档里的相对链接尽量用 `./`/`../`，移动文件后跑一次链接检查。
