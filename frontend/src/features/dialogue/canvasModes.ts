/**
 * 画布模式的展示元数据与类型守卫（非组件，单独成文件避免 react-refresh 报错）。
 * 组件见 TinaCanvasPanel.tsx；契约见 canvas/types.ts。
 */

import { BookOpen, CheckSquare, Library, MoreHorizontal, Network } from "lucide-react"
import type { LucideIcon } from "lucide-react"

import type { CanvasMode } from "./canvas/types"

export const MODE_ORDER: CanvasMode[] = ["learn", "quiz", "docs", "graph", "more"]

export const CANVAS_MODE_META: Record<CanvasMode, { title: string; desc: string; icon: LucideIcon }> = {
  learn: { title: "学习", desc: "按目录一章一章学", icon: BookOpen },
  quiz: { title: "刷题", desc: "选范围，开一组", icon: CheckSquare },
  docs: { title: "资料", desc: "书架 · 伴读 · 目录", icon: Library },
  graph: { title: "知识图谱", desc: "资料与概念的关系", icon: Network },
  more: { title: "更多", desc: "插件 · 成就 · 设置", icon: MoreHorizontal },
}

/** URL / 外部输入 → 合法 CanvasMode；不合法返回 false，调用方负责兜底 */
export function isCanvasMode(value: string | null | undefined): value is CanvasMode {
  return value === "learn" || value === "quiz" || value === "docs" || value === "graph" || value === "more"
}
