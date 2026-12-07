/**
 * Tina 工作台的小工具：消息 id、按时间问候、把后端错误翻成人话。
 * 只服务 features/dialogue，不放进全局 lib，避免和别的页面耦合。
 */

import { ApiError } from "@/lib/api"

/** 本地消息 id（不需要稳定，够 React key 用就行） */
export function newMessageId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/** 按小时返回问候语（6 点前算深夜） */
export function greetingByHour(hour = new Date().getHours()): string {
  if (hour < 6) return "深夜好"
  if (hour < 9) return "早上好"
  if (hour < 12) return "上午好"
  if (hour < 14) return "中午好"
  if (hour < 18) return "下午好"
  return "晚上好"
}

/** 「下午好，昵称」；没昵称就叫「同学」 */
export function greetingFor(nickname: string | undefined | null, hour = new Date().getHours()): string {
  const name = (nickname || "").trim() || "同学"
  return `${greetingByHour(hour)}，${name}`
}

/**
 * 错误 → 可读中文。
 *
 * - 401 单独提示登录（/tina 已挂 RequireServer，这个分支主要兜底会话过期）
 * - 网络层 fetch 失败给「连不上服务器」
 * - 后端 detail 一般已经是中文，原样保留；过长截断
 */
export function toReadableError(err: unknown, fallback = "出了点问题，请稍后再试"): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return "登录状态已失效，重新登录后再试一次吧。"
    if (err.status === 403) return `这一步没有权限：${err.message || "被服务器拒绝了"}`
    if (err.status === 413) return "文件太大了，服务器拒绝了这次请求。"
    if (err.status >= 500) return `服务器开小差了（${err.status}）：${err.message || fallback}`
    return err.message || fallback
  }

  const raw = err instanceof Error ? err.message : String(err ?? "")
  const message = raw.trim()
  if (!message) return fallback
  if (/failed to fetch|network ?error|load failed/i.test(message)) {
    return "连不上服务器，检查一下网络或服务器地址后重试。"
  }
  if (/abort|timeout|timed out/i.test(message)) {
    return "等太久了，服务器没有及时回话。稍后再试一次吧。"
  }
  return message.length > 160 ? `${message.slice(0, 160)}…` : message
}


/**
 * 去掉 Tina 情绪标记（[NORMAL]/[HAPPY]/[THINK]…）。
 *
 * 后端模型会把情绪标记放在回复开头；旧聊天页由 ChatMessage 解析，Tina 工作台
 * 是自绘消息，必须自己剥掉，否则用户会看到 `[NORMAL]` 这种内部 token。
 */
export function stripMoodMarkup(text: string): string {
  const moods = /\[(?:NORMAL|HAPPY|SAD|THINK|HELPLESS|MOCK|DISDAIN)\]/gi
  return (text || "")
    .replace(moods, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim()
}
