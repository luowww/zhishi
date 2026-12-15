import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { SettingsPage } from "./SettingsPage"

/**
 * 设置页「云端同步」卡片：账号 / 上次同步时间 / 待同步条数 / 立即同步。
 * 页面很大，这里只关心这张卡片 —— AppShell 与档案接口都 mock 掉。
 */
const zhixuStatusMock = vi.fn()
const zhixuSyncStatusMock = vi.fn()
const zhixuSyncMock = vi.fn()
const toastSuccessMock = vi.fn()
const toastErrorMock = vi.fn()
const getProfileMock = vi.fn()
const putGoalMock = vi.fn()

vi.mock("@/components/layout/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

vi.mock("@/context/AuthContext", () => ({
  useAuth: () => ({
    server: { checked: true, ok: true, message: "服务器运行正常" },
    setNickname: vi.fn(),
  }),
}))

vi.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccessMock(...args),
    error: (...args: unknown[]) => toastErrorMock(...args),
  },
}))

vi.mock("@/lib/api", () => ({
  getStoredApiBase: () => "",
  profileApi: {
    get: () => getProfileMock(),
    put: () => Promise.resolve({}),
  },
  tasksApi: { putGoal: (...args: unknown[]) => putGoalMock(...args) },
  uploadsApi: {
    stats: () => Promise.resolve({ count: 0, bytes: 0 }),
    cleanup: () => Promise.resolve({ deleted: 0, freed_bytes: 0 }),
  },
  systemApi: {
    getLlm: () =>
      Promise.resolve({
        api_key: "",
        api_key_set: false,
        base_url: "https://api.deepseek.com",
        model_name: "deepseek-chat",
        env_path: "/tmp/tina.env",
      }),
    getMineru: () => Promise.reject(new Error("未就绪")),
    putLlm: () => Promise.resolve({}),
    putMineru: () => Promise.resolve({}),
    installMineru: () => Promise.resolve({ state: "idle", log: [] }),
    releaseMineru: () => Promise.resolve({}),
    mineruInstallStatus: () => Promise.resolve({ state: "idle", log: [] }),
  },
  authApi: {
    zhixuStatus: (...args: unknown[]) => zhixuStatusMock(...args),
    zhixuSyncStatus: (...args: unknown[]) => zhixuSyncStatusMock(...args),
    zhixuSync: (...args: unknown[]) => zhixuSyncMock(...args),
  },
}))

function renderSettings() {
  return render(
    <MemoryRouter>
      <SettingsPage />
    </MemoryRouter>,
  )
}

