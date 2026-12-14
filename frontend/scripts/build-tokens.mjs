import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, "..")
const tokensPath = path.join(rootDir, "design-system", "design-tokens.json")
const outPath = path.join(rootDir, "src", "styles", "tokens.generated.css")

function hexToRgb(hex) {
  if (typeof hex !== "string" || !hex.startsWith("#")) return null
  const clean = hex.slice(1)
  if (clean.length !== 6) return null
  const r = parseInt(clean.slice(0, 2), 16)
  const g = parseInt(clean.slice(2, 4), 16)
  const b = parseInt(clean.slice(4, 6), 16)
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null
  return `${r} ${g} ${b}`
}

function hexToHsl(hex) {
  const rgb = hexToRgb(hex)
  if (!rgb) return null
  const [r, g, b] = rgb.split(" ").map((n) => Number(n) / 255)
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  let h = 0
  let s = 0
  if (max !== min) {
    const d = max - min
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6
    else if (max === g) h = ((b - r) / d + 2) / 6
    else h = ((r - g) / d + 4) / 6
  }
  return `${Math.round(h * 360)} ${Math.round(s * 100)}% ${Math.round(l * 100)}%`
}

const COLOR_MAP = [
  ["shell", "--shell", "--shell-rgb"],
  ["paper", "--paper", "--paper-rgb"],
  ["paper2", "--paper-2", "--paper-2-rgb"],
  ["paperDeep", "--paper-deep", "--paper-deep-rgb"],
  ["surface", "--surface", "--surface-rgb"],
  ["surfaceSubtle", "--surface-subtle", "--surface-subtle-rgb"],
  ["surfaceSoft", "--surface-soft", "--surface-soft-rgb"],
  ["surfaceHover", "--surface-hover", null],
  ["popover", "--popover-bg", "--popover-rgb"],
  ["sidebar", "--sidebar-bg", "--sidebar-rgb"],
  ["sidebarActive", "--sidebar-active-bg", "--sidebar-active-rgb"],
  ["iosGrouped", "--ios-grouped", "--ios-grouped-rgb"],
  ["iosCard", "--ios-card", "--ios-card-rgb"],
  ["hover", "--hover-soft", "--hover-soft-rgb"],
  ["activeNav", "--active-nav", "--active-nav-rgb"],
  ["ink", "--ink", "--ink-rgb"],
  ["inkSoft", "--ink-soft", "--ink-soft-rgb"],
  ["inkDisabled", "--ink-disabled", "--ink-disabled-rgb"],
  ["inkQuaternary", "--ink-quaternary", null],
  ["sea", "--sea", "--sea-rgb"],
  ["seaBright", "--sea-bright", "--sea-bright-rgb"],
  ["seaSubtle", "--sea-subtle", null],
  ["actionBg", "--action-bg", "--action-bg-rgb"],
  ["actionHover", "--action-hover", "--action-hover-rgb"],
  ["actionFg", "--action-fg", "--action-fg-rgb"],
  ["primaryFg", "--primary-fg", "--primary-fg-rgb"],
  ["ember", "--ember", "--ember-rgb"],
  ["emberSubtle", "--ember-subtle", null],
  ["mist", "--mist", "--mist-rgb"],
  ["line", "--line", null],
  ["lineLight", "--line-light", null],
  ["lineStrong", "--line-strong", null],
  ["input", "--input-color", "--input-rgb"],
  ["success", "--success", "--success-rgb"],
  ["successSoft", "--success-soft", null],
  ["warning", "--warning", "--warning-rgb"],
  ["warningSoft", "--warning-soft", null],
  ["danger", "--danger", "--danger-rgb"],
  ["dangerSoft", "--danger-soft", null],
  ["info", "--info", "--info-rgb"],
  ["infoSoft", "--info-soft", null],
  ["glassBg", "--glass-bg", null],
  ["glassBorder", "--glass-border", null],
  ["glassHighlight", "--glass-highlight", null],
  ["glassPillActive", "--glass-pill-active", null],
  ["glassCameraBg", "--glass-camera-bg", null],
  ["selectionBg", "--selection-bg", null],
  ["skeletonSheen", "--skeleton-sheen", null],
]

function emitThemeLines(colors, shadows) {
  const lines = []
  for (const [key, cssVar, rgbVar] of COLOR_MAP) {
    const val = colors[key]
    if (!val) continue
    lines.push(`    ${cssVar}: ${val};`)
    if (rgbVar) {
      const rgb = hexToRgb(val)
      if (rgb) lines.push(`    ${rgbVar}: ${rgb};`)
    }
  }
  lines.push(`    --shadow-xs: ${shadows.xs};`)
  lines.push(`    --shadow-sm: ${shadows.sm};`)
  lines.push(`    --shadow-card: none;`)
  lines.push(`    --shadow-md: ${shadows.md};`)
  lines.push(`    --shadow-lg: ${shadows.lg};`)
  lines.push(`    --shadow-float: ${shadows.md};`)
  lines.push(`    --shadow-primary: ${shadows.primary};`)
  lines.push(`    --shadow-accent: ${shadows.primary};`)
  return lines
}

