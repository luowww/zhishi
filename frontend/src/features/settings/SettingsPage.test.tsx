import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { SettingsPage } from "./SettingsPage"

const zhixuStatusMock = vi.fn()
const zhixuSyncStatusMock = vi.fn()
const zhixuSyncMock = vi.fn()
const pointsMock = vi.fn()
const getLlmMock = vi.fn()
const putLlmMock = vi.fn()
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
    getPlugins: async () => ({ builtin: [], external: [] }),
    getLlm: () => getLlmMock(),
    putLlm: (...args: unknown[]) => putLlmMock(...args),
    getMineru: () => Promise.reject(new Error("未就绪")),
    putMineru: () => Promise.resolve({}),
    installMineru: () => Promise.resolve({ state: "idle", log: [] }),
    releaseMineru: () => Promise.resolve({}),
    mineruInstallStatus: () => Promise.resolve({ state: "idle", log: [] }),
  },
  authApi: {
    zhixuStatus: (...args: unknown[]) => zhixuStatusMock(...args),
    zhixuSyncStatus: (...args: unknown[]) => zhixuSyncStatusMock(...args),
    zhixuSync: (...args: unknown[]) => zhixuSyncMock(...args),
    points: () => pointsMock(),
    storage: () => Promise.resolve({ used_bytes: 0, limit_bytes: 1024 }),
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
    getLlmMock.mockReset().mockResolvedValue({ provider: "tina_env", env_path: "/tmp/tina.env" })
    putLlmMock.mockReset()
    pointsMock.mockReset().mockResolvedValue({ balance: 0, available: 0, frozen_amount: 0, display_balance: 0 })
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

  it.each([
    { available: 20, frozen: 80, description: "100 积分（可用 20 · 处理中冻结 80）" },
    { available: 100, frozen: 0, description: "100 积分（可用 100）" },
  ])("积分冻结额为 $frozen 时显示对应余额明细", async ({ available, frozen, description }) => {
    pointsMock.mockResolvedValue({ balance: 120, available, frozen_amount: frozen, display_balance: 100 })
    renderSettings()

    expect(await screen.findByText(description)).toBeInTheDocument()
  })

  it("未登录时提示获取短效网关 Key 的方式，网关分组没有保存按钮", async () => {
    zhixuStatusMock.mockResolvedValue({ configured: true, logged_in: false })
    const user = userEvent.setup()
    renderSettings()

    await user.click(await screen.findByRole("button", { name: "高级与开发者选项" }))
    const heading = screen.getByRole("heading", { name: "云端 LLM 网关" })
    const group = within(heading.closest("section")!)
    expect(group.getByText("需登录竹渐账号以获取云端短效网关 Key。")).toBeInTheDocument()
    expect(group.queryByRole("button", { name: "保存" })).toBeNull()
    expect(group.queryByText(/tina\.env/)).toBeNull()
  })

  it("display_balance 缺失时不会把 available 伪装成总额，且仍展示可用与冻结", async () => {
    pointsMock.mockResolvedValue({
      balance: 150,
      available: 0,
      frozen_amount: 100,
      display_balance: null,
      currency: "POINT",
    })
    renderSettings()
    expect(await screen.findByText("—（可用 0 · 处理中冻结 100）")).toBeInTheDocument()
  })

  it("网关状态读取失败时明确提示读取失败，展开高级选项会重新拉取", async () => {
    getLlmMock
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce({ provider: "gateway", model_name: "deepseek-flash" })
    const user = userEvent.setup()
    renderSettings()

    await waitFor(() => expect(getLlmMock).toHaveBeenCalledTimes(1))
    await user.click(await screen.findByRole("button", { name: "高级与开发者选项" }))
    await waitFor(() => expect(getLlmMock).toHaveBeenCalledTimes(2))
    expect(await screen.findByText("deepseek-flash")).toBeInTheDocument()
  })

  it("网关就绪时显示云端模型名和短效 Key 自动续期", async () => {
    getLlmMock.mockResolvedValue({ provider: "gateway", model_name: "deepseek-flash" })
    const user = userEvent.setup()
    renderSettings()

    await user.click(await screen.findByRole("button", { name: "高级与开发者选项" }))
    expect(await screen.findByText("deepseek-flash")).toBeInTheDocument()
    expect(screen.getByText(/短效 Key 由客户端自动续期/)).toBeInTheDocument()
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
    expect(screen.queryByRole("heading", { name: "云端 LLM 网关" })).toBeNull()
    await user.click(screen.getByRole("button", { name: "高级与开发者选项" }))
    for (const name of ["云端 LLM 网关", "MinerU 备用识别引擎", "本地与云端服务地址"]) {
      expect(screen.getByRole("heading", { name })).toBeInTheDocument()
    }
    expect(screen.getByRole("button", { name: /Tina 工作规则/ })).toBeInTheDocument()
    expect(await screen.findByText(/OCR 不扣积分，单文件上限 200MB.*30MB \/ 50 页.*每日页数上限以云端网关配额为准/)).toBeInTheDocument()

    const lightBtn = screen.getByRole("button", { name: "浅色" })
    expect(lightBtn.parentElement?.className).toContain("self-start")
    expect(lightBtn.parentElement?.className).toContain("w-fit")
  })
})

