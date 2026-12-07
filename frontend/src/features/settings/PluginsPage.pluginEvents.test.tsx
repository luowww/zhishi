/**
 * 插件设置页的「插件变更事件」派发测试。
 *
 * 侧栏「插件页面」入口依赖插件状态；在 /plugins 页里启停/卸载插件后，
 * 同一标签页内的 Sidebar 不会重新挂载，所以设置页必须主动广播变更。
 * 这里只验证事件派发，不重复测页面本身的行为（页面很大，AppShell/接口都 mock）。
 */
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { PLUGINS_CHANGED_EVENT } from "@/features/settings/pluginEvents"

vi.mock("@/components/layout/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  },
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

const EXTERNAL_PLUGIN: PluginItem = {
  plugin_id: "demo-ext",
  name: "演示外部插件",
  enabled: true,
  source: "external",
  routes: [],
  tools: [],
  prompt: false,
  trust: "verified",
  path: "/tmp/plugins/demo-ext",
  pages: [{ name: "dyn", title: "动态" }],
}

function status(overrides: Partial<PluginsStatus> = {}): PluginsStatus {
  return {
    builtin: [],
    external: [EXTERNAL_PLUGIN],
    mcp: { configured: false, connected: false, servers: [] },
    hooks: {},
    errors: [],
    ...overrides,
  }
}

let eventListener: ((event: Event) => void) | null = null

function watchPluginsChanged() {
  const listener = vi.fn(() => {})
  eventListener = listener
  window.addEventListener(PLUGINS_CHANGED_EVENT, listener)
  return listener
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
  vi.mocked(systemApi.setPluginEnabled).mockReset()
  vi.mocked(systemApi.uninstallPlugin).mockReset()
  vi.mocked(systemApi.reloadPlugins).mockReset()
  vi.mocked(systemApi.getPluginLogs).mockReset()
  vi.mocked(systemApi.getPluginConfig).mockReset()

  vi.mocked(systemApi.getPlugins).mockResolvedValue(status())
  vi.mocked(systemApi.getPluginLogs).mockResolvedValue({
    plugin_id: "demo-ext",
    lines: [],
  } as never)
  vi.mocked(systemApi.getPluginConfig).mockResolvedValue({
    plugin_id: "demo-ext",
    settings: [],
    values: {},
    error: null,
  } as never)
})

afterEach(() => {
  if (eventListener) {
    window.removeEventListener(PLUGINS_CHANGED_EVENT, eventListener)
    eventListener = null
  }
  vi.clearAllMocks()
})

describe("插件设置页 · 插件变更事件", () => {
  it("停用插件成功后派发事件（侧栏入口可立即刷新）", async () => {
    const listener = watchPluginsChanged()
    vi.mocked(systemApi.setPluginEnabled).mockResolvedValue(
      status({ external: [{ ...EXTERNAL_PLUGIN, enabled: false, pages: [] }] }),
    )
    renderPage()

    const toggle = await screen.findByRole("switch", { name: "演示外部插件 开关" })
    await userEvent.click(toggle)

    await waitFor(() =>
      expect(systemApi.setPluginEnabled).toHaveBeenCalledWith("demo-ext", false),
    )
    await waitFor(() => expect(listener).toHaveBeenCalledTimes(1))
  })

  it("卸载插件成功后派发事件", async () => {
    const listener = watchPluginsChanged()
    vi.mocked(systemApi.uninstallPlugin).mockResolvedValue({
      ok: true,
      uninstall: {
        plugin_id: "demo-ext",
        removed_code: true,
        data_kept: true,
        message: "已卸载",
      },
      data_cleanup: { cloud: "deleted", message: "已清理" },
      errors: [],
    } as never)
    renderPage()

    await userEvent.click(await screen.findByRole("button", { name: "卸载" }))
    const dialog = await screen.findByRole("alertdialog")
    await userEvent.click(within(dialog).getByRole("button", { name: "卸载" }))

    await waitFor(() => expect(systemApi.uninstallPlugin).toHaveBeenCalledWith("demo-ext"))
    await waitFor(() => expect(listener).toHaveBeenCalledTimes(1))
  })

  it("重新加载成功后派发事件", async () => {
    const listener = watchPluginsChanged()
    vi.mocked(systemApi.reloadPlugins).mockResolvedValue(status())
    renderPage()

    await userEvent.click(await screen.findByRole("button", { name: /重新加载/ }))

    await waitFor(() => expect(systemApi.reloadPlugins).toHaveBeenCalled())
    await waitFor(() => expect(listener).toHaveBeenCalledTimes(1))
  })
})
