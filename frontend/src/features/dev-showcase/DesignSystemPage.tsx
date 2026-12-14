import { useState } from "react"
import { useTheme } from "next-themes"
import {
  AlertCircle,
  ArrowUp,
  BookOpen,
  Camera,
  Check,
  CheckCircle2,
  ChevronRight,
  Compass,
  ExternalLink,
  FileText,
  FolderOpen,
  History,
  Home,
  Inbox,
  Monitor,
  Moon,
  RefreshCw,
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
import {
  Dialog,
  DialogContent,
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
import { cn } from "@/lib/utils"
import type { HeatmapDay } from "@/types"

const FEISHU_SPEC_URL = "https://icnkr8sz2ulf.feishu.cn/wiki/EbxFwgvBJijT9jk23IxcWFV2nwf"

type ViewportPreset = "desktop" | "tablet" | "mobile"

const NAV_SECTIONS = [
  { id: "layers", label: "0 · 物理层级铁律" },
  { id: "foundations", label: "1 · 色彩与字阶" },
  { id: "shell", label: "2 · 壳层与双端导航" },
  { id: "primitives", label: "3 · 基础交互原语" },
  { id: "patterns", label: "4 · 列表与设置模式" },
  { id: "domain", label: "5 · 竹渐业务积木" },
  { id: "archetypes", label: "6 · 7 套页面模板" },
  { id: "redlines", label: "7 · 6 条视觉红线" },
] as const

const COLOR_SWATCHES = [
  { name: "Shell 暖石外框", token: "--shell", className: "bg-shell", note: "L0 窗口与左侧栏" },
  { name: "Surface 纯白画布", token: "--surface", className: "bg-surface", note: "L1/L2 桌面主画布与贴边栏" },
  { name: "iOS Grouped 底面", token: "--ios-grouped", className: "bg-ios-grouped", note: "手机列表页暖灰底" },
  { name: "Hover Soft 悬停", token: "--hover-soft", className: "bg-hover-soft", note: "发丝线行悬停底色" },
  { name: "Action 主操作绿", token: "--action-bg", className: "bg-action", note: "唯一主焦动作（白字 AA）" },
  { name: "Sea 强调文字青", token: "--sea", className: "bg-sea", note: "链接、图标与高亮态" },
  { name: "Sea Subtle 浅雾底", token: "--sea-subtle", className: "bg-sea-subtle", note: "标签、轻选中背景" },
  { name: "Ember 暖橙警示", token: "--ember", className: "bg-ember", note: "1% 高危错题/前置断点" },
  { name: "Success 达标绿", token: "--success", className: "bg-success", note: "核销、同步成功" },
  { name: "Warning 处理黄", token: "--warning", className: "bg-warning", note: "解析中、需注意提示" },
  { name: "Danger 报错红", token: "--danger", className: "bg-danger", note: "错题、失败、危险操作" },
  { name: "Ink 主正文墨", token: "--ink", className: "bg-ink", note: "主标题与正文高对比" },
] as const

const RADIUS_SCALE = [
  { name: "none", px: "0px", use: "L0 外壳、L2 桌面贴边栏、L3 发丝线分区", cls: "rounded-none" },
  { name: "xs", px: "6px", use: "微标签、快捷键 Kbd", cls: "rounded-xs" },
  { name: "sm", px: "8px", use: "Button、Input、发丝线行 Hover", cls: "rounded-sm" },
  { name: "md", px: "10px", use: "Popover、Dropdown、Tooltip", cls: "rounded-md" },
  { name: "lg", px: "12px", use: "Alert、InlineError、空白二刷遮罩", cls: "rounded-lg" },
  { name: "workspace", px: "14px", use: "L1 主画布仅左上角圆角", cls: "rounded-tl-workspace" },
  { name: "xl", px: "16px", use: "Dialog / AlertDialog", cls: "rounded-xl" },
  { name: "ios-card", px: "20px", use: "移动端 InsetGroup 分组白卡", cls: "rounded-[20px]" },
  { name: "2xl", px: "22px", use: "首页居中伴读大输入框", cls: "rounded-2xl" },
  { name: "sheet", px: "34px", use: "移动端 BottomSheet 顶部圆角", cls: "rounded-t-sheet" },
  { name: "full", px: "9999px", use: "胶囊 Tab、Badge、聊天底栏、手机双岛", cls: "rounded-full" },
] as const

const LAYER_RULES = [
  {
    layer: "L0 外壳",
    target: "桌面窗框、254px 左侧栏",
    bg: "bg-shell",
    radius: "0px (直角)",
    border: "无",
    shadow: "无",
    z: "0",
  },
  {
    layer: "L1 主画布",
    target: "桌面纯白画布 / 手机底面",
    bg: "bg-surface / bg-ios-grouped",
    radius: "仅左上 14px",
    border: "左+上 1px line-light",
    shadow: "无",
    z: "10",
  },
  {
    layer: "L2 贴边分栏",
    target: "全局 Tina、刷题辅导、伴读助手、笔记目录",
    bg: "bg-surface",
    radius: "桌面 0px / 手机 Sheet 34px",
    border: "贴边侧 1px line-light",
    shadow: "无",
    z: "10 / 90",
  },
  {
    layer: "L3 桌面内容流",
    target: "所有列表、设置、任务、错题、学情分区",
    bg: "透出 bg-surface",
    radius: "0px (行 Hover 8px)",
    border: "divide-y 1px 水平发丝线",
    shadow: "无",
    z: "10",
  },
  {
    layer: "L3-M 手机分组卡",
    target: "移动端 InsetGroup 列表",
    bg: "bg-ios-card",
    radius: "20px",
    border: "极细 1px line-light",
    shadow: "无",
    z: "10",
  },
  {
    layer: "L4 交互容器",
    target: "输入框、按钮、胶囊 Tab、Alert、遮罩",
    bg: "bg-surface / 语义浅底",
    radius: "8 / 12 / 22 / full",
    border: "1px border-line",
    shadow: "仅首页大输入盒 shadow-xs",
    z: "10",
  },
  {
    layer: "L5 浮层与导航",
    target: "手机双岛液态玻璃、Dialog、Popover、Toast",
    bg: "liquid-glass / bg-surface",
    radius: "10 / 12 / 16 / full",
    border: "Dialog 禁强边框",
    shadow: "唯一允许 shadow-float",
    z: "45 / 50 / 60 / 100",
  },
] as const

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
    formula: "左侧纯白主画布 + 右侧 L2 全高直角贴边栏（rounded-none border-l，无气泡流）；手机切 Tab 或 BottomSheet。",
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
    formula: "隐藏导航壳层与底部双岛，居中单列聚焦流程。",
  },
] as const

