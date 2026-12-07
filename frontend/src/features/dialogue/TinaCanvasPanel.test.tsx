/**
 * 画布容器冒烟测试：确认 5 个模式能挂载、DocsCanvas 的 ref 真的能拿到句柄
 * （壳层执行 [[jump]] / [[highlight]] 全靠它）、资料首刷时显示骨架而不是空画布。
 *
 * 这里不 mock 画布：真组件挂载最容易暴露「壳层传参/ref 契约」对不上。
 */

import { createRef } from "react"
import type { ComponentProps } from "react"
import { render, screen } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { describe, expect, it, vi } from "vitest"

import { TinaCanvasPanel } from "./TinaCanvasPanel"
import type { DocsCanvasHandle } from "./canvas/types"

function renderPanel(props: Partial<ComponentProps<typeof TinaCanvasPanel>> = {}) {
  const docsRef = createRef<DocsCanvasHandle>()
  const view = render(
    <MemoryRouter>
      <TinaCanvasPanel
        mode={null}
        full={false}
        width={440}
        docs={[]}
        docsAreDemo={false}
        docsLoading={false}
        docsRef={docsRef}
        onModeChange={vi.fn()}
        onFullChange={vi.fn()}
        onWidthChange={vi.fn()}
        onAskTina={vi.fn()}
        onToast={vi.fn()}
        {...props}
      />
    </MemoryRouter>,
  )
  return { ...view, docsRef }
}

describe("TinaCanvasPanel", () => {
  it("收起态渲染图标栏入口", () => {
    renderPanel()
    expect(screen.getByLabelText("展开画布")).toBeInTheDocument()
    expect(screen.getByLabelText("打开资料画布")).toBeInTheDocument()
  })

  it("more 模式渲染 2-4 张入口卡片", () => {
    renderPanel({ mode: "more" })
    // 头部标题 + 四张入口卡（插件/成就/英语卷子/设置）
    expect(screen.getByRole("tablist", { name: "画布模式" })).toBeInTheDocument()
    expect(screen.getByRole("link", { name: /插件/ })).toBeInTheDocument()
    expect(screen.getByRole("link", { name: /设置/ })).toBeInTheDocument()
  })

  it("docs 模式把 imperative handle 挂到 ref 上（jumpTo/highlight 可用）", () => {
    const { docsRef } = renderPanel({ mode: "docs" })
    expect(docsRef.current).not.toBeNull()
    expect(typeof docsRef.current?.jumpTo).toBe("function")
    expect(typeof docsRef.current?.highlight).toBe("function")
  })

  it("资料首刷且列表为空时显示骨架，不渲染空画布", () => {
    renderPanel({ mode: "learn", docsLoading: true, docs: [] })
    expect(screen.getByRole("status", { name: "画布加载中" })).toBeInTheDocument()
  })
})
