/**
 * 插件设置页：官方/预装插件的展示与卸载按钮语义（官方分发审查 P2-6/P2-9）。
 *
 * - 预装官方插件（后端 status.external[].preinstalled=true）显示「官方 · 预装」，
 *   归到「官方」分组，**不显示卸载按钮**，提示「只能停用」；
 * - 市场安装的 official 外部插件显示「官方」徽章，但仍可卸载；
 * - 第三方外部插件保持原样。
 */
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/components/layout/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}))

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...actual,
    systemApi: {
      ...actual.systemApi,
      getPlugins: vi.fn(),
      setPluginEnabled: vi.fn(),
      uninstallPlugin: vi.fn(),
      reloadPlugins: vi.fn(),
      getPluginConfig: vi.fn(),
      putPluginConfig: vi.fn(),
      getPluginLogs: vi.fn(),
    },
  }
})

import { systemApi, type PluginItem, type PluginsStatus } from "@/lib/api"

import { PluginsPage } from "./PluginsPage"

type DistributionPluginItem = PluginItem & {
  preinstalled?: boolean
  official?: boolean
  trust?: string
}

const PREINSTALLED_OFFICIAL: DistributionPluginItem = {
  plugin_id: "english_wordbook",
  name: "英语生词本",
  enabled: true,
  source: "external",
  official: true,
  preinstalled: true,
  trust: "official",
  routes: ["/words", "/stats"],
  tools: ["english_wordbook_add"],
  prompt: true,
  path: "/tmp/plugins/english_wordbook",
  pages: [{ name: "wordbook", title: "生词本" }],
}

const MARKET_OFFICIAL: DistributionPluginItem = {
  plugin_id: "official-extra",
  name: "官方扩展",
  enabled: true,
  source: "external",
  official: true,
  preinstalled: false,
  trust: "official",
  routes: [],
  tools: [],
  prompt: false,
  path: "/tmp/plugins/official-extra",
}

const THIRD_PARTY: DistributionPluginItem = {
  plugin_id: "demo-ext",
  name: "第三方演示",
  enabled: true,
  source: "external",
  official: false,
  preinstalled: false,
  trust: "verified",
  routes: [],
  tools: [],
  prompt: false,
  path: "/tmp/plugins/demo-ext",
}

function status(): PluginsStatus {
  return {
    builtin: [
      {
        plugin_id: "english",
        name: "英语核心",
        enabled: true,
        source: "builtin",
        official: true,
        routes: [],
        tools: [],
        prompt: false,
      },
    ],
    external: [PREINSTALLED_OFFICIAL, MARKET_OFFICIAL, THIRD_PARTY],
    mcp: { configured: false, connected: false, servers: [] },
    hooks: {},
    errors: [],
  }
}

function renderPage() {
  return render(
    <MemoryRouter>
      <PluginsPage />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.mocked(systemApi.getPlugins).mockReset()
  vi.mocked(systemApi.getPluginLogs).mockReset()
  vi.mocked(systemApi.getPluginConfig).mockReset()
  vi.mocked(systemApi.getPlugins).mockResolvedValue(status())
  vi.mocked(systemApi.getPluginLogs).mockResolvedValue({
    plugin_id: "english_wordbook",
    lines: [],
  } as never)
  vi.mocked(systemApi.getPluginConfig).mockResolvedValue({
    plugin_id: "english_wordbook",
    settings: [],
    values: {},
    error: null,
  } as never)
})

describe("插件设置页 · 官方/预装展示", () => {
  it("核心能力置顶，可从学情直达，停用前确认，隐藏卸载和原始日志", async () => {
    const model = status()
    model.external = [...(model.external ?? []), { ...THIRD_PARTY, plugin_id: "tcn", tier: "core", trust: "explicit", state: "ready" }]
    vi.mocked(systemApi.getPlugins).mockResolvedValue(model)
    vi.mocked(systemApi.setPluginEnabled).mockResolvedValue(model)
    render(<MemoryRouter initialEntries={["/plugins?select=tcn"]}><PluginsPage /></MemoryRouter>)
    expect(await screen.findByText("核心能力")).toBeTruthy()
    expect(screen.getByText("连接与同步自检")).toBeTruthy()
    expect(screen.queryByText("运行日志")).toBeNull()
    expect(screen.queryByText("卸载")).toBeNull()
    const toggle = screen.getByRole("switch", { name: "可信认知网络 开关" })
    await userEvent.click(toggle)
    await userEvent.click(screen.getByText("保持开启"))
    expect(systemApi.setPluginEnabled).not.toHaveBeenCalled()
    await userEvent.click(toggle)
    await userEvent.click(screen.getByText("确认暂停"))
    expect(systemApi.setPluginEnabled).toHaveBeenCalledWith("tcn", false)
  })
  it("预装官方插件显示「官方 · 预装」且没有卸载按钮", async () => {
    renderPage()

    // 左栏归到「官方」分组：预装插件名字可见
    await userEvent.click(await screen.findByRole("button", { name: /英语生词本/ }))

    await waitFor(() => expect(screen.getByText("官方 · 预装")).toBeTruthy())
    expect(screen.getAllByText(/只能停用/).length).toBeGreaterThan(0)
    // 预装插件不渲染「卸载」按钮（只有「只能停用」提示）
    expect(screen.queryByRole("button", { name: "卸载" })).toBeNull()
  })

  it("市场 official 插件显示「官方」但保留卸载按钮", async () => {
    renderPage()

    await userEvent.click(await screen.findByRole("button", { name: /官方扩展/ }))

    await waitFor(() => expect(screen.getAllByText("官方").length).toBeGreaterThan(0))
    expect(screen.getByText(/市场 official/)).toBeTruthy()
    expect(screen.getByRole("button", { name: "卸载" })).toBeTruthy()
  })

  it("第三方插件仍显示「第三方」与卸载按钮", async () => {
    renderPage()

    await userEvent.click(await screen.findByRole("button", { name: /第三方演示/ }))

    await waitFor(() => expect(screen.getAllByText("第三方").length).toBeGreaterThan(0))
    expect(screen.getByRole("button", { name: "卸载" })).toBeTruthy()
  })
})
