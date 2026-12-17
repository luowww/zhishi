export interface PointsSnapshot {
  balance?: number | null
  available?: number | null
  frozen_amount?: number | null
  display_balance?: number | null
  currency?: string
  recent_7d_daily_avg_spend?: number
  as_of?: string
}

export interface NormalizedPointsDisplay {
  /** 服务端展示总余额（display_balance = available + active_frozen）；缺失时不回退账面 balance 或 available */
  total: number | null
  available: number | null
  frozen: number | null
  hasAnyMetric: boolean
}

function finiteRounded(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null
}

export function normalizePointsDisplay(data: PointsSnapshot | null | undefined): NormalizedPointsDisplay {
  if (!data) {
    return { total: null, available: null, frozen: null, hasAnyMetric: false }
  }
  const total = finiteRounded(data.display_balance)
  const available = finiteRounded(data.available)
  const rawFrozen = finiteRounded(data.frozen_amount)
  const frozen = rawFrozen !== null && rawFrozen > 0 ? rawFrozen : null
  return {
    total,
    available,
    frozen,
    hasAnyMetric: total !== null || available !== null || frozen !== null,
  }
}

export function formatPointsSettingsDescription(data: PointsSnapshot | null | undefined): string | null {
  const { total, available, frozen, hasAnyMetric } = normalizePointsDisplay(data)
  if (!hasAnyMetric) return null
  const breakdown: string[] = []
  if (available !== null) {
    breakdown.push(`可用 ${available.toLocaleString("zh-CN")}`)
  }
  if (frozen !== null) {
    breakdown.push(`处理中冻结 ${frozen.toLocaleString("zh-CN")}`)
  }
  const summary = total !== null ? `${total.toLocaleString("zh-CN")} 积分` : "—"
  return breakdown.length ? `${summary}（${breakdown.join(" · ")}）` : summary
}
