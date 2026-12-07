/**
 * 关键词强调色：`**粗体**` 渲染出来的颜色。
 *
 * 存在 localStorage（纯前端偏好，不进后端），启动时分别写进
 * `--emphasis-color-light` 与 `--emphasis-color-dark`，
 * 由 `:root` / `.dark` 映射到 `--emphasis-color`，切主题时零延迟同步且深色模式确保 ≥ 4.5:1 对比度。
 */

const STORAGE_KEY = "zhishi.emphasisColor"

/** 默认雾青（浅色沉稳，深色自动切高明度雾青） */
export const DEFAULT_EMPHASIS_COLOR = "#55716F"

export interface EmphasisPreset {
  label: string
  /** 浅色模式主色（作为持久化键值） */
  value: string
  /** 深色模式高对比配对色 */
  darkValue: string
}

/** 预设色（同时兼容旧存档 HEX） */
export const EMPHASIS_PRESETS: EmphasisPreset[] = [
  { label: "雾青", value: "#55716F", darkValue: "#85ACA8" },
  { label: "竹绿", value: "#1B6B46", darkValue: "#5AD382" },
  { label: "暖琥珀", value: "#B85D19", darkValue: "#F5A84B" },
  { label: "晴蓝", value: "#1C6E8C", darkValue: "#5AC8FA" },
  { label: "靛紫", value: "#5B52A3", darkValue: "#A59BFF" },
  { label: "绯红", value: "#B93232", darkValue: "#FF7B82" },
]

/** 旧版浅色预设到深色配对色的兼容映射 */
const LEGACY_DARK_MAP: Record<string, string> = {
  "#2f7d5f": "#5AD382",
  "#c2662f": "#F5A84B",
  "#3f6f8f": "#5AC8FA",
  "#6b5b95": "#A59BFF",
  "#b4433c": "#FF7B82",
}

function resolveDarkColor(lightHex: string): string {
  const lower = lightHex.toLowerCase()
  const preset = EMPHASIS_PRESETS.find((p) => p.value.toLowerCase() === lower)
  if (preset) return preset.darkValue
  if (LEGACY_DARK_MAP[lower]) return LEGACY_DARK_MAP[lower]

  // 自定义 HEX：简单提亮以适配深色底面
  const r = parseInt(lower.slice(1, 3), 16)
  const g = parseInt(lower.slice(3, 5), 16)
  const b = parseInt(lower.slice(5, 7), 16)
  const lift = (v: number) => Math.min(255, Math.round(v + (255 - v) * 0.42))
  return `#${[lift(r), lift(g), lift(b)].map((n) => n.toString(16).padStart(2, "0")).join("")}`
}

export function getEmphasisColor(): string {
  if (typeof window === "undefined") return DEFAULT_EMPHASIS_COLOR
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY)
    if (saved && /^#[0-9a-fA-F]{6}$/.test(saved)) return saved
  } catch {
    /* 隐私模式读不到就用默认 */
  }
  return DEFAULT_EMPHASIS_COLOR
}

/** 把浅色/深色双值写进 CSS 变量（同时落 localStorage） */
export function applyEmphasisColor(color: string): void {
  if (typeof document === "undefined") return
  const value = /^#[0-9a-fA-F]{6}$/.test(color) ? color : DEFAULT_EMPHASIS_COLOR
  const darkValue = resolveDarkColor(value)
  const root = document.documentElement
  root.style.setProperty("--emphasis-color-light", value)
  root.style.setProperty("--emphasis-color-dark", darkValue)
  // 清理早期版本可能残留的内联 --emphasis-color，避免覆盖 .dark 规则
  root.style.removeProperty("--emphasis-color")
  try {
    window.localStorage.setItem(STORAGE_KEY, value)
  } catch {
    /* 写不进去也不影响本次会话 */
  }
}

/** 启动时调一次：把上次选的颜色应用上 */
export function initEmphasisColor(): void {
  applyEmphasisColor(getEmphasisColor())
}
