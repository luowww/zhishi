import { describe, expect, it } from "vitest"
import { ApiError, humanizeError, humanizeStreamErrorText } from "./errors"

describe("T3 · errors.ts 全站报错人话化", () => {
  it("DeepSeek / 本地 LLM 401 原始 JSON 转为中文提示并附「设置 → 模型配置」跳转", () => {
    const raw =
      "APIRequestFailed: Error code: 401 - {'error': {'message': 'Authentication Fails, Your api key: **** is invalid', 'type': 'authentication_error'}}"
    const res = humanizeError(new Error(raw), { status: 401, context: "chat" })
    expect(res.message).toContain("AI 模型 API Key 未配置或无效")
    expect(res.message).not.toMatch(/APIRequestFailed|authentication_error|\{'error'/)
    expect(res.action).toEqual({
      kind: "open_llm_settings",
      label: "前往设置 → 模型配置",
      to: "/settings#llm",
    })
  })

  it("云端网关 401 / 凭据失效转为中文提示并附「重新登录」引导", () => {
    const raw = "网关凭据无效，请退出后重新登录 zhixu：{'detail': 'token expired'}"
    const res = humanizeError(new Error(raw), { status: 401, context: "chat" })
    expect(res.message).toContain("云端账号登录")
    expect(res.message).not.toMatch(/zhixu|token expired/i)
    expect(res.action).toEqual({
      kind: "relogin",
      label: "重新登录",
      to: "/login",
    })
  })

  it("登录页 401 原始英文 JSON 转为「邮箱或密码错误」，保留已有中文错误", () => {
    const rawJson = JSON.stringify({ error: { message: "Invalid credentials" } })
    expect(humanizeError(new Error(rawJson), { status: 401, context: "auth" }).message).toContain(
      "邮箱或密码错误",
    )
    expect(humanizeError(new Error("邮箱或密码错误"), { status: 401, context: "auth" }).message).toBe(
      "邮箱或密码错误",
    )
  })

  it("FastAPI 422 Pydantic 校验数组不暴露原始 JSON", () => {
    const detail = JSON.stringify([
      { type: "value_error", loc: ["body", "email"], msg: "value is not a valid email address" },
    ])
    const res = humanizeError(new Error(detail), { status: 422 })
    expect(res.message).toBe("邮箱格式不对")
    expect(res.message).not.toContain("[{")
  })

  it("网络断开 / HTML 502 / 超时统一转为中文", () => {
    expect(humanizeError(new TypeError("Failed to fetch")).message).toContain("网络连接失败")
    expect(humanizeError(new Error("<html><title>502 Bad Gateway</title></html>"), { status: 502 }).message).toContain(
      "服务暂时不可用",
    )
    const abort = new Error("The operation was aborted")
    abort.name = "AbortError"
    expect(humanizeError(abort).message).toContain("超时")
  })

  it("保留后端已给的清晰中文业务提示（如额度用完、验证码过期），并清理内部代号 zhixu", () => {
    expect(humanizeError(new Error("模型额度用完了，请稍后再试")).message).toBe(
      "模型额度用完了，请稍后再试",
    )
    const zhixuTimeout = humanizeError(new Error("连接 zhixu 超时（15 秒），请稍后重试"))
    expect(zhixuTimeout.message).not.toContain("zhixu")
    expect(zhixuTimeout.message).toContain("云端服务")
  })

  it("humanizeStreamErrorText 识别并转换对话内嵌报错（含后端持久化格式与前端格式）", () => {
    const backendErr =
      "（出错了：APIRequestFailed: Error code: 401 - {'error': {'message': 'Authentication Fails, Your api key: **** is invalid'}}）"
    const res1 = humanizeStreamErrorText(backendErr)
    expect(res1).not.toBeNull()
    expect(res1?.message).toContain("AI 模型 API Key 未配置或无效")
    expect(res1?.action?.to).toBe("/settings#llm")

    const frontendErr = "❌ 发送失败：APIRequestFailed: invalid_api_key"
    const res2 = humanizeStreamErrorText(frontendErr)
    expect(res2?.action?.to).toBe("/settings#llm")

    expect(humanizeStreamErrorText("拉格朗日中值定理要求函数在闭区间连续。")).toBeNull()
    expect(
      humanizeStreamErrorText(
        "The court revoked the company's operating license after the audit, and the document was not authenticated by a notary.",
      ),
    ).toBeNull()
    expect(humanizeStreamErrorText("网关凭据无效，请重新登录")).not.toBeNull()
    expect(humanizeStreamErrorText("APIRequestFailed: invalid_api_key")).not.toBeNull()
  })

  it("ApiError 透传已结构化的 message 与 action", () => {
    const err = new ApiError("AI 模型 API Key 未配置或无效", {
      status: 401,
      action: { kind: "open_llm_settings", label: "前往设置 → 模型配置", to: "/settings#llm" },
    })
    const res = humanizeError(err)
    expect(res.message).toBe("AI 模型 API Key 未配置或无效")
    expect(res.action?.to).toBe("/settings#llm")
  })
})
