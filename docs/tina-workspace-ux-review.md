# Tina 工作台 · 浏览器 UX 走查报告

> 走查时间：2026-12-08 01:31 – 01:52（Asia/Shanghai）
> 环境：`http://127.0.0.1:17780`（已登录会话，`/api/v1/auth/me` = tester，知悉账号 13800138011@phone.local 已绑定）
> 浏览器：Chrome headless + CDP（`127.0.0.1:9333`），桌面视口 1576×1001 CSS px；移动视口 390×844 @2x
> 方法：真实页面交互（点击/输入/上传/拖拽/键盘/视口切换）+ CDP 截图 + 页面内 DOM 测量 + 后端 API 交叉验证
> 约束遵守：未改应用代码、未 git、未重启服务；全程只触发 **2 次 LLM 对话调用**（1 条 /tina 对话 + 1 次知识图谱节点追问）
> 截图目录：`logs/`（本报告内路径均相对仓库根）；原始测量 JSON：`logs/ux-result-*.json`

---

## 0. 结论摘要

| 等级 | 数量 | 说明 |
| --- | --- | --- |
| P0 | 0 | 未发现白屏/无法登录/数据丢失级别问题 |
| P1 | 4 | 知识图谱画布不可见；内部情绪标记泄漏；图谱追问上下文资料名错误导致答非所问；资料上传"成功"但不可见 |
| P2 | 9 | 全屏画布半透明鬼影、阅读器裸 Markdown、时间早 8 小时、资料卡片标题截断、字数全为未知、移动端首屏问候被滚走、图谱气泡不渲染 Markdown、移动端画布非全屏、内部提示词展示给用户 |
| P3 | 6 | 缩略图 404、向导文案/默认值不一致、侧栏宽度跳变、步骤条点击区域过小等 |

**总体判断**：入口/对话/学习/刷题/资料五条主路径基本可用，移动端布局与上传交互也跑通了；但**「知识图谱」在新工作台画布里是完全不可用的（图不可见）**，且**两处会直接把内部实现细节暴露给用户**（`[NORMAL]`/`[THINK]` 情绪标记、`【知识图谱】资料：《这本书》` 上下文前缀），其中后者还导致 Tina 拿错资料名、答非所问。资料上传链路存在"提示成功但资料不出现"的阻断性问题。建议这 4 个 P1 在对外演示前修复。

---

## 1. 通过项（按真实用户路径）

