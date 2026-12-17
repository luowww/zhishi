import { StrictMode } from "react"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { RailResizeHandle, useResizableRailWidth } from "./RailResizeHandle"

const storageKey = "test.tutorWidth"

function Fixture({ side = "right", showHandle = true, ...sizes }: {
  side?: "left" | "right"; showHandle?: boolean; reservedWidth?: number; minMainWidth?: number
}) {
  const rail = useResizableRailWidth({ storageKey, ...sizes })
  const { containerRef, dragging, reservedWidth } = rail
  return (
    <div ref={containerRef} data-dragging={dragging} data-reserved={reservedWidth}>
      {showHandle && <RailResizeHandle rail={rail} side={side} />}
    </div>
  )
}

function resizeHandle() {
  return screen.getByRole("separator", { name: "调整 AI 侧栏宽度" })
}

function dragHandle(handle = resizeHandle()) {
  Object.assign(handle, {
    setPointerCapture: vi.fn(),
    hasPointerCapture: vi.fn(() => true),
    releasePointerCapture: vi.fn(),
  })
  fireEvent.pointerDown(handle, { pointerId: 1, clientX: 400, button: 0 })
  expect(handle.setPointerCapture).toHaveBeenCalledWith(1)
  return handle
}

afterEach(() => {
  cleanup()
  window.localStorage.removeItem(storageKey)
  document.body.style.userSelect = ""
  document.body.style.cursor = ""
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("RailResizeHandle", () => {
  it("keeps 380px for the question as the three-column workspace shrinks and expands", () => {
    let measure!: () => void
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { measure = callback }
      observe() {}
      disconnect() {}
    })
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1185)
    localStorage.setItem(storageKey, "610")
    render(<Fixture reservedWidth={280} minMainWidth={380} />)
    const handle = resizeHandle()
    for (const [viewport, reserved, limit] of [
      [1440, 280, 497], [1215, 280, 300], [1200, 0, 519], [1024, 0, 389], [1440, 280, 497],
    ]) {
      const workspace = viewport - 254 - 1
      width.mockReturnValue(workspace)
      act(() => measure())
      expect(handle.parentElement).toHaveAttribute("data-reserved", String(reserved))
      expect(handle).toHaveAttribute("aria-valuemax", String(limit))
      expect(handle).toHaveAttribute("aria-valuenow", String(limit))
      expect(workspace - reserved - limit).toBeGreaterThanOrEqual(380)
    }
    expect(localStorage.getItem(storageKey)).toBe("610")
  })

  it("reduces even the rail minimum if the two panes cannot fit", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(650)
    render(<Fixture minMainWidth={380} />)
    const handle = resizeHandle()
    fireEvent.keyDown(handle, { key: "ArrowLeft" })
    for (const attr of ["aria-valuemin", "aria-valuemax", "aria-valuenow"]) {
      expect(handle).toHaveAttribute(attr, "270")
    }
    expect(handle.firstElementChild).toHaveClass("group-focus-visible:bg-sea")
  })

  it("only lets the owning handle restore body styles across concurrent drags and unmounts", () => {
    document.body.style.cursor = "crosshair"
    document.body.style.userSelect = "text"
    const first = render(<StrictMode><Fixture /></StrictMode>)
    const second = render(<StrictMode><Fixture side="left" /></StrictMode>)
    const [owner, other] = screen.getAllByRole("separator")
    dragHandle(owner)
    Object.assign(other, { setPointerCapture: vi.fn() })
    fireEvent.pointerDown(other, { pointerId: 2, button: 0 })
    expect(other.setPointerCapture).not.toHaveBeenCalled()
    fireEvent.pointerUp(other, { pointerId: 2 })
    expect(document.body.style.cursor).toBe("col-resize")
    expect(document.body.style.userSelect).toBe("none")
    first.unmount()
    expect(document.body.style.cursor).toBe("crosshair")
    expect(document.body.style.userSelect).toBe("text")
    dragHandle(other)
    second.unmount()
    expect(document.body.style.cursor).toBe("crosshair")
    expect(document.body.style.userSelect).toBe("text")
  })

  it.each([
    ["right", "ArrowLeft", "ArrowRight"],
    ["left", "ArrowRight", "ArrowLeft"],
  ] as const)("resizes the %s rail in the arrow direction and resets with Home or End", (side, grow, shrink) => {
    render(<Fixture side={side} />)
    const handle = resizeHandle()
    expect(handle).toHaveAttribute("aria-orientation", "vertical")
    expect(handle).toHaveAttribute("tabindex", "0")
    expect(handle).toHaveAttribute("aria-valuenow", "368")
    fireEvent.keyDown(handle, { key: grow })
    fireEvent.keyDown(handle, { key: grow })
    expect(handle).toHaveAttribute("aria-valuenow", "416")
    fireEvent.keyDown(handle, { key: shrink })
    expect(handle).toHaveAttribute("aria-valuenow", "392")
    fireEvent.keyDown(handle, { key: "Home" })
    expect(handle).toHaveAttribute("aria-valuenow", "368")
    fireEvent.keyDown(handle, { key: shrink })
    fireEvent.keyDown(handle, { key: "End" })
    expect(handle).toHaveAttribute("aria-valuenow", "368")
  })

  it.each([
    ["right", 340],
    ["left", 460],
  ] as const)("grows the %s rail when dragged toward the main pane", (side, clientX) => {
    document.body.style.userSelect = "text"
    document.body.style.cursor = "default"
    render(<Fixture side={side} />)
    const handle = dragHandle()
    expect(document.body.style.userSelect).toBe("none")
    expect(document.body.style.cursor).toBe("col-resize")
    expect(handle.parentElement).toHaveAttribute("data-dragging", "true")
    fireEvent.pointerMove(handle, { pointerId: 1, clientX })
    expect(handle).toHaveAttribute("aria-valuenow", "428")
    fireEvent.pointerUp(handle, { pointerId: 1 })
    expect(handle.releasePointerCapture).toHaveBeenCalledWith(1)
    expect(document.body.style.userSelect).toBe("text")
    expect(document.body.style.cursor).toBe("default")
    expect(handle.parentElement).toHaveAttribute("data-dragging", "false")
    expect(window.localStorage.getItem(storageKey)).toBe("428")
  })

  it("clamps to the container ratio and the minimum, then resets on double click", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(801)
    render(<Fixture />)
    const handle = dragHandle()
    expect(handle).toHaveAttribute("aria-valuemax", "440")
    expect(handle).toHaveAttribute("aria-valuemin", "300")
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 200 })
    expect(handle).toHaveAttribute("aria-valuenow", "440")
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 600 })
    expect(handle).toHaveAttribute("aria-valuenow", "300")
    fireEvent.pointerCancel(handle, { pointerId: 1 })
    expect(document.body.style.userSelect).toBe("")
    fireEvent.doubleClick(handle)
    expect(handle).toHaveAttribute("aria-valuenow", "368")
  })

  it("restores body styles if the rail closes during drag", () => {
    const { rerender } = render(<Fixture />)
    dragHandle()
    rerender(<Fixture showHandle={false} />)
    expect(document.body.style.cursor).toBe("")
    expect(document.body.style.userSelect).toBe("")
  })

  it("persists width across mounts and keeps the saved width when the container shrinks", () => {
    const first = render(<Fixture />)
    fireEvent.keyDown(resizeHandle(), { key: "ArrowLeft" })
    first.unmount()
    expect(window.localStorage.getItem(storageKey)).toBe("392")

    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(700)
    const narrow = render(<Fixture />)
    expect(resizeHandle()).toHaveAttribute("aria-valuenow", "385")
    expect(window.localStorage.getItem(storageKey)).toBe("392")
    narrow.unmount()

    width.mockReturnValue(1000)
    render(<Fixture />)
    expect(resizeHandle()).toHaveAttribute("aria-valuenow", "392")
  })

  it("keeps resizing available when localStorage throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("Storage blocked") })
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Storage blocked") })
    render(<Fixture />)
    fireEvent.keyDown(resizeHandle(), { key: "ArrowLeft" })
    expect(resizeHandle()).toHaveAttribute("aria-valuenow", "392")
  })
})
