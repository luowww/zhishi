/**
 * 知识图谱布局（纯函数，零 DOM 依赖）。
 *
 * 图结构：`主题(根) → 章 → 知识点` 的左→右三层树。
 * 布局按「每章的子树高度」垂直排布，再让根节点居中；同列的节点不会重叠，
 * 不同列之间用固定列间距分开，因此「节点不重叠」可以由布局本身保证。
 *
 * 画布侧只负责：滚轮缩放、拖拽平移、把世界坐标换算成屏幕坐标。
 */

export type GraphNodeKind = "root" | "chapter" | "point"

export interface GraphNode {
  id: string
  kind: GraphNodeKind
  /** 截断后的展示文本（SVG 单行） */
  label: string
  /** 完整文本（气泡标题 / 原生 title） */
  fullText: string
  /** 左上角世界坐标 */
  x: number
  y: number
  w: number
  h: number
  chapterIndex?: number
  chapterId?: string
  pointIndex?: number
  learned?: boolean
}

export interface GraphEdge {
  id: string
  from: string
  to: string
  kind: "root-chapter" | "chapter-point"
  /** 起点：父节点右边缘中点 */
  x1: number
  y1: number
  /** 终点：子节点左边缘中点 */
  x2: number
  y2: number
}

export interface GraphBounds {
  minX: number
  minY: number
  maxX: number
  maxY: number
  width: number
  height: number
}

export interface GraphLayout {
  nodes: GraphNode[]
  edges: GraphEdge[]
  bounds: GraphBounds
}

export interface GraphChapterInput {
  id: string
  title: string
  keyPoints: string[]
  learned?: boolean
}

export interface GraphBuildInput {
  title: string
  chapters: GraphChapterInput[]
}

export interface ViewTransform {
  /** 世界坐标 → 屏幕坐标：screen = world * scale + { x, y } */
  x: number
  y: number
  scale: number
}

export interface Viewport {
  width: number
  height: number
}

export interface FitOptions {
  padding?: number
  topInset?: number
  bottomInset?: number
  minScale?: number
  maxScale?: number
}

/** 节点尺寸（与 SVG 里画出来的卡片保持一致） */
export const NODE_SIZE = {
  root: { w: 148, h: 56 },
  chapter: { w: 188, h: 44 },
  point: { w: 196, h: 34 },
} as const

const COL_GAP = 76
const ROW_GAP = 10
const CHAPTER_GAP = 24
const MIN_SCALE = 0.2
const MAX_SCALE = 2.6
const FIT_MAX_SCALE = 1.1

const ROOT_PAD = 18
const CHAPTER_PAD_LEFT = 32
const CHAPTER_PAD_RIGHT = 14
const POINT_PAD_LEFT = 20
const POINT_PAD_RIGHT = 14

const ROOT_FONT = 13.5
const CHAPTER_FONT = 12.5
const POINT_FONT = 12

function isWideChar(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6)
  )
}

/** 粗估单行文本宽度（CJK 按 1em，拉丁按 0.56em），只用于截断，不追求精确。 */
export function estimateTextWidth(text: string, fontSize: number): number {
  let width = 0
  for (const ch of text) width += isWideChar(ch) ? fontSize : fontSize * 0.56
  return width
}

