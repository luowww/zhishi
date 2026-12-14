import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  putGoal: vi.fn(),
  putProfile: vi.fn(),
  setNickname: vi.fn(),
  navigate: vi.fn(),
}))

vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>()
  return { ...actual, useNavigate: () => mocks.navigate }
})

vi.mock("@/context/AuthContext", () => ({
  useAuth: () => ({
    user: { id: 1, nickname: "学习者", email: "me@example.com" },
    setNickname: mocks.setNickname,
  }),
}))

vi.mock("@/lib/api", () => ({
  tasksApi: { putGoal: mocks.putGoal },
  profileApi: { put: mocks.putProfile },
}))

import { OnboardingPage } from "./OnboardingPage"

describe("OnboardingPage · 新版 1 屏极速冷启动（02.05.02）", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.putGoal.mockResolvedValue({ ok: true })
    mocks.putProfile.mockResolvedValue({ ok: true })
  })

  it("支持 1 屏选目标后直接保存并进入工作台", async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter>
        <OnboardingPage />
      </MemoryRouter>,
    )

    await user.click(screen.getByRole("button", { name: /考研数学二/ }))
    await user.click(screen.getByRole("button", { name: /进入工作台/ }))

    await waitFor(() => {
      expect(mocks.putGoal).toHaveBeenCalledWith({ text: "考研数学二" })
      expect(mocks.putProfile).toHaveBeenCalledWith(
        expect.objectContaining({ onboarding_status: "completed" }),
      )
      expect(mocks.navigate).toHaveBeenCalledWith("/", { replace: true })
    })
  })

  it("支持右上角一键跳过直接进入主界面", async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter>
        <OnboardingPage />
      </MemoryRouter>,
    )

    await user.click(screen.getByRole("button", { name: "跳过，直接开始" }))

    await waitFor(() => {
      expect(mocks.putGoal).not.toHaveBeenCalled()
      expect(mocks.putProfile).toHaveBeenCalledWith(
        expect.objectContaining({ onboarding_status: "completed" }),
      )
      expect(mocks.navigate).toHaveBeenCalledWith("/", { replace: true })
    })
  })
})
