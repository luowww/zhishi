# Tina 工作台（对话优先 + 多功能画布）

> 状态：已实现并完成本机浏览器实测（桌面 + 390×844 移动视口），待 APK 打包验证。
> 入口：`/tina`（应用默认入口；首页仍保留在 `/home`）。

## 1. 产品形态

```
┌──────────────────────────────────────────────┬──────────────┐
│  Tina 工作台 · 新对话                          │              │
│  「深夜好，王学长」                            │  多功能画布   │
│  [学习] [刷题]                                 │  （可拖宽、   │
│  [资料] [更多]                                 │   放大整页）  │
│  对话消息区（只追加，不清空）                   │              │
│  ┌────────────────────────────────────────┐   │              │
│  │ 输入框：图片 / 资料上传 + 发送           │   │              │
│  └────────────────────────────────────────┘   │              │
└──────────────────────────────────────────────┴──────────────┘
```

- `/` 默认 302/SPA 跳 `/tina`，每次进入都是**新对话**（不恢复历史会话）。
- `/home` 保留原首页；侧栏「首页」指 `/home`，「Tina」指 `/tina`。
- 左侧导航默认折叠为图标栏（`/tina` 首帧即折叠，避免闪动），可点开切换。
- 画布宽度可拖拽并持久化，右上角可「放大到整页」/「收起」；`?canvas=learn|quiz|docs|graph|more` 可深链。

## 2. 快捷卡片与对话

- 问候按时间变化（早上好/下午好…），卡片 2×2：学习 / 刷题 / 资料 / 更多；卡片有图标、标题、说明、hover 过渡。
- 对话通过 `chatApi.send`，首条新会话、之后续同一 `session_id`；消息只追加，工具/失败提示不覆盖历史；展示层剥离 `[NORMAL]` 等情绪标记。
- 输入框：
  - 图片：`uploadsApi.uploadImage`，附件随消息发送、消息内可点开大图；
  - 资料：`kbApi.upload` 真上传，显示「已上传《x》，后台解析中」，成功后刷新资料列表；解析完成的资料由「资料类型流水线」在后台识别/处理。

## 3. 学习画布（`canvas/LearnCanvas.tsx`）

- 资料卡片按最近学习排序；点资料 → 目录（`kbApi.getLearningPath`）。
- 章节展开 → 「开始学习」→ `studyPlanApi.create/get` 生成关卡大纲（轮询，失败/超时降级章节 keyPoints）。
- 点关卡 → 把「教我这一关：<title>（资料《name》第N章）」发给 Tina；画布保持大纲并高亮当前关。
- 「我记住了，测我」→ `quizApi.createSession` 抽该章题，逐题作答；**全部答对才标记通过**，通过进度存 localStorage。
- 已知限制：多选题/自定义 HTML 题暂不做内嵌测试；进度只在本机；章节缺 id 时退化为全书抽题。

## 4. 刷题画布（`canvas/QuizCanvas.tsx`）

- Landing：刷题首页 + 「上次刷题」+ 最近刷题（`listActiveSessions/listSessionHistory`），可继续未完成会话。
- 6 步向导（不弹窗，同画布逐步引导）：选资料（可多选）→ 作答方式（两张卡片：即时作答 / 统一结算）→ 题型多选 → 题量 → 难度排序（低→高 / 乱序 / 高→低）→ 额外选项（不需要 Tina 辅导、每题限时）。
- 「开始刷题」：逐本拉题 → 合并/过滤/抽样 → `question_ids` 建会话（多本混刷）；即时/统一结算走现有 `submitAnswer`/`gradeAll`；`setProgress` 持久化游标。
- 「不需要 Tina 辅导」勾选后画布 `onMaximize(true)` 铺满整页，退出自动还原；限时在本地倒计时，到点尝试自动提交。
- 选项与上次会话 id 存 localStorage；会话本体在后端。

## 5. 资料 / 伴读画布（`canvas/DocsCanvas.tsx`）

- 列表卡片（封面/字数/状态/题数）→ 资料详情：学习进度（studyPlanApi）、刷题情况（sessionHistory）、伴读 / 错题本 / 题库。
- 伴读阅读器：`kbApi.getDocumentSegments` 分段阅读、翻段/键盘、进度条；划选或按钮「存 tip」→ **`notesApi.saveTip` 真实同步笔记**（失败/演示资料才落 localStorage 并标注未同步）。
- 「问问 Tina」把「资料名 + 第 N 段 + 正文摘要（+ 选中文本）」作为上下文发给 Tina；Tina 回复里可带 `[[jump:N]]` / `[[highlight:词]]` / `[[import:书名]]`，壳层解析后调用阅读器 ref 跳段/高亮；import 显示确认弹窗（后端暂无「按书名导入」接口，确认后提示并打开资料画布）。
- 已知限制：阅读器用解析分段而非原 PDF 渲染；tip 无删除/编辑；`[[import]]` 尚未接真实导入。

