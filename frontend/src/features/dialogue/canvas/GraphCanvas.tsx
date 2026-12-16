import { Link } from "react-router-dom"
import { Button } from "@/components/ui/button"
﻿/**
 * 知识图谱画布（Tina 工作台 · graph mode）。
 *
 * 数据来源
 *   - 资料列表：壳层传入的 `props.docs`（缺省/演示时 `props.docsAreDemo === true`）。
 *   - 真实图谱：`kbApi.getLearningPath(docId)` → `chapters[].key_points`，
 *     归一化后由 `graph/layout.ts` 的纯函数布局成「主题 → 章 → 知识点」三层图。
 *   - 演示图谱：`docsAreDemo` 时直接用本地示例（demo id 没有后端数据），不请求接口。
 *
 * 交互
 *   - 滚轮缩放（以光标为锚点）、拖拽平移、复位/放大/缩小、放大到整页（props.onMaximize）。
 *   - 点节点弹出 HTML 气泡（可滚动）：展示追问线程 + 「问问 Tina」按钮 + 追问输入框；
 *     Enter 发送，可连续追问。节点 hover 高亮，SVG 全部用 CSS transition。
 *
 * Tina 协议（与壳层联调）
 *   - 每次提问都会调用 `props.onAskTina(question)`：壳层负责把「问题 + Tina 回复」追加到对话区。
 *   - 契约里 AskTina 返回 `void`，拿不到回复文本；因此运行时先看壳层是否返回了 Promise<string>
 *     （有的壳层会顺手 return 回复）——有就直接复用给气泡；
 *     没有就内部再调一次 `chatApi.send({ content, stream: false })`，只用于气泡展示。
 *     注意：真实模式下气泡与对话区的回答是两次独立请求，措辞可能不同；演示模式下不额外请求，
 *     气泡提示「回复见上方对话区」。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { stripMoodMarkup } from "../utils"
import type { JSX, PointerEvent as ReactPointerEvent, ReactNode } from "react"
import {
  AlertCircle,
  Library,
  Loader2,
  Network,
  RotateCcw,
  Sparkles,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react"

import { chatApi, kbApi } from "@/lib/api"
import { cn } from "@/lib/utils"
import { MarkdownWithMath } from "@/components/blocks/MarkdownWithMath"

import {
  buildGraphLayout,
  computeBounds,
  fitToViewport,
  worldToScreen,
  zoomAt,
  type GraphChapterInput,
  type GraphEdge,
  type GraphLayout,
  type GraphNode,
  type ViewTransform,
  type Viewport,
} from "./graph/layout"
import type { CanvasCommonProps, DocLite } from "./types"

export type GraphCanvasProps = Omit<CanvasCommonProps, "onAskTina" | "full" | "onMaximize"> & {
  onAskTina?: CanvasCommonProps["onAskTina"]
  full?: boolean
  onMaximize?: CanvasCommonProps["onMaximize"]
  /** 壳层可直接指定初始资料（例如从资料卡跳到图谱） */
  initialDocId?: string
  onAskAboutNode?: (context: { documentName: string; nodeTitle: string; prompt: string }) => void
  /** 独立页面：高度填满父容器，而不是固定 720px */
  fill?: boolean
}

type GraphData = { title: string; chapters: GraphChapterInput[] }

type AskMsg = {
  id: string
  role: "user" | "tina"
  text: string
  pending?: boolean
  error?: boolean
}

type Threads = Record<string, AskMsg[]>

type DragState = {
  pointerId: number
  startX: number
  startY: number
  baseX: number
  baseY: number
  moved: boolean
}

const MIN_SCALE = 0.2
const MAX_SCALE = 2.6
const ASK_TIMEOUT_MS = 25_000
const FONT_FAMILY = "Outfit, 'PingFang SC', 'Microsoft YaHei', 'Noto Sans SC', sans-serif"
const DOT_PATTERN_ID = "kg-canvas-dots"

function newId(): string {
  return Math.random().toString(36).slice(2, 10)
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function errText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.length > 140 ? `${message.slice(0, 140)}…` : message
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  )
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("等待回复超时")), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function extractReply(response: unknown): string {
  if (!response || typeof response !== "object") return ""
  const record = response as Record<string, unknown>
  const nested =
    record.data && typeof record.data === "object"
      ? (record.data as Record<string, unknown>)
      : null
  const candidates = [
    record.content,
    record.message,
    record.reply,
    record.answer,
    nested?.content,
    nested?.message,
    nested?.reply,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim()
  }
  return ""
}

/** 章节数据归一化：兼容 snake_case（后端）与 camelCase（本地）、keyPoint 对象。 */
function normalizeChapters(raw: unknown): GraphChapterInput[] {
  const source = raw as { chapters?: unknown } | null
  const list = Array.isArray(source?.chapters) ? source?.chapters ?? [] : []
  const chapters: GraphChapterInput[] = []

  list.forEach((item, index) => {
    const chapter = (item ?? {}) as {
      id?: unknown
      title?: unknown
      key_points?: unknown
      keyPoints?: unknown
      learned?: unknown
    }
    const rawPoints = Array.isArray(chapter.key_points)
      ? chapter.key_points
      : Array.isArray(chapter.keyPoints)
        ? chapter.keyPoints
        : []
    const keyPoints = rawPoints
      .map((point) => {
        if (typeof point === "string") return point.trim()
        if (!point || typeof point !== "object") return ""
        const record = point as { text?: unknown; title?: unknown; name?: unknown }
        const text = [record.text, record.title, record.name].find(
          (value): value is string => typeof value === "string" && value.trim().length > 0,
        )
        return text ? text.trim() : ""
      })
      .filter((point) => point.length > 0)

    const title =
      typeof chapter.title === "string" && chapter.title.trim()
        ? chapter.title.trim()
        : `第 ${index + 1} 章`
    chapters.push({
      id: typeof chapter.id === "string" && chapter.id ? chapter.id : `ch-${index}`,
      title,
      keyPoints,
      learned: chapter.learned === true,
    })
  })

  return chapters
}

const DEMO_GRAPHS: Record<string, GraphChapterInput[]> = {
  "demo-flutter": [
    {
      id: "flutter-widget",
      title: "Widget 与界面",
      keyPoints: ["StatelessWidget", "StatefulWidget", "BuildContext", "Widget 树"],
    },
    { id: "flutter-layout", title: "布局与约束", keyPoints: ["Row / Column", "Stack", "Flex 约束", "自定义布局"] },
    { id: "flutter-state", title: "状态管理", keyPoints: ["setState", "InheritedWidget", "Provider 概览"] },
    { id: "flutter-render", title: "渲染与性能", keyPoints: ["Element 树", "RenderObject", "热重载", "重建优化"] },
  ],
  "demo-lsc": [
    {
      id: "lsc-memory",
      title: "记忆与遗忘",
      keyPoints: ["间隔重复", "提取练习", "遗忘曲线", "主动回忆"],
    },
    { id: "lsc-load", title: "认知负荷", keyPoints: ["内在负荷", "外在负荷", "相关负荷"] },
    { id: "lsc-motivation", title: "学习动机", keyPoints: ["自我决定理论", "成长型思维", "心流"] },
    { id: "lsc-transfer", title: "迁移与练习", keyPoints: ["近迁移", "远迁移", "刻意练习"] },
  ],
  "demo-ds": [
    { id: "ds-linear", title: "线性结构", keyPoints: ["数组", "链表", "栈与队列", "复杂度分析"] },
    { id: "ds-tree", title: "树结构", keyPoints: ["二叉搜索树", "堆", "平衡树", "遍历方式"] },
    { id: "ds-graph", title: "图", keyPoints: ["BFS", "DFS", "最短路", "拓扑排序"] },
    { id: "ds-algorithm", title: "算法思想", keyPoints: ["分治", "贪心", "动态规划", "回溯"] },
  ],
}

