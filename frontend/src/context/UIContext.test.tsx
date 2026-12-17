import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { UIProvider, useUI } from "./UIContext"

function SideControl() {
  const { aiRailSide, toggleAiRailSide } = useUI()
  return <button onClick={toggleAiRailSide}>{aiRailSide}</button>
}

describe("AI rail preference", () => {
  it("defaults to the right and remembers a switch across remounts", () => {
    localStorage.removeItem("zhujian.aiRailSide")
    const first = render(<UIProvider><SideControl /></UIProvider>)
    fireEvent.click(screen.getByRole("button", { name: "right" }))
    expect(screen.getByRole("button", { name: "left" })).toBeInTheDocument()
    first.unmount()
    render(<UIProvider><SideControl /></UIProvider>)
    expect(screen.getByRole("button", { name: "left" })).toBeInTheDocument()
    localStorage.removeItem("zhujian.aiRailSide")
  })
})
