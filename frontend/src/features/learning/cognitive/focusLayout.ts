import type { Edge } from "./types"

// Adapted from zhishi-web's cockpitMapModel. Geometry is independent of mastery.
type FocusLayoutInput = {
  /** 每个阶段里要画出来的节点 id，列内顺序即 buildCockpitStages 给出的顺序。 */
  columns: string[][]
  edges: Edge[]
  /** 焦点节点（通常是当前选中节点），会被放在纵向中线上。 */
  focusId: string | null
  /** 节点圆心允许的纵向范围。 */
  lo: number
  hi: number
  /** 同一列相邻节点的理想纵向间距。 */
  slot: number
}

/**
 * 以焦点节点为中心的纵向布局：阶段（列）由先修深度决定，
 * 列内纵向位置由与已摆放邻居（前置在左、后续在右）的平均位置决定，
 * 因此焦点的前置、后续会围绕焦点向上下两侧对称展开，而不是整体贴底或贴顶。
 */
export function layoutFocusTree({
  columns,
  edges,
  focusId,
  lo,
  hi,
  slot,
}: FocusLayoutInput): Map<string, number> {
  const y = new Map<string, number>()
  const columnOf = new Map<string, number>()
  columns.forEach((ids, column) => ids.forEach((id) => columnOf.set(id, column)))
  const focus =
    focusId && columnOf.has(focusId) ? focusId : (columns.find((ids) => ids.length > 0)?.[0] ?? null)
  if (!focus) return y

  const low = Math.min(lo, hi)
  const high = Math.max(lo, hi)
  const center = (low + high) / 2
  const predecessors = new Map<string, string[]>()
  const successors = new Map<string, string[]>()
  edges.forEach((edge) => {
    if (!columnOf.has(edge.source) || !columnOf.has(edge.target) || edge.source === edge.target) return
    predecessors.set(edge.target, [...(predecessors.get(edge.target) ?? []), edge.source])
    successors.set(edge.source, [...(successors.get(edge.source) ?? []), edge.target])
  })

  const slotFor = (count: number) => (count > 1 ? Math.min(slot, (high - low) / (count - 1)) : slot)
  const mean = (ids: string[]) => {
    const values = ids.map((id) => y.get(id)).filter((value): value is number => value != null)
    return values.length === 0 ? null : values.reduce((total, value) => total + value, 0) / values.length
  }
  const shiftInto = (values: number[]) => {
    if (values.length === 0) return values
    let shift = 0
    if (values[values.length - 1] > high) shift = high - values[values.length - 1]
    if (values[0] + shift < low) shift = low - values[0]
    return values.map((value) => value + shift)
  }

  /** 保序、保最小间距，并尽量贴近各自目标位置的一维摆放（等距约束下的保序回归）。 */
  const placeColumn = (ids: string[], targetOf: (id: string) => number) => {
    const entries = ids
      .map((id, index) => ({ id, index, target: targetOf(id) }))
      .sort((left, right) => left.target - right.target || left.index - right.index)
    const gap = slotFor(entries.length)
    const blocks: Array<{ sum: number; count: number }> = []
    entries.forEach((entry, index) => {
      blocks.push({ sum: entry.target - index * gap, count: 1 })
      while (blocks.length > 1) {
        const last = blocks[blocks.length - 1]
        const previous = blocks[blocks.length - 2]
        if (previous.sum / previous.count <= last.sum / last.count) break
        blocks.splice(blocks.length - 2, 2, {
          sum: previous.sum + last.sum,
          count: previous.count + last.count,
        })
      }
    })
    const values: number[] = []
    blocks.forEach((block) => {
      for (let i = 0; i < block.count; i += 1) values.push(block.sum / block.count + values.length * gap)
    })
    shiftInto(values).forEach((value, index) => y.set(entries[index].id, value))
  }

  // 焦点所在列：把焦点放到列中间，其余节点按原顺序分到上下两侧。
  const focusColumn = columnOf.get(focus) ?? 0
  const others = columns[focusColumn].filter((id) => id !== focus)
  const ordered = [
    ...others.slice(0, Math.floor(others.length / 2)),
    focus,
    ...others.slice(Math.floor(others.length / 2)),
  ]
  const focusGap = slotFor(ordered.length)
  const focusIndex = ordered.indexOf(focus)
  const stacked = shiftInto(ordered.map((_, index) => center + (index - focusIndex) * focusGap))
  ordered.forEach((id, index) => y.set(id, stacked[index]))

  // 向右依据前置、向左依据后续逐列外推。
  for (let column = focusColumn + 1; column < columns.length; column += 1) {
    placeColumn(
      columns[column],
      (id) => mean(predecessors.get(id) ?? []) ?? mean(successors.get(id) ?? []) ?? center,
    )
  }
  for (let column = focusColumn - 1; column >= 0; column -= 1) {
    placeColumn(
      columns[column],
      (id) => mean(successors.get(id) ?? []) ?? mean(predecessors.get(id) ?? []) ?? center,
    )
  }

  // 再用两侧邻居整体平滑两轮，减少交叉；焦点列保持不动。
  for (let pass = 0; pass < 2; pass += 1) {
    const sweep = (column: number) => {
      if (column === focusColumn) return
      placeColumn(
        columns[column],
        (id) =>
          mean([...(predecessors.get(id) ?? []), ...(successors.get(id) ?? [])]) ?? y.get(id) ?? center,
      )
    }
    for (let column = focusColumn + 1; column < columns.length; column += 1) sweep(column)
    for (let column = focusColumn - 1; column >= 0; column -= 1) sweep(column)
  }
  return y
}