function buildCss(tokens) {
  const lightLines = emitThemeLines(tokens.color.light, tokens.shadow.light)
  const darkLines = emitThemeLines(tokens.color.dark, tokens.shadow.dark)

  return `/* AUTO-GENERATED FROM design-system/design-tokens.json — DO NOT EDIT BY HAND */
/* Source: ${tokens.meta.name} (${tokens.meta.version}, ${tokens.meta.lockedAt}) */

@layer base {
  :root {
    color-scheme: light;
${lightLines.join("\n")}

    /* Radii (Concentric Curves) */
    --radius-xs: ${tokens.radius.xs};
    --radius-sm: ${tokens.radius.sm};
    --radius-md: ${tokens.radius.md};
    --radius-lg: ${tokens.radius.lg};
    --radius-workspace: ${tokens.radius.workspace};
    --radius-xl: ${tokens.radius.xl};
    --radius-2xl: ${tokens.radius["2xl"]};
    --radius-capsule: ${tokens.radius.capsule};
    --radius-sheet: ${tokens.radius.sheet};
    --radius-full: ${tokens.radius.full};

    /* Motion (Apple Fluid Interfaces × Emil Kowalski) */
    --ease-standard: ${tokens.motion.easeStandard};
    --ease-out-soft: ${tokens.motion.easeOutSoft};
    --ease-out-strong: ${tokens.motion.easeOutStrong};
    --ease-out-expo: ${tokens.motion.easeOutSoft};
    --ease-in-out-move: ${tokens.motion.easeInOutMove};
    --ease-drawer: ${tokens.motion.easeDrawer};
    --ease-spring: ${tokens.motion.easeSpring};
    --dur-instant: ${tokens.motion.instant};
    --dur-press: ${tokens.motion.press};
    --dur-micro: ${tokens.motion.micro};
    --dur-enter: ${tokens.motion.enter};
    --dur-exit: ${tokens.motion.exit};
    --dur-sheet: ${tokens.motion.sheet};
    --motion-press: ${tokens.motion.press};
    --motion-fast: ${tokens.motion.fast};
    --motion-normal: ${tokens.motion.normal};
    --motion-page: ${tokens.motion.page};
    --motion-panel: ${tokens.motion.panel};
    --surface-elevated: var(--popover-bg);

    /* Emphasis & Scroll-Edge */
    --emphasis-color-light: ${tokens.color.light.sea};
    --emphasis-color-dark: ${tokens.color.dark.sea};
    --emphasis-color: var(--emphasis-color-light);
    --scroll-fade-top: linear-gradient(to bottom, ${tokens.color.light.surface} 55%, rgba(255, 255, 255, 0));
    --scroll-fade-bottom-grouped: linear-gradient(to top, ${tokens.color.light.iosGrouped} 38%, rgba(244, 243, 239, 0));
    --scroll-fade-bottom-paper: linear-gradient(to top, ${tokens.color.light.surface} 38%, rgba(255, 255, 255, 0));

    /* shadcn / Radix Semantic Aliases */
    --background: var(--paper);
    --foreground: var(--ink);
    --card: var(--surface);
    --card-foreground: var(--ink);
    --popover: var(--popover-bg);
    --popover-foreground: var(--ink);
    --primary: var(--action-bg);
    --primary-foreground: var(--primary-fg);
    --secondary: var(--surface-subtle);
    --secondary-foreground: var(--ink);
    --muted: var(--surface-subtle);
    --muted-foreground: var(--ink-soft);
    --accent: var(--sea-subtle);
    --accent-foreground: var(--sea);
    --destructive: var(--danger);
    --destructive-foreground: #FFFFFF;
    --border: var(--line);
    --input: var(--line-strong);
    --ring: var(--sea);
    --radius: 12px;

    --sidebar-background: var(--sidebar-bg);
    --sidebar-foreground: var(--ink-soft);
    --sidebar-primary: var(--action-bg);
    --sidebar-primary-foreground: var(--primary-fg);
    --sidebar-accent: var(--sidebar-active-bg);
    --sidebar-accent-foreground: var(--ink);
    --sidebar-border: var(--line-light);
    --sidebar-ring: var(--sea);
  }

  .dark {
    color-scheme: dark;
${darkLines.join("\n")}

    --emphasis-color: var(--emphasis-color-dark);
    --scroll-fade-top: linear-gradient(to bottom, ${tokens.color.dark.surface} 55%, rgba(27, 29, 34, 0));
    --scroll-fade-bottom-grouped: linear-gradient(to top, ${tokens.color.dark.iosGrouped} 38%, rgba(14, 16, 19, 0));
    --scroll-fade-bottom-paper: linear-gradient(to top, ${tokens.color.dark.surface} 38%, rgba(27, 29, 34, 0));
  }
}
`
}

const raw = fs.readFileSync(tokensPath, "utf8")
const tokens = JSON.parse(raw)

const targetIdx = process.argv.indexOf("--target")
const target = targetIdx >= 0 ? process.argv[targetIdx + 1] : "zhishi"

if (target === "zhishi-web") {
  const emitWeb = (colors) =>
    Object.entries(colors)
      .filter(([, v]) => typeof v === "string" && v.startsWith("#"))
      .map(([k, v]) => `  --color-${k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}: ${hexToHsl(v)};`)
      .join("\n")
  console.log(`:root {\n${emitWeb(tokens.color.light)}\n}\n.dark {\n${emitWeb(tokens.color.dark)}\n}`)
  process.exit(0)
}

const css = buildCss(tokens)

if (process.argv.includes("--check")) {
  const existing = fs.existsSync(outPath) ? fs.readFileSync(outPath, "utf8") : ""
  if (existing !== css) {
    console.error("tokens.generated.css is out of date. Run: npm run tokens:build")
    process.exit(1)
  }
  console.log("tokens.generated.css is up to date.")
  process.exit(0)
}

fs.mkdirSync(path.dirname(outPath), { recursive: true })
fs.writeFileSync(outPath, css, "utf8")
console.log(`Generated ${path.relative(rootDir, outPath)} (${css.length} bytes)`)
