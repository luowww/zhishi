/**
 * 听力播放器（M1）的公共类型与「外部输入」归一化。
 *
 * 播放器本身只依赖 `<audio>` + 一份 cue（逐句时间）列表，不关心数据从哪来：
 * - 实体扩展 `extensions.<plugin>.player`（插件把整段音频 + 字幕塞进扩展槽）
 * - 英语卷子 `extensions.english.paper.audio[]`（M1 先把卷面段落做成占位 cue）
 * - C2 声明式页面 `{type:"player", src, cues}` 节点
 *
 * 三条路径都先把 payload 交给这里的纯函数清洗，再交给 `Player` 渲染：
 * 插件数据是外部输入，字段类型不对（该是数组给了对象、时间给了字符串）一律丢，
 * 绝不能让脏数据把整页打白。
 */

/** 一句字幕 / 一个可跳转的时间段（秒，半开区间 `[start, end)`）。 */
export interface PlayerCue {
  /** 起始秒（≥0） */
  start: number
  /** 结束秒（> start） */
  end: number
  /** 字幕文本；只有时间没有文本也允许（纯跳转点） */
  text?: string
  /**
   * true 表示时间**不是**真实逐句时间，而是按文本长度估算的占位值。
   * UI 会显式提示「仅供跳转参考」，避免用户误以为是精确字幕。
   */
  estimated?: boolean
}

/** 倍速档位（0.75 / 1 / 1.25 / 1.5）。 */
export const PLAYER_SPEEDS: readonly number[] = [0.75, 1, 1.25, 1.5]

/** cue 条数上限（前端防御：后端 C2 校验也有同一量级的上限）。 */
const MAX_CUES = 500
/** 单条 cue 文本上限（字符）。 */
const MAX_CUE_TEXT = 200
/** 单条 cue 时间上限（秒）：24 小时，避免一个脏数字把进度条撑爆。 */
const MAX_CUE_SECONDS = 24 * 60 * 60
/** 估算 cue 时最多用多少段文本（再多用户也翻不过来）。 */
const MAX_ESTIMATE_SEGMENTS = 80
/** 单段占位文本的最大长度（字符）。 */
const MAX_SEGMENT_CHARS = 200

/** 有限数字才算数；字符串 / NaN / Infinity / null 一律丢弃。 */
export function asFiniteNumber(value: unknown): number | null {
  const num = typeof value === "number" ? value : Number.NaN
  if (!Number.isFinite(num)) return null
  return num
}

/** 把外部传入的 cue 列表清洗成可直接渲染的数组（按 start 升序、非法项丢弃）。 */
export function normalizeCues(value: unknown): PlayerCue[] {
  if (!Array.isArray(value)) return []
  const cues: PlayerCue[] = []
  for (const raw of value) {
    if (cues.length >= MAX_CUES) break
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue
    const item = raw as Record<string, unknown>
    const start = asFiniteNumber(item.start)
    const end = asFiniteNumber(item.end)
    if (start === null || end === null) continue
    const safeStart = Math.min(Math.max(start, 0), MAX_CUE_SECONDS)
    const safeEnd = Math.min(Math.max(end, 0), MAX_CUE_SECONDS)
    if (safeEnd <= safeStart) continue
    const text =
      typeof item.text === "string" && item.text.trim()
        ? item.text.trim().slice(0, MAX_CUE_TEXT)
        : undefined
    cues.push({
      start: safeStart,
      end: safeEnd,
      ...(text ? { text } : {}),
      ...(item.estimated === true ? { estimated: true } : {}),
    })
  }
  cues.sort((a, b) => a.start - b.start || a.end - b.end)
  return cues
}

/** 卷面正文 → 可当占位 cue 的文本段（按行切、去空、去重、截断）。 */
export function textSegments(texts: unknown, limit = MAX_ESTIMATE_SEGMENTS): string[] {
  if (!Array.isArray(texts)) return []
  const source = texts.filter((item): item is string => typeof item === "string")
  const seen = new Set<string>()
  const out: string[] = []
  for (const text of source) {
    for (const line of text.split(/\r?\n+/)) {
      const trimmed = line.trim()
      if (trimmed.length < 2) continue
      const segment = trimmed.slice(0, MAX_SEGMENT_CHARS)
      if (seen.has(segment)) continue
      seen.add(segment)
      out.push(segment)
      if (out.length >= Math.max(1, limit)) return out
    }
  }
  return out
}

