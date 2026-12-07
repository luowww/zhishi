/**
 * C6Frame：sandbox iframe + postMessage 握手 + C6 SDK v2 宿主能力。
 *
 * 覆盖：iframe 属性（只 allow-scripts）、c6.init 注入 RPC token（静态 token 不注入）、
 * c6.ready/resize/toast/openRoute/token 处理、高度上限夹取、消息来源/类型校验、
 * 握手超时、入口校验、RPC token 刷新、卸载清理监听。
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...actual,
    getApiBase: () => "",
    pluginUiApi: { ...actual.pluginUiApi, c6Index: vi.fn() },
  }
})

import { pluginUiApi } from "@/lib/api"

import {
  C6_MAX_HEIGHT,
  C6_READY_TIMEOUT_MS,
  C6Frame,
  clampFrameHeight,
  safePluginRoute,
} from "./C6Frame"

const ENTRY = {
  plugin_id: "c6-demo",
  page: "demo",
  bundle: "ui/index.html",
  title: "C6 演示",
  height: 420,
  url: "/api/v1/plugins-ui/c6/c6-demo/static-token-str/ui/index.html",
  token: "static-token-str",
  expires_at: 4_000_000_000,
  rpc_token: "rpc-token-str",
  rpc_expires_at: 4_000_000_000,
  sid: "sid-test-0001",
}
const SID_RE = /^[A-Za-z0-9_-]{8,64}$/

function mockEntry(overrides: Partial<typeof ENTRY> = {}) {
  vi.mocked(pluginUiApi.c6Index).mockResolvedValue({ ...ENTRY, ...overrides })
}

function renderFrame(props: Record<string, unknown> = {}) {
  return render(<C6Frame pluginId="c6-demo" pageName="demo" title="C6 演示" {...props} />)
}

async function findFrame(): Promise<HTMLIFrameElement> {
  const frame = await screen.findByTitle("C6 演示")
  return frame as HTMLIFrameElement
}

/** 模拟 iframe 里 postMessage 到宿主（jsdom 的 MessageEvent 支持自定义 source）。 */
function messageFrom(source: Window | null, data: unknown) {
  const event = new MessageEvent("message", { data })
  Object.defineProperty(event, "source", { value: source })
  act(() => {
    window.dispatchEvent(event)
  })
}

/** 从 postMessage spy 的调用记录里取最后一次 c6.init 的 nonce。 */
function initNonceFromCalls(calls: ReadonlyArray<readonly unknown[]>): string {
  for (const call of calls) {
    const payload = call[0]
    if (
      typeof payload === "object" &&
      payload !== null &&
      (payload as { type?: unknown }).type === "c6.init"
    ) {
      const nonce = (payload as { nonce?: unknown }).nonce
      return typeof nonce === "string" ? nonce : ""
    }
  }
  return ""
}

function frameContentWindow(frame: HTMLIFrameElement): Window {
  const win = frame.contentWindow
  if (!win) throw new Error("iframe contentWindow 不可用")
  return win
}

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
  vi.mocked(pluginUiApi.c6Index).mockReset()
})

describe("clampFrameHeight", () => {
  it("只接受有限正数并夹到 [120, 2000]", () => {
    expect(clampFrameHeight(480)).toBe(480)
    expect(clampFrameHeight(50)).toBe(120)
    expect(clampFrameHeight(999_999)).toBe(C6_MAX_HEIGHT)
    expect(clampFrameHeight(480.6)).toBe(481)
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "480", null, {}]) {
      expect(clampFrameHeight(bad)).toBeNull()
    }
  })
})

describe("safePluginRoute", () => {
  it("只允许 /plugins/ 前缀的应用内路径，拒绝外链/穿越/编码绕过", () => {
    expect(safePluginRoute("/plugins/a/page/b")).toBe("/plugins/a/page/b")
    for (const bad of [
      "https://evil.example/plugins/a",
      "/admin",
      "/plugins/../admin",
      "/plugins/%2e%2e/%2e%2e/api/v1/pwa-reset",
      "/plugins/%2E%2E/settings",
      "/plugins/%2f../settings",
      "/plugins/a%2fb",
      "//evil.example/plugins/a",
      "/plugins/a\\b",
      "/plugins/a/page/b?x=1",
      "/plugins/a/page/b#frag",
      "",
      null,
      123,
      "/plugins/" + "a".repeat(400),
    ]) {
      expect(safePluginRoute(bad)).toBe("")
    }
  })
})

