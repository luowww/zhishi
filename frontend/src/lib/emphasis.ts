/**
 * 关键词强调色：`**粗体**` 渲染出来的颜色。
 *
 * 存在 localStorage（纯前端偏好，不进后端），启动时写进 CSS 变量
 * `--emphasis-color`，`.md-emphasis strong` 读它。
 *
 * 为什么可配：有人嫌橙色太跳，有人觉得绿色和「正确」撞色 —— 让用户自己选，
 * 比产品拍一个"最好看"的颜色更省事。
 */

const STORAGE_KEY = "zhishi.emphasisColor"

/** 默认绿：比纯绿沉稳一点，正文里不刺眼 */
export const DEFAULT_EMPHASIS_COLOR = "#2f7d5f"

/** 预设色（label 给设置页用） */
export const EMPHASIS_PRESETS: Array<{ label: string; value: string }> = [
  { label: "墨绿", value: "#2f7d5f" },
  { label: "暖橙", value: "#c2662f" },
  { label: "雾蓝", value: "#3f6f8f" },
  { label: "紫灰", value: "#6b5b95" },
  { label: "正红", value: "#b4433c" },
]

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

/** 把颜色写进 CSS 变量（同时落 localStorage） */
export function applyEmphasisColor(color: string): void {
  if (typeof document === "undefined") return
  const value = /^#[0-9a-fA-F]{6}$/.test(color) ? color : DEFAULT_EMPHASIS_COLOR
  document.documentElement.style.setProperty("--emphasis-color", value)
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
