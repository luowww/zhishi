import { describe, expect, it } from "vitest"

import {
  buildGraphLayout,
  estimateTextWidth,
  fitToViewport,
  truncateToWidth,
  worldToScreen,
  zoomAt,
  type GraphBuildInput,
  type GraphLayout,
  type GraphNode,
} from "./layout"

function nodeRect(node: GraphNode) {
  return {
    left: node.x,
    right: node.x + node.w,
    top: node.y,
    bottom: node.y + node.h,
  }
}

/** 严格重叠判定（边缘刚好贴住不算重叠） */
function overlaps(a: GraphNode, b: GraphNode): boolean {
  const ra = nodeRect(a)
  const rb = nodeRect(b)
  return ra.left < rb.right && rb.left < ra.right && ra.top < rb.bottom && rb.top < ra.bottom
}

const SAMPLE: GraphBuildInput = {
  title: "数据结构与算法",
  chapters: [
    { id: "c1", title: "线性结构", keyPoints: ["数组", "链表", "栈与队列"] },
    { id: "c2", title: "树", keyPoints: ["二叉搜索树", "堆"] },
    { id: "c3", title: "图", keyPoints: [] },
  ],
}

function expectNoOverlap(layout: GraphLayout) {
  for (let i = 0; i < layout.nodes.length; i++) {
    for (let j = i + 1; j < layout.nodes.length; j++) {
      expect(
        overlaps(layout.nodes[i], layout.nodes[j]),
        `节点 ${layout.nodes[i].id} 与 ${layout.nodes[j].id} 重叠`,
      ).toBe(false)
    }
  }
}