describe("C6Frame", () => {
  it("iframe 只开 allow-scripts（不加 allow-same-origin），src 用 c6Index 返回的地址", async () => {
    mockEntry()
    renderFrame()
    const frame = await findFrame()
    expect(frame).toHaveAttribute("sandbox", "allow-scripts")
    expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin")
    expect(frame.getAttribute("src")).toBe(ENTRY.url)
    expect(pluginUiApi.c6Index).toHaveBeenCalledWith("c6-demo", "demo")
  })

  it("iframe onload 后 c6.init 注入 RPC token + 一次性 nonce，但不注入静态 token", async () => {
    mockEntry()
    renderFrame()
    const frame = await findFrame()
    const win = frameContentWindow(frame)
    const postMessage = vi.spyOn(win, "postMessage")

    fireEvent.load(frame)
    expect(postMessage).toHaveBeenCalledTimes(1)
    const [payload, targetOrigin] = postMessage.mock.calls[0]
    expect(targetOrigin).toBe("*")
    expect(payload).toMatchObject({
      type: "c6.init",
      apiVersion: "1",
      token: ENTRY.rpc_token,
      nonce: expect.any(String),
      context: { pluginId: "c6-demo", page: "demo" },
      theme: { mode: expect.any(String) },
    })
    expect((payload as { nonce: string }).nonce.length).toBeGreaterThan(0)
    // 静态资源 token 已经在 iframe URL 里，不应再走 postMessage；
    // 用户身份/cookie 一律不注入 iframe。
    expect(payload).not.toHaveProperty("user")
    expect(payload).not.toHaveProperty("cookie")
    expect(JSON.stringify(payload)).not.toContain(ENTRY.token)
    expect(JSON.stringify(payload)).toContain(ENTRY.rpc_token)

    messageFrom(win, { type: "c6.ready", height: 360 })
    await waitFor(() => {
      expect(screen.queryByText("插件界面加载中…")).not.toBeInTheDocument()
    })
    expect(screen.getByTestId("c6-frame")).toBeInTheDocument()
  })

  it("c6.token 请求必须带当前 nonce：正确 nonce 重新 index 并轮换 nonce 回新 token", async () => {
    vi.mocked(pluginUiApi.c6Index)
      .mockResolvedValueOnce({ ...ENTRY })
      .mockResolvedValueOnce({ ...ENTRY, rpc_token: "rpc-token-2" })
    renderFrame()
    const frame = await findFrame()
    const win = frameContentWindow(frame)
    const postMessage = vi.spyOn(win, "postMessage")
    fireEvent.load(frame)
    const nonce = initNonceFromCalls(postMessage.mock.calls)
    expect(nonce).toBeTruthy()

    messageFrom(win, { type: "c6.token", nonce })
    await waitFor(() => expect(pluginUiApi.c6Index).toHaveBeenCalledTimes(2))
    expect(pluginUiApi.c6Index).toHaveBeenLastCalledWith("c6-demo", "demo", ENTRY.sid)
    await waitFor(() =>
      expect(postMessage).toHaveBeenCalledWith(
        {
          type: "c6.token",
          token: "rpc-token-2",
          nonce: expect.any(String),
        },
        "*",
      ),
    )
    const reply = postMessage.mock.calls
      .map((call) => call[0] as { type?: string; nonce?: string })
      .find((data) => data && data.type === "c6.token")
    expect(reply?.nonce).toBeTruthy()
    expect(reply?.nonce).not.toBe(nonce)
  })

  it("错误/缺失 nonce 的 c6.token 请求被拒绝（不重新 index）", async () => {
    mockEntry()
    renderFrame()
    const frame = await findFrame()
    const win = frameContentWindow(frame)
    fireEvent.load(frame)
    messageFrom(win, { type: "c6.token", nonce: "wrong-nonce" })
    messageFrom(win, { type: "c6.token" })
    await act(async () => {
      await Promise.resolve()
    })
    expect(pluginUiApi.c6Index).toHaveBeenCalledTimes(1)
  })

  it("init 之后 iframe 再次 load（被导航）不再注入 token，显示错误并销毁 iframe", async () => {
    mockEntry()
    renderFrame()
    const frame = await findFrame()
    const win = frameContentWindow(frame)
    const postMessage = vi.spyOn(win, "postMessage")
    fireEvent.load(frame)
    expect(postMessage).toHaveBeenCalledTimes(1)
    const nonce = initNonceFromCalls(postMessage.mock.calls)

    // 第二次 load：文档被导航走（例如插件外链/被篡改的 bundle）
    fireEvent.load(frame)
    await waitFor(() =>
      expect(screen.getByText(/非预期跳转/)).toBeInTheDocument(),
    )
    // 没有第二次 init（token 不再交给新文档）
    expect(postMessage).toHaveBeenCalledTimes(1)
    // iframe 已被销毁
    expect(screen.queryByTitle("C6 演示")).not.toBeInTheDocument()
    // 旧 nonce 也不能再触发刷新
    messageFrom(win, { type: "c6.token", nonce })
    await act(async () => {
      await Promise.resolve()
    })
    expect(pluginUiApi.c6Index).toHaveBeenCalledTimes(1)
  })

  it("刷新 token 失败时回 c6.token {error, nonce}，不崩", async () => {
    vi.mocked(pluginUiApi.c6Index)
      .mockResolvedValueOnce({ ...ENTRY })
      .mockRejectedValueOnce(new Error("会话已过期"))
    renderFrame()
    const frame = await findFrame()
    const win = frameContentWindow(frame)
    const postMessage = vi.spyOn(win, "postMessage")
    fireEvent.load(frame)
    const nonce = initNonceFromCalls(postMessage.mock.calls)

    messageFrom(win, { type: "c6.token", nonce })
    await waitFor(() =>
      expect(postMessage).toHaveBeenCalledWith(
        {
          type: "c6.token",
          error: "会话已过期",
          nonce: expect.any(String),
        },
        "*",
      ),
    )
  })

  it("别的窗口发 c6.token 不会触发宿主重新 index", async () => {
    mockEntry()
    renderFrame()
    const frame = await findFrame()
    messageFrom(frameContentWindow(frame), { type: "c6.ready" })
    messageFrom(window, { type: "c6.token" })
    await act(async () => {
      await Promise.resolve()
    })
    expect(pluginUiApi.c6Index).toHaveBeenCalledTimes(1)
  })

  it("c6.resize 夹到上限；脏高度忽略", async () => {
    mockEntry()
    renderFrame()
    const frame = await findFrame()
    const win = frameContentWindow(frame)
    const wrapper = screen.getByTestId("c6-frame").firstElementChild as HTMLElement

    messageFrom(win, { type: "c6.resize", height: 999_999 })
    await waitFor(() => expect(wrapper.style.height).toBe(`${C6_MAX_HEIGHT}px`))

    messageFrom(win, { type: "c6.resize", height: 30 })
    await waitFor(() => expect(wrapper.style.height).toBe("120px"))

    messageFrom(win, { type: "c6.resize", height: "abc" })
    expect(wrapper.style.height).toBe("120px")
  })

  it("c6.toast 展示净化后的文案", async () => {
    mockEntry()
    renderFrame()
    const frame = await findFrame()
    messageFrom(frameContentWindow(frame), {
      type: "c6.toast",
      message: "第 1 条\u0000\n提示",
    })
    expect(await screen.findByText(/第 1 条/)).toBeInTheDocument()
  })

  it("宿主传了 onToast 时交给宿主展示", async () => {
    mockEntry()
    const onToast = vi.fn()
    renderFrame({ onToast })
    const frame = await findFrame()
    messageFrom(frameContentWindow(frame), { type: "c6.toast", message: "交给宿主" })
    await waitFor(() => expect(onToast).toHaveBeenCalledWith("交给宿主"))
  })

  it("c6.openRoute 只允许 /plugins/ 前缀，并交给宿主导航", async () => {
    mockEntry()
    const onOpenRoute = vi.fn()
    renderFrame({ onOpenRoute })
    const frame = await findFrame()
    const win = frameContentWindow(frame)

    messageFrom(win, { type: "c6.openRoute", path: "/plugins/c6-demo/page/game" })
    await waitFor(() => expect(onOpenRoute).toHaveBeenCalledWith("/plugins/c6-demo/page/game"))
    onOpenRoute.mockClear()

    messageFrom(win, { type: "c6.openRoute", path: "https://evil.example/" })
    messageFrom(win, { type: "c6.openRoute", path: "/plugins/../settings" })
    messageFrom(win, { type: "c6.openRoute", path: "/plugins/%2e%2e/%2e%2e/api/v1/pwa-reset" })
    messageFrom(win, { type: "c6.openRoute", path: "/plugins/c6-demo/page/game?x=1" })
    messageFrom(win, { type: "c6.openRoute", path: "/plugins/c6-demo/page/game#frag" })
    messageFrom(win, { type: "c6.openRoute", path: null })
    await act(async () => {
      await Promise.resolve()
    })
    expect(onOpenRoute).not.toHaveBeenCalled()
  })

  it("只认自己的 contentWindow：其它窗口/未知类型/非对象消息一律忽略", async () => {
    mockEntry()
    renderFrame()
    const frame = await findFrame()
    const wrapper = screen.getByTestId("c6-frame").firstElementChild as HTMLElement

    // 来自宿主自己或别的窗口：source 不匹配 → 忽略（不能改高度/状态）
    messageFrom(window, { type: "c6.resize", height: 1500 })
    messageFrom(null, { type: "c6.resize", height: 1500 })
    expect(wrapper.style.height).toBe("420px")

    const win = frameContentWindow(frame)
    messageFrom(win, { type: "evil.type", height: 1500 })
    messageFrom(win, "not-an-object")
    messageFrom(win, null)
    expect(wrapper.style.height).toBe("420px")
    // 仍未 ready（未知消息不影响握手状态）
    expect(screen.getByText("插件界面加载中…")).toBeInTheDocument()
  })

  it("5s 内没收到 ready 显示失败 + 重试，重试会重新换 token", async () => {
    vi.useFakeTimers()
    mockEntry()
    renderFrame()
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    act(() => {
      vi.advanceTimersByTime(C6_READY_TIMEOUT_MS + 10)
    })
    expect(screen.getByText("插件界面加载超时，请重试")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument()

    mockEntry({ url: "/api/v1/plugins-ui/c6/c6-demo/other-token/ui/index.html" })
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "重试" }))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(pluginUiApi.c6Index).toHaveBeenCalledTimes(2)
  })

  it("c6Index 失败显示错误态；入口地址不在 C6 端点下时拒绝渲染", async () => {
    vi.mocked(pluginUiApi.c6Index).mockRejectedValueOnce(new Error("未登录"))
    const { unmount } = renderFrame()
    expect(await screen.findByText("未登录")).toBeInTheDocument()
    unmount()

    mockEntry({ url: "https://evil.example.com/ui/index.html" })
    renderFrame()
    expect(await screen.findByText("插件界面地址不合法")).toBeInTheDocument()
  })

  it("c6Index 缺少 RPC token / sid 时拒绝渲染（不能把空 token 注入 SDK）", async () => {
    mockEntry({ rpc_token: "" })
    const { unmount } = renderFrame()
    expect(await screen.findByText("插件界面调用令牌不合法")).toBeInTheDocument()
    unmount()

    mockEntry({ sid: "bad sid!" })
    renderFrame()
    expect(await screen.findByText("插件界面会话 id 不合法")).toBeInTheDocument()
  })

  it("卸载时移除 message 监听", async () => {
    mockEntry()
    const addSpy = vi.spyOn(window, "addEventListener")
    const removeSpy = vi.spyOn(window, "removeEventListener")
    const { unmount } = renderFrame()
    await findFrame()

    const adds = addSpy.mock.calls.filter(([type]) => type === "message")
    expect(adds.length).toBeGreaterThan(0)
    const handler = adds[adds.length - 1][1]
    unmount()
    expect(removeSpy).toHaveBeenCalledWith("message", handler)
  })

  it("sid 常量与后端格式一致（防御性回归）", () => {
    expect(SID_RE.test(ENTRY.sid)).toBe(true)
  })
})
