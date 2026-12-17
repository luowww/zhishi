import { act, render, screen, waitFor } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { UIProvider } from "@/context/UIContext"
import { notifyPluginsChanged } from "@/features/settings/pluginEvents"
import { resetPluginNavCacheForTests } from "@/features/settings/pluginNavCache"
import type { PluginItem, PluginsStatus } from "@/lib/api"

vi.mock("@/context/AuthContext", () => ({
  useAuth: () => ({ user: { nickname: "测试用户" } }),
}))

vi.mock("next-themes", () => ({
  useTheme: () => ({ resolvedTheme: "light", setTheme: vi.fn() }),
}))

vi.mock("./CloudSyncPill", () => ({
  CloudSyncPill: () => <div data-testid="cloud-sync-pill" />,
}))

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...actual,
    systemApi: {
      ...actual.systemApi,
      getPlugins: vi.fn(),
    },
  }
})

import { systemApi } from "@/lib/api"
import { Sidebar } from "./Sidebar"

function plugin(overrides: Partial<PluginItem> = {}): PluginItem {
  return {
    plugin_id: "english-wordbook",
    name: "英语生词本",
    enabled: true,
    routes: [],
    tools: [],
    prompt: false,
    ...overrides,
  }
}

function status(builtin: PluginItem[] = [], external: PluginItem[] = []): PluginsStatus {
  return {
    builtin,
    external,
    mcp: { configured: false, connected: false, servers: [] },
    hooks: {},
    errors: [],
  }
}

function renderSidebar(route = "/") {
  return render(
    <UIProvider>
      <MemoryRouter initialEntries={[route]}>
        <Sidebar />
      </MemoryRouter>
    </UIProvider>,
  )
}

describe("Sidebar · 插件一级入口与动态插件页面挂载", () => {
  beforeEach(() => {
    resetPluginNavCacheForTests()
    vi.mocked(systemApi.getPlugins).mockReset()
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 })
  })

  it("始终保留「插件」一级入口；无独立插件页时不渲染「插件页面」分组", async () => {
    vi.mocked(systemApi.getPlugins).mockResolvedValue(status([plugin({ pages: [] })]))
    renderSidebar("/")

    expect(screen.getByRole("link", { name: "插件" })).toHaveAttribute("href", "/plugins")
    await waitFor(() => expect(systemApi.getPlugins).toHaveBeenCalledTimes(1))
    expect(screen.queryByText("插件页面")).toBeNull()
  })

  it("启用带页面插件后动态挂载「插件页面」分组，卸载后立即消失", async () => {
    vi.mocked(systemApi.getPlugins).mockResolvedValue(
      status([
        plugin({
          pages: [{ name: "wordbook", title: "生词本", icon: "book" }],
        }),
      ]),
    )
    renderSidebar("/")

    const link = await screen.findByRole("link", { name: "英语生词本 · 生词本" })
    expect(link).toHaveAttribute("href", "/plugins/english-wordbook/page/wordbook")
    expect(screen.getByText("插件页面")).toBeInTheDocument()

    vi.mocked(systemApi.getPlugins).mockResolvedValue(status([]))
    act(() => {
      notifyPluginsChanged()
    })

    await waitFor(() => expect(screen.queryByText("插件页面")).toBeNull())
  })
})
