import {
  ELEVATIONS,
  PALETTES,
  TYPOGRAPHIES,
  getPreset,
  hexToRgbTriplet,
  resolveStyleConfig,
  type ElevationId,
  type PaletteId,
  type PresetId,
  type SemanticPalette,
  type TypographyId,
} from "./tokens"

export const LIVE_PREVIEW_STORAGE_KEY = "zhujian_style_lab_live_preview_v1"
const LIVE_PREVIEW_STYLE_ID = "zhujian-style-lab-live-preview"

export interface LivePreviewSelection {
  paletteId: PaletteId
  elevationId: ElevationId
  typographyId: TypographyId
}

function buildPaletteVarsBlock(c: SemanticPalette): string {
  return `
  --ink: ${c.textPrimary};
  --ink-soft: ${c.textSecondary};
  --ink-disabled: ${c.textMuted};
  --paper: ${c.canvas};
  --paper-2: ${c.surfaceSubtle};
  --paper-deep: ${c.borderSubtle};
  --surface: ${c.surface};
  --surface-soft: ${c.surfaceSubtle};
  --surface-hover: ${c.surfaceSubtle};
  --popover-bg: ${c.popover};
  --sidebar-bg: ${c.sidebar};
  --sidebar-active-bg: ${c.sidebarActiveBg};
  --sea: ${c.brandInk};
  --sea-bright: ${c.brand};
  --sea-subtle: ${c.brandSoft};
  --primary-fg: ${c.actionFg};
  --action-bg: ${c.actionBg};
  --action-hover: ${c.actionHover};
  --action-fg: ${c.actionFg};
  --ember: ${c.accent};
  --ember-subtle: ${c.accentSoft};
  --mist: ${c.border};
  --line: ${c.border};
  --line-light: ${c.borderSubtle};
  --line-strong: ${c.borderStrong};
  --success: ${c.success};
  --success-soft: ${c.successSoft};
  --warning: ${c.warning};
  --warning-soft: ${c.warningSoft};
  --danger: ${c.danger};
  --danger-soft: ${c.dangerSoft};
  --info: ${c.info};
  --info-soft: ${c.infoSoft};
  --emphasis-color: ${c.brandInk};

  --ink-rgb: ${hexToRgbTriplet(c.textPrimary)};
  --ink-soft-rgb: ${hexToRgbTriplet(c.textSecondary)};
  --ink-disabled-rgb: ${hexToRgbTriplet(c.textMuted)};
  --paper-rgb: ${hexToRgbTriplet(c.canvas)};
  --paper-2-rgb: ${hexToRgbTriplet(c.surfaceSubtle)};
  --paper-deep-rgb: ${hexToRgbTriplet(c.borderSubtle)};
  --surface-rgb: ${hexToRgbTriplet(c.surface)};
  --surface-soft-rgb: ${hexToRgbTriplet(c.surfaceSubtle)};
  --popover-rgb: ${hexToRgbTriplet(c.popover)};
  --sidebar-rgb: ${hexToRgbTriplet(c.sidebar)};
  --sea-rgb: ${hexToRgbTriplet(c.brandInk)};
  --sea-bright-rgb: ${hexToRgbTriplet(c.brand)};
  --primary-fg-rgb: ${hexToRgbTriplet(c.actionFg)};
  --action-bg-rgb: ${hexToRgbTriplet(c.actionBg)};
  --action-hover-rgb: ${hexToRgbTriplet(c.actionHover)};
  --action-fg-rgb: ${hexToRgbTriplet(c.actionFg)};
  --ember-rgb: ${hexToRgbTriplet(c.accent)};
  --mist-rgb: ${hexToRgbTriplet(c.border)};
  --input-rgb: ${hexToRgbTriplet(c.border)};
  --success-rgb: ${hexToRgbTriplet(c.success)};
  --warning-rgb: ${hexToRgbTriplet(c.warning)};
  --danger-rgb: ${hexToRgbTriplet(c.danger)};
  --info-rgb: ${hexToRgbTriplet(c.info)};`
}

/**
 * 将 Style Lab 选定组合编译成覆盖全站 CSS 变量与核心控件圆角/壳层的实时预览样式表。
 * 仅用于开发态本地预览，卸载即可 100% 还原默认样式。
 */
