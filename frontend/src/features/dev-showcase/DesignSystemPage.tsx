import { Link, useNavigate } from "react-router-dom"
import { useState } from "react"
import { useTheme } from "next-themes"
import {
  AlertCircle,
  ArrowUp,
  BookOpen,
  Camera,
  Check,
  CheckCircle2,
  Compass,
  ExternalLink,
  FileText,
  FolderOpen,
  History,
  Home,
  Inbox,
  Monitor,
  Moon,
  Settings,
  Smartphone,
  Sparkles,
  Sun,
  Tablet,
  X,
} from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { SearchInput } from "@/components/ui/search-input"
import { Badge } from "@/components/ui/badge"
import { Switch } from "@/components/ui/switch"
import { Checkbox } from "@/components/ui/checkbox"
import { Progress } from "@/components/ui/progress"
import { Skeleton } from "@/components/ui/skeleton"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { EmptyState } from "@/components/ui/empty-state"
import { BottomSheet } from "@/components/ui/bottom-sheet"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { LiquidTabPill } from "@/components/layout/MobileTabBar"
import {
  Dialog,
  DialogContent,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { InsetGroup, InsetRow } from "@/components/blocks/InsetGroup"
import { PageHeader } from "@/components/blocks/PageHeader"
import { ProgressMeter } from "@/components/blocks/ProgressMeter"
import { Heatmap } from "@/components/blocks/Heatmap"
import { DocumentPipelineBadge } from "@/components/blocks/DocumentPipelineBadge"
import { InlineErrorCard } from "@/components/blocks/InlineErrorCard"
import { MarkdownWithMath } from "@/components/blocks/MarkdownWithMath"
import { ThinkingLabel } from "@/components/blocks/ThinkingLabel"
import { StreamingInk } from "@/components/blocks/StreamingInk"
import { classifyRouteTransition, type RouteTransitionKind } from "@/lib/routeMotion"
import { cn } from "@/lib/utils"
import type { HeatmapDay } from "@/types"

const FEISHU_SPEC_URL = "https://icnkr8sz2ulf.feishu.cn/wiki/EbxFwgvBJijT9jk23IxcWFV2nwf"

type ViewportPreset = "desktop" | "tablet" | "mobile"

const NAV_SECTIONS = [
  { id: "layers", label: "0 · 同心几何与物理层级" },
  { id: "foundations", label: "1 · 色彩、明度与双端字阶" },
  { id: "shell", label: "2 · Codex 无缝壳层与导航" },
  { id: "motion", label: "3 · 动效语义与曲线实测" },
  { id: "primitives", label: "4 · 基础交互原语" },
  { id: "patterns", label: "5 · 列表与设置模式" },
  { id: "domain", label: "6 · 竹渐业务积木" },
  { id: "archetypes", label: "7 · 7 套页面模板" },
  { id: "redlines", label: "8 · 6 条视觉红线" },
] as const

const COLOR_SWATCHES = [
  { name: "Shell 暖石底盘", token: "--shell", className: "bg-shell", note: "L0 无缝外框与无框左侧栏底面" },
  { name: "Surface Subtle 轻灰面", token: "--surface-subtle", className: "bg-surface-subtle", note: "内嵌轻灰态与辅助背景" },
  { name: "Surface 纯白画布", token: "--surface", className: "bg-surface", note: "L1 连续贴边工作白纸与右侧分栏" },
  { name: "Surface Elevated 浮层", token: "--popover-bg", className: "bg-surface-elevated", note: "L4 浮层（暗色更高明度）" },
  { name: "iOS Grouped 底面", token: "--ios-grouped", className: "bg-ios-grouped", note: "手机列表页深浅底面" },
  { name: "Action 主操作绿", token: "--action-bg", className: "bg-action", note: "唯一主焦动作（白字 AA）" },
  { name: "Sea 强调文字青", token: "--sea", className: "bg-sea", note: "链接、图标与高亮态" },
  { name: "Ember 暖橙警示", token: "--ember", className: "bg-ember", note: "1% 高危错题/前置断点" },
  { name: "Success 达标绿", token: "--success", className: "bg-success", note: "核销、同步成功" },
  { name: "Warning 处理黄", token: "--warning", className: "bg-warning", note: "解析中、需注意提示" },
  { name: "Danger 报错红", token: "--danger", className: "bg-danger", note: "错题、失败、危险操作" },
  { name: "Ink 主正文墨", token: "--ink", className: "bg-ink", note: "100% 主标题与正文" },
] as const

const LAYER_RULES = [
  {
    layer: "L0 无缝底盘与侧栏",
    target: "桌面暖石外框 + 40px 窗栏 + 无框贴边左侧导航栏",
    bg: "bg-shell",
    radius: "0px (贴窗直角)",
    border: "无",
    shadow: "无",
    z: "0",
  },
  {
    layer: "L1 连续工作白纸",
    target: "桌面主工作画布 + 右侧 Tina / 辅导 / 伴读分栏",
    bg: "bg-surface",
    radius: "贴右贴底 0px，仅左上角 14px",
    border: "顶/左 1px line-light；分栏 1px 垂线",
    shadow: "无（靠暖石底盘明度差分离）",
    z: "10 / Sheet 90",
  },
  {
    layer: "L2 桌面内容流",
    target: "列表、设置项、资料行、刷题行、任务流、学情分区",
    bg: "透出 bg-surface",
    radius: "分区 0px / 行悬停 8px",
    border: "divide-y 1px 水平发丝线",
    shadow: "无",
    z: "10",
  },
  {
    layer: "L2-M 手机分组卡",
    target: "移动端 InsetGroup 列表（最小行高 52px）",
    bg: "bg-ios-card",
    radius: "20px",
    border: "极细 1px line-light",
    shadow: "无",
    z: "10",
  },
  {
    layer: "L3 交互容器",
    target: "大输入盒、Input、Button、导航项、胶囊 Tab、Alert",
    bg: "bg-surface / 语义浅底",
    radius: "同心 8 / 10 / 12 / 22 / full",
    border: "1px border-line",
    shadow: "仅首页大输入盒 shadow-xs",
    z: "10",
  },
  {
    layer: "L4 浮层与导航",
    target: "手机双岛液态玻璃、Dialog、Popover、Toast",
    bg: "liquid-glass / bg-surface-elevated",
    radius: "10 / 12 / 16 / full",
    border: "Dialog 禁强边框",
    shadow: "唯一允许 shadow-float",
    z: "45 / 50 / 60 / 100",
  },
] as const

const TYPE_RAMP = [
  { role: "Large Title", desktop: "26px / 1.2", mobile: "30px / 1.18", weight: "600–700", track: "-0.025em", use: "首页问候 / 手机顶栏大标题" },
  { role: "Page Title", desktop: "20–22px / 1.3", mobile: "22px / 1.3", weight: "600", track: "-0.018em", use: "模块页面主标题" },
  { role: "Section Title", desktop: "15–16px / 1.35", mobile: "17px / 1.35", weight: "600", track: "-0.01em", use: "区块分组标题" },
  { role: "Body（精读/题干）", desktop: "15px / 1.75", mobile: "16.5px / 1.75", weight: "400", track: "0", use: "长文、题干与 Tina 回复（单栏≤660px）" },
  { role: "UI Control / List", desktop: "13.5–14px / 1.4", mobile: "15.5–16px / 1.4", weight: "500 / 400", track: "0", use: "导航、列表主行、按钮、设置项" },
  { role: "Caption / Meta", desktop: "12px / 1.45", mobile: "13px / 1.45", weight: "400", track: "+0.01em", use: "副标题、时间戳、题数统计" },
  { role: "Micro / Overline", desktop: "11px / 1.3", mobile: "11px / 1.3", weight: "500–600", track: "+0.04em", use: "分组眉标、手机底部 Tab 标签" },
] as const

const MOTION_TABS = [
  { label: "今日", path: "/" },
  { label: "资料", path: "/library" },
  { label: "刷题", path: "/practice" },
  { label: "伴读", path: "/tina" },
]

const MOTION_LABELS: Record<RouteTransitionKind, string> = {
  none: "初始页面",
  tab: "Tab · 0px · 90ms",
  push: "Push · +12px · 200ms",
  pop: "Pop · −10px · 170ms",
  modal: "Modal · 0.985× · 200ms",
}

function MotionPreview() {
  const [leftOpen, setLeftOpen] = useState(true)
  const [rightOpen, setRightOpen] = useState(false)
  const [reduced, setReduced] = useState(false)
  const [route, setRoute] = useState<{ path: string; kind: RouteTransitionKind; label: string }>({
    path: "/", kind: "none", label: "今日",
  })
  const inDetail = route.path === "/library/example"
  const activeTab = MOTION_TABS.findIndex(({ path }) => path === (inDetail ? "/library" : route.path))

  function navigatePreview(path: string, label: string) {
    if (route.path === path) return
    setRoute({ path, kind: classifyRouteTransition(route.path, path), label })
  }

  return (
    <div className={cn("space-y-4", reduced && "motion-preview-reduced")}>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="secondary" size="sm" aria-pressed={leftOpen} onClick={() => setLeftOpen(!leftOpen)}>
          左侧栏
        </Button>
        <Button type="button" variant="secondary" size="sm" aria-pressed={rightOpen} onClick={() => setRightOpen(!rightOpen)}>
          右侧栏
        </Button>
        <Button type="button" variant="secondary" size="sm" aria-pressed={reduced} onClick={() => setReduced(!reduced)}>
          模拟减弱动态效果
        </Button>
      </div>

      <div className="flex min-h-36 overflow-hidden rounded-lg border border-line-light bg-shell">
        <div className={cn(
          "motion-panel-preview shrink-0 overflow-hidden transition-[width] ease-fluid",
          leftOpen ? "w-20 [transition-duration:var(--dur-panel-open)]" : "w-8 [transition-duration:var(--dur-panel-close)]",
        )}>
          <div className="flex w-20 items-center gap-2 p-2 text-caption text-ink-soft">
            <Compass className="size-4 shrink-0" />
            <span className={cn("transition-opacity [transition-duration:var(--dur-tab-switch)]", !leftOpen && "opacity-0")}>导航</span>
          </div>
        </div>
        <div className="flex min-w-0 flex-1 overflow-hidden rounded-tl-[14px] border-l border-t border-line-light bg-surface">
          <div className="grid min-w-0 flex-1 place-items-center p-2">
            <div key={route.path} className={cn("text-center", route.kind !== "none" && `animate-page-${route.kind}`)}>
              <div className="text-body font-semibold text-ink">{route.label}</div>
              <div aria-live="polite" className="mt-1 text-caption text-ink-soft">{MOTION_LABELS[route.kind]}</div>
            </div>
          </div>
          <div
            aria-hidden={!rightOpen}
            className={cn(
              "motion-panel-preview shrink-0 overflow-hidden border-line-light transition-[width] ease-fluid",
              rightOpen ? "w-24 border-l [transition-duration:var(--dur-panel-open)]" : "w-0 [transition-duration:var(--dur-panel-close)]",
            )}
          >
            <div className="w-24 p-2 text-caption text-ink-soft">Tina 伴读</div>
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <div role="group" aria-label="动效预览标签" className="liquid-glass relative flex w-full max-w-[300px] rounded-full p-1.5">
          <LiquidTabPill activeIndex={activeTab} />
          {MOTION_TABS.map(({ path, label }, index) => (
            <button
              key={path}
              type="button"
              aria-pressed={index === activeTab}
              onClick={() => navigatePreview(path, label)}
              className={cn(
                "relative min-h-9 flex-1 rounded-full text-caption transition-[color,transform] [transition-duration:var(--dur-micro)] ease-out-snappy active:scale-[0.96] motion-reduce:active:scale-100",
                index === activeTab ? "text-sea" : "text-ink-soft",
              )}
            >
              {label}
            </button>
          ))}
        </div>
        <Button type="button" size="sm" variant="outline" disabled={route.path !== "/library"} onClick={() => navigatePreview("/library/example", "资料详情")}>
          打开详情
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={!inDetail} onClick={() => navigatePreview("/library", "资料")}>
          返回资料
        </Button>
      </div>
    </div>
  )
}

const PAGE_ARCHETYPES = [
  {
    code: "模板 A",
    name: "聚焦行动页",
    pages: "今日（/）",
    formula: "居中大伴读输入框（rounded-2xl）+ 快捷胶囊 + 下方 divide-y 发丝线任务流；手机切 Large Title + InsetGroup。",
  },
  {
    code: "模板 B",
    name: "列表管理大厅",
    pages: "资料、刷题大厅、笔记列表",
    formula: "PageHeader + 顶部轻 SegmentedTabs + SearchInput + 4 种标准发丝线行；手机切 2 列置顶 + InsetGroup。",
  },
  {
    code: "模板 C",
    name: "左右分栏工作台",
    pages: "刷题答题、资料伴读、章节关卡、笔记编辑",
    formula: "同一张 L1 贴底贴右纯白纸面内，主区与右侧栏以 1px 垂直细线分隔（零槽缝、44px 栏头、无气泡流）；移动端全局 Tina 伴读用 BottomSheet，资料伴读助手用右侧覆盖式抽屉。",
  },
  {
    code: "模板 D",
    name: "全幅画布页",
    pages: "知识图谱、沉浸 PDF 精读",
    formula: "AppShell noPadding maxWidth={null} 铺满 L1 纯白画布 + 顶部极简控条 + 全屏切换。",
  },
  {
    code: "模板 E",
    name: "数据复盘页",
    pages: "学情、学习报告",
    formula: "顶部发丝线指标带（tabular-nums）+ Heatmap 热力图 + ProgressMeter 薄弱点发丝线排行。",
  },
  {
    code: "模板 F",
    name: "单栏配置页",
    pages: "设置、插件管理、账号档案",
    formula: "maxWidth={720} 单栏 + divide-y 分节 + 4 种唯一标准设置行（Switch / Segmented / InlineForm / ActionLink）。",
  },
  {
    code: "模板 G",
    name: "沉浸引导 / 鉴权页",
    pages: "Onboarding、登录、注册、服务器配置",
    formula: "隐藏壳层与底部双岛，居中单列聚焦流程。",
  },
] as const

const REDLINES = [
  {
    bad: "桌面列表、设置或学情块套 rounded-2xl border shadow-card 大卡片",
    good: "纯白 L1 画布上用 divide-y divide-line-light 1px 水平发丝线分隔",
  },
  {
    bad: "同时叠加边框与卡片阴影（Ghost Card）",
    good: "二选一：平铺容器只用 1px 线，L4 浮层只用 shadow-float",
  },
  {
    bad: "桌面壳体把左侧栏/右侧栏拆成多个圆角浮卡，或出现双 Tina 栏",
    good: "Codex 无缝底盘（无框左栏）+ 仅左上 14px 圆角的贴边白纸 + 右侧 1px 垂直细线分栏，全屏单对话流",
  },
  {
    bad: "在页面内容流标题或按钮上滥用 .liquid-glass 毛玻璃",
    good: "Liquid Glass 仅限移动端底部悬浮双岛与相机岛（含降透明度纯色兜底）",
  },
  {
    bad: "UI 动效写 transition: all、ease-in、scale(0) 进场或给 Ctrl+K 加慢动画",
    good: "高频 0ms、按压 100ms、进退按组件使用对应令牌，并支持减弱动态效果",
  },
  {
    bad: "组件内直接写颜色值或使用旧品牌名称",
    good: "全部消费 tokens.generated.css 语义类，术语严格遵守 CONTEXT.md",
  },
] as const

const DEMO_HEATMAP: HeatmapDay[] = Array.from({ length: 84 }, (_, idx) => {
  const date = new Date(Date.UTC(2026, 8, 22 + idx)).toISOString().slice(0, 10)
  const seconds = idx % 6 === 0 ? 0 : ((idx * 5 + 3) % 5) * 520
  return { date, seconds }
})

function ShowcaseSection({
  id,
  eyebrow,
  title,
  description,
  children,
}: {
  id: string
  eyebrow: string
  title: string
  description: string
  children: React.ReactNode
}) {
  return (
    <section id={id} className="scroll-mt-6 border-b border-line-light py-9">
      <div className="mb-6">
        <p className="text-[11px] font-semibold uppercase tracking-[0.06em] text-sea">{eyebrow}</p>
        <h2 className="mt-1 text-[20px] font-semibold tracking-[-0.018em] text-ink">{title}</h2>
        <p className="mt-1 text-[13.5px] leading-relaxed text-ink-soft">{description}</p>
      </div>
      {children}
    </section>
  )
}

export function DesignSystemPage() {
  const { resolvedTheme, setTheme } = useTheme()
  const navigate = useNavigate()
  const isDark = resolvedTheme === "dark"

  const [viewport, setViewport] = useState<ViewportPreset>("desktop")
  const [segTab, setSegTab] = useState<"all" | "papers" | "plans">("all")
  const [studyTier, setStudyTier] = useState<"gentle" | "normal" | "strict">("normal")
  const [blankRedoDemo, setBlankRedoDemo] = useState(true)
  const [switchDemo, setSwitchDemo] = useState(true)
  const [checkDemo, setCheckDemo] = useState(true)
  const [sheetOpen, setSheetOpen] = useState(false)
  const [islandTab, setIslandTab] = useState(0)
  const [searchValue, setSearchValue] = useState("")
  const [taskLimit, setTaskLimit] = useState("")

  const containerMax =
    viewport === "mobile" ? "max-w-[390px]" : viewport === "tablet" ? "max-w-[900px]" : "max-w-[1140px]"

  return (
    /* 活展板自身严格示范 Codex 无缝底盘壳层：L0 顶部条 + 无框左侧目录 + L1 贴右贴底、仅左上 14px 圆角的纯白展板 */
    <div className="flex h-full flex-col overflow-hidden bg-shell text-ink">
      {/* 顶部无缝工具条（与左栏共居 bg-shell） */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 bg-shell px-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm bg-action text-[13px] font-bold text-white">
            竹
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="truncate text-[14.5px] font-semibold tracking-[-0.015em] text-ink">
                竹渐 Design System · Apple HIG 活展板
              </span>
              <Badge variant="primary" size="sm">
                DEV ONLY
              </Badge>
            </div>
            <p className="hidden text-[11.5px] text-ink-disabled sm:block">
              Codex 无缝壳体 × 暗色明度阶梯 × 动效语义 · 与飞书 02.05.03 双向同步
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <div className="hidden items-center gap-0.5 rounded-full border border-line-light bg-paper-2 p-0.5 md:inline-flex">
            {(
              [
                { id: "desktop", label: "桌面", Icon: Monitor },
                { id: "tablet", label: "平板", Icon: Tablet },
                { id: "mobile", label: "手机 390", Icon: Smartphone },
              ] as const
            ).map(({ id, label, Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => setViewport(id)}
                className={cn(
                  "inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-[12px] font-medium transition-colors duration-150",
                  viewport === id ? "bg-surface text-ink shadow-xs" : "text-ink-soft hover:text-ink",
                )}
              >
                <Icon className="h-3.5 w-3.5" strokeWidth={1.8} />
                {label}
              </button>
            ))}
          </div>

          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="active:scale-[0.97]"
            onClick={() => setTheme(isDark ? "light" : "dark")}
          >
            {isDark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            {isDark ? "切浅色" : "切深色"}
          </Button>

          <a
            href={FEISHU_SPEC_URL}
            target="_blank"
            rel="noreferrer"
            className="inline-flex h-8 items-center gap-1.5 rounded-sm border border-line bg-surface px-3 text-[12.5px] font-medium text-ink transition-colors hover:bg-hover-soft active:scale-[0.97]"
          >
            飞书 02.05.03
            <ExternalLink className="h-3.5 w-3.5 text-ink-soft" />
          </a>
        </div>
      </header>

      {/* 下方 Codex 无缝架构：左侧无框目录 + 右侧贴右贴底、仅左上 14px 圆角的连续纯白主展板 */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <aside className="ios-scroll hidden w-[238px] shrink-0 flex-col overflow-y-auto bg-transparent px-3 pb-4 pt-1 lg:flex">
          <p className="px-2.5 pb-2 pt-1 text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-disabled">
            展板目录（无框底盘侧栏）
          </p>
          <nav className="space-y-0.5">
            {NAV_SECTIONS.map((s) => (
              <a
                key={s.id}
                href={`#${s.id}`}
                className="flex h-9 items-center rounded-[10px] px-2.5 text-[13.5px] text-ink-soft transition-colors duration-150 hover:bg-hover-soft hover:text-ink active:scale-[0.98]"
              >
                {s.label}
              </a>
            ))}
          </nav>

          <div className="mt-auto border-t border-line-light px-2.5 pt-4 text-[11.5px] leading-relaxed text-ink-disabled">
            <p className="font-medium text-ink-soft">唯一真相源</p>
            <code className="mt-1 block break-all text-[11px]">design-system/design-tokens.json</code>
            <code className="mt-0.5 block break-all text-[11px]">design-system/DESIGN.md</code>
          </div>
        </aside>

        <main className="ios-scroll min-w-0 flex-1 overflow-y-auto rounded-tl-[14px] border-t border-l border-line-light bg-surface px-5 pb-20 pt-2 sm:px-8 lg:px-10">
          <div className={cn("mx-auto w-full transition-[max-width] [transition-duration:var(--dur-push)] ease-fluid", containerMax)}>
            {/* 0. 同心几何与物理层级 */}
            <ShowcaseSection
              id="layers"
              eyebrow="SECTION 0 · CONCENTRICITY & PHYSICAL HIERARCHY"
              title="Apple 同心圆角语义 × 5 层物理层级铁律"
              description="直角（0px）= 贴窗骨架与行间发丝线；圆角（>0px）= 独立浮起面板与可交互对象，严格遵循 R_inner = max(0, R_outer - padding)。"
            >
              {/* 可视化同心圆角演示（严格按像素匹配外圆角 - 内边距 = 内圆角） */}
              <div className="mb-7 grid gap-4 md:grid-cols-3">
                <div className="rounded-workspace border border-line bg-surface-subtle p-1">
                  <div className="flex h-full flex-col justify-center rounded-[10px] border border-sea/35 bg-sea-subtle px-3.5 py-2.5">
                    <p className="text-[12.5px] font-semibold text-ink">桌面 L1 面板 → 导航项</p>
                    <p className="mt-0.5 font-mono text-[11.5px] text-sea">14px - 4px = 10px（完美同心）</p>
                  </div>
                </div>
                <div className="rounded-[20px] border border-line bg-ios-card p-1.5">
                  <div className="flex h-full flex-col justify-center rounded-[14px] border border-sea/35 bg-sea-subtle px-3.5 py-2.5">
                    <p className="text-[12.5px] font-semibold text-ink">手机 InsetGroup → 内嵌按钮</p>
                    <p className="mt-0.5 font-mono text-[11.5px] text-sea">20px - 6px = 14px（完美同心）</p>
                  </div>
                </div>
                <div className="rounded-full border border-line bg-paper-2 p-1.5">
                  <div className="flex h-full flex-col justify-center rounded-full border border-sea/35 bg-surface px-5 py-2.5 text-center">
                    <p className="text-[12.5px] font-semibold text-ink">胶囊容器 → 选中态</p>
                    <p className="mt-0.5 font-mono text-[11.5px] text-sea">full → full（四周等距 6px）</p>
                  </div>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-[13px]">
                  <thead>
                    <tr className="border-b border-line text-[12px] font-semibold text-ink-soft">
                      <th className="py-2.5 pr-4">层级</th>
                      <th className="py-2.5 pr-4">适用对象</th>
                      <th className="py-2.5 pr-4">背景</th>
                      <th className="py-2.5 pr-4">圆角</th>
                      <th className="py-2.5 pr-4">边框</th>
                      <th className="py-2.5 pr-4">阴影</th>
                      <th className="py-2.5">Z</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line-light">
                    {LAYER_RULES.map((row) => (
                      <tr key={row.layer} className="hover:bg-hover-soft/50">
                        <td className="whitespace-nowrap py-3 pr-4 font-semibold text-ink">{row.layer}</td>
                        <td className="py-3 pr-4 text-ink-soft">{row.target}</td>
                        <td className="whitespace-nowrap py-3 pr-4 font-mono text-[12px] text-sea">{row.bg}</td>
                        <td className="whitespace-nowrap py-3 pr-4 font-medium text-ink">{row.radius}</td>
                        <td className="py-3 pr-4 text-ink-soft">{row.border}</td>
                        <td className="py-3 pr-4 text-ink-soft">{row.shadow}</td>
                        <td className="whitespace-nowrap py-3 font-mono text-[12px] tabular-nums text-ink-soft">
                          {row.z}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </ShowcaseSection>

            {/* 1. Foundations */}
            <ShowcaseSection
              id="foundations"
              eyebrow="SECTION 1 · COLOR, DARK ELEVATION & DUAL TYPE RAMP"
              title="语义色板、暗色 3 级明度阶梯、4 级墨色与双端独立字阶"
              description="点击顶部「切深色」可观察 Apple Dark Mode 明度递增（Base → Primary → Elevated）与 4 级语义墨色层次。"
            >
              {/* 暗色 3 级明度阶梯 + 4 级墨色 */}
              <div className="mb-7 grid gap-4 md:grid-cols-2">
                <div className="rounded-lg border border-line-light p-4">
                  <p className="mb-3 text-[12px] font-semibold text-ink-soft">
                    Apple 表面明度阶梯（暗色下越高越亮）
                  </p>
                  <div className="grid grid-cols-3 gap-2 text-center text-[12px]">
                    <div className="rounded-sm border border-line bg-shell p-3">
                      <p className="font-semibold text-ink">1 · Base</p>
                      <p className="mt-0.5 font-mono text-[11px] text-ink-disabled">bg-shell</p>
                    </div>
                    <div className="rounded-sm border border-line bg-surface p-3">
                      <p className="font-semibold text-ink">2 · Primary</p>
                      <p className="mt-0.5 font-mono text-[11px] text-ink-disabled">bg-surface</p>
                    </div>
                    <div className="rounded-sm border border-line bg-surface-elevated p-3 shadow-xs">
                      <p className="font-semibold text-ink">3 · Elevated</p>
                      <p className="mt-0.5 font-mono text-[11px] text-ink-disabled">bg-surface-elevated</p>
                    </div>
                  </div>
                </div>

                <div className="rounded-lg border border-line-light p-4">
                  <p className="mb-3 text-[12px] font-semibold text-ink-soft">
                    Apple 4 级语义墨色（Label Hierarchy）
                  </p>
                  <div className="space-y-1.5 text-[13.5px]">
                    <p className="font-medium text-ink">Primary（100%）— 题干、标题与核心操作</p>
                    <p className="text-ink-soft">Secondary（68%）— 副标题与解释说明（WCAG AA）</p>
                    <p className="text-ink-disabled">Tertiary（52%）— 时间戳、页码与辅助图标（WCAG AA）</p>
                    <p className="text-ink-quaternary">Quaternary（仅占位）— 输入框占位符与纯装饰图标</p>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
                {COLOR_SWATCHES.map((sw) => (
                  <div key={sw.token} className="flex items-center gap-3 border-b border-line-light py-2.5">
                    <div className={cn("h-9 w-9 shrink-0 rounded-sm border border-line", sw.className)} />
                    <div className="min-w-0">
                      <p className="truncate text-[13px] font-medium text-ink">{sw.name}</p>
                      <p className="truncate font-mono text-[11px] text-ink-disabled">{sw.token}</p>
                      <p className="truncate text-[11px] text-ink-soft">{sw.note}</p>
                    </div>
                  </div>
                ))}
              </div>

              {/* 双端独立字阶对照表 */}
              <div className="mt-8 overflow-x-auto">
                <p className="mb-2.5 text-[12px] font-semibold text-ink-soft">
                  双端独立字阶基准（西文 SF Pro / Inter 优先 · 中文思源黑体/苹方 · 全数字 tabular-nums · 禁用 Light 300）
                </p>
                <table className="w-full border-collapse text-left text-[13px]">
                  <thead>
                    <tr className="border-b border-line text-[12px] font-semibold text-ink-soft">
                      <th className="py-2 pr-4">语义层级</th>
                      <th className="py-2 pr-4">桌面端</th>
                      <th className="py-2 pr-4">移动端</th>
                      <th className="py-2 pr-4">字重</th>
                      <th className="py-2 pr-4">字距 Tracking</th>
                      <th className="py-2">典型用途</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line-light">
                    {TYPE_RAMP.map((row) => (
                      <tr key={row.role}>
                        <td className="whitespace-nowrap py-2.5 pr-4 font-semibold text-ink">{row.role}</td>
                        <td className="whitespace-nowrap py-2.5 pr-4 font-mono text-[12px] text-ink-soft">{row.desktop}</td>
                        <td className="whitespace-nowrap py-2.5 pr-4 font-mono text-[12px] text-sea">{row.mobile}</td>
                        <td className="whitespace-nowrap py-2.5 pr-4 font-mono text-[12px] text-ink-soft">{row.weight}</td>
                        <td className="whitespace-nowrap py-2.5 pr-4 font-mono text-[12px] text-ink-soft">{row.track}</td>
                        <td className="py-2.5 text-ink-soft">{row.use}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* 44pt 触控热区 + 公式样张 */}
              <div className="mt-6 grid gap-6 border-t border-line-light pt-5 md:grid-cols-2">
                <div>
                  <p className="text-[12px] font-semibold text-ink-soft">长文 + KaTeX 公式光学样张（15px / 1.75）</p>
                  <div className="mt-2 text-[15px] leading-[1.75] text-ink">
                    <MarkdownWithMath>
                      {"构造辅助函数 $g(x) = f(x) - x^2$，由罗尔定理存在 $\\xi \\in (0, 1)$ 使得 $f'(\\xi) = 2\\xi$。"}
                    </MarkdownWithMath>
                  </div>
                </div>
                <div className="flex items-center gap-4">
                  <div className="flex h-[44px] w-[44px] shrink-0 items-center justify-center rounded-[10px] border border-dashed border-sea bg-sea-subtle text-[11px] font-mono font-semibold text-sea">
                    44pt
                  </div>
                  <div className="text-[12.5px] leading-relaxed text-ink-soft">
                    <p className="font-semibold text-ink">Apple 44×44pt 移动端最小触控热区铁律</p>
                    <p>图标视觉可为 18–20px，但移动端可点击热区必须撑满 44×44px，InsetRow 最小高度 52px。</p>
                  </div>
                </div>
              </div>
            </ShowcaseSection>

            {/* 2. Apple Three-Island Shell */}
            <ShowcaseSection
              id="shell"
              eyebrow="SECTION 2 · CODEX SEAMLESS SHELL & IOS 26 NAV"
              title="桌面 Codex 无缝壳体（1px 细线分栏）× 移动端 iOS 26 液态玻璃双岛"
              description="桌面顶栏与左侧栏无缝贴窗落于暖灰底盘（无框）；主画布与右侧 Tina/辅导栏共居同一张贴右贴底纯白纸面，仅左上角做 14px 单角圆角，内部用 1px 垂直细线切分。"
            >
              <div className="overflow-hidden rounded-lg border border-line-light bg-shell pt-2">
                <div className="grid min-h-[220px] grid-cols-1 md:grid-cols-[184px_1fr]">
                  <div className="flex flex-col justify-between bg-transparent p-2.5 text-[12px]">
                    <div className="space-y-1">
                      <div className="px-2 py-1 font-semibold text-ink">L0 无框左侧栏</div>
                      <div className="rounded-[10px] bg-active-nav px-2.5 py-1.5 font-medium text-ink">今日</div>
                      <div className="rounded-[10px] px-2.5 py-1.5 text-ink-soft">资料</div>
                      <div className="rounded-[10px] px-2.5 py-1.5 text-ink-soft">刷题</div>
                    </div>
                    <div className="border-t border-line-light pt-2 text-[11px] text-ink-disabled">
                      bg-shell · 无框贴边
                    </div>
                  </div>

                  <div className="grid grid-cols-1 overflow-hidden border-t border-line-light bg-surface md:grid-cols-[1fr_220px] md:rounded-tl-[14px] md:border-l">
                    <div className="p-4">
                      <PageHeader title="L1 主画布（仅左上 14px）" subtitle="贴右贴底连续白纸，内部内容流一律发丝线分隔">
                        <Button size="sm" variant="primary" onClick={() => setSheetOpen(true)}>
                          预览抽屉
                        </Button>
                      </PageHeader>
                      <div className="inline-flex items-center gap-1 rounded-full border border-line-light bg-paper-2 p-0.5">
                        {(
                          [
                            { id: "all", label: "全部资料" },
                            { id: "papers", label: "真题试卷" },
                            { id: "plans", label: "章节计划" },
                          ] as const
                        ).map((t) => (
                          <button
                            key={t.id}
                            type="button"
                            onClick={() => setSegTab(t.id)}
                            className={cn(
                              "h-7 rounded-full px-3 text-[12px] font-medium transition-colors duration-150",
                              segTab === t.id ? "bg-surface text-ink shadow-xs" : "text-ink-soft hover:text-ink",
                            )}
                          >
                            {t.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="flex flex-col justify-between border-t border-line-light bg-surface p-3 md:border-l md:border-t-0">
                      <div>
                        <div className="flex items-center justify-between border-b border-line-light pb-2">
                          <span className="text-[12.5px] font-semibold text-ink">L1 Tina 栏（1px 垂线）</span>
                          <X className="h-3.5 w-3.5 text-ink-disabled" />
                        </div>
                        <p className="mt-2.5 text-[12px] leading-relaxed text-ink-soft">
                          与主画布共居同一张白纸，零槽缝 1px 垂线分隔，无气泡纯白正文流。
                        </p>
                      </div>
                      <div className="mt-4 flex h-9 items-center justify-between rounded-full border border-line px-3 text-[11.5px] text-ink-disabled">
                        <span>问 Tina…</span>
                        <span className="flex h-6 w-6 items-center justify-center rounded-full bg-action text-white">
                          <ArrowUp className="h-3 w-3" />
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <div className="mt-5 rounded-[20px] border border-line-light bg-ios-grouped p-5">
                <div className="mb-3 flex items-center justify-between text-[12px] text-ink-soft">
                  <span className="font-medium text-ink">移动端 L4 · iOS 26 液态玻璃双岛（58px）</span>
                  <span>含 prefers-reduced-transparency 纯色降级</span>
                </div>
                <div className="mx-auto flex max-w-[360px] items-center gap-2.5">
                  <div className="liquid-glass relative flex h-[58px] flex-1 items-center rounded-full px-1.5">
                    <LiquidTabPill activeIndex={sheetOpen ? 3 : islandTab} />
                    {[
                      { label: "今日", Icon: Home },
                      { label: "资料", Icon: FolderOpen },
                      { label: "刷题", Icon: History },
                      { label: "伴读", Icon: Sparkles },
                    ].map(({ label, Icon }, index) => {
                      const active = index === (sheetOpen ? 3 : islandTab)
                      return (
                        <button
                          key={label}
                          type="button"
                          aria-pressed={index < 3 ? active : undefined}
                          aria-haspopup={index === 3 ? "dialog" : undefined}
                          aria-expanded={index === 3 ? sheetOpen : undefined}
                          onClick={() => index === 3 ? setSheetOpen(true) : setIslandTab(index)}
                          className={cn(
                            "relative flex h-[46px] min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-full text-[10.5px] font-medium transition-[color,transform] [transition-duration:var(--dur-micro)] ease-out-snappy active:scale-[0.96] motion-reduce:active:scale-100",
                            active ? "text-sea" : "text-ink-soft",
                          )}
                        >
                          <Icon className="h-[18px] w-[18px]" strokeWidth={active ? 2.1 : 1.7} />
                          <span className="leading-none">{label}</span>
                        </button>
                      )
                    })}
                  </div>
                  <button
                    type="button"
                    onClick={() => setSheetOpen(true)}
                    title="点击预览移动端 BottomSheet"
                    className="liquid-glass-camera flex h-[58px] w-[58px] shrink-0 items-center justify-center rounded-full text-action-foreground transition-transform [transition-duration:var(--dur-press-release)] ease-out-snappy active:scale-[0.93] active:[transition-duration:var(--dur-press)] motion-reduce:active:scale-100"
                  >
                    <Camera className="h-5 w-5" strokeWidth={2} />
                  </button>
                </div>
              </div>
            </ShowcaseSection>

            {/* 3. Motion Semantics */}
            <ShowcaseSection
              id="motion"
              eyebrow="SECTION 3 · MOTION"
              title="静水流体 · Still Fluidity"
              description="切到资料后打开详情并返回，可比较 Push、Pop 和 0px 的 Tab 切换。点击伴读可预览 Modal。"
            >
              <MotionPreview />
            </ShowcaseSection>

            {/* 4. Core Primitives */}
            <ShowcaseSection
              id="primitives"
              eyebrow="SECTION 4 · CORE PRIMITIVES"
              title="基础交互原语全状态矩阵"
              description="所有按钮、输入、徽章与可点击浮层均调用真实生产组件，支持实时点击验收。"
            >
              <div className="space-y-6">
                <div>
                  <p className="mb-2.5 text-[12px] font-medium text-ink-soft">Button 变体与按压反馈（active:scale-[0.97]）</p>
                  <div className="flex flex-wrap items-center gap-2.5">
                    <Tooltip>
                      <TooltipTrigger asChild><Button variant="primary" size="md" onClick={() => toast("已触发按钮反馈")}> 主按钮 Primary</Button></TooltipTrigger>
                      <TooltipContent>主按钮 Primary</TooltipContent>
                    </Tooltip>
                    <Tooltip>
                      <TooltipTrigger asChild><Button variant="secondary" size="md" onClick={() => toast("已触发按钮反馈")}> 次按钮 Secondary</Button></TooltipTrigger>
                      <TooltipContent>次按钮 Secondary</TooltipContent>
                    </Tooltip>
                    <Button variant="soft" size="md" onClick={() => toast("已触发按钮反馈")}> 柔和 Soft</Button>
                    <Button variant="ghost" size="md" onClick={() => toast("已触发按钮反馈")}> 文字 Ghost</Button>
                    <Button variant="danger" size="md" onClick={() => toast("已触发按钮反馈")}> 危险 Danger</Button>
                    <Button variant="primary" size="sm" onClick={() => toast("已触发按钮反馈")}> 小号 32px</Button>
                    <Button variant="primary" size="lg" onClick={() => toast("已触发按钮反馈")}> 大号 40px</Button>
                    <Button variant="primary" size="md" disabled>禁用态</Button>
                  </div>
                </div>

                <div className="grid gap-6 border-t border-line-light pt-5 md:grid-cols-2">
                  <div className="space-y-3">
                    <p className="text-[12px] font-medium text-ink-soft">输入与检索控件</p>
                    <Input placeholder="标准输入框（rounded-sm 8px）" />
                    <SearchInput
                      value={searchValue}
                      onChange={(e) => setSearchValue(e.target.value)}
                      placeholder="按资料名、真题或章节搜索…"
                    />
                    <div className="flex flex-wrap items-center gap-4 pt-1">
                      <label className="inline-flex items-center gap-2 text-[13px] text-ink">
                        <Switch checked={switchDemo} onCheckedChange={setSwitchDemo} />
                        <span>Switch ({switchDemo ? "开" : "关"})</span>
                      </label>
                      <label className="inline-flex items-center gap-2 text-[13px] text-ink">
                        <Checkbox checked={checkDemo} onCheckedChange={(v) => setCheckDemo(Boolean(v))} />
                        <span>Checkbox</span>
                      </label>
                    </div>
                  </div>

                  <div className="space-y-3">
                    <p className="text-[12px] font-medium text-ink-soft">徽章、进度条与骨架屏</p>
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="neutral">默认 Neutral</Badge>
                      <Badge variant="primary">雾青 Primary</Badge>
                      <Badge variant="success">已核销 Success</Badge>
                      <Badge variant="warning">解析中 Warning</Badge>
                      <Badge variant="danger">错题 Danger</Badge>
                      <Badge variant="ember">前置断点 Ember</Badge>
                    </div>
                    <Progress value={68} />
                    <div className="space-y-2 pt-1">
                      <Skeleton className="h-4 w-2/3" />
                      <Skeleton className="h-3 w-1/2" />
                    </div>
                  </div>
                </div>

                <div className="border-t border-line-light pt-5">
                  <p className="mb-2.5 text-[12px] font-medium text-ink-soft">
                    L4 浮层实测（点击直接打开真实 Radix / Sonner 组件）
                  </p>
                  <div className="flex flex-wrap items-center gap-2.5">
                    <Dialog>
                      <DialogTrigger asChild>
                        <Button variant="secondary" size="sm">打开 Dialog</Button>
                      </DialogTrigger>
                      <DialogContent>
                        <DialogHeader>
                          <DialogTitle>L4 居中模态框</DialogTitle>
                          <DialogDescription>
                            圆角 16px，暗色下使用 Elevated 明度层级，靠遮罩与 shadow-float 分离。
                          </DialogDescription>
                        </DialogHeader>
                        <DialogFooter>
                          <DialogClose asChild><Button variant="primary" size="sm">关闭预览</Button></DialogClose>
                        </DialogFooter>
                      </DialogContent>
                    </Dialog>

                    <AlertDialog>
                      <AlertDialogTrigger asChild>
                        <Button variant="secondary" size="sm">打开 AlertDialog</Button>
                      </AlertDialogTrigger>
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>结束确认框预览？</AlertDialogTitle>
                          <AlertDialogDescription>
                            确认与取消都会关闭这次组件演示。
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel>取消</AlertDialogCancel>
                          <AlertDialogAction>结束预览</AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>

                    <Popover>
                      <PopoverTrigger asChild><Button variant="secondary" size="sm">打开 Popover</Button></PopoverTrigger>
                      <PopoverContent className="text-small">浮层以按钮为锚点展开。</PopoverContent>
                    </Popover>

                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant="secondary" size="sm">打开 Dropdown</Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="start">
                        <DropdownMenuLabel>展示页主题</DropdownMenuLabel>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem onSelect={() => setTheme("light")}>浅色</DropdownMenuItem>
                        <DropdownMenuItem onSelect={() => setTheme("dark")}>深色</DropdownMenuItem>
                        <DropdownMenuItem onSelect={() => setTheme("system")}>跟随系统</DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>

                    <Button variant="secondary" size="sm" onClick={() => setSheetOpen(true)}>
                      打开 BottomSheet
                    </Button>

                    <Button
                      variant="soft"
                      size="sm"
                      onClick={() => toast.success("操作已完成（预览）")}
                    >
                      触发 Toast
                    </Button>
                  </div>
                </div>
              </div>
            </ShowcaseSection>

            {/* 5. Patterns & Lists */}
            <ShowcaseSection
              id="patterns"
              eyebrow="SECTION 5 · COMPOSABLE PATTERNS"
              title="桌面发丝线列表、移动端 InsetGroup 与 4 种唯一设置行"
              description="桌面列表与设置页统一采用 1px 水平发丝线（divide-y），移动端切换为 20px 圆角 InsetGroup（最小行高 52px）。"
            >
              <div className="grid gap-8 lg:grid-cols-2">
                <div>
                  <p className="mb-2 text-[12px] font-medium text-ink-soft">桌面 L2 · 标准发丝线列表行</p>
                  <div className="divide-y divide-line-light border-y border-line-light">
                    <div className="flex w-full items-center gap-3 px-2 py-3">
                      <FileText className="h-4 w-4 shrink-0 text-sea" strokeWidth={1.8} />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[14px] font-medium text-ink">
                          高等数学 · 第3章 微分中值定理与导数应用.pdf
                        </p>
                        <p className="mt-0.5 text-[12px] text-ink-disabled">68 页 · 更新于今天 08:15</p>
                      </div>
                      <DocumentPipelineBadge question_gen_status="completed" questionCount={42} size="sm" />
                    </div>

                    <div className="flex w-full items-center gap-3 px-2 py-3">
                      <Compass className="h-4 w-4 shrink-0 text-ember" strokeWidth={1.8} />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[14px] font-medium text-ink">
                          空白二刷：拉格朗日中值定理 4 道高频错题
                        </p>
                        <p className="mt-0.5 text-[12px] text-ink-disabled">独立复测达标后由服务端自动核销</p>
                      </div>
                      <span className="text-[12.5px] font-medium text-sea">待完成</span>
                    </div>

                    <div className="flex items-center gap-3 px-2 py-3">
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-success" strokeWidth={1.8} />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[14px] font-medium text-ink-soft">
                          2025 数学一真题卷 · 选填限时测复盘
                        </p>
                        <p className="mt-0.5 text-[12px] text-ink-disabled">已完成 3/3 道 · 复测独立正确率 100%</p>
                      </div>
                      <Badge variant="success" size="sm">已核销</Badge>
                    </div>
                  </div>
                </div>

                <div className="rounded-[20px] border border-line-light bg-ios-grouped p-4">
                  <InsetGroup title="移动端 L2-M · InsetGroup 分组卡" rightHint="rounded-[20px]">
                    <InsetRow
                      leading={<BookOpen className="h-4 w-4 text-sea" />}
                      title="微分中值定理讲义"
                      subtitle="第 2/5 关 · 42 题"
                    />
                    <InsetRow
                      leading={<History className="h-4 w-4 text-ember" />}
                      title="错题空白二刷"
                      subtitle="4 道待复测"
                      trailing={<Badge variant="ember" size="sm">优先</Badge>}
                    />
                    <InsetRow
                      leading={<Settings className="h-4 w-4 text-ink-soft" />}
                      title="默认开启空白二刷"
                      trailing={<Switch checked={blankRedoDemo} onCheckedChange={setBlankRedoDemo} />}
                      showChevron={false}
                    />
                  </InsetGroup>
                </div>
              </div>

              <div className="mt-8">
                <p className="mb-2 text-[12px] font-medium text-ink-soft">
                  模板 F · 4 种唯一标准设置行（禁止再在设置页塞三张大卡片）
                </p>
                <div className="max-w-[720px] divide-y divide-line-light border-y border-line-light">
                  <div className="flex items-center justify-between gap-4 py-3.5">
                    <div>
                      <p className="text-[14px] font-medium text-ink">1. SwitchRow · 默认开启空白二刷</p>
                      <p className="mt-0.5 text-[12.5px] text-ink-soft">
                        进入错题复测时隐藏历史耗时与历史辅导提示，提交后自动展开解析
                      </p>
                    </div>
                    <Switch checked={blankRedoDemo} onCheckedChange={setBlankRedoDemo} />
                  </div>

                  <div className="flex flex-col justify-between gap-3 py-3.5 sm:flex-row sm:items-center">
                    <div>
                      <p className="text-[14px] font-medium text-ink">2. SegmentedRow · 学习强度</p>
                      <p className="mt-0.5 text-[12.5px] text-ink-soft">
                        温柔（2~3 题）/ 标准（3~6 题）/ 严格（5~8 题），统一走紧凑分段控件
                      </p>
                    </div>
                    <div className="inline-flex w-fit shrink-0 items-center gap-0.5 rounded-full border border-line-light bg-paper-2 p-0.5">
                      {(
                        [
                          { id: "gentle", label: "温柔" },
                          { id: "normal", label: "标准" },
                          { id: "strict", label: "严格" },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setStudyTier(opt.id)}
                          className={cn(
                            "h-7 rounded-full px-3 text-[12px] font-medium transition-colors duration-150",
                            studyTier === opt.id ? "bg-surface text-ink shadow-xs" : "text-ink-soft hover:text-ink",
                          )}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-4 py-3.5">
                    <div>
                      <p className="text-[14px] font-medium text-ink">3. ActionLinkRow · 插件管理</p>
                      <p className="mt-0.5 text-[12.5px] text-ink-soft">查看客户端已安装的插件</p>
                    </div>
                    <Button asChild variant="secondary" size="sm">
                      <Link to="/plugins">打开插件</Link>
                    </Button>
                  </div>

                  <div className="py-3.5">
                    <p className="text-[14px] font-medium text-ink">4. InlineFormRow · 每日任务上限</p>
                    <form
                      className="mt-2.5 flex flex-wrap items-center gap-2.5"
                      onSubmit={(event) => {
                        event.preventDefault()
                        setTaskLimit(String(new FormData(event.currentTarget).get("task-limit") ?? ""))
                      }}
                    >
                      <Input name="task-limit" type="number" min={1} aria-label="预览任务上限" className="max-w-[240px]" placeholder="例如 3；留空不限制" />
                      <Button type="submit" variant="primary" size="sm">应用到预览</Button>
                      <output aria-live="polite" className="text-caption text-ink-soft">预览上限 {taskLimit || "不限"}</output>
                    </form>
                  </div>
                </div>
              </div>

              <div className="mt-8 grid gap-4 md:grid-cols-3">
                <EmptyState
                  icon={Inbox}
                  size="sm"
                  title="暂无错题记录"
                  description="完成一次刷题后，错题会自动归档到这里"
                  primaryAction={{ label: "去刷题", onClick: () => navigate("/practice") }}
                />
                <div className="space-y-3">
                  <InlineErrorCard message="学习记录加载失败，请检查本地服务连接。" compact />
                  <Alert>
                    <AlertCircle className="h-4 w-4" />
                    <AlertTitle>本地优先模式</AlertTitle>
                    <AlertDescription>数据已写入本机，联网后将自动与云端增量同步。</AlertDescription>
                  </Alert>
                </div>
                <div className="rounded-lg border border-line-light bg-surface-soft p-5 text-center">
                  <p className="text-[14px] font-medium text-ink">空白二刷历史辅导遮罩</p>
                  <p className="mt-1.5 text-[12.5px] leading-relaxed text-ink-soft">
                    已隐藏本题历史辅导与提示，方便独立作答。提交答案后将自动展开解析。
                  </p>
                  <details className="mt-3 text-caption text-ink-soft">
                    <summary className="cursor-pointer">查看示例辅导</summary>
                    <p className="mt-2">先检查函数在闭区间上的连续性，再检查区间内部是否可导。</p>
                  </details>
                </div>
              </div>
            </ShowcaseSection>

            {/* 6. Zhujian Domain Blocks */}
            <ShowcaseSection
              id="domain"
              eyebrow="SECTION 6 · ZHUJIAN DOMAIN BLOCKS"
              title="竹渐专属教育业务积木"
              description="AI 无气泡流式伴读、LaTeX 题干与空白二刷状态、文档流水线徽章、热力图与掌握度进度条。"
            >
              <div className="grid gap-8 lg:grid-cols-2">
                <div className="rounded-workspace border border-line-light bg-surface p-5">
                  <div className="mb-3 flex items-center justify-between border-b border-line-light pb-2.5">
                    <span className="text-[13px] font-semibold text-ink">Tina 无气泡流式正文标准体</span>
                    <ThinkingLabel active className="text-[11.5px] text-ink-disabled" />
                  </div>
                  <div className="space-y-3 text-[14px] leading-[1.78] text-ink">
                    <StreamingInk text={"先定位**前置断点**：观察结论 $f'(\\xi) = 2\\xi$，将 $\\xi$ 换回 $x$ 做不定积分即可得辅助函数 $g(x) = f(x) - x^2$。"} />
                    <div className="flex flex-wrap gap-2 pt-1">
                      <DocumentPipelineBadge segment_status="processing" size="sm" />
                      <DocumentPipelineBadge question_gen_status="processing" size="sm" />
                      <DocumentPipelineBadge question_gen_status="completed" questionCount={36} size="sm" />
                      <DocumentPipelineBadge segment_status="failed" size="sm" />
                    </div>
                  </div>
                </div>

                <div className="space-y-4">
                  <div className="grid grid-cols-3 divide-x divide-line-light border-y border-line-light py-3 text-center">
                    <div>
                      <p className="text-[20px] font-semibold tabular-nums text-ink">12 天</p>
                      <p className="text-[11.5px] text-ink-disabled">连续学习</p>
                    </div>
                    <div>
                      <p className="text-[20px] font-semibold tabular-nums text-sea">81.1%</p>
                      <p className="text-[11.5px] text-ink-disabled">复测独立正确率</p>
                    </div>
                    <div>
                      <p className="text-[20px] font-semibold tabular-nums text-ink">52 min</p>
                      <p className="text-[11.5px] text-ink-disabled">今日专注</p>
                    </div>
                  </div>
                  <Heatmap data={DEMO_HEATMAP} />
                  <div className="space-y-2.5">
                    <ProgressMeter label="拉格朗日中值定理（11/18）" value={61} />
                    <ProgressMeter label="特征值与相似对角化（17/20）" value={85} />
                  </div>
                </div>
              </div>
            </ShowcaseSection>

            {/* 7. 7 Canonical Page Archetypes */}
            <ShowcaseSection
              id="archetypes"
              eyebrow="SECTION 7 · 7 CANONICAL PAGE ARCHETYPES"
              title="全站 7 套标准页面模板（以后新页只按此排列组合）"
              description="任何新需求必须先指定归属模板 A~G，直接拼装上述现成积木，不允许凭感觉另造页面结构。"
            >
              <div className="divide-y divide-line-light border-y border-line-light">
                {PAGE_ARCHETYPES.map((item) => (
                  <div
                    key={item.code}
                    className="grid gap-2 py-3.5 sm:grid-cols-[160px_180px_1fr] sm:items-baseline"
                  >
                    <div className="flex items-center gap-2">
                      <Badge variant="primary" size="sm">{item.code}</Badge>
                      <span className="text-[14px] font-semibold text-ink">{item.name}</span>
                    </div>
                    <div className="text-[13px] font-medium text-sea">{item.pages}</div>
                    <p className="text-[13px] leading-relaxed text-ink-soft">{item.formula}</p>
                  </div>
                ))}
              </div>
            </ShowcaseSection>

            {/* 8. Hard Prohibitions */}
            <ShowcaseSection
              id="redlines"
              eyebrow="SECTION 8 · DO & DON'T REDLINES"
              title="6 条强制视觉与动效红线（反例 vs 正例）"
              description="同步写入 design-system/DESIGN.md 与飞书 02.05.03，作为代码审查与自动测试门禁。"
            >
              <div className="divide-y divide-line-light border-y border-line-light">
                {REDLINES.map((rule, idx) => (
                  <div key={idx} className="grid gap-3 py-3.5 md:grid-cols-2">
                    <div className="flex items-start gap-2.5 text-[13px] text-danger">
                      <X className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={2.2} />
                      <span>{rule.bad}</span>
                    </div>
                    <div className="flex items-start gap-2.5 text-[13px] text-success">
                      <Check className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={2.2} />
                      <span className="text-ink">{rule.good}</span>
                    </div>
                  </div>
                ))}
              </div>
            </ShowcaseSection>
          </div>
        </main>
      </div>

      <BottomSheet
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        title="L1 移动端原生 BottomSheet"
        subtitle="基于 Radix Dialog（焦点陷阱 + 34px 顶部圆角 · Fluid 280ms 进 / 200ms 退）"
      >
        <div className="space-y-3 py-2 text-[14px] leading-relaxed text-ink-soft">
          <p>移动端全局 Tina 伴读（TinaCompanionRail）使用此底部抽屉。资料伴读助手（ReadingAssistSidebar）使用从右侧覆盖正文的抽屉。</p>
          <div className="flex items-center gap-2 pt-2">
            <Button variant="primary" size="sm" onClick={() => setSheetOpen(false)}>
              知道了
            </Button>
          </div>
        </div>
      </BottomSheet>
    </div>
  )
}
export default DesignSystemPage
