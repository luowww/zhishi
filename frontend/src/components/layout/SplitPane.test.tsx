import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { SplitPane } from "./SplitPane"

/** 让容器量到指定宽度（jsdom 里 getBoundingClientRect 恒为 0） */
function mockContainerWidth(width: number) {
  return vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const w = this.hasAttribute("data-split-pane") ? width : 0
    return {
      width: w,
      height: 800,
      top: 0,
      left: 0,
      right: w,
      bottom: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect
  })
}

/** 模拟视口宽度变化（窄屏堆叠判定用） */
function setViewportWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true })
  window.dispatchEvent(new Event("resize"))
}

function ratioOf(separator: HTMLElement): number {
  return Number(separator.getAttribute("aria-valuenow"))
}

function renderPane(props: Partial<React.ComponentProps<typeof SplitPane>> = {}) {
  const view = render(
    <SplitPane
      storageKey="zhishi.test.split"
      left={<div>左栏内容</div>}
      right={<div>右栏内容</div>}
      {...props}
    />,
  )
  const root = view.container.querySelector("[data-split-pane]") as HTMLElement
  return { ...view, root }
}

afterEach(() => {
  vi.restoreAllMocks()
  act(() => setViewportWidth(1024))
})

describe("SplitPane", () => {
  it("默认 50/50，分隔条带 separator 语义", () => {
    mockContainerWidth(1000)
    renderPane()
    const sep = screen.getByRole("separator")
    expect(sep).toHaveAttribute("aria-orientation", "vertical")
    expect(ratioOf(sep)).toBe(50)
    expect(screen.getByText("左栏内容")).toBeInTheDocument()
    expect(screen.getByText("右栏内容")).toBeInTheDocument()
  })

  it("鼠标拖动实时改变比例", () => {
    mockContainerWidth(1000)
    const { root } = renderPane()
    const sep = screen.getByRole("separator")

    fireEvent.mouseDown(sep, { clientX: 500 })
    fireEvent.mouseMove(window, { clientX: 300 })

    // 可用宽度 1000-6=994，往左拖 200px ≈ -20.1%
    expect(ratioOf(sep)).toBeGreaterThanOrEqual(29)
    expect(ratioOf(sep)).toBeLessThanOrEqual(31)
    const leftPane = root.querySelector("[data-split-pane-left]") as HTMLElement
    expect(leftPane.style.flexBasis).toMatch(/^29|^30|^31/)

    fireEvent.mouseUp(window)
  })

  it("触摸拖动同样改变比例", () => {
    mockContainerWidth(1000)
    renderPane()
    const sep = screen.getByRole("separator")

    fireEvent.touchStart(sep, { touches: [{ clientX: 500, clientY: 10 }] })
    fireEvent.touchMove(window, { touches: [{ clientX: 700, clientY: 10 }] })
    expect(ratioOf(sep)).toBeGreaterThanOrEqual(69)
    expect(ratioOf(sep)).toBeLessThanOrEqual(71)

    fireEvent.touchEnd(window)
  })

  it("比例写入 localStorage，重新挂载后恢复", () => {
    mockContainerWidth(1000)
    const first = renderPane()
    const sep = screen.getByRole("separator")
    fireEvent.mouseDown(sep, { clientX: 500 })
    fireEvent.mouseMove(window, { clientX: 300 })
    fireEvent.mouseUp(window)

    const stored = Number(localStorage.getItem("zhishi.test.split"))
    expect(stored).toBeGreaterThan(0.28)
    expect(stored).toBeLessThan(0.32)
    first.unmount()

    renderPane()
    expect(ratioOf(screen.getByRole("separator"))).toBe(Math.round(stored * 100))
  })

  it("拖动被最小宽度挡住，不会把栏压塌", () => {
    mockContainerWidth(1000)
    renderPane({ leftMinWidth: 280, rightMinWidth: 280 })
    const sep = screen.getByRole("separator")

    // 使劲往右拖：右栏最小 280px → 左栏最多 (1000-6-280)/994 ≈ 71.8%
    fireEvent.mouseDown(sep, { clientX: 500 })
    fireEvent.mouseMove(window, { clientX: 9000 })
    fireEvent.mouseUp(window)
    expect(ratioOf(sep)).toBe(72)

    // 再使劲往左拖：左栏最小 280px → 约 28.2%
    fireEvent.mouseDown(sep, { clientX: 500 })
    fireEvent.mouseMove(window, { clientX: -9000 })
    fireEvent.mouseUp(window)
    expect(ratioOf(sep)).toBe(28)
  })

  it("双击分隔条回到默认比例并清掉持久化", () => {
    mockContainerWidth(1000)
    renderPane({ defaultRatio: 0.4 })
    const sep = screen.getByRole("separator")
    expect(ratioOf(sep)).toBe(40)

    fireEvent.mouseDown(sep, { clientX: 500 })
    fireEvent.mouseMove(window, { clientX: 700 })
    fireEvent.mouseUp(window)
    expect(ratioOf(sep)).toBe(60)
    expect(localStorage.getItem("zhishi.test.split")).not.toBeNull()

    fireEvent.doubleClick(sep)
    expect(ratioOf(sep)).toBe(40)
    expect(localStorage.getItem("zhishi.test.split")).toBeNull()
  })

  it("方向键微调比例（Shift 走大步）", () => {
    mockContainerWidth(1000)
    renderPane()
    const sep = screen.getByRole("separator")

    fireEvent.keyDown(sep, { key: "ArrowRight" })
    expect(ratioOf(sep)).toBe(52)
    fireEvent.keyDown(sep, { key: "ArrowLeft", shiftKey: true })
    expect(ratioOf(sep)).toBe(42)
    // 其它键不拦
    fireEvent.keyDown(sep, { key: "Enter" })
    expect(ratioOf(sep)).toBe(42)
  })

  it("视口 < 768px 时上下堆叠且不渲染拖拽条", () => {
    mockContainerWidth(600)
    setViewportWidth(600)
    const { root } = renderPane()

    expect(root).toHaveAttribute("data-stacked", "true")
    expect(root.className).toContain("flex-col")
    expect(screen.queryByRole("separator")).not.toBeInTheDocument()
    // 两栏都在，纵向等高
    expect(screen.getByText("左栏内容")).toBeInTheDocument()
    expect(screen.getByText("右栏内容")).toBeInTheDocument()

    // 视口变宽后恢复可拖拽
    act(() => setViewportWidth(1200))
    expect(screen.getByRole("separator")).toBeInTheDocument()
    expect(root).toHaveAttribute("data-stacked", "false")
  })
})