export function buildLivePreviewCss(sel: LivePreviewSelection): string {
  const lightCfg = resolveStyleConfig(sel.paletteId, sel.elevationId, sel.typographyId, "light")
  const darkCfg = resolveStyleConfig(sel.paletteId, sel.elevationId, sel.typographyId, "dark")
  const { radius, elevationSpec, typographySpec } = lightCfg

  const pillButtonRules = elevationSpec.pillButtons
    ? `
button[data-slot="button"],
.btn-primary,
.btn-secondary {
  border-radius: 9999px !important;
}`
    : `
button[data-slot="button"],
.btn-primary,
.btn-secondary {
  border-radius: ${radius.control}px !important;
}`

  const seamlessShellRules = elevationSpec.seamlessShell
    ? `
header[data-no-tip] {
  background-color: var(--paper) !important;
  border-bottom-color: transparent !important;
  backdrop-filter: none !important;
}
aside[class*="bg-sidebar"] {
  border-right-color: transparent !important;
  border-top-right-radius: 12px;
  border-bottom-right-radius: 12px;
}`
    : ""

  return `/* 竹渐本地应用实时预览覆盖：${lightCfg.comboCode} */
:root {
  ${buildPaletteVarsBlock(lightCfg.colors)}
  --shadow-xs: ${lightCfg.shadows.control};
  --shadow-sm: ${lightCfg.shadows.l1Card};
  --shadow-card: ${lightCfg.shadows.l1Card};
  --shadow-md: ${lightCfg.shadows.l2Float};
  --shadow-lg: ${lightCfg.shadows.l3Overlay};
  --shadow-float: ${lightCfg.shadows.l3Overlay};
  --radius-2xl: ${radius.cardHero}px;
  --radius-xl: ${radius.card}px;
  --radius-lg: ${radius.card}px;
  --radius-md: ${radius.nested}px;
  --radius-sm: ${radius.control}px;
  --radius: ${radius.card}px;
}

.dark {
  ${buildPaletteVarsBlock(darkCfg.colors)}
  --shadow-xs: ${darkCfg.shadows.control};
  --shadow-sm: ${darkCfg.shadows.l1Card};
  --shadow-card: ${darkCfg.shadows.l1Card};
  --shadow-md: ${darkCfg.shadows.l2Float};
  --shadow-lg: ${darkCfg.shadows.l3Overlay};
  --shadow-float: ${darkCfg.shadows.l3Overlay};
}

body {
  font-family: ${typographySpec.fontSans};
}

.card-paper,
.card-paper-interactive {
  border-radius: ${radius.cardHero}px !important;
  box-shadow: var(--shadow-card) !important;
}

${pillButtonRules}
${seamlessShellRules}
`
}

export function saveLivePreview(sel: LivePreviewSelection | null): void {
  try {
    if (!sel) {
      window.localStorage.removeItem(LIVE_PREVIEW_STORAGE_KEY)
    } else {
      window.localStorage.setItem(LIVE_PREVIEW_STORAGE_KEY, JSON.stringify(sel))
    }
  } catch {
    // ignore
  }
}

export function applyLivePreviewToDocument(sel: LivePreviewSelection | null): void {
  const existing = document.getElementById(LIVE_PREVIEW_STYLE_ID)
  if (!sel) {
    existing?.remove()
    delete document.documentElement.dataset.styleLabPreview
    return
  }
  const styleEl = existing ?? document.createElement("style")
  styleEl.id = LIVE_PREVIEW_STYLE_ID
  styleEl.textContent = buildLivePreviewCss(sel)
  if (!existing) document.head.appendChild(styleEl)
  document.documentElement.dataset.styleLabPreview = `${sel.paletteId}+${sel.elevationId}+${sel.typographyId}`
}

export function parsePresetQueryParam(value: string | null): LivePreviewSelection | null | "off" {
  if (!value) return null
  if (value === "off" || value === "reset" || value === "none") return "off"
  const upper = value.toUpperCase()
  if (upper === "W0" || upper === "V1" || upper === "V2" || upper === "V3" || upper === "V4") {
    const p = getPreset(upper as PresetId)
    return {
      paletteId: p.paletteId,
      elevationId: p.elevationId,
      typographyId: p.typographyId,
    }
  }
  const parts = upper.split("+")
  if (
    parts.length === 3 &&
    parts[0] in PALETTES &&
    parts[1] in ELEVATIONS &&
    parts[2] in TYPOGRAPHIES
  ) {
    return {
      paletteId: parts[0] as PaletteId,
      elevationId: parts[1] as ElevationId,
      typographyId: parts[2] as TypographyId,
    }
  }
  return null
}
