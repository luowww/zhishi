import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { MockInstance } from "vitest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { Player } from "./Player"

/**
 * jsdom 不实现媒体播放：play()/pause() 在整个测试文件里替掉（play 返回 Promise，
 * 因为组件按「老 WebView 可能返回 undefined」两种情况都做了兜底）；
 * currentTime 是 jsdom 的实例属性，可以直接赋值模拟播放位置。
 *
 * spy 用 beforeAll 建、文件结束才 restore：testing-library 的自动 cleanup 在
 * afterEach 里卸载组件，若先 restore 再卸载，cleanup 里的 pause() 会打到 jsdom
 * 的 not-implemented 上刷屏。
 */
let playSpy: MockInstance<HTMLMediaElement["play"]>
let pauseSpy: MockInstance<HTMLMediaElement["pause"]>

beforeAll(() => {
  playSpy = vi
    .spyOn(HTMLMediaElement.prototype, "play")
    .mockImplementation(() => Promise.resolve()) as unknown as MockInstance<HTMLMediaElement["play"]>
  pauseSpy = vi
    .spyOn(HTMLMediaElement.prototype, "pause")
    .mockImplementation(() => {}) as unknown as MockInstance<HTMLMediaElement["pause"]>
})

beforeEach(() => {
  playSpy.mockReset()
  playSpy.mockImplementation(() => Promise.resolve())
  pauseSpy.mockClear()
})

afterAll(() => {
  vi.restoreAllMocks()
})

function audioOf(container: HTMLElement): HTMLAudioElement {
  const audio = container.querySelector("audio")
  if (!audio) throw new Error("没有渲染 <audio> 元素")
  return audio as HTMLAudioElement
}

describe("Player 空态", () => {
  it("没有音频地址时显示空态卡片，不渲染 <audio>、不白屏", () => {
    const { container } = render(<Player label="听力 1" />)
    expect(screen.getByText("没有可播放的音频")).toBeInTheDocument()
    expect(screen.getByTestId("audio-player-empty")).toBeInTheDocument()
    expect(screen.getByText(/听力 1/)).toBeInTheDocument()
    expect(container.querySelector("audio")).toBeNull()
    expect(container.querySelector("textarea")).toBeNull()
  })

  it("有音频地址但 cues 为空时显示「没有逐句时间」提示而不是报错", () => {
    render(<Player src="/audio/a.mp3" cues={[]} />)
    expect(screen.queryByText("没有可播放的音频")).toBeNull()
    expect(screen.getByText(/还没有逐句时间/)).toBeInTheDocument()
  })
})

describe("Player 播放 / 暂停", () => {
  it("点播放调用 audio.play()，再点暂停调用 pause()", async () => {
    const { container } = render(<Player src="/audio/a.mp3" label="听力" />)
    const audio = audioOf(container)

    fireEvent.click(screen.getByRole("button", { name: "播放" }))
    await waitFor(() => expect(playSpy).toHaveBeenCalledTimes(1))
    expect(await screen.findByRole("button", { name: "暂停" })).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "暂停" }))
    expect(pauseSpy).toHaveBeenCalled()
    expect(audio).not.toBeNull()
    expect(screen.getByRole("button", { name: "播放" })).toBeInTheDocument()
  })

  it("播放失败（Promise reject）时展示错误，不抛到页面", async () => {
    playSpy.mockImplementation(() => Promise.reject(new Error("NotAllowedError")))
    render(<Player src="/audio/a.mp3" />)
    fireEvent.click(screen.getByRole("button", { name: "播放" }))
    expect(await screen.findByText(/播放失败/)).toBeInTheDocument()
    expect(await screen.findByRole("button", { name: "播放" })).toBeInTheDocument()
  })

  it("卸载时停掉播放（pause 被调用）", async () => {
    const { unmount } = render(<Player src="/audio/a.mp3" />)
    fireEvent.click(screen.getByRole("button", { name: "播放" }))
    await screen.findByRole("button", { name: "暂停" })
    pauseSpy.mockClear()
    unmount()
    expect(pauseSpy).toHaveBeenCalled()
  })

  it("切换倍速设置 playbackRate，默认 1×", async () => {
    const { container } = render(<Player src="/audio/a.mp3" />)
    const audio = audioOf(container)
    expect(audio.playbackRate).toBe(1)

    fireEvent.click(screen.getByRole("button", { name: /1.5×/ }))
    expect(audio.playbackRate).toBe(1.5)
    expect(screen.getByRole("button", { name: /1\.5×/ })).toHaveAttribute("aria-pressed", "true")
  })
})

