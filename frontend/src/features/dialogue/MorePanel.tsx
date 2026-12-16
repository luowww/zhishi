/**
 * 画布「更多」模式：2-4 张入口卡片（插件 / 成就 / 英语卷子 / 设置）。
 *
 * 这一版只做入口，不内嵌这些页面；后续插件页/成就页长成什么样，这里再补预览。
 */

import { Link } from "react-router-dom"
import { ArrowUpRight, Languages, Puzzle, Settings, Trophy } from "lucide-react"
import type { LucideIcon } from "lucide-react"

const ENTRIES: Array<{
  title: string
  desc: string
  to: string
  icon: LucideIcon
  tone: string
}> = [
  {
    title: "插件",
    desc: "给 Tina 装上领域能力：生词本、英语卷子、小游戏",
    to: "/plugins",
    icon: Puzzle,
    tone: "bg-sea-subtle text-sea",
  },
  {
    title: "成就",
    desc: "连续学习、刷题里程碑，看看已经解锁了什么",
    to: "/analytics",
    icon: Trophy,
    tone: "bg-ember-subtle text-ember",
  },
  {
    title: "英语卷子",
    desc: "听力 / 阅读 / 试卷，逐句播放和查词",
    to: "/english/papers",
    icon: Languages,
    tone: "bg-surface-soft text-ink-soft",
  },
  {
    title: "设置",
    desc: "模型、服务器、提示词和本地偏好",
    to: "/settings",
    icon: Settings,
    tone: "bg-paper-2 text-ink-soft",
  },
]

export function MorePanel() {
  return (
    <div>
      <div className="mb-3">
        <div className="font-display text-title-s text-ink">还没想好？</div>
        <div className="mt-0.5 text-caption text-ink-tertiary">这些入口和 Tina 共用一份资料与记忆。</div>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {ENTRIES.map((entry) => {
          const Icon = entry.icon
          return (
            <Link
              key={entry.to}
              to={entry.to}
              className="group flex items-start gap-3 rounded-xl border border-line-soft bg-surface p-3.5 text-left transition-[background-color,border-color,color,transform,box-shadow] duration-200 hover:-translate-y-0.5 hover:border-sea/40 hover:shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sea/30"
            >
              <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${entry.tone}`}>
                <Icon className="h-[18px] w-[18px]" strokeWidth={2} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1">
                  <span className="text-body font-medium text-ink">{entry.title}</span>
                  <ArrowUpRight className="h-3.5 w-3.5 text-ink-disabled transition-[background-color,border-color,color,transform] group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-sea" />
                </span>
                <span className="mt-0.5 block text-caption leading-relaxed text-ink-tertiary">{entry.desc}</span>
              </span>
            </Link>
          )
        })}
      </div>

      <div className="mt-3 rounded-xl border border-dashed border-line-soft bg-paper-2/50 px-4 py-3">
        <div className="text-caption text-ink-soft">更多能力会随插件上线，这里也会长出新入口。</div>
        <div className="mt-0.5 text-[11px] text-ink-disabled">想加什么，直接跟 Tina 说。</div>
      </div>
    </div>
  )
}