/** 按可用宽度截断，超出时追加省略号。 */
export function truncateToWidth(text: string, maxWidth: number, fontSize: number): string {
  const clean = (text ?? "").trim()
  if (!clean) return ""
  if (estimateTextWidth(clean, fontSize) <= maxWidth) return clean
  const ellipsis = "…"
  let out = ""
  for (const ch of clean) {
    if (estimateTextWidth(`${out}${ch}${ellipsis}`, fontSize) > maxWidth) break
    out += ch
  }
  if (!out) return `${clean.slice(0, 1)}${ellipsis}`
  return `${out}${ellipsis}`
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function sanitizeLabel(text: string, fallback: string): string {
  const t = (text ?? "").trim()
  return t || fallback
}

/**
 * 由「书名 + 章节/知识点」生成整张图的节点、边与包围盒。
 * 纯函数：相同输入永远得到相同布局（便于测试与复位视图）。
 */
export function buildGraphLayout(input: GraphBuildInput): GraphLayout {
  const title = sanitizeLabel(input.title, "知识图谱")
  const chapters = input.chapters ?? []

  const nodes: GraphNode[] = []
  const edges: GraphEdge[] = []

  // 第一遍：每章子树的高度（章节点与知识点块垂直居中对齐）
  interface Placement {
    chapter: GraphChapterInput
    chapterIndex: number
    points: string[]
    top: number
    spanH: number
    chapterY: number
  }
  const placements: Placement[] = []
  let cursorY = 0
  for (let i = 0; i < chapters.length; i++) {
    const chapter = chapters[i]
    const points = (chapter.keyPoints ?? []).map((p) => (p ?? "").trim()).filter(Boolean)
    const rows = Math.max(1, points.length)
    const pointsH = points.length > 0 ? rows * NODE_SIZE.point.h + (rows - 1) * ROW_GAP : 0
    const spanH = Math.max(NODE_SIZE.chapter.h, pointsH)
    placements.push({
      chapter,
      chapterIndex: i,
      points,
      top: cursorY,
      spanH,
      chapterY: cursorY + spanH / 2 - NODE_SIZE.chapter.h / 2,
    })
    cursorY += spanH + CHAPTER_GAP
  }

  const contentH = Math.max(
    NODE_SIZE.chapter.h,
    placements.length > 0 ? cursorY - CHAPTER_GAP : NODE_SIZE.chapter.h,
  )

  // 根节点：垂直居中，x 恒为 0（世界坐标原点）
  const rootNode: GraphNode = {
    id: "root",
    kind: "root",
    label:
      truncateToWidth(title, NODE_SIZE.root.w - ROOT_PAD * 2, ROOT_FONT) || "主题",
    fullText: title,
    x: 0,
    y: contentH / 2 - NODE_SIZE.root.h / 2,
    w: NODE_SIZE.root.w,
    h: NODE_SIZE.root.h,
  }
  nodes.push(rootNode)

  const chapterX = NODE_SIZE.root.w + COL_GAP
  const pointX = chapterX + NODE_SIZE.chapter.w + COL_GAP

  for (const placement of placements) {
    const { chapter, chapterIndex, points } = placement
    const chapterLabel = sanitizeLabel(chapter.title, `第 ${chapterIndex + 1} 章`)
    const chapterNode: GraphNode = {
      id: `ch:${chapterIndex}`,
      kind: "chapter",
      label:
        truncateToWidth(
          chapterLabel,
          NODE_SIZE.chapter.w - CHAPTER_PAD_LEFT - CHAPTER_PAD_RIGHT,
          CHAPTER_FONT,
        ) || `第 ${chapterIndex + 1} 章`,
      fullText: chapterLabel,
      x: chapterX,
      y: placement.chapterY,
      w: NODE_SIZE.chapter.w,
      h: NODE_SIZE.chapter.h,
      chapterIndex,
      chapterId: chapter.id || `ch-${chapterIndex}`,
      learned: chapter.learned === true,
    }
    nodes.push(chapterNode)
    edges.push({
      id: `edge:root->${chapterNode.id}`,
      from: rootNode.id,
      to: chapterNode.id,
      kind: "root-chapter",
      x1: rootNode.x + rootNode.w,
      y1: rootNode.y + rootNode.h / 2,
      x2: chapterNode.x,
      y2: chapterNode.y + chapterNode.h / 2,
    })

    if (points.length === 0) continue

    const pointsBlockH =
      points.length * NODE_SIZE.point.h + (points.length - 1) * ROW_GAP
    const pointsTop = placement.top + (placement.spanH - pointsBlockH) / 2
    for (let pi = 0; pi < points.length; pi++) {
      const pointText = points[pi]
      const pointNode: GraphNode = {
        id: `pt:${chapterIndex}:${pi}`,
        kind: "point",
        label:
          truncateToWidth(
            pointText,
            NODE_SIZE.point.w - POINT_PAD_LEFT - POINT_PAD_RIGHT,
            POINT_FONT,
          ) || pointText,
        fullText: pointText,
        x: pointX,
        y: pointsTop + pi * (NODE_SIZE.point.h + ROW_GAP),
        w: NODE_SIZE.point.w,
        h: NODE_SIZE.point.h,
        chapterIndex,
        chapterId: chapterNode.id,
        pointIndex: pi,
      }
      nodes.push(pointNode)
      edges.push({
        id: `edge:${chapterNode.id}->${pointNode.id}`,
        from: chapterNode.id,
        to: pointNode.id,
        kind: "chapter-point",
        x1: chapterNode.x + chapterNode.w,
        y1: chapterNode.y + chapterNode.h / 2,
        x2: pointNode.x,
        y2: pointNode.y + pointNode.h / 2,
      })
    }
  }

  const bounds = computeBounds(nodes)
  return { nodes, edges, bounds }
}

/** 节点包围盒（不含两侧留白，留白交给 fitToViewport） */
export function computeBounds(nodes: GraphNode[]): GraphBounds {
  if (nodes.length === 0) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 }
  }
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const node of nodes) {
    minX = Math.min(minX, node.x)
    minY = Math.min(minY, node.y)
    maxX = Math.max(maxX, node.x + node.w)
    maxY = Math.max(maxY, node.y + node.h)
  }
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY),
  }
}

