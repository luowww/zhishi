/**
 * 侧栏「插件页面」动态入口的渲染测试。
 *
 * 只 mock 插件状态接口（systemApi.getPlugins）与登录态；路由/UI/危机彩蛋上下文
 * 都用真实 Provider，因此这里能覆盖「是否渲染分组、上限/更多、当前路由高亮、
 * 缓存命中、请求去重、插件变更事件刷新、focus 刷新」这些真实行为。
 */
import { act, render, screen, waitFor, within } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { UIProvider } from "@/context/UIContext"
import { TinaCrisisProvider } from "@/context/TinaCrisisContext"
import { notifyPluginsChanged } from "@/features/settings/pluginEvents"

vi.mock("@/context/AuthContext", () => ({
  useAuth: () => ({ user: { nickname: "测试用户" } }),
}))

// 烟花是 canvas 彩蛋，jsdom 没有 2d context；与本测试无关，直接替换掉
vi.mock("./TinaFireworks", () => ({
  TinaFireworks: () => null,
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

import { systemApi, type PluginItem, type PluginsStatus } from "@/lib/api"
import { resetPluginNavCacheForTests } from "@/features/settings/pluginNavCache"

import { Sidebar } from "./Sidebar"

function plugin(overrides: Partial<PluginItem> = {}): PluginItem {
  return {
    plugin_id: "demo",
    name: "演示插件",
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

function mockStatus(value: PluginsStatus) {
  vi.mocked(systemApi.getPlugins).mockResolvedValue(value)
}

function renderSidebar(initialEntry = "/plugins") {
  return render(
    <UIProvider>
      <TinaCrisisProvider>
        <MemoryRouter initialEntries={[initialEntry]}>
          <Sidebar />
        </MemoryRouter>
      </TinaCrisisProvider>
    </UIProvider>,
  )
}

function pluginGroup(): HTMLElement {
  const heading = screen.getByText("插件页面")
  return heading.parentElement as HTMLElement
}

beforeEach(() => {
  // 模块级缓存/在途请求是跨挂载共享的：每个用例从干净状态开始
  resetPluginNavCacheForTests()
  vi.mocked(systemApi.getPlugins).mockReset()
  // UIProvider 按 innerWidth 决定首次是否折叠：测试用展开态，才能断言分组标题/文字
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 })
})

describe("侧栏 · 插件页面入口", () => {
  it("没有可用页面时不渲染「插件页面」分组", async () => {
    mockStatus(status([plugin({ pages: [] })]))
    renderSidebar()

    await waitFor(() => expect(systemApi.getPlugins).toHaveBeenCalledTimes(1))
    expect(screen.queryByText("插件页面")).not.toBeInTheDocument()
  })

  it("有页面时渲染条目、路由正确，且分组在「个人」之前", async () => {
    mockStatus(
      status([
        plugin({
          plugin_id: "english-wordbook",
          name: "英语生词本",
          pages: [
            { name: "wordbook", title: "生词本", icon: "book" },
            { name: "review", title: "背单词", icon: "repeat" },
          ],
        }),
      ]),
    )
    renderSidebar()

    const link = await screen.findByRole("link", { name: "英语生词本 · 生词本" })
    expect(link).toHaveAttribute("href", "/plugins/english-wordbook/page/wordbook")
    expect(within(pluginGroup()).getAllByRole("link")).toHaveLength(2)

    // 顺序语义：插件页面分组在「个人」之前
    const pluginHeading = screen.getByText("插件页面")
    const personalHeading = screen.getByText("个人")
    expect(
      pluginHeading.compareDocumentPosition(personalHeading) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it("超过 5 个页面时只显示前 5 个 + 「更多」→ /plugins", async () => {
    mockStatus(
      status([
        plugin({
          plugin_id: "many",
          name: "多页面插件",
          pages: Array.from({ length: 6 }, (_, i) => ({
            name: `p${i + 1}`,
            title: `页面${i + 1}`,
          })),
        }),
      ]),
    )
    renderSidebar()

    await screen.findByRole("link", { name: "多页面插件 · 页面1" })
    const links = within(pluginGroup()).getAllByRole("link")
    expect(links).toHaveLength(6) // 5 个页面 + 更多
    expect(links[4]).toHaveTextContent("多页面插件 · 页面5")
    const more = screen.getByRole("link", { name: "更多" })
    expect(more).toHaveAttribute("href", "/plugins")
  })

  it("恰好 5 个页面时不显示「更多」", async () => {
    mockStatus(
      status([
        plugin({
          plugin_id: "exact",
          name: "五个页面",
          pages: Array.from({ length: 5 }, (_, i) => ({
            name: `p${i + 1}`,
            title: `页面${i + 1}`,
          })),
        }),
      ]),
    )
    renderSidebar()

    await screen.findByRole("link", { name: "五个页面 · 页面1" })
    expect(screen.queryByRole("link", { name: "更多" })).not.toBeInTheDocument()
  })

  it("当前路由的插件页面高亮，「插件」一级入口不再重复高亮", async () => {
    mockStatus(
      status([
        plugin({
          pages: [
            { name: "dyn", title: "动态" },
            { name: "other", title: "另一个" },
          ],
        }),
      ]),
    )
    renderSidebar("/plugins/demo/page/dyn")

    const active = await screen.findByRole("link", { name: "演示插件 · 动态" })
    expect(active).toHaveAttribute("aria-current", "page")
    expect(screen.getByRole("link", { name: "演示插件 · 另一个" })).not.toHaveAttribute(
      "aria-current",
    )

    // 父级「插件」在插件页面里让位给具体条目
    expect(screen.getByRole("link", { name: "插件" })).not.toHaveAttribute("aria-current")
  })

  it("窄屏折叠侧栏仍渲染入口（图标模式，沿用现有分组布局）", async () => {
    // 平板横屏（1024–1279）时 UIProvider 默认折叠成图标栏
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1100 })
    mockStatus(status([plugin({ pages: [{ name: "dyn", title: "动态" }] })]))
    renderSidebar()

    const link = await screen.findByRole("link", { name: "演示插件 · 动态" })
    // 折叠态不显示文字，靠 title 提示（与现有导航项一致）
    expect(link).toHaveAttribute("title", "演示插件 · 动态")
    expect(screen.queryByText("插件页面")).not.toBeInTheDocument()
  })

  it("window focus 时重新拉取插件状态并更新入口", async () => {
    vi.mocked(systemApi.getPlugins).mockResolvedValueOnce(status([plugin({ pages: [] })]))
    mockStatus(status([plugin({ pages: [{ name: "dyn", title: "动态" }] })]))
    renderSidebar()

    await waitFor(() => expect(systemApi.getPlugins).toHaveBeenCalledTimes(1))
    expect(screen.queryByText("插件页面")).not.toBeInTheDocument()

    window.dispatchEvent(new Event("focus"))

    expect(await screen.findByRole("link", { name: "演示插件 · 动态" })).toBeInTheDocument()
    expect(systemApi.getPlugins).toHaveBeenCalledTimes(2)
  })

  it("切页重挂载时首帧直接用模块缓存（不闪空分组），再后台刷新", async () => {
    mockStatus(status([plugin({ pages: [{ name: "dyn", title: "动态" }] })]))
    const first = renderSidebar()
    await screen.findByRole("link", { name: "演示插件 · 动态" })
    first.unmount()

    // 第二次挂载的后台刷新挂起：入口仍应立即出现（来自缓存），不能等接口
    vi.mocked(systemApi.getPlugins).mockImplementation(
      () => new Promise<PluginsStatus>(() => {}),
    )
    renderSidebar()

    expect(screen.getByRole("link", { name: "演示插件 · 动态" })).toBeInTheDocument()
    // 缓存只是首帧，挂载后仍会 stale-while-revalidate 拉一次
    await waitFor(() => expect(systemApi.getPlugins).toHaveBeenCalledTimes(2))
  })

  it("并发/重挂载期间共享同一个在途请求（不重复打接口）", async () => {
    let resolvePlugins: ((value: PluginsStatus) => void) | null = null
    vi.mocked(systemApi.getPlugins).mockImplementation(
      () =>
        new Promise<PluginsStatus>((resolve) => {
          resolvePlugins = resolve
        }),
    )

    const first = renderSidebar()
    await waitFor(() => expect(systemApi.getPlugins).toHaveBeenCalledTimes(1))
    first.unmount()

    renderSidebar()
    // 第二个实例加入同一个在途请求，不会额外发一次
    await waitFor(() => expect(systemApi.getPlugins).toHaveBeenCalledTimes(1))

    await act(async () => {
      resolvePlugins?.(status([plugin({ pages: [{ name: "dyn", title: "动态" }] })]))
    })

    expect(await screen.findByRole("link", { name: "演示插件 · 动态" })).toBeInTheDocument()
    expect(systemApi.getPlugins).toHaveBeenCalledTimes(1)
  })

  it("插件变更事件立即刷新；卸载后条目从侧栏消失", async () => {
    mockStatus(status([plugin({ pages: [{ name: "dyn", title: "动态" }] })]))
    renderSidebar()
    await screen.findByRole("link", { name: "演示插件 · 动态" })

    // 模拟在 /plugins 页卸载插件成功：后端状态不再有页面，页面派发变更事件
    mockStatus(status([]))
    act(() => {
      notifyPluginsChanged()
    })

    await waitFor(() =>
      expect(screen.queryByRole("link", { name: "演示插件 · 动态" })).not.toBeInTheDocument(),
    )
    expect(screen.queryByText("插件页面")).not.toBeInTheDocument()
  })

  it("刷新失败时跨挂载仍保留缓存条目（文档承诺成立）", async () => {
    mockStatus(status([plugin({ pages: [{ name: "dyn", title: "动态" }] })]))
    const first = renderSidebar()
    await screen.findByRole("link", { name: "演示插件 · 动态" })
    first.unmount()

    vi.mocked(systemApi.getPlugins).mockRejectedValue(new Error("服务器挂了"))
    renderSidebar()

    // 首帧来自缓存；后台刷新失败也不清空
    expect(screen.getByRole("link", { name: "演示插件 · 动态" })).toBeInTheDocument()
    await waitFor(() => expect(systemApi.getPlugins).toHaveBeenCalledTimes(2))
    expect(screen.getByRole("link", { name: "演示插件 · 动态" })).toBeInTheDocument()
  })

  it("插件状态请求失败时侧栏照常可用（不渲染悬浮错误）", async () => {
    vi.mocked(systemApi.getPlugins).mockRejectedValue(new Error("服务器挂了"))
    renderSidebar()

    await waitFor(() => expect(systemApi.getPlugins).toHaveBeenCalledTimes(1))
    // 固定导航仍在
    expect(screen.getByRole("link", { name: "首页" })).toBeInTheDocument()
    expect(screen.queryByText("插件页面")).not.toBeInTheDocument()
  })
})
