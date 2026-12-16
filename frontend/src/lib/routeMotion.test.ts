import { fireEvent, render, screen } from "@testing-library/react"
import { createElement, StrictMode } from "react"
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom"
import { describe, expect, it } from "vitest"
import { classifyRouteTransition, RouteMotionProvider, useRouteTransitionKind } from "./routeMotion"

describe("classifyRouteTransition", () => {
  it.each([
    [null, "/library", "none"],
    ["/library", "/library", "none"],
    ["/", "/library", "tab"],
    ["/library/book-a", "/library/book-b", "tab"],
    ["/library", "/library/book-a", "push"],
    ["/plugins", "/plugins/market", "push"],
    ["/", "/tasks", "push"],
    ["/", "/calendar", "push"],
    ["/calendar", "/", "pop"],
    ["/quiz/group/g1", "/quiz/doc/d1", "push"],
    ["/quiz/doc/d1", "/quiz/group/g1", "pop"],
    ["/quiz/doc/d1", "/quiz/doc/d1/questions", "push"],
    ["/quiz/doc/d1/questions", "/quiz/doc/d1", "pop"],
    ["/companion/doc/d1", "/quiz/doc/d1", "push"],
    ["/quiz/doc/d1", "/companion/doc/d1", "pop"],
    ["/companion/doc/d1", "/quiz/question/q1", "push"],
    ["/companion/doc/d1", "/quiz/session/s1", "push"],
    ["/companion/doc/d1", "/notes/n1", "push"],
    ["/exam-papers", "/exam-papers/e1", "push"],
    ["/study", "/study/graph", "push"],
    ["/study/workspace/w1", "/study/practice", "push"],
    ["/notes/n1", "/analytics/report", "tab"],
    ["/library", "/practice", "tab"],
    ["/", "/tina", "modal"],
    ["/library?focus=search", "/library?view=list", "none"],
    ["/companion/doc/book", "/library", "pop"],
    ["/practice", "/quiz/session", "push"],
    ["/library/book-a", "/tina", "modal"],
    ["/login", "/", "modal"],
    ["/setup", "/register", "modal"],
    ["/onboarding", "/library/book-a", "push"],
  ] as const)("%s → %s uses %s", (prev, next, kind) => {
    expect(classifyRouteTransition(prev, next)).toBe(kind)
  })
})

it("retains route direction through page remounts and ignores query changes", () => {
  function Page() {
    const kind = useRouteTransitionKind()
    return createElement("output", { "aria-label": "路线动效" }, kind)
  }

  function Navigation() {
    const { pathname } = useLocation()
    const navigate = useNavigate()
    return createElement("div", null,
      createElement("button", { onClick: () => navigate("/library/book-a") }, "查看资料"),
      createElement("button", { onClick: () => navigate("?page=2") }, "翻页"),
      createElement("button", { onClick: () => navigate("/library") }, "返回资料"),
      createElement(Page, { key: pathname }),
    )
  }

  render(createElement(StrictMode, null,
    createElement(MemoryRouter, { initialEntries: ["/library"], future: { v7_relativeSplatPath: true } },
      createElement(RouteMotionProvider, { children: createElement(Navigation) }),
    ),
  ))

  const output = () => screen.getByLabelText("路线动效")
  expect(output()).toHaveTextContent("none")
  fireEvent.click(screen.getByRole("button", { name: "查看资料" }))
  expect(output()).toHaveTextContent("push")
  const pushedPage = output()
  fireEvent.click(screen.getByRole("button", { name: "翻页" }))
  expect(output()).toBe(pushedPage)
  expect(output()).toHaveTextContent("push")
  fireEvent.click(screen.getByRole("button", { name: "返回资料" }))
  expect(output()).toHaveTextContent("pop")
})
