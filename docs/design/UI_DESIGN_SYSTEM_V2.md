# 竹渐（Zhujian）多端客户端 UI 设计系统规范与视觉样板 Brief（V2）

> **文档状态**：定稿（经 6 轮需求澄清确认）  
> **适用范围**：仅限前端工程 [`frontend/`](../../frontend) 改造（Windows Electron / Android 手机与平板 WebView / 预留 iOS & iPadOS 兼容），后端接口严格遵循 `API.md` 不做破坏性改动。  
> **核心定位**：彻底告别旧「纸本设定集」Web 风格，构建一套**现代简约、冷静克制、长期学习护眼、桌面/平板/手机三端统一**的纯客户端设计语言。

---

## 一、全局共识与工程边界

| 维度 | 最终决策 |
| --- | --- |
| **改造边界** | 仅改前端 [`frontend/`](../../frontend)，完全复用现有后端接口（本地单机 + `zhixu` 云账号 + 离线优先多端增量同步 `/sync/*`） |
| **目标端形态** | Windows 桌面客户端（Electron）、Android 手机/平板客户端（Chaquopy + WebView），**首期即按 iOS / iPadOS 标准埋入兼容红线** |
| **品牌展示名** | 抽成前端单一配置 `BRAND_CONFIG`，默认使用规范品牌名 **「竹渐」**（英文 `Zhujian`，遵循 `CONTEXT.md`）；代码标识符、Cookie 与 API 路径保持原样兼容后端 |
| **明暗模式** | **浅色 + 深色双套 Token 同步定义**，支持「浅色 / 深色 / 跟随系统」一键切换 |
| **重构粒度** | **8 大核心链路深度重构** + 其余边缘页面/彩蛋保留业务逻辑、通过新全局 Token 自动换肤 |
| **样板出稿顺序** | 待接入 **Juice MCP**（`https://api.tryjuice.ai/mcp`）与 **Stitch MCP** 后，按本文第七章 Brief 直接生成多风格对比模板；挑定唯一设计方向后再写代码 |

---

## 二、视觉语言与 Design Tokens（双模式 + 多版本对比基准）

参考基准来源：
- **TweakCN 主题 `test`**（`cmxag906f000004jycasi0j4h`）：`--radius: 0.625rem (10px)`、`shadow: 0 1px 3px oklch(0 0 0 / 0.1)`、1px 中性发丝描边、OKLCH 高对比中性灰白层级、纯无衬线字体栈。
- **5 张灵感参考图**：
  - 图 1~3：冷白/银灰基底（`#F2F7F8` / `#EBECEE` / `#DBE1E4`）+ 纯白悬浮卡片 + 大号精密数字 + 小面积高饱和功能色（浅青、蓝紫、琥珀橙、荧光黄、珊瑚红、正红 `#D71019`）；
  - 图 4：雾绿 `#DDE7DF` + 森林绿 `#1B412D` + 亮绿 `#30BD19` + 纯白工作区圆角卡片；
  - 图 5（深色模式基准）：极黑 `#080808` + 透白磨砂层 `#DADADB` + 亮绿 `#47C86D`。

### 2.1 主推基准 Token（方案 A：融合轻灰竹绿 — 浅色 / 深色双套）

> 所有页面严禁硬编码颜色值，统一通过语义 CSS 变量驱动，确保后续微调色相或切换主题零业务改动。

