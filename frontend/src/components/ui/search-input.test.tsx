import { fireEvent, render, screen } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { SearchInput } from "./search-input"

it("renders a capsule with the shared hub width and forwards search changes", () => {
  const onChange = vi.fn()
  render(<SearchInput aria-label="搜索资料" onChange={onChange} />)
  const input = screen.getByRole("searchbox", { name: "搜索资料" })
  expect(input).toHaveClass("rounded-full", "min-h-[44px]", "md:h-9")
  expect(input.parentElement).toHaveClass("w-full", "md:w-[260px]")
  fireEvent.change(input, { target: { value: "线性代数" } })
  expect(onChange).toHaveBeenCalledOnce()
})
