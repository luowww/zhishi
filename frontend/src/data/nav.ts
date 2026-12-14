import type { NavGroup } from "@/types"
import {
  Compass,
  FolderOpen,
  RotateCcw,
  BarChart3,
  NotebookPen,
} from "lucide-react"

/**
 * 新版冻结主导航（02.05.02 · 桌面 5 主入口收敛）：
 * 1. 今日（/）         — 考情目标、今日自动核销任务与直发 Tina 输入框
 * 2. 资料与试卷（/library）— 合并原 /study /quiz /exam-papers /doc-parse /companion
 * 3. 错题与复测（/errors）  — 跨资料错题、空白二刷与针对性复测
 * 4. 学情与图谱（/analytics）— 考情与学习统计、薄弱点与一键切换全屏交互图谱
 * 5. 笔记（/notes）         — KaTeX 富文本笔记与划词 Tip 回跳
 *
 * Tina 改为全站任意页面右侧可一键唤出/常驻的上下文伴读栏（Ctrl+J）。
 * 插件、提示词与服务配置统一收进「设置 → 高级与本地引擎」。
 */
export const navGroups: NavGroup[] = [
  {
    title: "",
    items: [
      { label: "今日", to: "/", icon: Compass, end: true },
      { label: "资料与试卷", to: "/library", icon: FolderOpen, end: false },
      { label: "错题与复测", to: "/errors", icon: RotateCcw, end: false },
      { label: "学情与图谱", to: "/analytics", icon: BarChart3, end: false },
      { label: "笔记", to: "/notes", icon: NotebookPen, end: false },
    ],
  },
]

export const TINA_PATH = "/tina"

/** 桌面侧栏与移动端底栏共用的单一路由归属判定（避免两端漂移） */
export function isNavSectionActive(sectionTo: string, pathname: string): boolean {
  if (sectionTo === "/") return pathname === "/" || pathname === "/home" || pathname === "/tina"
  if (sectionTo === "/library") {
    return (
      pathname.startsWith("/library") ||
      pathname.startsWith("/quiz/doc") ||
      pathname.startsWith("/quiz/group") ||
      pathname === "/quiz" ||
      pathname.startsWith("/study/workspace") ||
      pathname.startsWith("/study/chapter") ||
      pathname === "/study" ||
      pathname.startsWith("/companion") ||
      pathname.startsWith("/exam-papers") ||
      pathname.startsWith("/question-gen") ||
      pathname.startsWith("/doc-parse")
    )
  }
  if (sectionTo === "/errors") {
    return (
      pathname.startsWith("/errors") ||
      pathname.startsWith("/study/practice") ||
      pathname.startsWith("/quiz/session") ||
      pathname.startsWith("/training")
    )
  }
  if (sectionTo === "/analytics") {
    return pathname.startsWith("/analytics") || pathname.startsWith("/study/graph")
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