describe("buildGraphLayout", () => {
  it("生成根 / 章 / 知识点三层节点与完整连线", () => {
    const layout = buildGraphLayout(SAMPLE)
    expect(layout.nodes.filter((n) => n.kind === "root")).toHaveLength(1)
    expect(layout.nodes.filter((n) => n.kind === "chapter")).toHaveLength(3)
    expect(layout.nodes.filter((n) => n.kind === "point")).toHaveLength(5)
    // 章：3 条根→章；知识点：5 条章→知识点
    expect(layout.edges).toHaveLength(8)
    expect(layout.edges.filter((e) => e.kind === "root-chapter")).toHaveLength(3)
    expect(layout.edges.filter((e) => e.kind === "chapter-point")).toHaveLength(5)
    // id 唯一
    expect(new Set(layout.nodes.map((n) => n.id)).size).toBe(layout.nodes.length)
    expect(new Set(layout.edges.map((e) => e.id)).size).toBe(layout.edges.length)
  })

  it("所有节点互不重叠", () => {
    expectNoOverlap(buildGraphLayout(SAMPLE))
  })

  it("大量节点（长图）也不重叠", () => {
    const big: GraphBuildInput = {
      title: "一本很厚的书",
      chapters: Array.from({ length: 12 }, (_, ci) => ({
        id: `c-${ci}`,
        title: `第 ${ci + 1} 章：一个很长很长的章节标题用于测试截断`,
        keyPoints: Array.from({ length: 6 }, (_, pi) => `知识点 ${ci + 1}-${pi + 1}`),
      })),
    }
    const layout = buildGraphLayout(big)
    expect(layout.nodes).toHaveLength(1 + 12 + 12 * 6)
    expect(layout.edges).toHaveLength(12 + 12 * 6)
    expectNoOverlap(layout)
  })

  it("每条边都从父节点右边缘连到子节点左边缘，且非根节点恰好一条入边", () => {
    const layout = buildGraphLayout(SAMPLE)
    const byId = new Map(layout.nodes.map((n) => [n.id, n]))
    const incoming = new Map<string, number>()

    for (const edge of layout.edges) {
      const from = byId.get(edge.from)
      const to = byId.get(edge.to)
      expect(from, `边 ${edge.id} 的起点节点存在`).toBeTruthy()
      expect(to, `边 ${edge.id} 的终点节点存在`).toBeTruthy()
      if (!from || !to) continue
      expect(edge.x1).toBeCloseTo(from.x + from.w, 6)
      expect(edge.y1).toBeCloseTo(from.y + from.h / 2, 6)
      expect(edge.x2).toBeCloseTo(to.x, 6)
      expect(edge.y2).toBeCloseTo(to.y + to.h / 2, 6)
      incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1)
    }

    for (const node of layout.nodes) {
      if (node.kind === "root") {
        expect(incoming.get(node.id) ?? 0).toBe(0)
      } else {
        expect(incoming.get(node.id), `节点 ${node.id} 有且只有一条入边`).toBe(1)
      }
    }
  })

  it("章节点与自己的知识点块垂直居中对齐", () => {
    const layout = buildGraphLayout(SAMPLE)
    const chapter = layout.nodes.find((n) => n.kind === "chapter" && n.chapterIndex === 1)
    const points = layout.nodes.filter((n) => n.kind === "point" && n.chapterIndex === 1)
    expect(chapter).toBeTruthy()
    expect(points).toHaveLength(2)
    const chapterCenter = (chapter?.y ?? 0) + (chapter?.h ?? 0) / 2
    const firstCenter = points[0].y + points[0].h / 2
    const lastCenter = points[points.length - 1].y + points[points.length - 1].h / 2
    expect((firstCenter + lastCenter) / 2).toBeCloseTo(chapterCenter, 6)
  })

  it("包围盒覆盖全部节点", () => {
    const layout = buildGraphLayout(SAMPLE)
    for (const node of layout.nodes) {
      expect(node.x).toBeGreaterThanOrEqual(layout.bounds.minX)
      expect(node.y).toBeGreaterThanOrEqual(layout.bounds.minY)
      expect(node.x + node.w).toBeLessThanOrEqual(layout.bounds.maxX)
      expect(node.y + node.h).toBeLessThanOrEqual(layout.bounds.maxY)
    }
    expect(layout.bounds.width).toBe(layout.bounds.maxX - layout.bounds.minX)
    expect(layout.bounds.height).toBe(layout.bounds.maxY - layout.bounds.minY)
    expect(layout.bounds.width).toBeGreaterThan(0)
    expect(layout.bounds.height).toBeGreaterThan(0)
  })

  it("相同输入得到完全相同的布局（复位/测试可复现）", () => {
    expect(buildGraphLayout(SAMPLE)).toEqual(buildGraphLayout(SAMPLE))
  })

  it("没有章节时只有根节点", () => {
    const layout = buildGraphLayout({ title: "空书", chapters: [] })
    expect(layout.nodes).toHaveLength(1)
    expect(layout.nodes[0].kind).toBe("root")
    expect(layout.edges).toHaveLength(0)
    expect(layout.bounds.width).toBe(layout.nodes[0].w)
    expect(layout.bounds.height).toBe(layout.nodes[0].h)
  })

  it("章节没有知识点时只画章节点", () => {
    const layout = buildGraphLayout({
      title: "只有目录",
      chapters: [{ id: "c1", title: "第一章", keyPoints: [] }],
    })
    expect(layout.nodes).toHaveLength(2)
    expect(layout.edges).toHaveLength(1)
    expect(layout.edges[0].kind).toBe("root-chapter")
  })

  it("超长标题被截断且节点文本不溢出卡片", () => {
    const layout = buildGraphLayout({
      title: "这是一个特别特别特别特别长的书名需要被截断",
      chapters: [
        {
          id: "c1",
          title: "这是一个特别特别特别特别长的章节标题",
          keyPoints: ["这是一个特别特别特别特别长的知识点名称"],
        },
      ],
    })
    const root = layout.nodes.find((n) => n.kind === "root")
    const chapter = layout.nodes.find((n) => n.kind === "chapter")
    const point = layout.nodes.find((n) => n.kind === "point")
    expect(root?.label.endsWith("…")).toBe(true)
    expect(chapter?.label.endsWith("…")).toBe(true)
    expect(point?.label.endsWith("…")).toBe(true)
    // 保留完整文本给气泡 / title
    expect(root?.fullText).toBe("这是一个特别特别特别特别长的书名需要被截断")
    expect(point?.fullText).toBe("这是一个特别特别特别特别长的知识点名称")
    for (const node of layout.nodes) {
      expect(estimateTextWidth(node.label, 13.5)).toBeLessThanOrEqual(node.w)
    }
  })
})