| # | 路径 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | `/` 入口 | 客户端跳转到 `/tina`，展示「Tina 工作台 · 新对话」、问候语「深夜好，王学长」、空白历史 | `logs/ux-01-root-tina.png` |
| 2 | `/home` 首页 | 保留完整（目标/任务/入口卡片、侧栏 248px 全量导航） | `logs/ux-02-home.png` |
| 3 | 侧栏 | `/tina` 首屏即 72px 图标栏（标题 tooltip 完整）；点「折叠侧边栏」→248px 展开，导航分组/入口正常；再点收起回 72px | `logs/ux-03-tina-default.png`、`logs/ux-04-sidebar-expanded.png`、`logs/ux-05-sidebar-collapsed.png` |
| 4 | 四张快捷卡 | 学习/刷题/资料/更多 均可打开对应画布（画布 tabs 同步高亮） | `logs/ux-07-card-0-学习.png` ~ `logs/ux-07-card-3-更多.png` |
| 5 | 对话 | 发「你好，用一句话介绍你自己」→ 真实回复（约 2s，非流式）；消息追加、输入框恢复可用；内部标记问题见 P1-2 | `logs/ux-06-tina-fresh.png`、`logs/ux-09-chat-reply.png` |
| 6 | 图片上传 | 构造 8×8 PNG 通过「添加图片」上传成功→出现缩略图、可移除、发送键由禁用变可用 | `logs/ux-64-image-attached.png`、`logs/ux-65-image-removed.png` |
| 7 | 资料上传按钮 | 上传 `.md` 前端提示「已上传《…》，后台解析中」，接口 200（**但入库不可见，见 P1-4**） | `logs/ux-08-upload-md.png` |
| 8 | 新对话语义 | 发送消息后再从 `/` 进入，历史清空、回到欢迎态 | `logs/ux-10-conversation-reset.png` |
| 9 | 学习画布 | 8 本资料网格、题数角标、底部统计；点资料→目录 3 章；章节可展开（空知识点提示 + 开始学习按钮） | `logs/ux-21-learn-docs.png`、`logs/ux-22-learn-chapters.png`、`logs/ux-23-learn-chapter-expanded.png` |
| 10 | 刷题 Landing | 「开始刷题」+「上次刷题·继续」+ 最近刷题；8 本资料可选 | `logs/ux-24-quiz-landing.png` |
| 11 | 刷题 6 步向导 | 选资料→作答方式→题型→题量→难度→额外选项，全部可达；进度 `n / 6`、可直接点步骤条回退 | `logs/ux-25-quiz-wizard-step1.png` ~ `logs/ux-30-quiz-wizard-step6.png` |
| 12 | 开始刷题→答题 | 用「同步验证-新书.pdf」建会话成功（实际 5 题），进入第 1/5 题，即时判题、填空/简答/选择/应用题混合；出现「已开始：共 5 题」toast | `logs/ux-32-quiz-run-full.png` |
| 13 | noAgent 放大整页 | 勾选「不需要 Tina 辅导」后画布铺满内容区（1503×937/1576×1001）；退出后自动还原 440px 并提示「进度已保存，可在「上次刷题」继续」 | `logs/ux-31-quiz-wizard-noagent.png`、`logs/ux-32-quiz-run-full.png`、`logs/ux-33-quiz-exit-restored.png` |
| 14 | 资料画布详情 | 列表带搜索/导入；详情含「学习进度」「刷题情况」「伴读资料/错题本/题库」三个入口均可用 | `logs/ux-34-docs-list.png`、`logs/ux-35-docs-detail.png` |
| 15 | 伴读阅读器 | 7 段；上一段/下一段、键盘 ←→、进度条（14%→29%→43%）正常；「存 tip」→ 输入补充→保存成功，**真实写入笔记接口**（API 确认 `note_type=tip, page_number=3`），Tip 记录数 2 | `logs/ux-36-docs-reader.png`、`logs/ux-37-docs-reader-segment3.png`、`logs/ux-38-docs-tip-composer.png`、`logs/ux-39-docs-tip-saved.png` |
| 16 | 资料画布「问问 Tina」 | 当前段上下文说明、输入框、发送按钮、四个快捷问题均渲染正常（为控 token 未实际发送） | `logs/ux-40-docs-ask-typed.png` |
| 17 | 知识图谱画布 | 资料选择→`learning-path` 请求成功、4 节点/3 边数据已生成；缩放 85%→133%、拖拽平移（transform 位移 100px）、复位、放大整页按钮均有响应；节点可点出气泡（**但图不可见，见 P1-1**） | `logs/ux-41-graph-picker.png`、`logs/ux-42-graph.png`、`logs/ux-43-graph-zoomed.png`、`logs/ux-44-graph-bubble.png` |
| 18 | `/study/graph` 独立页 | 图正常渲染、可缩放/拖拽、节点标签完整 | `logs/ux-47-study-graph-standalone.png` |
| 19 | 移动端 390×844 | 四卡 2×2、底栏 5 tab、输入框在底栏上方（bottom gap 118px）且未被挤压、无横向滚动；画布 tab 行 366px 不溢出；关闭画布后布局恢复 | `logs/ux-58-mobile-tina.png`、`logs/ux-59-mobile-canvas-learn.png`、`logs/ux-60-mobile-after-close.png`、`logs/ux-61-mobile-canvas-docs.png` |
| 20 | 画布拖宽 | 拖动分隔条 440→760px，宽度写入 `localStorage["zhishi.tina.canvasWidth"]` | `logs/ux-51-graph-wide-canvas.png`（尺寸证据见 JSON） |
| 21 | 控制台/网络 | 除 3 个缩略图 404 外，无 uncaught error / 无 5xx / 无失败业务请求 | 见 §4 |

