# 可信认知网络（`tcn`）学情融合与前端交互设计规格

> - **文档状态**：待确认草案（Draft · 已完成 3 轮产品与交互决策对齐，待审阅后进入前端实现）
> - **目标分支**：`zhishi` · `feat/tcn-plugin-ux`（基于本地 `preview` `3bd5007`）
> - **唯一职责**：定义 `tcn` 核心插件在竹渐本地客户端（`zhishi`）中的产品定位、信息架构、页面交互、状态与口径规则、前后端接口契约，以及面向后端的拆单 Issue 清单。
> - **适用范围**：`zhishi` 桌面端（Windows Electron / Web 预览）、平板端（`768–1279px`）与移动端（`<768px` Android / iOS 26 表面语法）。
> - **最近修订**：2026-12-17
> - **关联正本与权威输入**：
>   - 术语正本：工作区根目录 `CONTEXT.md`
>   - 前端视觉与组件正本：[DESIGN.md](../../frontend/design-system/DESIGN.md)（对齐飞书空间 B `02.05.03`）
>   - 飞书产品与设计规范入口：[02.05](https://icnkr8sz2ulf.feishu.cn/wiki/G0Pdw5IHMivc7rkLAPrcdXl7nRo) / [02.05.03](https://icnkr8sz2ulf.feishu.cn/wiki/EbxFwgvBJijT9jk23IxcWFV2nwf) / [02.05.05](https://icnkr8sz2ulf.feishu.cn/wiki/TWkEwaul1imW9ukyRwZca6Cmn1c)
>   - 上游参考：`tcn` 插件 v0.3.1 产品功能文档、`zhishi-web` 驾驶舱（`src/features/dashboard/CockpitKnowledgeMap.tsx`、`src/lib/api/kb.types.ts`）、TCN 学科图谱目录（21 学科）

---

## 一、已拍板的核心产品决策（ADR 摘要）

| 编号 | 决策主题 | 已确认结论 | 拒绝的替代方案与原因 |
| :--- | :--- | :--- | :--- |
| **D01** | 目标用户与北极星 | 以**正在刷题备考的真实学生**为唯一设计标准；真实界面绝不造假数据。对外演示走本地 `preview:mock` 样例模式。 | 拒绝在生产 UI 塞入演示大屏或假进度，避免伤害可信度。 |
| **D02** | 产品定位与渲染载体 | **融合进 `学情`（`/analytics`）**，由宿主原生 React 页面实现；不再在左侧栏新增独立插件入口。 | 拒绝 C2 声明式 5 页（无图谱/无交互/吐原始 JSON，且占满侧栏 5 个插件槽位）与 C6 iframe（`openRoute` 锁死在 `/plugins/*`，无法联动 `/practice` 与全局 Tina）。 |
| **D03** | 插件身份与开关 | 技术上为插件解耦，产品上属于核心能力：**默认内置、默认开启、不可卸载、不在插件市场展示**；在 `插件` 页单列「核心能力」分组，仅在「核心能力」详情与 `设置 → 账号与云同步` 保留偏深层的可逆开关「暂停智能诊断（仅用本地统计）」。 | 拒绝放进市场自行下载或允许卸载；同时尊重隐私/纯离线用户，不强制锁死。 |
| **D04** | 三种图谱分工与排期 | 三图三职：① `资料/笔记` 保留单书**「章节导图」**（`/study/graph` 改名防撞车）；② `学情 → 知识地图` 默认主视图为**「先修地图」**（**P0**，含「仅看已学」筛选 + 列表）；③ 自由**「已学关联星图」**（含跨学科边，已学 ≥3 节点且有连线才显示，无则隐藏）列为 **P1** 写入规格与 Issue。 | 拒绝将章节树与先修 DAG 强行合并（数据结构不同）；拒绝本期直接上线无方向自由星图（增加一套画布维护与移动端重叠风险，先用「仅看已学」拿到核心价值）。 |
| **D05** | 双口径数据展示 | **后端分开算，前端一套看，但不撒谎**：支持学科以诊断状态为主，本地 `对/错/不会` 作为点开后的「判断依据」；未覆盖学科/未登录/离线顺滑展示刷题进度、正确率与薄弱标签，配极轻说明；未归类题目在角落安静提示条数。 | 拒绝上下两套互相打架的报表，也拒绝把推断掌握度与本地正确率混算成单一数字。 |
| **D06** | `今日` 与 `学情` 边界 | **`今日`（`/`）= 执行台**（排期 + 自动核销）；**`学情`（`/analytics`）= 体检台**（诊断 + 根因 + 随时加练）。`学情` 首屏不叫“最值得做的 1～3 件事”，改为「当前诊断焦点」；若焦点已在今日任务中则标 `已在今日`。 | 拒绝两页各推一套 1～3 件事导致任务冲突；拒绝破坏「今日任务由系统派发、自动核销」的规则。 |
| **D07** | `学情` 顶层结构 | 顶部 **2 个主标签**：`概览`（默认）+ `知识地图`（按学科切换）。原 5 页中的薄弱点 / 脆弱点 / 先修预警收拢为 `概览` 内的可筛选待补清单。 | 拒绝拆成 5 个零碎页面或 3 个标签，降低学生心智负担。 |
| **D08** | 话术与状态分档 | **全人话化**（标题不裸写缩写，小数收进悬停/详情）；统一为 **4 态**（`真正掌握 / 表面熟悉 / 存在风险 / 仍需验证`）+ `未开始`；默认仅展示**用户相关学科**。 | 拒绝裸露 `LVR`、`higher_math`、脆弱度小数；拒绝向空账号倒出 21 科上千个未接触节点。 |
| **D09** | 去练题无题兜底 | **行内诚实提示 + 双出口**：提示本地题库暂无相关题；主按钮「让 Tina 讲一遍并出题」（用户主动触发），次按钮「去资料页上传/出题」。 | 拒绝弹出报错框，也不让用户卡死在“暂无习题”死胡同。 |
| **D10** | 刷题后即时反馈 | **仅在整组交卷 / 完成结算页**展示 1 行轻量同步条（带「去学情查看 →」）；单题作答时不弹窗、不强跳百分比。`学情` 页内保留上次更新时间与手动刷新。 | 拒绝单题跳动百分比，避免打断刷题心流及受异步同步延迟干扰。 |
| **D11** | 异议与状态核验 | 节点详情栏底部保留轻入口「判断不准？让 Tina 核验」，带节点上下文打开 Tina，经追问/题目核验后更新；**不提供手动滑块改分**。 | 拒绝自评直接覆盖真实作答证据，守住「可验证认知状态」底线。 |
| **D12** | 移动端 `知识地图` | 手机端（`<768px`）**默认展示「按阶段分组的列表视图」**，点节点从底部滑出 `BottomSheet` 详情；顶部保留「查看全图」按钮可切到可缩放画布。 | 拒绝在窄屏默认渲染密集横向多列画布。 |

---

## 二、领域定位、导航与信息架构

### 2.1 `今日` vs `学情` 职责与同源数据流

```text
                      ┌──────────────────────────┐
   本地作答 / 交卷 ──▶│   可信认知网络（tcn 插件）  │
                      │ 掌握状态 · 前置断点 · 表面熟悉 │
                      └───────┬──────────┬───────┘
                              │          │
              （藏在背后派发任务）          （摊开诊断与证据）
                              ▼          ▼
        ┌─────────────────────────┐  ┌─────────────────────────────┐
        │   今日（/）· 执行台       │  │   学情（/analytics）· 体检台   │
        │ · 回答：今天按计划干哪几件 │  │ · 回答：我现在什么状态/卡在哪   │
        │ · 居中 Tina 输入框       │  │ · 当前诊断焦点（根因 + 证据）  │
        │ · 1~3 项自动核销今日任务  │  │   └ 若在今日任务中 → 标「已在今日」│
        │ · 仅在任务行加轻原因标签  │  │ · 完整待补清单 / 知识地图     │
        │   （前置断点 / 复测验证）  │  │ · 随时加练（不写入今日待办）   │
        └─────────────────────────┘  └─────────────────────────────┘
```

### 2.2 三种图谱的分工与命名收敛

| 图谱 | 面向用户名称 | 底层结构与来源 | 入口归属 | 本期（P0）动作 | 远期（P1+）规划 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 单书目录树 | **章节导图**（原「知识图谱」） | 单书「书 → 章 → 要点」3 层树（`ChapterMindMap.tsx`、`GraphCanvas.tsx`） | `资料`（`/library`）、`笔记`（`/notes`）、`/study/graph` | 将 `/study/graph` 对应入口文案由「知识图谱」改名为「章节导图」，避免与 `学情` 撞名（路由 `/study/graph` 保持不变以兼容旧链接）。 | 等节点映射准确度提升后，在要点旁叠加极轻状态圆点，支持单向跳往 `学情 → 知识地图` 查看前后依赖。 |
| 学科先修图 | **知识地图**（视图：`先修图` / `列表`） | 跨书学科先修 DAG（`inner_edges` + 4 态掌握度 + 阶段分层） | `学情` 第二个标签（`/analytics?tab=map`） | **完整实现**：阶段轨道、选中局部聚焦、列表搜索、**「仅看已学」开关**、右侧/底部详情栏。 | 接入学科文档映射，点击节点可回看关联讲义片段。 |
| 已学足迹图 | **关联星图**（视图：有则显、无则隐） | 仅抽取**已接触节点**及其 `inner_edges` / `cross_edges`（15 个学科自带跨学科边） | `学情 → 知识地图` 第三视图（隐藏态不占位） | 本期**不开发自由星图画布**；在规格书 §6.5 与 Issue `BE-9` 中预留契约；用 `先修图` 的「仅看已学」先行满足核心诉求。 | 满足 `visited_nodes >= 3 && edges >= 1` 时自动亮出视图切换，展现“已打通的知识网”（含跨学科连线，如 `高数 → 物理`）。 |

**`/study/graph` 改名涉及的现有前端位置（路由不变）**：
- `frontend/src/components/layout/Topbar.tsx`（`"/study/graph": "章节导图"`）
- `frontend/src/features/dashboard/DashboardPage.tsx`（`MORE_LINKS`）
- `frontend/src/features/library/LibraryHubPage.tsx`（单书操作菜单与顶部链接）
- 同步更新对应单元测试断言（`DashboardPage.test.tsx`、`LibraryHubPage.test.tsx`）

### 2.3 路由、导航与插件生命周期

- **主导航冻结不变**：桌面左侧栏保持现有 6 个 2 字入口（`今日 / 资料 / 刷题 / 笔记 / 学情 / 插件`），移动端保持 `4 Tab + 相机岛`（`学情` 位于 `今日` 的「更多」抽屉）。
- **侧栏插件位过滤**：在 `frontend/src/features/settings/pluginNav.ts` 中，`plugin_id === "tcn"`（或后续后端声明 `tier === "core"` / `nav_hidden === true`）**不注入**侧栏与移动端「插件页面」列表，不占用 `PLUGIN_NAV_MAX_ITEMS = 5` 配额。
- **`学情` 查询参数（支持刷新与深链）**：
  - `/analytics` → 默认 `tab=overview`
  - `/analytics?tab=map&domain=<domain_id>&node=<encodeURIComponent(node_id)>&onlyVisited=1&view=map|list`
  - `/analytics?tab=overview&domain=<domain_id>&kind=all|prereq|familiar|risk`
- **兼容旧插件路由（在 `PluginPage.tsx` 拦截 `pluginId === "tcn"` 并 `Navigate replace`）**：

| 旧路径 | 重定向目标 |
| :--- | :--- |
| `/plugins/tcn/page`、`/plugins/tcn/page/overview` | `/analytics?tab=overview` |
| `/plugins/tcn/page/domains` | `/analytics?tab=overview#domains` |
| `/plugins/tcn/page/gaps` | `/analytics?tab=overview&kind=risk#checklist` |
| `/plugins/tcn/page/vulnerabilities` | `/analytics?tab=overview&kind=familiar#checklist` |
| `/plugins/tcn/page/lvr` | `/analytics?tab=overview&kind=prereq#checklist` |

- **插件管理与设置（单一数据源开关）**：
  - `PluginsPage.tsx`：左栏新增置顶分组**「核心能力」**（位于「内置/官方」之前），展示 `可信认知网络`；**隐藏卸载按钮**（后端同步拒绝 `DELETE`）。右栏展示人话版「连接与同步自检」面板（登录状态 / 服务状态 / 覆盖学科 / 同步队列：已同步·待同步·跳过·失败）与「立即检测」按钮，**严禁吐出原始 `<pre>` JSON**。
  - `PluginMarketPage.tsx`：过滤 `tier === "core"` 或 `hide_from_market === true` 的条目，不在市场中出现。
  - `SettingsPage.tsx`：遵守 `DESIGN.md` 的 4 分区限制，在**「账号与云同步」**内新增 `SettingsGroup`「隐私与智能诊断」→ 1 条 `SwitchRow`「开启实时知识追踪与前置断点诊断」。
  - **两处开关共用同一接口**：`PUT /api/v1/system/plugins/tcn`（`{ enabled }`）并触发 `notifyPluginsChanged()`。
  - **关闭确认**：用户由开切关时，弹出 `AlertDialog`（L4）：说明 *「暂停后，学情页将仅显示本地刷题统计，不再推断前置断点或上报新做题方向；已有本地记录与历史诊断不会删除，随时可以重新开启。」*（按钮：`保持开启` / `确认暂停`）。

---

## 三、页面结构与交互规格

### 3.1 `学情 → 概览`（模板 E · 数据复盘页）

> 桌面端遵循 `DESIGN.md` **L2 发丝线流**（`AppShell maxWidth={960}`，`divide-y divide-line-light`，**禁止套 `rounded-2xl shadow-card` 大卡片**）；移动端使用 `mobileSurface="grouped"` + `InsetGroup` / `InsetRow`。

```text
┌────────────────────────────────────────────────────────────────────┐
│ 学情                                      [● 已同步 · 2 分钟前 ▾]  │
│ 看清当前掌握状态与前置断点，随时加练复盘        [去刷题] [去资料]     │
│                                                                    │
│ ( 概览 | 知识地图 )                      [全部学科 ▾]               │
├────────────────────────────────────────────────────────────────────┤
│ 当前诊断焦点 · 综合掌握度 62.4% · 基础结构：几处前置待补 (i)         │
│ 一句话结论：你在「微分中值定理」等 2 处卡壳，根因集中在前置基础点。    │
│                                                                    │
│ · 洛必达法则   [前置断点] [已在今日]                 [去完成] [问 Tina]│
│   阻挡「微分中值定理」「泰勒公式」 · 本地对 1 错 3 · 高等数学          │
│ · 谓词逻辑     [表面熟悉]                           [去验证] [问 Tina]│
│   本题正确率高，但前置「命题与联结词」偏弱 · 离散数学                  │
│ · 夹逼准则     [存在风险]                           [去练题] [问 Tina]│
│   掌握度偏低（38%）· 本地对 2 错 4 · 高等数学                         │
├────────────────────────────────────────────────────────────────────┤
│ 各学科掌握一览                                      在地图中查看 →  │
│ 高等数学     掌握 64% · 已接触 28 / 233   [██████░░░░] · 3 处待补  › │
│ 离散数学     掌握 58% · 已接触 14 / 100   [█████░░░░░] · 2 处待补  › │
│ 个人资料与未覆盖学科（仅本地统计）                                    │
│   其他 2 份文档 · 已作答 18 题 · 正确率 72%（暂未支持先修断点诊断）   │
├────────────────────────────────────────────────────────────────────┤
│ 待补清单（12）              [全部] [前置断点 3] [表面熟悉 2] [存在风险 7]│
│ 洛必达法则 · 高等数学       前置断点 · 影响 3 个后续点   38%  [去练题] │
│ 谓词逻辑 · 离散数学         表面熟悉 · 缺前置 1 个       82%  [去验证] │
│ ...（默认展示前 6 条，底部「展开全部 12 条」；点行打开节点详情）       │
│ 角落轻注：另有 11 题未归类到知识点，暂未计入诊断。                    │
├────────────────────────────────────────────────────────────────────┤
│ 学习报告（保留现有）                               [生成学习报告]   │
│ 学习分析报告 · 2 个版本 · 生成于 昨天 21:30          查看完整报告 →  │
├────────────────────────────────────────────────────────────────────┤
│ 刷题与学习量（保留现有 4 列发丝线指标带）                             │
│ 知识库文档 6  │  已出题文档 4  │  题库题目 142  │  综合正确率 74%    │
├────────────────────────────────────────────────────────────────────┤
│ 按文档刷题进度（保留现有 ProgressMeter 列表）                        │
├────────────────────────────────────────────────────────────────────┤
│ 最近练习（保留现有双栏：刷题会话 / 最近作答）                         │
├────────────────────────────────────────────────────────────────────┤
│ 成就（保留现有，如有数据则显示）                                      │
└────────────────────────────────────────────────────────────────────┘
```

- **同步状态 Popover（右上角）**：点击轻量状态点弹出 L4 `Popover`，展示上次同步时间、登录态、同步队列计数（已同步 / 待同步 / 跳过 / 失败）与「立即刷新」按钮，底部附「管理核心能力 →」跳 `/plugins?select=tcn`。
- **与现有 `各知识点掌握情况`（本地 Tag 诊断）的整合**：
  - 当 `tcn` 已启用且存在诊断数据时：**「待补清单」**替代原本地 Tag 块（并在行副标题/详情内嵌本地对错证据）；若仍有未归类到知识点的本地薄弱标签，收进待补清单底部折叠区「未归类本地标签（N）」，依然支持跳 `/practice?tab=weak&tag=...`。
  - 当 `tcn` 暂停 / 未登录 / 离线 / 仅未覆盖学科时：隐藏「当前诊断焦点」「各学科掌握一览」「待补清单」，直接展示顶部轻量 1 行状态说明 + **原有 `LearningAnalyticsPage` 完整本地统计**（含 `各知识点掌握情况`）。
- **`已在今日` 匹配规则**：`LearningAnalyticsPage` 并发轻读 `tasksApi.getToday()`；若某 `pending` 任务的 `payload.node_id === item.node_id`（兼容后端未提供 `node_id` 时按 `payload.tag` 精确匹配去前缀节点名），则该焦点行显示 `已在今日` 徽标，主按钮变为「去完成」并直接导航至 `resolveTaskRoute(task)`。
- **空态约束**：`total_steps === 0` 时，严禁把 TCN 空画像返回的 1116 个默认节点当薄弱点渲染；展示诚实引导条，主操作「去刷题」，次操作保留下方本地记录（如有）。

### 3.2 `学情 → 知识地图`（模板 D × 模板 C）

> 切到 `知识地图` 时，桌面端采用全宽 L1 白纸（`AppShell maxWidth={null} noPadding`）+ 顶部极简控条 + `1px border-l` 右侧节点详情栏（与全局 Tina 共用同张白纸，零圆角浮框）。

```text
┌────────────────────────────────────────────────────────────────────┐
│ 学情  ( 概览 | 知识地图 )   [高等数学 ▾]   [先修图 | 列表]           │
│ [开关 仅看已学]   [搜索知识点…]   已接触 28/233 · 阶段 1–4/7   [全屏] │
├──────────────────────────────────────────────┬─────────────────────┤
│ 按先修依赖从左到右分层（非教材章节）  ◀ 阶段 ▶ │ 节点详情        [×] │
│                                              ├─────────────────────┤
│  阶段 1       阶段 2         阶段 3           │ 洛必达法则          │
│  ┌────────┐  ┌────────┐    ┌────────────┐    │ 高等数学 · 阶段 2   │
│  │● 极限   │─▶│● 导数   │──▶│▲ 微分中值   │    │ [存在风险 · 38%]    │
│  └────────┘  └────────┘    │  定理       │    │                     │
│                            └────────────┘    │ 为什么这么判断      │
│  ┌────────┐  ┌──────────┐       ▲            │ 本地作答 4 题       │
│  │● 无穷小 │─▶│◆ 洛必达法则│─────┘            │ 对 1 · 错 3 · 不会 0│
│  └────────┘  │ (选中高亮) │                  │ 置信度：中等 (i)    │
│              └──────────┘                    │ ─────────────────   │
│  （其余无关节点淡化至 opacity-25）             │ 需要先掌握（前置 2） │
│                                              │ · ● 导数概念  82% › │
│                                              │ · ● 极限概念  79% › │
│                                              │ ─────────────────   │
│                                              │ 学完可解锁（后续 2） │
│                                              │ · 微分中值定理（受阻）│
│                                              │ · 泰勒公式        › │
│                                              │ ─────────────────   │
│  图例：● 真正掌握  ◐ 表面熟悉  ▲ 存在风险      │ [   去练题（6 题） ] │
│       ? 仍需验证  ○ 未开始                   │ [   让 Tina 讲解   ] │
│                                              │                     │
│                                              │ 判断不准？让Tina核验 │
└──────────────────────────────────────────────┴─────────────────────┘
```

- **默认选中节点**：若 URL 带 `node`，优先选中；否则优先选 `next_nodes[0]`（最关键的待补节点），再退回 `last_active_node` 或第一个已接触节点。
- **阶段轨道算法**：复用 `zhishi-web` `cockpitMapModel.ts` 的 Kahn 拓扑分层思路（`阶段 1..N`），并在画布左上角固定一行小字说明「按先修依赖分层，非教材章节」。同阶段节点过多时，列内展示前 6 个并附「查看全部 N 个」按钮，点击弹出 `Sheet`（桌面）/ `BottomSheet`（手机）按状态筛选与搜索。
- **局部聚焦交互**：点击或键盘方向键选中任意节点时：
  - 节点自身高亮相邻边框（`border-sea` + `2px` 环）；
  - 直接前置边（未过关用 `--danger` / `--ember`，已掌握用 `--success`）与直接后续边（`--sea`）实线高亮；
  - 其余非关联节点与边淡化至 `opacity-25`（过渡 `140ms ease-out-snappy`，`motion-reduce` 立即切换）；
  - 点击画布空白处或按 `Esc` 清除聚焦，恢复全图可见度。
- **「仅看已学」开关**：开启后过滤掉 `status === "unseen"`（`mastery === null`）的节点，仅保留已接触节点及它们之间的边，并重新隐藏空阶段列；若过滤后节点数为 0，画布内居中展示诚实空态「当前学科还没有已接触的知识点」+ 按钮「显示全部节点」。
- **双侧栏共存防挤压（硬规则）**：
  - 桌面 `≥1440px` 且全局 Tina（`368px`）打开时：主画布宽 ≥ `500px`，允许详情栏（`300px`）常驻。
  - 桌面 `<1440px` 且全局 Tina 打开，或视口 `<1200px` 时：详情栏**不挤占画布**，点击节点后以覆盖式右抽屉 `Sheet`（平板/窄桌面）或 `BottomSheet`（手机 `<768px`）呈现；关闭全局 Tina 后恢复并排。
  - **严禁叠加双 Tina**：点击「让 Tina 讲解」或「让 Tina 核验」一律复用全局 `UIContext.openTinaWithPrompt()` 与 `setTinaContextLabel()`，绝不在详情栏内自建对话输入框。
- **列表视图（`view=list`）**：按 `阶段 1..N` 分组展示发丝线行，支持关键词实时搜索、状态筛选与「仅看已学」同步生效；键盘可完整导航。
- **无图谱接口时的降级**：当 `GET /api/v1/plugins/tcn/graph` 返回 `404` / `501` 时，`先修图` 分段禁用并带轻提示「完整图谱即将上线，当前展示诊断列表与局部先修链」，自动切到 `列表` 视图；点击任意节点，详情栏仍利用 `gaps / vulnerabilities / lvr` 拼出**「前置 → 当前 → 后续」局部依赖链**。

### 3.3 节点详情栏与三大闭环动作

| 动作 | 触发按钮 | 有本地匹配题 / 正常路径 | 无题 / 降级路径 | 遵守约束 |
| :--- | :--- | :--- | :--- | :--- |
| **去练题**（`表面熟悉` 时文案改为「去验证」） | 主按钮（`shape="pill"`）；若已在今日任务则为「去完成今日任务」 | 创建或跳转 `/practice?tab=weak&tag=<matched>`（后端支持 `BE-5` 后直建节点专项 `quiz/session`）。 | **行内展开温和提示**（不弹窗、不报红）：*「本地题库里暂时没有「XX」的相关题目。」*<br>① 主按钮 **「让 Tina 讲一遍并出题」** → 唤起 Tina 携带约束提示词（先精讲核心，再出 1～3 道递进摸底题）；<br>② 次按钮 **「去资料页上传/出题」** → 跳 `/library`。 | 用户主动触发，绝不强制弹窗出题；无假按钮。 |
| **让 Tina 讲解** | 次按钮（`variant="secondary"`） | `setTinaContextLabel("<学科> · <节点>", "page")` + `openTinaWithPrompt(...)`（附带当前状态与未掌握前置点，要求从前置断点讲起，讲完仅提供可选 1 题自测）。 | Tina 不可用时由全局 Tina 栏现有错误态兜底。 | 遵守单对话流铁律，克制追问。 |
| **异议核验** | 底部文本按钮「判断不准？让 Tina 核验」 | 打开 Tina，发送带节点当前状态与本地对错证据的核验请求，请 Tina 通过 1～2 句追问或 1 道题核验。 | 核验后若 `BE-7` 已上线，由后端按核验事件写回；未上线时诚实提示「当前仅支持对话核验，继续作答后状态会自动更新」。 | **无手动改分滑块**；自评绝不直接覆写证据。 |

### 3.4 跨页轻量联动

1. **`今日`（`DashboardPage.tsx` / `TasksPage.tsx` `DailyTaskRow`）**：
   - 不新增卡片或分区。
   - 仅当 `task.payload?.source` 为 `"tcn_gap"` 时在任务标题旁显示 `Badge variant="ember" size="sm"` `前置断点`；为 `"tcn_vulnerability"` 时显示 `Badge variant="warning" size="sm"` `复测验证`。无该字段时**完全不渲染**（零侵入）。
2. **`刷题完成页`（`QuizPage.tsx`「本轮练习完成」区，约 L1460）**：
   - 仅在 `tcn` 已启用 **且** 已登录 **且** 本轮包含 `correct`/`wrong` 作答时，在结果汇总下方渲染 1 行轻量同步条（无外框大卡片，仅 `border-t border-line-light` 极轻一行）：
     - 同步中：`正在同步本次作答到认知诊断…`
     - 已同步（有匹配节点）：`已更新「洛必达法则」等 2 个知识点的状态 · 查看学情 →`（跳 `/analytics?tab=overview`）
     - 全部跳过（无标签/未覆盖学科）：`本次作答已保存到本地；暂无可归类到诊断学科的知识点。`
     - 失败/离线：`本次作答已保存到本地，待联网或稍后自动同步。`
   - **单题作答（`QuizAnswerFeedback.tsx`）保持原样，不插入任何诊断弹窗或百分比跳动。**
3. **`插件` 页（`PluginsPage.tsx`）与 `设置` 页（`SettingsPage.tsx`）**：见 §2.3。

### 3.5 响应式断点规格

| 视口断点 | `学情 → 概览` | `学情 → 知识地图` | 节点详情栏 |
| :--- | :--- | :--- | :--- |
| **宽桌面 `≥1440px`** | 居中 `maxWidth={960}` 发丝线流 | 全宽画布，默认 `先修图`（最多同时可见 5 阶段） | 右侧 `320px` `1px border-l` 常驻（Tina 打开时收为 `300px` 仍并排） |
| **窄桌面 `1200–1439px`** | 同上 | 全宽画布，最多同时可见 3–4 阶段 | 默认常驻 `300px`；**全局 Tina 打开时改为覆盖式右抽屉 `Sheet`** |
| **平板 `768–1199px`** | 同上（左侧栏默认 `60px` 图标轨） | 全宽画布，默认 `先修图`（2–3 阶段）或 `列表` | 点击节点弹出覆盖式右抽屉 `Sheet` |
| **手机 `<768px`** | `bg-ios-grouped` + `InsetGroup`（`rounded-[20px]`）+ 30px 标题 | **默认「按阶段分组的列表视图」**；顶部「查看全图」切可双指缩放/拖拽画布（触控热区 ≥ `44×44px`） | 点击节点从底部滑出 `BottomSheet`（`rounded-t-[34px]`） |

### 3.6 视觉 Token 与动效红线（严格对接 `DESIGN.md`）

- **零裸色值**：包括 SVG 图谱连线、节点描边与背景，全部使用 CSS 变量（`var(--sea)`、`var(--success)`、`var(--warning)`、`var(--danger)`、`var(--ember)`、`var(--info)`、`var(--line)`、`var(--line-light)`、`var(--surface)`、`var(--ink)`、`rgb(var(--sea-rgb) / 0.14)`），禁止 `#HEX` / `rgba()` 字面量，确保 `npm run check:redlines` 0 违规且天然支持暗色模式。
- **零卡片盒与幽灵卡**：桌面端内容流一律 `divide-y divide-line-light`，不使用 `rounded-2xl border shadow-card` 或边框+阴影双叠。
- **数字排版**：所有百分比、题数、节点计数、时间强制 `tabular-nums`。
- **动效（静水流体）**：
  - `概览 ↔ 知识地图` 顶层 Tab 切换：`90ms` 渐显，位移 `0px`。
  - 节点悬停/聚焦淡化：`140ms ease-out-snappy`（仅过渡 `opacity`、`border-color`、`background-color`，禁用 `transition: all` / `ease-in` / `scale(0)`）。
  - `prefers-reduced-motion: reduce`：所有位移动效归零，仅保留 `120ms` 透明度交替与颜色变化。
- **无障碍（WCAG AA）**：状态编码必须采用**「颜色 + 图标/符号 + 中文标签」三重区分**（不只靠红/绿颜色区分）。

---

## 四、术语体系、状态分档与双口径计算规则

### 4.1 掌握状态（4 态 + 未开始）

| 内部枚举 | 界面中文名 | 判定规则（优先采用后端明确返回） | `Badge` 变体 | 图谱节点 Token（色 + 图标） |
| :--- | :--- | :--- | :--- | :--- |
| `mastered` | **真正掌握** | 后端标记为 `mastered`；或兜底：已访问且 `mastery >= 0.70` 且无薄弱前置 | `success` | `--success` / `--success-soft` · `Check` |
| `familiar` | **表面熟悉** | 位于 `vulnerabilities` 列表（`mastery >= 0.70` 但存在至少 1 个薄弱前置） | `warning` | `--warning` / `--warning-soft` · `TriangleAlert` |
| `risk` | **存在风险** | 位于 `gaps` 列表或为未过关前置断点（已访问且 `mastery < 0.60`） | `ember`（若为阻挡后续的**前置断点**，焦点/清单标签用 `danger` `前置断点`） | `--ember` / `--ember-subtle` · `AlertCircle` |
| `verify` | **仍需验证** | 后端标记为 `verify`；或兜底：已访问但证据不足（`attempts < 2`）或 `0.60 <= mastery < 0.70` | `info` | `--info` / `--info-soft` · `HelpCircle` |
| `unseen` | **未开始** | `visited === false` 或 `mastery === null` 或 `total_steps === 0` | `neutral` | `--line` / `--paper-2` · 空心圆点 |

> *注：未访问节点绝不因为引擎返回默认先验分数（如 `0.45`）而被标为「存在风险」；`visited === false` 一律归为 `未开始`。*

### 4.2 学术指标人话翻译

| 原始字段 / 术语 | 界面主展示 | 悬停 Tooltip / 详情展示（供好奇用户查看） |
| :--- | :--- | :--- |
| 插件名 `TCN 学情` | **可信认知网络**（副标：实时知识追踪） | 在 `插件` 详情元信息中保留插件 ID `tcn` |
| `overall_mastery` | `62.4%`（`× 100`，1 位小数） | 仅基于已覆盖学科的推断结果，不含未归类题目 |
| `global_lvr` + `lvr_level` | **基础结构**：<br>`none` / `normal` → `结构稳固`<br>`low` / `warning` → `少量前置待补`<br>`medium` → `几处前置待补`<br>`high` / `critical` → `建议先回补前置` | `先修断层率（LVR）0.075 · 衡量“学会了进阶点但基础点偏弱”的比例` |
| `vulnerability_score` | 归入 `表面熟悉` 并展示具体缺哪个前置点 | `脆弱度 0.62` |
| `lvr_alert.gap` | 排序依据，展示「阻挡后续：`XX`」 | `前后掌握度差值 0.37` |
| `node_id`（如 `higher_math:洛必达法则`） | 去前缀显示 `洛必达法则` | 仅排障/日志可见完整 ID |
| `total_steps` | 纳入「已分析作答 N 次」 | 与本地全部作答数区分说明 |

### 4.3 21 个学科领域中文名映射（前端内置兜底表，优先用后端 `domain_label`）

对齐 `zhishi-web/src/features/portal/data/portalGraphData.json`：

- **数学**：`higher_math` 高等数学、`math` 数学基础、`linear_algebra` 线性代数、`probability` 概率统计、`discrete_math` 离散数学
- **计算机**：`data_structure` 数据结构、`c_lang` C 语言、`computer_org` 计算机组成原理、`os` 操作系统、`network` 计算机网络、`database` 数据库原理、`ml_intro` 机器学习导论、`software_eng` 软件工程
- **物理与电子**：`physics` 物理学、`univ_physics` 大学物理、`circuit_analysis` 电路分析、`analog_elec` 模拟电子、`digital_elec` 数字电子
- **通识与经管**：`politics` 政治理论、`accounting` 会计学、`cet_english` 大学英语
- 未知新领域 ID：回退展示后端 `domain_label`，再无则展示去下划线的原字符串（不崩溃）。
- **展示过滤**：默认仅列出**用户有资料归属、或 `visited_count > 0`、或有作答步骤**的学科。

### 4.4 统一展示与口径诚实原则

- **支持学科**：主数字展示诊断状态；点开节点后固定展示「判断依据：本地作答 X 题（对 A · 错 B · 不会 C）」。若本地无记录但云端有记录（例如跨设备做过题），如实展示「来自账号云端学习记录，本机暂无作答明细」。
- **未覆盖学科**：不渲染 `0%` 或红色错误，收在「其他文档（仅本地统计）」分组中展示刷题进度与正确率，附轻注 *「暂未支持先修断点诊断，以下为你的刷题记录」*。
- **未归类题目（`skipped_no_node > 0`）**：不放在首屏打扰，只在待补清单底部与同步 Popover 中安静提示 *「另有 N 题未归类到知识点，暂未计入诊断」*。
- **历史旧题不回填**：在「0 记录但本地已有作答」空态中明确说明 *「开启前的旧作答暂不自动补报，后续新完成的练习会自动计入」*。

### 4.5 发现并需同步修正的上游矛盾

1. **学科数矛盾**：`tcn` v0.3.1 文档 §4.2 自检示例为 21 科（与图谱目录一致），但 §4.2 空态与 §8.1 写“仅 4 科”。（见 `BE-3`）
2. **同步文案矛盾**：v0.3.1 §4.2 空态写“本地刷题记录不会计入”，与 §1 / §5.3 自动上报相反。（见 `BE-3`）
3. **枚举漂移**：`lvr_level` 在插件文档为 `none/normal/low/medium/high`，在 `zhishi-web` 为 `normal/warning/critical`；前端先兼容两套，后端统一。（见 `BE-3`）
4. **旧文档术语**：v0.3.1 文档多处使用已停用的旧品牌名，需按 `CONTEXT.md` 清理。（见 `BE-3`）
5. **词汇表笔误**：工作区根 `CONTEXT.md` L32 写为「表明熟悉」，界面统一采用更通顺的「**表面熟悉**」，后续顺手更正 `CONTEXT.md`。

---

## 五、完整状态机与异常态兜底矩阵

| # | 状态 / 场景 | 判定条件 | 面向用户的中文提示 | `学情 → 概览` 表现 | `学情 → 知识地图` 表现 | 恢复 / 下一步动作 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | **加载中** | 首次拉取尚未返回 | — | 顶部 `Skeleton` 占位，不闪跳空态 | 画布中心轻量 `Spinner` +「正在读取知识地图…」 | — |
| 2 | **正常就绪** | 插件已启用、已登录、`total_steps > 0`、`graph` 可用 | 同步点「已同步 · X 分钟前」 | 完整诊断焦点 + 学科一览 + 待补清单 + 本地统计 | 完整阶段先修图 + 列表 + 局部聚焦 | 去练题 / 去验证 / 问 Tina / 刷新 |
| 3 | **插件未安装 / 未就绪** | `systemApi.getPlugins()` 无 `tcn` 或 `state !== "ready"` | 不在首屏弹刺眼错误；若 `failed/blocked` 则在同步条提示「认知诊断暂未就绪」 | 静默退回纯本地统计 | 隐藏 `知识地图` Tab（仅展示 `概览` 内容，不留空壳） | 若 `failed`，提供「查看插件状态 →」 |
| 4 | **沙箱隔离受限** | 插件 `trust === "explicit"` 或自检返回沙箱受限码 | 「当前运行方式无法读取账号登录态，暂仅展示本地统计」 | 1 行轻提示 + 纯本地统计 | 隐藏 `知识地图` Tab 或展示说明空态 | 引导前往「插件 → 核心能力」 |
| 5 | **用户主动暂停** | `tcn.enabled === false` | 「已暂停实时知识追踪，当前仅显示本地刷题统计」 | 1 行温和提示条 + 纯本地统计 | 空态提示已暂停 + 「重新开启」按钮 | 点击「重新开启」直接调用启用接口 |
| 6 | **未登录 / 登录失效** | `AuthContext` 无云端登录态或接口返回 `401` | 「登录竹渐账号后即可查看前置断点与知识地图；以下为你的本地刷题记录」 | 1 行轻提示条 + 纯本地统计 | 诚实空态 + 「登录账号」按钮 | 跳转 `/login`（保留回跳地址） |
| 7 | **离线 / 服务超时** | 网络断开、超时或 `5xx` | 若有上次缓存：「暂时连不上诊断服务，正在显示上次结果（X 分钟前）」；无缓存：「诊断服务暂时不可用，本地刷题记录不受影响」 | 有缓存保留并标灰；无缓存退回纯本地统计 | 有缓存保留；无缓存展示 `InlineErrorCard` + 重试 | 「再试一次」 |
| 8 | **已登录但 0 诊断记录** | `total_steps === 0`（含 0 题新人 / 仅旧题未回填 / 仅未覆盖学科） | 无本地题：「完成几道练习后，这里会帮你定位前置断点」；有本地题：「你的本地练习暂未生成诊断（仅统计开启后、带知识点标签的已支持学科题目）」 | 隐藏 1116 默认空节点；显示引导条 + 下方已有本地统计 | 若用户已导入支持学科资料，仍可查看**全灰「未开始」先修结构**供预览；否则展示空态 | 「去刷题」 / 「导入讲义」 |
| 9 | **仅有 4 接口、无图谱接口** | `GET /graph` 返回 `404` 或 `501` | 「完整图谱即将上线，当前展示诊断列表与局部先修链」 | 完全正常 | 自动切 `列表` 视图，禁用 `先修图` 分段，详情栏展示局部 `前置→当前→后续` | 点击列表项正常诊断与加练 |
| 10 | **局部接口失败** | `summary` 成功，但 `gaps`/`vulnerabilities`/`lvr` 中某项失败 | 仅在对应筛选/区块内显示 1 行「该部分明细暂时没取到」 | 其余成功区块照常渲染，不整页白屏 | 照常渲染，缺少的明细项显示「—」 | 局部「重试」按钮 |
| 11 | **搜索无结果 / 仅看已学为空** | 前端筛选后列表长度为 0 | 「没有找到匹配的知识点」/「当前学科还没有已接触的知识点」 | 清单区内轻空态 | 画布/列表内轻空态 | 「清空筛选」/「显示全部节点」 |
| 12 | **去练题无匹配题** | 匹配题数为 0 | 「本地题库里暂时没有「XX」的相关题目」 | 详情栏/行内展开双出口 | 同左 | 主「让 Tina 讲一遍并出题」/ 次「去资料页上传/出题」 |

---

## 六、前后端接口契约（两层渐进）

### 6.1 通用硬约定

1. **禁止将 `node_id` 放进 URL 路径段**：合法节点 ID 可能包含 `/`（如 `higher_math:0/0型不定式极限`），经代理 `%2F` 易触发 `404`。所有接收 `node_id` 的接口**一律走 Query 参数（`?node_id=...`）或 JSON 请求体**。
2. **隐私脱敏**：所有面向前端的接口与自检结果不得暴露 `TCN_API_KEY`、`user_hash`、上游云端内网地址或原始堆栈。
3. **身份隔离**：全部 `/api/v1/plugins/tcn/*` 接口按当前登录会话隔离，**禁止**写入进程级全局 `PluginSlot` 内存。

### 6.2 第一层：兼容 `tcn` v0.3.1 现有接口（已存在，立即可联调）

| 方法与路径 | 用途 | 关键返回字段（前端做宽容适配） |
| :--- | :--- | :--- |
| `GET /api/v1/plugins/tcn/summary` | 账号诊断摘要 | `overall_mastery`, `global_lvr`, `lvr_level`, `total_steps`, `last_active_node?`, `updated_at?`, `domain_summary[{ domain, domain_label?, mastery_avg, node_count, visited_count, user_related? }]` |
| `GET /api/v1/plugins/tcn/gaps` | 薄弱点列表（`?limit=50&threshold=0.6&domain=`） | `total`, `items[{ node_id, name, domain, mastery, visited, child_count?, prereq_ids? }]` |
| `GET /api/v1/plugins/tcn/vulnerabilities` | 表面熟悉 / 脆弱点列表（`?limit=50&domain=`） | `total`, `items[{ node_id, name, domain, mastery, vulnerability_score, weak_prereqs[{ node_id, name, mastery }] }]` |
| `GET /api/v1/plugins/tcn/lvr` | 先修断层违例（`?limit=20&domain=`） | `global_lvr`, `lvr_level`, `items[{ parent_id, parent_name, parent_mastery, child_id, child_name, child_mastery, gap, domain?, suggestion? }]` |
| `POST /api/v1/plugins/tcn/check` | 连接与登录自检 | 建议返回结构化字段（见 `BE-4`），前端不再渲染原始 JSON |

### 6.3 第二层：新增 / 补齐契约（对应 §八 Issue 清单）

| 方法与路径 | 关联 Issue | 请求参数 / Body | 关键响应形状 | 未就绪时前端降级 |
| :--- | :--- | :--- | :--- | :--- |
| `GET /api/v1/system/plugins`（扩展） | `BE-1` | 无 | `PluginItem` 新增 `tier?: "core" \| "official" \| "community"`、`preinstalled?: boolean`、`hide_from_market?: boolean`、`nav_hidden?: boolean` | 前端暂对 `plugin_id === "tcn"` 做白名单兜底 |
| `GET /api/v1/plugins/tcn/graph` | `BE-2` | `?domain=higher_math&only_visited=0\|1` | 对齐 `zhishi-web` `DocumentTcnGraph`：`{ domain, domain_label, updated_at, nodes: [{ id, name, mastery, status, visited, confidence?, attempts?, correct?, wrong?, unknown?, exam_weight? }], edges: [{ source, target, weight? }], next_nodes: [{ id, name, mastery, reason, kind }] }` | `404/501` 自动降级为「列表 + 局部前置链」 |
| `GET /api/v1/plugins/tcn/node` | `BE-5` | `?node_id=<encoded>` | `{ id, name, domain, domain_label, status, mastery, confidence, visited, local_evidence: { correct, wrong, unknown, last_answered_at? }, matched_question_count, matched_tags: string[], prerequisites: [...], dependents: [...] }` | 用 `graph` + `analyticsApi.getTagStats()` 近似聚合 |
| `GET /api/v1/plugins/tcn/sync-status` | `BE-4` | `?session_id=<optional>` | `{ logged_in, service_ok, mode: "ok"\|"sandbox_restricted"\|"offline"\|"paused", updated_at, last_synced_at, queued, synced, skipped_no_node, failed, session_result?: { status: "pending"\|"synced"\|"skipped"\|"failed", updated_nodes: [{ id, name }], skipped_count } }` | 不展示交卷同步条中具体节点名，仅显示通用已保存提示 |
| `GET /api/v1/tasks/today`（扩展） | `BE-6` | 无 | `DailyTaskItem.payload` 可选 `source?: "tcn_gap" \| "tcn_vulnerability"`、`node_id?: string` | 不显示原因标签；`已在今日` 仅按 tag 精确匹配 |
| `POST /api/v1/plugins/tcn/verify` | `BE-7` | `{ node_id, outcome: "pass"\|"fail"\|"uncertain", evidence_type: "tina_check", note? }` | `{ ok, node_id, status, mastery, updated_at }` | 核验仅在 Tina 对话中完成，提示继续作答后自动更新 |

### 6.4 前端门禁与本地 Mock 约定

- **`check-api-contract.mjs`**：在前端新增 `tcn` API 调用时，于 `zhishi/frontend/scripts/check-api-contract.mjs` 的 `dynamic` / `planned` 集合按方法显式登记（与 `english` / `planning` 保持一致），避免误报并拦截拼写错误。
- **`mock-preview-server.mjs`**：新增环境变量 `MOCK_TCN_MODE`（默认 `ready`，可选 `ready | empty | logged_out | paused | no_graph | partial_error | error`），覆盖所有核心视觉与降级态，并允许在验收时直观对比；**绝不**将 Mock 开关塞入生产 UI。

### 6.5 P1 预留契约：已学关联星图（本期不渲染画布）

- `GET /api/v1/plugins/tcn/footprint-graph?include_cross=1`（见 `BE-9`）
- 返回：`{ nodes: [{ id, name, domain, domain_label, status, mastery }], edges: [{ source, target, kind: "inner" \| "cross", weight? }] }`
- 展示门控：**仅当 `nodes.length >= 3 && edges.length >= 1` 时**，在 `学情 → 知识地图` 视图切换中亮出 `关联星图`；否则完全隐藏，不显示空星图占位。

---

## 七、前端实施范围与验收标准（确认本规格后动工）

### 7.1 预计改动范围（最小、高内聚）

- **新增模块（`frontend/src/features/learning/cognitive/`）**：
  - `types.ts` & `api.ts`：两层契约类型、`/api/v1/plugins/tcn/*` 请求封装（`node_id` 统一 Query 传参）、4 态/21 学科映射与人话翻译纯函数。
  - `useCognitiveDiagnosis.ts`：统一聚合插件开关、登录态、摘要/明细/图谱/同步状态与缓存降级。
  - `CognitiveOverviewSection.tsx`：诊断焦点、各学科掌握一览、可筛选待补清单（含 `已在今日`）、同步状态 Popover 与诚实边界提示。
  - `stageLayout.ts`：拓扑分层与局部聚焦纯函数（可独立单测，借鉴 `zhishi-web/src/features/dashboard/cockpitMapModel.ts`）。
  - `KnowledgeMapView.tsx`：桌面阶段轨道 SVG/HTML 混合画布、列表视图、「仅看已学」开关、移动端默认列表 +「查看全图」。
  - `NodeDetailPanel.tsx`：节点详情栏（复用于桌面右栏 / 窄屏 `Sheet` / 手机 `BottomSheet`），含判断依据、前置/后续跳转、无题双出口、Tina 讲解与核验入口。
  - `CorePluginCheckPanel.tsx`：人话版连接与同步自检面板（供 `PluginsPage` 复用）。
- **最小改动现有文件**：
  - `LearningAnalyticsPage.tsx`：接入 `概览 | 知识地图` `SegmentedTabs`、学科筛选与无痕降级。
  - `PluginPage.tsx`：拦截 `pluginId === "tcn"` 旧链接并重定向到 `/analytics`。
  - `pluginNav.ts`：过滤 `tcn` / `tier === "core"` 不占侧栏插件槽位。
  - `PluginsPage.tsx` & `PluginMarketPage.tsx`：新增「核心能力」分组、隐藏卸载、关闭确认 `AlertDialog`、市场隐藏。
  - `SettingsPage.tsx`：在「账号与云同步」内新增 1 条可逆开关（共用 `PUT /api/v1/system/plugins/tcn`）。
  - `TasksPage.tsx`（`DailyTaskRow`）：可选 `前置断点` / `复测验证` 轻量徽标。
  - `QuizPage.tsx`：完成结算区新增 1 行轻量同步条。
  - `Topbar.tsx` / `DashboardPage.tsx` / `LibraryHubPage.tsx`：`/study/graph` 展示名改为「章节导图」。
  - `scripts/check-api-contract.mjs` & `scripts/mock-preview-server.mjs`：契约登记与 Mock 场景。

### 7.2 验证与 DoD 门禁

1. **自动化检查**：在 `zhishi/frontend` 跑通 `npm run test:fast`（涵盖 `tokens:check`、`check:redlines`、`check:contract`、`vitest run`、`tsc -b && vite build`）。
2. **新增单元测试**：状态分档与未访问兜底、21 学科映射与 `lvr_level` 双枚举兼容、`stageLayout` 拓扑分层与「仅看已学」过滤、`pluginNav` 排除 `tcn`、旧路由重定向、无题双出口、双侧栏共存切换、全部关键降级态（`empty / logged_out / paused / no_graph / error`）。
3. **视觉与响应式验收**（`preview:mock`）：
   - 宽桌面 `1440px`、窄桌面 `1280px`（含打开全局 Tina 验证详情栏切抽屉）、平板 `820px`、手机 `390×844`（默认列表 + `BottomSheet` +「查看全图」）；
   - 浅色与深色模式、长中文节点名（含 `/` 如 `0/0型不定式极限`）、键盘 Tab/方向键/`Esc` 与 `prefers-reduced-motion`。
4. **核心效果观测指标（上线后）**：
   - `诊断 → 行动转化率`：访问 `学情` 且存在焦点/待补点的用户中，点击「去练题 / 去验证 / 问 Tina」的比例；
   - `无题兜底使用率`：触发“本地无匹配题”后，改点「让 Tina 讲一遍并出题」的比例；
   - `同步有效率`：`synced / (synced + skipped_no_node + failed)`（重点跟踪 `skipped_no_node` 随 `BE-8` 下降）；
   - `核心能力留存率`：主动暂停智能诊断的用户占比。

---

## 八、后端需求 Issue 清单（可直接复制建单）

> 按优先级拆为 **9 个独立 Issue**（`P0` 5 个、`P1` 3 个、`P2` 1 个）。前端在 `feat/tcn-plugin-ux` 先行完成 UI 与 Mock 联调；后端可按 `BE-1 → BE-5` 顺序逐步解锁真实体验。

### P0 · 阻塞完整核心体验

#### `BE-1 [P0]` 为 `tcn` 插件增加「核心能力」元数据并明确内置/预装分发归属
- **归属**：`zhishi` 后端插件管理（`/api/v1/system/plugins*`）+ `tcn` 插件包
- **背景**：`tcn` 是竹渐核心能力，产品上需「默认内置常开、不可卸载、不在市场展示、不占侧栏插件 5 槽位」，同时保留可逆停用开关。目前 `zhishi/backend/official_plugins` 中尚无 `tcn` 源码，`PluginItem` 也仅有 `preinstalled` 字段。
- **需求**：
  1. 将 `tcn` 插件纳入官方内置/预装分发（明确 `official_plugins/tcn` 迁入方式与默认启用）。
  2. `GET /api/v1/system/plugins` 返回新增可选字段：`tier: "core" | "official" | "community"`、`preinstalled: boolean`、`hide_from_market: boolean`、`nav_hidden: boolean`。
  3. `DELETE /api/v1/system/plugins/tcn` 返回 `400` 并附清晰中文提示（禁止卸载）；`PUT /api/v1/system/plugins/tcn`（`{ enabled }`）保持可用，停用时立即停止订阅/上报 `answer.graded`，重开时恢复且不清空历史记录。
  4. 市场列表接口过滤 `hide_from_market: true` 的插件。
- **验收**：新安装默认 `enabled: true, tier: "core"`；调用 `DELETE` 被拒；停用后刷题不再触发上报。

#### `BE-2 [P0]` 新增学科先修图谱接口 `GET /api/v1/plugins/tcn/graph`
- **归属**：`tcn` 插件后端（及云端 `/api/v1/kt/*` 回退代理）
- **背景**：v0.3.1 仅提供 `summary / gaps / vulnerabilities / lvr` 4 个接口，缺少 `nodes / edges / next_nodes`，无法渲染 `学情 → 知识地图` 的阶段轨道与局部聚焦。
- **需求**：
  1. 提供 `GET /api/v1/plugins/tcn/graph?domain=<domain_id>&only_visited=0|1`，响应形状对齐 `zhishi-web` `DocumentTcnGraph` 并补充状态与证据字段（见 §6.3）。
  2. 未访问节点必须明确返回 `visited: false` 与 `mastery: null`（`status: "unseen"`），不得将先验默认值误报为低掌握度。
  3. 与 `summary` 共用用户态短缓存，作答写入成功后及时失效；单学科 233 节点响应目标 P95 `< 300ms`。
- **验收**：已登录高数账号返回完整 `nodes/edges/next_nodes`；`only_visited=1` 仅返回已接触节点及两端均在子集内的边；未登录返回 `401`。

#### `BE-3 [P0]` 统一领域中文名、状态/LVR 枚举、用户相关学科过滤并修正上游文案矛盾
- **归属**：`tcn` 插件后端 + TCN 服务接口文档
- **背景**：当前存在 4 科 vs 21 科文案矛盾、空态文案与自动上报矛盾、`lvr_level` 两套枚举漂移、原始英文领域 ID 直出，以及空画像可能返回 1116 个默认节点的问题。
- **需求**：
  1. `domain_summary`、`gaps`、`vulnerabilities`、`lvr` 均补充 `domain_label`（中文学科名，对齐 §4.3 21 学科）与 `user_related`（或支持 `?only_user_related=1` 仅返回用户有资料/有作答/已访问的学科）。
  2. 统一 `lvr_level` 枚举（建议 `none | low | medium | high`）与节点 `status` 4 态（`mastered | familiar | risk | verify | unseen`），并明确映射关系。
  3. `total_steps === 0` 时，`gaps / vulnerabilities / lvr` 返回空数组 `[]` 与 `total: 0`，禁止返回 1116 个默认节点。
  4. 所有接口接收 `node_id` 一律走 Query 参数或 JSON body，禁止放进 URL path 段（兼容含 `/` 的合法 ID）。
  5. 更新 `tcn` 插件产品文档与内置文案：统一 21 学科口径、修正“本地刷题不计入”的过时表述、替换旧品牌名为 `竹渐`、移除标题裸写缩写。
- **验收**：空账号调用 4 个接口均无默认节点泄露；传入 `higher_math:0/0型不定式极限` 正常返回非 404。

#### `BE-4 [P0]` 新增结构化同步状态与自检接口 `GET /api/v1/plugins/tcn/sync-status`
- **归属**：`tcn` 插件后端
- **背景**：前端需要在 `学情` 同步 Popover、`插件 → 核心能力` 自检面板、以及刷题交卷完成页展示人话状态与「本次更新了哪些知识点」，不再展示原始 `<pre>` JSON。
- **需求**：
  1. 提供 `GET /api/v1/plugins/tcn/sync-status?session_id=<optional>`（响应见 §6.3），按当前登录账号隔离。
  2. 传入 `session_id` 时返回该场刷题的同步状态（`pending | synced | skipped | failed`）与实际命中的节点列表 `updated_nodes`、跳过数 `skipped_count`。
  3. 同步统计需区分 `skipped_no_node`（无标签）与 `skipped_unsupported_domain`（未覆盖学科），便于前端诚实提示。
  4. `POST /api/v1/plugins/tcn/check` 同步返回结构化字段，禁止泄露 `TCN_API_KEY`、`user_hash` 或内网地址。
- **验收**：交卷后查询 `sync-status?session_id=...` 可准确返回命中节点；沙箱加载模式返回 `mode: "sandbox_restricted"`。

#### `BE-5 [P0]` 新增节点详情与本地题库匹配接口 `GET /api/v1/plugins/tcn/node`
- **归属**：`tcn` 插件后端 + `zhishi` 本地题库查询
- **背景**：当前节点映射是精确/包含字符串匹配（易出现「导数」误落到「偏导数」），且前端点「去练题」前不知道本地是否有题。
- **需求**：
  1. 提供 `GET /api/v1/plugins/tcn/node?node_id=<encoded>`，返回节点诊断状态、本地作答证据（`correct / wrong / unknown / last_answered_at`）、直接前置与后续、以及 `matched_question_count` 与 `matched_tags`。
  2. 优化标签匹配优先级（学科约束 + 精确匹配/别名表 > 模糊匹配），避免泛化短词误配。
  3. `matched_question_count` 为 0 时返回 `0`（不报错），由前端展示「让 Tina 讲一遍并出题 / 去资料页出题」双出口。
- **验收**：含 `/` 节点 ID 查询正常；「导数」不再误匹配为「偏导数」；无题节点稳定返回 `matched_question_count: 0`。

---

### P1 · 体验增强与闭环补全

#### `BE-6 [P1]` `今日任务` 自动派发接入诊断原因字段
- **归属**：`zhishi` 任务规划服务（`/api/v1/tasks/today*`）
- **背景**：打通 `今日`（执行台）与 `学情`（体检台）的同源感，避免两页推荐打架。
- **需求**：
  1. 当系统依据 `tcn` 前置断点或表面熟悉派发今日任务时，在 `DailyTaskItem.payload` 中写入 `source`（`"tcn_gap" | "tcn_vulnerability"`）与 `node_id`。
  2. 保持 `今日任务` 自动派发与程序检查器自动核销规则不变（不新增手动勾选/手动添加接口）。
- **验收**：`学情` 焦点行可精准匹配并展示 `已在今日`；`今日` 任务行可显示 `前置断点` / `复测验证` 轻徽标。

#### `BE-7 [P1]` 新增 Tina 核验写回接口 `POST /api/v1/plugins/tcn/verify`
- **归属**：`tcn` 插件后端 + Tina 工具/核验链路
- **背景**：学生认为“系统判错了”时，需通过 Tina 追问或 1 题核验后再更新状态，禁止无证据手动改分。
- **需求**：
  1. 提供 `POST /api/v1/plugins/tcn/verify`（见 §6.3），将核验结果以带来源标记的证据事件写入诊断引擎（仅允许 `evidence_type: "tina_check"`）。
  2. 写入成功后清理当前用户读缓存并返回最新 `status / mastery`。
- **验收**：核验通过后节点状态平滑更新并记录证据来源；不暴露裸 `set_mastery` 覆盖接口。

#### `BE-8 [P1]` AI 出题与 OCR 题库接入标准知识点标签，并支持单节点专项生题
- **归属**：`zhishi` 出题流水线与资料解析（`question_gen_agent`）
- **背景**：v0.3.1 指出 OCR 题库无 `tags` 会被大量 `skipped_no_node` 跳过；且无题时希望用户能直接针对单个断点节点生成练习题。
- **需求**：
  1. AI 出题与已解析试卷打标阶段，在已覆盖学科下优先对齐 TCN 标准节点名/别名写入 `tags`。
  2. 评估支持从指定 `node_id` 发起轻量专项生题（例如 3～5 题），写入本地题库并直接返回新 `session_id`。
- **验收**：新生成的高数/离散题库 `skipped_no_node` 占比显著下降。

---

### P2 · 远期规划（已学关联星图）

#### `BE-9 [P2]` 新增已学关联星图接口 `GET /api/v1/plugins/tcn/footprint-graph`
- **归属**：`tcn` 插件后端
- **背景**：TCN 图谱目录已有 15 个学科包含 `cross_edges.json`（如 `高数 → 物理`）。二期将在 `学情 → 知识地图` 提供「关联星图」视图，仅展示用户**已接触的知识点**及其学科内/跨学科联系，提供正反馈成就感。
- **需求**：
  1. 提供 `GET /api/v1/plugins/tcn/footprint-graph?include_cross=1`，仅返回当前用户已接触的节点，以及两端均属于该集合的 `inner` 边与 `cross` 边。
  2. 若用户已接触节点不足 3 个或无任何连线，直接返回空/精简集合，由前端隐藏该视图入口。
- **验收**：同时做过高数「定积分物理应用」与物理「功与能定理」的账号可返回一条 `kind: "cross"` 的连线；未学过的节点不泄露进响应。

---

## 九、后续文档与治理同步

- **前端实现完成后**：若本规格有微调，先更新本文件，再按工作区 `AGENTS.md` 同步飞书空间 B `02.05` 相关正本（使用 `https://icnkr8sz2ulf.feishu.cn/wiki/<node_token>` 链接引用，避免重复维护两份全量规则）。
- **词汇表小修**：单独提交或随本分支提醒修正工作区根 `CONTEXT.md` 中「表明熟悉」→「表面熟悉」一处笔误。
