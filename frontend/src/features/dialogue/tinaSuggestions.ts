import type { TinaContextKind } from "@/context/UIContext"

type SuggestionIcon = "compass" | "book" | "sparkles" | "branch" | "redo" | "note" | "chart" | "calendar" | "sliders"

type Suggestion = {
  id: string
  title: string
  detail: string
  prompt: string
  icon: SuggestionIcon
}

type Scene = {
  badge: string
  headline: string
  subtitle: string
  items: Suggestion[]
}

const scenes = {
  today: {
    badge: "今日 · 聚焦",
    headline: "今天先攻哪一块？",
    subtitle: "从一件值得先做的事开始。",
    items: [
      { id: "prioritize", title: "排一排今日任务", detail: "挑出最值得先做的一件", icon: "compass",
        prompt: "结合我的今日任务，按紧迫程度和学习收益排个序，并给出第一步。缺少任务信息时请先问我。" },
      { id: "unstuck", title: "拆开一道卡住的题", detail: "找出卡点，再试下一步", icon: "branch",
        prompt: "我想拆解一道卡住的题。请先让我发题目和做到的那一步，再帮我找思路卡点，给一条提示。" },
      { id: "quick-check", title: "做个 3 分钟薄弱点检查", detail: "用几道短题找出最需要补的一环", icon: "sparkles",
        prompt: "带我做一次 3 分钟薄弱点检查。先确认科目或知识点，再逐道问短题，最后指出最应补的一环。" },
    ],
  },
  calendar: {
    badge: "排期 · 节奏",
    headline: "需要微调这周安排吗？",
    subtitle: "让每天的任务量更贴合你能用的时间。",
    items: [
      { id: "weekly-load", title: "看看本周任务量", detail: "找出过满的日子和可用的空档", icon: "calendar",
        prompt: "帮我检查这周的任务量，指出哪天过满、哪天有空档，并给出一处最值得调整的安排。" },
      { id: "defer", title: "判断哪些任务可以顺延", detail: "照顾截止时间和任务依赖", icon: "compass",
        prompt: "根据截止时间和任务之间的依赖，帮我判断哪些学习任务可以顺延，以及最晚应该什么时候补上。" },
      { id: "exam-rhythm", title: "重排考前节奏", detail: "给复习、复测和缓冲各留时间", icon: "sliders",
        prompt: "结合考试日期和我每天能用的时间，帮我重排考前节奏，为重点复习、复测和临时变动分别留出时间。" },
    ],
  },
  library: {
    badge: "资料 · 伴读",
    headline: "这份资料想从哪切入？",
    subtitle: "可以先理清结构，也可以边做边读。",
    items: [
      { id: "outline", title: "梳理核心框架", detail: "把主要概念和解题方法串起来", icon: "book",
        prompt: "请梳理这份资料的核心框架，列出关键概念、它们的关系和建议的阅读顺序。" },
      { id: "variants", title: "出 3 道变式题", detail: "换条件，检验同一个知识点", icon: "sparkles",
        prompt: "请结合这份资料的代表题型出 3 道由易到难的变式题。先给题目，等我作答再解析。" },
      { id: "traps", title: "找出高频考场陷阱", detail: "标出容易漏看的条件和易错步骤", icon: "compass",
        prompt: "请从这份资料提炼高频考场陷阱，每个陷阱给出一个识别信号和一条检查方法。" },
    ],
  },
  graph: {
    badge: "图谱 · 断点",
    headline: "沿着依赖链找前置断点",
    subtitle: "从当前卡点往回找，再选下一步。",
    items: [
      { id: "prerequisite", title: "定位前置断点", detail: "找到阻碍当前知识点的那一环", icon: "branch",
        prompt: "请沿当前知识点的依赖链帮我定位最可能的前置断点，并用一道短题确认。" },
      { id: "connections", title: "串联章节概念", detail: "结合例题看清概念如何相连", icon: "book",
        prompt: "请梳理当前章节相关概念的依赖关系，并用一道例题说明这些概念如何一起用到。" },
      { id: "next-node", title: "选下一个学习节点", detail: "从已经掌握的节点出发", icon: "compass",
        prompt: "请结合我已掌握的节点和图谱依赖推荐一个下一步学习节点，并说明该怎样检验是否学会。" },
    ],
  },
  practice: {
    badge: "刷题 · 复测",
    headline: "先清错题还是专项突破？",
    subtitle: "用一轮独立作答找准要补的地方。",
    items: [
      { id: "repeat-errors", title: "查反复出错的原因", detail: "从相似错题里找到共性", icon: "branch",
        prompt: "请对照我反复做错的题，判断主要原因出在概念、审题还是步骤，并给一项针对性的练习。" },
      { id: "blank-redo", title: "挑 3 道错题空白二刷", detail: "暂时收起答案和历史提示", icon: "redo",
        prompt: "请从我的错题里挑 3 道最值得空白二刷的题，逐道给我题目，等我独立作答后再反馈。" },
      { id: "exam-checklist", title: "做一份三点考场检查单", detail: "把常见失误变成可执行的检查", icon: "note",
        prompt: "请结合我的常见失误，整理 3 条考场上做得完的检查动作，并说清每条应在什么时候做。" },
    ],
  },
  notes: {
    badge: "笔记 · 提炼",
    headline: "把摘录变成考场拿分点",
    subtitle: "把记下来的内容变成能回想、能运用的知识。",
    items: [
      { id: "one-page", title: "浓缩成一页速查", detail: "留下公式、适用条件和容易漏掉的点", icon: "note",
        prompt: "请把这些笔记摘录整理成一页考前速查，保留核心结论、适用条件和容易漏掉的细节。" },
      { id: "reverse-quiz", title: "从笔记反过来出题", detail: "合上笔记试着自己答", icon: "redo",
        prompt: "请根据我的笔记逐道出题，帮我练习主动回想。每题等我回答后，再指出遗漏或理解偏差。" },
      { id: "derivation", title: "补齐跳过的推导步骤", detail: "说明每一步用了什么条件", icon: "branch",
        prompt: "请找出笔记中数学推导跳步的地方，逐步补齐，并说明各步使用的公式和适用条件。" },
    ],
  },
  analytics: {
    badge: "学情 · 复盘",
    headline: "一起看下一步提效重点",
    subtitle: "从复测和作答记录里找出最值得投入的地方。",
    items: [
      { id: "highest-return", title: "挑出最值得补的薄弱点", detail: "结合复测独立正确率判断", icon: "chart",
        prompt: "请结合复测独立正确率、错误频次和知识点的影响范围，找出最值得优先补的一处薄弱点。" },
      { id: "next-week", title: "定一个下周聚焦计划", detail: "为练习和复测设定清楚的目标", icon: "calendar",
        prompt: "请结合我的学习报告，制定一个可执行的下周聚焦计划，写清每天的练习和检验进步的方式。" },
      { id: "fragile-concepts", title: "找出还不稳的概念", detail: "关注在变式或隔天复测时容易掉分的地方", icon: "branch",
        prompt: "请对照初次作答和独立复测，找出掌握还不稳的概念，并推荐一项能确认掌握程度的练习。" },
    ],
  },
  workspace: {
    badge: "工作台 · 助手",
    headline: "有什么学习流程想优化？",
    subtitle: "从每天都会遇到的小问题聊起。",
    items: [
      { id: "workflow", title: "搭一套顺手的学习流程", detail: "串起资料、练习和复盘", icon: "sliders",
        prompt: "请先问我的学习目标和现有习惯，再帮我组合一套从整理资料到练习、复盘的日常流程。" },
      { id: "time-buffer", title: "分配每天的学习时间", detail: "给重点任务和意外变动都留余量", icon: "calendar",
        prompt: "请根据我每天可用的时间和学习目标，建议各类任务的用时与缓冲安排。" },
      { id: "any-blocker", title: "聊聊眼下的卡点", detail: "一起捋出一个可以马上做的动作", icon: "compass",
        prompt: "我有个学习卡点想聊聊。请先问我卡在哪里，再帮我理出一个可以马上尝试的动作。" },
    ],
  },
} satisfies Record<string, Scene>

