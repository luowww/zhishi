import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import postcss from "postcss"
import ts from "typescript"
import { fileURLToPath, pathToFileURL, URL } from "node:url"

// Each line is approved once, on the named overlay or mobile navigation surface.
const approvedChrome = {
  "components/blocks/ChatCitationSidebar.tsx": [
    "className=\"lg:hidden fixed inset-0 z-[65] bg-black/45 backdrop-blur-[2px]\""
  ],
  "components/blocks/ImageAttachments.tsx": [
    "className=\"fixed inset-0 z-[100] bg-black/75 backdrop-blur-[2px] flex items-center justify-center p-6\""
  ],
  "components/layout/MobileTabBar.tsx": [
    "<div className=\"liquid-glass pointer-events-auto relative flex h-[58px] max-w-[300px] flex-1 items-center rounded-full px-1.5\">",
    "className=\"liquid-glass-camera pointer-events-auto flex h-[58px] w-[58px] shrink-0 items-center justify-center rounded-full text-action-foreground transition-transform [transition-duration:var(--dur-press-release)] ease-out-snappy active:scale-[0.93] active:[transition-duration:var(--dur-press)] motion-reduce:active:scale-100\""
  ],
  "components/ui/alert-dialog.tsx": [
    "\"fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px]\","
  ],
  "components/ui/bottom-sheet.tsx": [
    "className=\"fixed inset-0 z-[90] bottom-sheet-overlay bg-black/30 backdrop-blur-[2px]\""
  ],
  "components/ui/dialog.tsx": [
    "\"fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px]\","
  ],
  "components/ui/drawer.tsx": [
    "\"data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px]\","
  ],
  "components/ui/sheet.tsx": [
    "\"data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px] duration-180\","
  ],
  "features/chat/TinaPanel.tsx": [
    "className=\"absolute inset-0 bg-black/45 backdrop-blur-[2px]\""
  ],
  "features/dev-showcase/DesignSystemPage.tsx": [
    "<div className=\"liquid-glass relative flex h-[58px] flex-1 items-center rounded-full px-1.5\">",
    "className=\"liquid-glass-camera flex h-[58px] w-[58px] shrink-0 items-center justify-center rounded-full text-action-foreground transition-transform [transition-duration:var(--dur-press-release)] ease-out-snappy active:scale-[0.93] active:[transition-duration:var(--dur-press)] motion-reduce:active:scale-100\""
  ],
  "features/dialogue/canvas/docs/LocalPreviewPane.tsx": [
    "<div className=\"fixed inset-0 z-[80] flex items-center justify-center bg-ink/25 p-4 backdrop-blur-[2px]\">"
  ]
}