| 语义角色 | CSS 变量 | 浅色模式（Light） | 深色模式（Dark · 对齐图 5） | 用途说明 |
| --- | --- | --- | --- | --- |
| **页面画布底** | `--bg-canvas` | `#F4F6F7` (`oklch(0.972 0.003 220)`) | `#080808` (`oklch(0.13 0 0)`) | 应用大背景（微冷雾白 / 极黑） |
| **主卡片面** | `--bg-surface` | `#FFFFFF` (`oklch(1 0 0)`) | `#131517` (`oklch(0.195 0.004 240)`) | 卡片、题卡、输入框、主工作区面板 |
| **次级抬升/内嵌面** | `--bg-subtle` | `#EEF1F3` (`oklch(0.955 0.004 220)`) | `#1B1E21` (`oklch(0.24 0.005 240)`) | 侧栏激活底、次级统计块、代码底、表头 |
| **浮层/弹窗面** | `--bg-popover` | `#FFFFFF` | `rgba(24, 27, 29, 0.92)` + blur | 菜单、气泡、划选 Tip 工具条 |
| **侧边栏底色** | `--bg-sidebar` | `#F8F9FA` | `#0D0E10` | 桌面/平板导航侧栏 |
| **主文字** | `--fg-primary` | `#11181C` (`oklch(0.20 0.01 230)`) | `#F3F5F6` (`oklch(0.965 0 0)`) | 标题、正文、题干 |
| **次级文字** | `--fg-secondary` | `#526069` (`oklch(0.47 0.015 230)`) | `#A0ABB2` (`oklch(0.73 0.01 230)`) | 说明、副标题、选项辅文 |
| **弱化/占位文字** | `--fg-muted` | `#8896A0` | `#68737A` | 时间戳、禁用态、占位符 |
| **发丝描边** | `--border-subtle` | `rgba(17, 24, 28, 0.08)` | `rgba(218, 218, 219, 0.10)` | 卡片边、区块分隔线 |
| **交互描边** | `--border-default` | `rgba(17, 24, 28, 0.14)` | `rgba(218, 218, 219, 0.18)` | 输入框、次要按钮边框 |
| **品牌锚点色（森绿）** | `--brand-deep` | `#1B412D` | `#24593D` | 品牌主锚点、选中高亮、深色徽章 |
| **品牌活力强调（亮绿）** | `--brand-accent` | `#1FA855`（小面积点缀可达 `#30BD19`） | `#47C86D` | 完成态、学习进度条、云同步在线绿点、关键 CTA |
| **品牌柔底** | `--brand-soft` | `rgba(27, 65, 45, 0.08)` / 雾绿 `#E7F0EA` | `rgba(71, 200, 109, 0.14)` | 选中导航底、当前目标卡微强调 |
| **主按钮（中性克制）** | `--action-primary` | `#14191D`（文字 `#FFFFFF`） | `#F3F5F6`（文字 `#0B0D0E`） | 常规主操作，避免满屏荧光绿压迫视觉 |
| **状态：正确/掌握** | `--status-success` | `#16A34A` / 柔底 `rgba(22,163,74,0.10)` | `#47C86D` / 柔底 `rgba(71,200,109,0.15)` | 答对、已掌握、通关 |
| **状态：预警/待巩固** | `--status-warning` | `#E07B16` / 柔底 `rgba(224,123,22,0.10)` | `#F5A524` / 柔底 `rgba(245,165,36,0.15)` | 部分正确、薄弱提示、待 OCR |
| **状态：错误/风险** | `--status-danger` | `#D71019` / 柔底 `rgba(215,16,25,0.08)` | `#F25C66` / 柔底 `rgba(242,92,102,0.15)` | 答错、前置断点风险、删除 |
| **功能标签微色（仅小面积）** | `--tag-cyan / violet / amber` | `#0EA5A4` / `#6366F1` / `#D97706`（8~12% 柔底） | 同色系提亮版（14% 柔底） | 学科分类、题型标签、知识点区分（单屏克制） |

### 2.2 样板对比期要同时验证的 3 个视觉方向（Multi-Direction Matrix）

> 本次样板生成会覆盖下面 3 套风格变体（含不同表面层级质感）与 1 套深色基准，同屏对比后再最终定锤：

| 变体编号 | 名称 | 画布与层级质感 | 配色策略 | 最适合验证的感觉 |
| --- | --- | --- | --- | --- |
| **Direction A（主推）** | **融合轻灰竹绿** | 极浅冷灰底 `#F4F6F7` + 纯白悬浮卡 `#FFFFFF` + 1px 发丝边 + TweakCN 轻阴影 | 中性灰白为主，森林绿 `#1B412D` 与亮绿 `#1FA855`/`#30BD19` 用于目标、进度、完成态与重点操作 | 长期刷题最耐看、平衡专业工具感与竹渐品牌识别 |
| **Direction B** | **冷感精密发丝线** | 纯白/极冷白底 `#FFFFFF` / `#F8F9FA` + 极简 1px 线框分层，几乎零阴影（靠图 1~3 + Linear/TweakCN） | 极致黑白冷灰，主按钮纯黑，仅用小面积高纯度功能色（亮黄/正红/浅青/蓝紫）标状态和指标 | 极致理性精密、高对比数据仪表盘与代码/数学气质 |
| **Direction C** | **森绿框架 + 柔光玻璃** | 深森林绿 `#1B412D` 窄轨/侧栏框架 + 雾绿 `#E7EFE9` 外底 + 纯白圆角大卡 + 局部柔光玻璃浮层（靠图 4 + 图 5） | 品牌辨识度最强，深绿锚定外框、亮绿 `#30BD19` 做主 CTA 与进度环，暗色版走极黑 + 透白磨砂玻璃 | 最强品牌记忆点与轻盈高级客户端质感 |

---

## 三、圆角、阴影、间距与排版规范

### 3.1 圆角与阴影（现代克制档位）
- **栅格基准**：`4px` 步进（`spacing: 0.25rem`）。
- **圆角体系**（在 TweakCN `10px` 基准上针对客户端触感微调）：
  - `--radius-xs`: `6px`（小徽章、快捷键键帽、微标签）
  - `--radius-sm`: `8px`（常规按钮、输入框、分段控制器选项）
  - `--radius-md`: `10px`（次级内嵌块、题干选项卡片、下拉菜单）
  - `--radius-lg`: `12px`（主卡片、仪表盘模块、任务卡、对话框内容卡）
  - `--radius-xl`: `16px`（弹窗 Modal、底部半屏抽屉顶部圆角、独立分屏容器）
  - `--radius-pill`: `9999px`（胶囊筛选器、状态微标签、云同步状态胶囊）
