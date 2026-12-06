import { useEffect, useMemo, useState } from "react"
import { Link, useNavigate, useSearchParams } from "react-router-dom"
import {
  Check,
  Columns2,
  Copy,
  Eye,
  ExternalLink,
  Grid2x2,
  Layers,
  Maximize2,
  Monitor,
  Moon,
  RotateCcw,
  Sliders,
  Smartphone,
  Sun,
  Tablet,
  ArrowLeft,
  Code2,
} from "lucide-react"
import { StyleLabCanvas, PresetQuickSummary, type PreviewViewport } from "./StyleLabCanvas"
import { setActiveLivePreview } from "./DevStylePreviewOverlay"
import {
  ELEVATIONS,
  PALETTES,
  STYLE_PRESETS,
  TYPOGRAPHIES,
  buildCssVariablesSnippet,
  buildExportSpec,
  contrastRatio,
  getPreset,
  resolveStyleConfig,
  type ElevationId,
  type PaletteId,
  type PresetId,
  type ThemeMode,
  type TypographyId,
} from "./tokens"

type ViewMode = "single" | "compare" | "grid"

const VIEWPORT_WIDTH: Record<PreviewViewport, string> = {
  desktop: "100%",
  tablet: "820px",
  mobile: "390px",
}

const PALETTE_LIST = Object.values(PALETTES)
const ELEVATION_LIST = Object.values(ELEVATIONS)
const TYPOGRAPHY_LIST = Object.values(TYPOGRAPHIES)