describe("Player 逐句跳转", () => {
  it("点某一 cue 跳到它的起点（不改变播放状态）", () => {
    const { container } = render(
      <Player
        src="/audio/a.mp3"
        cues={[
          { start: 5, end: 8, text: "第一句" },
          { start: 8.5, end: 12, text: "第二句" },
        ]}
      />,
    )
    const audio = audioOf(container)

    fireEvent.click(screen.getByText("第二句"))
    expect(audio.currentTime).toBe(8.5)
    // 还在暂停态：精听跳句不会自己开声
    expect(playSpy).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "播放" })).toBeInTheDocument()
  })

  it("非法 cue 被丢弃，只渲染合法句", () => {
    render(
      <Player
        src="/audio/a.mp3"
        cues={[
          { start: 5, end: 8, text: "合法句" },
          { start: "x", end: 8, text: "脏数据" },
          { start: 9, end: 9, text: "空区间" },
          { start: 10, end: 12, text: "合法句 2" },
        ]}
      />,
    )
    expect(screen.getByText("合法句")).toBeInTheDocument()
    expect(screen.getByText("合法句 2")).toBeInTheDocument()
    expect(screen.queryByText("脏数据")).toBeNull()
    expect(screen.queryByText("空区间")).toBeNull()
  })
})

describe("Player AB 循环", () => {
  it("设 A/B 点后在 timeupdate 越过 B 时回到 A", () => {
    const { container } = render(<Player src="/audio/a.mp3" />)
    const audio = audioOf(container)

    // A 点 = 1s
    audio.currentTime = 1
    fireEvent.timeUpdate(audio)
    fireEvent.click(screen.getByRole("button", { name: "A 点" }))
    expect(screen.getByText(/A 0:01/)).toBeInTheDocument()

    // B 点 = 3s（必须先播放头越过 A 点）
    audio.currentTime = 3
    fireEvent.timeUpdate(audio)
    const markB = screen.getByRole("button", { name: "B 点" })
    expect(markB).toBeEnabled()
    fireEvent.click(markB)
    expect(screen.getByText(/AB 循环 0:01 – 0:03/)).toBeInTheDocument()

    // 越过 B 点：回到 A（不依赖 rAF，timeupdate 兜住后台节流）
    audio.currentTime = 3.4
    fireEvent.timeUpdate(audio)
    expect(audio.currentTime).toBe(1)

    // 清除后不再回绕
    fireEvent.click(screen.getByRole("button", { name: "清除 AB" }))
    expect(audio.currentTime).toBe(1)
    audio.currentTime = 3.4
    fireEvent.timeUpdate(audio)
    expect(audio.currentTime).toBe(3.4)
  })

  it("B 点不能设在 A 点之前（按钮禁用）", () => {
    const { container } = render(<Player src="/audio/a.mp3" />)
    const audio = audioOf(container)
    audio.currentTime = 4
    fireEvent.timeUpdate(audio)
    fireEvent.click(screen.getByRole("button", { name: "A 点" }))
    expect(screen.getByRole("button", { name: "B 点" })).toBeDisabled()
  })
})

describe("Player 进度与空态容错", () => {
  it("拖动进度条 seek 到对应时间", () => {
    const { container } = render(<Player src="/audio/a.mp3" />)
    const audio = audioOf(container)
    // 模拟 metadata 已加载：jsdom 的 duration 默认 NaN，播放器把 0 当未知
    Object.defineProperty(audio, "duration", { configurable: true, value: 120 })
    fireEvent.loadedMetadata(audio)

    fireEvent.change(screen.getByLabelText("播放进度"), { target: { value: "42.5" } })
    expect(audio.currentTime).toBe(42.5)
  })

  it("音频加载失败时显示错误提示，播放器结构照常", () => {
    const { container } = render(<Player src="/audio/a.mp3" />)
    const audio = audioOf(container)
    fireEvent.error(audio)
    expect(screen.getByText(/音频加载失败/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "播放" })).toBeInTheDocument()
  })
})