- **阴影阶梯**（克制弥散，浅色可见、深色以描边提亮为主）：
  - `--shadow-xs`: `0 1px 2px rgba(17, 24, 28, 0.04)`（按钮、输入框）
  - `--shadow-card`: `0 1px 3px rgba(17, 24, 28, 0.06), 0 1px 2px -1px rgba(17, 24, 28, 0.04)`（主卡片默认态，对齐 TweakCN）
  - `--shadow-float`: `0 8px 24px -6px rgba(17, 24, 28, 0.10), 0 2px 6px rgba(17, 24, 28, 0.04)`（弹窗、划选 Tip 浮条、悬浮菜单）

### 3.2 字体与排版（纯无衬线 + 等宽数字，离线零外网依赖）
- **彻底移除旧衬线标题**（`Fraunces` / `宋体` 不再用于任何标题与正文）。
- **字族栈**：
  - `--font-sans`: `'Inter', 'PingFang SC', 'HarmonyOS Sans SC', 'Microsoft YaHei UI', 'Noto Sans SC', system-ui, -apple-system, sans-serif`（前端本地打包极轻量 `Inter` Latin+数字子集，中文 100% 走各系统高清原生无衬线）
  - `--font-mono`: `'JetBrains Mono', ui-monospace, 'SFMono-Regular', Consolas, monospace`
- **数字排版铁律**：所有统计数字、正确率、连续学习天数、倒计时、页码、关卡编号统一施加 `font-variant-numeric: tabular-nums`（等宽对齐，对标图 3 仪表盘质感）。
- **字号阶梯**（适中舒展密度）：
  - 指标大数字（KPI）：`28px~32px` / `font-weight: 600` / `line-height: 1.1` / `tracking: -0.02em`
  - 页面主标题：`22px` / `600` / `line-height: 1.3` / `tracking: -0.015em`
  - 卡片标题：`15px` / `600` / `line-height: 1.4`
  - 正文与题干：`15px` / `400` / `line-height: 1.65`（长文阅读区限制 `max-width: 44em`）
  - 辅助说明 / 元信息：`13px` / `400` / `line-height: 1.45`
  - 微标签 / 徽章：`11px~12px` / `500` / `line-height: 1.2`
  - **iOS 强制规则**：移动端所有 `<input>` / `<textarea>` 字号 `≥ 16px`（防止 iOS WKWebView 聚焦强制缩放页面）。

---

## 四、Windows / 平板 / 手机（含 iOS & iPadOS）三端自适应规范

### 4.1 真三态导航骨架（替代原有单一 `1024px` 断点）

| 端型与视口断点 | 导航形态 | 顶栏（Header） | 沉浸场景（伴读 PDF / 刷题 / 关卡 / 画布） |
| --- | --- | --- | --- |
| **Windows 桌面 / 宽屏**<br>`≥ 1200px` | 左侧可折叠完整侧栏（`232px` ↔ `68px` 图标轨），侧栏分组清爽收敛；底部放个人区 + 云同步微胶囊 + 明暗切换 | `52px` 精简顶栏：当前页标题/面包屑 + 页面上下文操作按钮 + 按需触发的「今日状态」右侧抽屉按钮 | 支持左右双栏可拖曳分屏（`SplitPane`），如「左题干/PDF + 右 Tina 辅导/画布」 |
| **平板（Android / iPadOS 横竖屏）**<br>`768px ~ 1199px` | 默认常驻左侧 **`68px` 窄图标轨（Navigation Rail）**，顶部按钮可临时拉出 `248px` 完整抽屉覆盖层；不再硬套手机底栏 | `52px` 顶栏（含安全区顶距），右对齐精简上下文操作 | 进入刷题、关卡、伴读阅读或对话画布时，**自动收起窄轨为全屏沉浸工作区**，左上角提供返回/呼出菜单按钮；横屏支持双栏，竖屏切单栏 + 右侧滑出抽屉 |
| **手机（Android / iOS）**<br>`< 768px` | 底部 **5 项 TabBar**（首页 / Tina / 学习 / 资料 / 笔记）；其余次级入口（任务、英语卷子、进度、插件、设置）统一收进顶栏右上角头像或「更多」半屏抽屉 | `48px + env(safe-area-inset-top)` 紧凑顶栏：只显示页标题/返回 + 最多 1~2 个高频图标按钮 | **进入二级详情、刷题、关卡、阅读页自动隐藏底部 TabBar**；Tina 画布/辅导采用顶部 Segment 切换或底部可拖拽半屏 Sheet |

