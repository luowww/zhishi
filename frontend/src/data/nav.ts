import type { NavGroup } from "@/types"
import {
  Home,
  MessageSquare,
  NotebookPen,
  Library,
  GraduationCap,
  BarChart3,
  Puzzle,
  Settings,
  ListChecks,
  Languages,
} from "lucide-react"

/**
 * 侧栏分组。
 *
 * 「学习」是一级入口（/study = 学习首页，列进行中/已完成的章节关卡）；
 * 「资料」语义收窄成「看资料 / 管理 / 出题」（/quiz）。
 * 原来的「刷题 → /quiz/practice」不再单独占一行：它的入口收进学习首页
 * （学习首页右上角「刷题记录」→ /study/practice），避免两个侧栏入口指向同一功能。
 */
export const navGroups: NavGroup[] = [
  {
    title: "",
    items: [{ label: "首页", to: "/", icon: Home }],
  },
  {
    title: "主要",
    items: [
      { label: "Tina", to: "/chat", icon: MessageSquare },
      { label: "笔记", to: "/notes", icon: NotebookPen },
      { label: "学习", to: "/study", icon: GraduationCap },
      { label: "资料", to: "/quiz", icon: Library, end: true },
    ],
  },
  {
    title: "学习",
    items: [
      { label: "任务", to: "/tasks", icon: ListChecks },
      { label: "英语卷子", to: "/english/papers", icon: Languages },
      { label: "进度", to: "/analytics", icon: BarChart3 },
    ],
  },
  {
    title: "个人",
    items: [
      // 插件是独立的一级入口：装/卸/开关都在这里，不再藏在设置里
      { label: "插件", to: "/plugins", icon: Puzzle },
      { label: "设置", to: "/settings", icon: Settings },
    ],
  },
]

export const TINA_PATH = "/chat"

/** 危机彩蛋：侧栏里除 Tina 外、尚未被藏起的入口名。 */
export function remainingCrisisPages(deleted: Set<string>): string[] {
  return navGroups
    .flatMap((g) => g.items)
    .filter((item) => item.to !== TINA_PATH && !deleted.has(item.to))
    .map((item) => item.label)
}

export const userInfo = {
  name: "啊噗",
  role: "学生",
  avatar: "啊",
  streak: 5,
}