/** 演示文档没有后端目录，给一份稳定的示例图谱，保证空/演示态也能看到完整交互。 */
function demoChapters(docId: string, docName: string): GraphChapterInput[] {
  const known = DEMO_GRAPHS[docId]
  if (known) return known
  return [
    {
      id: "demo-ch-1",
      title: `${docName} · 基础`,
      keyPoints: ["核心概念", "关键术语", "整体框架"],
    },
    { id: "demo-ch-2", title: `${docName} · 重点`, keyPoints: ["重点一", "重点二", "典型例子"] },
    { id: "demo-ch-3", title: `${docName} · 应用`, keyPoints: ["实践方法", "常见误区", "复习清单"] },
  ]
}

function tinaCardLines(messages: AskMsg[]): string[] {
  const latest = [...messages]
    .reverse()
    .find((message) => message.role === "tina" && !message.pending && message.text)
  const pending = messages.some((message) => message.pending)
  const raw = latest?.text || (pending ? "Tina 正在想…" : "（暂无回复）")
  const clean = stripMoodMarkup(raw).replace(/[*_`#>]/g, "").replace(/\s+/g, " ").trim()
  return wrapSvgText(clean, 18, 4)
}

function tinaCardHeight(messages: AskMsg[]): number {
  return 26 + tinaCardLines(messages).length * 14 + 8
}

function wrapSvgText(text: string, charsPerLine: number, maxLines: number): string[] {
  const source = text.replace(/\s+/g, " ").trim()
  if (!source) return ["（暂无回复）"]
  const lines: string[] = []
  for (let i = 0; i < source.length && lines.length < maxLines; i += charsPerLine) {
    lines.push(source.slice(i, i + charsPerLine))
  }
  if (source.length > charsPerLine * maxLines) {
    lines[maxLines - 1] = `${lines[maxLines - 1].slice(0, Math.max(1, charsPerLine - 1))}…`
  }
  return lines
}

function nodeKindLabel(kind: GraphNode["kind"]): string {
  if (kind === "root") return "主题"
  if (kind === "chapter") return "章节"
  return "知识点"
}

function nodeFontSize(kind: GraphNode["kind"]): number {
  if (kind === "root") return 13.5
  if (kind === "chapter") return 12.5
  return 12
}

function defaultQuestionFor(node: GraphNode, bookTitle: string): string {
  if (node.kind === "root") {
    return `用三句话介绍《${bookTitle}》的主要内容，并给我一个建议的学习顺序。`
  }
  if (node.kind === "chapter") {
    return `请讲讲《${bookTitle}》里「${node.fullText}」这一章的重点，用通俗的话说。`
  }
  return `请讲讲《${bookTitle}》里的「${node.fullText}」这个知识点，结合上下文给我一个易懂的例子。`
}

/**
 * 调用 Tina 并尽量拿到一段可展示在气泡里的回复。
 * 返回 `error: true` 表示这次没拿到回复（但问题已通过 onAskTina 发到对话区）。
 */
async function requestTinaReply(
  onAskTina: CanvasCommonProps["onAskTina"],
  question: string,
  allowChatFetch: boolean,
): Promise<{ text: string; error: boolean }> {
  // 1) 契约：AskTina 返回 void，壳层负责把问答写进对话区。
  //    若壳层升级成返回 Promise<string>，气泡直接复用同一份回复（优先路径）。
  try {
    // 图谱浮窗里提问只取回复，不执行 jump/docs 等副作用，避免画布被切走
    const maybe: unknown = onAskTina(question, { silent: true })
    if (isThenable(maybe)) {
      const value = await withTimeout(Promise.resolve(maybe), ASK_TIMEOUT_MS)
      if (typeof value === "string" && value.trim()) {
        return { text: value.trim(), error: false }
      }
    }
  } catch {
    // 壳层自己发请求失败时，继续走下面的兜底
  }

  if (!allowChatFetch) {
    return {
      text: "演示模式下气泡里拿不到 Tina 的回复；问题已经发到上方对话区，回复看那边。",
      error: false,
    }
  }

  // 2) 壳层没有返回回复文本 → 单独请求一次 /chat，只用于气泡展示。
  //    （壳层会为对话区再发一次；两处回答独立生成，措辞可能不同，这是已知取舍。）
  try {
    const response = await withTimeout(
      chatApi.send({ content: question, stream: false }),
      ASK_TIMEOUT_MS,
    )
    const text = extractReply(response)
    if (text) return { text, error: false }
    return { text: "Tina 没有返回内容。问题已经发到上方对话区。", error: true }
  } catch (error) {
    return {
      text: `Tina 暂时没回上（${errText(error)}）。问题已经发到上方对话区。`,
      error: true,
    }
  }
}

function edgePath(edge: GraphEdge): string {
  const bend = Math.max(28, Math.abs(edge.x2 - edge.x1) * 0.5)
  return `M${edge.x1},${edge.y1} C${edge.x1 + bend},${edge.y1} ${edge.x2 - bend},${edge.y2} ${edge.x2},${edge.y2}`
}

function ToolButton(props: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={props.onClick}
      title={props.label}
      aria-label={props.label}
      className="flex h-7 w-7 items-center justify-center rounded-md text-ink-tertiary transition-colors hover:bg-surface-soft hover:text-ink"
    >
      {props.children}
    </button>
  )
}

function GraphNodeView(props: {
  node: GraphNode
  active: boolean
  hovered: boolean
  onSelect: (id: string) => void
  onHover: (id: string | null) => void
}) {
  const { node, active, hovered } = props
  const isRoot = node.kind === "root"
  const isChapter = node.kind === "chapter"
  const fontSize = nodeFontSize(node.kind)
  const fill = isRoot
    ? "var(--ink)"
    : active
      ? "var(--sea-subtle)"
      : hovered
        ? "var(--surface-soft)"
        : isChapter
          ? "var(--paper-2)"
          : "var(--paper)"
  const stroke = active ? "var(--sea-bright)" : hovered ? "var(--sea)" : "var(--line)"
  const textFill = isRoot ? "var(--paper)" : active || hovered ? "var(--sea)" : "var(--ink)"
  const textX = isRoot ? node.x + 18 : isChapter ? node.x + 32 : node.x + 20
  const baseline = node.y + node.h / 2 + fontSize * 0.35

  return (
    <g
      role="button"
      tabIndex={0}
      data-graph-node="true"
      aria-label={`${nodeKindLabel(node.kind)}：${node.fullText}`}
      aria-pressed={active}
      onClick={(event) => {
        event.stopPropagation()
        props.onSelect(node.id)
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault()
          event.stopPropagation()
          props.onSelect(node.id)
        }
      }}
      onMouseEnter={() => props.onHover(node.id)}
      onMouseLeave={() => props.onHover(null)}
      className="cursor-pointer outline-none focus-visible:opacity-80"
    >
      <title>{node.fullText}</title>
      {/* 选中光圈 */}
      <rect
        x={node.x - 4}
        y={node.y - 4}
        width={node.w + 8}
        height={node.h + 8}
        rx={11}
        fill={active ? "var(--sea-subtle)" : "transparent"}
        style={{ transition: "fill 160ms ease" }}
      />
      <rect
        x={node.x}
        y={node.y}
        width={node.w}
        height={node.h}
        rx={isRoot ? 9 : 7}
        fill={fill}
        stroke={stroke}
        strokeWidth={active ? 1.8 : 1}
        style={{ transition: "fill 160ms ease, stroke 160ms ease" }}
      />
      {isChapter && (
        <>
          <circle
            cx={node.x + 16}
            cy={node.y + node.h / 2}
            r={9}
            fill={active ? "var(--sea)" : "var(--paper)"}
            stroke={active ? "var(--sea)" : "var(--line)"}
            style={{ transition: "fill 160ms ease, stroke 160ms ease" }}
          />
          <text
            x={node.x + 16}
            y={node.y + node.h / 2 + 3.2}
            textAnchor="middle"
            fontSize={9.5}
            fill={active ? "var(--paper)" : "var(--ink-soft)"}
            fontFamily={FONT_FAMILY}
          >
            {(node.chapterIndex ?? 0) + 1}
          </text>
        </>
      )}
      {!isRoot && !isChapter && (
        <circle
          cx={node.x + 10}
          cy={node.y + node.h / 2}
          r={2.4}
          fill={active ? "var(--sea)" : "var(--mist)"}
          style={{ transition: "fill 160ms ease" }}
        />
      )}
      <text
        x={textX}
        y={baseline}
        fontSize={fontSize}
        fill={textFill}
        fontWeight={isRoot ? 600 : 500}
        fontFamily={FONT_FAMILY}
        style={{ transition: "fill 160ms ease" }}
      >
        {node.label}
      </text>
    </g>
  )
}

function BubbleMessage({ message }: { message: AskMsg }) {
  if (message.role === "tina") {
    if (message.pending) {
      return (
        <div className="flex items-center gap-1.5 text-caption text-ink-tertiary">
          <Loader2 className="h-3 w-3 animate-spin text-sea" />
          Tina 正在想…
        </div>
      )
    }
    return (
      <div
        className={cn(
          "whitespace-pre-wrap break-words rounded-lg rounded-tl-sm px-2.5 py-1.5 text-caption leading-relaxed",
          message.error ? "bg-danger-soft/50 text-ink-secondary" : "bg-paper-2 text-ink",
        )}
      >
        <MarkdownWithMath proseClass="prose prose-sm max-w-none prose-p:my-0.5 prose-pre:my-1">
          {message.text}
        </MarkdownWithMath>
      </div>
    )
  }
  return (
    <div className="flex justify-end">
      <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-lg rounded-tr-sm bg-sea px-2.5 py-1.5 text-caption leading-relaxed text-paper">
        {message.text}
      </div>
    </div>
  )
}

function DocPicker(props: {
  docs: DocLite[]
  docsAreDemo: boolean
  onPick: (id: string) => void
  onOpenMode?: (mode: "docs" | "learn") => void
}) {
  return (
    <div className="scroll-thin flex h-full min-h-0 flex-col overflow-y-auto p-3">
      <div className="mb-3 flex items-start gap-2.5">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-sea-subtle text-sea">
          <Network className="h-4 w-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="font-display text-display-m text-ink">知识图谱</div>
          <div className="text-caption text-ink-tertiary">
            选一本资料，把目录摊成一张图；点知识点可以直接问 Tina。
          </div>
        </div>
        {props.docsAreDemo && (
          <span className="mt-0.5 shrink-0 rounded-full bg-paper-2 px-2 py-0.5 text-[10px] text-ink-soft">
            演示资料
          </span>
        )}
      </div>

      {props.docs.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-line py-10 text-center">
          <Library className="h-6 w-6 text-ink-disabled" />
          <div className="text-body text-ink">还没有可选资料</div>
          <div className="max-w-[260px] text-caption text-ink-tertiary">
            上传并解析资料后，这里会按目录生成知识图谱。
          </div>
          {props.onOpenMode && (
            <button
              type="button"
              onClick={() => props.onOpenMode?.("docs")}
              className="mt-1 rounded-full bg-sea px-3 py-1.5 text-caption text-paper transition-opacity hover:opacity-90"
            >
              去资料画布
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {props.docs.map((doc) => {
            const metaParts: string[] = []
            if (typeof doc.wordCount === "number") metaParts.push(`${doc.wordCount} 字`)
            else if (doc.type) metaParts.push(doc.type.toUpperCase())
            if (typeof doc.questionCount === "number") metaParts.push(`${doc.questionCount} 题`)
            return (
              <button
                key={doc.id}
                type="button"
                onClick={() => props.onPick(doc.id)}
                className="group flex items-center gap-2.5 rounded-xl border border-line-soft bg-surface px-3 py-2.5 text-left transition-colors hover:border-sea/40 hover:bg-surface-soft/40"
              >
                <span className="flex h-10 w-8 shrink-0 items-end justify-center rounded-md bg-gradient-to-br from-sea-subtle to-mist pb-1 text-[9px] text-sea">
                  {doc.type?.toUpperCase() || "DOC"}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-body text-ink">{doc.name}</span>
                  <span className="text-caption text-ink-soft">
                    {metaParts.length > 0 ? metaParts.join(" · ") : "资料"}
                  </span>
                </span>
                <Network className="h-4 w-4 shrink-0 text-ink-disabled transition-colors group-hover:text-sea" />
              </button>
            )
          })}
        </div>
      )}

      <div className="mt-auto pt-3 text-[10px] text-ink-disabled">
        图谱数据来自 /kb/documents/{"{id}"}/learning-path（章节 + keyPoints）。
      </div>
    </div>
  )
}


const GRAPH_MEMORY_PREFIX = "zhishi.tina.graphMemory."

function readGraphMemory(docId: string): { threads?: Threads; selectedNodeId?: string | null } | null {
  try {
    const raw = localStorage.getItem(`${GRAPH_MEMORY_PREFIX}${docId}`)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function GraphCanvas(props: GraphCanvasProps): JSX.Element {
  const [selectedDocId, setSelectedDocId] = useState<string>(() => {
    if (props.initialDocId) return props.initialDocId
    // 学习画布「知识图谱」按钮会把当前资料写到这里，图谱打开时直接选中它
    try {
      return localStorage.getItem("zhishi.tina.graphDocId") ?? ""
    } catch {
      return ""
    }
  })
  const [graphData, setGraphData] = useState<GraphData | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const [reloadKey, setReloadKey] = useState(0)

  const [view, setView] = useState<ViewTransform>({ x: 0, y: 0, scale: 0 })
  const [viewport, setViewport] = useState<Viewport>({ width: 0, height: 0 })
  const [panning, setPanning] = useState(false)

  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [panelOpen, setPanelOpen] = useState(false)
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const [threads, setThreads] = useState<Threads>({})
  const [busyNodeId, setBusyNodeId] = useState<string | null>(null)
  const [followUp, setFollowUp] = useState("")

  // 稳定引用，避免回调因 props 整体换新而反复重建
  const { onAskTina, onToast, docsAreDemo } = props

  const wrapRef = useRef<HTMLDivElement | null>(null)
  const svgRef = useRef<SVGSVGElement | null>(null)
  const threadRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<DragState | null>(null)
  const suppressClickRef = useRef(false)
  const busyRef = useRef(false)
  const mountedRef = useRef(true)
  const autoPickedRef = useRef(false)
  const lastFitDocRef = useRef<GraphData | null>(null)
  /** 用户手动缩放过/平移过后，不再随壳层拖宽自动重新适配 */
  const userAdjustedRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const selectedDoc = useMemo(
    () => props.docs.find((doc) => doc.id === selectedDocId) ?? null,
    [props.docs, selectedDocId],
  )
  const activeDocName = selectedDoc?.name ?? "这本书"

  // initialDocId：等壳层把 docs 拉回来后再自动选中（只自动选一次，用户仍可换资料）
  useEffect(() => {
    if (autoPickedRef.current) return
    const wanted = props.initialDocId
    if (!wanted || !props.docs.some((doc) => doc.id === wanted)) return
    autoPickedRef.current = true
    setSelectedDocId(wanted)
  }, [props.initialDocId, props.docs])

  // 资料被移除（例如重新登录/刷新书架）时退回资料选择
  useEffect(() => {
    if (!selectedDocId || props.docs.length === 0) return
    if (props.docs.some((doc) => doc.id === selectedDocId)) return
    setSelectedDocId("")
    setGraphData(null)
    setSelectedNodeId(null)
    setThreads({})
    setError("")
  }, [props.docs, selectedDocId])

  // 选资料 → 拉 learning-path（演示模式用本地示例，避免对 demo id 发真请求）
  useEffect(() => {
    if (!selectedDocId) {
      setGraphData(null)
      setLoading(false)
      setError("")
      return
    }

    const memory = readGraphMemory(selectedDocId)
    setSelectedNodeId(memory?.selectedNodeId ?? null)
    setHoveredId(null)
    setFollowUp("")
    setThreads(memory?.threads ?? {})
    setBusyNodeId(null)
    busyRef.current = false
    try {
      localStorage.setItem("zhishi.tina.graphDocId", selectedDocId)
    } catch {
      /* ignore */
    }

    const fallbackName = activeDocName

    if (props.docsAreDemo) {
      setGraphData({ title: fallbackName, chapters: demoChapters(selectedDocId, fallbackName) })
      setLoading(false)
      setError("")
      return
    }

    let cancelled = false
    setLoading(true)
    setError("")
    setGraphData(null)
    ;(async () => {
      try {
        const learningPath = await kbApi.getLearningPath(selectedDocId)
        if (cancelled) return
        const chapters = normalizeChapters(learningPath)
        if (chapters.length === 0) {
          setError(
            learningPath.status === "pending"
              ? "目录还在生成中，稍后点「重试」。"
              : "这本资料暂时没有可用的目录 / 知识点。",
          )
          return
        }
        const title =
          typeof learningPath.title === "string" && learningPath.title.trim()
            ? learningPath.title.trim()
            : fallbackName
        setGraphData({ title, chapters })
      } catch (loadError) {
        if (!cancelled) setError(`目录读取失败：${errText(loadError)}`)
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()

    return () => {
      cancelled = true
    }
  }, [selectedDocId, props.docsAreDemo, activeDocName, reloadKey])

  // 用户在图谱里的展开/追问/选中节点，按资料保存，下次回来还在
  useEffect(() => {
    if (!selectedDocId) return
    try {
      localStorage.setItem(
        `${GRAPH_MEMORY_PREFIX}${selectedDocId}`,
        JSON.stringify({ threads, selectedNodeId }),
      )
    } catch {
      /* ignore */
    }
  }, [selectedDocId, threads, selectedNodeId])

  const graph = useMemo<GraphLayout | null>(() => {
    if (!graphData || graphData.chapters.length === 0) return null
    const base = buildGraphLayout({ title: graphData.title, chapters: graphData.chapters })
    let offset = 0
    const shiftBy = new Map<string, number>()
    const nodes = base.nodes.map((node) => {
      shiftBy.set(node.id, offset)
      const shifted = { ...node, y: node.y + offset }
      const messages = threads[node.id] ?? []
      if (messages.length > 0) {
        // 子节点正文卡片比节点高时，把后面的父节点整体向下推，避免父子节点/卡片互相压住
        offset += Math.max(0, tinaCardHeight(messages) - node.h + 12)
      }
      return shifted
    })
    const edges = base.edges.map((edge) => ({
      ...edge,
      y1: edge.y1 + (shiftBy.get(edge.from) ?? 0),
      y2: edge.y2 + (shiftBy.get(edge.to) ?? 0),
    }))
    return { nodes, edges, bounds: computeBounds(nodes) }
  }, [graphData, threads])

  const graphBounds = useMemo(() => {
    if (!graph) return null
    const childRight = graph.nodes.reduce((max, node) => {
      if ((threads[node.id] ?? []).length === 0) return max
      return Math.max(max, node.x + node.w + 26 + 220)
    }, graph.bounds.maxX)
    const extra = Math.max(0, childRight - graph.bounds.maxX)
    return {
      ...graph.bounds,
      maxX: graph.bounds.maxX + extra,
      width: graph.bounds.width + extra,
    }
  }, [graph, threads])

  const graphTitle = graphData?.title ?? activeDocName

  // 视口尺寸（画布可能被壳层拖宽/放大，用 ResizeObserver 跟随）。
  // 依赖 selectedDocId：未选资料时渲染的是资料选择卡片，量测容器还不存在，
  // 选完资料这个 effect 要重跑一次才能量到真正的画布区域。
  useEffect(() => {
    const element = wrapRef.current
    if (!element) return
    const update = () => {
      setViewport({ width: element.clientWidth, height: element.clientHeight })
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [selectedDocId])

  // 新图加载 / 视口首次可用 → 自适应居中。
  // 若用户手动缩放或平移过，直到点「复位」前不再自动改视图（壳层拖宽时保持手感）。
  useEffect(() => {
    if (!graph || viewport.width < 80 || viewport.height < 80) return
    // 只有换资料/首次拿到视口才自动 fit。Tina 子节点导致 graph 布局变化时，
    // 保留用户当前的缩放和平移，否则一点「和 Tina 展开」就被拉回初始视图。
    if (lastFitDocRef.current === graphData) return
    lastFitDocRef.current = graphData
    userAdjustedRef.current = false
    setView(fitToViewport(graphBounds ?? graph.bounds, viewport, { padding: 28 }))
  }, [graph, graphBounds, graphData, viewport])

  const resetView = useCallback(() => {
    if (!graph || viewport.width < 80 || viewport.height < 80) return
    userAdjustedRef.current = false
    setView(fitToViewport(graphBounds ?? graph.bounds, viewport, { padding: 28 }))
  }, [graph, graphBounds, viewport])

  // 进入/退出整页时强制重新适配，避免沿用侧栏小画布的平移/缩放位置
  useEffect(() => {
    if (!graph || viewport.width < 80 || viewport.height < 80) return
    userAdjustedRef.current = false
    lastFitDocRef.current = null
    setView(fitToViewport(graphBounds ?? graph.bounds, viewport, { padding: 28 }))
    // 只在 full 切换时触发；viewport/graph 变化由上面的自适应 effect 处理
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.full])

  const zoomBy = useCallback(
    (factor: number) => {
      if (viewport.width < 1 || viewport.height < 1) return
      userAdjustedRef.current = true
      setView((prev) =>
        prev.scale <= 0
          ? prev
          : zoomAt(prev, factor, viewport.width / 2, viewport.height / 2, MIN_SCALE, MAX_SCALE),
      )
    },
    [viewport],
  )

  // 滚轮缩放：必须用非 passive 的原生监听，React 的 onWheel 不能 preventDefault
  useEffect(() => {
    const element = svgRef.current
    if (!element) return
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault()
      const rect = element.getBoundingClientRect()
      const pointerX = event.clientX - rect.left
      const pointerY = event.clientY - rect.top
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1
      const factor = Math.exp(-event.deltaY * unit * 0.0016)
      userAdjustedRef.current = true
      setView((prev) =>
        prev.scale <= 0 ? prev : zoomAt(prev, factor, pointerX, pointerY, MIN_SCALE, MAX_SCALE),
      )
    }
    element.addEventListener("wheel", handleWheel, { passive: false })
    return () => element.removeEventListener("wheel", handleWheel)
  }, [graph])

  const handlePointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (event.button !== 0 || view.scale <= 0) return
    const target = event.target as Element | null
    if (target?.closest('[data-graph-node="true"], button, a, input, textarea')) {
      // 点在节点/控件上不要启动平移，否则 pointer capture 会把 click 抢走
      return
    }
    const element = event.currentTarget
    try {
      element.setPointerCapture(event.pointerId)
    } catch {
      /* 某些 WebView 不支持，忽略即可 */
    }
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      baseX: view.x,
      baseY: view.y,
      moved: false,
    }
    setPanning(true)
  }

  const handlePointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    if (!drag.moved && Math.hypot(dx, dy) > 4) {
      drag.moved = true
      userAdjustedRef.current = true
    }
    setView((prev) => ({ ...prev, x: drag.baseX + dx, y: drag.baseY + dy }))
  }

  const endPan = (event: ReactPointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    if (drag.moved) {
      // 拖拽结束后浏览器还会补一个 click，这里吃掉它，避免误关气泡
      suppressClickRef.current = true
      window.setTimeout(() => {
        suppressClickRef.current = false
      }, 0)
    }
    try {
      event.currentTarget.releasePointerCapture(event.pointerId)
    } catch {
      /* ignore */
    }
    dragRef.current = null
    setPanning(false)
  }

  const handleBackgroundClick = () => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false
      return
    }
    setSelectedNodeId(null)
  }

  // 拖到画布外松手（pointer capture 失效的 WebView）时兜底结束平移
  useEffect(() => {
    if (!panning) return
    const stop = () => {
      dragRef.current = null
      setPanning(false)
    }
    window.addEventListener("pointerup", stop)
    window.addEventListener("pointercancel", stop)
    return () => {
      window.removeEventListener("pointerup", stop)
      window.removeEventListener("pointercancel", stop)
    }
  }, [panning])

  const handleSelectNode = useCallback(
    (nodeId: string) => {
      if (selectedNodeId === nodeId) {
        setSelectedNodeId(null)
        setPanelOpen(false)
        setFollowUp("")
        return
      }
      setSelectedNodeId(nodeId)
      // 已经聊过的节点直接展开历史，不再重复出现「和 Tina 一起展开」
      setPanelOpen((threads[nodeId] ?? []).length > 0)
      setFollowUp("")
    },
    [selectedNodeId, threads],
  )

  // Esc 关闭气泡
  useEffect(() => {
    if (!selectedNodeId) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPanelOpen(false)
        setSelectedNodeId(null)
      }
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [selectedNodeId])

  const selectedNode = useMemo(
    () => graph?.nodes.find((node) => node.id === selectedNodeId) ?? null,
    [graph, selectedNodeId],
  )
  const selectedThread = selectedNode ? threads[selectedNode.id] ?? [] : []
  const selectedBusy = Boolean(selectedNode) && busyNodeId === selectedNode?.id

  const focusedEdgeIds = useMemo(() => {
    const focusId = hoveredId ?? selectedNodeId
    if (!focusId || !graph) return null
    const ids = new Set<string>()
    for (const edge of graph.edges) {
      if (edge.from === focusId || edge.to === focusId) ids.add(edge.id)
    }
    return ids
  }, [selectedNodeId, hoveredId, graph])

  // Tina 浮窗像从节点长出来的子节点：贴着节点右侧，并用连线连回节点
  const panelLayout = useMemo(() => {
    if (!selectedNode || view.scale <= 0 || viewport.width < 300 || viewport.height < 240) {
      return null
    }
    const screen = worldToScreen({ x: selectedNode.x, y: selectedNode.y }, view)
    const width = Math.max(260, Math.min(360, viewport.width - 24))
    const gap = 30
    const nodeRight = screen.x + selectedNode.w * view.scale
    const nodeCenterY = screen.y + (selectedNode.h * view.scale) / 2
    let left = nodeRight + gap
    let fromRight = true
    if (left + width > viewport.width - 8) {
      left = screen.x - width - gap
      fromRight = false
    }
    left = clamp(left, 8, Math.max(8, viewport.width - width - 8))
    const maxHeight = Math.max(240, Math.min(500, viewport.height - 24))
    const top = clamp(
      screen.y - 4,
      8,
      Math.max(8, viewport.height - Math.min(maxHeight, 320) - 8),
    )
    const anchor = {
      x1: fromRight ? nodeRight : screen.x,
      y1: nodeCenterY,
      x2: fromRight ? left : left + width,
      y2: top + 26,
    }
    return { left, top, width, maxHeight, anchor }
  }, [selectedNode, view, viewport])

  // 气泡里新消息 / 加载态变化时滚到底部
  useEffect(() => {
    const element = threadRef.current
    if (element) element.scrollTop = element.scrollHeight
  }, [selectedThread.length, selectedNodeId, busyNodeId])

  const askNode = useCallback(
    async (node: GraphNode, rawQuestion: string) => {
      const question = rawQuestion.trim()
      if (!question || busyRef.current || !onAskTina) return
      busyRef.current = true
      setBusyNodeId(node.id)
      setFollowUp("")
      const tinaMessageId = newId()
      setThreads((prev) => ({
        ...prev,
        [node.id]: [
          ...(prev[node.id] ?? []),
          { id: newId(), role: "user", text: question },
          { id: tinaMessageId, role: "tina", text: "", pending: true },
        ],
      }))

      // 把「资料 + 节点」带进提问，Tina 才知道用户在看哪一章；不带上下文会答非所问
      const contextual = `【知识图谱】资料：《${graphTitle}》· 节点「${node.label}」\n${question}`
      try {
        const result = await requestTinaReply(
          onAskTina,
          contextual,
          // 演示模式下没有可用的 /chat 上下文，不额外请求，避免必失败的网络调用
          !docsAreDemo,
        )
        if (!mountedRef.current) return
        setThreads((prev) => ({
          ...prev,
          [node.id]: (prev[node.id] ?? []).map((message) =>
            message.id === tinaMessageId
              ? { ...message, text: stripMoodMarkup(result.text), pending: false, error: result.error }
              : message,
          ),
        }))
        if (result.error) {
          onToast("Tina 这次没回上，问题已经发到上方对话区。", "error")
        }
      } finally {
        busyRef.current = false
        if (mountedRef.current) setBusyNodeId(null)
      }
    },
    [docsAreDemo, graphTitle, onAskTina, onToast],
  )

  const focusNodeLeft = useCallback(
    (node: GraphNode) => {
      const screen = worldToScreen({ x: node.x, y: node.y }, view)
      const nodeCenterX = screen.x + (node.w * view.scale) / 2
      const targetCenterX = viewport.width * 0.25
      const delta = targetCenterX - nodeCenterX
      if (delta < -24) {
        setView((prev) => ({ ...prev, x: prev.x + delta }))
      }
    },
    [view, viewport.width],
  )

  const openGraphTina = useCallback(
    (node: GraphNode) => {
      focusNodeLeft(node)
      setPanelOpen(true)
      // 已有记录就只展开历史；第一次点则立即问「这个点是什么」，并带上父节点。
      if ((threads[node.id] ?? []).length > 0) return
      const parent =
        node.kind === "point" && graph
          ? graph.nodes.find(
              (item) =>
                item.kind === "chapter" &&
                (item.id === node.chapterId ||
                  (item.chapterId != null && item.chapterId === node.chapterId)),
            )
          : null
      const parentText = parent?.fullText ? `父节点是「${parent.fullText}」。` : ""
      void askNode(
        node,
        `这个知识点「${node.fullText}」是什么？${parentText}请结合它在知识图谱里的位置讲清楚。`,
      )
    },
    [askNode, focusNodeLeft, graph, threads],
  )

  const submitQuestion = (node: GraphNode) => {
    const question = followUp.trim() || defaultQuestionFor(node, graphTitle)
    void askNode(node, question)
  }

  if (!selectedDocId) {
    return (
      <DocPicker
        docs={props.docs}
        docsAreDemo={props.docsAreDemo}
        onPick={setSelectedDocId}
        onOpenMode={props.onOpenMode}
      />
    )
  }

  const hasDocOption = props.docs.some((doc) => doc.id === selectedDocId)

  return (
    <div
      className="flex h-full flex-col"
      // 壳层画布主体高度是内容自适应（滚动容器 + 自动高度），百分比高度会塌成 0；
      // 这里给一个视口相关的最小高度保证 SVG 可见；full 时基本铺满整页。
      style={{
        // 用 height 而不是 minHeight：画布内是 flex-1 + 百分比高度，minHeight 不会把
        // svg 的百分比高度撑开（窄画布下 svg 会塌成 150px，图完全看不见）
        height: props.full || props.fill ? "100%" : "clamp(420px, 62vh, 720px)",
      }}
    >
      {/* 工具栏：资料下拉 + 缩放/复位/整页 */}
      <div className="flex shrink-0 items-center gap-1.5 border-b border-line-soft bg-paper/90 px-2 py-1.5">
        <Network className="h-3.5 w-3.5 shrink-0 text-sea" />
        <select
          value={selectedDocId}
          onChange={(event) => {
            setSelectedDocId(event.target.value)
            setError("")
          }}
          aria-label="选择资料"
          title={activeDocName}
          className="min-w-0 max-w-[46%] cursor-pointer truncate rounded-md border border-line-soft bg-surface px-1.5 py-1 text-caption text-ink outline-none transition-colors hover:border-sea/40 focus:border-sea/50"
        >
          {!hasDocOption && <option value={selectedDocId}>{activeDocName}</option>}
          {props.docs.map((doc) => (
            <option key={doc.id} value={doc.id}>
              {doc.name}
            </option>
          ))}
        </select>
        {props.docsAreDemo && (
          <span className="shrink-0 rounded-full bg-paper-2 px-1.5 py-0.5 text-[10px] text-ink-soft">
            演示
          </span>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          <ToolButton label="缩小" onClick={() => zoomBy(0.8)}>
            <ZoomOut className="h-3.5 w-3.5" />
          </ToolButton>
          <button
            type="button"
            onClick={resetView}
            title="复位视图（适配全部节点）"
            className="min-w-[42px] rounded-md px-1 py-1 text-[10px] tabular-nums text-ink-tertiary transition-colors hover:bg-surface-soft hover:text-ink"
          >
            {view.scale > 0 ? `${Math.round(view.scale * 100)}%` : "—"}
          </button>
          <ToolButton label="放大" onClick={() => zoomBy(1.25)}>
            <ZoomIn className="h-3.5 w-3.5" />
          </ToolButton>
          <ToolButton label="复位" onClick={resetView}>
            <RotateCcw className="h-3.5 w-3.5" />
          </ToolButton>
        </div>
      </div>

      <div ref={wrapRef} className="relative min-h-0 flex-1 overflow-hidden">
        {loading ? (
          <div className="flex h-full items-center justify-center p-4">
            <div className="flex items-center gap-2 bg-surface px-4 py-3 text-caption text-ink-secondary">
              <Loader2 className="h-4 w-4 animate-spin text-sea" />
              正在把《{activeDocName}》拆成知识图谱…
            </div>
          </div>
        ) : error ? (
          <div className="flex h-full items-center justify-center p-4">
            <div className="w-full max-w-[380px] rounded-xl border border-danger/25 bg-danger-soft/40 p-4 text-center">
              <AlertCircle className="mx-auto h-5 w-5 text-danger" />
              <div className="mt-1.5 text-card-title font-semibold text-ink">图谱没生成出来</div>
              <p className="mt-1 break-words text-caption text-ink-secondary">{error}</p>
              <div className="mt-3 flex flex-wrap items-center justify-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setReloadKey((key) => key + 1)}
                  className="rounded-full bg-sea px-3 py-1.5 text-caption text-paper transition-opacity hover:opacity-90"
                >
                  重试
                </button>
                {props.onOpenMode && (
                  <button
                    type="button"
                    onClick={() => props.onOpenMode?.("learn")}
                    className="rounded-full border border-line bg-surface px-3 py-1.5 text-caption text-ink transition-colors hover:border-sea/40"
                  >
                    返回资料
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setSelectedDocId("")}
                  className="rounded-full border border-line bg-surface px-3 py-1.5 text-caption text-ink transition-colors hover:border-sea/40"
                >
                  换一本
                </button>
              </div>
            </div>
          </div>
        ) : graph ? (
          <>
            <svg
              ref={svgRef}
              role="img"
              aria-label={`《${graphTitle}》知识图谱`}
              className="h-full w-full touch-none select-none"
              style={{ cursor: panning ? "grabbing" : "grab" }}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={endPan}
              onPointerCancel={endPan}
              onClick={handleBackgroundClick}
            >
              <defs>
                <pattern id={DOT_PATTERN_ID} width="22" height="22" patternUnits="userSpaceOnUse">
                  <circle cx="1.2" cy="1.2" r="1.1" fill="var(--line)" />
                </pattern>
              </defs>
              <rect x="0" y="0" width="100%" height="100%" fill={`url(#${DOT_PATTERN_ID})`} />
              <g transform={`translate(${view.x} ${view.y}) scale(${view.scale})`}>
                {graph.edges.map((edge) => {
                  const focused = focusedEdgeIds ? focusedEdgeIds.has(edge.id) : false
                  return (
                    <path
                      key={edge.id}
                      d={edgePath(edge)}
                      fill="none"
                      stroke={focused ? "var(--sea)" : "var(--mist)"}
                      strokeWidth={focused ? 1.8 : 1.1}
                      strokeOpacity={focusedEdgeIds && !focused ? 0.35 : 0.9}
                      style={{ transition: "stroke 160ms ease, stroke-opacity 160ms ease" }}
                    />
                  )
                })}
                {graph.nodes.map((node) => (
                  <GraphNodeView
                    key={node.id}
                    node={node}
                    active={node.id === selectedNodeId}
                    hovered={node.id === hoveredId}
                    onSelect={handleSelectNode}
                    onHover={setHoveredId}
                  />
                ))}
                {/* 选中节点右侧的「和 Tina 一起展开」：画在图里，随缩放一起变 */}
                {!props.onAskAboutNode && selectedNode && !panelOpen && selectedThread.length === 0 ? (() => {
                  const w = 132
                  const h = 26
                  const gap = 28
                  const right = selectedNode.x + selectedNode.w + gap
                  // 只有右侧同一高度真的有别的节点时才翻到左边；章节没有知识点时右侧是空的。
                  const hasRightNeighbor = graph.nodes.some(
                    (other) =>
                      other.id !== selectedNode.id &&
                      other.x >= selectedNode.x + selectedNode.w &&
                      other.y < selectedNode.y + selectedNode.h &&
                      other.y + other.h > selectedNode.y,
                  )
                  const fitsRight = !hasRightNeighbor
                  const bx = fitsRight ? right : selectedNode.x - gap - w
                  const by = selectedNode.y + selectedNode.h / 2 - h / 2
                  const linkX = fitsRight ? selectedNode.x + selectedNode.w : selectedNode.x
                  const linkToX = fitsRight ? bx : bx + w
                  return (
                    <g
                      key="graph-action"
                      role="button"
                      tabIndex={0}
                      data-graph-node="true"
                      aria-label="和 Tina 一起展开"
                      className="graph-action-group"
                      onClick={(event) => {
                        event.stopPropagation()
                        openGraphTina(selectedNode)
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault()
                          event.stopPropagation()
                          openGraphTina(selectedNode)
                        }
                      }}
                    >
                      <path
                        d={`M ${linkX} ${selectedNode.y + selectedNode.h / 2} L ${linkToX} ${by + h / 2}`}
                        stroke="var(--sea)"
                        strokeWidth="1.2"
                        strokeOpacity="0.55"
                      />
                      <rect
                        className="graph-action-shape"
                        x={bx}
                        y={by}
                        width={w}
                        height={h}
                        rx="7"
                        fill="var(--paper)"
                        stroke="var(--sea)"
                        strokeOpacity="0.55"
                        strokeWidth="1.2"
                      />
                      <text
                        x={bx + w / 2}
                        y={by + h / 2 + 3.5}
                        textAnchor="middle"
                        fontSize="11"
                        fontWeight="600"
                        fill="var(--sea)"
                        style={{ fontFamily: FONT_FAMILY }}
                      >
                        和 Tina 一起展开
                      </text>
                    </g>
                  )
                })() : null}

                {/* 有过 Tina 追问的节点：直接长出带正文的对话子节点，不点也能看到回复 */}
                {!props.onAskAboutNode && graph.nodes.map((node) => {
                  const messages = threads[node.id] ?? []
                  if (messages.length === 0 || (panelOpen && selectedNodeId === node.id)) return null
                  const lines = tinaCardLines(messages)
                  const clean = lines.join("")
                  const w = 220
                  const h = tinaCardHeight(messages)
                  const gap = 26
                  const bx = node.x + node.w + gap
                  const by = node.y + node.h / 2 - h / 2
                  const linkFrom = node.x + node.w
                  const linkTo = bx
                  return (
                    <g
                      key={`tina:${node.id}`}
                      role="button"
                      tabIndex={0}
                      data-graph-node="true"
                      aria-label={`Tina 回复：${clean.slice(0, 80)}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        setSelectedNodeId(node.id)
                        setPanelOpen(true)
                      }}
                      style={{ cursor: "pointer", outline: "none" }}
                      className="group"
                    >
                      <path
                        d={`M ${linkFrom} ${node.y + node.h / 2} C ${(linkFrom + linkTo) / 2} ${node.y + node.h / 2}, ${(linkFrom + linkTo) / 2} ${by + h / 2}, ${linkTo} ${by + h / 2}`}
                        fill="none"
                        stroke="var(--sea)"
                        strokeWidth="1.2"
                        strokeOpacity="0.5"
                      />
                      <rect
                        x={bx}
                        y={by}
                        width={w}
                        height={h}
                        rx="10"
                        fill="var(--paper)"
                        stroke="var(--line)"
                        strokeOpacity="0.9"
                        className="transition-colors group-hover:stroke-[var(--sea)]"
                      />
                      <text
                        x={bx + 10}
                        y={by + 15}
                        fontSize="9"
                        fontWeight="600"
                        fill="var(--sea)"
                        style={{ fontFamily: FONT_FAMILY }}
                      >
                        Tina · {messages.length}
                      </text>
                      {lines.map((line, index) => (
                        <text
                          key={index}
                          x={bx + 10}
                          y={by + 29 + index * 14}
                          fontSize="9.5"
                          fill="var(--ink-soft)"
                          style={{ fontFamily: FONT_FAMILY }}
                        >
                          {line}
                        </text>
                      ))}
                    </g>
                  )
                })}
              </g>
            </svg>

            {/* 图例 / 操作提示 */}
            <div data-no-tip className="pointer-events-none select-none absolute bottom-2 left-2 z-10 flex items-center gap-2 rounded-full border border-line-soft bg-paper/85 px-2.5 py-1 text-[10px] text-ink-tertiary">
              <span className="flex items-center gap-1">
                <span className="h-2 w-2 rounded-sm bg-ink" />
                主题
              </span>
              <span className="flex items-center gap-1">
                <span className="h-2 w-2 rounded-sm bg-paper-2 ring-1 ring-inset ring-line" />
                章
              </span>
              <span className="flex items-center gap-1">
                <span className="h-2 w-2 rounded-full bg-paper ring-1 ring-inset ring-line" />
                知识点
              </span>
              <span className="hidden text-ink-disabled sm:inline">滚轮缩放 · 拖拽平移</span>
            </div>

            {props.onAskAboutNode && selectedNode && (
              <section aria-label="节点详情" className="absolute right-3 top-3 z-20 w-64 max-w-[calc(100%-1.5rem)] rounded-md border border-line bg-surface p-3">
                <div className="flex items-start justify-between gap-2">
                  <h2 className="break-words pt-2 text-[14px] font-semibold text-ink">{selectedNode.fullText}</h2>
                  <Button type="button" variant="ghost" size="icon-sm" aria-label="关闭节点详情" onClick={() => setSelectedNodeId(null)}><X /></Button>
                </div>
                <p className="mb-3 text-caption text-ink-soft">{nodeKindLabel(selectedNode.kind)} · {selectedNode.learned ? "已学习" : "掌握情况待确认"}</p>
                <div className="flex flex-wrap gap-2">
                  <Button type="button" size="sm" onClick={() => props.onAskAboutNode?.({
                    documentName: activeDocName,
                    nodeTitle: selectedNode.fullText,
                    prompt: `正在阅读《${activeDocName}》的知识图谱，选中了「${selectedNode.fullText}」。${defaultQuestionFor(selectedNode, activeDocName)}`,
                  })}>问 Tina</Button>
                  {!props.docsAreDemo && <Button asChild variant="ghost" size="sm">
                    <Link to={`/companion/doc/${encodeURIComponent(selectedDocId)}`}>打开原文</Link>
                  </Button>}
                </div>
              </section>
            )}

            {/* 图谱内嵌模式的节点对话 */}
            {!props.onAskAboutNode && selectedNode && panelOpen && panelLayout ? (
              <svg
                className="pointer-events-none absolute inset-0 z-10 h-full w-full"
                aria-hidden="true"
              >
                <path
                  d={`M ${panelLayout.anchor.x1} ${panelLayout.anchor.y1} C ${(panelLayout.anchor.x1 + panelLayout.anchor.x2) / 2} ${panelLayout.anchor.y1}, ${(panelLayout.anchor.x1 + panelLayout.anchor.x2) / 2} ${panelLayout.anchor.y2}, ${panelLayout.anchor.x2} ${panelLayout.anchor.y2}`}
                  fill="none"
                  stroke="var(--sea)"
                  strokeWidth="1.5"
                  strokeOpacity="0.55"
                />
                <circle cx={panelLayout.anchor.x1} cy={panelLayout.anchor.y1} r="3" fill="var(--sea)" />
              </svg>
            ) : null}

            {!props.onAskAboutNode && selectedNode && panelOpen && panelLayout && (
              <div
                className="absolute z-20 flex animate-page-in flex-col overflow-hidden rounded-xl bg-surface-elevated shadow-float"
                style={{
                  left: panelLayout.left,
                  top: panelLayout.top,
                  width: panelLayout.width,
                  maxHeight: panelLayout.maxHeight,
                }}
              >
                <div className="flex items-start gap-2 border-b border-line-soft bg-paper/70 px-2.5 py-2">
                  <span
                    className={cn(
                      "mt-0.5 shrink-0 rounded-full px-1.5 py-0.5 text-[10px]",
                      selectedNode.kind === "point"
                        ? "bg-sea-subtle text-sea"
                        : selectedNode.kind === "chapter"
                          ? "bg-paper-2 text-ink-soft"
                          : "bg-ink text-paper",
                    )}
                  >
                    {nodeKindLabel(selectedNode.kind)}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div
                      className="truncate text-caption font-semibold text-ink"
                      title={selectedNode.fullText}
                    >
                      {selectedNode.fullText}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setPanelOpen(false)}
                    title="收起 Tina 浮窗"
                    aria-label="收起 Tina 浮窗"
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-tertiary transition-colors hover:bg-surface-soft hover:text-ink"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>

                <div
                  ref={threadRef}
                  className="scroll-thin min-h-0 flex-1 space-y-2 overflow-y-auto px-2.5 py-2"
                >
                  {selectedThread.length === 0 ? (
                    <p className="text-caption leading-relaxed text-ink-tertiary">
                      {selectedNode.kind === "point"
                        ? "让 Tina 讲讲这个知识点，或者输入你的追问。"
                        : "让 Tina 概述这个部分，也可以追问细节。"}
                    </p>
                  ) : (
                    selectedThread.map((message) => <BubbleMessage key={message.id} message={message} />)
                  )}
                </div>

                <form
                  onSubmit={(event) => {
                    event.preventDefault()
                    if (!selectedNode || selectedBusy) return
                    submitQuestion(selectedNode)
                  }}
                  className="border-t border-line-soft px-2.5 py-2"
                >
                  <div className="flex items-center gap-1.5">
                    <input
                      value={followUp}
                      onChange={(event) => setFollowUp(event.target.value)}
                      disabled={selectedBusy}
                      placeholder={selectedNode.kind === "point" ? "追问这个知识点…" : "追问这个部分…"}
                      className="h-8 min-w-0 flex-1 rounded-md border border-line-soft bg-paper px-2 text-caption text-ink outline-none transition-colors placeholder:text-ink-disabled focus:border-sea/50 disabled:opacity-60"
                    />
                    <button
                      type="submit"
                      disabled={selectedBusy}
                      className="flex h-8 shrink-0 items-center gap-1 rounded-md bg-sea px-2.5 text-caption text-paper transition-opacity hover:opacity-90 disabled:opacity-50"
                    >
                      {selectedBusy ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Sparkles className="h-3.5 w-3.5" />
                      )}
                      问问 Tina
                    </button>
                  </div>
                  <div className="mt-1 text-[10px] text-ink-disabled">
                    Enter 发送 · 追问也会出现在上方对话里
                  </div>
                </form>
              </div>
            )}
          </>
        ) : null}
      </div>
    </div>
  )
}