### 4.2 顶栏与账号/同步的“去 Web 化”规则
- **彻底移除**：顶栏的 WiFi 连接图标、「服务器已连接 / 服务器设置」菜单项、浏览器全屏按钮。
- **轻量化账号与云同步微指示**（对齐 `API.md` `/auth/zhixu/*` 与 `/sync/status`）：
  - 放置于侧栏底部用户区（移动端放「更多/头像」抽屉顶部）；
  - 已登录 `zhixu` 云账号：显示极克制的状态点（绿点已同步 / 琥珀点待同步 `N` 条 / 红点同步失败），点击展开 popover 显示上次同步时间 +「立即同步」按钮 + 切换/退出账号；
  - 纯离线本地模式：静默显示「本地模式」，不弹红标不打扰学习。
- **登录/初始化页重塑**：重做为极简居中欢迎卡（支持一键 `zhixu` 云账号登录/注册 与 本地离线模式），开发调试用的“手动修改后端地址”只保留在 `设置 → 高级` 里。

### 4.3 iOS / iPadOS / Android 客户端硬性红线
1. **安全区与视口**：根容器强制 `h-[100dvh]`，顶栏、侧栏、底栏、悬浮输入框全部正确消费 `env(safe-area-inset-top/bottom/left/right)`。
2. **触控热区**：手机与平板所有可点控件视觉尺寸可克制，但实际点击热区 `≥ 44×44px`（Apple HIG）。
3. **防粘滞 Hover**：所有 `hover:*` 样式严格挂在 `can-hover:`（`@media (hover: hover) and (pointer: fine)`）下，触屏端改为清晰的 `active:scale-[0.98]` 或按压底色反馈。
4. **软键盘避让**：Tina 聊天输入栏、主观题作答输入栏、Tip 编辑器统一接入 `visualViewport` 键盘高度监听，防止 iOS 软键盘顶飞顶栏或遮挡发送按钮。
5. **滚动与选中**：侧栏、底栏、按钮禁用文本选中（`select-none`），防止长按误弹出系统放大镜；正文、题干、解析区保持流畅文本划选以支持「划选存 Tip」；外层容器设置 `overscroll-behavior: none` 抑制 WebView 整页橡皮筋穿帮。

---

## 五、微动效与旧元素重构清单

- **彻底移除的旧纸本元素**：`.paper-grain`（宣纸噪点）、`.paper-ruled`（稿纸横线）、`MistRings`、`SageSprig`、`SealMark`（印章）、`TimeMotif`、`EmptyNotes`、`TaskAgentWriting`（毛笔写字动画）、书封 3D 翻页动画。
- **现代克制微交互规范**：
  - 统一时长：`150ms`（微反馈/按钮/Tab 切换）、`220ms`（抽屉/面板/弹窗）、`cubic-bezier(0.22, 1, 0.36, 1)` 缓出曲线；全站遵守 `prefers-reduced-motion: reduce`；
  - **今日任务完成态**：去掉便笺与红印章，改为利落的绿色圆点勾选 + 轻微进度条推进动画 + 清晰「程序自动验收」状态徽章；
  - **笔记与 Tip**：默认采用清晰的自适应卡片网格（桌面 3 列 / 平板 2 列 / 手机 1 列），可选切换「专注翻阅模式」（纯白极简叠卡，无花哨倾斜和纸纹）；
  - **加载与流式回复**：统一极简微灰骨架屏（柔和扫光），Tina 思考态与工具调用态（出题/存 Tip/画图）改为紧凑的折叠状态条（类似现代 AI 推理条）。

---

## 六、页面改造优先级与路由映射

### 第一批：8 大核心链路深度重构
1. **全局底座 & 布局壳**：`tokens.css`（双模式）、`tailwind.config.js`、`BRAND_CONFIG`、`AppShell` / `Sidebar` / `Topbar` / `MobileTabBar` / `StatusRail` + 基础组件（`Button` / `Card` / `Badge` / `Input` / `Dialog` / `Sheet` / `Tabs`）。
2. **首页 Dashboard & 今日任务**（`/`、`/tasks`）：问候 + 当前目标卡 + 关键学习指标（今日学习/连续天数/今日进度，直接融入首页不再藏在右侧栏）+ Tina 今日任务流 + 快捷入口。
3. **学习关卡 & 刷题闭环**（`/study`、`/study/chapter/:planId`、`/study/workspace/:docId`、`/study/practice`、`/quiz/session`）：关卡进度条、知识点卡片+疑惑插入点、题目渲染（含 KaTeX 公式与图片附件）、即时/统一判题反馈、「我卡住了」引导、右侧可收起 Tina 辅导。
4. **Tina 主对话 & 分栏画布**（`/chat`、`/onboarding`）：极简消息流、工具调用折叠态、内嵌交互题卡/Tip 卡/图表卡/画布分栏（桌面双栏可拖，手机平板切换视图）、底部多模态输入（文字 + 拍照/选图 + 附件预览）。
5. **资料库 & 伴读阅读器**（`/quiz`、`/quiz/doc/:docId`、`/quiz/group/:groupId`、`/companion/doc/:docId`、`/knowledge/upload`）：资料集合与资料组卡片、解析/OCR/导入后台进度条、PDF/解析稿阅读器 + 划选存 Tip 悬浮条 + 伴学侧栏。
6. **笔记 & 划选 Tip**（`/notes`、`/notes/:noteId`、`/notes/new`）：文件夹筛选、手动笔记/Tip/报告/做题思路分 Tab、Tiptap 现代极简编辑器。
7. **进度分析 & 学习报告 & 针对训练**（`/analytics`、`/training/targeted/*`）：等宽数字 KPI 卡、热力图（绿阶热力格）、薄弱知识点正确率条、学习报告阅览与一键针对训练。
8. **登录欢迎页 & 设置 & 插件**（`/login`、`/settings`、`/plugins`）：现代双模欢迎卡（`zhixu` 云账号 + 本地）、设置分组（外观明暗模式、账号与云同步、模型与网关、OCR/MinerU、个人目标与学习强度、存储清理、高级配置）、插件启停与安装。