---

## 2. 问题清单

> 标签说明：【功能】= 功能 bug；【UX】= 体验/视觉建议；【数据】= 数据/内容问题；【A11y】= 可访问性。

### P1（阻断关键路径或泄漏内部实现）

#### P1-1【功能】知识图谱画布内图完全不可见（只剩点阵背景）
- **复现**：`/tina` → 右侧画布切到「知识图谱」（或直接 `/tina?canvas=graph`）→ 选「同步验证-新书.pdf」。
- **期望**：出现「主题→章→知识点」节点图，可点节点提问。
- **实际**：画布只剩虚线点阵背景，节点不可见；DOM 中 4 个 `g[role=button]` 节点存在（可盲点命中气泡），说明是布局问题而非数据问题。
- **测量证据**（CDP DOM）：
  - 画布宽 440px 时：SVG `407×150`，父容器 `407×580`；节点包围盒 y=415~575，SVG 可视底部 y=369 → **可见节点数 0**；
  - 放大到整页后：SVG `1000×150`，父容器 `1000×740`，仍 0 可见；
  - 拖宽画布到 760px：SVG `727×150`，仍 0 可见；
  - 同数据在独立页 `/study/graph` 正常（`logs/ux-47-study-graph-standalone.png`）。
- **根因（读码）**：`GraphCanvas.tsx` 的 `<svg className="h-full w-full">` 在 flex 子项中百分比高度无法解析，回落为 SVG 默认高度 150px；而 `fitToViewport` 用的是父容器实测高度（580/740），把节点中心画到了 150px 可视区之外。
- **证据截图**：`logs/ux-42-graph.png`、`logs/ux-44-graph-bubble.png`、`logs/ux-48-graph-canvas-scrolled.png`、`logs/ux-49-graph-fullpage.png`、`logs/ux-50-graph-fullpage-reset.png`、`logs/ux-51-graph-wide-canvas.png`
- **影响**：工作台内「知识图谱」tab 完全不可用；用户会以为资料没有目录/图谱生成失败。

#### P1-2【功能】Tina 回复泄漏内部情绪标记 `[NORMAL]` / `[THINK]`
- **复现**：
  1. `/tina` 发送「你好，用一句话介绍你自己」→ 回复气泡末行显示 `[NORMAL]`（`logs/ux-09-chat-reply.png`）；
  2. 知识图谱节点追问 → 回复中句中出现 `[THINK]`（`logs/ux-45-graph-ask.png`，左右两个气泡都有）。
- **期望**：UI 永不展示 `[NORMAL]/[THINK]/…` 等内部标记。
- **实际**：直接展示。后端会话记录原文也确认：
  - assistant content 以 `…验收学习情况。[NORMAL]` 结尾；
  - 图谱回复为 `我在知识库里**没检索到**…，[THINK] 能检索到的只有两份测试小文件。`
- **根因（读码）**：`features/dialogue/utils.ts stripMoodMarkup` 只用 `^\s*\[(NORMAL|THINK|…)\]` 匹配**行首**标记；本模型把标记放在行尾/句中时不生效。
- **证据**：`logs/ux-09-chat-reply.png`、`logs/ux-45-graph-ask.png`、`logs/ux-result-ux_s5_graph.json`（bubbleMarkers/pageMarkers = `["[THINK]"]`）
- **影响**：最显眼的"业余感"来源；图谱气泡与左侧消息同时中招。

