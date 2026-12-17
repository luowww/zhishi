import { useEffect, useRef, useState } from "react"

/** 对齐 DESIGN.md --ease-fluid：cubic-bezier(0.32, 0.72, 0, 1) */
export const MAP_EASE_CSS = "cubic-bezier(0.32, 0.72, 0, 1)"
export const MAP_DURATION_MS = 460

export type MapPoint = {
  x: number
  y: number
  r: number
}

export type MapPose = {
  left: number
  top: number
}

export type MapOverflowTarget = {
  stage: number
  hidden: number
  left: number
  top: number
}

export type StageWindow = {
  start: number
  end: number
  visibleCount: number
}

const P1X = 0.32
const P1Y = 0.72
const P2X = 0
const P2Y = 1

function sampleBezier(a: number, b: number, t: number) {
  const rest = 1 - t
  return 3 * rest * rest * t * a + 3 * rest * t * t * b + t * t * t
}

function sampleBezierDerivative(a: number, b: number, t: number) {
  const rest = 1 - t
  return 3 * rest * rest * a + 6 * rest * t * (b - a) + 3 * t * t * (1 - b)
}

export function mapEase(progress: number): number {
  const x = Math.min(1, Math.max(0, progress))
  if (x <= 0) return 0
  if (x >= 1) return 1
  let guess = x
  for (let i = 0; i < 8; i += 1) {
    const current = sampleBezier(P1X, P2X, guess)
    const derivative = sampleBezierDerivative(P1X, P2X, guess)
    if (Math.abs(derivative) < 1e-6) break
    guess = Math.min(1, Math.max(0, guess - (current - x) / derivative))
  }
  return sampleBezier(P1Y, P2Y, guess)
}

function lerp(from: number, to: number, t: number) {
  return from + (to - from) * t
}

/** 根据画布可用宽度计算完整可容纳的阶段列数，杜绝右侧截断半个节点。 */
export function computeVisibleStageCount(width: number, compact: boolean): number {
  if (width <= 0) return compact ? 2 : 4
  const padX = compact ? 12 : 20
  const minCol = compact ? 116 : 156
  const usable = Math.max(0, width - padX * 2)
  const cap = compact ? 3 : 5
  return Math.max(2, Math.min(cap, Math.floor(usable / minCol)))
}

/** 将激活阶段尽量保持在可视窗口居中位置。 */
export function buildStageWindow(total: number, activeIndex: number, maxVisible: number): StageWindow {
  if (total <= 0) return { start: 0, end: -1, visibleCount: 0 }
  const visibleCount = Math.min(total, Math.max(1, maxVisible))
  const clamped = Math.max(0, Math.min(total - 1, activeIndex))
  const half = Math.floor(visibleCount / 2)
  let start = clamped - half
  if (start < 0) start = 0
  if (start + visibleCount > total) start = Math.max(0, total - visibleCount)
  return { start, end: start + visibleCount - 1, visibleCount }
}

export type EdgePathOptions = {
  /** 跨越的阶段列数（相邻列为 1，跨过中间列时 >= 2）。 */
  columnSpan?: number
  /** 跨列拱弧方向：-1 向上绕行，1 向下绕行。 */
  arcDirection?: -1 | 1
  /** 起点与源节点圆周的间距。 */
  startPadding?: number
  /** 终点与目标节点圆周的间距（给箭头留出落点）。 */
  endPadding?: number
}

export function edgePath(source: MapPoint, target: MapPoint, options?: EdgePathOptions) {
  const x1 = source.x + source.r + (options?.startPadding ?? 3)
  const x2 = target.x - target.r - (options?.endPadding ?? 3)
  const columnSpan = options?.columnSpan ?? 1
  if (columnSpan <= 1 || x2 <= x1) {
    const mid = (x1 + x2) / 2
    return `M ${x1} ${source.y} C ${mid} ${source.y}, ${mid} ${target.y}, ${x2} ${target.y}`
  }
  const direction = options?.arcDirection ?? -1
  const span = x2 - x1
  const cp1x = Math.round((x1 + span * 0.25) * 10) / 10
  const cp2x = Math.round((x2 - span * 0.25) * 10) / 10
  const bow = Math.min(84, 36 + (columnSpan - 1) * 16) * direction
  const anchorY = direction < 0 ? Math.min(source.y, target.y) : Math.max(source.y, target.y)
  const cpy = Math.round((anchorY + bow) * 10) / 10
  return `M ${x1} ${source.y} C ${cp1x} ${cpy}, ${cp2x} ${cpy}, ${x2} ${target.y}`
}