### 第二批：边缘页面（先通过全局 Token 自动换肤，后续按需细修）
- 英语卷子（`/english/papers`、`/english/paper/:paperId`）、解析工坊（`/doc-parse`）、提示词查看器（`/settings/prompts/*`）、单题历史详情（`/quiz/question/:questionId`）、Tina 危机彩蛋（保留交互逻辑，样式继承新 Token）。

---

## 七、Juice & Stitch 视觉样板生成 Brief 套件

> **使用说明（遵循 `juice/SKILL.md` 最佳实践）**：
> 1. **第一轮（定方向）**：先拿 **样板页 1（首页 Dashboard）**，同时跑 **Direction A / B / C**（以及 **Direction A Dark 深色版**）对比，挑出唯一胜出的主方向；
> 2. **第二轮（扩核心页）**：用胜出方向的 `reference_ids`（Juice）或同一套已锁定 Design System（Stitch）生成 **样板页 2（关卡学习/刷题页）** 与 **样板页 3（Tina 对话与分栏画布）**，以及对应的平板/手机视口适配稿；
> 3. **配图参考**：调用 Juice 时可将用户上传的对应灵感图作为 `images` 参考输入（Direction A 参考图 1+4，Direction B 参考图 1+3，Direction C 参考图 4，Dark 参考图 5）。

---

### 7.1 样板页 1：首页 Dashboard（同时出 3 套浅色变体 + 1 套深色变体）

#### 真实业务内容（所有方向共用同一套真实数据，便于客观对比）
- **品牌名**：竹渐（Zhujian）
- **左侧导航**（桌面展开 232px / 平板 68px 图标轨）：
  - 主区：首页（激活）、Tina、学习、资料、笔记
  - 学习区：任务、英语卷子、进度
  - 系统区：插件、设置
  - 底部：用户头像「小明」+ 轻量状态点「云同步正常 · 刚刚」+ 亮/暗切换图标
- **顶栏**（52px，极简无 WiFi/无服务器设置）：左侧标题「首页」，右侧「今日状态」微按钮 + 主按钮「+ 上传资料」
- **主内容区**：
  1. **顶部紧凑问候与目标横幅**：
     - 问候：「晚上好，小明」 + 一句轻量入口「拿不准学什么？和 Tina 聊聊」
     - 当前目标卡片：标签「当前目标」、标题「三个月内把考研数学一强化过完」、截止日期 `2026-04-01`、右侧小按钮「编辑目标」
  2. **关键指标 4 卡行（等宽数字 `tabular-nums`）**：
     - 今日学习：`48 分钟`（副文：刷题 18 分钟）
     - 连续学习：`12 天`（微亮绿状态点）
     - 今日任务进度：`2 / 3`（细进度条 67%）
     - 近期正确率：`78.4%`（微升标 `+4.2%`）
  3. **今日任务列表（Tina 派发 · 程序自动验收）**：
     - 区块头：「今日任务」+ 副文「完成状态由学习行为自动判定」+ 右侧「全部任务 →」
     - 任务 1（已完成）：`高数18讲 · 第 1 讲 极限定义闯关` · 徽章「关卡学习」「已验收」
     - 任务 2（待完成，高亮主操作）：`刷 10 道极限与间断点专项题` · 来源《高数18讲》· 预计 15 分钟 · 按钮「去完成」
     - 任务 3（待完成）：`整理 2 条中值定理错题思路` · 关联错题 3 道 · 按钮「去完成」
  4. **底部两列精选模块**：
     - 左卡「继续学习」（最近进行的关卡计划）：《高数18讲》第 1 讲 函数极限连续（第 2/3 关 · 剩余 4 题 · 按钮「继续闯关」）
     - 右卡「近期资料」（快捷入口）：《高数18讲.pdf》（412 页 · 已出 824 题）、《张宇1000题》资料组（2 册 · 解析完成）

