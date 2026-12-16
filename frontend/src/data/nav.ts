import type { NavGroup } from "@/types"
import {
  Compass,
  FolderOpen,
  PenLine,
  NotebookPen,
  BarChart3,
  Puzzle,
} from "lucide-react"

/**
 * 新版冻结主导航（02.05.02 · 方案 1 纯 2 字闭环 + 插件生态入口）：
 * 1. 今日（/）         — 今日任务与居中 Tina 随时问
 * 2. 资料（/library）   — 讲义、教材、真题原件；单书内含阅读伴读与知识图谱
 * 3. 刷题（/practice）  — 统一做题大厅：开始刷题 / 错题本（含空白二刷）/ 薄弱专项
 * 4. 笔记（/notes）     — 个人沉淀笔记与题解摘录
 * 5. 学情（/analytics） — 活跃时长、正确率趋势、薄弱诊断与学习报告
 * 6. 插件（/plugins）   — 本地客户端扩展插件中心与市场（已启用的带页插件动态挂载在侧栏下方）
 *
 * Tina 伴读仅由右上角单入口（及 Ctrl+J）呼出，左侧栏不再重复放置；
 * 在 /tina、/chat、/quiz/session、/companion 等自带专属对话流的页面自动隐藏全局 Tina 栏。
 */
export const navGroups: NavGroup[] = [
  {
    title: "",
    items: [
      { label: "今日", to: "/", icon: Compass, end: true },
      { label: "资料", to: "/library", icon: FolderOpen, end: false },
      { label: "刷题", to: "/practice", icon: PenLine, end: false },
      { label: "笔记", to: "/notes", icon: NotebookPen, end: false },
      { label: "学情", to: "/analytics", icon: BarChart3, end: false },
      { label: "插件", to: "/plugins", icon: Puzzle, end: false },
    ],
  },
]

export const TINA_PATH = "/tina"

/** 单对话流铁律：页面已内置独立 AI 对话或题面辅导流时，不再叠加全局 Tina 侧栏 */
export function hasDedicatedAiStream(pathname: string): boolean {
  return (
    pathname === "/tina" ||
    pathname.startsWith("/tina/") ||
    pathname === "/chat" ||
    pathname.startsWith("/chat/") ||
    pathname.startsWith("/quiz/session") ||
    pathname.startsWith("/quiz/question/") ||
    pathname.startsWith("/study/chapter/") ||
    pathname.startsWith("/training/targeted/session/") ||
    pathname.startsWith("/companion")
  )
}

/** 桌面侧栏与移动端底栏共用的单一路由归属判定（避免两端漂移） */
export function isNavSectionActive(sectionTo: string, pathname: string): boolean {
  if (sectionTo === "/") return ["/", "/home", "/tina", "/calendar", "/tasks"].includes(pathname.replace(/\/+$/, "") || "/")
  if (sectionTo === "/library") {
    return (
      (pathname === "/library" || pathname.startsWith("/library/")) ||
      pathname.startsWith("/knowledge") ||
      pathname === "/quiz" ||
      pathname.startsWith("/quiz/doc/") ||
      pathname.startsWith("/quiz/question/") ||
      pathname.startsWith("/quiz/group") ||
      pathname.startsWith("/study/workspace") ||
      pathname.startsWith("/study/chapter") ||
      pathname.startsWith("/study/graph") ||
      pathname === "/study" ||
      pathname.startsWith("/companion") ||
      pathname.startsWith("/question-gen") ||
      pathname.startsWith("/doc-parse")
    )
  }
  if (sectionTo === "/practice") {
    return (
      pathname.startsWith("/practice") ||
      pathname.startsWith("/errors") ||
      pathname.startsWith("/study/practice") ||
      pathname.startsWith("/quiz/session") ||
      pathname.startsWith("/exam-papers") ||
      pathname.startsWith("/training")
    )
  }
  if (sectionTo === "/analytics") {
    return pathname.startsWith("/analytics")
  }
  if (sectionTo === "/plugins") {
    return pathname === "/plugins" || pathname === "/plugins/market"
  }
  return pathname.startsWith(sectionTo)
}

/** 兼容旧引用：已移除破坏性危机彩蛋，始终返回空列表 */
export function remainingCrisisPages(_deleted: Set<string>): string[] {
  return []
}

export const userInfo = {
  name: "学习者",
  role: "学生",
  avatar: "学",
  streak: 0,
}