const REDLINES = [
  {
    bad: "桌面列表、设置或学情块套 rounded-2xl border shadow-card 大卡片",
    good: "纯白 L1 画布上用 divide-y divide-line-light 1px 水平发丝线分隔",
  },
  {
    bad: "同时叠加边框与卡片阴影（Ghost Card）",
    good: "二选一：平铺容器只用 1px 线，L5 浮层只用 shadow-float",
  },
  {
    bad: "右侧 Tina / AI 辅导栏画圆角悬浮框 + 聊天气泡",
    good: "全高直角 rounded-none border-l 贴边 + 无气泡纯白正文流",
  },
  {
    bad: "在页面内容流标题或按钮上滥用 .liquid-glass 毛玻璃",
    good: "Liquid Glass 仅限移动端底部悬浮双岛与圆形相机岛，内容流用实心胶囊",
  },
  {
    bad: "设置页里部分项用横线、部分项突然冒出三张大卡片",
    good: "单栏配置页统一用 4 种标准设置行（学习强度改用 SegmentedRow）",
  },
  {
    bad: "页面手写裸 #HEX / rgba() 或残留「知序 / 智序 / 知拾」旧称",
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
    <section id={id} className="scroll-mt-20 border-b border-line-light py-10">
      <div className="mb-6">
        <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-sea">{eyebrow}</p>
        <h2 className="mt-1 text-[20px] font-semibold tracking-[-0.015em] text-ink">{title}</h2>
        <p className="mt-1 text-[13.5px] leading-relaxed text-ink-soft">{description}</p>
      </div>
      {children}
    </section>
  )
}