#### Juice Brief — Direction A（融合轻灰竹绿 · 主推）
```text
Design a modern minimalist desktop learning workspace app screen for "竹渐" (Zhujian), a local-first AI cognitive study client. Show the Home Dashboard screen in Chinese.

Visual direction:
- Clean neutral off-white / cool mist-gray canvas (#F4F6F7) with crisp pure white elevated cards (#FFFFFF), subtle 1px hairline borders, and very soft shadow (0 1px 3px rgba(0,0,0,0.06)), rounded corners 12px for cards and 8px for controls.
- Primary brand accent is restrained forest green (#1B412D) paired with fresh bright green (#1FA855 / #30BD19) sparingly used for completion checks, progress bars, and cloud-sync status dot. Primary buttons use clean dark charcoal (#14191D) so the interface stays calm for long study sessions. Small functional badges use muted semantic tints only when needed.
- Modern sans-serif typography (Inter + crisp Chinese sans-serif), strictly tabular numerals for all metrics. Generous whitespace, balanced information density, no paper textures, no serif headings, no web-server clutter.

Layout & exact content:
- Left collapsible sidebar (232px, #F8F9FA) with logo "竹渐", nav groups (首页 active, Tina, 学习, 资料, 笔记 | 任务, 英语卷子, 进度 | 插件, 设置), bottom user row "小明" with a subtle green dot "已同步" and theme toggle.
- Minimal 52px topbar: title "首页" on left, "+ 上传资料" button on right.
- Main area:
  1. Compact greeting "晚上好，小明" with link "和 Tina 聊聊", paired with Current Goal card ("当前目标": "三个月内把考研数学一强化过完", deadline 2026-04-01, "编辑" button).
  2. 4-column metric strip with crisp tabular numbers: 今日学习 48 分钟, 连续学习 12 天, 今日任务 2/3 (slim green bar), 近期正确率 78.4%.
  3. "今日任务" card list (3 items, auto-verified by system): 1 completed ("高数18讲 · 第 1 讲 极限定义闯关", green check "已验收"), 2 pending ("刷 10 道极限与间断点专项题" with "去完成" button; "整理 2 条中值定理错题思路").
  4. Bottom 2-column row: "继续学习" card (《高数18讲》第 1 讲 · 第 2/3 关 · 剩余 4 题 · "继续闯关") and "近期资料" card (《高数18讲.pdf》, 《张宇1000题》).
```

#### Juice Brief — Direction B（冷感精密发丝线 · 偏图 1~3 + TweakCN）
```text
Design an ultra-clean, high-precision monochrome minimalist desktop study app screen for "竹渐" (Zhujian) in Chinese — Home Dashboard.

Visual direction:
- Pure white and cool light-silver palette (#FFFFFF cards on #F7F8FA canvas, #EBECEE dividers), almost flat 1px hairline borders, minimal shadow, 10px card radius, 8px controls.
- Strict black-and-white neutral hierarchy (#111315 primary buttons and large tabular metrics), inspired by precision engineering dashboards and shadcn/ui minimalist aesthetics. High-saturation functional accents (cyan, violet, amber, crimson #D71019, bright lime) appear ONLY as tiny status dots, compact category pills, or micro progress indicators.
- Crisp sans-serif + monospace numeric alignment, slightly tighter executive-tool density, zero decorative clutter.

Include the exact same "竹渐" Home Dashboard content: collapsible left sidebar (首页 active, Tina, 学习, 资料, 笔记, 任务, 英语卷子, 进度, 插件, 设置 + bottom user "小明" with subtle sync indicator), 52px topbar, greeting + current goal ("三个月内把考研数学一强化过完"), 4 KPI cards (48 分钟 / 12 天 / 2/3 / 78.4%), 3 auto-verified daily tasks from Tina, and bottom 2-column Continue Learning + Recent Materials cards.
```

#### Juice Brief — Direction C（森绿品牌锚点 + 柔光层次 · 偏图 4）
```text
Design a fresh, distinctive modern desktop study app screen for "竹渐" (Zhujian) in Chinese — Home Dashboard.

Visual direction:
- Deep forest green (#1B412D) slim navigation rail/sidebar frame holding a bright rounded workspace canvas in soft mist-green (#EDF3EE) with clean pure white cards (#FFFFFF), 14px card corners, subtle diffused shadows, and energetic bright green (#30BD19) for the primary CTA button, active progress ring, and task completion indicators.
- Modern sans-serif typography, crisp tabular numbers, calm breathing room, subtle translucent header glass effect.

Include the exact same "竹渐" Home Dashboard content: deep forest-green sidebar (logo 竹渐, 首页 active, Tina, 学习, 资料, 笔记, 任务, 英语卷子, 进度, 插件, 设置, bottom user 小明 + 已同步), minimal topbar, greeting + goal banner ("三个月内把考研数学一强化过完"), 4 metric cards (48 分钟 / 12 天 / 2/3 / 78.4%), 3 Tina daily tasks, and bottom Continue Learning + Recent Materials row.
```

