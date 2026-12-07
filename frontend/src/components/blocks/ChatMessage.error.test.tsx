import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"

const logoutMock = vi.fn()

vi.mock("@/context/AuthContext", () => ({
  useAuth: () => ({
    logout: logoutMock,
  }),
}))

import { ChatMessage } from "./ChatMessage"

describe("T3 · ChatMessage 报错人话化与 401 引导按钮", () => {
  beforeEach(() => {
    logoutMock.mockReset()
    logoutMock.mockResolvedValue(undefined)
  })

  it("本地 LLM 401 原始 JSON 渲染为人话错误卡并附「前往设置 → 模型配置」链接", () => {
    render(
      <MemoryRouter>
        <ChatMessage
          message={{
            id: "m1",
            role: "assistant",
            time: "12:00",
            content:
              "（出错了：APIRequestFailed: Error code: 401 - {'error': {'message': 'Authentication Fails, Your api key: **** is invalid', 'type': 'authentication_error'}}）",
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

  it("云端网关 401 点击「重新登录」先调 logout() 清会话再跳转 /login", async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={["/chat"]}>
        <Routes>
          <Route
            path="/chat"
            element={
              <ChatMessage
                message={{
                  id: "m2",
                  role: "assistant",
                  time: "12:01",
                  content: "发送失败：网关凭据无效，请退出后重新登录 zhixu：{'detail': 'expired'}",
                }}
              />
            }
          />
          <Route path="/login" element={<div>登录页</div>} />
        </Routes>
      </MemoryRouter>,
    )

    expect(screen.getByRole("alert").textContent).toContain("云端账号登录状态已失效")
    await user.click(screen.getByRole("button", { name: /重新登录/ }))
    await waitFor(() => expect(logoutMock).toHaveBeenCalledTimes(1))
    expect(await screen.findByText("登录页")).toBeInTheDocument()
  })
})