export function nodePose(point: MapPoint, nodeWidth: number): MapPose {
  return { left: point.x - nodeWidth / 2, top: point.y - point.r }
}

function clonePoints(points: ReadonlyMap<string, MapPoint>) {
  return new Map([...points.entries()].map(([id, point]) => [id, { ...point }]))
}

function clonePoses(poses: ReadonlyMap<number, MapPose>) {
  return new Map([...poses.entries()].map(([id, pose]) => [id, { ...pose }]))
}

function interpolatePoints(from: ReadonlyMap<string, MapPoint>, to: ReadonlyMap<string, MapPoint>, t: number) {
  const next = new Map<string, MapPoint>()
  to.forEach((target, id) => {
    const start = from.get(id)
    if (!start) {
      next.set(id, { ...target })
      return
    }
    next.set(id, {
      x: lerp(start.x, target.x, t),
      y: lerp(start.y, target.y, t),
      r: lerp(start.r, target.r, t),
    })
  })
  return next
}

function interpolatePoses(from: ReadonlyMap<number, MapPose>, to: ReadonlyMap<number, MapPose>, t: number) {
  const next = new Map<number, MapPose>()
  to.forEach((target, id) => {
    const start = from.get(id)
    if (!start) {
      next.set(id, { ...target })
      return
    }
    next.set(id, {
      left: lerp(start.left, target.left, t),
      top: lerp(start.top, target.top, t),
    })
  })
  return next
}

function fingerprintPoints(points: ReadonlyMap<string, MapPoint>) {
  return [...points.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([id, point]) => `${id}:${point.x.toFixed(1)}:${point.y.toFixed(1)}:${point.r.toFixed(1)}`)
    .join("|")
}

function fingerprintOverflows(overflows: readonly MapOverflowTarget[]) {
  return overflows
    .map((item) => `${item.stage}:${item.hidden}:${item.left.toFixed(1)}:${item.top.toFixed(1)}`)
    .join("|")
}

function overflowPoses(overflows: readonly MapOverflowTarget[]) {
  return new Map(overflows.map((item) => [item.stage, { left: item.left, top: item.top }]))
}

function nearPoint(left: MapPoint, right: MapPoint, epsilon = 0.05) {
  return Math.abs(left.x - right.x) < epsilon && Math.abs(left.y - right.y) < epsilon && Math.abs(left.r - right.r) < epsilon
}

function nearPose(left: MapPose, right: MapPose, epsilon = 0.05) {
  return Math.abs(left.left - right.left) < epsilon && Math.abs(left.top - right.top) < epsilon
}

function atRest(
  fromPoints: ReadonlyMap<string, MapPoint>,
  toPoints: ReadonlyMap<string, MapPoint>,
  fromPoses: ReadonlyMap<number, MapPose>,
  toPoses: ReadonlyMap<number, MapPose>,
) {
  if (toPoints.size !== fromPoints.size || toPoses.size !== fromPoses.size) return false
  for (const [id, target] of toPoints) {
    const start = fromPoints.get(id)
    if (!start || !nearPoint(start, target)) return false
  }
  for (const [id, target] of toPoses) {
    const start = fromPoses.get(id)
    if (!start || !nearPose(start, target)) return false
  }
  return true
}

function startFromCurrent(current: ReadonlyMap<string, MapPoint>, target: ReadonlyMap<string, MapPoint>) {
  const from = new Map<string, MapPoint>()
  target.forEach((point, id) => {
    const previous = current.get(id)
    from.set(id, previous ? { ...previous } : { ...point })
  })
  return from
}