#### P1-3【功能】知识图谱追问把资料名写成「这本书」，Tina 因此答"没检索到原文"
- **复现**：`/tina?canvas=graph` → 选「同步验证-新书.pdf」→ 点「第一章 行列式」节点 → 点「问问 Tina」。
- **期望**：发给 Tina 的上下文使用真实资料名《同步验证-新书.pdf》，回答能基于该资料。
- **实际**：
  - 左侧对话里用户消息为 **`【知识图谱】资料：《这本书》·节点「第一章 行列式」`**（截图可见）；
  - 后端会话记录同样为 `资料：《这本书》`（见下）；
  - Tina 回复：「我在知识库里没检索到「第一章 行列式」的原文…这本书的 5 道题其实都属于矩阵的秩…可能是上传时抽取失败了，需要你重传一下。」
  - 但同一份资料在伴读画布里能正常读到「第一章 行列式 / 一、行列式的定义…」正文（`logs/ux-36-docs-reader.png`）→ 用户被引导去"重传"，与事实矛盾。
- **后端记录**（`GET /api/v1/chat/history`）：
  ```
  user:      【知识图谱】资料：《这本书》· 节点「第一章 行列式」\n请讲讲《同步验证-新书.pdf》里「第一章 行列式」这一章的重点…
  assistant: 我在知识库里**没检索到**「第一章 行列式」的原文，[THINK] …
  ```
- **根因（读码）**：`GraphCanvas.tsx` 中 `askNode = useCallback(..., [docsAreDemo, onAskTina, onToast])` 的依赖数组漏了 `graphTitle`；回调闭包保留首帧（docs 未加载时）的 fallback 值「这本书」，之后选资料也不会更新。
- **证据截图**：`logs/ux-45-graph-ask.png`、`logs/ux-44-graph-bubble.png`
- **影响**：图谱提问（本功能的卖点）系统性拿到错误资料上下文，答案不可信。

#### P1-4【功能】通过输入框上传资料：提示上传成功，但资料在列表/详情里都找不到
- **复现**：
  1. `/tina` 输入框「上传资料」选择一个小 `.md`；
  2. Toast：「已上传《ux-review-….md》，后台解析中」；
  3. 打开资料画布/刷新列表/等待 10 分钟以上（中途 sync push 已执行）——资料列表仍是原来 8 本，没有新文件。
- **期望**：上传成功的资料出现在「资料/学习/图谱」的资料列表，并可打开、伴读。
- **实际（API 交叉验证）**：
  - `POST /api/v1/kb/upload` → `200 { message:"上传成功", document_id:"4e1c…", status:"completed" }`；
  - `GET /api/v1/kb/documents?limit=50` → 仍是 8 条 PDF，无任何 `.md`；
  - `GET /api/v1/kb/documents/4e1c…` → `404 {"detail":"Not Found"}`；
  - 两次独立上传（UI 一次 + 直接 API 一次）均复现。
- **根因线索（读码）**：`GET /api/v1/kb/documents` 读侧优先 `cloud_read.list_documents`（"列表以云端为准"），本地新入库文档在云端可见前不会出现在列表，且详情接口对新文档 404。
- **证据**：`logs/ux-08-upload-md.png`（成功 toast）、`logs/ux-34-docs-list.png`（8 本，无新文件）
- **影响**：工作台唯一的"上传资料"入口当前等于白传，直接影响"上传→学习/伴读/出题"闭环。

---

### P2（明显影响体验，不阻断）

#### P2-1【UX】放大整页 / 移动端画布背景半透明，底层页面文字"透"出来
- **复现**：刷题第 6 步勾选「不需要 Tina 辅导」→ 开始刷题；或 390×844 下打开任意画布。
- **期望**：专注模式下画布背景不透明，视线只落在题/资料上。
- **实际**：画布用 `bg-paper/85 + backdrop-blur`，底层欢迎语、快捷卡、输入框以"鬼影"透出；桌面全屏（`logs/ux-32-quiz-run-full.png`）尤其明显，移动端整屏都是幽灵文字（`logs/ux-59-mobile-canvas-learn.png`、`logs/ux-62-mobile-graph.png`）。
- **建议**：全屏/移动 overlay 时用不透明 `bg-paper`；或对底层内容加 `inert + opacity` 遮罩。