describe("文本宽度估算与截断", () => {
  it("CJK 比拉丁字符更宽", () => {
    expect(estimateTextWidth("知识图谱", 12)).toBeGreaterThan(estimateTextWidth("graph", 12))
  })

  it("短文本保持不变", () => {
    expect(truncateToWidth("  短标题  ", 120, 12)).toBe("短标题")
  })

  it("截断后宽度不超过限制", () => {
    const text = "这是一个非常非常长的知识点标题需要被截断"
    const clipped = truncateToWidth(text, 80, 12)
    expect(clipped.endsWith("…")).toBe(true)
    expect(estimateTextWidth(clipped, 12)).toBeLessThanOrEqual(80)
    expect(text.startsWith(clipped.slice(0, -1))).toBe(true)
  })
})

describe("fitToViewport", () => {
  it("把整张图放进视口并水平居中", () => {
    const layout = buildGraphLayout({
      title: "大型图谱",
      chapters: Array.from({ length: 8 }, (_, ci) => ({
        id: `c-${ci}`,
        title: `第 ${ci + 1} 章`,
        keyPoints: ["知识点 A", "知识点 B", "知识点 C", "知识点 D"],
      })),
    })
    const viewport = { width: 900, height: 600 }
    const view = fitToViewport(layout.bounds, viewport, {
      padding: 24,
      topInset: 48,
      bottomInset: 20,
    })

    expect(view.scale).toBeGreaterThan(0)
    for (const node of layout.nodes) {
      const screen = worldToScreen(node, view)
      const right = screen.x + node.w * view.scale
      const bottom = screen.y + node.h * view.scale
      expect(screen.x).toBeGreaterThanOrEqual(0)
      expect(right).toBeLessThanOrEqual(viewport.width + 1e-6)
      expect(screen.y).toBeGreaterThanOrEqual(48 - 1e-6)
      expect(bottom).toBeLessThanOrEqual(viewport.height - 20 + 1e-6)
    }
    // 水平居中
    const left = layout.bounds.minX * view.scale + view.x
    const right = layout.bounds.maxX * view.scale + view.x
    expect((left + right) / 2).toBeCloseTo(viewport.width / 2, 6)
  })

  it("小图不会无限放大（默认上限 1.1）", () => {
    const layout = buildGraphLayout({ title: "小图", chapters: [] })
    const view = fitToViewport(layout.bounds, { width: 1200, height: 800 })
    expect(view.scale).toBeCloseTo(1.1, 6)
  })

  it("超大图被最小缩放兜底（默认 0.2）", () => {
    const layout = buildGraphLayout({
      title: "超大图",
      chapters: Array.from({ length: 40 }, (_, ci) => ({
        id: `c-${ci}`,
        title: `第 ${ci + 1} 章`,
        keyPoints: Array.from({ length: 10 }, (_, pi) => `知识点 ${ci}-${pi}`),
      })),
    })
    const view = fitToViewport(layout.bounds, { width: 500, height: 400 })
    expect(view.scale).toBeCloseTo(0.2, 6)
  })
})

describe("zoomAt", () => {
  it("以光标为锚点缩放，锚点下的世界坐标不动", () => {
    const view = { x: 40, y: 20, scale: 1 }
    const px = 100
    const py = 80
    const worldBefore = { x: (px - view.x) / view.scale, y: (py - view.y) / view.scale }
    const next = zoomAt(view, 2, px, py)
    expect(next.scale).toBeCloseTo(2, 6)
    expect((px - next.x) / next.scale).toBeCloseTo(worldBefore.x, 6)
    expect((py - next.y) / next.scale).toBeCloseTo(worldBefore.y, 6)
  })

  it("缩放有上下限，无变化时返回原对象", () => {
    const view = { x: 10, y: 10, scale: 2.5 }
    expect(zoomAt(view, 10, 0, 0).scale).toBeCloseTo(2.6, 6)
    const small = { x: 0, y: 0, scale: 0.21 }
    expect(zoomAt(small, 0.01, 0, 0).scale).toBeCloseTo(0.2, 6)
    expect(zoomAt(view, 1, 0, 0)).toBe(view)
  })
})