#### Juice Brief — Dark Mode（深色模式基准 · 偏图 5，搭配胜出方向）
```text
Design the Dark Mode version of the "竹渐" (Zhujian) Home Dashboard desktop study client in Chinese.

Visual direction:
- Deep matte black canvas (#080808), elevated dark graphite cards (#131517) with crisp translucent-white hairline borders (rgba(218,218,219,0.12)), subtle frosted translucent glass layers for popovers/highlights, and luminous emerald/bright green (#47C86D) strictly for progress bars, completion checks, active focus accents, and sync indicator.
- Crisp off-white text (#F3F5F6), muted steel-gray secondary text (#8E99A2), 12px card radius, tabular numerals, zero neon clutter, comfortable for late-night studying.

Use the exact same Home Dashboard layout and Chinese content as the light version (竹渐 sidebar, 小明 已同步, 晚上好/当前目标, 4 KPI metrics, 3 Tina daily tasks, Continue Learning + Recent Materials).
```

---

### 7.2 样板页 2：学习关卡 & 刷题页（用胜出方向 `reference_ids` 生成）

#### 真实业务内容（对齐 `API.md` 第 10 & 12 节 `study-plans` + `quiz`）
- **沉浸布局**：左侧导航收起为 68px 窄图标轨（平板/手机自动隐藏），主区分为「左 65% 做题与知识点区 + 右 35% 可折叠 Tina 苏格拉底辅导面板」。
- **顶部关卡进度栏**：
  - 返回「学习」按钮 + 章节标题「第 1 讲 函数极限连续」
  - 分段关卡胶囊进度条：第 1 关 极限定义（已通 ✓）· **第 2 关 等价无穷小与间断点（进行中 · 剩余 3/4 题）** · 第 3 关 连续性判定（待解锁）
  - 右侧切换按钮：「知识点回顾」「打开/收起 Tina 辅导」
- **左主区（题卡 + 即时反馈）**：
  - 题目元信息条：单选徽章、难度「中等」、知识点标签「极限」「分段函数」、等宽计时器 `00:53`
  - 题干（含清晰数学公式排版）：`设 f(x) = lim(n→∞) (1 + x^n)^(1/n)，则 f(x) 的间断点为？`
  - 4 个现代可选卡片选项（A / B / C / D），其中选中状态与答错/答对态用清晰描边 + 柔底区分（例如展示已提交后的清晰解析态：绿色高亮正确项 C + 柔和解析区块 + 来源引用胶囊《高数18讲 · 第 12 页》）
  - 底部操作栏：左侧「我不会」「记一条做题思路」「拍照上传草稿」，右侧主按钮「下一题 →」；若连错时温和出现「我卡住了？定位原因」微条（概念没懂 / 懂但不会做 / 算错 / 没思路）
- **右分栏（Tina 辅导面板）**：
  - 顶部上下文胶囊：「正在辅导 · 第 2 关当前题」
  - 苏格拉底式对话气泡（不直接抛答案，引导用户分 `|x|<1`, `x=1`, `x=-1` 讨论），底部紧凑输入框 + 图片上传按钮。

#### Juice / Stitch Brief — 样板页 2
```text
Using the exact same design system (colors, typography, 12px card radius, hairline borders, shadows, spacing) as the selected Home Dashboard, design the Chapter Study & Quiz screen of "竹渐" (Zhujian) in Chinese.

Layout:
- Collapsed 68px icon navigation rail on far left for focus mode.
- Main split workspace: 65% left Quiz & Level area + 35% right collapsible Tina Socratic Tutor panel.
- Compact study topbar: back button, chapter title "第 1 讲 函数极限连续", 3-stage segmented level indicator (第 1 关 done, 第 2 关 active "剩余 3/4 题", 第 3 关 locked), and toggles for "知识点" and "Tina 辅导".
- Left question card: metadata badges ("单选题", "中等", tags "极限", "分段函数") + tabular timer "00:53"; clean mathematical stem "设 f(x) = lim_{n→∞} ⁿ√(1 + xⁿ)，则 f(x) 的间断点为？"; 4 crisp selectable option rows (A–D) showing clear graded feedback (C highlighted correct in clean green tint); collapsible explanation block with source citation pill "《高数18讲》第 12 页"; bottom action bar ("我不会", "做题思路", photo upload icon, primary button "下一题").
- Right Tina panel: context pill "当前题辅导", 2 short Socratic messages guiding the student step-by-step, bottom composer with image attach button.
```

---

### 7.3 样板页 3：Tina 对话与分栏画布（用胜出方向 `reference_ids` 生成）

