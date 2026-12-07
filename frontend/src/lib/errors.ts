export type ErrorActionKind = "open_llm_settings" | "relogin"

export interface ErrorAction {
  kind: ErrorActionKind
  label: string
  to?: string
}

export interface HumanizedError {
  message: string
  action?: ErrorAction
}

export type ErrorContext = "auth" | "chat" | "sync" | "general"

export class ApiError extends Error {
  status?: number
  rawDetail?: string
  action?: ErrorAction

  constructor(
    message: string,
    opts?: { status?: number; rawDetail?: string; action?: ErrorAction },
  ) {
    super(message)
    this.name = "ApiError"
    this.status = opts?.status
    this.rawDetail = opts?.rawDetail
    this.action = opts?.action
  }
}

const LLM_SETTINGS_ACTION: ErrorAction = {
  kind: "open_llm_settings",
  label: "前往设置 → 模型配置",
  to: "/settings#llm",
}

const RELOGIN_ACTION: ErrorAction = {
  kind: "relogin",
  label: "重新登录",
  to: "/login",
}

const CJK_RE = /[\u3400-\u9fff]/
const HTML_RE = /<!doctype|<html|<head|<body|<title|<\/(html|div|p|h1)>/i
const NETWORK_RE =
  /failed to fetch|load failed|networkerror|network request failed|err_network|econnrefused|fetch failed|connecterror/i
const TIMEOUT_RE = /aborted|timeout|timed out|etimedout/i
const LLM_KEY_ERROR_RE =
  /apirequestfailed|authentication fails|invalid_api_key|incorrect api key|authentication_error|invalid x-api-key|api key.*invalid|tina\.env.*key|deepseek.*401/i
const GATEWAY_AUTH_RE =
  /网关凭据无效|gateway.*(401|403|unauthorized|expired)|(?:token|key|session|credential|凭据|账号).{0,24}revoked|revoked.{0,24}(?:token|key|session|credential)|token.*(expired|invalid)|invalid_token|"detail"\s*:\s*"not authenticated"|^(?:error:\s*)?not authenticated\.?$|credentials.*invalid/i
