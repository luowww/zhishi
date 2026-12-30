import { describe, expect, it } from "vitest"

import {
  SNOOZE_STORAGE_KEY,
  cleanReleases,
  fallbackUpdateText,
  formatUpdateSize,
  isUpdateSnoozed,
  readUpdateSnooze,
  resolveUpdateNotes,
  writeUpdateSnooze,
} from "./updateNotes"

describe("resolveUpdateNotes", () => {
  it("有结构化 highlights 时优先使用，丢弃非法项并把未知类型降级为 note", () => {
    const resolved = resolveUpdateNotes({
      updateType: "frontend",
      latestVersion: "0.6.0",
      notes: "旧版纯文本",
      highlights: [
        { type: "new", text: " 拍照搜题支持手写公式识别 " },
        { type: "fix", text: "修复部分电脑上启动失败的问题" },
        { type: "unknown" as never, text: "普通说明" },
        { type: "improve", text: "   " },
        null as unknown as { type: "new"; text: string },
      ],
    })
    expect(resolved.source).toBe("highlights")
    expect(resolved.highlights).toEqual([
      { type: "new", text: "拍照搜题支持手写公式识别" },
      { type: "fix", text: "修复部分电脑上启动失败的问题" },
      { type: "note", text: "普通说明" },
    ])
  })

  it("没有 highlights 时把 notes 按行拆成要点", () => {
    const resolved = resolveUpdateNotes({
      updateType: "frontend",
      notes: "修复若干问题\n\n优化启动速度",
    })
    expect(resolved.source).toBe("notes")
    expect(resolved.lines).toEqual(["修复若干问题", "优化启动速度"])
  })

  it("什么都没给时按更新类型返回内置通用文案", () => {
    expect(resolveUpdateNotes({ updateType: "installer", latestVersion: "0.6.0" }).source).toBe(
      "fallback",
    )
    expect(fallbackUpdateText("installer", "0.6.0")).toContain("保留你的题库、笔记与登录状态")
    expect(fallbackUpdateText("frontend", "0.6.0")).toContain("界面与功能改进")
    expect(fallbackUpdateText("runtime")).toContain("服务与稳定性改进")
    expect(fallbackUpdateText("apk")).toContain("问题修复与体验优化")
    expect(resolveUpdateNotes(null).fallback.length).toBeGreaterThan(0)
  })
})

describe("cleanReleases", () => {
  it("过滤非法条目并规整版本号", () => {
    const releases = cleanReleases([
      {
        version: "v0.6.0",
        date: "2026-12-30",
        highlights: [{ type: "new", text: "新功能" }],
      },
      { version: "", highlights: [] },
      "bad",
    ])
    expect(releases).toEqual([
      { version: "0.6.0", date: "2026-12-30", highlights: [{ type: "new", text: "新功能" }] },
    ])
  })
})

describe("formatUpdateSize", () => {
  it("按大小选择小数或整数 MB", () => {
    expect(formatUpdateSize(0)).toBe("")
    expect(formatUpdateSize(12.4 * 1024 * 1024)).toBe("12.4 MB")
    expect(formatUpdateSize(231 * 1024 * 1024)).toBe("231 MB")
  })
})

describe("更新提醒静默", () => {
  it("写入后同一版本在 24 小时内被静默，其他版本不受影响，过期后失效", () => {
    const now = 1_700_000_000_000
    const snooze = writeUpdateSnooze("0.6.0", now)
    expect(snooze).toEqual({ version: "0.6.0", until: now + 24 * 60 * 60 * 1000 })
    expect(readUpdateSnooze()).toEqual(snooze)
    expect(isUpdateSnoozed("0.6.0", now + 1000)).toBe(true)
    expect(isUpdateSnoozed("0.6.1", now + 1000)).toBe(false)
    expect(isUpdateSnoozed("0.6.0", now + 24 * 60 * 60 * 1000 + 1)).toBe(false)
    expect(localStorage.getItem(SNOOZE_STORAGE_KEY)).toContain("0.6.0")
  })

  it("存储内容损坏时安全返回 null", () => {
    localStorage.setItem(SNOOZE_STORAGE_KEY, "{bad")
    expect(readUpdateSnooze()).toBeNull()
    expect(isUpdateSnoozed("0.6.0")).toBe(false)
    expect(writeUpdateSnooze("")).toBeNull()
  })
})
