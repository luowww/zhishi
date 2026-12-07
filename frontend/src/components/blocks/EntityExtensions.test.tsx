import { render, screen } from "@testing-library/react"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { EntityExtensionsView } from "./EntityExtensions"

/**
 * M1 接线测试：实体扩展槽里的 `player` 键与卷子 `paper.audio` 都走 `Player`，
 * 不是裸 `<audio controls>`。这里只验证「渲染出了播放器 + 数据接对」，播放行为
 * 由 `components/player/Player.test.tsx` 覆盖。
 */

beforeAll(() => {
  // jsdom 不实现媒体播放：play/pause 替掉，避免卸载时 stderr 噪音
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve())
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {})
})

afterAll(() => {
  vi.restoreAllMocks()
})

describe("EntityExtensions player 扩展槽", () => {
  it("player 键渲染播放器：label / 音频地址 / 逐句时间轴", () => {
    const { container } = render(
      <EntityExtensionsView
        extensions={{
          demo: {
            player: {
              src: "/api/v1/plugins/demo/audio/a1",
              label: "听力 A",
              cues: [
                { start: 0, end: 3, text: "第一句" },
                { start: 3.5, end: 7, text: "第二句" },
              ],
            },
          },
        }}
      />,
    )

    expect(screen.getByTestId("audio-player")).toBeInTheDocument()
    expect(screen.getByText("听力 A")).toBeInTheDocument()
    expect(screen.getByText("第一句")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "播放" })).toBeInTheDocument()
    const audio = container.querySelector("audio")
    expect(audio).toHaveAttribute("src", "/api/v1/plugins/demo/audio/a1")
  })

  it("player 没有任何可用数据时整块跳过，不白屏", () => {
    const { container } = render(<EntityExtensionsView extensions={{ demo: { player: {} } }} />)
    expect(screen.queryByTestId("audio-player")).toBeNull()
    expect(container.textContent).toBe("")
  })

  it("player 有 label 没有 src 时显示空态卡片，不白屏", () => {
    render(<EntityExtensionsView extensions={{ demo: { player: { label: "空听力" } } }} />)
    expect(screen.getByTestId("audio-player-empty")).toBeInTheDocument()
    expect(screen.getByText("没有可播放的音频")).toBeInTheDocument()
  })
})

describe("卷子页 PaperView 听力接线", () => {
  it("paper.audio 走 Player（不是裸 audio controls），卷面正文照常渲染", () => {
    const { container } = render(
      <EntityExtensionsView
        extensions={{
          english: {
            paper: {
              paper_id: "p1",
              title: "英语卷子",
              audio: [
                { id: "a1", label: "听力", src: "/api/v1/plugins/english/papers/p1/audio/a1" },
              ],
              pages: [{ number: 1, title: "第 1 页", text: "第一卷面内容\n第二行" }],
              questions: [],
              stats: { page_count: 1, question_count: 0, audio_count: 1 },
            },
          },
        }}
      />,
    )

    expect(screen.getByText(/听力 1 段/)).toBeInTheDocument()
    // 卷子页里出现的是 Player（有暂停/播放按钮与 AB 控件），不是浏览器原生 controls
    expect(screen.getByTestId("audio-player")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "播放" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "A 点" })).toBeInTheDocument()
    expect(screen.getByText(/第一卷面内容/)).toBeInTheDocument()
    const audio = container.querySelector("audio")
    expect(audio).toHaveAttribute("src", "/api/v1/plugins/english/papers/p1/audio/a1")
    // 原生 controls 属性不应出现（我们用自己的播放器 UI）
    expect(audio).not.toHaveAttribute("controls")
  })

  it("卷子没有音频时不出播放器，卷面照常显示（空态不白屏）", () => {
    render(
      <EntityExtensionsView
        extensions={{
          english: {
            paper: {
              paper_id: "p2",
              title: "无听力卷子",
              audio: [],
              pages: [{ number: 1, title: "第 1 页", text: "只有卷面" }],
              questions: [],
            },
          },
        }}
      />,
    )
    expect(screen.queryByTestId("audio-player")).toBeNull()
    expect(screen.getByText(/只有卷面/)).toBeInTheDocument()
  })
})