const STREAM_UNWRAPPED_ERROR_RE =
  /^(?:apirequestfailed|error code:\s*\d+|网关凭据无效|{"(?:detail|error)"|{'(?:detail|error)'|invalid_api_key|invalid_token|not authenticated\.?$)/i
const RAW_TECHNICAL_RE =
  /apirequestfailed|traceback|error code:\s*\d+|\{'error':|\{"error":|\{"detail":|httpx\.|uvicorn|sqlalchemy|pydantic|validation error|status code \d+/i

function parseJsonLoose(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    return null
  }
}

function humanizeValidationArray(items: unknown[]): string {
  for (const item of items) {
    if (!item || typeof item !== "object") continue
    const rec = item as { loc?: unknown[]; msg?: string; type?: string }
    const locStr = Array.isArray(rec.loc) ? rec.loc.join(".").toLowerCase() : ""
    const msg = String(rec.msg || "").toLowerCase()
    const type = String(rec.type || "").toLowerCase()
    if (msg.includes("adult_confirm") || locStr.includes("adult")) {
      return "请先确认已年满 18 周岁"
    }
    if (locStr.includes("email") || msg.includes("email")) {
      return "邮箱格式不对"
    }
    if (locStr.includes("password") && (type.includes("short") || msg.includes("at least"))) {
      return "密码长度不符合要求"
    }
    if (type.includes("missing") || msg.includes("field required")) {
      return "请填写完整的必填信息"
    }
    if (type.includes("too_short")) {
      return "输入内容长度不足"
    }
  }
  return "提交的信息格式有误，请检查后重试"
}

function scrubBrandAndNoise(text: string): string {
  return text
    .replace(/（?https?:\/\/[^\s）)]+）?/g, "")
    .replace(/zhixu\.base_url/gi, "云端服务地址")
    .replace(/zhixu/gi, "云端服务")
    .replace(/[：:]\s*\{[\s\S]*$/g, "")
    .replace(/\s{2,}/g, " ")
    .trim()
}

function extractRawText(input: unknown): { raw: string; status?: number; name?: string } {
  if (input instanceof ApiError) {
    return { raw: input.rawDetail || input.message, status: input.status, name: input.name }
  }
  if (input instanceof Error) {
    return { raw: input.message || "", name: input.name }
  }
  if (typeof input === "string") {
    return { raw: input }
  }
  if (input && typeof input === "object") {
    const rec = input as { detail?: unknown; message?: unknown; error?: { message?: unknown } }
    if (rec.detail !== undefined) {
      return { raw: typeof rec.detail === "string" ? rec.detail : JSON.stringify(rec.detail) }
    }
    if (typeof rec.error?.message === "string") return { raw: rec.error.message }
    if (typeof rec.message === "string") return { raw: rec.message }
  }
  return { raw: "" }
}

/**
 * 将后端 / LLM / 网关 / 浏览器原始报错统一转为可读中文，并附带恢复引导动作。
 */
export function humanizeError(
  err: unknown,
  opts?: { status?: number; context?: ErrorContext },
): HumanizedError {
  if (err instanceof ApiError && err.message && !RAW_TECHNICAL_RE.test(err.message)) {
    return { message: err.message, action: err.action }
  }

  const { raw: initialRaw, status: errStatus, name } = extractRawText(err)
  const status = opts?.status ?? errStatus
  const context = opts?.context ?? "general"
  let raw = initialRaw.trim()

  // 1. 网络断开 / 超时
  if (name === "AbortError" || TIMEOUT_RE.test(raw)) {
    return { message: "请求响应超时，请稍后重试" }
  }
  if (NETWORK_RE.test(raw)) {
    return { message: "网络连接失败，请检查网络或本地服务状态后重试" }
  }

  // 2. HTML 网关/代理报错（如 502 Bad Gateway）
  if (HTML_RE.test(raw) || /502 bad gateway|503 service unavailable|504 gateway timeout/i.test(raw)) {
    return { message: "服务暂时不可用，请稍后重试" }
  }

  // 3. 尝试解包 JSON（FastAPI detail / ValidationError[] / OpenAI error）
  const parsed = parseJsonLoose(raw)
  if (Array.isArray(parsed)) {
    return { message: humanizeValidationArray(parsed) }
  }
  if (parsed && typeof parsed === "object") {
    const rec = parsed as { detail?: unknown; error?: { message?: unknown; type?: unknown }; message?: unknown }
    if (Array.isArray(rec.detail)) {
      return { message: humanizeValidationArray(rec.detail) }
    }
    if (typeof rec.detail === "string") {
      raw = rec.detail.trim()
    } else if (typeof rec.error?.message === "string") {
      raw = `${rec.error.type ? `${String(rec.error.type)}: ` : ""}${rec.error.message}`
    } else if (typeof rec.message === "string") {
      raw = rec.message.trim()
    }
  }

  // 4. 本地 LLM API Key 401（优先于通用 401，引导去设置页模型配置）
  if (LLM_KEY_ERROR_RE.test(raw)) {
    return {
      message: "AI 模型 API Key 未配置或无效，请前往设置检查模型配置。",
      action: LLM_SETTINGS_ACTION,
    }
  }

  // 5. 云端网关 / 登录态失效 401 / 403
  if (GATEWAY_AUTH_RE.test(raw)) {
    return {
      message: "云端账号登录状态已失效，请重新登录。",
      action: RELOGIN_ACTION,
    }
  }

  if (status === 401) {
    if (context === "auth") {
      if (CJK_RE.test(raw) && !RAW_TECHNICAL_RE.test(raw)) {
        return { message: scrubBrandAndNoise(raw) }
      }
      return { message: "邮箱或密码错误，请重新输入" }
    }
    return {
      message: "云端账号登录状态已失效，请重新登录。",
      action: RELOGIN_ACTION,
    }
  }

  if (status === 422 && !CJK_RE.test(raw)) {
    return { message: "提交的信息格式有误，请检查后重试" }
  }

  if (status === 429 && !CJK_RE.test(raw)) {
    return { message: "请求过于频繁，请稍后再试" }
  }

  // 6. 已有清晰中文提示 → 清理内部代号后保留
  if (CJK_RE.test(raw) && !RAW_TECHNICAL_RE.test(raw)) {
    const cleaned = scrubBrandAndNoise(raw)
    if (cleaned) return { message: cleaned }
  }

  // 7. 兜底状态码与纯英文/技术栈错误拦截
  if (status && status >= 500) {
    return { message: "服务处理异常，请稍后重试" }
  }
  if (status === 403) {
    return { message: "当前账号暂无操作权限，请重新登录后重试", action: RELOGIN_ACTION }
  }
  if (status === 404) {
    return { message: "请求的资源不存在或已被删除" }
  }

  return { message: context === "auth" ? "登录或验证失败，请稍后重试" : "操作暂时失败，请稍后重试" }
}

/**
 * 识别对话气泡里内嵌的报错文本（含后端持久化的 `（出错了：...）` / `（辅导出错了：...）` 与前端 `❌ 发送失败：...`）。
 * 普通正常回复返回 null。
 */
export function humanizeStreamErrorText(content: string): HumanizedError | null {
  const trimmed = (content || "").trim()
  if (!trimmed) return null

  const patterns: RegExp[] = [
    /^（(?:辅导)?出错了：([\s\S]+?)）$/,
    /^❌\s*(?:发送失败：)?([\s\S]+)$/,
    /^发送失败：([\s\S]+)$/,
  ]

  for (const re of patterns) {
    const m = trimmed.match(re)
    if (m) {
      const inner = (m[1] || "").trim()
      return humanizeError(new Error(inner), { context: "chat" })
    }
  }

  if (
    STREAM_UNWRAPPED_ERROR_RE.test(trimmed) &&
    (LLM_KEY_ERROR_RE.test(trimmed) || GATEWAY_AUTH_RE.test(trimmed))
  ) {
    return humanizeError(new Error(trimmed), { context: "chat" })
  }

  return null
}

/** 构造统一的 ApiError，供 api.ts 抛出 */
export function toApiError(
  rawDetail: string,
  status: number,
  context: ErrorContext = "general",
): ApiError {
  const humanized = humanizeError(new Error(rawDetail), { status, context })
  return new ApiError(humanized.message, {
    status,
    rawDetail,
    action: humanized.action,
  })
}
