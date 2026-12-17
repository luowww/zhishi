import { fireEvent, render, screen } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { KnowledgeMapView } from "./KnowledgeMapView"
import { buildStageWindow, computeVisibleStageCount } from "./mapMotion"
import type { Diagnosis } from "./useCognitiveDiagnosis"

vi.mock("@/context/UIContext", () => ({
  useUI: () => ({
    tinaOpen: false,
    setTinaContextLabel: vi.fn(),
    openTinaWithPrompt: vi.fn(),
  }),
}))

vi.mock("./api", () => ({
  cognitiveApi: {
    node: vi.fn().mockResolvedValue(null),
  },
}))

const GRAPH = {
  domain: "higher_math",
  domain_label: "高等数学",
  nodes: [
    { id: "higher_math:极限概念", name: "极限概念", mastery: 0.85, visited: true, status: "mastered" as const },
    { id: "higher_math:导数概念", name: "导数概念", mastery: 0.82, visited: true, status: "mastered" as const },
    { id: "higher_math:洛必达法则", name: "洛必达法则", mastery: 0.38, visited: true, status: "risk" as const },
    { id: "higher_math:泰勒公式", name: "泰勒公式", mastery: 0.77, visited: true, status: "familiar" as const },
    { id: "higher_math:多元线性近似", name: "多元线性近似", mastery: null, visited: false, status: "unseen" as const },
  ],
  edges: [
    { source: "higher_math:极限概念", target: "higher_math:洛必达法则" },
    { source: "higher_math:导数概念", target: "higher_math:洛必达法则" },
    { source: "higher_math:洛必达法则", target: "higher_math:泰勒公式" },
    { source: "higher_math:泰勒公式", target: "higher_math:多元线性近似" },
  ],
  next_nodes: [
    { id: "higher_math:洛必达法则", name: "洛必达法则", mastery: 0.38, reason: "前置已掌握", kind: "gap" },
  ],
}

function makeDiagnosis(params = new URLSearchParams("tab=map")): Diagnosis {
  return {
    params,
    change: vi.fn(),
    map: true,
    onlyVisited: false,
    domain: "higher_math",
    selected: { domain: "higher_math", domain_label: "高等数学", mastery_avg: 0.7, node_count: 5, visited_count: 4 },
    related: [{ domain: "higher_math", domain_label: "高等数学", mastery_avg: 0.7, node_count: 5, visited_count: 4 }],
    diagnosed: true,
    items: [],
    refresh: vi.fn(),
    busy: false,
    expire: vi.fn(),
    graph: GRAPH,
    graphLoading: false,
    missing: false,
    graphError: false,
    fallback: false,
    mode: "ok",
    summary: {
      overall_mastery: 0.7,
      global_lvr: 0.1,
      lvr_level: "normal",
      total_steps: 10,
      domain_summary: [],
    },
    tasks: [],
  } as unknown as Diagnosis
}

const originalWidth = window.innerWidth

describe("KnowledgeMapView · 无框 L1 知识地图重构", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: originalWidth })
  })

  it("桌面宽屏默认聚焦「下一步」节点并常驻右侧 1px 细线详情栏，且不渲染列表视图切换", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1280 })
    const d = makeDiagnosis()
    render(
      <MemoryRouter>
        <KnowledgeMapView d={d} tags={[]} />
      </MemoryRouter>,
    )

    expect(screen.getByRole("navigation", { name: "先修阶段" })).toBeInTheDocument()
    expect(screen.getByRole("region", { name: "知识点先修关系" })).toBeInTheDocument()
    const rail = screen.getByRole("complementary", { name: "知识点详情" })
    expect(rail).toHaveTextContent("洛必达法则")
    expect(screen.queryByRole("button", { name: /列表/ })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "泰勒公式" }))
    expect(d.change).toHaveBeenCalledWith({ node: "higher_math:泰勒公式" })
    expect(rail).toHaveTextContent("泰勒公式")
  })

  it("手机端保留阶段进度轴、紧凑画布与底部焦点条，点击「查看详情」拉起详情抽屉", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 390 })
    const d = makeDiagnosis()
    render(
      <MemoryRouter>
        <KnowledgeMapView d={d} tags={[]} />
      </MemoryRouter>,
    )

    expect(screen.getByRole("navigation", { name: "先修阶段" })).toBeInTheDocument()
    expect(screen.getByRole("region", { name: "知识点先修关系" })).toBeInTheDocument()
    expect(screen.queryByRole("complementary", { name: "知识点详情" })).not.toBeInTheDocument()

    const detailBtn = screen.getByRole("button", { name: "查看详情" })
    fireEvent.click(detailBtn)
    expect(d.change).toHaveBeenCalledWith({ node: "higher_math:洛必达法则" })
  })

  it("阶段窗口按画布宽度计算可见列数并居中激活阶段", () => {
    expect(computeVisibleStageCount(960, false)).toBe(5)
    expect(computeVisibleStageCount(680, false)).toBe(4)
    expect(computeVisibleStageCount(390, true)).toBe(3)
    expect(buildStageWindow(6, 2, 4)).toEqual({ start: 0, end: 3, visibleCount: 4 })
    expect(buildStageWindow(6, 5, 4)).toEqual({ start: 2, end: 5, visibleCount: 4 })
  })
})
