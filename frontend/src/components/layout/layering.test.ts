import { describe, expect, it } from "vitest"

import appShellSrc from "../../components/layout/AppShell.tsx?raw"
import dialogSrc from "../../components/ui/dialog.tsx?raw"
import topbarSrc from "../../components/layout/Topbar.tsx?raw"

/**
 * 层级防回归：
 *   Topbar (z-[45]) < Mobile Sidebar Drawer (z-[48]) < Dialog Overlay/Content (z-50)
 *
 * 既保证模态弹层一开能盖住顶栏和侧栏抽屉，又保证手机端侧栏抽屉展开时顶部不被顶栏切割遮挡。
 */
function topbarZ(): number {
  const m = /<header[\s\S]*?z-\[(\d+)\]/.exec(topbarSrc)
  if (!m) throw new Error("Topbar.tsx 的 <header> 上找不到 z-[NN]")
  return Number(m[1])
}

function sidebarDrawerZ(): number {
  const m = /transition-all duration-200 z-(?:\[(\d+)\]|(\d+))/.exec(appShellSrc)
  if (!m) throw new Error("AppShell.tsx 里找不到侧栏抽屉的 z-index")
  return Number(m[1] || m[2])
}

function dialogLayerZ(): { overlay: number; content: number } {
  const overlay = /fixed inset-0 z-(\d+)/.exec(dialogSrc)
  const content = /left-\[50%\] z-(\d+)/.exec(dialogSrc)
  if (!overlay || !content) throw new Error("dialog.tsx 里找不到遮罩/内容的 z-index")
  return { overlay: Number(overlay[1]), content: Number(content[1]) }
}

describe("层级：顶栏、抽屉与弹层", () => {
  const bar = topbarZ()
  const drawer = sidebarDrawerZ()
  const dialog = dialogLayerZ()

  it("顶栏与侧栏抽屉必须低于弹层（否则遮罩盖不住）", () => {
    expect(bar).toBeLessThan(dialog.overlay)
    expect(bar).toBeLessThan(dialog.content)
    expect(drawer).toBeLessThan(dialog.overlay)
    expect(drawer).toBeLessThan(dialog.content)
  })

  it("手机端侧栏抽屉必须高于顶栏（展开时顶部品牌区不被顶栏切割）", () => {
    expect(drawer).toBeGreaterThan(bar)
  })
})
