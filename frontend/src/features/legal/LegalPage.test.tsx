import { render, screen } from "@testing-library/react"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { describe, expect, it } from "vitest"

import { LegalPage } from "./LegalPage"

function renderDoc(doc: "terms" | "privacy") {
  return render(
    <MemoryRouter initialEntries={[doc === "terms" ? "/terms" : "/privacy"]}>
      <Routes>
        <Route path="/terms" element={<LegalPage doc="terms" />} />
        <Route path="/privacy" element={<LegalPage doc="privacy" />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe("LegalPage 协议正文", () => {
  it("用户协议渲染 V1.7 全文并保留关键条款", () => {
    renderDoc("terms")

    expect(
      screen.getByRole("heading", { level: 1, name: "竹渐用户服务协议" }),
    ).toBeInTheDocument()
    expect(screen.getAllByText("版本：V1.7").length).toBeGreaterThan(0)
    expect(screen.getByText(/本协议与所附《竹渐积分获取、使用及退款规则》/)).toBeInTheDocument()
    expect(
      screen.getByRole("heading", { level: 2, name: "第一条 协议主体与接受" }),
    ).toBeInTheDocument()
    expect(
      screen.getByText(/公司注册地址：湖南省长沙市岳麓区望城坡街道桐梓坡路589号/),
    ).toBeInTheDocument()
    expect(
      screen.getByRole("heading", { level: 2, name: "第十条 责任、投诉与争议处理" }),
    ).toBeInTheDocument()
  })

  it("隐私政策渲染 V1.7 全文并保留关键条款", () => {
    renderDoc("privacy")

    expect(screen.getByRole("heading", { level: 1, name: "竹渐隐私政策" })).toBeInTheDocument()
    expect(screen.getAllByText("版本：V1.7").length).toBeGreaterThan(0)
    expect(screen.getByText("更新日期：2026年11月6日")).toBeInTheDocument()
    expect(
      screen.getByRole("heading", { level: 2, name: "第六条 模型训练和研究用途" }),
    ).toBeInTheDocument()
    expect(screen.getByText(/经去标识化与脱敏处理的结构化答题结果/)).toBeInTheDocument()
    expect(screen.getByText("第十一条 如何联系我们")).toBeInTheDocument()
  })
})
