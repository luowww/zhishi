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
  Network,
} from "lucide-react"

/**
 * 侧栏分组。
 *
 * 「首页」= Dashboard（/home）；默认入口 `/` 现在直接进 Tina 工作台（/tina），
 * 首页入口保留在侧栏第一项，方便回到任务/目标概览。
 * 「学习」是一级入口（/study = 学习首页，列进行中/已完成的章节关卡）；
 * 「知识图谱」是资料关系的独立页面（/study/graph），画布里也能以 graph 模式打开。
 * 「资料」语义收窄成「看资料 / 管理 / 出题」（/quiz）。
 * 原来的「刷题 → /quiz/practice」不再单独占一行：它的入口收进学习首页
 * （学习首页右上角「刷题记录」→ /study/practice），避免两个侧栏入口指向同一功能。
 */
export const navGroups: NavGroup[] = [
  {
    title: "",
    items: [{ label: "首页", to: "/home", icon: Home }],
  },
  {
    title: "主要",
    items: [
      { label: "Tina", to: "/tina", icon: MessageSquare },
      { label: "笔记", to: "/notes", icon: NotebookPen },
      { label: "学习", to: "/study", icon: GraduationCap },
      { label: "资料", to: "/quiz", icon: Library, end: true },
    ],
  },
  {
    title: "学习",
    items: [
      { label: "知识图谱", to: "/study/graph", icon: Network },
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

export const TINA_PATH = "/tina"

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
