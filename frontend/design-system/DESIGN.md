# 竹渐（Zhujian）前端设计系统强制规范（DESIGN.md）

> **双向同步正本（Single Source of Truth）**
> - **原则与决策正本（飞书空间 B）**：[02.05.03 视觉规范、Design Token 与组件系统](https://icnkr8sz2ulf.feishu.cn/wiki/EbxFwgvBJijT9jk23IxcWFV2nwf)
> - **唯一数值源码（Git）**：`zhishi/frontend/design-system/design-tokens.json`（编译产物：`src/styles/tokens.generated.css`，校验命令：`npm run tokens:check`）
> - **所见即所得活展板（本地开发态）**：`http://127.0.0.1:5173/dev/design-system`（源码：`src/features/dev-showcase/DesignSystemPage.tsx`，仅 `import.meta.env.DEV` 挂载，生产构建自动剔除）
> - **规范术语**：严格遵循工作区 `CONTEXT.md`（使用 `竹生万序`、`竹渐`、`竹渐·机构版`、`Tina`、`可信认知网络`、`前置断点`、`今日任务`、`复测独立正确率`；严禁出现 `知序`、`智序`、`知拾`、`竹生科技`）

---

## 一、5 层物理层级铁律（圆角 / 边框 / 阴影 / 层级全站强制）

全站任何页面与组件必须归属下表 5 层之一，**严禁跨层混搭**：

| 层级 | 适用对象 | 背景 Token | 圆角（唯一允许值） | 边框 | 阴影 | Z-Index |
|---|---|---|---|---|---|---|
| **L0 外壳** | 桌面窗口外框、左侧导航栏（`254px` / 平板 `60px`） | `bg-shell`（浅 `#F5F4F0` / 深 `#14161A`） | **`0px`（`rounded-none`）** | 无 | 无 | `0` |
| **L1 独立工作板** | ① 桌面主工作画布<br>② **所有右侧伴读/辅导栏**（全局 `TinaCompanionRail`、刷题 `TutorPanel`、伴读助手栏） | 桌面统一 `bg-surface`；手机列表 `bg-ios-grouped`、精读 `bg-surface` | 桌面**全员统一 `14px` 四角圆角**（`rounded-workspace`），外框与两板之间留 `8px` 暖石细槽；手机端画布 `0px`，右侧栏统一转 `BottomSheet`（`rounded-t-sheet`） | 桌面四周 `1px line-light` | 无（靠暖石底盘自然托出边界） | 桌面 `10` / 手机 Sheet `90` |
| **L2 内容流（桌面）** | 所有桌面列表、设置项、资料行、刷题/错题行、任务行、学情分区、笔记列表 | 透出 `bg-surface`（**禁止套大圆角卡片**） | 分区 `0px`；行 Hover 态 `8px`（`rounded-sm hover:bg-hover-soft`） | 行间 `1px` 水平发丝线（`divide-y divide-line-light`） | 无 | `10` |
| **L2-M 分组卡（手机）** | 移动端 `grouped` 列表页（`InsetGroup` + `InsetRow`） | `bg-ios-card`（浅 `#FFFFFF` / 深 `#1A1C21`） | **`20px`**（`rounded-[20px]`） | 极细 `border-line-light` + 内部 `divide-y` | 无 | `10` |
| **L3 交互容器** | ① 居中伴读大输入盒 / 聊天底栏胶囊<br>② Input / SearchInput / Select / Textarea<br>③ Button / SegmentedTab / Badge<br>④ Alert / InlineErrorCard / 空白二刷遮罩 | ①② `bg-surface`<br>③ 语义实心或浅底<br>④ 语义浅底（`surface-soft` / `warning-soft`） | ① 大框 `22px`（`rounded-2xl`）、底栏胶囊 `full`（`46px` 高）<br>② `10px`<br>③ 按钮 `8px`（`32/36/40px`），胶囊/Tab/Badge `full`<br>④ `12px`（`rounded-lg`） | `1px border-line` 或语义色 `25%` 边 | **仅首页居中输入框允许轻阴影，其余无阴影** | `10` |
| **L4 浮层与导航** | ① 手机底部双岛导航 + 圆形相机岛<br>② Dialog / AlertDialog<br>③ Popover / Dropdown / Tooltip<br>④ Toast (Sonner) | ① `.liquid-glass` / `.liquid-glass-camera`<br>②③ `bg-surface`<br>④ 高对比浮层 | ① `full`（`58px` 高）<br>② `16px`（`rounded-xl`）<br>③ `10px`（`rounded-md`）<br>④ `12px`（`rounded-lg`） | ① 玻璃高光描边<br>② **无强外边框**（靠遮罩+阴影分离）<br>③ `1px border-line` | **仅 L4 允许 `shadow-float`** | ① `45`<br>② `50`<br>③ `60`<br>④ `100` |

---

## 二、7 套标准页面模板（Canonical Page Archetypes）

新增或重构任何页面时，**必须先声明属于以下 7 套模板中的哪一套**，仅允许用现成组件组合，禁止自造布局语法：

| 模板代号 | 模板名称 | 适用页面 | 固定结构公式 |
|---|---|---|---|
| **模板 A** | 聚焦行动页 | `今日`（`/`） | 居中大伴读输入框（`rounded-2xl`）+ 快捷胶囊 + 下方 `divide-y` 发丝线任务流（手机切 Large Title + `InsetGroup`） |
| **模板 B** | 列表管理大厅 | `资料`、`刷题大厅`、`笔记列表` | `PageHeader` + 顶部轻 `SegmentedTabs` + `SearchInput` + 桌面发丝线列表 4 种标准行（手机切 2 列置顶 + `InsetGroup`） |
| **模板 C** | 左右分栏工作台 | `刷题答题`、`资料伴读`、`章节关卡`、`笔记编辑` | 左侧 L1 `14px` 圆角白板 + `8px` 暖石缝隙 + 右侧同级 **L1 `14px` 圆角白板**（无气泡流式正文；手机切顶部 Tab 或 `BottomSheet`） |
| **模板 D** | 全幅画布页 | `知识图谱`、`沉浸 PDF 精读` | `AppShell noPadding maxWidth={null}` 铺满 L1 纯白画布 + 顶部极简控条 + 全屏切换 |
| **模板 E** | 数据复盘页 | `学情`、`学习报告` | 顶部发丝线指标带（`tabular-nums`）+ `Heatmap` 热力图 + `ProgressMeter` 发丝线薄弱排行 |
| **模板 F** | 单栏配置页 | `设置`、`插件管理`、`账号档案` | `maxWidth={720}` 单栏 + `divide-y` 分节 + 4 种标准设置行（`SwitchRow` / `SegmentedRow` / `InlineFormRow` / `ActionLinkRow`） |
| **模板 G** | 沉浸引导/鉴权页 | `Onboarding`、`登录/注册`、`服务器配置` | 隐藏壳层与底部双岛，居中单列聚焦流 |

---

## 三、组件与模式白名单（禁止重复造轮子）

- **基础原语（`src/components/ui/`）**：`Button`、`Input`、`SearchInput`、`Textarea`、`Select`、`Switch`、`Checkbox`、`RadioGroup`、`Slider`、`Badge`、`Chip`、`Kbd`、`Progress`、`Skeleton`、`Spinner`、`Alert`、`Dialog`、`AlertDialog`、`DropdownMenu`、`Popover`、`Tooltip`、`BottomSheet`（Radix Dialog）、`EmptyState`、`sonner`。
- **通用业务块（`src/components/blocks/`）**：`PageHeader`、`SectionHeader`、`InsetGroup` / `InsetRow`、`ProgressMeter`、`Heatmap`、`DocumentPipelineBadge`、`InlineErrorCard`、`MarkdownWithMath`、`ThinkingLabel`、`StreamingInk`、`CitationCard`、`DictHover`、`TimelineStep`。
- **AI 伴读与辅导唯一标准体（单对话流铁律）**：全局 `TinaCompanionRail`、刷题 `TutorPanel`、伴读助手栏均须遵循 **桌面同级 L1 `14px` 圆角白板（`rounded-workspace border border-line-light`，零阴影）+ 无气泡纯白正文流 + 底部 `46px` 胶囊输入；移动端统一 `BottomSheet`**。在 `/tina`、`/chat`、`/quiz/session`、`/companion` 等已有专属对话/辅导流的页面，自动隐藏全局 `TinaCompanionRail` 与顶栏/侧栏重复入口。

---

## 四、6 条视觉红线（违者 Code Review / 测试直接拦截）

1. **禁止桌面内容区套大卡片**：列表、设置、任务、学情分区禁止写 `rounded-2xl border shadow-card`，统一改用 `divide-y divide-line-light` 发丝线。
2. **禁止 Ghost Card（边框与阴影双叠）**：平铺容器只用 `1px` 线、浮层只用 `shadow-float`，严禁同时加粗边框与卡片阴影。
3. **禁止工作板圆角/直角混搭与双 Tina 叠加**：桌面端所有主画布与右侧 Tina/辅导栏必须同级 `14px` 圆角白板（`rounded-workspace border border-line-light`，零阴影），严禁直角/圆角混用；全屏遵守单对话流铁律，`/tina`、`/chat`、`/quiz/session`、`/companion` 严禁再叠加第二个全局 Tina 栏。
4. **禁止在内容流中滥用 Liquid Glass**：`.liquid-glass*` 仅限移动端悬浮双岛导航与圆形相机岛；严禁玻璃叠玻璃（No glass-on-glass）。
5. **禁止手写散落色值与绕过编译产物**：禁止在页面写裸 `#HEX` / `rgba()` 色值，也不得直接手改 `src/styles/tokens.generated.css`；修改令牌必须改 `design-tokens.json` 并运行 `npm run tokens:build && npm run tokens:check`。
6. **禁止出现旧术语或假按钮**：严禁出现 `知序`、`智序`、`知拾`、`竹生科技`；生产路由零假按钮与零无后端支撑的空壳交互。

---

## 五、飞书与本地双向同步闭环规则

1. **改原则 / 改结构（设计意图变更）**：先更新飞书正本 [02.05.03](https://icnkr8sz2ulf.feishu.cn/wiki/EbxFwgvBJijT9jk23IxcWFV2nwf) → 同步更新本文件 `DESIGN.md` 与 `design-tokens.json` → `npm run tokens:build` → 在 `/dev/design-system` 核验浅色/深色与桌面/手机表现。
2. **改数值 / 改组件（工程落盘变更）**：改 `design-tokens.json` 或 `src/components/*` → `/dev/design-system` 自动同步渲染并视觉验收 → 跑通 `npm run tokens:check` + `npm run build` + 单元测试 → 将规则级变更与最新版本号回写飞书 `02.05.03`（不向飞书重复手抄全量色值表）。