#### P2-2【UX】伴读正文原样显示 Markdown 标记
- **复现**：资料画布 →「同步验证-新书.pdf」→ 伴读资料。
- **实际**：正文直接显示 `## 第 1 页`、`## 第一章 行列式`、`**…**` 等源码（`logs/ux-36-docs-reader.png`）；段头「第 1 段 第 1 页」与正文首行「## 第 1 页」重复。
- **期望**：按 Markdown 渲染（与左侧消息一致），或后端存储时剥离标记。

#### P2-3【功能】时间显示统一早 8 小时
- **复现**：
  - 阅读器里刚保存的 tip，在「Tip 记录」中显示「8 小时前」（`logs/ux-39-docs-tip-saved.png`）；
  - 刚创建的刷题会话在「上次刷题」显示「12 月 7 日 17:38」，而本机时间已是 12 月 8 日 01:38（`logs/ux-24-quiz-landing.png`、`logs/ux-33-quiz-exit-restored.png`）。
- **证据**：API 返回 `created_at: "2026-12-07T17:39:00.115656"`（无时区后缀），本地 `GMT+0800`；前端按本地时间解析导致差 8 小时。
- **期望**：`刚刚 / 8 分钟前`；或统一按 UTC 解析后本地化显示。

#### P2-4【UX】资料画布列表卡标题区仅 ~84px，文件名被截断到无法区分且无悬浮提示
- **复现**：资料画布（默认 440px 宽）→「我的资料」。
- **实际**：两列卡片里标题 `clientWidth=84 / scrollWidth=124`（line-clamp-2 实际只显示 1 行），出现 `_health_prot`、`_cover_prob`、`_cover_pro` 等无法区分的前缀；卡片无 `title` 属性，只能点进详情看全名。
- **证据**：`logs/ux-34-docs-list.png`、DOM 测量见 `logs/ux-result-ux_s4_docs.json`
- **建议**：画布窄时改单列、或隐藏封面、或加 `title`/两行完整标题。

#### P2-5【数据】所有资料字数都是「字数未知 / 0 字」
- **复现**：资料列表、资料详情、图谱选资料卡片。
- **实际**：8 本资料 API `wordCount` 全部为 0（且均已 `status: completed`），界面显示「字数未知 · 题数待统计」「0 字 · 0 题」。
- **证据**：`logs/ux-34-docs-list.png`、`logs/ux-35-docs-detail.png`、`logs/ux-41-graph-picker.png`；API 见 §5。
- **建议**：修复字数统计，或在缺失时隐藏该字段（而不是满屏"未知"）。

#### P2-6【UX】移动端首次进入 `/tina` 被自动滚到底部，问候语被滚出视口
- **复现**：390×844 打开 `/tina`（新对话）。
- **实际**：截图从「今天想从哪儿开始？」开始，**「深夜好，王学长」和「Tina 工作台 · 新对话」不在首屏**；对话滚动容器 `scrollTop=97`（内容 694 / 视口 597）。桌面因内容不满一屏不出现。
- **证据**：`logs/ux-58-mobile-tina.png`
- **根因线索**：`DialogueFirstPage` 的"吸底" effect 在挂载时即执行 `scrollTo({top: scrollHeight})`。

#### P2-7【UX】知识图谱节点气泡不渲染 Markdown/公式，与左侧消息不一致
- **复现**：图谱节点追问后看右侧气泡。
- **实际**：气泡显示 `**非零子式的最高阶数**`、`$r(AB)\le \min\{r(A),r(B)\}$` 原文（`logs/ux-45-graph-ask.png` 右侧）；同一段回复在左侧对话气泡中已正常渲染（粗体/公式）。
- **期望**：两处渲染一致（气泡内也用 `MarkdownWithMath`）。

