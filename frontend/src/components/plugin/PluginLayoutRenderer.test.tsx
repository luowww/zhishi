import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { afterEach, describe, expect, it, vi } from "vitest"

import { request } from "@/lib/api"
import {
  PluginLayoutRenderer,
  type PluginHostAction,
  type PluginLayout,
} from "./PluginLayoutRenderer"

vi.mock("@/lib/api", () => ({ request: vi.fn() }))

function renderLayout(layout: unknown, props: Record<string, unknown> = {}) {
  return render(
    <MemoryRouter>
      <PluginLayoutRenderer layout={layout as PluginLayout} {...props} />
    </MemoryRouter>,
  )
}

afterEach(() => {
  vi.mocked(request).mockReset()
})

describe("PluginLayoutRenderer", () => {
  it("按组件树渲染 heading / text / card / list / divider / link", () => {
    const layout: PluginLayout = {
      type: "grid",
      columns: 1,
      children: [
        { type: "heading", text: "页面标题", level: 2 },
        { type: "heading", text: "小节", level: 3 },
        { type: "text", text: "一段说明文字" },
        {
          type: "card",
          title: "卡片标题",
          text: "卡片说明",
          children: [{ type: "list", items: ["第一条", "第二条"], ordered: true }],
        },
        { type: "divider" },
        { type: "link", label: "去题库", href: "/quiz" },
        { type: "link", label: "外链", href: "https://example.com/x" },
      ],
    }

    const { container } = renderLayout(layout)

    expect(screen.getByRole("heading", { level: 2, name: "页面标题" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 3, name: "小节" })).toBeInTheDocument()
    expect(screen.getByText("一段说明文字")).toBeInTheDocument()
    expect(screen.getByText("卡片标题")).toBeInTheDocument()
    expect(screen.getByText("卡片说明")).toBeInTheDocument()
    const list = screen.getByRole("list")
    expect(list.tagName).toBe("OL")
    expect(screen.getByText("第一条")).toBeInTheDocument()
    expect(container.querySelector("hr")).not.toBeNull()
    // 站内链接走 router（href="/quiz"），外链开新窗口
    expect(screen.getByRole("link", { name: "去题库" })).toHaveAttribute("href", "/quiz")
    const external = screen.getByRole("link", { name: "外链" })
    expect(external).toHaveAttribute("href", "https://example.com/x")
    expect(external).toHaveAttribute("target", "_blank")
  })

  it("按钮点击调用插件接口并展示返回 JSON", async () => {
    vi.mocked(request).mockResolvedValue({ ok: true, message: "hello" })
    const user = userEvent.setup()

    renderLayout({
      type: "button",
      label: "刷新",
      action: { type: "route", path: "/api/v1/plugins/demo/stats", method: "POST" },
    })

    await user.click(screen.getByRole("button", { name: "刷新" }))

    await waitFor(() => {
      expect(vi.mocked(request)).toHaveBeenCalledWith("POST", "/api/v1/plugins/demo/stats")
    })
    expect(await screen.findByText(/hello/)).toBeInTheDocument()
  })

  it("未知组件类型 / 脏数据被跳过，不白屏也不抛错", () => {
    const layout = [
      { type: "iframe", src: "https://evil.example.com" },
      { type: "heading" },
      null,
      "not-a-node",
      { type: "text", text: "能渲染的部分" },
    ] as unknown as PluginLayout

    const { container } = renderLayout(layout)
    expect(screen.getByText("能渲染的部分")).toBeInTheDocument()
    expect(container.querySelector("iframe")).toBeNull()
  })

  it("空 layout 渲染为空", () => {
    const { container } = renderLayout(null)
    expect(container.firstChild).toBeNull()
  })

  it("危险链接不渲染成可点击（反斜杠 / javascript:，P2-3）", () => {
    renderLayout([
      { type: "link", label: "钓鱼", href: "/\\evil.com" },
      { type: "link", label: "脚本", href: "javascript:alert(1)" },
      { type: "link", label: "数据", href: "data:text/html,x" },
      { type: "link", label: "正常", href: "/quiz" },
    ])
    expect(screen.queryByRole("link", { name: "钓鱼" })).toBeNull()
    expect(screen.queryByRole("link", { name: "脚本" })).toBeNull()
    expect(screen.queryByRole("link", { name: "数据" })).toBeNull()
    expect(screen.getByRole("link", { name: "正常" })).toHaveAttribute("href", "/quiz")
  })

  it("host 组件交给 renderHost 渲染，host 按钮动作回调", async () => {
    const user = userEvent.setup()
    const onHostAction = vi.fn()
    const renderHost = vi.fn((component: string, props: Record<string, unknown>) => (
      <div data-testid="host-panel">
        {component}:{String(props.context && (props.context as Record<string, unknown>).word)}
      </div>
    ))

    renderLayout(
      {
        type: "split",
        ratio: 0.4,
        left: {
          type: "host",
          component: "tina.chat",
          props: { compact: true, context: { word: "apple" } },
        },
        right: {
          type: "grid",
          columns: 1,
          children: [
            { type: "text", text: "右栏插件内容" },
            {
              type: "button",
              label: "让 Tina 看这个词",
              action: {
                type: "host",
                component: "tina.chat",
                method: "send",
                args: { text: "看看 apple", context: { word: "apple" } },
              },
            },
          ],
        },
      },
      { renderHost, onHostAction },
    )

    // 左栏宿主组件被渲染，props 原样传给宿主
    expect(screen.getByTestId("host-panel")).toHaveTextContent("tina.chat:apple")
    expect(renderHost).toHaveBeenCalledWith("tina.chat", {
      compact: true,
      context: { word: "apple" },
    })
    expect(screen.getByText("右栏插件内容")).toBeInTheDocument()

    // 右栏按钮把 host 动作交给页面宿主
    await user.click(screen.getByRole("button", { name: "让 Tina 看这个词" }))
    const expected: PluginHostAction = {
      type: "host",
      component: "tina.chat",
      method: "send",
      args: { text: "看看 apple", context: { word: "apple" } },
    }
    expect(onHostAction).toHaveBeenCalledWith(expected)
  })

  it("没有 renderHost 时 host 节点不渲染，页面其它部分照常", () => {
    renderLayout({
      type: "grid",
      columns: 1,
      children: [
        { type: "host", component: "tina.chat" },
        { type: "text", text: "没有宿主也能看" },
      ],
    })
    expect(screen.queryByTestId("host-panel")).toBeNull()
    expect(screen.getByText("没有宿主也能看")).toBeInTheDocument()
  })
})
