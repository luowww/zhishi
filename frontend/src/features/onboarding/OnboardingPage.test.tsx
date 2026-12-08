import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  getSession: vi.fn(),
  sendStream: vi.fn(),
  profilePut: vi.fn(),
}))

vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>()
  return {
    ...actual,
    useNavigate: () => mocks.navigate,
  }
})

vi.mock("@/context/AuthContext", () => ({
  useAuth: () => ({
    setNickname: vi.fn(),
  }),
}))

vi.mock("@/lib/api", () => ({
  onboardingApi: {
    getSession: (...args: unknown[]) => mocks.getSession(...args),
  },
  chatApi: {
    sendStream: (...args: unknown[]) => mocks.sendStream(...args),
  },
  profileApi: {
    put: (...args: unknown[]) => mocks.profilePut(...args),
  },
  kbApi: {
    upload: vi.fn(),
  },
}))

import { OnboardingPage } from "./OnboardingPage"

describe("OnboardingPage · 无有效 API Key 时的跳过引导逃生通道", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getSession.mockResolvedValue({
      session_id: "s1",
      profile: { nickname: "林远", has_goal: false, onboarding_status: "pending" },
      messages: [],
    })
    mocks.sendStream.mockRejectedValue(new Error("APIRequestFailed: status code 401"))
    mocks.profilePut.mockResolvedValue({})
  })

  it("模型 401 报错且尚未保存目标时，仍提供「跳过引导，进入首页」与「配置模型」入口，点击跳过后标记完成并进首页", async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={["/onboarding"]}>
        <OnboardingPage />
      </MemoryRouter>,
    )

    expect(await screen.findByText(/status code 401/)).toBeInTheDocument()

    const settingsBtn = screen.getByRole("button", { name: "配置模型" })
    expect(settingsBtn).toBeInTheDocument()

    const skipBtn = screen.getByRole("button", { name: "跳过引导，进入首页" })
    await user.click(skipBtn)

    await waitFor(() => {
      expect(mocks.profilePut).toHaveBeenCalledWith({ onboarding_status: "completed" })
      expect(mocks.navigate).toHaveBeenCalledWith("/", { replace: true })
    })
  })
})
