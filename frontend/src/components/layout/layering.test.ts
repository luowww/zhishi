import { describe, expect, it } from "vitest"

import dialogSrc from "../../components/ui/dialog.tsx?raw"
import topbarSrc from "../../components/layout/Topbar.tsx?raw"
import mobileTabBarSrc from "../../components/layout/MobileTabBar.tsx?raw"
import bottomSheetSrc from "../../components/ui/bottom-sheet.tsx?raw"

/**
 * 层级防回归（02.05.03 双层空间规范）：
 *   Topbar (z-[40]) < MobileTabBar (z-[45]) < Dialog (z-50) < BottomSheet (z-[90])
 */
function extractZ(src: string, pattern: RegExp, label: string): number {
  const m = pattern.exec(src)
  if (!m) throw new Error(`${label} 找不到 z-index`)
  return Number(m[1] || m[2])
}

describe("层级：顶栏、移动端悬浮双岛与弹层/BottomSheet", () => {
  const bar = extractZ(topbarSrc, /<header[\s\S]*?z-\[(\d+)\]/, "Topbar")
  const tabBar = extractZ(mobileTabBarSrc, /<nav[\s\S]*?z-(?:\[(\d+)\]|(\d+))/, "MobileTabBar")
  const dialogOverlay = extractZ(dialogSrc, /fixed inset-0 z-(\d+)/, "DialogOverlay")
  const dialogContent = extractZ(dialogSrc, /(?:left-\[50%\]|left-1\/2) z-(\d+)/, "DialogContent")
  const sheet = extractZ(bottomSheetSrc, /fixed inset-0 z-\[(\d+)\]/, "BottomSheet")

  it("顶栏与移动端底部悬浮双岛必须低于模态弹层（否则遮罩盖不住）", () => {
    expect(bar).toBeLessThan(dialogOverlay)
    expect(bar).toBeLessThan(dialogContent)
    expect(tabBar).toBeLessThan(dialogOverlay)
    expect(tabBar).toBeLessThan(dialogContent)
  })

  it("原生底部 BottomSheet 必须高于移动端底部悬浮双岛与顶栏", () => {
    expect(sheet).toBeGreaterThan(tabBar)
    expect(sheet).toBeGreaterThan(bar)
  })
})