#### P2-8【UX】移动端"画布全屏"并非全屏
- **复现**：390×844 → 点「学习/资料」卡片打开画布。
- **实际**：画布 `aside` 计算样式 `position:fixed; z-index:50`，但实测 `rect={x:0,y:56,w:390,h:735}`（视口 390×844）：顶部 topbar 与底部 tabbar 都露在外面；且背景半透明（P2-1）。
- **证据**：`logs/ux-59-mobile-canvas-learn.png`、`logs/ux-61-mobile-canvas-docs.png`、`logs/ux-62-mobile-graph.png`；测量见 `logs/ux-result-ux_s7b_mobile.json`
- **建议**：对齐文案（"在工作区打开"）或真正做到 `inset:0` 并保留显式关闭入口。

#### P2-9【UX】内部上下文提示词展示给用户，并写入会话标题
- **复现**：知识图谱节点追问（同 P1-3）。
- **实际**：左侧用户消息以「【知识图谱】资料：《这本书》· 节点「第一章 行列式」」开头；后端 chat session 标题同样为「【知识图谱】资料：《这本书》· 节点…」，在旧聊天/历史列表里会直接看到。
- **期望**：上下文只作为模型输入（或 `hidden` 元数据），界面展示用户真正输入的问题。

---

### P3（细节/打磨/无障碍）

#### P3-1【数据/控制台】3 个资料缩略图 404，列表封面风格不一致
- 控制台与 Network 里出现 3 个 `GET /api/v1/kb/documents/{id}/thumbnail → 404`（Image），对应资料在学习画布中回退为文件图标，另一些资料显示 PDF 首页缩略图 → 同一列表封面风格混杂。
- 证据：控制台汇总见 `logs/ux-result-ux_s2_chat.json`；`logs/ux-21-learn-docs.png`（部分卡片图标化）。
- 建议：后端补缩略图或前端统一占位样式；404 不应进 console.error 噪音。

#### P3-2【UX】刷题向导文案/默认值不一致
- 「每题限时」未启用时：徽标「不限时」，但数字输入框显示「0 秒」；
- 第 4 步默认「10 题」、第 6 步配置摘要仍是「10 题」，实际资料只有 5 题，开始后变成「共 5 题」（缺少"实际可出题量"提示）。
- 证据：`logs/ux-30-quiz-wizard-step6.png`、`logs/ux-32-quiz-run-full.png`

#### P3-3【UX】侧栏宽度在 `/tina`（72px 折叠）与 `/home`（248px 展开）间跳变
- 同一次导航里从 Tina 点「首页」，侧栏突然展开，主内容区域整体位移，视觉上像"换了一套布局"。
- 证据：`logs/ux-01-root-tina.png` vs `logs/ux-02-home.png`

#### P3-4【A11y】刷题向导顶部进度条是可点击按钮，但点击高度仅 6px（`h-1.5`）
- 触屏/低精度指针很难点中；建议至少 24px 触控热区或改为不可点（仅展示）。
- 证据：`logs/ux-25-quiz-wizard-step1.png` 顶部 6 段细线；DOM `h:1.5`。

#### P3-5【UX】同一信息三种文案
- 「字数未知」（资料列表/详情）、「0 字」（图谱选资料）、「题数待统计」/「题数未知」/「还没有题目」并存；建议统一措辞与缺省占位。

#### P3-6【UX】阅读器段头与正文重复
- 「第 1 段 · 第 1 页」+ 正文首行「## 第 1 页」重复出现（与 P2-2 同源），阅读时观感冗余。

---

## 3. 最影响体验的 3 件事

