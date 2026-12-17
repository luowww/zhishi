/**
 * PluginPage 宿主：把动态数据加载器（loadSource）注入渲染器。
 *
 * 渲染器本身不拼 URL；宿主负责用 pluginId + 页面声明的相对 route 调 pluginUiApi，
 * 数据/错误都由渲染器按外部输入展示。
 */
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("@/components/layout/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

vi.mock("@/features/chat/TinaChatPanel", () => ({
  TinaChatPanel: () => null,
}))

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...actual,
    systemApi: { ...actual.systemApi, getPlugins: vi.fn() },
    pluginUiApi: {
      ...actual.pluginUiApi,
      getPage: vi.fn(),
      loadSource: vi.fn(),
      submitForm: vi.fn(),
    },
  }
})

import { pluginUiApi, systemApi } from "@/lib/api"

import { PluginPage } from "./PluginPage"

const DYNAMIC_LAYOUT = {
  type: "grid",
  columns: 1,
  children: [
    {
      type: "stat",
      source: { route: "/stats", method: "GET" },
      value_path: "total",
      label: "总词数",
    },
    {
      type: "list",
      source: { route: "/words", method: "GET", items_path: "words", params: { limit: "100" } },
      empty: "还没有词",
      item: { title: "word", subtitle: "meaning" },
    },
  ],
}

function mockPage() {
  vi.mocked(systemApi.getPlugins).mockResolvedValue({
    builtin: [
      {
        plugin_id: "demo",
        name: "演示插件",
        routes: [],
        tools: [],
        prompt: false,
        pages: [{ name: "dyn", title: "动态" }],
      },
    ],
    external: [],
    mcp: { configured: false, connected: false, servers: [] },
    hooks: {},
    errors: [],
  } as never)
  vi.mocked(pluginUiApi.getPage).mockResolvedValue({
    plugin_id: "demo",
    plugin_name: "演示插件",
    name: "dyn",
    title: "动态",
    layout: DYNAMIC_LAYOUT,
  } as never)
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={["/plugins/demo/page/dyn"]}>
      <Routes>
        <Route path="/plugins/:pluginId/page/:pageName" element={<PluginPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

afterEach(() => {
  vi.clearAllMocks()
})

it.each([
  ["", ""], ["/overview", ""], ["/domains", "#domains"], ["/gaps", "&kind=risk#checklist"],
  ["/vulnerabilities", "&kind=familiar#checklist"], ["/lvr", "&kind=prereq#checklist"],
])("旧诊断入口 %s 直接跳转学情", async (path, suffix) => {
  function Location() {
    const { search, hash } = useLocation()
    return <output>{search + hash}</output>
  }
  render(<MemoryRouter initialEntries={["/plugins/tcn/page" + path]}><Routes>
    <Route path="/plugins/:pluginId/page/:pageName?" element={<PluginPage />} />
    <Route path="/analytics" element={<Location />} />
  </Routes></MemoryRouter>)
  expect((await screen.findByRole("status")).textContent).toBe("?tab=overview" + suffix)
  expect(pluginUiApi.getPage).not.toHaveBeenCalled()
})

describe("PluginPage 动态数据注入", () => {
  it("用 pluginId + 页面声明的 route 拉数据并渲染", async () => {
    mockPage()
    vi.mocked(pluginUiApi.loadSource).mockImplementation(async (_pluginId, route) =>
      route === "/stats" ? { total: 12 } : { words: [{ word: "apple", meaning: "苹果" }] },
    )

    renderPage()

    expect(await screen.findByText("12")).toBeInTheDocument()
    expect(await screen.findByText("apple")).toBeInTheDocument()
    expect(screen.getByText("苹果")).toBeInTheDocument()
    expect(pluginUiApi.loadSource).toHaveBeenCalledWith(
      "demo",
      "/stats",
      "GET",
      expect.objectContaining({ signal: expect.anything() }),
    )
    expect(pluginUiApi.loadSource).toHaveBeenCalledWith(
      "demo",
      "/words",
      "GET",
      expect.objectContaining({
        signal: expect.anything(),
        params: { limit: "100" },
      }),
    )
  })

  it("加载失败显示错误态而不是白屏", async () => {
    mockPage()
    vi.mocked(pluginUiApi.loadSource).mockRejectedValue(new Error("插件接口挂了"))

    renderPage()

    // stat 与 list 两个动态组件各自失败：都显示错误态（不是白屏）
    expect((await screen.findAllByText("插件接口挂了")).length).toBeGreaterThan(0)
    expect(screen.getAllByRole("button", { name: "重试" }).length).toBeGreaterThan(0)
    // 页面标题等静态部分照常显示
    expect(screen.getByText("动态")).toBeInTheDocument()
  })

  it("表单提交用 pluginId + 页面声明的相对 route 注入 submitForm", async () => {
    mockPage()
    vi.mocked(pluginUiApi.getPage).mockResolvedValue({
      plugin_id: "demo",
      plugin_name: "演示插件",
      name: "form",
      title: "表单",
      layout: {
        type: "form",
        fields: [{ name: "word", label: "单词", type: "text" }],
        submit: { label: "添加", route: "/form/add", method: "POST" },
      },
    } as never)
    vi.mocked(pluginUiApi.submitForm).mockResolvedValue({ ok: true })

    renderPage()
    const input = await screen.findByLabelText(/单词/)
    await userEvent.type(input, "apple")
    await userEvent.click(screen.getByRole("button", { name: "添加" }))

    await waitFor(() =>
      expect(pluginUiApi.submitForm).toHaveBeenCalledWith(
        "demo",
        "/form/add",
        { word: "apple" },
        expect.objectContaining({ signal: expect.anything() }),
      ),
    )
  })
})
