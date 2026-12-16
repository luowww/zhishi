import { readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, it } from "vitest"
import { checkFile } from "./check-design-redlines.mjs"

it.each([
  ['<section className="liquid-glass" />', "content-flow blur or liquid glass"],
  ['<section className="md:backdrop-blur-xl" />', "content-flow blur or liquid glass"],
  ['/* comment */ <section style={{ color: "rgb(1 2 3)" }} />', "bare color literal"],
  ['<section style={{ backdropFilter: "blur(4px)" }} />', "content-flow blur or liquid glass"],
  ['<h1>知序</h1>', "legacy brand"],
  ['<div title="智序" />', "legacy brand"],
  ['toast.success("欢迎来到知拾")', "legacy brand"],
])("rejects %s", (code, violation) => {
  expect(checkFile("features/Probe.tsx", code)).toEqual([`src/features/Probe.tsx:1: ${violation}`])
})

it("accepts legacy brand names in comments and accepts semantic color references", () => {
  expect(checkFile("features/Probe.tsx", `// 知序
/* 智序 */ const toastText = "竹渐" // 竹生科技
const element = <div>{/* 知拾 */}<span style={{ color: "rgb(var(--ink-rgb) / 0.5)" }} /></div>`)).toEqual([])
  expect(checkFile("probe.css", '/* 知拾 竹生科技 */ :root { --label: "竹渐"; }')).toEqual([])
})

it.each([
  ["components/layout/MobileTabBar.tsx", /<div className="liquid-glass .*/],
  ["components/ui/dialog.tsx", /"fixed inset-0 .*backdrop-blur-.*/],
  ["index.css", /  \.liquid-glass \{[^}]+\}/],
])("enforces exactly one copy of the approved declaration in %s", (file, pattern) => {
  const original = readFileSync(join("src", file), "utf8")
  expect(checkFile(file, original)).toEqual([])
  const declaration = original.match(pattern)[0]
  expect(checkFile(file, original.replace(declaration, `${declaration}\n${declaration}`))).not.toEqual([])
  expect(checkFile(file, original.replace(declaration, ""))).not.toEqual([])
})