function getFitScale(bounds: GraphBounds, viewport: Viewport, options: FitOptions): number {
  const padding = Math.max(0, options.padding ?? 28)
  const topInset = Math.max(0, options.topInset ?? 0)
  const bottomInset = Math.max(0, options.bottomInset ?? 0)
  const minScale = options.minScale ?? MIN_SCALE
  const maxScale = options.maxScale ?? FIT_MAX_SCALE
  const availW = Math.max(1, viewport.width - padding * 2)
  const availH = Math.max(1, viewport.height - topInset - bottomInset - padding * 2)
  const width = Math.max(1, bounds.width)
  const height = Math.max(1, bounds.height)
  return clamp(Math.min(availW / width, availH / height), minScale, maxScale)
}

/**
 * 计算「整张图刚好放进视口并居中」的变换。
 * topInset/bottomInset 用来避开工具栏、图例等浮层。
 */
export function fitToViewport(
  bounds: GraphBounds,
  viewport: Viewport,
  options: FitOptions = {},
): ViewTransform {
  const padding = Math.max(0, options.padding ?? 28)
  const topInset = Math.max(0, options.topInset ?? 0)
  const bottomInset = Math.max(0, options.bottomInset ?? 0)
  const scale = getFitScale(bounds, viewport, options)
  const x = (viewport.width - bounds.width * scale) / 2 - bounds.minX * scale
  const y =
    topInset -
    bounds.minY * scale +
    (viewport.height - topInset - bottomInset - padding - bounds.height * scale) / 2
  return { x, y, scale }
}

/**
 * 以屏幕点 (px, py) 为锚点缩放：锚点下的世界坐标保持不动。
 * 滚轮和放大/缩小按钮共用。
 */
export function zoomAt(
  view: ViewTransform,
  factor: number,
  px: number,
  py: number,
  minScale = MIN_SCALE,
  maxScale = MAX_SCALE,
): ViewTransform {
  if (!Number.isFinite(factor) || factor <= 0) return view
  const nextScale = clamp(view.scale * factor, minScale, maxScale)
  if (!Number.isFinite(nextScale) || nextScale === view.scale) return view
  const ratio = nextScale / view.scale
  return {
    scale: nextScale,
    x: px - (px - view.x) * ratio,
    y: py - (py - view.y) * ratio,
  }
}

/** 世界坐标 → 屏幕坐标（画布气泡定位用） */
export function worldToScreen(
  point: { x: number; y: number },
  view: ViewTransform,
): { x: number; y: number } {
  return { x: point.x * view.scale + view.x, y: point.y * view.scale + view.y }
}
