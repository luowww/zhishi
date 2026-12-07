/**
 * C6Frame：sandbox iframe + postMessage 握手。
 *
 * 覆盖：iframe 属性（只 allow-scripts）、c6.init 载荷（不含用户 token）、
 * c6.ready/resize/toast 处理、高度上限夹取、消息来源/类型校验、握手超时、
 * 入口校验、卸载清理监听。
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
} from "./C6Frame"

const ENTRY = {
  plugin_id: "c6-demo",
  page: "demo",
  bundle: "ui/index.html",
  title: "C6 演示",
  height: 420,
  url: "/api/v1/plugins-ui/c6/c6-demo/test-token/ui/index.html",
  token: "test-token",
  expires_at: 4_000_000_000,
}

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

function frameContentWindow(frame: HTMLIFrameElement): Window {
  const win = frame.contentWindow
  if (!win) throw new Error("iframe contentWindow 不可用")
  return win
}

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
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

  it("iframe onload 后发 c6.init（不带用户 token/cookie），收到 ready 后进入就绪", async () => {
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
      context: { pluginId: "c6-demo", page: "demo" },
      theme: { mode: expect.any(String) },
    })
    // init 不传用户身份/token；只有公开的静态资源 token 在 iframe 自己的 URL 里
    expect(payload).not.toHaveProperty("user")
    expect(payload).not.toHaveProperty("cookie")
    expect(JSON.stringify(payload)).not.toContain("test-token")

    messageFrom(win, { type: "c6.ready", height: 360 })
    await waitFor(() => {
      expect(screen.queryByText("插件界面加载中…")).not.toBeInTheDocument()
    })
    expect(screen.getByTestId("c6-frame")).toBeInTheDocument()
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
})