1. **知识图谱画布是"隐形的"**（P1-1）：tab 能点开、数据也拉到了，但用户只看到一片点阵背景；这是新工作台主打的"多功能画布"里唯一一个完全不可用的模块。
2. **内部实现细节直接暴露 + 上下文串味**（P1-2 + P1-3 + P2-9）：`[NORMAL]`/`[THINK]` 在回复里可见，图谱提问还把上下文写成「资料：《这本书》」，导致 Tina 声称"没检索到原文、建议重传"——用户会同时对系统可靠性和 Tina 能力失去信任。
3. **"上传资料"成功但资料永远不出现**（P1-4）：toast 说成功、后端也返回 `上传成功`，但资料列表/详情都没有 → 用户无法开始学习/伴读/出题，且会反复重试。

> 补充：桌面"放大整页"和移动端画布的半透明底（P2-1）是观感最差的一条视觉问题，修复成本低（改为不透明背景/遮罩），建议与上面 3 条一起排期。

---

## 4. 控制台 / 网络汇总

- **uncaught JS 错误**：0（多个场景全程 `Runtime.exceptionThrown` 均无）。
- **console.error**：0（业务代码未主动打 error）。
- **浏览器 Log 级别 error**：仅资料缩略图 404（3 个 document id，见 P3-1）。
- **失败请求**：
  - `/api/v1/kb/documents/{id}/thumbnail` × 3 → 404（Image，已被 UI 回退兜底）；
  - 其余业务请求无 4xx/5xx、无 `loadingFailed`。
- **时间线**：`sync` 在 17:43:31 有正常 push；`zhixu.logged_in=true, revoked=false, gateway_ready=true`（排除网关/账号掉线导致的假故障）。

## 5. 关键 API 证据（便于开发复现）

```text
# P1-4 上传成功但不可见（页面内 fetch，带登录态）
POST /api/v1/kb/upload  → 200
{"message":"上传成功","document_id":"4e1c32c75f0445c3aa2635b6dabe3c84",
 "file_name":"ux-upload-probe-1796665407762.md","status":"completed"}
GET  /api/v1/kb/documents?limit=50 → 8 条（全部 PDF，无 .md）
GET  /api/v1/kb/documents/4e1c32c7… → 404 {"detail":"Not Found"}

# P1-2 情绪标记（chat history 原文）
assistant: "我是 Tina，你的学习助手。…验收学习情况。[NORMAL]"
assistant: "我在知识库里**没检索到**「第一章 行列式」的原文，[THINK] 能检索到的只有两份测试小文件。…"

# P1-3 上下文资料名（chat history 原文）
user: "【知识图谱】资料：《这本书》· 节点「第一章 行列式」\n请讲讲《同步验证-新书.pdf》里…"

# P2-3 时间（tip 刚创建，API 返回无时区 ISO；本机 GMT+0800）
{"created_at":"2026-12-07T17:39:00.115656","page_number":3,"note_type":"tip"}

# P2-5 字数（8 本资料均 wordCount=0，status=completed）
{"name":"_health_probe.pdf","wordCount":0,"status":"completed"}
```

## 6. 未覆盖 / 限制

- **学习画布「开始学习」→ 关卡大纲**：为避免触发学习计划生成（后台模型编排、轮询 90s），按任务约定只验证到"资料→目录→章节展开/大纲入口"；未点击「开始学习」。
- **伴读画布「问问 Tina」**：仅验证入口/输入框/快捷问题渲染，未真实发送（控制 LLM 调用次数；已用于 /tina 对话与图谱追问各 1 次）。
- **`[import:书名]]` 导入确认弹窗、`[[jump/highlight]]` 指令联动**：需要模型产出特定指令，未构造。
- **移动端软键盘挤压**：headless Chrome 无法唤起真实软键盘；已确认输入框在底栏上方、无遮挡、无横向溢出，但"键盘弹起时是否被顶起"未实测。
- **Android WebView 真机 / APK**：未覆盖（任务范围外）。
- 本次测试产生的数据：2 个对话会话、1 个刷题会话（同步验证-新书 5 题）、1 条新 tip（真实同步）、2 个不可见的 `.md` 上传记录、1 次图片上传；临时脚本均在 `logs/ux_*.js`，应用代码未改动。