## 6. 知识图谱

- 侧栏「学习」组新增「知识图谱」→ `/study/graph`（独立页），Tina 工作台画布内也有「知识图谱」tab。
- 选择资料 → `kbApi.getLearningPath` 生成「主题 → 章 → 知识点」图；纯 SVG 实现，支持滚轮缩放、拖拽平移、复位/放大/缩小、放大整页。
- 点节点 → 气泡：Tina 回复线程 + 输入框追问；提问带「资料 + 节点」上下文，回复剥离情绪标记。

## 7. 复用与新增

- 复用：`MarkdownWithMath`、`QuizBookCard`、`QuizQuestionInput`、`StudyPlanLevelCard`、`EmptyState`、`Button`、`kbApi/quizApi/studyPlanApi/notesApi/chatApi/uploadsApi`、现有 `AppShell/Sidebar`。
- 新增（前端）：`features/dialogue/*`（壳层/Composer/QuickCards/画布容器/指令解析/聊天与资料 hooks）、`features/dialogue/canvas/{Learn,Quiz,Docs,Graph}Canvas.tsx`、`features/study/StudyGraphPage.tsx`。
- 新增（后端，见对应文档）：M1 player（`components/player/`）、英语卷子资料流水线（`english/exam_paper.py`）、E3 外部插件进程隔离（`plugins/sandbox/`）。

## 8. 验证

- `npx tsc -b` 通过；`npx vitest run` 51 files / 482 tests 全过（含画布组件、指令解析、图谱布局等新增测试）；`npx vite build` 通过。
- 本机浏览器实测（1600×1000 桌面 + 390×844 移动视口）：
  - `/tina` 问候/四卡/对话/输入框正常；聊天真实回复（情绪标记已剥离）；
  - 学习：资料按最近排序、目录展开、章节展开正常；
  - 刷题：Landing → 6 步向导 → 用真实资料建会话 → 第 1 题作答界面正常；
  - 资料：列表 → 详情 → 伴读分段阅读 → 存 tip（真实同步，Tip 记录 1）；
  - 知识图谱：选资料渲染图、缩放/平移、节点气泡问 Tina 正常；
  - 图片/资料上传按钮真实可用（md 上传成功并提示后台解析）；
  - 移动视口下卡片 2×2、底栏 tab、画布全屏 overlay 正常。
- 已知未在本机验证：Android WebView 真机（APK 出包后验证）、PDF 原版渲染、跨设备同步的用户体验。

## 9. 同步

- 对话：聊天会话持久化在后端（`chat_sessions/messages` + 云同步）。
- 刷题：会话/答案/游标在后端；画布只缓存 session_id 与向导选项。
- 伴读 tip：`notesApi` 用户笔记，跟随现有云同步。
- 学习可通过：`studyPlanApi` 后端计划；通过标记暂存本机 localStorage（后续可回写）。
- 资料/章节：后端知识库；知识图谱实时由 learning-path 生成，无独立状态。


## 10. 后续修正（2026-12-08）

- **上传资料流程**：输入框/资料画布选文件后不再直接入库；先在右侧画布本地预览（PDF 用 PdfReader 按页、Markdown 按标题分页、Word 文本分页、图片直接显示），弹窗询问「要把这本书加入资料库吗？」。选「先读一读」可以只预览；点「加入资料库」才真正上传/后台解析，成功后再刷新书架。
- **阅读页**：改为一页一页翻页（上一页/下一页、页码），复用旧 PdfReader；去掉阅读页里的「问问 Tina」「Tip 记录」面板——左侧 Tina 就是唯一的对话入口。
- **左侧 Tina 带阅读上下文**：阅读页把当前资料/页码/正文交给壳层，用户从底部输入框提问会自动带《资料》第 N 页正文；回复里的 [[jump:页码]] / [[highlight:关键词]] 由壳层执行跳页/高亮。
- **刷题画布**：删除自研向导，直接内嵌旧刷题页 /quiz（AppShell 在 iframe 内自动隐藏全局侧栏/顶栏），书库、选范围、作答、结算全部复用老实现。
- **教学模式与内联 HTML**：9 种教学模式写入 Tina 系统提示词；删除 show_plot/show_canvas 工具，所有可视化/交互/动态内容用 `html 内联 iframe 渲染。