// Canvas pixels, isolated HTML documents, Recharts' emitted SVG attributes and
// serialized markdown emphasis colors require literal values at their boundaries.
const colors = new Map([
  ["lib/imageCompress.ts", /^\s*ctx\.fillStyle = "#FFFFFF"\s*$/],
  ["components/blocks/inlineHtmlDoc.ts", /^\s*const fg = dark \? "#F3F5F6" : "#11181C"\s*$/],
  ["features/chat/ChatCanvasSidebar.tsx", /^\s*const (?:bg = dark \? "#131517" : "#FFFFFF"|fg = dark \? "#F3F5F6" : "#11181C")\s*$/],
  ["components/ui/chart.tsx", /\[stroke='(?:#ccc|#fff)'\]/g],
  ["lib/emphasis.ts", /^\s*(?:export const DEFAULT_EMPHASIS_COLOR = "#55716F"|\{ label: "[^"]+", value: "#(?:55716F|1B6B46|B85D19|1C6E8C|5B52A3|B93232)", darkValue: "#(?:85ACA8|5AD382|F5A84B|5AC8FA|A59BFF|FF7B82)" \},|"#(?:2f7d5f|c2662f|3f6f8f|6b5b95|b4433c)": "#(?:5AD382|F5A84B|5AC8FA|A59BFF|FF7B82)",)\s*$/],
])

const rules = [
  ["broad transition", /\btransition-all\b|\btransition(?:-property)?\s*:\s*all\b/],
  ["ease-in", /(?<![\w-])ease-in(?![\w-])/],
  ["zero scale", /\bscale-0(?![\w.-])|\bscale\(\s*0\s*\)/],
  ["card shadow", /(?<![\w-])shadow-card(?![\w-])/],
]
const legacyBrand = /知序|智序|知拾|竹生科技/u
const glass = /(?<![\w-])(?:liquid-glass[\w-]*|backdrop-blur[\w-]*)(?![\w-])|backdrop-filter\s*:[^;]*?\bblur\s*\(/i
// rgb(var(--token-rgb) / alpha) is a token reference, including when used in CSS utilities.
const literalColor = /#(?:[a-f\d]{8}|[a-f\d]{6}|[a-f\d]{4}|[a-f\d]{3})(?![\w-])|\brgba?\s*\((?!\s*var\(\s*--[\w-]+\s*\)\s*(?:\/[^()]*|)\))/i
const reducedTransparency = "prefers-reduced-transparency: reduce"
const approvedGlassCss = [
  [".liquid-glass", "", "background-color:var(--glass-bg);backdrop-filter:blur(22px) saturate(165%);-webkit-backdrop-filter:blur(22px) saturate(165%);border:1px solid var(--glass-border);box-shadow:var(--shadow-md), var(--glass-highlight)"],
  [".liquid-glass-camera", "", "background-color:var(--glass-camera-bg);backdrop-filter:blur(20px) saturate(160%);-webkit-backdrop-filter:blur(20px) saturate(160%);border:1px solid var(--glass-border);box-shadow:var(--shadow-md), var(--glass-highlight)"],
  [".liquid-glass", reducedTransparency, "background-color:rgb(var(--popover-rgb) / 0.96);backdrop-filter:none;-webkit-backdrop-filter:none;border-color:var(--line)"],
  [".liquid-glass-camera", reducedTransparency, "background-color:var(--action-bg);backdrop-filter:none;-webkit-backdrop-filter:none"],
]

export function checkFile(file, text) {
  const violations = []
  const report = (line, label) => violations.push(`src/${file}:${line}: ${label}`)
  const chrome = new Set(approvedChrome[file] ?? [])
  const glassCss = new Set(file === "index.css" ? approvedGlassCss.map((rule) => JSON.stringify(rule)) : [])
  const css = file.endsWith(".css")
  const lines = text.split(/\r?\n/)
  const colorException = colors.get(file)
  if (css) {
    const tree = postcss.parse(text, { from: file })
    const approvedRules = new Set()
    tree.walkRules((rule) => {
      if (!glass.test(rule.selector)) return
      const media = rule.parent.type === "atrule" && rule.parent.name === "media" ? rule.parent : null
      const layer = media?.parent ?? rule.parent
      const signature = JSON.stringify([
        rule.selector, media?.params.replace(/^\(|\)$/g, "") ?? "",
        rule.nodes.filter((node) => node.type !== "comment").map((node) => `${node.prop}:${node.value}${node.important ? " !important" : ""}`).join(";"),
      ])
      if (layer.type === "atrule" && layer.name === "layer" && layer.params === "utilities"
        && layer.parent === tree && glassCss.delete(signature)) approvedRules.add(rule)
      else report(rule.source.start.line, "unapproved liquid glass declaration")
    })
    tree.walkDecls((decl) => {
      if (legacyBrand.test(decl.value) && /["']/.test(decl.value)) report(decl.source.start.line, "legacy brand")
      if (literalColor.test(decl.value)) report(decl.source.start.line, "bare color literal")
      if (!approvedRules.has(decl.parent) && glass.test(`${decl.prop}:${decl.value}`)) {
        report(decl.source.start.line, "content-flow blur or liquid glass")
      }
    })
    tree.walkAtRules((rule) => {
      if (rule.name === "apply" && glass.test(rule.params)) report(rule.source.start.line, "content-flow blur or liquid glass")
    })
  } else {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    const lineFor = (node) => source.getLineAndCharacterOfPosition(node.getStart()).line + 1
    function visit(node) {
      if (ts.isStringLiteralLike(node) || ts.isJsxText(node) || ts.isTemplateLiteralToken(node)) {
        if (legacyBrand.test(node.text)) report(lineFor(node), "legacy brand")
        if (literalColor.test(node.text) && (!colorException || literalColor.test(lines[lineFor(node) - 1].replace(colorException, "")))) {
          report(lineFor(node), "bare color literal")
        }
        if (glass.test(node.text) && !chrome.delete(lines[lineFor(node) - 1].trim())) {
          report(lineFor(node), "content-flow blur or liquid glass")
        }
      }
      if (ts.isPropertyAssignment(node) && /^(?:webkit)?backdrop-?filter$/i.test(node.name.getText().replace(/^["']|["']$/g, ""))
        && /\bblur\s*\(/.test(node.initializer.getText())) report(lineFor(node), "content-flow blur or liquid glass")
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  lines.forEach((line, index) => {
    if (/^\s*(?:\/\/|\/\*|\*)/.test(line)) return
    for (const [label, pattern] of rules) if (pattern.test(line)) report(index + 1, label)
  })
  if (chrome.size || glassCss.size) report(1, "approved blur/glass declaration changed or missing")
  return violations
}

function main() {
  const root = fileURLToPath(new URL("../src/", import.meta.url))
  let count = 0
  const violations = []
  function walk(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (!/^(?:__generated__|generated|__tests__)$/.test(entry.name)) walk(path)
      } else if (/\.(?:tsx?|css)$/.test(entry.name) && !/\.(?:test|spec|generated)\./.test(entry.name)) {
        count++
        violations.push(...checkFile(relative(root, path).replaceAll("\\", "/"), readFileSync(path, "utf8")))
      }
    }
  }
  walk(root)
  for (const violation of violations) console.error(violation)
  console.log(`Design redlines: ${count} files scanned, ${violations.length} violations`)
  process.exitCode = violations.length ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