## 7. 截图索引（`logs/`）

| 路径 | 说明 |
| --- | --- |
| `ux-01-root-tina.png` / `ux-02-home.png` | `/`→`/tina` 入口；`/home` 保留 |
| `ux-03-tina-default.png` / `ux-04-sidebar-expanded.png` / `ux-05-sidebar-collapsed.png` | 侧栏折叠/展开/图标栏 |
| `ux-06-tina-fresh.png` / `ux-10-conversation-reset.png` | 新对话欢迎态；重新进入重置 |
| `ux-07-card-0-学习.png` … `ux-07-card-3-更多.png` | 四张快捷卡打开的画布 |
| `ux-08-upload-md.png` | 资料上传成功 toast |
| `ux-09-chat-reply.png` | 真实回复 + `[NORMAL]` 泄漏（P1-2） |
| `ux-21-learn-docs.png` / `ux-22-learn-chapters.png` / `ux-23-learn-chapter-expanded.png` | 学习画布：资料→目录→章节展开 |
| `ux-24-quiz-landing.png` / `ux-25`…`ux-30-quiz-wizard-step*.png` | 刷题 Landing + 6 步向导 |
| `ux-31-quiz-wizard-noagent.png` / `ux-32-quiz-run-full.png` / `ux-33-quiz-exit-restored.png` | noAgent 全屏（半透明鬼影）、答题、退出还原 |
| `ux-34-docs-list.png` / `ux-35-docs-detail.png` | 资料列表（标题截断）、详情入口 |
| `ux-36-docs-reader.png` / `ux-37-docs-reader-segment3.png` | 伴读阅读器（裸 Markdown）、翻段 |
| `ux-38-docs-tip-composer.png` / `ux-39-docs-tip-saved.png` | 存 tip 输入/成功（时间早 8 小时） |
| `ux-40-docs-ask-typed.png` | 资料上下文提问入口 |
| `ux-41-graph-picker.png` / `ux-42-graph.png` / `ux-43-graph-zoomed.png` | 图谱选资料、缩放（图不可见） |
| `ux-44-graph-bubble.png` / `ux-45-graph-ask.png` / `ux-46-graph-after-ask.png` | 节点气泡、追问（《这本书》+ `[THINK]` + 裸公式） |
| `ux-47-study-graph-standalone.png` | `/study/graph` 独立页正常（对照） |
| `ux-48-graph-canvas-scrolled.png` / `ux-49-graph-fullpage.png` / `ux-50-graph-fullpage-reset.png` / `ux-51-graph-wide-canvas.png` | 画布内图谱布局复测（150px 高、节点全在可视区外） |
| `ux-58-mobile-tina.png` / `ux-59-mobile-canvas-learn.png` / `ux-60-mobile-after-close.png` | 390×844：首屏问候被滚走、画布 overlay、关闭恢复 |
| `ux-61-mobile-canvas-docs.png` / `ux-62-mobile-graph.png` / `ux-63-desktop-restored.png` | 移动端资料画布、图谱（空白）、视口还原 |
| `ux-64-image-attached.png` / `ux-65-image-removed.png` | 图片附件上传/移除 |

原始 DOM 测量与错误汇总：`logs/ux-result-ux_s1_routes.json`、`ux-result-ux_s2_chat.json`、`ux-result-ux_s3b_learn_quiz.json`、`ux-result-ux_s4_docs.json`、`ux-result-ux_s5_graph.json`、`ux-result-ux_s6_graph_layout.json`、`ux-result-ux_s7b_mobile.json`、`ux-result-ux_s8_image.json`。
