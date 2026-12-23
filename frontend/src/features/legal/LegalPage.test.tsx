import { fireEvent, render, screen } from "@testing-library/react"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { afterEach, describe, expect, it, vi } from "vitest"

import { LegalPage } from "./LegalPage"

function renderDoc(doc: "terms" | "privacy") {
  return render(
    <MemoryRouter initialEntries={[doc === "terms" ? "/terms" : "/privacy"]}>
      <Routes>
        <Route path="/terms" element={<LegalPage doc="terms" />} />
        <Route path="/privacy" element={<LegalPage doc="privacy" />} />
      </Routes>
    </MemoryRouter>,
  )
}

function renderFromHistory(doc: "terms" | "privacy", from = "/register") {
  return render(
    <MemoryRouter
      initialEntries={[from, doc === "terms" ? "/terms" : "/privacy"]}
      initialIndex={1}
    >
      <Routes>
        <Route path="/login" element={<div>登录页</div>} />
        <Route path="/register" element={<div>注册页</div>} />
        <Route path="/terms" element={<LegalPage doc="terms" />} />
        <Route path="/privacy" element={<LegalPage doc="privacy" />} />
      </Routes>
    </MemoryRouter>,
  )
}

function mockPhoneRect(el: Element) {
  Object.defineProperty(el, "getBoundingClientRect", {
    configurable: true,
    value: () => ({
      left: 0,
      right: 390,
      top: 0,
      bottom: 800,
      width: 390,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
  })
}

function swipe(element: Element, fromX: number, toX: number, fromY = 200, toY = 204) {
  mockPhoneRect(element)
  const start = [{ identifier: 1, clientX: fromX, clientY: fromY }]
  const end = [{ identifier: 1, clientX: toX, clientY: toY }]
  fireEvent.touchStart(element, { touches: start, changedTouches: start })
  fireEvent.touchEnd(element, { touches: [], changedTouches: end })
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("LegalPage 协议正文", () => {
  it("用户协议渲染 V1.7 全文并保留关键条款", () => {
    renderDoc("terms")

    expect(
      screen.getByRole("heading", { level: 1, name: "竹渐用户服务协议" }),
    ).toBeInTheDocument()
    expect(screen.getAllByText("版本：V1.7").length).toBeGreaterThan(0)
    expect(screen.getByText(/本协议与所附《竹渐积分获取、使用及退款规则》/)).toBeInTheDocument()
    expect(
      screen.getByRole("heading", { level: 2, name: "第一条 协议主体与接受" }),
    ).toBeInTheDocument()
    expect(
      screen.getByText(/公司注册地址：湖南省长沙市岳麓区望城坡街道桐梓坡路589号/),
    ).toBeInTheDocument()
    expect(
      screen.getByRole("heading", { level: 2, name: "第十条 责任、投诉与争议处理" }),
    ).toBeInTheDocument()
  })

  it("隐私政策渲染 V1.7 全文并保留关键条款", () => {
    renderDoc("privacy")

    expect(screen.getByRole("heading", { level: 1, name: "竹渐隐私政策" })).toBeInTheDocument()
    expect(screen.getAllByText("版本：V1.7").length).toBeGreaterThan(0)
    expect(screen.getByText("更新日期：2026年11月6日")).toBeInTheDocument()
    expect(
      screen.getByRole("heading", { level: 2, name: "第六条 模型训练和研究用途" }),
    ).toBeInTheDocument()
    expect(screen.getByText(/经去标识化与脱敏处理的结构化答题结果/)).toBeInTheDocument()
    expect(screen.getByText("第十一条 如何联系我们")).toBeInTheDocument()
  })

  it("返回栏吸顶，滚动到正文中段仍固定在顶部", () => {
    const { container } = renderDoc("terms")
    const header = container.querySelector("header")
    expect(header).not.toBeNull()
    expect(header).toHaveClass("sticky", "top-0")
    expect(screen.getByRole("button", { name: "返回" })).toBeInTheDocument()
  })

  it("点返回按钮回到上一页", () => {
    renderFromHistory("terms", "/register")

    fireEvent.click(screen.getByRole("button", { name: "返回" }))

    expect(screen.getByText("注册页")).toBeInTheDocument()
  })

  it("左边缘右滑返回上一页", () => {
    const { container } = renderFromHistory("terms", "/register")
    const root = container.firstElementChild!
    swipe(root, 20, 180)

    expect(screen.getByText("注册页")).toBeInTheDocument()
  })

  it("右边缘左滑同样返回上一页", () => {
    const { container } = renderFromHistory("privacy", "/register")
    const root = container.firstElementChild!
    swipe(root, 370, 205)

    expect(screen.getByText("注册页")).toBeInTheDocument()
  })

  it("上下滚动不会误触发返回，协议正文保持显示", () => {
    const { container } = renderFromHistory("terms", "/register")
    const root = container.firstElementChild!
    swipe(root, 20, 50, 100, 420)

    expect(screen.getByRole("heading", { level: 1, name: "竹渐用户服务协议" })).toBeInTheDocument()
    expect(screen.queryByText("注册页")).toBeNull()
  })

  it("从正文中间起手滑动不返回，避免误触", () => {
    const { container } = renderFromHistory("terms", "/register")
    const root = container.firstElementChild!
    swipe(root, 160, 320)

    expect(screen.getByRole("heading", { level: 1, name: "竹渐用户服务协议" })).toBeInTheDocument()
    expect(screen.queryByText("注册页")).toBeNull()
  })

  it("慢速拖动超过 600ms 不返回", () => {
    let now = 20_000
    vi.spyOn(Date, "now").mockImplementation(() => now)
    const { container } = renderFromHistory("terms", "/register")
    const root = container.firstElementChild!
    mockPhoneRect(root)
    const start = [{ identifier: 1, clientX: 20, clientY: 200 }]
    const end = [{ identifier: 1, clientX: 190, clientY: 204 }]
    fireEvent.touchStart(root, { touches: start, changedTouches: start })
    now += 750
    fireEvent.touchEnd(root, { touches: [], changedTouches: end })

    expect(screen.getByRole("heading", { level: 1, name: "竹渐用户服务协议" })).toBeInTheDocument()
    expect(screen.queryByText("注册页")).toBeNull()
  })

  it("正文已滚到中段时不响应滑动返回", () => {
    const { container } = renderFromHistory("terms", "/register")
    const root = container.firstElementChild!
    root.scrollTop = 320
    swipe(root, 20, 180)

    expect(screen.getByRole("heading", { level: 1, name: "竹渐用户服务协议" })).toBeInTheDocument()
    expect(screen.queryByText("注册页")).toBeNull()
  })

  it("按 Esc 返回上一页", () => {
    renderFromHistory("terms", "/register")

    fireEvent.keyDown(window, { key: "Escape" })

    expect(screen.getByText("注册页")).toBeInTheDocument()
  })
})