function startPosesFromCurrent(current: ReadonlyMap<number, MapPose>, target: ReadonlyMap<number, MapPose>) {
  const from = new Map<number, MapPose>()
  target.forEach((pose, id) => {
    const previous = current.get(id)
    from.set(id, previous ? { ...previous } : { ...pose })
  })
  return from
}

function mergeOverflows(overflows: readonly MapOverflowTarget[], poses: ReadonlyMap<number, MapPose>) {
  return overflows.map((item) => {
    const pose = poses.get(item.stage)
    return pose ? { ...item, left: pose.left, top: pose.top } : { ...item }
  })
}

/**
 * 同步驱动画布节点与连线的平滑插值（支持中途反向，遵循 prefers-reduced-motion）。
 */
export function useMapMotion(
  targetPoints: ReadonlyMap<string, MapPoint>,
  targetOverflows: readonly MapOverflowTarget[],
  reducedMotion: boolean,
) {
  const targetKey = `${fingerprintPoints(targetPoints)}::${fingerprintOverflows(targetOverflows)}`
  const targetPointsRef = useRef(targetPoints)
  const targetOverflowsRef = useRef(targetOverflows)

  const [display, setDisplay] = useState(() => ({
    points: clonePoints(targetPoints),
    overflows: targetOverflows.map((item) => ({ ...item })),
  }))
  const [enteredIds, setEnteredIds] = useState(() => new Set(targetPoints.keys()))
  const displayPointsRef = useRef(display.points)
  const displayPosesRef = useRef(overflowPoses(display.overflows))

  useEffect(() => {
    targetPointsRef.current = targetPoints
    targetOverflowsRef.current = targetOverflows
  })

  useEffect(() => {
    const points = targetPointsRef.current
    const overflows = targetOverflowsRef.current
    const targetPoseMap = overflowPoses(overflows)
    if (reducedMotion || typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
      const nextPoints = clonePoints(points)
      displayPointsRef.current = nextPoints
      displayPosesRef.current = clonePoses(targetPoseMap)
      setDisplay({ points: nextPoints, overflows: overflows.map((item) => ({ ...item })) })
      setEnteredIds(new Set(points.keys()))
      return
    }

    const fromPoints = startFromCurrent(displayPointsRef.current, points)
    const fromPoses = startPosesFromCurrent(displayPosesRef.current, targetPoseMap)
    const toPoints = clonePoints(points)
    const toPoses = clonePoses(targetPoseMap)

    if (atRest(fromPoints, toPoints, fromPoses, toPoses)) {
      displayPointsRef.current = toPoints
      displayPosesRef.current = toPoses
      setDisplay({ points: toPoints, overflows: mergeOverflows(overflows, toPoses) })
      return
    }

    let frame = 0
    const startedAt = performance.now()
    const tick = (now: number) => {
      const raw = Math.min(1, Math.max(0, (now - startedAt) / MAP_DURATION_MS))
      const t = mapEase(raw)
      const nextPoints = interpolatePoints(fromPoints, toPoints, t)
      const nextPoses = interpolatePoses(fromPoses, toPoses, t)
      displayPointsRef.current = nextPoints
      displayPosesRef.current = nextPoses
      setDisplay({ points: nextPoints, overflows: mergeOverflows(overflows, nextPoses) })
      if (raw < 1) frame = window.requestAnimationFrame(tick)
    }
    frame = window.requestAnimationFrame(tick)
    return () => window.cancelAnimationFrame(frame)
  }, [reducedMotion, targetKey])

  useEffect(() => {
    if (reducedMotion || typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") return
    const ids = [...targetPointsRef.current.keys()]
    const frame = window.requestAnimationFrame(() => {
      setEnteredIds(new Set(ids))
    })
    return () => window.cancelAnimationFrame(frame)
  }, [reducedMotion, targetKey])

  return { ...display, enteredIds }
}