const LLM_MODELS = [
  {
    model_id: "deepseek-flash",
    display_name: "DeepSeek-Flash",
    provider_id: "deepseek",
    provider_name: "DeepSeek",
    tags: ["首要", "默认"],
    recommended: true,
    default: true,
  },
  {
    model_id: "glm-5.3-flash",
    display_name: "GLM-5.3-Flash",
    provider_id: "zhipu",
    provider_name: "智谱 BigModel",
    tags: ["多模态"],
    recommended: false,
    default: false,
  },
  {
    model_id: "qwen3.8-flash",
    display_name: "Qwen3.8-Flash",
    provider_id: "qwen",
    provider_name: "阿里云百炼",
    tags: [],
    recommended: false,
    default: false,
  },
  {
    model_id: "minimax-m3.1-flash",
    display_name: "MiniMax-M3.1-Flash",
    provider_id: "minimax",
    provider_name: "MiniMax 开放平台",
    tags: ["超长输出"],
    recommended: false,
    default: false,
  },
]

const GATEWAY_LLM = {
  provider: "gateway",
  model_name: "deepseek-flash",
  model_source: "default",
  base_url: "https://gw.zhixu.test/v1",
  api_key: "sk-zhixu****1234",
  api_key_set: true,
  gateway_ready: true,
  env_path: "/tmp/tina.env",
  models: LLM_MODELS,
}

