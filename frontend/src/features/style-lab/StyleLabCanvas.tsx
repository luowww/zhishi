import { useState, type CSSProperties } from "react"
import {
  ArrowRight,
  BarChart3,
  BookOpen,
  Check,
  CheckCircle2,
  Clock,
  FileText,
  Flame,
  FolderOpen,
  Home,
  Layers,
  ListTodo,
  MessageSquare,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Settings,
  SlidersHorizontal,
  Sparkles,
  TrendingUp,
  AlertCircle,
} from "lucide-react"
import { contrastRatio, type ResolvedStyleConfig } from "./tokens"

export type PreviewViewport = "desktop" | "tablet" | "mobile"

interface StyleLabCanvasProps {
  config: ResolvedStyleConfig
  viewport: PreviewViewport
  showAnnotations: boolean
  compactPreview?: boolean
  showRuler?: boolean
}

function TierTag({
  show,
  label,
  config,
  tone = "neutral",
}: {
  show: boolean
  label: string
  config: ResolvedStyleConfig
  tone?: "neutral" | "brand" | "onAnchor"
}) {
  if (!show) return null
  const { colors, typographySpec } = config
  const style: CSSProperties =
    tone === "onAnchor"
      ? {
          backgroundColor: "rgba(255,255,255,0.14)",
          color: colors.anchorFg ?? "#FFFFFF",
          borderColor: "rgba(255,255,255,0.22)",
          fontFamily: typographySpec.fontMono,
        }
      : tone === "brand"
        ? {
            backgroundColor: colors.brandSoft,
            color: colors.brandInk,
            borderColor: colors.border,
            fontFamily: typographySpec.fontMono,
          }
        : {
            backgroundColor: colors.surfaceSubtle,
            color: colors.textSecondary,
            borderColor: colors.border,
            fontFamily: typographySpec.fontMono,
          }

  return (
    <span
      className="pointer-events-none inline-flex items-center px-1.5 py-0.5 text-[10px] font-medium leading-none border rounded-[4px] select-none shrink-0"
      style={style}
    >
      {label}
    </span>
  )
}

const NAV_PRIMARY = [
  { id: "home", label: "首页", icon: Home, active: true },
  { id: "tina", label: "Tina", icon: MessageSquare, active: false },
  { id: "study", label: "学习", icon: BookOpen, active: false },
  { id: "materials", label: "资料", icon: FolderOpen, active: false },
  { id: "notes", label: "笔记", icon: FileText, active: false },
]

const NAV_SECONDARY = [
  { id: "tasks", label: "任务", icon: ListTodo },
  { id: "analytics", label: "进度", icon: BarChart3 },
  { id: "settings", label: "设置", icon: Settings },
]

const SAMPLE_TASKS = [
  {
    id: "t1",
    title: "高数18讲 · 第 1 讲 极限定义闯关",
    meta: "关卡学习 · 4/4 题已通过",
    badge: "已验收",
    status: "done" as const,
  },
  {
    id: "t2",
    title: "刷 10 道等价无穷小与间断点专项题",
    meta: "来源《高数18讲》· 预计 15 分钟 · 针对前置断点",
    badge: "优先行动",
    status: "active" as const,
  },
  {
    id: "t3",
    title: "复盘 2 道中值定理错题并记录思路",
    meta: "关联历史错题 2 道 · 自动校验笔记更新",
    badge: "待完成",
    status: "pending" as const,
  },
]

const QUIZ_OPTIONS = [
  { key: "A", text: "x = 0 为可去间断点，x = 1 为跳跃间断点", state: "default" as const },
  { key: "B", text: "仅 x = 1 为第一类跳跃间断点", state: "selected" as const },
  { key: "C", text: "x = 1 为跳跃间断点，x = -1 为可去间断点", state: "correct" as const },
  { key: "D", text: "f(x) 在全体实数域上连续", state: "wrong" as const },
]

