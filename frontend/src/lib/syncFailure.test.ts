import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  MSG_AUTH,
  MSG_UNKNOWN,
  MSG_UNREACHABLE,
  MSG_UNSUPPORTED,
  SYNC_FAILURE_EVENT,
  __resetSyncFailureState,
  classifySyncFailure,
  getSuspendedFailure,
  isSyncSuspended,
  reportSyncFailure,
  reportSyncSuccess,
  resumeSyncEndpoint,
  suspendedSyncMessage,
} from "./syncFailure"

/** 模拟 lib/api.ts 的 ApiError（只带 status/message，duck typing 即可识别） */
function apiError(status: number, message: string) {
  const err = new Error(message) as Error & { status: number }
  err.status = status
  return err
}

describe("syncFailure · 同步失败识别与熔断", () => {
  beforeEach(() => {
    __resetSyncFailureState()
  })

  it("云端 404（接口不存在）识别为 unsupported", () => {
    const f = classifySyncFailure(apiError(404, "Not Found"))
    expect(f.kind).toBe("unsupported")
    expect(f.message).toBe(MSG_UNSUPPORTED)
    expect(f.status).toBe(404)
  })

  it("上游 404 被本地包成 502 时仍识别为 unsupported（不能只看状态码）", () => {
    const f = classifySyncFailure(apiError(502, "404: Not Found"))
    expect(f.kind).toBe("unsupported")
  })

  it("普通 502 / 网络失败识别为 unreachable", () => {
    expect(classifySyncFailure(apiError(502, "Bad Gateway")).kind).toBe("unreachable")
    expect(classifySyncFailure(new Error("Failed to fetch")).kind).toBe("unreachable")
    expect(classifySyncFailure(apiError(504, "")).message).toBe(MSG_UNREACHABLE)
  })

  it("401 / 403 识别为 auth，引导重新登录", () => {
    const f = classifySyncFailure(apiError(401, "not authenticated"))
    expect(f.kind).toBe("auth")
    expect(f.message).toBe(MSG_AUTH)
  })

  it("无法归因的异常降级为 unknown，文案仍可读", () => {
    expect(classifySyncFailure(new Error("云端连不上")).kind).toBe("unknown")
    expect(classifySyncFailure(new Error("云端连不上")).message).toBe(MSG_UNKNOWN)
  })

  it("unsupported 会熔断轮询，其他原因不熔断", () => {
    reportSyncFailure(apiError(502, "Bad Gateway"))
    expect(isSyncSuspended()).toBe(false)

    reportSyncFailure(apiError(404, "Not Found"))
    expect(isSyncSuspended()).toBe(true)
    expect(suspendedSyncMessage()).toBe(MSG_UNSUPPORTED)
    // 会话级持久化：刷新页面后还能直接给出原因，不用再撞一次 502
    expect(window.sessionStorage.getItem("zhishi_sync_suspended")).toBe(MSG_UNSUPPORTED)

    const known = getSuspendedFailure()
    expect(known?.kind).toBe("unsupported")
    expect(known?.silent).toBe(true)

    resumeSyncEndpoint()
    expect(isSyncSuspended()).toBe(false)
    expect(window.sessionStorage.getItem("zhishi_sync_suspended")).toBeNull()
    expect(getSuspendedFailure()).toBeNull()
  })

  it("一次成功同步会自动解除熔断", () => {
    reportSyncFailure(apiError(404, "Not Found"))
    expect(isSyncSuspended()).toBe(true)
    reportSyncSuccess()
    expect(isSyncSuspended()).toBe(false)
  })

  it("reportSyncFailure 会广播事件，silent 标记透传给调用方", () => {
    const spy = vi.fn()
    window.addEventListener(SYNC_FAILURE_EVENT, spy)
    reportSyncFailure(apiError(404, "Not Found"))
    const loud = (spy.mock.calls[0][0] as CustomEvent).detail
    expect(loud.silent).toBeUndefined()

    reportSyncFailure(apiError(404, "Not Found"), { silent: true })
    const quiet = (spy.mock.calls[1][0] as CustomEvent).detail
    expect(quiet.silent).toBe(true)
    window.removeEventListener(SYNC_FAILURE_EVENT, spy)
  })
})
