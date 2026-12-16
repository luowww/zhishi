/**
 * 对话优先首页的 2x2 快捷卡片：学习 / 刷题 / 资料 / 更多。
 *
 * 只负责「点哪张卡打开哪个画布」，不碰数据；点击后由壳层 openMode()。
 * 动画只用 CSS（animate-page-in + transition），不引 framer-motion。
 */

import { ArrowUpRight, BookOpen, CheckSquare, Library, MoreHorizontal } from "lucide-react"
import type { LucideIcon } from "lucide-react"

import { cn } from "@/lib/utils"
import type { CanvasMode } from "./canvas/types"

type QuickCard = {
  mode: CanvasMode
  title: string
  desc: string
  hint: string
  icon: LucideIcon
  /** 图标底色（沿用纸本设计令牌，不新造颜色） */
  tone: string
}

const QUICK_CARDS: QuickCard[] = [
  {
    mode: "learn",
    title: "学习",
    desc: "按目录一章一章学",
    hint: "讲知识点 + 真题验收",
    icon: BookOpen,
    tone: "bg-sea-subtle text-sea group-hover:bg-sea group-hover:text-paper",
  },
  {
    mode: "quiz",
    title: "刷题",
    desc: "选范围，开一组",
    hint: "来自你的题库",
    icon: CheckSquare,
    tone: "bg-ember-subtle text-ember group-hover:bg-ember group-hover:text-paper",
  },
  {
    mode: "docs",
    title: "资料",
    desc: "书架 · 伴读 · 目录",
    hint: "原文 + 划重点",
    icon: Library,
    tone: "bg-sea-subtle text-sea group-hover:bg-sea group-hover:text-paper",
  },
  {
    mode: "more",
    title: "更多",
    desc: "插件 · 成就 · 设置",
    hint: "还没想好就从这进",
    icon: MoreHorizontal,
    tone: "bg-surface-soft text-ink-soft group-hover:bg-ink group-hover:text-paper",
  },
]

export function QuickCards({
  onOpen,
  className,
}: {
  onOpen: (mode: CanvasMode) => void
  className?: string
}) {
  return (
    <div className={cn("grid grid-cols-2 gap-2.5 sm:gap-3", className)}>
      {QUICK_CARDS.map((card, index) => {
        const Icon = card.icon
        return (
          <button
            key={card.mode}
            type="button"
            onClick={() => onOpen(card.mode)}
            aria-label={`打开${card.title}画布`}
            style={{ animationDelay: `${index * 40}ms` }}
            className={cn(
              "group relative overflow-hidden rounded-xl border border-line-soft bg-surface p-3.5 text-left",
              "shadow-xs transition-[background-color,border-color,color,box-shadow] duration-200 animate-page-in",
              "hover:-translate-y-0.5 hover:border-sea/40 hover:shadow-sm",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sea/30",
              "sm:p-4",
            )}
          >
            {/* 顶部一道细光，hover 才出现：克制的高亮反馈 */}
            <span className="pointer-events-none absolute inset-x-4 top-0 h-px bg-gradient-to-r from-transparent via-sea/60 to-transparent opacity-0 transition-opacity duration-200 group-hover:opacity-100" />
            <span className="flex items-start justify-between gap-2">
              <span
                className={cn(
                  "flex h-9 w-9 items-center justify-center rounded-lg transition-colors duration-200 sm:h-10 sm:w-10",
                  card.tone,
                )}
              >
                <Icon className="h-[18px] w-[18px] sm:h-5 sm:w-5" strokeWidth={2} />
              </span>
              <ArrowUpRight
                className="mt-0.5 h-4 w-4 shrink-0 text-ink-disabled transition-[background-color,border-color,color,transform] duration-200 group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-sea"
                strokeWidth={2}
              />
            </span>
            <span className="mt-2.5 block font-display text-title-s text-ink">{card.title}</span>
            <span className="mt-0.5 block text-caption text-ink-tertiary">{card.desc}</span>
            <span className="mt-2.5 block truncate text-[11px] text-ink-disabled">{card.hint}</span>
          </button>
        )
      })}
    </div>
  )
}
