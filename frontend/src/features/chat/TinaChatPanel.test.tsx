import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import type { TinaPanelHandle } from "@/features/chat/TinaPanel"

const captured = vi.hoisted(() => ({
  props: null as Record<string, unknown> | null,
  sendMessage: null as ReturnType<typeof vi.fn> | null,
}))

// 只 mock 掉聊天本体（TinaPanel 很大）；TinaChatPanel 的职责是转 props + 暴露 send
vi.mock("@/features/chat/TinaPanel", () => ({
  TinaPanel: (props: Record<string, unknown> & { ref?: { current: TinaPanelHandle | null } }) => {
    const sendMessage = vi.fn()
    captured.props = props
    captured.sendMessage = sendMessage
    if (props.ref) {
      props.ref.current = {
        sendMessage,
        isStreaming: () => false,
        hideHistoryFromNow: () => {},
      }
    }
    return null
  },
}))

import { TinaChatPanel, type TinaChatPanelHandle } from "./TinaChatPanel"

const BASE_CONTEXT = {
  plugin_id: "page-demo",
  page: "split",
  context: { word: "apple" },
}

describe("TinaChatPanel", () => {
  it("把 compact / pluginContext / initialMessage 透传给 TinaPanel", () => {
    render(
      <TinaChatPanel
        compact
        title="Tina"
        placeholder="问 Tina 关于这个词"
        pluginContext={BASE_CONTEXT}
        initialMessage="帮我看看 apple"
      />,
    )

    expect(screen.getByText("Tina")).toBeInTheDocument()
    const props = captured.props!
    expect(props.showHistory).toBe(false)
    expect(props.maxContentWidth).toBe(640)
    // P1-3：initialMessage 只预填输入框（draftPrompt），绝不当作 initialPrompt 自动发送
    expect(props.draftPrompt).toBe("帮我看看 apple")
    expect(props.initialPrompt).toBeUndefined()
    expect(props.composerPlaceholder).toBe("问 Tina 关于这个词")
    expect(props.pluginContext).toEqual(BASE_CONTEXT)
  })

  it("命令式 send：把本次 context 合并进 plugin_context 交给 Tina 发送", () => {
    const panelRef: { current: TinaChatPanelHandle | null } = { current: null }
    render(
      <TinaChatPanel
        ref={panelRef}
        compact
        pluginContext={BASE_CONTEXT}
      />,
    )

    panelRef.current?.send("看看这个词", { word: "pear", source: "page-demo" })

    expect(captured.sendMessage).toHaveBeenCalledWith("看看这个词", {
      pluginContext: {
        plugin_id: "page-demo",
        page: "split",
        // 本次动作的同名键覆盖面板级
        context: { word: "pear", source: "page-demo" },
      },
    })
  })

  it("空文本不发送", () => {
    const panelRef: { current: TinaChatPanelHandle | null } = { current: null }
    render(<TinaChatPanel ref={panelRef} pluginContext={BASE_CONTEXT} />)

    panelRef.current?.send("   ")
    expect(captured.sendMessage).not.toHaveBeenCalled()
  })
})
