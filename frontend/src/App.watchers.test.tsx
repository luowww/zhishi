import { render, waitFor } from "@testing-library/react"
import { describe, expect, it, vi, beforeEach } from "vitest"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const mocks = vi.hoisted(() => ({
  authPhase: "need_login" as "unknown" | "need_setup" | "need_login" | "authed",
  getToday: vi.fn(),
  listAchievements: vi.fn(),
  reportActivity: vi.fn(),
}))

vi.mock("@/context/AuthContext", () => ({
  useAuth: () => ({
    authPhase: mocks.authPhase,
  }),
}))

vi.mock("@/lib/api", () => ({
  tasksApi: { getToday: mocks.getToday },
  achievementsApi: { list: mocks.listAchievements },
  analyticsApi: { reportActivity: mocks.reportActivity },
}))

import { AuthenticatedWatchers } from "./App"

function hexLuminance(hex: string): number {
  const clean = hex.replace("#", "")
  const [r, g, b] = [0, 2, 4].map((i) => {
    const v = parseInt(clean.slice(i, i + 2), 16) / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrastRatio(hexA: string, hexB: string): number {
  const l1 = hexLuminance(hexA)
  const l2 = hexLuminance(hexB)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

describe("T1 · AuthenticatedWatchers 未登录守卫", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getToday.mockResolvedValue({ tasks: [], refill_pending: false })
    mocks.listAchievements.mockResolvedValue({ achievements: [], newly_unlocked: [] })
    mocks.reportActivity.mockResolvedValue({})
  })

  it("未登录（need_login / unknown）时不请求成就、任务与活跃埋点接口", async () => {
    mocks.authPhase = "need_login"
    const { rerender, unmount } = render(<AuthenticatedWatchers />)
    await new Promise((r) => setTimeout(r, 30))
    expect(mocks.getToday).not.toHaveBeenCalled()
    expect(mocks.listAchievements).not.toHaveBeenCalled()
    expect(mocks.reportActivity).not.toHaveBeenCalled()

    mocks.authPhase = "unknown"
    rerender(<AuthenticatedWatchers />)
    await new Promise((r) => setTimeout(r, 30))
    expect(mocks.getToday).not.toHaveBeenCalled()
    expect(mocks.listAchievements).not.toHaveBeenCalled()
    unmount()
  })

  it("已登录（authed）后自动拉取今日任务与成就", async () => {
    mocks.authPhase = "authed"
    const { unmount } = render(<AuthenticatedWatchers />)
    await waitFor(() => {
      expect(mocks.getToday).toHaveBeenCalledTimes(1)
      expect(mocks.listAchievements).toHaveBeenCalledTimes(1)
    })
    unmount()
  })
})

describe("T1 · 双模对比度令牌与深色遮罩防回归", () => {
  it("浅色三级字、成功/警告语义色在白底上达到 WCAG AA（≥ 4.5:1），深色危险色在深炭卡片上 ≥ 5:1", () => {
    const css = readFileSync(resolve(__dirname, "index.css"), "utf8")
    const lightBlock = css.slice(css.indexOf(":root {"), css.indexOf(".dark {"))
    const darkBlock = css.slice(css.indexOf(".dark {"))

    const pick = (block: string, token: string) => {
      const m = block.match(new RegExp(`${token}:\\s*(#[0-9a-fA-F]{6})`))
      expect(m, `${token} should exist`).toBeTruthy()
      return m![1]
    }

    const lightSurface = pick(lightBlock, "--surface")
    const lightInkDisabled = pick(lightBlock, "--ink-disabled")
    const lightSuccess = pick(lightBlock, "--success")
    const lightWarning = pick(lightBlock, "--warning")

    expect(contrastRatio(lightInkDisabled, lightSurface)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(lightSuccess, lightSurface)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(lightWarning, lightSurface)).toBeGreaterThanOrEqual(4.5)

    const darkSurface = pick(darkBlock, "--surface")
    const darkInkDisabled = pick(darkBlock, "--ink-disabled")
    const darkDanger = pick(darkBlock, "--danger")

    expect(contrastRatio(darkInkDisabled, darkSurface)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(darkDanger, darkSurface)).toBeGreaterThanOrEqual(5.0)
  })

  it("遮罩层不再使用会在深色反转为白雾的 bg-ink/xx", () => {
    const files = [
      "components/blocks/ImageAttachments.tsx",
      "features/chat/TinaPanel.tsx",
      "components/blocks/ChatCitationSidebar.tsx",
      "features/companion/TipPanel.tsx",
    ]
    for (const rel of files) {
      const src = readFileSync(resolve(__dirname, rel), "utf8")
      expect(src, `${rel} should not use bg-ink/ backdrop`).not.toMatch(/bg-ink\/\d+/)
    }
  })
})