export function StyleLabCanvas({
  config,
  viewport,
  showAnnotations,
  compactPreview = false,
  showRuler = true,
}: StyleLabCanvasProps) {
  const [selectedOption, setSelectedOption] = useState<string>("B")
  const [syncOpen, setSyncOpen] = useState(false)
  const [sampleQuery, setSampleQuery] = useState("函数极限")

  const { colors, shadows, radius, elevationSpec, typographySpec, mode } = config
  const isMobile = viewport === "mobile"
  const isTablet = viewport === "tablet"
  const isDesktop = viewport === "desktop"
  const pad = compactPreview ? Math.max(12, typographySpec.cardPadding - 4) : typographySpec.cardPadding
  const gap = compactPreview ? Math.max(10, typographySpec.gridGap - 2) : typographySpec.gridGap
  const sectionGap = compactPreview ? Math.max(14, typographySpec.sectionGap - 4) : typographySpec.sectionGap
  const hasAnchorHero = Boolean(colors.anchorBg && colors.anchorFg)
  const btnRadius = elevationSpec.pillButtons ? "9999px" : `${radius.control}px`
  const seamlessShell = Boolean(elevationSpec.seamlessShell)
  const brandBadgeFg =
    config.paletteSpec.id === "W0"
      ? "#000000"
      : mode === "dark" && config.paletteSpec.id !== "V1"
        ? "#08140C"
        : "#FFFFFF"

  const cardSurfaceStyle: CSSProperties = {
    backgroundColor: colors.surface,
    border: `${elevationSpec.cardBorderWidth}px solid ${
      elevationSpec.id === "S3" ? colors.border : colors.borderSubtle
    }`,
    borderRadius: `${radius.card}px`,
    boxShadow: shadows.l1Card,
  }

  const heroCardStyle: CSSProperties = hasAnchorHero
    ? {
        backgroundColor: colors.anchorBg,
        color: colors.anchorFg,
        border: `1px solid ${colors.anchorBorder ?? colors.border}`,
        borderRadius: `${radius.cardHero}px`,
        boxShadow: shadows.l2Float,
      }
    : {
        backgroundColor: colors.surface,
        color: colors.textPrimary,
        border: `${elevationSpec.cardBorderWidth}px solid ${
          elevationSpec.id === "S3" ? colors.borderStrong : colors.borderSubtle
        }`,
        borderRadius: `${radius.cardHero}px`,
        boxShadow: shadows.l2Float,
      }

  const nestedStyle: CSSProperties = {
    backgroundColor: colors.surfaceSubtle,
    border: `1px solid ${colors.borderSubtle}`,
    borderRadius: `${radius.nested}px`,
  }

  const chipStyle = (bg: string, fg: string): CSSProperties => ({
    backgroundColor: bg,
    color: fg,
    borderRadius: `${radius.chip}px`,
    fontSize: `${typographySpec.metaSize}px`,
  })

  const metaTextStyle: CSSProperties = {
    fontSize: `${typographySpec.metaSize}px`,
    color: colors.textMuted,
    letterSpacing: typographySpec.uppercaseMeta ? "0.06em" : undefined,
    textTransform: typographySpec.uppercaseMeta ? "uppercase" : undefined,
  }

  const swatchItems = [
    { label: "L0 画布", hex: colors.canvas },
    { label: "L1 卡片", hex: colors.surface },
    { label: "L3 内嵌", hex: colors.surfaceSubtle },
    { label: "品牌色", hex: colors.brand },
    { label: "强调色", hex: colors.accent },
    { label: "主按钮", hex: colors.actionBg },
    { label: "主文字", hex: colors.textPrimary },
    { label: "警示红", hex: colors.danger },
  ]

  const primaryContrast = contrastRatio(colors.textPrimary, colors.surface)
  const secondaryContrast = contrastRatio(colors.textSecondary, colors.surface)
  const ctaContrast = contrastRatio(colors.actionFg, colors.actionBg)

  return (
    <div
      className="w-full overflow-hidden transition-colors duration-200"
      style={{
        backgroundColor: colors.canvas,
        color: colors.textPrimary,
        fontFamily: typographySpec.fontSans,
        borderRadius: `${radius.container}px`,
        border: `1px solid ${colors.border}`,
        boxShadow: shadows.l1Card,
      }}
    >
      {/* 模拟应用窗口壳：侧栏 + 主工作区 */}
      <div className="flex min-h-[540px] w-full">
        {/* 桌面完整侧栏 / 平板 56px 窄轨 */}
        {!isMobile && (
          <aside
            className="shrink-0 flex flex-col justify-between select-none"
            style={{
              width: isTablet || compactPreview ? 62 : 208,
              backgroundColor: colors.sidebar,
              borderRight: seamlessShell ? "none" : `1px solid ${colors.borderSubtle}`,
              borderTopRightRadius: seamlessShell ? "12px" : undefined,
              borderBottomRightRadius: seamlessShell ? "12px" : undefined,
              padding: isTablet || compactPreview ? "14px 8px" : "14px 12px",
            }}
          >
            <div className="space-y-4">
              {/* 品牌标识 */}
              <div
                className="flex items-center gap-2.5 px-2 py-1"
                style={{ justifyContent: isTablet || compactPreview ? "center" : "flex-start" }}
              >
                <span
                  className="inline-flex h-7 w-7 shrink-0 items-center justify-center font-semibold text-xs"
                  style={{
                    backgroundColor: colors.brand,
                    color: brandBadgeFg,
                    borderRadius: `${Math.min(radius.control, 9)}px`,
                  }}
                >
                  竹
                </span>
                {isDesktop && !compactPreview && (
                  <div className="min-w-0">
                    <div className="text-[14px] font-semibold leading-tight" style={{ color: colors.textPrimary }}>
                      竹渐
                    </div>
                    <div className="text-[10.5px] leading-tight" style={{ color: colors.textMuted }}>
                      Zhujian
                    </div>
                  </div>
                )}
              </div>

              {/* 主导航 */}
              <nav className="space-y-1">
                {NAV_PRIMARY.map((item) => {
                  const Icon = item.icon
                  return (
                    <div
                      key={item.id}
                      className="flex items-center gap-2.5 px-3 py-2 text-[13px] font-medium transition-colors"
                      style={{
                        justifyContent: isTablet || compactPreview ? "center" : "flex-start",
                        borderRadius: seamlessShell ? `${radius.card}px` : `${radius.control}px`,
                        backgroundColor: item.active ? colors.sidebarActiveBg : "transparent",
                        color: item.active ? colors.sidebarActiveFg : colors.textSecondary,
                        boxShadow: seamlessShell && item.active ? shadows.l1Card : undefined,
                      }}
                    >
                      <Icon className="h-4 w-4 shrink-0" strokeWidth={item.active ? 2.1 : 1.8} />
                      {isDesktop && !compactPreview && <span>{item.label}</span>}
                    </div>
                  )
                })}
              </nav>

              <div className="h-px mx-2" style={{ backgroundColor: colors.borderSubtle }} />

              {/* 次级导航 */}
              <nav className="space-y-1">
                {NAV_SECONDARY.map((item) => {
                  const Icon = item.icon
                  return (
                    <div
                      key={item.id}
                      className="flex items-center gap-2.5 px-2.5 py-1.5 text-[12.5px]"
                      style={{
                        justifyContent: isTablet || compactPreview ? "center" : "flex-start",
                        borderRadius: `${radius.control}px`,
                        color: colors.textMuted,
                      }}
                    >
                      <Icon className="h-3.5 w-3.5 shrink-0" strokeWidth={1.8} />
                      {isDesktop && !compactPreview && <span>{item.label}</span>}
                    </div>
                  )
                })}
              </nav>
            </div>

            {/* 底部用户 + 云同步状态胶囊 */}
            <div
              className="relative pt-3"
              style={{ borderTop: seamlessShell ? "none" : `1px solid ${colors.borderSubtle}` }}
            >
              <button
                type="button"
                onClick={() => setSyncOpen((v) => !v)}
                className="w-full flex items-center gap-2 px-2 py-1.5 text-left transition-colors"
                style={{
                  justifyContent: isTablet || compactPreview ? "center" : "space-between",
                  borderRadius: `${radius.control}px`,
                  backgroundColor: syncOpen ? colors.surfaceSubtle : "transparent",
                }}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    className="h-6 w-6 rounded-full shrink-0 inline-flex items-center justify-center text-[11px] font-semibold"
                    style={{ backgroundColor: colors.brandSoft, color: colors.brandInk }}
                  >
                    明
                  </span>
                  {isDesktop && !compactPreview && (
                    <div className="min-w-0">
                      <div className="text-[12.5px] font-medium truncate" style={{ color: colors.textPrimary }}>
                        小明
                      </div>
                      <div className="flex items-center gap-1 text-[10.5px]" style={{ color: colors.textMuted }}>
                        <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: colors.success }} />
                        <span>已同步 · 刚刚</span>
                      </div>
                    </div>
                  )}
                </div>
                {isDesktop && !compactPreview && (
                  <RefreshCw className="h-3.5 w-3.5 shrink-0" style={{ color: colors.textMuted }} />
                )}
              </button>

              {syncOpen && (
                <div
                  className="absolute bottom-12 left-2 z-20 w-52 p-3 space-y-2"
                  style={{
                    backgroundColor: colors.popover,
                    border: `1px solid ${colors.border}`,
                    borderRadius: `${radius.card}px`,
                    boxShadow: shadows.l3Overlay,
                  }}
                >
                  <div className="flex items-center justify-between text-[12px] font-medium">
                    <span className="flex items-center gap-1.5">
                      <span className="h-2 w-2 rounded-full" style={{ backgroundColor: colors.success }} />
                      云端同步正常
                    </span>
                    <TierTag show={showAnnotations} label="E3 浮层" config={config} />
                  </div>
                  <div className="text-[11px]" style={{ color: colors.textSecondary }}>
                    xiaoming@bamborder.com · 0 条待上传
                  </div>
                </div>
              )}
            </div>
          </aside>
        )}

        {/* 右侧主体：顶栏 + Dashboard 内容 + 组件标尺 */}
        <div className="flex-1 min-w-0 flex flex-col">
          {/* 顶栏 */}
          <header
            className="flex items-center justify-between px-4 sm:px-5 h-12 shrink-0"
            style={{
              backgroundColor: seamlessShell
                ? colors.canvas
                : elevationSpec.glassHeader
                  ? mode === "dark"
                    ? "rgba(18, 20, 23, 0.78)"
                    : "rgba(255, 255, 255, 0.78)"
                  : colors.surface,
              backdropFilter: !seamlessShell && elevationSpec.glassHeader ? "blur(12px)" : undefined,
              borderBottom: seamlessShell ? "none" : `1px solid ${colors.borderSubtle}`,
            }}
          >
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-[14px] font-semibold" style={{ color: colors.textPrimary }}>
                首页
              </span>
              <TierTag
                show={showAnnotations}
                label={seamlessShell ? `L0 无缝壳 ${radius.container}px` : `L0 画布 ${radius.container}px`}
                config={config}
                tone="brand"
              />
            </div>

            <div className="flex items-center gap-2">
              {!isMobile && (
                <button
                  type="button"
                  className="inline-flex items-center gap-1.5 px-3 h-8 text-[12.5px] font-medium"
                  style={{
                    backgroundColor: colors.surface,
                    color: colors.textSecondary,
                    border: `1px solid ${colors.border}`,
                    borderRadius: btnRadius,
                    boxShadow: shadows.control,
                  }}
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" />
                  <span>今日状态</span>
                </button>
              )}
              <button
                type="button"
                className="inline-flex items-center gap-1.5 px-3.5 h-8 text-[12.5px] font-semibold transition-opacity hover:opacity-90"
                style={{
                  backgroundColor: colors.actionBg,
                  color: colors.actionFg,
                  borderRadius: btnRadius,
                  boxShadow: shadows.control,
                }}
              >
                <Plus className="h-3.5 w-3.5" />
                <span>上传资料</span>
              </button>
            </div>
          </header>

          {/* 主画布内容 */}
          <main
            className="flex-1 min-w-0"
            style={{
              padding: isMobile ? "14px" : compactPreview ? "16px" : "22px",
              display: "flex",
              flexDirection: "column",
              gap: `${sectionGap}px`,
            }}
          >
            {seamlessShell ? (
              <>
                {/* 1:1 外部端安静工作台排版：裸 28px 问候 + 单张 24px 大圆角目标卡 + 堆叠 24px 任务卡 */}
                <h1
                  className="whitespace-nowrap"
                  style={{
                    fontSize: `${compactPreview ? Math.min(typographySpec.pageTitleSize, 22) : typographySpec.pageTitleSize}px`,
                    fontWeight: typographySpec.pageTitleWeight,
                    letterSpacing: typographySpec.pageTitleTracking,
                    lineHeight: 1.28,
                    color: colors.textPrimary,
                  }}
                >
                  晚上好，小明
                </h1>

                <section
                  style={{
                    backgroundColor: colors.surface,
                    border: `1px solid ${colors.borderSubtle}`,
                    borderRadius: `${radius.cardHero}px`,
                    boxShadow: shadows.l1Card,
                    padding: `${pad}px`,
                  }}
                >
                  <div className="flex flex-wrap items-start justify-between gap-4">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center gap-2">
                        <span className="text-[10px] font-semibold tracking-[0.06em]" style={{ color: colors.brandInk }}>
                          当前学习目标
                        </span>
                        <TierTag show={showAnnotations} label={`L1 ${radius.cardHero}px · E1`} config={config} tone="brand" />
                      </div>
                      <div
                        style={{
                          fontSize: `${typographySpec.heroTitleSize}px`,
                          fontWeight: 600,
                          lineHeight: 1.35,
                          color: colors.textPrimary,
                        }}
                      >
                        三个月内把考研数学一强化过完，补齐中值定理前置断点
                      </div>
                      <div style={{ fontSize: `${typographySpec.metaSize}px`, color: colors.textMuted }}>
                        距目标还有 24 天
                      </div>
                    </div>
                    <div className="flex items-center gap-2.5 shrink-0">
                      <div className="text-right">
                        <div className="text-[10px]" style={{ color: colors.textMuted }}>正确率</div>
                        <div className="text-[18px] font-bold tabular-nums leading-tight" style={{ color: colors.brandInk }}>
                          78.4%
                        </div>
                      </div>
                      <button
                        type="button"
                        className="inline-flex items-center h-9 px-3.5 text-xs font-medium"
                        style={{
                          backgroundColor: colors.canvas,
                          color: colors.textSecondary,
                          border: `1px solid ${colors.borderSubtle}`,
                          borderRadius: btnRadius,
                        }}
                      >
                        和 Tina 调整目标
                      </button>
                    </div>
                  </div>
                </section>

                <section className="space-y-2.5">
                  <div className="flex items-baseline justify-between gap-2">
                    <div className="flex items-baseline gap-2">
                      <h2 style={{ fontSize: `${typographySpec.sectionTitleSize}px`, fontWeight: 700, color: colors.textPrimary }}>
                        今日任务
                      </h2>
                      <span style={{ fontSize: `${typographySpec.metaSize}px`, color: colors.textMuted }}>
                        已完成 1/3
                      </span>
                    </div>
                    <span className="inline-flex items-center gap-1 text-xs font-medium" style={{ color: colors.brandInk }}>
                      全部任务 <ArrowRight className="h-3.5 w-3.5" />
                    </span>
                  </div>

                  {SAMPLE_TASKS.map((task, idx) => {
                    const isDone = task.status === "done"
                    return (
                      <div
                        key={task.id}
                        className="flex items-center justify-between gap-3 px-4 py-3.5"
                        style={{
                          backgroundColor: colors.surface,
                          border: `1px solid ${colors.borderSubtle}`,
                          borderRadius: `${radius.cardHero}px`,
                          boxShadow: shadows.l1Card,
                          opacity: isDone ? 0.75 : 1,
                        }}
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <span
                            className="h-8 w-8 rounded-full shrink-0 inline-flex items-center justify-center text-xs font-semibold border"
                            style={
                              isDone
                                ? { backgroundColor: colors.brandSoft, borderColor: colors.border, color: colors.brandInk }
                                : { backgroundColor: colors.canvas, borderColor: colors.borderSubtle, color: colors.brandInk }
                            }
                          >
                            {isDone ? "✓" : idx + 1}
                          </span>
                          <div className="min-w-0">
                            <div className="text-sm font-semibold truncate" style={{ color: isDone ? colors.textMuted : colors.textPrimary }}>
                              {task.title}
                            </div>
                            <div className="text-[11px] mt-0.5 truncate" style={{ color: colors.textSecondary }}>
                              {task.meta}
                            </div>
                          </div>
                        </div>
                        {isDone ? (
                          <span
                            className="shrink-0 px-3.5 py-2 text-xs font-medium"
                            style={{ backgroundColor: colors.surfaceSubtle, color: colors.textMuted, borderRadius: btnRadius }}
                          >
                            已完成
                          </span>
                        ) : (
                          <button
                            type="button"
                            className="shrink-0 px-4 py-2 text-xs font-medium"
                            style={{ backgroundColor: colors.actionBg, color: colors.actionFg, borderRadius: btnRadius }}
                          >
                            去完成
                          </button>
                        )}
                      </div>
                    )
                  })}
                </section>
              </>
            ) : (
              <>
            {/* 区块 1：问候卡 (L2) + 当前目标 Hero 强调卡 (L1) */}
            <section
              className="grid items-stretch"
              style={{
                gridTemplateColumns: isMobile ? "1fr" : "1fr 1.15fr",
                gap: `${gap}px`,
              }}
            >
              {/* 问候卡 */}
              <div
                className="flex flex-col justify-between gap-4"
                style={{ ...cardSurfaceStyle, padding: `${pad}px` }}
              >
                <div className="space-y-1.5">
                  <div className="flex items-start justify-between gap-2">
                    <h1
                      className="whitespace-nowrap"
                      style={{
                        fontSize: `${compactPreview ? Math.min(typographySpec.pageTitleSize, 20) : typographySpec.pageTitleSize}px`,
                        fontWeight: typographySpec.pageTitleWeight,
                        letterSpacing: typographySpec.pageTitleTracking,
                        lineHeight: 1.24,
                        color: colors.textPrimary,
                      }}
                    >
                      晚上好，小明
                    </h1>
                    <TierTag show={showAnnotations} label={`L2 ${radius.card}px · E1`} config={config} />
                  </div>
                  <p
                    style={{
                      fontSize: `${typographySpec.captionSize}px`,
                      lineHeight: typographySpec.bodyLineHeight,
                      color: colors.textSecondary,
                    }}
                  >
                    拿不准下一步学什么？随时{" "}
                    <span
                      className="font-medium underline underline-offset-4 cursor-pointer"
                      style={{ color: colors.brandInk }}
                    >
                      和 Tina 聊聊
                    </span>
                  </p>
                </div>

                <div className="flex flex-wrap gap-2">
                  {["进入学习关卡", "打开资料库", "学情进度"].map((label) => (
                    <span
                      key={label}
                      className="inline-flex items-center px-2.5 h-7 font-medium cursor-pointer"
                      style={{
                        backgroundColor: colors.surfaceSubtle,
                        color: colors.textSecondary,
                        border: `1px solid ${colors.borderSubtle}`,
                        borderRadius: `${radius.control}px`,
                        fontSize: `${typographySpec.metaSize}px`,
                      }}
                    >
                      {label}
                    </span>
                  ))}
                </div>
              </div>

              {/* 当前目标 Hero 卡（L1 最高海拔强调卡） */}
              <div
                className="flex flex-col justify-between gap-3"
                style={{ ...heroCardStyle, padding: `${pad}px` }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span
                      className="h-2 w-2 rounded-full"
                      style={{ backgroundColor: hasAnchorHero ? colors.anchorAccent : colors.accent }}
                    />
                    <span
                      style={{
                        fontSize: `${typographySpec.metaSize}px`,
                        fontWeight: 600,
                        letterSpacing: typographySpec.uppercaseMeta ? "0.06em" : "0.02em",
                        color: hasAnchorHero ? colors.anchorSubtleFg : colors.brandInk,
                      }}
                    >
                      当前目标
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <TierTag
                      show={showAnnotations}
                      label={`L1 Hero ${radius.cardHero}px · E2`}
                      config={config}
                      tone={hasAnchorHero ? "onAnchor" : "brand"}
                    />
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 px-2.5 h-7 font-medium"
                      style={{
                        backgroundColor: hasAnchorHero ? "rgba(255,255,255,0.12)" : colors.surfaceSubtle,
                        color: hasAnchorHero ? colors.anchorFg : colors.textSecondary,
                        border: `1px solid ${hasAnchorHero ? "rgba(255,255,255,0.20)" : colors.border}`,
                        borderRadius: btnRadius,
                        fontSize: `${typographySpec.metaSize}px`,
                      }}
                    >
                      <Pencil className="h-3 w-3" />
                      <span>编辑</span>
                    </button>
                  </div>
                </div>

                <div
                  style={{
                    fontSize: `${typographySpec.heroTitleSize}px`,
                    fontWeight: 600,
                    lineHeight: 1.35,
                    letterSpacing: "-0.015em",
                    color: hasAnchorHero ? colors.anchorFg : colors.textPrimary,
                  }}
                >
                  三个月内把考研数学一强化过完，补齐中值定理前置断点
                </div>

                <div
                  className="flex items-center justify-between gap-2 flex-wrap"
                  style={{
                    fontSize: `${typographySpec.metaSize}px`,
                    color: hasAnchorHero ? colors.anchorSubtleFg : colors.textMuted,
                  }}
                >
                  <span>今日任务由可信认知网络按缺口自动派发</span>
                  <span style={{ fontVariantNumeric: "tabular-nums" }}>截止 2026-04-01</span>
                </div>
              </div>
            </section>

            {/* 区块 2：4 格等宽数字 KPI 指标条 */}
            <section
              className="grid"
              style={{
                gridTemplateColumns: isMobile ? "repeat(2, minmax(0, 1fr))" : "repeat(4, minmax(0, 1fr))",
                gap: `${gap}px`,
              }}
            >
              {/* KPI 1 */}
              <div className="flex flex-col gap-2" style={{ ...cardSurfaceStyle, padding: `${Math.max(12, pad - 4)}px` }}>
                <div className="flex items-center justify-between" style={metaTextStyle}>
                  <span>今日学习</span>
                  <Clock className="h-3.5 w-3.5" style={{ color: colors.textMuted }} />
                </div>
                <div
                  className="leading-none flex items-baseline gap-1"
                  style={{
                    fontSize: `${typographySpec.kpiSize}px`,
                    fontWeight: typographySpec.kpiWeight,
                    letterSpacing: "-0.025em",
                    fontVariantNumeric: "tabular-nums",
                  }}
                >
                  <span>48</span>
                  <span style={{ fontSize: `${typographySpec.captionSize}px`, fontWeight: 500, color: colors.textSecondary }}>
                    分钟
                  </span>
                </div>
                <div style={{ fontSize: `${typographySpec.metaSize}px`, color: colors.textMuted }}>
                  含刷题 18 分钟
                </div>
              </div>

              {/* KPI 2 */}
              <div className="flex flex-col gap-2" style={{ ...cardSurfaceStyle, padding: `${Math.max(12, pad - 4)}px` }}>
                <div className="flex items-center justify-between" style={metaTextStyle}>
                  <span>连续学习</span>
                  <Flame className="h-3.5 w-3.5" style={{ color: colors.accent }} />
                </div>
                <div
                  className="leading-none flex items-baseline gap-1"
                  style={{
                    fontSize: `${typographySpec.kpiSize}px`,
                    fontWeight: typographySpec.kpiWeight,
                    letterSpacing: "-0.025em",
                    fontVariantNumeric: "tabular-nums",
                  }}
                >
                  <span>12</span>
                  <span style={{ fontSize: `${typographySpec.captionSize}px`, fontWeight: 500, color: colors.textSecondary }}>
                    天
                  </span>
                </div>
                <div style={{ fontSize: `${typographySpec.metaSize}px`, color: colors.textMuted }}>
                  历史最佳 21 天
                </div>
              </div>

              {/* KPI 3 */}
              <div className="flex flex-col gap-2" style={{ ...cardSurfaceStyle, padding: `${Math.max(12, pad - 4)}px` }}>
                <div className="flex items-center justify-between" style={metaTextStyle}>
                  <span>今日任务</span>
                  <span
                    className="font-semibold"
                    style={{ color: colors.success, fontVariantNumeric: "tabular-nums" }}
                  >
                    67%
                  </span>
                </div>
                <div
                  className="leading-none flex items-baseline gap-1"
                  style={{
                    fontSize: `${typographySpec.kpiSize}px`,
                    fontWeight: typographySpec.kpiWeight,
                    letterSpacing: "-0.025em",
                    fontVariantNumeric: "tabular-nums",
                  }}
                >
                  <span>2</span>
                  <span style={{ fontSize: `${typographySpec.captionSize}px`, fontWeight: 500, color: colors.textMuted }}>
                    / 3
                  </span>
                </div>
                <div
                  className="h-1.5 w-full overflow-hidden rounded-full mt-1"
                  style={{ backgroundColor: colors.surfaceSubtle }}
                >
                  <div
                    className="h-full rounded-full"
                    style={{ width: "67%", backgroundColor: colors.success }}
                  />
                </div>
              </div>

              {/* KPI 4 */}
              <div className="flex flex-col gap-2" style={{ ...cardSurfaceStyle, padding: `${Math.max(12, pad - 4)}px` }}>
                <div className="flex items-center justify-between" style={metaTextStyle}>
                  <span>复测独立正确率</span>
                  <TrendingUp className="h-3.5 w-3.5" style={{ color: colors.success }} />
                </div>
                <div
                  className="leading-none flex items-baseline gap-1.5"
                  style={{
                    fontSize: `${typographySpec.kpiSize}px`,
                    fontWeight: typographySpec.kpiWeight,
                    letterSpacing: "-0.025em",
                    fontVariantNumeric: "tabular-nums",
                  }}
                >
                  <span>78.4%</span>
                </div>
                <div
                  className="flex items-center gap-1.5"
                  style={{ fontSize: `${typographySpec.metaSize}px`, color: colors.textMuted }}
                >
                  <span className="font-medium" style={{ color: colors.success }}>
                    +4.2%
                  </span>
                  <span>近 7 日 164 题</span>
                </div>
              </div>
            </section>

            {/* 区块 3：今日任务容器（L2 外卡包裹 L3 内嵌子项 — 验证内外角嵌套层次） */}
            <section style={{ ...cardSurfaceStyle, padding: `${pad}px` }}>
              <div className="flex flex-wrap items-center justify-between gap-2 mb-3.5">
                <div className="flex items-center gap-2 flex-wrap">
                  <h2
                    style={{
                      fontSize: `${typographySpec.sectionTitleSize}px`,
                      fontWeight: 600,
                      color: colors.textPrimary,
                    }}
                  >
                    今日任务
                  </h2>
                  <span style={{ fontSize: `${typographySpec.metaSize}px`, color: colors.textMuted }}>
                    由 Tina 派发 · 程序自动验收
                  </span>
                  <TierTag
                    show={showAnnotations}
                    label={`外 L2 ${radius.card}px → 内 L3 ${radius.nested}px`}
                    config={config}
                    tone="brand"
                  />
                </div>
                <span
                  className="inline-flex items-center gap-1 font-medium cursor-pointer"
                  style={{ fontSize: `${typographySpec.metaSize}px`, color: colors.brandInk }}
                >
                  全部任务 <ArrowRight className="h-3.5 w-3.5" />
                </span>
              </div>

              <div className="space-y-2">
                {SAMPLE_TASKS.map((task) => {
                  const isDone = task.status === "done"
                  const isActive = task.status === "active"
                  return (
                    <div
                      key={task.id}
                      className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-3 px-3.5 py-3 transition-colors"
                      style={{
                        ...nestedStyle,
                        backgroundColor: isActive ? colors.surface : colors.surfaceSubtle,
                        borderColor: isActive ? colors.border : colors.borderSubtle,
                      }}
                    >
                      <div className="flex items-start gap-3 min-w-0">
                        <span
                          className="mt-0.5 h-5 w-5 shrink-0 inline-flex items-center justify-center rounded-full border"
                          style={
                            isDone
                              ? {
                                  backgroundColor: colors.success,
                                  borderColor: colors.success,
                                  color: "#FFFFFF",
                                }
                              : {
                                  backgroundColor: colors.surface,
                                  borderColor: isActive ? colors.brand : colors.borderStrong,
                                }
                          }
                        >
                          {isDone && <Check className="h-3 w-3" strokeWidth={2.6} />}
                        </span>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span
                              className="font-medium"
                              style={{
                                fontSize: `${typographySpec.bodySize}px`,
                                color: isDone ? colors.textMuted : colors.textPrimary,
                                textDecoration: isDone ? "line-through" : "none",
                              }}
                            >
                              {task.title}
                            </span>
                            <span
                              className="inline-flex items-center px-2 py-0.5 font-medium"
                              style={
                                isDone
                                  ? chipStyle(colors.successSoft, colors.success)
                                  : isActive
                                    ? chipStyle(colors.brandSoft, colors.brandInk)
                                    : chipStyle(colors.surface, colors.textMuted)
                              }
                            >
                              {task.badge}
                            </span>
                          </div>
                          <div
                            className="mt-0.5"
                            style={{ fontSize: `${typographySpec.metaSize}px`, color: colors.textMuted }}
                          >
                            {task.meta}
                          </div>
                        </div>
                      </div>

                      {!isDone && (
                        <button
                          type="button"
                          className="shrink-0 inline-flex items-center gap-1 px-3.5 h-8 font-medium"
                          style={{
                            borderRadius: btnRadius,
                            fontSize: `${typographySpec.captionSize - 0.5}px`,
                            backgroundColor: isActive ? colors.actionBg : colors.surface,
                            color: isActive ? colors.actionFg : colors.textPrimary,
                            border: isActive ? "none" : `1px solid ${colors.border}`,
                            boxShadow: shadows.control,
                          }}
                        >
                          <span>去完成</span>
                          <ArrowRight className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  )
                })}
              </div>
            </section>
              </>
            )}

            {/* 区块 4：底部双列业务卡（继续学习 + 近期资料） */}
            <section
              className="grid"
              style={{
                gridTemplateColumns: isMobile ? "1fr" : "repeat(2, minmax(0, 1fr))",
                gap: `${gap}px`,
              }}
            >
              <div
                className="flex flex-col justify-between gap-3"
                style={{ ...cardSurfaceStyle, padding: `${pad}px` }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span style={{ fontSize: `${typographySpec.cardTitleSize}px`, fontWeight: 600 }}>
                    继续学习
                  </span>
                  <span
                    className="px-2 py-0.5 font-medium"
                    style={chipStyle(colors.brandSoft, colors.brandInk)}
                  >
                    第 2 / 3 关
                  </span>
                </div>
                <div className="p-3 space-y-1.5" style={nestedStyle}>
                  <div className="font-medium" style={{ fontSize: `${typographySpec.bodySize}px` }}>
                    《高数18讲》第 1 讲 函数极限与连续
                  </div>
                  <div style={{ fontSize: `${typographySpec.metaSize}px`, color: colors.textSecondary }}>
                    当前关卡剩余 4 题 · 已识别 1 处前置断点（海涅定理）
                  </div>
                </div>
                <div className="flex items-center justify-between">
                  <span style={{ fontSize: `${typographySpec.metaSize}px`, color: colors.textMuted }}>
                    上次学习 2 小时前
                  </span>
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 px-3.5 h-8 font-medium"
                    style={{
                      backgroundColor: colors.actionBg,
                      color: colors.actionFg,
                      borderRadius: btnRadius,
                      fontSize: `${typographySpec.captionSize - 0.5}px`,
                    }}
                  >
                    <span>继续闯关</span>
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              <div
                className="flex flex-col justify-between gap-3"
                style={{ ...cardSurfaceStyle, padding: `${pad}px` }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span style={{ fontSize: `${typographySpec.cardTitleSize}px`, fontWeight: 600 }}>
                    近期资料
                  </span>
                  <span style={{ fontSize: `${typographySpec.metaSize}px`, color: colors.brandInk }}>
                    全部资料 →
                  </span>
                </div>
                <div className="space-y-2">
                  {[
                    { name: "高数18讲（2026 强化版）.pdf", meta: "412 页 · 已出 824 题", tag: "已解析" },
                    { name: "张宇 1000 题 · 数学一资料组", meta: "2 册 · 含 68 道错题归档", tag: "同步完成" },
                  ].map((doc) => (
                    <div
                      key={doc.name}
                      className="flex items-center justify-between gap-2 px-3 py-2.5"
                      style={nestedStyle}
                    >
                      <div className="min-w-0">
                        <div className="font-medium truncate" style={{ fontSize: `${typographySpec.captionSize}px` }}>
                          {doc.name}
                        </div>
                        <div style={{ fontSize: `${typographySpec.metaSize}px`, color: colors.textMuted }}>
                          {doc.meta}
                        </div>
                      </div>
                      <span
                        className="shrink-0 px-2 py-0.5 font-medium"
                        style={chipStyle(colors.successSoft, colors.success)}
                      >
                        {doc.tag}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </section>

            {/* ============================================================
                底部微型组件与层级标尺区（Q2 确认：一页定透全站层级、圆角、控件与浮层）
                ============================================================ */}
            {showRuler && !compactPreview && (
              <section
                className="space-y-4 pt-3 border-t"
                style={{ borderColor: colors.border }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Layers className="h-4 w-4" style={{ color: colors.brandInk }} />
                    <h2 style={{ fontSize: `${typographySpec.sectionTitleSize}px`, fontWeight: 600 }}>
                      组件与层级标尺（圆角嵌套 · 海拔阴影 · 刷题与控件四态）
                    </h2>
                  </div>
                  <div className="flex items-center gap-2 flex-wrap" style={metaTextStyle}>
                    <span>正文对比 {primaryContrast}:1</span>
                    <span>·</span>
                    <span>次文对比 {secondaryContrast}:1</span>
                    <span>·</span>
                    <span>CTA 对比 {ctaContrast}:1</span>
                  </div>
                </div>

                {/* Row A: L0→L5 同心嵌套圆角标尺 + L0~L3 海拔阴影标尺 */}
                <div
                  className="grid"
                  style={{
                    gridTemplateColumns: isMobile ? "1fr" : "1.05fr 1fr",
                    gap: `${gap}px`,
                  }}
                >
                  {/* 同心嵌套圆角实测 */}
                  <div
                    className="p-4 space-y-2.5"
                    style={{
                      backgroundColor: colors.surfaceSubtle,
                      border: `1px solid ${colors.border}`,
                      borderRadius: `${radius.container}px`,
                    }}
                  >
                    <div className="flex items-center justify-between text-[12px] font-medium">
                      <span>L0 外容器 ({radius.container}px)</span>
                      <span style={{ fontFamily: typographySpec.fontMono, color: colors.textMuted, fontSize: 11 }}>
                        外角严格 &gt; 内角
                      </span>
                    </div>
                    <div
                      className="p-3.5 space-y-2.5"
                      style={{
                        backgroundColor: colors.surface,
                        border: `1px solid ${colors.borderSubtle}`,
                        borderRadius: `${radius.card}px`,
                        boxShadow: shadows.l1Card,
                      }}
                    >
                      <div className="flex items-center justify-between text-[12px] font-medium">
                        <span>L2 业务卡片 ({radius.card}px)</span>
                        <span
                          className="px-2 py-0.5 font-medium"
                          style={chipStyle(colors.brandSoft, colors.brandInk)}
                        >
                          L5 徽章 ({radius.chip === 999 ? "pill" : `${radius.chip}px`})
                        </span>
                      </div>
                      <div
                        className="p-3 flex flex-wrap items-center justify-between gap-2"
                        style={{
                          backgroundColor: colors.surfaceSubtle,
                          border: `1px solid ${colors.borderSubtle}`,
                          borderRadius: `${radius.nested}px`,
                        }}
                      >
                        <span className="text-[12px]" style={{ color: colors.textSecondary }}>
                          L3 内嵌子块 ({radius.nested}px)
                        </span>
                        <button
                          type="button"
                          className="px-3 h-7 text-[11.5px] font-medium"
                          style={{
                            backgroundColor: colors.actionBg,
                            color: colors.actionFg,
                            borderRadius: btnRadius,
                          }}
                        >
                          L4 按钮 ({elevationSpec.pillButtons ? "pill" : `${radius.control}px`})
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* L0~L3 海拔阴影标尺 */}
                  <div
                    className="p-4 flex flex-col justify-between gap-3"
                    style={{ ...cardSurfaceStyle }}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-[12.5px] font-semibold">L0 ~ L3 海拔阴影阶梯</span>
                      <span style={{ fontSize: 11, color: colors.textMuted }}>
                        {elevationSpec.borderStrategy}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                      {[
                        { tier: "E0 平铺", desc: "画布底", shadow: shadows.l0Flat, bg: colors.surfaceSubtle },
                        { tier: "E1 卡片", desc: "常规模块", shadow: shadows.l1Card, bg: colors.surface },
                        { tier: "E2 悬浮", desc: "Hero / 强调", shadow: shadows.l2Float, bg: colors.surface },
                        { tier: "E3 浮层", desc: "弹窗 / 菜单", shadow: shadows.l3Overlay, bg: colors.popover },
                      ].map((item) => (
                        <div
                          key={item.tier}
                          className="p-2.5 flex flex-col justify-between h-20"
                          style={{
                            backgroundColor: item.bg,
                            border: `1px solid ${colors.borderSubtle}`,
                            borderRadius: `${radius.nested}px`,
                            boxShadow: item.shadow,
                          }}
                        >
                          <span className="text-[11.5px] font-semibold">{item.tier}</span>
                          <span className="text-[10.5px]" style={{ color: colors.textMuted }}>
                            {item.desc}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Row B: 按钮与输入框四态 + 刷题选项四态（交互可点） */}
                <div
                  className="grid"
                  style={{
                    gridTemplateColumns: isMobile ? "1fr" : "1fr 1.15fr",
                    gap: `${gap}px`,
                  }}
                >
                  {/* 按钮 + 输入框 + 语义提示 */}
                  <div className="p-4 space-y-3" style={cardSurfaceStyle}>
                    <div className="text-[12.5px] font-semibold">按钮与表单控件</div>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        className="px-4 h-9 text-[13px] font-semibold"
                        style={{
                          backgroundColor: colors.actionBg,
                          color: colors.actionFg,
                          borderRadius: btnRadius,
                          boxShadow: shadows.control,
                        }}
                      >
                        主操作按钮
                      </button>
                      <button
                        type="button"
                        className="px-4 h-9 text-[13px] font-medium"
                        style={{
                          backgroundColor: colors.surface,
                          color: colors.textPrimary,
                          border: `1px solid ${colors.border}`,
                          borderRadius: btnRadius,
                          boxShadow: shadows.control,
                        }}
                      >
                        次要按钮
                      </button>
                      <button
                        type="button"
                        className="px-3.5 h-9 text-[13px] font-medium"
                        style={{
                          backgroundColor: colors.brandSoft,
                          color: colors.brandInk,
                          borderRadius: btnRadius,
                        }}
                      >
                        柔底强调
                      </button>
                      <button
                        type="button"
                        className="px-3.5 h-9 text-[13px] font-medium"
                        style={{
                          backgroundColor: colors.danger,
                          color: "#FFFFFF",
                          borderRadius: btnRadius,
                        }}
                      >
                        危险删除
                      </button>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <div
                        className="flex items-center gap-2 px-3 h-9"
                        style={{
                          backgroundColor: colors.surface,
                          border: `1px solid ${colors.border}`,
                          borderRadius: `${radius.control}px`,
                        }}
                      >
                        <Search className="h-3.5 w-3.5 shrink-0" style={{ color: colors.textMuted }} />
                        <input
                          type="text"
                          value={sampleQuery}
                          onChange={(e) => setSampleQuery(e.target.value)}
                          aria-label="示例搜索框"
                          className="w-full bg-transparent outline-none text-[13px]"
                          style={{ color: colors.textPrimary }}
                        />
                      </div>

                      <div
                        className="flex items-center gap-2 px-3 h-9"
                        style={{
                          backgroundColor: colors.dangerSoft,
                          border: `1px solid ${colors.danger}`,
                          borderRadius: `${radius.control}px`,
                          color: colors.danger,
                          fontSize: 12.5,
                        }}
                      >
                        <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">前置断点未验证：请先完成海涅定理</span>
                      </div>
                    </div>

                    {/* 色卡条 */}
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {swatchItems.map((sw) => (
                        <div
                          key={sw.label}
                          className="inline-flex items-center gap-1.5 px-2 py-1 border"
                          style={{
                            backgroundColor: colors.surfaceSubtle,
                            borderColor: colors.borderSubtle,
                            borderRadius: `${Math.min(radius.nested, 7)}px`,
                            fontSize: 10.5,
                          }}
                        >
                          <span
                            className="h-3 w-3 rounded-[3px] border shrink-0"
                            style={{ backgroundColor: sw.hex, borderColor: colors.border }}
                          />
                          <span style={{ color: colors.textSecondary }}>{sw.label}</span>
                          <span style={{ fontFamily: typographySpec.fontMono, color: colors.textMuted }}>
                            {sw.hex}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* 刷题选项四态（验证作答高频页的一致性） */}
                  <div className="p-4 space-y-2.5" style={cardSurfaceStyle}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[12.5px] font-semibold">刷题选项四态（默认 / 选中 / 答对 / 答错）</span>
                      <span
                        className="px-2 py-0.5 font-medium"
                        style={chipStyle(colors.infoSoft, colors.info)}
                      >
                        单选题
                      </span>
                    </div>
                    <div className="space-y-1.5">
                      {QUIZ_OPTIONS.map((opt) => {
                        const isPicked = selectedOption === opt.key
                        let bg = colors.surfaceSubtle
                        let borderColor = colors.borderSubtle
                        let keyBg = colors.surface
                        let keyFg = colors.textSecondary
                        let tagText: string | null = null
                        let tagColor = colors.textMuted

                        if (opt.state === "correct") {
                          bg = colors.successSoft
                          borderColor = colors.success
                          keyBg = colors.success
                          keyFg = "#FFFFFF"
                          tagText = "正确"
                          tagColor = colors.success
                        } else if (opt.state === "wrong") {
                          bg = colors.dangerSoft
                          borderColor = colors.danger
                          keyBg = colors.danger
                          keyFg = "#FFFFFF"
                          tagText = "易错"
                          tagColor = colors.danger
                        } else if (isPicked) {
                          bg = colors.brandSoft
                          borderColor = colors.brand
                          keyBg = colors.brand
                          keyFg = brandBadgeFg
                          tagText = "已选"
                          tagColor = colors.brandInk
                        }

                        return (
                          <button
                            key={opt.key}
                            type="button"
                            onClick={() => setSelectedOption(opt.key)}
                            className="w-full flex items-center justify-between gap-2.5 px-3 py-2 text-left transition-colors"
                            style={{
                              backgroundColor: bg,
                              border: `1px solid ${borderColor}`,
                              borderRadius: `${radius.nested}px`,
                            }}
                          >
                            <div className="flex items-center gap-2.5 min-w-0">
                              <span
                                className="h-5 w-5 shrink-0 inline-flex items-center justify-center text-[11px] font-semibold"
                                style={{
                                  backgroundColor: keyBg,
                                  color: keyFg,
                                  borderRadius: `${Math.min(radius.control, 6)}px`,
                                  fontFamily: typographySpec.fontMono,
                                }}
                              >
                                {opt.key}
                              </span>
                              <span className="text-[12.5px] truncate" style={{ color: colors.textPrimary }}>
                                {opt.text}
                              </span>
                            </div>
                            {tagText && (
                              <span className="text-[11px] font-medium shrink-0" style={{ color: tagColor }}>
                                {tagText}
                              </span>
                            )}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                </div>
              </section>
            )}
          </main>

          {/* 手机视口底部 5 项 TabBar */}
          {isMobile && (
            <footer
              className="grid grid-cols-5 border-t px-2 py-2 shrink-0 select-none"
              style={{
                backgroundColor: colors.surface,
                borderColor: colors.borderSubtle,
              }}
            >
              {NAV_PRIMARY.map((item) => {
                const Icon = item.icon
                return (
                  <div
                    key={item.id}
                    className="flex flex-col items-center justify-center gap-0.5 py-1"
                    style={{
                      color: item.active ? colors.brandInk : colors.textMuted,
                    }}
                  >
                    <Icon className="h-4 w-4" strokeWidth={item.active ? 2.2 : 1.8} />
                    <span className="text-[10.5px] font-medium">{item.label}</span>
                  </div>
                )
              })}
            </footer>
          )}
        </div>
      </div>
    </div>
  )
}

export function PresetQuickSummary({ config }: { config: ResolvedStyleConfig }) {
  const { colors, radius, typographySpec, elevationSpec } = config
  return (
    <div
      className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-3.5 py-2 text-[11.5px] border-t"
      style={{
        backgroundColor: colors.surfaceSubtle,
        borderColor: colors.borderSubtle,
        color: colors.textSecondary,
        fontFamily: typographySpec.fontMono,
      }}
    >
      <span className="inline-flex items-center gap-1 font-semibold" style={{ color: colors.textPrimary }}>
        <Sparkles className="h-3 w-3" style={{ color: colors.brandInk }} />
        {config.comboCode}
      </span>
      <span>
        圆角 {radius.container}/{radius.cardHero}/{radius.card}/{radius.nested}/{radius.control}/{radius.chip === 999 ? "pill" : radius.chip}px
      </span>
      <span>主标 {typographySpec.pageTitleSize}px · KPI {typographySpec.kpiSize}px · 内距 {typographySpec.cardPadding}px</span>
      <span>{elevationSpec.shortName}</span>
      <span className="inline-flex items-center gap-1" style={{ color: colors.success }}>
        <CheckCircle2 className="h-3 w-3" />
        AA {contrastRatio(colors.textPrimary, colors.surface)}:1
      </span>
    </div>
  )
}
