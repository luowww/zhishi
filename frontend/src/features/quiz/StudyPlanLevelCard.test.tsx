import { fireEvent, render, screen, within } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { StudyPlanLevelCard } from "./StudyPlanLevelCard"
import type { StudyPlanLevel } from "@/types"

/**
 * 回归：展开「你需要掌握的点」时，每一条要显示**它自己的**详细说明。
 * 之前 details 没生成，展开会退回整关共用的 tip —— 于是每一条展开都是同一句话。
 */
const level = {
  index: 0,
  knowledge_point: {
    title: "数列与子列",
    points: ["数列本质是整标函数", "子列下标严格递增"],
    details: ["第一条的展开说明，关键是 **下标递增**", "第二条的展开说明，反例 x_n=(-1)^n"],
    tip: "整关共用的提示",
    doubts: [],
  },
  question_ids: ["q1"],
} as unknown as StudyPlanLevel

const noop = () => {}

describe("StudyPlanLevelCard", () => {
  it("展开每一条显示各自的详细说明", () => {
    render(<StudyPlanLevelCard level={level} levelIndex={0} onRemembered={noop} onAsk={noop} />)

    fireEvent.click(screen.getByText("数列本质是整标函数"))
    let detail = within(screen.getByTestId("point-detail"))
    expect(detail.getByText(/第一条的展开说明/)).toBeInTheDocument()
    expect(detail.queryByText(/第二条的展开说明/)).not.toBeInTheDocument()

    fireEvent.click(screen.getByText("子列下标严格递增"))
    detail = within(screen.getByTestId("point-detail"))
    expect(detail.getByText(/第二条的展开说明/)).toBeInTheDocument()
    expect(detail.queryByText(/第一条的展开说明/)).not.toBeInTheDocument()
  })

  it("关键词用粗体渲染（前端再标橙）", () => {
    const { container } = render(
      <StudyPlanLevelCard level={level} levelIndex={0} onRemembered={noop} onAsk={noop} />,
    )
    fireEvent.click(screen.getByText("数列本质是整标函数"))
    const strong = container.querySelector('[data-testid="point-detail"] .md-emphasis strong')
    expect(strong?.textContent).toBe("下标递增")
  })

  it("没有详细说明时给提示，展开区里不出现整关共用的 tip", () => {
    const bare = {
      index: 0,
      knowledge_point: { title: "标题", points: ["只有要点"], tip: "整关共用的提示", doubts: [] },
      question_ids: ["q1"],
    } as unknown as StudyPlanLevel
    render(<StudyPlanLevelCard level={bare} levelIndex={0} onRemembered={noop} onAsk={noop} />)

    fireEvent.click(screen.getByText("只有要点"))
    const detail = within(screen.getByTestId("point-detail"))
    expect(detail.getByText(/还没有详细说明/)).toBeInTheDocument()
    expect(detail.queryByText(/整关共用的提示/)).not.toBeInTheDocument()
  })
})
