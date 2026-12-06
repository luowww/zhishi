import { describe, expect, it } from "vitest"
import {
  ELEVATIONS,
  PALETTES,
  STYLE_PRESETS,
  TYPOGRAPHIES,
  buildCssVariablesSnippet,
  buildExportSpec,
  contrastRatio,
  resolveStyleConfig,
  type ElevationId,
  type PaletteId,
  type ThemeMode,
} from "./tokens"
import { buildLivePreviewCss, parsePresetQueryParam } from "./livePreview"

describe("style-lab tokens & invariants", () => {
  it("enforces strict concentric radius hierarchy (container > cardHero > card > nested) across S0-S4", () => {
    for (const id of Object.keys(ELEVATIONS) as ElevationId[]) {
      const { radius } = ELEVATIONS[id]
      expect(radius.container, `${id}.container > cardHero`).toBeGreaterThan(radius.cardHero)
      expect(radius.cardHero, `${id}.cardHero > card`).toBeGreaterThan(radius.card)
      expect(radius.card, `${id}.card > nested`).toBeGreaterThan(radius.nested)
      expect(radius.control, `${id}.control <= card`).toBeLessThanOrEqual(radius.card)
    }
  })

  it("extracts exact 1:1 original zhishi-web foggy-baseline palette & geometry in W0/S0/T0", () => {
    expect(PALETTES.W0.light.canvas).toBe("#FAF9F8")
    expect(PALETTES.W0.light.sidebar).toBe("#F6F5F3")
    expect(PALETTES.W0.light.sidebarActiveBg).toBe("#FFFFFF")
    expect(PALETTES.W0.light.surfaceSubtle).toBe("#F3F6F5")
    expect(PALETTES.W0.light.brand).toBe("#7B9C9A")
    expect(PALETTES.W0.light.actionBg).toBe("#7B9C9A")
    expect(PALETTES.W0.light.actionFg).toBe("#000000")
    expect(PALETTES.W0.light.accent).toBe("#DD713C")
    expect(PALETTES.W0.dark.canvas).toBe("#111317")
    expect(PALETTES.W0.dark.sidebarActiveBg).toBe("#1C1E22")
    expect(PALETTES.W0.dark.brand).toBe("#669984")
    expect(PALETTES.W0.dark.actionFg).toBe("#000000")

    expect(ELEVATIONS.S0.pillButtons).toBe(true)
    expect(ELEVATIONS.S0.seamlessShell).toBe(true)
    expect(ELEVATIONS.S0.radius).toEqual({
      container: 28,
      cardHero: 24,
      card: 20,
      nested: 12,
      control: 12,
      chip: 999,
    })
    expect(TYPOGRAPHIES.T0.pageTitleSize).toBe(28)
    expect(TYPOGRAPHIES.T0.sectionTitleSize).toBe(20)
  })

  it("meets WCAG AA contrast (>= 4.5:1) for primary/secondary text & CTA across all W0 + V1-V4 Light/Dark palettes", () => {
    const modes: ThemeMode[] = ["light", "dark"]
    for (const id of Object.keys(PALETTES) as PaletteId[]) {
      for (const mode of modes) {
        const c = PALETTES[id][mode]
        expect(contrastRatio(c.textPrimary, c.surface), `${id}.${mode} primary on surface`).toBeGreaterThanOrEqual(7)
        expect(contrastRatio(c.textSecondary, c.surface), `${id}.${mode} secondary on surface`).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(c.textPrimary, c.canvas), `${id}.${mode} primary on canvas`).toBeGreaterThanOrEqual(7)
        expect(contrastRatio(c.actionFg, c.actionBg), `${id}.${mode} CTA button`).toBeGreaterThanOrEqual(4.5)
        if (c.anchorBg && c.anchorFg && c.anchorSubtleFg) {
          expect(contrastRatio(c.anchorFg, c.anchorBg), `${id}.${mode} anchor fg`).toBeGreaterThanOrEqual(7)
          expect(contrastRatio(c.anchorSubtleFg, c.anchorBg), `${id}.${mode} anchor subtle`).toBeGreaterThanOrEqual(4.5)
        }
      }
    }
  })

  it("resolves both full presets and arbitrary 3-axis custom mixes accurately", () => {
    for (const preset of STYLE_PRESETS) {
      const resolved = resolveStyleConfig(preset.paletteId, preset.elevationId, preset.typographyId, "light")
      expect(resolved.isCustomMix).toBe(false)
      expect(resolved.matchedPreset?.id).toBe(preset.id)
    }

    const custom = resolveStyleConfig("W0", "S2", "T2", "dark")
    expect(custom.isCustomMix).toBe(true)
    expect(custom.matchedPreset).toBeNull()
    expect(custom.comboCode).toBe("W0+S2+T2")
    expect(custom.radius).toEqual(ELEVATIONS.S2.radius)
    expect(custom.typographySpec).toEqual(TYPOGRAPHIES.T2)
  })

  it("exports valid JSON spec, CSS variables snippet, and live preview stylesheet for W0", () => {
    const cfg = resolveStyleConfig("W0", "S0", "T0", "light")
    const json = JSON.parse(buildExportSpec(cfg))
    expect(json.comboCode).toBe("W0+S0+T0")
    expect(json.axes.elevation.pillButtons).toBe(true)

    const css = buildCssVariablesSnippet(cfg)
    expect(css).toContain("--radius-control: 9999px;")
    expect(css).toContain("--action-bg: #7B9C9A;")
    expect(css).toContain("--action-fg: #000000;")

    const liveCss = buildLivePreviewCss({ paletteId: "W0", elevationId: "S0", typographyId: "T0" })
    expect(liveCss).toContain("--paper-rgb: 250 249 248;")
    expect(liveCss).toContain("--action-bg-rgb: 123 156 154;")
    expect(liveCss).toContain("border-radius: 9999px !important;")
    expect(liveCss).toContain("border-bottom-color: transparent !important;")

    expect(parsePresetQueryParam("W0")).toEqual({ paletteId: "W0", elevationId: "S0", typographyId: "T0" })
    expect(parsePresetQueryParam("off")).toBe("off")
  })
})