describe("设置页 · 网关内模型切换", () => {
  beforeEach(() => {
    getProfileMock.mockReset().mockResolvedValue({ nickname: "Tina", role: "", goal: null })
    pointsMock.mockReset().mockResolvedValue({ balance: 0, available: 0, frozen_amount: 0, display_balance: 0 })
    putGoalMock.mockReset().mockResolvedValue({})
    zhixuStatusMock.mockReset().mockResolvedValue({
      configured: true,
      base_url: "http://127.0.0.1:8765",
      logged_in: true,
      email: "me@example.com",
    })
    zhixuSyncStatusMock.mockReset().mockResolvedValue({ pending: 0, last_pull_at: null, last_push_at: null })
    zhixuSyncMock.mockReset()
    toastSuccessMock.mockReset()
    toastErrorMock.mockReset()
    getLlmMock.mockReset()
    putLlmMock.mockReset()
  })

  it("网关内选模型：只提交 model_id，不出现直连模式/供应商密钥/费用文案", async () => {
    getLlmMock.mockResolvedValue(GATEWAY_LLM)
    const user = userEvent.setup()
    renderSettings()
    await user.click(await screen.findByRole("button", { name: "高级与开发者选项" }))

    const select = await screen.findByLabelText("选择模型")
    expect(select).toHaveValue("deepseek-flash")
    expect(within(select).getAllByRole("option")).toHaveLength(4)
    expect(screen.queryByText(/直连模型 API/)).toBeNull()
    expect(screen.queryByLabelText("模型 API Key")).toBeNull()
    expect(screen.queryByText(/供应商账户结算|不扣竹渐积分/)).toBeNull()
    expect(screen.getByText(/仍走同一竹渐网关并按竹渐积分结算/)).toBeInTheDocument()

    putLlmMock.mockResolvedValue({
      ...GATEWAY_LLM,
      model_name: "qwen3.8-flash",
      model_source: "config",
    })
    await user.selectOptions(select, "qwen3.8-flash")
    await user.click(screen.getByRole("button", { name: "保存模型" }))

    await waitFor(() => expect(putLlmMock).toHaveBeenCalledWith({ model_id: "qwen3.8-flash" }))
    expect(toastSuccessMock).toHaveBeenCalledWith("已切换模型：阿里云百炼 · Qwen3.8-Flash")
    await waitFor(() => expect(select).toHaveValue("qwen3.8-flash"))
    // 网关状态文案同步回显新模型
    expect(screen.getAllByText(/qwen3\.8-flash/).length).toBeGreaterThan(0)
  })

  it("重启后回显已保存模型，并可切回默认模型", async () => {
    getLlmMock.mockResolvedValue({
      ...GATEWAY_LLM,
      model_name: "glm-5.3-flash",
      model_source: "config",
    })
    putLlmMock.mockResolvedValue(GATEWAY_LLM)
    const user = userEvent.setup()
    renderSettings()
    await user.click(await screen.findByRole("button", { name: "高级与开发者选项" }))

    const select = await screen.findByLabelText("选择模型")
    expect(select).toHaveValue("glm-5.3-flash")

    await user.selectOptions(select, "deepseek-flash")
    await user.click(screen.getByRole("button", { name: "保存模型" }))

    await waitFor(() => expect(putLlmMock).toHaveBeenCalledWith({ model_id: "deepseek-flash" }))
    expect(toastSuccessMock).toHaveBeenCalledWith("已切换模型：DeepSeek · DeepSeek-Flash")
    await waitFor(() => expect(select).toHaveValue("deepseek-flash"))
  })

  it("保存失败时 toast 报错并保留当前生效模型", async () => {
    getLlmMock.mockResolvedValue({
      ...GATEWAY_LLM,
      model_name: "glm-5.3-flash",
      model_source: "config",
    })
    putLlmMock.mockRejectedValue(new Error("不支持的模型，请从云端网关支持的模型列表中选择"))
    const user = userEvent.setup()
    renderSettings()
    await user.click(await screen.findByRole("button", { name: "高级与开发者选项" }))

    const select = await screen.findByLabelText("选择模型")
    await user.selectOptions(select, "qwen3.8-flash")
    await user.click(screen.getByRole("button", { name: "保存模型" }))

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith("不支持的模型，请从云端网关支持的模型列表中选择"),
    )
    // 后端未成功：状态文案仍显示原模型
    expect(screen.getByText(/对话、出题和编排使用云端网关的/)).toHaveTextContent("glm-5.3-flash")
  })

  it("环境变量指定模型时只读回显，不可在设置页覆盖", async () => {
    getLlmMock.mockResolvedValue({
      ...GATEWAY_LLM,
      model_name: "glm-5.3-flash",
      model_source: "env",
    })
    const user = userEvent.setup()
    renderSettings()
    await user.click(await screen.findByRole("button", { name: "高级与开发者选项" }))

    const select = await screen.findByLabelText("选择模型")
    expect(select).toHaveValue("glm-5.3-flash")
    expect(select).toBeDisabled()
    expect(screen.getByRole("button", { name: "保存模型" })).toBeDisabled()
    expect(screen.getByText(/环境变量 ZHIXU_GATEWAY_MODEL 指定/)).toBeInTheDocument()
  })

  it("当前模型不在目录内时仍回显实际值，并可切换到目录内模型", async () => {
    getLlmMock.mockResolvedValue({
      ...GATEWAY_LLM,
      model_name: "deepseek-pro",
      model_source: "config",
    })
    putLlmMock.mockResolvedValue(GATEWAY_LLM)
    const user = userEvent.setup()
    renderSettings()
    await user.click(await screen.findByRole("button", { name: "高级与开发者选项" }))

    const select = await screen.findByLabelText("选择模型")
    expect(select).toHaveValue("deepseek-pro")
    expect(within(select).getByRole("option", { name: "deepseek-pro（当前云端配置）" })).toBeInTheDocument()

    await user.selectOptions(select, "minimax-m3.1-flash")
    await user.click(screen.getByRole("button", { name: "保存模型" }))
    await waitFor(() => expect(putLlmMock).toHaveBeenCalledWith({ model_id: "minimax-m3.1-flash" }))
    expect(toastSuccessMock).toHaveBeenCalledWith("已切换模型：MiniMax 开放平台 · MiniMax-M3.1-Flash")
  })
})
