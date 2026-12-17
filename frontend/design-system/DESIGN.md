# 竹渐（Zhujian）前端设计系统强制规范（DESIGN.md）

> **双向同步正本（Single Source of Truth · Codex 无缝壳体 × Apple iOS 26 移动端 × 雾感学术）**
> - **原则与决策正本（飞书空间 B）**：[02.05.03 视觉规范、Design Token 与组件系统](https://icnkr8sz2ulf.feishu.cn/wiki/EbxFwgvBJijT9jk23IxcWFV2nwf)
> - **唯一数值源码（Git）**：`zhishi/frontend/design-system/design-tokens.json`（编译产物：`src/styles/tokens.generated.css`，校验命令：`npm run tokens:check`）
> - **所见即所得活展板（本地开发态）**：`http://127.0.0.1:5173/dev/design-system`（源码：`src/features/dev-showcase/DesignSystemPage.tsx`，仅 `import.meta.env.DEV` 挂载，生产构建自动剔除）
> - **规范术语**：严格遵循工作区 `CONTEXT.md`（使用 `竹生万序`、`竹渐`、`竹渐·机构版`、`Tina`、`可信认知网络`、`前置断点`、`今日任务`、`复测独立正确率`；严禁出现 `知序`、`智序`、`知拾`、`竹生科技`）

---

## 一、圆角与直角的空间语义法则（Codex 贴边壳体 × 同心几何）

圆角与直角不是审美随意选择，而是表达**空间附着关系**的物理语言：

1. **直角（`0px`）= 物理附着 / 内部线性切分**：用于最外层贴窗底盘（L0 Shell）、贴底/贴右的工作区外缘、工作区内部 `1px` 垂直分栏线（主画布 ↔ 伴读或辅导栏）与内容区水平发丝线分割（`divide-y`）。
2. **单角切入（`rounded-tl-[14px]`）= 连续白纸与无缝底盘的交界**：桌面端 L0 顶部窗栏与左侧栏无缝共居 `bg-shell` 暖石底盘（左侧栏无圆角框），右侧主工作区与所有伴读和辅导栏共用一整张贴右贴底（`0px`）的纯白工作纸面，**仅在左上角与底盘交界处做 `14px` 单角圆角（`rounded-tl-[14px]` + 顶/左 `1px` 细线）**。
3. **四角圆角（`>0px`）= 独立可操作对象与浮层**：导航选中项、按钮、输入框、移动端 `InsetGroup` 与 L4 浮层使用圆角，并遵守同心圆角公式 `R_inner = max(0, R_outer - padding)`（例：移动端 `InsetGroup` 外框 `20px` → 内嵌操作 `12–14px` 或 `full`；桌面导航项 `10px`，控件 `8–10px`）。

---

## 二、5 层物理层级铁律（圆角 / 边框 / 阴影 / 层级全站强制）

全站任何页面与组件必须归属下表 5 层之一，**严禁跨层混搭**：

| 层级 | 适用对象 | 背景 Token | 圆角（唯一允许值） | 边框 | 阴影 | Z-Index |
|---|---|---|---|---|---|---|
| **L0 无缝底盘与侧栏** | 桌面最外层暖石底盘 + 顶部 `40px` Electron 窗栏 + **无框贴边左侧导航栏**（`254px` / 平板 `60px`） | `bg-shell`（浅 `#F6F5F3` / 深 `#101216`），侧栏透明直落底盘 | **`0px`（`rounded-none`）** | 无 | 无 | `0` |
| **L1 连续工作白纸** | ① 桌面主工作画布<br>② **所有伴读和辅导栏**（全局 `TinaCompanionRail`、刷题 `TutorPanel`、伴读助手栏） | `bg-surface`（浅 `#FFFFFF` / 深 `#1A1D23`）；手机列表 `bg-ios-grouped`、精读 `bg-surface` | 桌面**贴右贴底 `0px`，仅左上角 `rounded-tl-[14px]`**（Electron 顶边 `0px` 紧贴窗栏；Web 预览顶留 `8px` 暖灰边）；伴读和辅导栏同居白纸内，无圆角浮框；移动端全局 Tina 伴读用 `BottomSheet`（顶部 `34px`），资料伴读助手用贴边覆盖式抽屉 | 桌面仅顶/左 `1px line-light`；主画布与侧栏之间用 **`1px` 垂直细线（右侧 `border-l`，左侧 `border-r`）**，侧栏头 `44px` + `1px` 底线 | 无（靠暖石底盘与暗色明度差自然托出边界） | 桌面 `10` / 移动端全局 Tina `90`、资料伴读助手 `70` |
| **L2 内容流（桌面）** | 所有桌面列表、设置项、资料行、刷题/错题行、任务行、学情分区、笔记列表 | 透出 `bg-surface`（**禁止套大圆角卡片**） | 分区 `0px`；行 Hover 态 `8px`（`rounded-sm hover:bg-hover-soft`） | 行间 `1px` 水平发丝线（`divide-y divide-line-light`） | 无 | `10` |
| **L2-M 分组卡（手机）** | 移动端 `grouped` 列表页（`InsetGroup` + `InsetRow`） | `bg-ios-card`（浅 `#FFFFFF` / 深 `#1A1D23`） | **`20px`**（`rounded-[20px]`） | 极细 `border-line-light` + 内部 `divide-y` | 无 | `10` |
| **L3 交互容器** | ① 居中伴读大输入盒 / 聊天底栏胶囊<br>② Input / SearchInput / Select / Textarea<br>③ Button / SegmentedTab / Badge<br>④ Alert / InlineErrorCard / 空白二刷遮罩 | ①② `bg-surface`<br>③ 语义实心或浅底<br>④ 语义浅底（`surface-soft` / `warning-soft`） | ① 大框 `22px`（`rounded-2xl`）、底栏胶囊 `full`（`46px` 高）<br>② 普通输入框 `8–10px`，搜索框 `full`<br>③ 主操作和危险操作 `full`，次级和行内操作 `8px`（`32/36/40px`），导航项 `10px`，胶囊/Tab/Badge `full`<br>④ `12px`（`rounded-lg`） | `1px border-line` 或语义色 `25%` 边 | **仅首页居中输入框允许 `shadow-xs`，其余无阴影** | `10` |
| **L4 浮层与导航** | ① 手机底部双岛导航 + 圆形相机岛<br>② Dialog / AlertDialog<br>③ Popover / Dropdown / Tooltip<br>④ Toast (Sonner) | ① `.liquid-glass` / `.liquid-glass-camera`<br>②③ `bg-surface-elevated`（暗色 `#242832` 明显亮于画布）<br>④ 高对比浮层 | ① `full`（`58px` 高）<br>② `16px`（`rounded-xl`）<br>③ `10px`（`rounded-md`）<br>④ `12px`（`rounded-lg`） | ① 玻璃高光描边<br>② **无强外边框**（靠遮罩+明度+阴影分离）<br>③ `1px border-line` | **仅 L4 允许 `shadow-float`** | ① `45`<br>② `50`<br>③ `60`<br>④ `100` |

---

## 三、色彩、双端字阶与触控细节（Apple HIG 精细化基准）

### 3.1 暗色 3 级明度阶梯 + 4 级语义墨色 + 双档分割线
- **暗色模式明度递增（越高越亮）**：Base 底盘（`#101216` / 手机 `#0B0D10`）→ Primary 工作板与分组卡（`#1A1D23`，左栏微降 `#15181E`）→ Elevated 浮层（`#242832`，比主画布亮一级）。
- **4 级语义墨色**：`ink`（主正文/标题，100%）→ `ink-soft`（副标题/说明，稳过 AA ≥ 4.5:1）→ `ink-disabled`（时间戳/页码/辅助图标，仍保 AA 底线）→ `ink-quaternary`（**仅限占位符与纯装饰线稿，禁止用于需阅读文本**）。
- **双档分割线**：`line-light`（`0.068` 行间极轻发丝线）vs `line`（`0.11` 模块与控件结构边）。

### 3.2 桌面 vs 移动双端独立字阶 & 触控热区
- **光学字体栈**：西文与数字优先 `-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter"`，中文平滑回退 `"Noto Sans SC", "PingFang SC"`；统计数字、计时、百分比强制 `tabular-nums`；小字号**禁用 `font-light (300)`**。
- **双端字阶基准（CJK 光学换算）**：
  - **桌面端**：Large Title `26px (-0.025em)` · Page Title `20–22px (-0.018em)` · Section `15–16px` · 长文/题干 **`15px / 1.75`**（单栏最大宽 `660px`）· UI 列表控件 **`13.5–14px / 1.4`** · Caption `12px (+0.01em)` · 最小底线 `11px`。
  - **移动端**：Large Title `30px Bold (-0.025em)` · 长文/题干 **`16.5px / 1.75`** · 列表主标题 **`15.5–16px Medium`** · 次行 `13–13.5px` · 底部 Tab `10.5–11px`。
- **行高与触控底线**：正文超过 3 行严禁紧行高（强制 `1.7–1.8`）；移动端**所有可点击目标最小热区 `44×44px`**（`InsetRow` 最小行高 `52–56px`），桌面图标按钮 `28–32px`。

---

## 四、静水流体 · Still Fluidity

### 4.1 六条核心原则

1. **先响应再完成。** 快捷键和连续经过相邻 Tooltip 即时生效。动效从交互发生时开始，焦点与可用状态同步更新。
2. **位移表达位置关系。** 同级切换只改变透明度，进入下一级从右侧靠近，返回上一级从左侧靠近，沉浸界面以中心微缩入场。
   「今日」与「学习日历」内手动切换日期是同级切换的例外，任务沿时间顺序轻移 `6px`。顶部同级标签、首次加载、服务端校时和自动跨日均无位移。
3. **移动有阻尼，反馈要干脆。** `--ease-fluid`（`cubic-bezier(0.32, 0.72, 0, 1)`）用于侧栏、抽屉、滑动胶囊和方向导航。`--ease-out-snappy`（`cubic-bezier(0.23, 1, 0.32, 1)`）用于按钮、Popover、Dialog 与微反馈。
4. **退出短于进入。** 面板 `240/180ms`，抽屉 `280/200ms`，浮层按组件使用进入和退出时长。
5. **允许中途反向。** 侧栏保持挂载，宽度过渡可反向，内部定宽。页面和浮层优先用 `transform` 和 `opacity`，控件只过渡明确改变的属性。
6. **尊重系统偏好。** 减弱动态效果时空间变化立即到位，页面和浮层用 `120ms ease` 的透明度交替，颜色反馈保留。减弱透明度时玻璃降级为高不透明实底和 `1px` 描边。

### 4.2 场景规格

| 场景 | 行为 |
|---|---|
| 左侧栏 | `60 ↔ 254px`，Fluid 展开 `240ms`、折叠 `180ms`。导航图标保持左侧对齐，文字 `90ms` 淡出并左移 `4px`，展开延迟 `45ms` 后用 `160ms` 淡入。 |
| Tina 分栏 | 全局 Tina `368px`，资料伴读助手 `380px`。与 Codex 工作区以 `1px` 细线相接，外层宽度 `240/180ms`，内层定宽并用 `220/130ms` 渐变和移动。关闭后退出焦点顺序。 |
| 四级控件 | **直达** `0ms`，Tooltip 首次悬停 `250ms`，相邻提示共享 `300ms` 跳过延迟窗口。**按压** `100ms`，普通按钮缩至 `0.97`，底部标签 `0.96`、相机岛 `0.93`。**微反馈** `140ms`，移动选中胶囊以 Fluid 滑动 `200ms`。**空间过渡** Popover 从锚点 `0.96 → 1`（`180/130ms`），Dialog 从中心 `0.97 → 1`（`200/150ms`）；BottomSheet 按自身高度滑动 `280/200ms`，遮罩 `200/150ms`。抓住标题区下拉 `96px` 或向下甩动（速度超过 `0.11px/ms`）可关闭，向上拖动有阻力。 |
| 三类页面过渡 | **Tab** `90ms` 渐显，位移 `0px`。**层级导航** Push `200ms / +12px`，Pop `170ms / −10px`。**沉浸 Modal** `200ms`，中心 `0.985 → 1`。首屏和只变查询参数时沿用当前画面。 |

动效令牌以 `design-tokens.json` 为准。通过 `npm run tokens:build` 更新生成样式，并在开发环境的 `/dev/design-system` 操作预览。

---

## 五、7 套标准页面模板（Canonical Page Archetypes）

新增或重构任何页面时，**必须先声明属于以下 7 套模板中的哪一套**，仅允许用现成组件组合，禁止自造布局语法：

| 模板代号 | 模板名称 | 适用页面 | 固定结构公式 |
|---|---|---|---|
| **模板 A** | 聚焦行动页 | `今日`（`/`）、Tina（`/tina`） | 今日页使用居中大伴读输入框、快捷操作与发丝线任务流。`/tina` 使用可折叠 `240px` 历史栏、最大 `760px` 的对话正文和底部 `AiComposer`。 |
| **模板 B** | 列表管理大厅 | `资料`、`刷题大厅`、`笔记列表` | `PageHeader` + 顶部轻 `SegmentedTabs` + `SearchInput` + 桌面发丝线列表 4 种标准行（手机切 2 列置顶 + `InsetGroup`） |
| **模板 C** | 左右分栏工作台 | `刷题答题`、`资料伴读`、`章节关卡`、`笔记编辑` | 同一张 L1 贴底贴右纯白工作纸面内，主工作区与辅助栏以 **`1px` 垂直细线**切分（零槽缝、无气泡流式正文、`44px` 栏头）；移动端可切顶部 Tab 或按组件使用对应抽屉（见第六节） |
| **模板 D** | 全幅画布页 | `知识图谱`、`沉浸 PDF 精读` | `AppShell noPadding maxWidth={null}` 铺满 L1 纯白画布 + 顶部极简控条 + 全屏切换 |
| **模板 E** | 数据复盘页 | `学情`、`学习报告` | 顶部发丝线指标带（`tabular-nums`）+ `Heatmap` 热力图 + `ProgressMeter` 发丝线薄弱排行 |
| **模板 F** | 单栏配置页 | `设置`、`插件管理`、`账号档案` | `maxWidth={720}` 单栏 + `divide-y` 分节 + 4 种标准设置行（`SwitchRow` / `SegmentedRow` / `InlineFormRow` / `ActionLinkRow`） |
| **模板 G** | 沉浸引导/鉴权页 | `Onboarding`、`登录/注册`、`服务器配置` | 隐藏壳层与底部双岛，居中单列聚焦流 |

---

## 六、组件白名单 & 6 条强制红线

- **基础原语（`src/components/ui/`）**：`Button`、`Input`、`SearchInput`、`Textarea`、`Select`、`Switch`、`Checkbox`、`RadioGroup`、`Slider`、`Badge`、`Chip`、`Kbd`、`Progress`、`Skeleton`、`Spinner`、`Alert`、`Dialog`、`AlertDialog`、`DropdownMenu`、`Popover`、`Tooltip`、`BottomSheet`（Radix Dialog）、`EmptyState`、`sonner`。
- **通用业务块（`src/components/blocks/`）**：`PageHeader`、`SectionHeader`、`InsetGroup` / `InsetRow`、`ProgressMeter`、`Heatmap`、`DocumentPipelineBadge`、`InlineErrorCard`、`MarkdownWithMath`、`ThinkingLabel`、`StreamingInk`、`CitationCard`、`DictHover`、`TimelineStep`、`AiComposer`、`AiRailShell`、`SettingsRow`。
- **Button**。主操作和危险操作用胶囊，次级、幽灵、描边和行内图标按钮默认使用 `8px` 圆角。用 `shape="pill"` 或 `shape="rect"` 显式调整。桌面沿用 `32/36/40px`，手机动作高度至少 `44px`。
- **SearchInput**。大厅统一用 `w-full md:w-[260px]` 胶囊，手机至少 `44px` 高，桌面 `36px` 高，搜索图标 `15px`。边框色、阴影和背景色采用 `140ms` Snappy 微反馈。
- **AiComposer**。侧栏胶囊最小高度 `46px`，输入字阶 `13.5px`。提示文案保持一行，输入只有在用户换行后才增长。图片、相机和发送共用组件入口，由当前页面提供可用能力。
- **AiRailShell**。桌面和平板使用连续工作白纸、`44px` 栏头、`1px` 垂直线、无气泡正文流。切换位置后保存到本机，默认靠右。全局 Tina 靠左打开时，`768–1279px` 下左侧导航暂收为 `60px`。手机使用全局 BottomSheet 或阅读助手贴边抽屉。已有专属对话流的路由（`/tina`、`/chat`、`/quiz/session`、`/quiz/question/`、`/study/chapter/`、`/training/targeted/session/`、`/companion`）隐藏全局 Tina。
- **SettingsRow**。常规设置使用开放式发丝线分区。四个分区为常规与学习、外观与阅读、账号与云同步、服务与空间。高级服务配置收在默认折叠的「高级与开发者选项」。

**6 条强制红线（违者 Code Review / 测试直接拦截）**：
1. 禁止桌面内容流套 `rounded-2xl border shadow-card` 大卡片，统一用 `divide-y divide-line-light` 发丝线。
2. 禁止 Ghost Card（边框与阴影双叠）：平铺用 `1px` 线，L4 浮层用 `shadow-float`。
3. 禁止桌面壳体圆角/直角混搭或双 Tina 叠加：桌面统一采用 Codex 无缝底盘（无框左侧栏）+ 仅左上角 `14px` 圆角的贴底贴右白纸 + `1px` 垂直细线分栏，严禁把伴读栏再包成独立圆角浮卡或叠加双 Tina。
4. 禁止在内容流中滥用 `.liquid-glass*`（仅限移动端悬浮双岛与相机岛，严禁玻璃叠玻璃）。
5. 禁止手写裸 `#HEX` / `rgba()`、手改 `tokens.generated.css`、写 `transition: all` / `ease-in` / `scale(0)` 进场动画。
6. 禁止出现旧术语（`知序`、`智序`、`知拾`、`竹生科技`）或无真实后端支撑的假按钮。

---

## 七、面向学习者的文案

- 用学习者现在可以做的动作来命名入口，例如「搜索资料」「导入资料」「问 Tina」。
- 空态说明下一步，例如「还没有阅读摘录 · 看讲义时划一下重点就能收在这里」。
- 失败提示交代影响和可尝试的动作，例如「登录差一步没连上，再试一次就好」。保留能帮助排查的具体原因。
- 用「阅读摘录」「标签」「资料识别」表达日常操作。网关、引擎与配置文件等细节放入高级选项。

---

## 八、飞书与本地双向同步闭环规则

1. **改原则 / 改结构（设计意图变更）**：先更新飞书正本 [02.05.03](https://icnkr8sz2ulf.feishu.cn/wiki/EbxFwgvBJijT9jk23IxcWFV2nwf) → 同步更新本文件 `DESIGN.md` 与 `design-tokens.json` → `npm run tokens:build` → 在 `/dev/design-system` 核验浅色/深色与桌面/手机表现。
2. **改数值 / 改组件（工程落盘变更）**：改 `design-tokens.json` 或 `src/components/*` → `/dev/design-system` 自动同步渲染并视觉验收 → 跑通 `npm run tokens:check` + `npm run build` + 单元测试 → 将规则级变更与最新版本号回写飞书 `02.05.03`（不向飞书重复手抄全量色值表）。