#### 真实业务内容（对齐 `API.md` 第 13 节 `chat` SSE 事件体系）
- **布局**：左侧可收起会话历史列表（新建对话 + 最近会话：极限章节串讲 / 408 操作系统复习 / 引导会话）+ 中间主对话流 + 右侧可呼出的「学习画布 / 题目预览分栏」（含一键左右互换布局图标）。
- **主对话流展示核心富交互卡片**：
  1. 用户提问气泡：「帮我把这一章的重点串一下，再出两道极限题练练」
  2. Tina 回复区块（干净无冗余大框，左对齐流式排版）：
     - 顶部紧凑可折叠工具条：`✓ 已检索《高数18讲》3 处片段 · 已生成 1 道练习题`
     - 清晰分点讲解正文 + 蓝色/绿色行内引用角标 `[第 12 页]`
     - **内嵌交互题卡**（`show_question`）：可直接在聊天流里点选 A/B/C/D 提交判题
     - **内嵌 Tip 卡片**（`show_tip`）：简洁左侧品牌色竖线 + 标题「放缩前提」+ 一键保存至笔记状态
- **右侧画布分栏**（`show_canvas` / `show_plot`）：
  - 展示函数图像或知识结构化梳理白板（如 `f(x)` 分段极限曲线 + 间断点标注），顶部有「左右换位」「展开全屏」「关闭」图标按钮。
- **底部悬浮圆角输入条**：支持多行输入、上传图片/拍照图标、限定资料集合筛选胶囊（`考研数学`）、发送主按钮。

#### Juice / Stitch Brief — 样板页 3
```text
Using the exact same design system as the selected Home Dashboard, design the Tina AI Chat & Split Canvas screen of "竹渐" (Zhujian) in Chinese.

Layout (Desktop 3-zone):
- Collapsed 68px primary app rail on far left + slim 220px conversation history drawer ("新建对话", recent sessions: "极限章节串讲" active, "408 操作系统复习", "目标对齐").
- Center chat stream: clean airy layout without heavy bubbles for AI responses. Show:
  1. User message: "帮我把这一章的重点串一下，再出两道极限题练练".
  2. Tina assistant response featuring a compact collapsible tool-activity pill ("已检索《高数18讲》3 处片段 · 已出题"), concise structured explanation with inline citation chip "[第 12 页]", an embedded interactive multiple-choice Question Card (selectable options A–D + "提交作答"), and a clean compact Tip Card with a thin green left accent bar ("放缩前提 · 已存为 Tip").
  3. Floating bottom composer with collection scope pill ("考研数学"), attach-image button, and send button.
- Right split Canvas pane (38% width, resizable divider): header with title "函数极限与间断点图解" + swap-side & close icons; clean minimalist coordinate plot card illustrating piecewise behavior around x=1 and x=-1 with crisp key takeaway bullets below.
```

---

### 7.4 Stitch 移动端与平板端专属补充指令（3 端同源适配验证）

在 Stitch 中针对每张基准页追加以下两条视口生成指令，即可一次性验收三端一致性：

1. **平板横/竖屏（Tablet `1024×768` / `820×1180`）**：
   > Adapt the exact same screen to a Tablet viewport: use a persistent 68px left icon Navigation Rail on Dashboard, and automatically collapse the rail into full-screen focus mode on Study/Quiz and Chat Canvas screens. Keep touch targets ≥ 44px, clean 2-column grids, and translucent slide-over drawer for secondary panels.
2. **手机竖屏（Mobile `390×844` · iOS / Android）**：
   > Adapt the exact same screen to a 390×844 iOS/Android mobile viewport: respect top notch/Dynamic Island and bottom Home Indicator safe areas; use a clean 5-tab bottom navigation bar (首页, Tina, 学习, 资料, 笔记) on Home Dashboard and hide the bottom bar on Study/Quiz detail screens; ensure all inputs are ≥ 16px font size, buttons ≥ 44px tall, single-column stacked cards with crisp 12px radius, and use a top segmented switch or bottom sheet to toggle between Chat and Canvas.

---

## 八、下一步执行流程

1. **连接 MCP**：请接入 `juice`（`https://api.tryjuice.ai/mcp`）和/或 `stitch` MCP 并完成授权，回来告诉我「连好了」。
2. **多版本样板出稿**：我将先按 **7.1 节** 并发生成首页的 **A / B / C 三个浅色变体 + Dark 深色版**，保存并排呈现给你挑选。
3. **锁定视觉锚点并扩展**：你挑定最满意的一版后，我用该版本的系统锚点继续生成 **样板页 2（学习关卡/刷题）** 与 **样板页 3（Tina 对话与画布）** + 平板/手机视口稿。
4. **按规范落地前端代码**：样板确认无误后，按第六章分批改造 [`frontend/`](../../frontend)：先建全局双模 Token 与三端 `AppShell`，再逐条啃透 8 大核心链路。
