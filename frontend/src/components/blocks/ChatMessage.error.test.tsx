import { render, screen } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { describe, expect, it } from "vitest"
import { ChatMessage } from "./ChatMessage"

describe("T3 · ChatMessage 报错人话化与 401 引导按钮", () => {
  it("本地 LLM 401 原始 JSON 渲染为人话错误卡并附「前往设置 → 模型配置」链接", () => {
    render(
      <MemoryRouter>
        <ChatMessage
          message={{
            id: "m1",
            role: "assistant",
            content:
              "（出错了：APIRequestFailed: Error code: 401 - {'error': {'message': 'Authentication Fails, Your api key: **** is invalid', 'type': 'authentication_error'}}）",
            created_at: new Date().toISOString(),
          }}
        />
      </MemoryRouter>,
    )

    const alert = screen.getByRole("alert")
    expect(alert.textContent).toContain("AI 模型 API Key 未配置或无效")
    expect(alert.textContent).not.toMatch(/APIRequestFailed|authentication_error/)
    const link = screen.getByRole("link", { name: /前往设置 → 模型配置/ })
    expect(link).toHaveAttribute("href", "/settings#llm")
  })

  it("云端网关 401 渲染「重新登录」引导链接", () => {
    render(
      <MemoryRouter>
        <ChatMessage
          message={{
            id: "m2",
            role: "assistant",
            content: "发送失败：网关凭据无效，请退出后重新登录 zhixu：{'detail': 'expired'}",
            created_at: new Date().toISOString(),
          }}
        />
      </MemoryRouter>,
    )

    expect(screen.getByRole("alert").textContent).toContain("云端账号登录状态已失效")
    expect(screen.getByRole("link", { name: /重新登录/ })).toHaveAttribute("href", "/login")
  })
})
