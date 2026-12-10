/**
 * 云同步失败的统一识别与降级策略。
 *
 * 背景（BUG-20261210-14）：云端版本比客户端旧时，`POST /sync/pull` 在云端根本
 * 不存在，本地后端会把上游 404 原样包成 502 `{"detail":"404: Not Found"}`。
 * 之前三个调用点（`usePageSync`、对话页 20 秒轮询、打开资料拉向量）全是
 * `catch {}` 静默吞掉 —— 结果是：
 *   - 用户只看到侧栏「待同步」数字从 109 → 131 一路涨，没有任何失败原因；
 *   - 控制台/平板 logcat 每 20 秒一条 502；
 *   - 用户容易误判「我的数据已经同步到云端了」。
 *
 * 这里做两件事：
 *   1. `classifySyncFailure` 把原始异常翻译成四种可行动的原因；
 *   2. 端点不存在时**整体熔断**轮询（`suspendSyncEndpoint`），避免整场会话反复撞墙；
 *      手动「重试同步」会 `resumeSyncEndpoint` 再试一次，仍然不存在就再次熔断。
 *
 * 纯客户端降级：不改云端契约，云端补齐接口后无需改前端即可自动恢复。
 */

export type SyncFailureKind = "unsupported" | "unreachable" | "auth" | "unknown"

export interface SyncFailure {
  kind: SyncFailureKind
  /** 给用户看的一句话（不含技术栈细节） */
  message: string
  /** 原始 HTTP 状态码，仅用于诊断 */
  status?: number
  at: number
  /** 调用点自己已经弹过 toast：Provider 只更新状态，别重复弹 */
  silent?: boolean
}

/** 同步失败（任何调用点）→ SyncStatusProvider 统一展示 */
export const SYNC_FAILURE_EVENT = "zhishi:sync-failure"
/** 手动重试：Provider 收到后解除熔断并重新同步 */
export const SYNC_RETRY_EVENT = "zhishi:sync-retry"
/** 有一次同步真的成功了 → 清掉之前的失败态（别让红点永久挂着） */
export const SYNC_OK_EVENT = "zhishi:sync-ok"

export const MSG_UNSUPPORTED = "当前云端版本还没有同步接口，数据只保存在本机"
export const MSG_UNREACHABLE = "连不上云端服务，这次同步没完成（本地数据不受影响）"
export const MSG_AUTH = "云端登录状态已失效，请重新登录后再同步"
export const MSG_UNKNOWN = "同步失败了，稍后会自动重试"

/** 上游 404 被本地包成 502 时，detail 形如 `404: Not Found` */
const NOT_FOUND_RE = /(^|\D)(404|405|501)(\D|$)|not found|method not allowed|not implemented/i
const NETWORK_RE =
  /failed to fetch|load failed|networkerror|network request failed|econnrefused|fetch failed|connecterror|timed? ?out/i

function statusOf(err: unknown): number | undefined {
  const status = (err as { status?: unknown })?.status
  return typeof status === "number" ? status : undefined
}

function textOf(err: unknown): string {
  const rec = err as { message?: unknown; rawDetail?: unknown }
  const raw = typeof rec?.rawDetail === "string" ? rec.rawDetail : ""
  const msg = typeof rec?.message === "string" ? rec.message : ""
  return `${raw} ${msg}`.trim()
}

export function classifySyncFailure(err: unknown): SyncFailure {
  const status = statusOf(err)
  const text = textOf(err)
  const at = Date.now()

  // 端点不存在。判 502 时看 detail：本地后端把上游 404 包成了 502，
  // 只认状态码会把它误判成「云端挂了」。
  if (
    status === 404 ||
    status === 405 ||
    status === 501 ||
    (status === 502 && NOT_FOUND_RE.test(text))
  ) {
    return { kind: "unsupported", message: MSG_UNSUPPORTED, status, at }
  }
  if (status === 401 || status === 403) {
    return { kind: "auth", message: MSG_AUTH, status, at }
  }
  if (status === 502 || status === 503 || status === 504 || NETWORK_RE.test(text)) {
    return { kind: "unreachable", message: MSG_UNREACHABLE, status, at }
  }
  return { kind: "unknown", message: MSG_UNKNOWN, status, at }
}

// ─── 熔断（会话级，刷新页面或手动重试即解除）────────────────────
//
// 选择 sessionStorage 而不是内存变量：刷新一次页面就忘了「云端没有这个接口」的话，
// 每次刷新都要再撞一次 502，而用户看到的仍然是「待同步 219 条」这种没有解释的状态。
// 存在会话里 → 刷新后立刻给出「仅本机可用」，只留一个「重试同步」出口。

const STORAGE_KEY = "zhishi_sync_suspended"

let suspended = false
let suspendedMessage = MSG_UNSUPPORTED

function readStored(): string | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage.getItem(STORAGE_KEY)
  } catch {
    return null
  }
}

function writeStored(value: string | null): void {
  try {
    if (typeof window === "undefined") return
    if (value === null) window.sessionStorage.removeItem(STORAGE_KEY)
    else window.sessionStorage.setItem(STORAGE_KEY, value)
  } catch {
    /* 隐私模式 / 配额满：忽略，纯内存态也能工作 */
  }
}

// 模块初始化时恢复上一次的判定
const _stored = readStored()
suspended = _stored !== null
suspendedMessage = _stored ?? MSG_UNSUPPORTED

export function suspendSyncEndpoint(message: string = MSG_UNSUPPORTED): void {
  suspended = true
  suspendedMessage = message
  writeStored(message)
}

export function resumeSyncEndpoint(): void {
  suspended = false
  suspendedMessage = MSG_UNSUPPORTED
  writeStored(null)
}

/** 端点已知不存在：轮询调用点应先问这个，别发请求 */
export function isSyncSuspended(): boolean {
  return suspended
}

export function suspendedSyncMessage(): string {
  return suspendedMessage
}

/** 刷新后重新挂载用：把「已知不支持」转成一条可展示的 failure（不弹 toast） */
export function getSuspendedFailure(): SyncFailure | null {
  if (!suspended) return null
  return { kind: "unsupported", message: suspendedMessage, at: Date.now(), silent: true }
}

/** 仅测试用：重置模块级状态 */
export function __resetSyncFailureState(): void {
  suspended = false
  suspendedMessage = MSG_UNSUPPORTED
  writeStored(null)
}

/**
 * 统一出口：识别 → 必要时熔断 → 广播给 UI。
 * 调用点不需要自己判断该不该提示，只要在 catch 里调一次。
 */
/**
 * 统一出口：识别 → 必要时熔断 → 广播给 UI。
 * 调用点不需要自己判断该不该提示，只要在 catch 里调一次。
 *
 * `silent` 用于「调用点自己已经弹过 toast」的场景（设置页），
 * 避免同一个失败弹两次；状态与熔断照常生效。
 */
export function reportSyncFailure(err: unknown, opts?: { silent?: boolean }): SyncFailure {
  const base = classifySyncFailure(err)
  const failure: SyncFailure = opts?.silent ? { ...base, silent: true } : base
  if (failure.kind === "unsupported") {
    suspendSyncEndpoint(failure.message)
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(SYNC_FAILURE_EVENT, { detail: failure }))
  }
  return failure
}

/** 一次成功的 pull / push 之后广播，用于自动清掉失败态与熔断 */
export function reportSyncSuccess(): void {
  resumeSyncEndpoint()
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(SYNC_OK_EVENT))
  }
}