type SceneKey = keyof typeof scenes

const sceneRoutes: [SceneKey, string[]][] = [
  ["calendar", ["/calendar", "/tasks"]],
  ["graph", ["/study/graph", "/graph"]],
  ["practice", ["/practice", "/errors", "/study/practice", "/quiz/practice", "/quiz/ongoing"]],
  ["library", ["/library", "/study", "/quiz", "/exam-papers", "/knowledge", "/question-gen/doc", "/doc-parse"]],
  ["notes", ["/notes"]],
  ["analytics", ["/analytics", "/training/targeted/report"]],
]

export function getTinaSuggestions(
  pathname: string, contextLabel?: string | null, contextKind: TinaContextKind = "page",
): Scene & { key: string } {
  const matches = (prefix: string) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  const key = pathname === "/" || matches("/home")
    ? "today"
    : sceneRoutes.find(([, paths]) => paths.some(matches))?.[0] ?? "workspace"
  const scene = scenes[key]
  const documentScene = key === "library" || key === "graph"
  const label = contextLabel?.trim()
  const documentLabel = documentScene && contextKind === "document" ? label : null
  return {
    ...scene,
    key,
    badge: documentLabel || (key === "calendar" && label) || scene.badge,
    items: documentLabel
      ? scene.items.map((item) => ({ ...item, prompt: `当前资料：${documentLabel}。${item.prompt}` }))
      : scene.items,
  }
}