/**
 * 按文本长度把 `duration` 秒切成多个估算 cue（占位用）。
 *
 * **不是**真实逐句时间：只在 payload 没有字幕时间戳时给用户一个「大致能跳」的
 * 时间轴。文本越长的段分到越多时间；最后一段一定收在 `duration`。
 */
export function estimateCues(
  segments: string[],
  duration: number,
  { limit = MAX_ESTIMATE_SEGMENTS }: { limit?: number } = {},
): PlayerCue[] {
  const max = Math.max(1, Math.min(limit, MAX_ESTIMATE_SEGMENTS))
  const items = segments
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .slice(0, max)
  const total = asFiniteNumber(duration)
  if (!items.length || total === null || total <= 0) return []

  const weights = items.map((item) => Math.max(item.length, 1))
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0)
  const cues: PlayerCue[] = []
  let cursor = 0
  items.forEach((text, index) => {
    const isLast = index === items.length - 1
    const end = isLast ? total : Math.min(total, cursor + (total * weights[index]) / weightSum)
    if (end <= cursor) return
    cues.push({ start: cursor, end, text, estimated: true })
    cursor = end
  })
  return cues
}

/** 秒 → `m:ss`（超过 1 小时用 `h:mm:ss`）；非有限值/负数一律显示 `0:00`。 */
export function formatTime(seconds: number): string {
  const total = asFiniteNumber(seconds)
  if (total === null || total <= 0) return "0:00"
  const whole = Math.floor(total)
  const h = Math.floor(whole / 3600)
  const m = Math.floor((whole % 3600) / 60)
  const s = whole % 60
  const ss = String(s).padStart(2, "0")
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${ss}`
  return `${m}:${ss}`
}

/** 实体扩展槽里 `player` 键归一化后的形态。 */
export interface PlayerExtension {
  src?: string
  label?: string
  cues: PlayerCue[]
}

/**
 * 归一化 `extensions.<plugin>.player` 的外部输入。
 *
 * 支持两种写法（都容忍脏数据）：
 * - 扁平：`{src, label?, cues?}`（M1 文档推荐）
 * - 嵌套：`{audio: {src, label?}, cues?}`（与卷子 `paper.audio` 的条目同形，
 *   便于插件直接把一段卷子音频塞进扩展槽）
 *
 * 没有任何可用信息时返回 null（调用方据此整块跳过，不占位、不白屏）。
 * 有 `label`/`cues` 但没有 `src` 时仍返回对象：交给 `Player` 显示空态卡片，
 * 比静默消失更容易排查插件数据问题。
 */
export function normalizePlayerExtension(value: unknown): PlayerExtension | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const data = value as Record<string, unknown>
  const audio =
    data.audio && typeof data.audio === "object" && !Array.isArray(data.audio)
      ? (data.audio as Record<string, unknown>)
      : null

  const flatSrc = typeof data.src === "string" ? data.src.trim() : ""
  const nestedSrc = audio && typeof audio.src === "string" ? audio.src.trim() : ""
  const flatLabel = typeof data.label === "string" ? data.label.trim() : ""
  const nestedLabel = audio && typeof audio.label === "string" ? audio.label.trim() : ""
  const label = flatLabel || nestedLabel
  const cues = normalizeCues(data.cues)

  if (!flatSrc && !nestedSrc && !label && !cues.length) return null
  // 只做「有没有可用信息」的判断，不在这里拼 API base：src 可能是 https 外链，
  // 调用方（EntityExtensions / C2 渲染器）负责把它补成可播地址。
  return {
    ...(flatSrc || nestedSrc ? { src: flatSrc || nestedSrc } : {}),
    ...(label ? { label } : {}),
    cues,
  }
}
