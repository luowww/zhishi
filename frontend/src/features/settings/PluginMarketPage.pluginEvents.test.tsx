/**
 * 插件市场页的「插件变更事件」派发测试：安装成功（市场安装 / 本地 zip）后
 * 同一标签页的 Sidebar 需要立即刷新「插件页面」入口。
 */
import { render, screen, waitFor } from "@testing-library/react"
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
      getMarketPlugins: vi.fn(),
      installFromMarket: vi.fn(),
      installPlugin: vi.fn(),
    },
  }
})

import { systemApi } from "@/lib/api"

import { PluginMarketPage } from "./PluginMarketPage"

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
      <PluginMarketPage />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.mocked(systemApi.getPlugins).mockReset()
  vi.mocked(systemApi.getMarketPlugins).mockReset()
  vi.mocked(systemApi.installFromMarket).mockReset()
  vi.mocked(systemApi.installPlugin).mockReset()

  vi.mocked(systemApi.getPlugins).mockResolvedValue({
    builtin: [],
    external: [],
    mcp: { configured: false, connected: false, servers: [] },
    hooks: {},
    errors: [],
  } as never)
  vi.mocked(systemApi.getMarketPlugins).mockResolvedValue({
    configured: true,
    plugins: [{ plugin_id: "demo-market", name: "市场插件", latest_version: "1.0.0" }],
  } as never)
  vi.mocked(systemApi.installFromMarket).mockResolvedValue({
    ok: true,
    install: { plugin_id: "demo-market", name: "市场插件", version: "1.0.0", message: "ok" },
    plugin: null,
    errors: [],
    plugins_dir: "",
    version: "1.0.0",
  } as never)
})

afterEach(() => {
  if (eventListener) {
    window.removeEventListener(PLUGINS_CHANGED_EVENT, eventListener)
    eventListener = null
  }
  vi.clearAllMocks()
})

describe("插件市场页 · 插件变更事件", () => {
  it("从市场安装成功后派发事件", async () => {
    const listener = watchPluginsChanged()
    renderPage()

    await userEvent.click(await screen.findByRole("button", { name: "安装" }))

    await waitFor(() =>
      expect(systemApi.installFromMarket).toHaveBeenCalledWith("demo-market", "1.0.0"),
    )
    await waitFor(() => expect(listener).toHaveBeenCalledTimes(1))
  })

  it("从本地 zip 安装成功后派发事件", async () => {
    const listener = watchPluginsChanged()
    vi.mocked(systemApi.installPlugin).mockResolvedValue({
      ok: true,
      install: { plugin_id: "demo-local", name: "本地插件", version: "0.1.0", message: "ok" },
      plugin: null,
      errors: [],
      plugins_dir: "",
    } as never)
    renderPage()

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    await userEvent.upload(fileInput, new File(["zip"], "demo.zip", { type: "application/zip" }))

    await waitFor(() => expect(systemApi.installPlugin).toHaveBeenCalled())
    await waitFor(() => expect(listener).toHaveBeenCalledTimes(1))
  })
})