describe("设置页 · 云端同步卡片", () => {
  beforeEach(() => {
    getProfileMock.mockReset().mockResolvedValue({ nickname: "Tina", role: "", goal: null })
    putGoalMock.mockReset().mockResolvedValue({})
    zhixuStatusMock.mockReset()
    zhixuSyncStatusMock.mockReset()
    zhixuSyncMock.mockReset()
    toastSuccessMock.mockReset()
    toastErrorMock.mockReset()
    zhixuStatusMock.mockResolvedValue({
      configured: true,
      base_url: "http://127.0.0.1:8765",
      logged_in: true,
      email: "me@example.com",
    })
    zhixuSyncStatusMock.mockResolvedValue({
      pending: 3,
      last_pull_at: "2026-01-02T08:00:00",
      last_push_at: "2026-01-02T09:30:00",
    })
    zhixuSyncMock.mockResolvedValue({
      push: { pushed: 3, failed: 0, pending: 0 },
      pull: { pulled: 5 },
    })
  })

  it("编辑目标文字时保留原考试期限和目标属性", async () => {
    const metadata = { valid_until: "2027-12-20", attributes: { target_score: 125 } }
    getProfileMock.mockResolvedValue({ nickname: "Tina", goal: { id: "goal-1", text: "旧目标", ...metadata } })
    const user = userEvent.setup()
    renderSettings()

    const goal = await screen.findByDisplayValue("旧目标")
    await user.clear(goal)
    await user.type(goal, "新目标")
    await user.click(screen.getByRole("button", { name: "保存信息" }))
    expect(putGoalMock).toHaveBeenCalledExactlyOnceWith({ text: "新目标", ...metadata })
  })

  it("显示云端账号、上次同步时间、待同步条数", async () => {
    renderSettings()
    expect(await screen.findByText("账号与云同步")).toBeInTheDocument()
    expect(await screen.findByText("me@example.com")).toBeInTheDocument()
    expect(await screen.findByText("2026-01-02 09:30")).toBeInTheDocument()
    expect(await screen.findByText("3 条等待上传")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /立即同步/ })).toBeInTheDocument()
  })

  it("未登录云端账号时提示未连接（本地功能照常可用）", async () => {
    zhixuStatusMock.mockResolvedValue({
      configured: true,
      base_url: "http://127.0.0.1:8765",
      logged_in: false,
      email: null,
    })
    renderSettings()
    expect(await screen.findByText(/未登录云端账号/)).toBeInTheDocument()
    expect(screen.getByText("未连接")).toBeInTheDocument()
  })

  it("点「立即同步」→ 调 /sync/run → toast 结果", async () => {
    const user = userEvent.setup()
    renderSettings()
    await user.click(await screen.findByRole("button", { name: /立即同步/ }))

    await waitFor(() => expect(zhixuSyncMock).toHaveBeenCalledTimes(1))
    expect(toastSuccessMock).toHaveBeenCalledWith("同步完成：上传 3 条，拉取 5 条")
    // 同步后会刷新一次状态
    await waitFor(() => expect(zhixuSyncStatusMock).toHaveBeenCalledTimes(2))
  })

  it("同步有失败条数时用错误 toast 提醒（不假装成功）", async () => {
    const user = userEvent.setup()
    zhixuSyncMock.mockResolvedValue({
      push: { pushed: 1, failed: 2, pending: 2 },
      pull: { pulled: 4, failed: 1 },
    })
    renderSettings()
    await user.click(await screen.findByRole("button", { name: /立即同步/ }))
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith("同步完成，但有 3 条没传上去，稍后会自动重试"),
    )
    expect(toastSuccessMock).not.toHaveBeenCalled()
  })

  it("同步接口报错时 toast 报错，按钮恢复可点", async () => {
    const user = userEvent.setup()
    zhixuSyncMock.mockRejectedValue(new Error("云端连不上"))
    renderSettings()
    await user.click(await screen.findByRole("button", { name: /立即同步/ }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith("云端连不上"))
    expect(screen.getByRole("button", { name: /立即同步/ })).toBeEnabled()
  })

  it("后端没有同步接口时卡片降级显示，不炸页面", async () => {
    zhixuStatusMock.mockRejectedValue(new Error("404"))
    zhixuSyncStatusMock.mockRejectedValue(new Error("404"))
    renderSettings()
    expect(await screen.findByText("账号与云同步")).toBeInTheDocument()
    expect(await screen.findByText("后端暂不支持云端账号")).toBeInTheDocument()
    expect(await screen.findByText("同步状态不可用")).toBeInTheDocument()
  })

  it("展示四个日常分区，并按需展开高级工具", async () => {
    const user = userEvent.setup()
    renderSettings()
    expect(await screen.findByRole("heading", { name: "外观与阅读" })).toBeInTheDocument()
    for (const name of ["常规与学习", "账号与云同步", "服务与空间"]) {
      expect(screen.getByRole("heading", { name })).toBeInTheDocument()
    }
    expect(screen.getByText("Tina 服务运行正常")).toBeInTheDocument()
    expect(screen.queryByText("插件与扩展管理")).toBeNull()
    expect(screen.queryByRole("heading", { name: "LLM 网关与自定义 Key" })).toBeNull()
    await user.click(screen.getByRole("button", { name: "高级与开发者选项" }))
    for (const name of ["LLM 网关与自定义 Key", "MinerU 备用识别引擎", "本地与云端服务地址"]) {
      expect(screen.getByRole("heading", { name })).toBeInTheDocument()
    }
    expect(screen.getByRole("button", { name: /Tina 工作规则/ })).toBeInTheDocument()

    const lightBtn = screen.getByRole("button", { name: "浅色" })
    expect(lightBtn.parentElement?.className).toContain("self-start")
    expect(lightBtn.parentElement?.className).toContain("w-fit")
  })
})
