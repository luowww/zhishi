import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { formatLearnerDate } from "./formatLearnerDate"

describe("formatLearnerDate", () => {
  const now = new Date("2026-12-16T08:00:00+08:00")

  beforeAll(() => vi.stubEnv("TZ", "Asia/Shanghai"))
  afterAll(() => vi.unstubAllEnvs())

  it.each([
    ["2026-12-16T08:00:00+08:00", "今天 08:00"],
    ["2026-12-15T14:30:00+08:00", "昨天 14:30"],
    ["2026-12-15T18:30:00Z", "今天 02:30"],
    ["2026-12-10T14:30:00", "12月10日"],
    ["2025-12-16T08:00:00", "2025年12月16日"],
    ["2026-12-16", "今天"],
    ["  12月16日  ", "12月16日"],
    ["2 小时前", "2 小时前"],
    ["2026-02-30T08:00:00+08:00", "—"],
    ["2026-12-16T08:00:00+08:bad", "—"],
    ["invalid", "—"],
    ["", "—"],
    [undefined, "—"],
  ])("formats %s as %s", (input, expected) => {
    expect(formatLearnerDate(input, now)).toBe(expected)
  })

  it.each(["2026-12-15 18:30:00", "2026-12-15T18:30:00", "2026-12-15T18:30", "2026-12-15T18:30:00.123"])("formats %s as UTC across local midnight", (input) => {
    expect(formatLearnerDate(input, now)).toBe("今天 02:30")
  })

  it("recognizes yesterday across New Year", () => {
    expect(formatLearnerDate("2026-12-31T23:45:00+08:00", new Date("2027-01-01T00:15:00+08:00"))).toBe("昨天 23:45")
  })
})
