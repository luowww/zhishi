import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  zhixuPull: vi.fn(),
  getProfile: vi.fn(),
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
  authApi: { zhixuPull: mocks.zhixuPull },
  tasksApi: { putGoal: mocks.putGoal },
  profileApi: { get: mocks.getProfile, put: mocks.putProfile },
}))

import { OnboardingPage } from "./OnboardingPage"

describe("OnboardingPage · 新版 1 屏极速冷启动（02.05.02）", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.zhixuPull.mockResolvedValue(null)
    mocks.getProfile.mockResolvedValue({ has_goal: false, onboarding_status: "pending" })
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

    await user.click(await screen.findByRole("button", { name: /考研数学二/ }))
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

    await user.click(await screen.findByRole("button", { name: "跳过，直接开始" }))

    await waitFor(() => {
      expect(mocks.putGoal).not.toHaveBeenCalled()
      expect(mocks.putProfile).toHaveBeenCalledWith(
        expect.objectContaining({ onboarding_status: "completed" }),
      )
      expect(mocks.navigate).toHaveBeenCalledWith("/", { replace: true })
    })
  })

  it.each([
    { has_goal: true, onboarding_status: "pending" },
    { has_goal: false, onboarding_status: "completed" },
  ])("同步后已有目标或已完成引导时直接返回今日（%o）", async (profile) => {
    let finishPull!: () => void
    mocks.zhixuPull.mockReturnValueOnce(new Promise<void>((resolve) => { finishPull = resolve }))
    mocks.getProfile.mockResolvedValueOnce(profile)
    render(<MemoryRouter><OnboardingPage /></MemoryRouter>)

    expect(mocks.zhixuPull).toHaveBeenCalledWith(["user_profiles", "goals"])
    expect(mocks.getProfile).not.toHaveBeenCalled()
    finishPull()
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith("/", { replace: true }))
    expect(screen.queryByRole("button", { name: /进入工作台/ })).toBeNull()
    expect(mocks.putGoal).not.toHaveBeenCalled()
  })

  it("显式 replay 时允许手动重走引导", () => {
    mocks.getProfile.mockResolvedValue({ has_goal: true, onboarding_status: "completed" })
    render(<MemoryRouter initialEntries={["/onboarding?replay=1"]}><OnboardingPage /></MemoryRouter>)

    expect(screen.getByRole("button", { name: /进入工作台/ })).toBeInTheDocument()
    expect(mocks.zhixuPull).not.toHaveBeenCalled()
    expect(mocks.getProfile).not.toHaveBeenCalled()
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it("同步失败后仍读取本地档案，读取失败时允许继续引导", async () => {
    mocks.zhixuPull.mockRejectedValueOnce(new Error("离线"))
    mocks.getProfile.mockRejectedValueOnce(new Error("档案无法读取"))
    render(<MemoryRouter><OnboardingPage /></MemoryRouter>)

    expect(await screen.findByRole("button", { name: /进入工作台/ })).toBeInTheDocument()
    expect(mocks.getProfile).toHaveBeenCalledOnce()
    expect(mocks.navigate).not.toHaveBeenCalled()
  })
})