export function StyleLabPage() {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const initialPresetId = (searchParams.get("preset") as PresetId | null) ?? "W0"
  const initialPreset = getPreset(
    STYLE_PRESETS.some((p) => p.id === initialPresetId) ? initialPresetId : "W0",
  )
  const initialPalette = (searchParams.get("palette") as PaletteId | null)
  const initialElevation = (searchParams.get("elevation") as ElevationId | null)
  const initialTypography = (searchParams.get("typography") as TypographyId | null)
  const initialMode = searchParams.get("mode") === "dark" ? "dark" : "light"
  const initialView = (["single", "compare", "grid"].includes(searchParams.get("view") ?? "")
    ? searchParams.get("view")
    : "single") as ViewMode
  const initialViewport = (["desktop", "tablet", "mobile"].includes(searchParams.get("viewport") ?? "")
    ? searchParams.get("viewport")
    : "desktop") as PreviewViewport
  const initialAnnotations = searchParams.get("annotations") !== "0"
  const initialCompareLeft = searchParams.get("compareLeft")
  const initialCompareRight = searchParams.get("compareRight")

  const [viewMode, setViewMode] = useState<ViewMode>(initialView)
  const [mode, setMode] = useState<ThemeMode>(initialMode)
  const [viewport, setViewport] = useState<PreviewViewport>(initialViewport)
  const [showAnnotations, setShowAnnotations] = useState(initialAnnotations)
  const [showSpecDrawer, setShowSpecDrawer] = useState(false)
  const [copiedKind, setCopiedKind] = useState<"summary" | "css" | "json" | null>(null)

  // 三轴独立状态（支持 URL 查询参数直达）
  const [paletteId, setPaletteId] = useState<PaletteId>(
    initialPalette && initialPalette in PALETTES ? initialPalette : initialPreset.paletteId,
  )
  const [elevationId, setElevationId] = useState<ElevationId>(
    initialElevation && initialElevation in ELEVATIONS ? initialElevation : initialPreset.elevationId,
  )
  const [typographyId, setTypographyId] = useState<TypographyId>(
    initialTypography && initialTypography in TYPOGRAPHIES ? initialTypography : initialPreset.typographyId,
  )

  // 双栏 PK 默认：原 Web 端 1:1 (W0) vs 轻灰竹绿精修 (V2)
  const [compareLeft, setCompareLeft] = useState<PresetId | "CURRENT">(
    initialCompareLeft === "CURRENT" ||
      STYLE_PRESETS.some((p) => p.id === initialCompareLeft)
      ? (initialCompareLeft as PresetId | "CURRENT")
      : "W0",
  )
  const [compareRight, setCompareRight] = useState<PresetId>(
    STYLE_PRESETS.some((p) => p.id === initialCompareRight)
      ? (initialCompareRight as PresetId)
      : "V2",
  )

  const handleApplyToRealApp = () => {
    const token = currentConfig.matchedPreset?.id ?? `${paletteId}+${elevationId}+${typographyId}`
    setActiveLivePreview({ paletteId, elevationId, typographyId })
    navigate(`/?stylePreview=${encodeURIComponent(token)}`)
  }

  const currentConfig = useMemo(
    () => resolveStyleConfig(paletteId, elevationId, typographyId, mode),
    [paletteId, elevationId, typographyId, mode],
  )

  const applyPreset = (id: PresetId) => {
    const preset = getPreset(id)
    setPaletteId(preset.paletteId)
    setElevationId(preset.elevationId)
    setTypographyId(preset.typographyId)
  }

  // 快捷键 1/2/3/4 秒切 V1~V4，D 切换明暗
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement
      ) {
        return
      }
      const preset = STYLE_PRESETS.find((p) => p.shortcut === e.key)
      if (preset) {
        applyPreset(preset.id)
        if (viewMode === "grid") setViewMode("single")
        return
      }
      if (e.key === "d" || e.key === "D") {
        setMode((prev) => (prev === "light" ? "dark" : "light"))
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [viewMode])

  const leftCompareConfig = useMemo(() => {
    if (compareLeft === "CURRENT") return currentConfig
    const p = getPreset(compareLeft)
    return resolveStyleConfig(p.paletteId, p.elevationId, p.typographyId, mode)
  }, [compareLeft, currentConfig, mode])

  const rightCompareConfig = useMemo(() => {
    const p = getPreset(compareRight)
    return resolveStyleConfig(p.paletteId, p.elevationId, p.typographyId, mode)
  }, [compareRight, mode])

  const allPresetConfigs = useMemo(
    () =>
      STYLE_PRESETS.map((p) => ({
        preset: p,
        config: resolveStyleConfig(p.paletteId, p.elevationId, p.typographyId, mode),
      })),
    [mode],
  )

  const handleCopy = async (kind: "summary" | "css" | "json") => {
    const text =
      kind === "summary"
        ? `我选定竹渐 UI 终版组合：${currentConfig.comboCode}（配色：${currentConfig.paletteSpec.name} / 层级圆角阴影：${currentConfig.elevationSpec.name} / 排版密度：${currentConfig.typographySpec.name}）`
        : kind === "css"
          ? buildCssVariablesSnippet(currentConfig)
          : buildExportSpec(currentConfig)

    try {
      await navigator.clipboard.writeText(text)
      setCopiedKind(kind)
      setTimeout(() => setCopiedKind(null), 2000)
    } catch {
      setShowSpecDrawer(true)
    }
  }

  const studioBg = mode === "dark" ? "#0A0B0D" : "#ECEFF2"
  const studioBarBg = mode === "dark" ? "rgba(16, 18, 22, 0.92)" : "rgba(255, 255, 255, 0.92)"
  const studioBorder = mode === "dark" ? "#262A32" : "#D6DCE3"
  const studioText = mode === "dark" ? "#F3F5F7" : "#12161B"
  const studioMuted = mode === "dark" ? "#959FA9" : "#55606C"
  const studioChipBg = mode === "dark" ? "#1A1E24" : "#F1F4F7"

  return (
    <div
      className="min-h-dvh w-full transition-colors duration-200"
      style={{
        backgroundColor: studioBg,
        color: studioText,
        fontFamily: currentConfig.typographySpec.fontSans,
      }}
    >
      {/* 顶部工作室控制条 */}
      <header
        className="sticky top-0 z-40 border-b backdrop-blur-md"
        style={{ backgroundColor: studioBarBg, borderColor: studioBorder }}
      >
        <div className="mx-auto max-w-[1640px] px-4 py-2.5 lg:px-6 space-y-2.5">
          {/* 第一行：标题 + 视图模式 + 视口 + 明暗 + 标注 + 复制规格 */}
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex items-center gap-3 min-w-0">
              <Link
                to="/"
                className="inline-flex items-center gap-1 h-8 px-2.5 rounded-[8px] border text-[12px] font-medium transition-opacity hover:opacity-80"
                style={{ borderColor: studioBorder, color: studioMuted }}
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>返回应用</span>
              </Link>
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-[14px] font-semibold">竹渐 · 单页多方案样式对比台（Style Lab）</span>
                  <span
                    className="px-1.5 py-0.5 rounded-[4px] font-mono text-[10px] font-medium"
                    style={{ backgroundColor: studioChipBg, color: studioMuted }}
                  >
                    DEV ONLY
                  </span>
                  <span
                    className="px-2 py-0.5 rounded-full font-mono text-[11px] font-semibold"
                    style={{
                      backgroundColor: currentConfig.colors.brandSoft,
                      color: currentConfig.colors.brandInk,
                    }}
                  >
                    {currentConfig.isCustomMix ? `混搭 ${currentConfig.comboCode}` : `预设 ${currentConfig.comboCode}`}
                  </span>
                </div>
                <div className="text-[11px]" style={{ color: studioMuted }}>
                  快捷键 0(原 Web) / 1 / 2 / 3 / 4 秒切方案 · 按 D 切换明暗 · 支持三轴混搭与真实本地应用实时预览
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {/* 视图切换：单页 / 双栏 PK / 四宫格 */}
              <div
                className="inline-flex items-center p-0.5 rounded-[8px] border"
                style={{ backgroundColor: studioChipBg, borderColor: studioBorder }}
              >
                {(
                  [
                    { id: "single", label: "单页沉浸", icon: Maximize2 },
                    { id: "compare", label: "双栏 PK", icon: Columns2 },
                    { id: "grid", label: "四宫格", icon: Grid2x2 },
                  ] as const
                ).map((tab) => {
                  const Icon = tab.icon
                  const active = viewMode === tab.id
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setViewMode(tab.id)}
                      className="inline-flex items-center gap-1.5 px-2.5 h-7 rounded-[6px] text-[12px] font-medium transition-colors"
                      style={{
                        backgroundColor: active ? (mode === "dark" ? "#2A303A" : "#FFFFFF") : "transparent",
                        color: active ? studioText : studioMuted,
                      }}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      <span>{tab.label}</span>
                    </button>
                  )
                })}
              </div>

              {/* 视口切换（单页模式下） */}
              {viewMode === "single" && (
                <div
                  className="inline-flex items-center p-0.5 rounded-[8px] border"
                  style={{ backgroundColor: studioChipBg, borderColor: studioBorder }}
                >
                  {(
                    [
                      { id: "desktop", label: "桌面", icon: Monitor },
                      { id: "tablet", label: "平板", icon: Tablet },
                      { id: "mobile", label: "手机", icon: Smartphone },
                    ] as const
                  ).map((vp) => {
                    const Icon = vp.icon
                    const active = viewport === vp.id
                    return (
                      <button
                        key={vp.id}
                        type="button"
                        onClick={() => setViewport(vp.id)}
                        className="inline-flex items-center gap-1 px-2 h-7 rounded-[6px] text-[12px] font-medium"
                        style={{
                          backgroundColor: active ? (mode === "dark" ? "#2A303A" : "#FFFFFF") : "transparent",
                          color: active ? studioText : studioMuted,
                        }}
                      >
                        <Icon className="h-3.5 w-3.5" />
                        <span className="hidden sm:inline">{vp.label}</span>
                      </button>
                    )
                  })}
                </div>
              )}

              {/* 明暗切换 */}
              <button
                type="button"
                onClick={() => setMode((m) => (m === "light" ? "dark" : "light"))}
                className="inline-flex items-center gap-1.5 px-2.5 h-8 rounded-[8px] border text-[12px] font-medium"
                style={{ borderColor: studioBorder, backgroundColor: studioChipBg, color: studioText }}
              >
                {mode === "light" ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
                <span>{mode === "light" ? "浅色" : "深色"}</span>
              </button>

              {/* 层级角标标注开关 */}
              <button
                type="button"
                onClick={() => setShowAnnotations((v) => !v)}
                className="inline-flex items-center gap-1.5 px-2.5 h-8 rounded-[8px] border text-[12px] font-medium"
                style={{
                  borderColor: showAnnotations ? currentConfig.colors.brand : studioBorder,
                  backgroundColor: showAnnotations ? currentConfig.colors.brandSoft : studioChipBg,
                  color: showAnnotations ? currentConfig.colors.brandInk : studioMuted,
                }}
              >
                <Eye className="h-3.5 w-3.5" />
                <span>层级标注</span>
              </button>

              {/* 复制组合摘要 */}
              <button
                type="button"
                onClick={() => void handleCopy("summary")}
                className="inline-flex items-center gap-1.5 px-2.5 h-8 rounded-[8px] border text-[12px] font-medium"
                style={{ borderColor: studioBorder, backgroundColor: studioChipBg, color: studioText }}
              >
                {copiedKind === "summary" ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                <span>{copiedKind === "summary" ? "已复制" : `复制 (${currentConfig.comboCode})`}</span>
              </button>

              {/* 应用到当前本地应用做实时预览 */}
              <button
                type="button"
                onClick={handleApplyToRealApp}
                className="inline-flex items-center gap-1.5 px-3 h-8 rounded-[8px] text-[12px] font-semibold transition-opacity hover:opacity-90"
                style={{
                  backgroundColor: currentConfig.colors.actionBg,
                  color: currentConfig.colors.actionFg,
                }}
                title="将当前选定样式实时应用到真实本地应用的所有页面（可随时一键恢复默认）"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                <span>应用到真实应用预览</span>
              </button>

              {/* 展开完整 Token 规格 */}
              <button
                type="button"
                onClick={() => setShowSpecDrawer((v) => !v)}
                className="inline-flex items-center gap-1 px-2.5 h-8 rounded-[8px] border text-[12px] font-medium"
                style={{ borderColor: studioBorder, backgroundColor: studioChipBg, color: studioText }}
              >
                <Code2 className="h-3.5 w-3.5" />
                <span>参数表</span>
              </button>
            </div>
          </div>

          {/* 第二行：4 套整装预设 + 三轴独立混搭条 */}
          <div
            className="flex flex-wrap items-center justify-between gap-2.5 pt-2 border-t"
            style={{ borderColor: studioBorder }}
          >
            {/* 4 套整装预设快捷按钮 */}
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-medium mr-1" style={{ color: studioMuted }}>
                整装预设:
              </span>
              {STYLE_PRESETS.map((preset) => {
                const isSelected = currentConfig.matchedPreset?.id === preset.id
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => {
                      applyPreset(preset.id)
                      if (viewMode === "grid") setViewMode("single")
                    }}
                    className="inline-flex items-center gap-1.5 px-2.5 h-7 rounded-[7px] border text-[12px] font-medium transition-colors"
                    style={{
                      borderColor: isSelected ? currentConfig.colors.brand : studioBorder,
                      backgroundColor: isSelected ? currentConfig.colors.brandSoft : "transparent",
                      color: isSelected ? currentConfig.colors.brandInk : studioText,
                    }}
                  >
                    <span
                      className="inline-flex h-4 w-4 items-center justify-center rounded-[4px] font-mono text-[10px]"
                      style={{ backgroundColor: studioChipBg, color: studioMuted }}
                    >
                      {preset.shortcut}
                    </span>
                    <span>{preset.name}</span>
                  </button>
                )
              })}
            </div>

            {/* 三轴独立混搭器 */}
            <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
              <span className="inline-flex items-center gap-1 font-medium" style={{ color: studioMuted }}>
                <Sliders className="h-3.5 w-3.5" />
                三轴混搭:
              </span>

              <label className="inline-flex items-center gap-1.5">
                <span style={{ color: studioMuted }}>配色</span>
                <select
                  aria-label="选择配色体系"
                  value={paletteId}
                  onChange={(e) => setPaletteId(e.target.value as PaletteId)}
                  className="h-7 px-2 rounded-[6px] border text-[12px] outline-none"
                  style={{ backgroundColor: studioChipBg, borderColor: studioBorder, color: studioText }}
                >
                  {PALETTE_LIST.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.id} · {p.shortName}
                    </option>
                  ))}
                </select>
              </label>

              <label className="inline-flex items-center gap-1.5">
                <span style={{ color: studioMuted }}>圆角阴影</span>
                <select
                  aria-label="选择圆角与阴影层级"
                  value={elevationId}
                  onChange={(e) => setElevationId(e.target.value as ElevationId)}
                  className="h-7 px-2 rounded-[6px] border text-[12px] outline-none"
                  style={{ backgroundColor: studioChipBg, borderColor: studioBorder, color: studioText }}
                >
                  {ELEVATION_LIST.map((el) => (
                    <option key={el.id} value={el.id}>
                      {el.id} · {el.shortName} ({el.radius.card}/{el.radius.nested}px)
                    </option>
                  ))}
                </select>
              </label>

              <label className="inline-flex items-center gap-1.5">
                <span style={{ color: studioMuted }}>排版密度</span>
                <select
                  aria-label="选择排版密度"
                  value={typographyId}
                  onChange={(e) => setTypographyId(e.target.value as TypographyId)}
                  className="h-7 px-2 rounded-[6px] border text-[12px] outline-none"
                  style={{ backgroundColor: studioChipBg, borderColor: studioBorder, color: studioText }}
                >
                  {TYPOGRAPHY_LIST.map((ty) => (
                    <option key={ty.id} value={ty.id}>
                      {ty.id} · {ty.shortName}
                    </option>
                  ))}
                </select>
              </label>

              {currentConfig.isCustomMix && (
                <button
                  type="button"
                  onClick={() => applyPreset(paletteId)}
                  className="inline-flex items-center gap-1 px-2 h-7 rounded-[6px] border text-[11px]"
                  style={{ borderColor: studioBorder, color: studioMuted }}
                  title="还原为该配色对应的默认整装预设"
                >
                  <RotateCcw className="h-3 w-3" />
                  <span>还原预设</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </header>

      {/* 可折叠参数对照矩阵与 CSS/JSON 导出区 */}
      {showSpecDrawer && (
        <section
          className="mx-auto max-w-[1640px] px-4 pt-4 lg:px-6"
        >
          <div
            className="rounded-[14px] border p-4 space-y-4"
            style={{
              backgroundColor: mode === "dark" ? "#121419" : "#FFFFFF",
              borderColor: studioBorder,
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Layers className="h-4 w-4" style={{ color: currentConfig.colors.brandInk }} />
                <span className="text-[14px] font-semibold">4 套核心方案量化参数横评矩阵（{mode === "light" ? "浅色" : "深色"}模式）</span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleCopy("css")}
                  className="inline-flex items-center gap-1 px-2.5 h-7 rounded-[6px] border text-[11.5px] font-medium"
                  style={{ borderColor: studioBorder, backgroundColor: studioChipBg }}
                >
                  {copiedKind === "css" ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                  <span>复制当前 CSS 变量</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleCopy("json")}
                  className="inline-flex items-center gap-1 px-2.5 h-7 rounded-[6px] border text-[11.5px] font-medium"
                  style={{ borderColor: studioBorder, backgroundColor: studioChipBg }}
                >
                  {copiedKind === "json" ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                  <span>复制当前 JSON Token</span>
                </button>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-[12px]">
                <thead>
                  <tr className="border-b" style={{ borderColor: studioBorder, color: studioMuted }}>
                    <th className="py-2 pr-3 font-medium">方案</th>
                    <th className="py-2 px-3 font-medium">画布 / 卡片底色</th>
                    <th className="py-2 px-3 font-medium">品牌主色 / 主按钮</th>
                    <th className="py-2 px-3 font-medium">6 级圆角 (L0~L5)</th>
                    <th className="py-2 px-3 font-medium">阴影与描边策略</th>
                    <th className="py-2 px-3 font-medium">主标 / KPI / 内距</th>
                    <th className="py-2 pl-3 font-medium">正文对比度</th>
                  </tr>
                </thead>
                <tbody>
                  {allPresetConfigs.map(({ preset, config }) => (
                    <tr
                      key={preset.id}
                      className="border-b last:border-b-0"
                      style={{ borderColor: studioBorder }}
                    >
                      <td className="py-2.5 pr-3 font-semibold whitespace-nowrap">{preset.name}</td>
                      <td className="py-2.5 px-3 font-mono whitespace-nowrap">
                        {config.colors.canvas} / {config.colors.surface}
                      </td>
                      <td className="py-2.5 px-3 font-mono whitespace-nowrap">
                        {config.colors.brand} / {config.colors.actionBg}
                      </td>
                      <td className="py-2.5 px-3 font-mono whitespace-nowrap">
                        {config.radius.container}/{config.radius.cardHero}/{config.radius.card}/{config.radius.nested}/{config.radius.control}/{config.radius.chip === 999 ? "pill" : config.radius.chip}
                      </td>
                      <td className="py-2.5 px-3">{config.elevationSpec.borderStrategy}</td>
                      <td className="py-2.5 px-3 font-mono whitespace-nowrap">
                        {config.typographySpec.pageTitleSize}px / {config.typographySpec.kpiSize}px / {config.typographySpec.cardPadding}px
                      </td>
                      <td className="py-2.5 pl-3 font-mono whitespace-nowrap">
                        {contrastRatio(config.colors.textPrimary, config.colors.surface)}:1
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <pre
              className="p-3 rounded-[10px] border text-[11px] overflow-x-auto max-h-56"
              style={{
                backgroundColor: studioChipBg,
                borderColor: studioBorder,
                fontFamily: currentConfig.typographySpec.fontMono,
              }}
            >
              {buildCssVariablesSnippet(currentConfig)}
            </pre>
          </div>
        </section>
      )}

      {/* 主画布展示区 */}
      <main className="mx-auto max-w-[1640px] px-4 py-5 lg:px-6">
        {/* 模式 1：单页沉浸预览 */}
        {viewMode === "single" && (
          <div className="space-y-4">
            {/* 当前组合三轴说明卡片条 */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div
                className="rounded-[12px] border p-3.5"
                style={{
                  backgroundColor: mode === "dark" ? "#121419" : "#FFFFFF",
                  borderColor: studioBorder,
                }}
              >
                <div className="text-[11px] font-mono" style={{ color: studioMuted }}>
                  配色轴 · {currentConfig.paletteSpec.origin}
                </div>
                <div className="text-[13.5px] font-semibold mt-0.5">{currentConfig.paletteSpec.name}</div>
                <div className="text-[12px] mt-1 leading-relaxed" style={{ color: studioMuted }}>
                  {currentConfig.paletteSpec.tagline}
                </div>
                <div className="text-[11px] mt-1.5" style={{ color: currentConfig.colors.brandInk }}>
                  暗色基底：{currentConfig.paletteSpec.darkBaseLabel}
                </div>
              </div>

              <div
                className="rounded-[12px] border p-3.5"
                style={{
                  backgroundColor: mode === "dark" ? "#121419" : "#FFFFFF",
                  borderColor: studioBorder,
                }}
              >
                <div className="text-[11px] font-mono" style={{ color: studioMuted }}>
                  圆角与海拔阴影轴 · 严格嵌套
                </div>
                <div className="text-[13.5px] font-semibold mt-0.5">{currentConfig.elevationSpec.name}</div>
                <div className="text-[12px] mt-1 leading-relaxed" style={{ color: studioMuted }}>
                  {currentConfig.elevationSpec.tagline}
                </div>
                <div className="text-[11px] mt-1.5 font-mono" style={{ color: currentConfig.colors.brandInk }}>
                  L0:{currentConfig.radius.container} · L1:{currentConfig.radius.cardHero} · L2:{currentConfig.radius.card} · L3:{currentConfig.radius.nested} · L4:{currentConfig.radius.control}px
                </div>
              </div>

              <div
                className="rounded-[12px] border p-3.5"
                style={{
                  backgroundColor: mode === "dark" ? "#121419" : "#FFFFFF",
                  borderColor: studioBorder,
                }}
              >
                <div className="text-[11px] font-mono" style={{ color: studioMuted }}>
                  排版字阶与密度轴 · Operate 模式
                </div>
                <div className="text-[13.5px] font-semibold mt-0.5">{currentConfig.typographySpec.name}</div>
                <div className="text-[12px] mt-1 leading-relaxed" style={{ color: studioMuted }}>
                  {currentConfig.typographySpec.tagline}
                </div>
                <div className="text-[11px] mt-1.5" style={{ color: currentConfig.colors.brandInk }}>
                  CTA 策略：{currentConfig.paletteSpec.ctaPhilosophy}
                </div>
              </div>
            </div>

            {/* 自适应视口容器 */}
            <div
              className="mx-auto transition-all duration-200"
              style={{ width: VIEWPORT_WIDTH[viewport], maxWidth: "100%" }}
            >
              <StyleLabCanvas
                config={currentConfig}
                viewport={viewport}
                showAnnotations={showAnnotations}
                showRuler
              />
            </div>
          </div>
        )}

        {/* 模式 2：双栏并排 PK */}
        {viewMode === "compare" && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
              {/* 左栏 */}
              <div className="space-y-2.5 min-w-0">
                <div
                  className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 rounded-[10px] border"
                  style={{
                    backgroundColor: mode === "dark" ? "#121419" : "#FFFFFF",
                    borderColor: studioBorder,
                  }}
                >
                  <span className="text-[12.5px] font-semibold">左侧方案</span>
                  <select
                    aria-label="左侧 PK 方案"
                    value={compareLeft}
                    onChange={(e) => setCompareLeft(e.target.value as PresetId | "CURRENT")}
                    className="h-7 px-2 rounded-[6px] border text-[12px]"
                    style={{ backgroundColor: studioChipBg, borderColor: studioBorder, color: studioText }}
                  >
                    <option value="CURRENT">当前混搭 ({currentConfig.comboCode})</option>
                    {STYLE_PRESETS.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="overflow-hidden rounded-[24px]">
                  <StyleLabCanvas
                    config={leftCompareConfig}
                    viewport="tablet"
                    showAnnotations={showAnnotations}
                    compactPreview
                    showRuler={false}
                  />
                  <PresetQuickSummary config={leftCompareConfig} />
                </div>
              </div>

              {/* 右栏 */}
              <div className="space-y-2.5 min-w-0">
                <div
                  className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 rounded-[10px] border"
                  style={{
                    backgroundColor: mode === "dark" ? "#121419" : "#FFFFFF",
                    borderColor: studioBorder,
                  }}
                >
                  <span className="text-[12.5px] font-semibold">右侧方案</span>
                  <select
                    aria-label="右侧 PK 方案"
                    value={compareRight}
                    onChange={(e) => setCompareRight(e.target.value as PresetId)}
                    className="h-7 px-2 rounded-[6px] border text-[12px]"
                    style={{ backgroundColor: studioChipBg, borderColor: studioBorder, color: studioText }}
                  >
                    {STYLE_PRESETS.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="overflow-hidden rounded-[24px]">
                  <StyleLabCanvas
                    config={rightCompareConfig}
                    viewport="tablet"
                    showAnnotations={showAnnotations}
                    compactPreview
                    showRuler={false}
                  />
                  <PresetQuickSummary config={rightCompareConfig} />
                </div>
              </div>
            </div>
          </div>
        )}

        {/* 模式 3：2×2 四宫格总览 */}
        {viewMode === "grid" && (
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
            {allPresetConfigs.map(({ preset, config }) => (
              <div
                key={preset.id}
                className="rounded-[16px] border overflow-hidden flex flex-col"
                style={{
                  backgroundColor: mode === "dark" ? "#121419" : "#FFFFFF",
                  borderColor: studioBorder,
                }}
              >
                <div
                  className="flex items-center justify-between gap-2 px-4 py-2.5 border-b"
                  style={{ borderColor: studioBorder }}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-[13.5px] font-semibold">{preset.name}</span>
                      <span
                        className="px-2 py-0.5 rounded-full text-[10.5px] font-medium"
                        style={{
                          backgroundColor: config.colors.brandSoft,
                          color: config.colors.brandInk,
                        }}
                      >
                        {preset.badge}
                      </span>
                    </div>
                    <div className="text-[11px] truncate" style={{ color: studioMuted }}>
                      {preset.subtitle}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      applyPreset(preset.id)
                      setViewMode("single")
                    }}
                    className="shrink-0 px-2.5 h-7 rounded-[6px] border text-[11.5px] font-medium"
                    style={{ borderColor: studioBorder, backgroundColor: studioChipBg, color: studioText }}
                  >
                    单页细看
                  </button>
                </div>

                <div className="p-3 flex-1" style={{ backgroundColor: studioBg }}>
                  <StyleLabCanvas
                    config={config}
                    viewport="tablet"
                    showAnnotations={showAnnotations}
                    compactPreview
                    showRuler={false}
                  />
                </div>
                <PresetQuickSummary config={config} />
              </div>
            ))}
          </div>
        )}
      </main>
    </div>
  )
}
