/**
 * Tina 工作台（对话优先）画布契约。
 *
 * 设计目标：壳层只管「对话 + 画布容器 + 输入框」，每个 mode 的画布独立成组件，
 * 通过 `onAskTina` 把「帮我讲/查/出题」等动作回传给壳层（追加到对话里），
 * 通过 `onMaximize` 控制画布是否铺满整个 Tina 页面。
 */

export type CanvasMode = "learn" | "quiz" | "docs" | "graph" | "more"

/** 资料轻量模型（壳层一次拉取，各画布共用） */
export type DocLite = {
  id: string
  name: string
  type?: string
  status?: string
  zone?: string
  materialKind?: string
  materialKindTitle?: string
  questionCount?: number
  wordCount?: number
  updatedAt?: string
  /** 是否为扫描件 PDF（需要 OCR 转成可检索文本） */
  isScannedPdf?: boolean
  /** processing / completed 等 OCR 状态 */
  ocrStatus?: string
  parseReason?: string
}

/** 章节 / 目录（来自 /kb/documents/{id}/learning-path） */
export type DocChapter = {
  id: string
  title: string
  order: number
  keyPoints: string[]
}

/** 画布向 Tina 发消息（壳层负责追加消息、调 chatApi、处理回复） */
export type AskTina = (text: string, opts?: { silent?: boolean }) => void

/** 当前阅读上下文（左侧 Tina 提问时带上，用于搜关键词/高亮/跳页） */
export type ReadingContext = {
  docId?: string
  docName: string
  page: number
  total: number
  text: string
}

/** 画布通用 props */
export type CanvasCommonProps = {
  docs: DocLite[]
  docsAreDemo: boolean
  onAskTina: AskTina
  /** 画布放大到整个 Tina 页面 / 还原 */
  full: boolean
  onMaximize: (full: boolean) => void
  onToast: (message: string, kind?: "info" | "success" | "error") => void
  /** 画布内跳去别的 mode（例如学习 → 刷题） */
  onOpenMode?: (mode: CanvasMode) => void
  /** 待预览的本地文件（上传资料先预览，确认后才入库） */
  previewFile?: File | null
  /** 预览结束（导入/关闭）后通知壳层清掉 pending file */
  onPreviewConsumed?: () => void
  /** 阅读页变化：壳层用它把上下文带进左侧 Tina 提问 */
  onReadingContext?: (context: ReadingContext | null) => void
  /** 资料导入成功：壳层刷新资料列表 */
  onDocsChanged?: () => void
  /** 资料画布当前子视图（list/detail/reader/preview），画布容器据此在阅读时收起高标题头 */
  onSubviewChange?: (view: string) => void
}

/** 壳层 → 伴读画布的控制指令（Tina 回复里解析出来） */
export type ReaderCommand =
  | { type: "jump"; index: number }
  | { type: "highlight"; word: string }
  | { type: "import"; name?: string }

/** 画布可选暴露的 imperative handle（壳层用于执行 Tina 指令） */
export type DocsCanvasHandle = {
  jumpTo: (index: number) => void
  highlight: (word: string) => void
}