export function DesignSystemPage() {
  const { resolvedTheme, setTheme } = useTheme()
  const isDark = resolvedTheme === "dark"

  const [viewport, setViewport] = useState<ViewportPreset>("desktop")
  const [segTab, setSegTab] = useState<"all" | "papers" | "plans">("all")
  const [studyTier, setStudyTier] = useState<"gentle" | "normal" | "strict">("normal")
  const [blankRedoDemo, setBlankRedoDemo] = useState(true)
  const [switchDemo, setSwitchDemo] = useState(true)
  const [checkDemo, setCheckDemo] = useState(true)
  const [sheetOpen, setSheetOpen] = useState(false)
  const [searchValue, setSearchValue] = useState("")

  const containerMax =
    viewport === "mobile" ? "max-w-[390px]" : viewport === "tablet" ? "max-w-[900px]" : "max-w-[1160px]"

  return (
    <div className="min-h-screen bg-shell text-ink">
      {/* 顶部固定控制栏：浅/深切换 + 视口切换 + 飞书双向指针 */}
      <header className="sticky top-0 z-40 border-b border-line-light bg-shell/95 backdrop-blur-sm">
        <div className="mx-auto flex h-14 max-w-[1440px] items-center justify-between gap-3 px-4 lg:px-6">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm bg-action text-[13px] font-bold text-white">
              竹
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="truncate text-[14.5px] font-semibold text-ink">
                  竹渐 Design System · 活展板
                </span>
                <Badge variant="primary" size="sm">
                  DEV ONLY
                </Badge>
              </div>
              <p className="hidden text-[11.5px] text-ink-disabled sm:block">
                design-system/DESIGN.md × design-tokens.json × 飞书 02.05.03 双向同步标尺
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {/* 视口模拟切换 */}
            <div className="hidden items-center gap-0.5 rounded-full border border-line-light bg-surface p-0.5 md:inline-flex">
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
                    "inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-[12px] font-medium transition-colors",
                    viewport === id ? "bg-active-nav text-ink" : "text-ink-soft hover:text-ink",
                  )}
                >
                  <Icon className="h-3.5 w-3.5" strokeWidth={1.8} />
                  {label}
                </button>
              ))}
            </div>

            {/* 浅/深切换 */}
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setTheme(isDark ? "light" : "dark")}
            >
              {isDark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
              {isDark ? "切浅色" : "切深色"}
            </Button>

            {/* 飞书正本双向指针 */}
            <a
              href={FEISHU_SPEC_URL}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-8 items-center gap-1.5 rounded-sm border border-line bg-surface px-3 text-[12.5px] font-medium text-ink transition-colors hover:bg-hover-soft"
            >
              飞书 02.05.03
              <ExternalLink className="h-3.5 w-3.5 text-ink-soft" />
            </a>
          </div>
        </div>
      </header>

      <div className="mx-auto flex max-w-[1440px]">
        {/* 左侧目录栏（L0 暖石直边） */}
        <aside className="sticky top-14 hidden h-[calc(100vh-3.5rem)] w-[232px] shrink-0 overflow-y-auto px-3 py-6 lg:block">
          <p className="px-2.5 pb-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-disabled">
            展板目录
          </p>
          <nav className="space-y-0.5">
            {NAV_SECTIONS.map((s) => (
              <a
                key={s.id}
                href={`#${s.id}`}
                className="flex h-9 items-center rounded-sm px-2.5 text-[13.5px] text-ink-soft transition-colors hover:bg-hover-soft hover:text-ink"
              >
                {s.label}
              </a>
            ))}
          </nav>

          <div className="mt-6 border-t border-line-light px-2.5 pt-4 text-[12px] leading-relaxed text-ink-disabled">
            <p className="font-medium text-ink-soft">唯一真相源路径</p>
            <code className="mt-1 block break-all text-[11px]">design-system/design-tokens.json</code>
            <code className="mt-0.5 block break-all text-[11px]">design-system/DESIGN.md</code>
          </div>
        </aside>

        {/* 右侧 L1 纯白画布 */}
        <main className="min-w-0 flex-1 rounded-tl-workspace border-l border-line-light bg-surface px-5 pb-20 pt-6 sm:px-8 lg:px-10">
          <div className={cn("mx-auto w-full transition-all duration-200", containerMax)}>
            {/* 0. 物理层级铁律 */}
            <ShowcaseSection
              id="layers"
              eyebrow="SECTION 0 · PHYSICAL HIERARCHY"
              title="5 层物理层级铁律（圆角 / 边框 / 阴影 / Z-Index）"
              description="全站所有元素严格落入 L0~L5，禁止跨层混搭。桌面默认发丝线不用大卡片，所有右侧 AI 栏强制全高直角贴边。"
            >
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
              eyebrow="SECTION 1 · FOUNDATIONS"
              title="语义色板、字阶、圆角与公式样张"
              description="以下色卡直接读取运行时 CSS 变量（tokens.generated.css），点击顶部「切深色」可即时核验双模式。"
            >
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
                {COLOR_SWATCHES.map((sw) => (
                  <div key={sw.token} className="flex items-center gap-3 border-b border-line-light py-2.5">
                    <div
                      className={cn(
                        "h-9 w-9 shrink-0 rounded-sm border border-line",
                        sw.className,
                      )}
                    />
                    <div className="min-w-0">
                      <p className="truncate text-[13px] font-medium text-ink">{sw.name}</p>
                      <p className="truncate font-mono text-[11px] text-ink-disabled">{sw.token}</p>
                      <p className="truncate text-[11px] text-ink-soft">{sw.note}</p>
                    </div>
                  </div>
                ))}
              </div>

              <div className="mt-8 grid gap-8 lg:grid-cols-2">
                {/* 字阶 */}
                <div className="divide-y divide-line-light">
                  <div className="pb-3">
                    <span className="text-[11px] font-mono text-ink-disabled">Display · 28px Bold</span>
                    <p className="mt-1 font-serif text-[28px] font-semibold tracking-[-0.02em] text-ink">
                      今天想攻克哪一道题？
                    </p>
                  </div>
                  <div className="py-3">
                    <span className="text-[11px] font-mono text-ink-disabled">PageTitle · 22px SemiBold</span>
                    <p className="mt-1 text-[22px] font-semibold tracking-[-0.015em] text-ink">
                      高等数学 · 微分中值定理与导数应用
                    </p>
                  </div>
                  <div className="py-3">
                    <span className="text-[11px] font-mono text-ink-disabled">Body · 15px / 1.75 + KaTeX</span>
                    <div className="mt-1 text-[15px] leading-[1.75] text-ink">
                      <MarkdownWithMath>
                        {"构造辅助函数 $g(x) = f(x) - x^2$，由罗尔定理存在 $\\xi \\in (0, 1)$ 使得 $f'(\\xi) = 2\\xi$。"}
                      </MarkdownWithMath>
                    </div>
                  </div>
                  <div className="pt-3">
                    <span className="text-[11px] font-mono text-ink-disabled">Tabular Numbers · 等宽数字</span>
                    <p className="mt-1 font-mono text-[14px] tabular-nums text-ink-soft">
                      连续 12 天 · 独立复测正确率 81.1% · 已核销 3/3 项
                    </p>
                  </div>
                </div>

                {/* 圆角标尺 */}
                <div className="divide-y divide-line-light">
                  {RADIUS_SCALE.map((r) => (
                    <div key={r.name} className="flex items-center gap-3 py-2">
                      <div
                        className={cn(
                          "h-7 w-11 shrink-0 border border-sea/45 bg-sea-subtle",
                          r.cls,
                        )}
                      />
                      <span className="w-24 shrink-0 font-mono text-[12px] font-medium text-ink">
                        {r.name} ({r.px})
                      </span>
                      <span className="text-[12.5px] text-ink-soft">{r.use}</span>
                    </div>
                  ))}
                </div>
              </div>
            </ShowcaseSection>

            {/* 2. Shell & Dual Navigation */}
            <ShowcaseSection
              id="shell"
              eyebrow="SECTION 2 · SURFACE & SHELL"
              title="桌面三栏无框壳层 × 移动端 iOS 26 双岛导航"
              description="左侧 L0 暖石直边、中间 L1 左上 14px 纯白画布、右侧 L2 全高直角贴边 Tina 栏；移动端为 Grouped Inset + 液态玻璃双岛。"
            >
              {/* 桌面缩略实景 */}
              <div className="overflow-hidden border border-line bg-shell">
                <div className="grid min-h-[220px] grid-cols-1 md:grid-cols-[180px_1fr_220px]">
                  <div className="flex flex-col justify-between p-3 text-[12px]">
                    <div className="space-y-1">
                      <div className="px-2 py-1 font-semibold text-ink">L0 左侧暖石栏</div>
                      <div className="rounded-sm bg-active-nav px-2 py-1.5 font-medium text-ink">今日</div>
                      <div className="rounded-sm px-2 py-1.5 text-ink-soft">资料</div>
                      <div className="rounded-sm px-2 py-1.5 text-ink-soft">刷题</div>
                    </div>
                    <div className="border-t border-line-light pt-2 text-[11px] text-ink-disabled">
                      rounded-none · bg-shell
                    </div>
                  </div>

                  <div className="border-l border-t border-line-light bg-surface p-4 md:rounded-tl-workspace">
                    <PageHeader title="L1 纯白主画布" subtitle="仅左上角 rounded-tl-workspace (14px)，内部用发丝线分隔">
                      <Button size="sm" variant="primary">
                        主操作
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
                            "h-7 rounded-full px-3 text-[12px] font-medium transition-colors",
                            segTab === t.id ? "bg-surface text-ink shadow-xs" : "text-ink-soft hover:text-ink",
                          )}
                        >
                          {t.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* L2 右侧直角贴边栏 */}
                  <div className="flex flex-col justify-between rounded-none border-l border-line-light bg-surface p-3">
                    <div>
                      <div className="flex items-center justify-between border-b border-line-light pb-2">
                        <span className="text-[12.5px] font-semibold text-ink">L2 Tina 伴读栏</span>
                        <X className="h-3.5 w-3.5 text-ink-disabled" />
                      </div>
                      <p className="mt-2.5 text-[12px] leading-relaxed text-ink-soft">
                        全高直角贴边（<code className="text-[11px]">rounded-none</code>），无气泡纯白正文流。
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

              {/* 移动端 iOS 26 双岛导航实景 */}
              <div className="mt-5 rounded-[20px] border border-line-light bg-ios-grouped p-5">
                <div className="mb-3 flex items-center justify-between text-[12px] text-ink-soft">
                  <span className="font-medium text-ink">移动端 L5 · iOS 26 液态玻璃双岛（58px）</span>
                  <span>仅限底部悬浮导航，严禁放进内容流</span>
                </div>
                <div className="mx-auto flex max-w-[360px] items-center gap-2.5">
                  <div className="liquid-glass flex h-[58px] flex-1 items-center justify-around rounded-full px-2">
                    {[
                      { label: "今日", Icon: Home, active: true },
                      { label: "资料", Icon: FolderOpen, active: false },
                      { label: "刷题", Icon: History, active: false },
                      { label: "伴读", Icon: Sparkles, active: false },
                    ].map(({ label, Icon, active }) => (
                      <div
                        key={label}
                        className={cn(
                          "flex flex-col items-center justify-center rounded-full px-3.5 py-1.5 text-[10.5px] font-medium",
                          active ? "bg-[var(--glass-pill-active)] text-sea" : "text-ink-soft",
                        )}
                      >
                        <Icon className="h-[18px] w-[18px]" strokeWidth={active ? 2.1 : 1.7} />
                        <span className="mt-0.5">{label}</span>
                      </div>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={() => setSheetOpen(true)}
                    title="点击预览移动端 BottomSheet"
                    className="liquid-glass-camera flex h-[58px] w-[58px] shrink-0 items-center justify-center rounded-full text-white"
                  >
                    <Camera className="h-5 w-5" strokeWidth={2} />
                  </button>
                </div>
              </div>
            </ShowcaseSection>

            {/* 3. Core Primitives */}
            <ShowcaseSection
              id="primitives"
              eyebrow="SECTION 3 · CORE PRIMITIVES"
              title="基础交互原语全状态矩阵"
              description="所有按钮、输入、徽章与可点击浮层均调用真实生产组件，支持实时点击验收。"
            >
              <div className="space-y-6">
                {/* Buttons */}
                <div>
                  <p className="mb-2.5 text-[12px] font-medium text-ink-soft">Button 变体与尺寸</p>
                  <div className="flex flex-wrap items-center gap-2.5">
                    <Button variant="primary" size="md">
                      主按钮 Primary
                    </Button>
                    <Button variant="secondary" size="md">
                      次按钮 Secondary
                    </Button>
                    <Button variant="soft" size="md">
                      柔和 Soft
                    </Button>
                    <Button variant="ghost" size="md">
                      文字 Ghost
                    </Button>
                    <Button variant="danger" size="md">
                      危险 Danger
                    </Button>
                    <Button variant="primary" size="sm">
                      小号 32px
                    </Button>
                    <Button variant="primary" size="lg">
                      大号 40px
                    </Button>
                    <Button variant="primary" size="md" disabled>
                      禁用态
                    </Button>
                  </div>
                </div>

                {/* Badges & Controls */}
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

                {/* Interactive Overlays */}
                <div className="border-t border-line-light pt-5">
                  <p className="mb-2.5 text-[12px] font-medium text-ink-soft">
                    L5 浮层实测（点击直接打开真实 Radix / Sonner 组件）
                  </p>
                  <div className="flex flex-wrap items-center gap-2.5">
                    <Dialog>
                      <DialogTrigger asChild>
                        <Button variant="secondary" size="sm">
                          打开 Dialog
                        </Button>
                      </DialogTrigger>
                      <DialogContent>
                        <DialogHeader>
                          <DialogTitle>L5 居中模态框</DialogTitle>
                          <DialogDescription>
                            圆角 16px，靠背景遮罩与 shadow-float 分离层级，不叠粗外框。
                          </DialogDescription>
                        </DialogHeader>
                        <DialogFooter>
                          <Button variant="primary" size="sm">
                            确认
                          </Button>
                        </DialogFooter>
                      </DialogContent>
                    </Dialog>

                    <AlertDialog>
                      <AlertDialogTrigger asChild>
                        <Button variant="secondary" size="sm">
                          打开 AlertDialog
                        </Button>
                      </AlertDialogTrigger>
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>确认清理本地图片缓存？</AlertDialogTitle>
                          <AlertDialogDescription>
                            仅移除本地缓存图，不影响已提交的判分与错题记录。
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel>取消</AlertDialogCancel>
                          <AlertDialogAction>确认清理</AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>

                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant="secondary" size="sm">
                          打开 Dropdown
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="start">
                        <DropdownMenuLabel>资料快捷操作</DropdownMenuLabel>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem>进入精读伴读</DropdownMenuItem>
                        <DropdownMenuItem>查看本书知识图谱</DropdownMenuItem>
                        <DropdownMenuItem>开始空白二刷</DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>

                    <Button variant="secondary" size="sm" onClick={() => setSheetOpen(true)}>
                      打开 BottomSheet
                    </Button>

                    <Button
                      variant="soft"
                      size="sm"
                      onClick={() => toast.success("已同步最新学习进度与 Token 配置")}
                    >
                      触发 Toast
                    </Button>
                  </div>
                </div>
              </div>
            </ShowcaseSection>

            {/* 4. Patterns & Lists */}
            <ShowcaseSection
              id="patterns"
              eyebrow="SECTION 4 · COMPOSABLE PATTERNS"
              title="桌面发丝线列表、移动端 InsetGroup 与 4 种唯一设置行"
              description="终结卡片与横线混搭：桌面列表与设置页全部采用 1px 发丝线（divide-y），移动端切为 InsetGroup。"
            >
              <div className="grid gap-8 lg:grid-cols-2">
                {/* 桌面 4 种标准列表行 */}
                <div>
                  <p className="mb-2 text-[12px] font-medium text-ink-soft">桌面 L3 · 标准发丝线列表行</p>
                  <div className="divide-y divide-line-light border-y border-line-light">
                    <button
                      type="button"
                      className="flex w-full items-center gap-3 rounded-sm px-2 py-3 text-left transition-colors hover:bg-hover-soft"
                    >
                      <FileText className="h-4 w-4 shrink-0 text-sea" strokeWidth={1.8} />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[14px] font-medium text-ink">
                          高等数学 · 第3章 微分中值定理与导数应用.pdf
                        </p>
                        <p className="mt-0.5 text-[12px] text-ink-disabled">68 页 · 更新于今天 08:15</p>
                      </div>
                      <DocumentPipelineBadge question_gen_status="completed" questionCount={42} size="sm" />
                      <ChevronRight className="h-4 w-4 text-ink-disabled" />
                    </button>

                    <button
                      type="button"
                      className="flex w-full items-center gap-3 rounded-sm px-2 py-3 text-left transition-colors hover:bg-hover-soft"
                    >
                      <Compass className="h-4 w-4 shrink-0 text-ember" strokeWidth={1.8} />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[14px] font-medium text-ink">
                          空白二刷：拉格朗日中值定理 4 道高频错题
                        </p>
                        <p className="mt-0.5 text-[12px] text-ink-disabled">独立复测达标后由服务端自动核销</p>
                      </div>
                      <span className="text-[12.5px] font-medium text-sea">去完成</span>
                    </button>

                    <div className="flex items-center gap-3 px-2 py-3">
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-success" strokeWidth={1.8} />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[14px] font-medium text-ink-soft">
                          2025 数学一真题卷 · 选填限时测复盘
                        </p>
                        <p className="mt-0.5 text-[12px] text-ink-disabled">已完成 3/3 道 · 独立复测正确率 100%</p>
                      </div>
                      <Badge variant="success" size="sm">
                        已核销
                      </Badge>
                    </div>
                  </div>
                </div>

                {/* 移动端 InsetGroup */}
                <div className="rounded-[20px] border border-line-light bg-ios-grouped p-4">
                  <InsetGroup title="移动端 L3-M · InsetGroup 分组卡" rightHint="rounded-[20px]">
                    <InsetRow
                      leading={<BookOpen className="h-4 w-4 text-sea" />}
                      title="微分中值定理讲义"
                      subtitle="第 2/5 关 · 42 题"
                      onClick={() => toast("点击了移动端 InsetRow")}
                    />
                    <InsetRow
                      leading={<History className="h-4 w-4 text-ember" />}
                      title="错题空白二刷"
                      subtitle="4 道待复测"
                      trailing={<Badge variant="ember" size="sm">优先</Badge>}
                      onClick={() => toast("打开错题空白二刷")}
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

              {/* 4 种唯一标准设置行 */}
              <div className="mt-8">
                <p className="mb-2 text-[12px] font-medium text-ink-soft">
                  模板 F · 4 种唯一标准设置行（禁止再在设置页塞三张大卡片）
                </p>
                <div className="max-w-[720px] divide-y divide-line-light border-y border-line-light">
                  {/* 1. SwitchRow */}
                  <div className="flex items-center justify-between gap-4 py-3.5">
                    <div>
                      <p className="text-[14px] font-medium text-ink">1. SwitchRow · 默认开启空白二刷</p>
                      <p className="mt-0.5 text-[12.5px] text-ink-soft">
                        进入错题复测时隐藏历史耗时与历史辅导提示，提交后自动展开解析
                      </p>
                    </div>
                    <Switch checked={blankRedoDemo} onCheckedChange={setBlankRedoDemo} />
                  </div>

                  {/* 2. SegmentedRow */}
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
                            "h-7 rounded-full px-3 text-[12px] font-medium transition-colors",
                            studyTier === opt.id ? "bg-surface text-ink shadow-xs" : "text-ink-soft hover:text-ink",
                          )}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* 3. ActionLinkRow */}
                  <div className="flex items-center justify-between gap-4 py-3.5">
                    <div>
                      <p className="text-[14px] font-medium text-ink">3. ActionLinkRow · 云端同步与插件管理</p>
                      <p className="mt-0.5 text-[12.5px] text-ink-soft">已同步至最新 · 待上传 0 条</p>
                    </div>
                    <Button variant="secondary" size="sm">
                      <RefreshCw className="h-3.5 w-3.5" />
                      立即同步
                    </Button>
                  </div>

                  {/* 4. InlineFormRow */}
                  <div className="py-3.5">
                    <p className="text-[14px] font-medium text-ink">4. InlineFormRow · 每日任务上限</p>
                    <div className="mt-2.5 flex flex-wrap items-center gap-2.5">
                      <Input className="max-w-[240px]" placeholder="例如 3；留空不限制" />
                      <Button variant="primary" size="sm">
                        保存
                      </Button>
                    </div>
                  </div>
                </div>
              </div>

              {/* 三态兜底 */}
              <div className="mt-8 grid gap-4 md:grid-cols-3">
                <EmptyState
                  icon={Inbox}
                  size="sm"
                  title="暂无错题记录"
                  description="完成一次刷题后，错题会自动归档到这里"
                  primaryAction={{ label: "去刷题", onClick: () => toast("跳转刷题大厅") }}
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
                  <Button variant="secondary" size="sm" className="mt-3">
                    展开历史辅导
                  </Button>
                </div>
              </div>
            </ShowcaseSection>

            {/* 5. Zhujian Domain Blocks */}
            <ShowcaseSection
              id="domain"
              eyebrow="SECTION 5 · ZHUJIAN DOMAIN BLOCKS"
              title="竹渐专属教育业务积木"
              description="AI 无气泡流式伴读、LaTeX 题干与空白二刷状态、文档流水线徽章、热力图与掌握度进度条。"
            >
              <div className="grid gap-8 lg:grid-cols-2">
                {/* Tina 无气泡伴读流 */}
                <div className="rounded-none border-l border-line-light pl-5">
                  <div className="mb-3 flex items-center justify-between">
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

                {/* 学情指标 + 热力图 + 掌握度 */}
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

            {/* 6. 7 Canonical Page Archetypes */}
            <ShowcaseSection
              id="archetypes"
              eyebrow="SECTION 6 · 7 CANONICAL PAGE ARCHETYPES"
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
                      <Badge variant="primary" size="sm">
                        {item.code}
                      </Badge>
                      <span className="text-[14px] font-semibold text-ink">{item.name}</span>
                    </div>
                    <div className="text-[13px] font-medium text-sea">{item.pages}</div>
                    <p className="text-[13px] leading-relaxed text-ink-soft">{item.formula}</p>
                  </div>
                ))}
              </div>
            </ShowcaseSection>

            {/* 7. Hard Prohibitions */}
            <ShowcaseSection
              id="redlines"
              eyebrow="SECTION 7 · DO & DON'T REDLINES"
              title="6 条强制视觉红线（反例 vs 正例）"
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

      {/* 移动端 BottomSheet 实测 */}
      <BottomSheet
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        title="L2 移动端原生 BottomSheet"
        subtitle="基于 Radix Dialog（焦点陷阱 + 滚动锁定 + 34px 顶部圆角）"
      >
        <div className="space-y-3 py-2 text-[14px] leading-relaxed text-ink-soft">
          <p>移动端所有伴读、拍题与筛选面板统一走此组件，绝不在手机端弹出桌面居中 Modal。</p>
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
