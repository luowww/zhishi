import { describe, expect, it } from "vitest"

import {
  estimateCues,
  formatTime,
  normalizeCues,
  normalizePlayerExtension,
  textSegments,
} from "./types"

describe("normalizeCues", () => {
  it("丢弃非法项、按 start 升序、取整后的合法项保留", () => {
    const cues = normalizeCues([
      { start: 8.5, end: 12, text: " 第二句 " },
      { start: 5, end: 8, text: "第一句" },
      { start: "5", end: 8, text: "时间不是数字" },
      { start: 9, end: 9, text: "空区间" },
      { start: 10, end: 4, text: "end < start" },
      null,
      "不是对象",
    ])
    expect(cues).toEqual([
      { start: 5, end: 8, text: "第一句" },
      { start: 8.5, end: 12, text: "第二句" },
    ])
  })

  it("非数组 / 空值返回空数组", () => {
    expect(normalizeCues(undefined)).toEqual([])
    expect(normalizeCues({ start: 1, end: 2 })).toEqual([])
    expect(normalizeCues(null)).toEqual([])
  })

  it("负数 start 夹到 0，超长文本截断到 200 字", () => {
    const [cue] = normalizeCues([{ start: -3, end: 2, text: "x".repeat(500) }])
    expect(cue.start).toBe(0)
    expect(cue.end).toBe(2)
    expect(cue.text).toHaveLength(200)
  })
})

describe("estimateCues", () => {
  it("按文本长度切分总时长，最后一句收在 duration", () => {
    const cues = estimateCues(["a", "bb", "cccc"], 7)
    expect(cues).toHaveLength(3)
    expect(cues[0]).toMatchObject({ start: 0, end: 1, text: "a", estimated: true })
    expect(cues[1]).toMatchObject({ start: 1, end: 3, text: "bb", estimated: true })
    expect(cues[2]).toMatchObject({ start: 3, end: 7, text: "cccc", estimated: true })
  })

  it("duration 未知 / 没有文本时返回空数组", () => {
    expect(estimateCues(["a", "b"], 0)).toEqual([])
    expect(estimateCues(["a"], Number.NaN)).toEqual([])
    expect(estimateCues([], 100)).toEqual([])
    expect(estimateCues(["   "], 100)).toEqual([])
  })
})

describe("textSegments", () => {
  it("按行切分、去空/去重、限制条数", () => {
    const segments = textSegments(
      ["第一段\n第二段\n\n第二段", "第三段", 42],
      3,
    )
    expect(segments).toEqual(["第一段", "第二段", "第三段"])
    expect(textSegments(undefined)).toEqual([])
  })
})

describe("formatTime", () => {
  it("m:ss / h:mm:ss / 非法值兜底", () => {
    expect(formatTime(0)).toBe("0:00")
    expect(formatTime(65)).toBe("1:05")
    expect(formatTime(3661)).toBe("1:01:01")
    expect(formatTime(-3)).toBe("0:00")
    expect(formatTime(Number.NaN)).toBe("0:00")
  })
})

describe("normalizePlayerExtension", () => {
  it("支持扁平 {src,label,cues} 写法", () => {
    const player = normalizePlayerExtension({
      src: "/api/v1/plugins/demo/audio/a1",
      label: "听力",
      cues: [{ start: 0, end: 3, text: "第一句" }],
    })
    expect(player).toEqual({
      src: "/api/v1/plugins/demo/audio/a1",
      label: "听力",
      cues: [{ start: 0, end: 3, text: "第一句" }],
    })
  })

  it("支持嵌套 {audio:{src,label}} 写法（卷子 audio 条目形状）", () => {
    const player = normalizePlayerExtension({
      audio: { src: "/a.mp3", label: "听力 2" },
      cues: [{ start: 1, end: 2, text: "x" }],
    })
    expect(player?.src).toBe("/a.mp3")
    expect(player?.label).toBe("听力 2")
    expect(player?.cues).toHaveLength(1)
  })

  it("没有任何可用信息返回 null；有 label 无 src 时保留（交给 Player 显示空态）", () => {
    expect(normalizePlayerExtension(undefined)).toBeNull()
    expect(normalizePlayerExtension("not-an-object")).toBeNull()
    expect(normalizePlayerExtension({ foo: "bar" })).toBeNull()
    expect(normalizePlayerExtension({ label: "空听力" })).toEqual({
      label: "空听力",
      cues: [],
    })
  })
})
