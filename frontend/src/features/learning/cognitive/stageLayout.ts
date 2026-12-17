import {
  classify,
  nodeName,
  type Finding,
  type Graph,
  type Point,
  type Edge,
  type Gap,
  type Vulnerability,
  type Violation,
  type Status,
} from "./types"

// Keep stage numbers stable when searches or "仅看已学" hide entire columns.
export function stageLayout(
  graph: Graph,
  onlyVisited = false,
  keyword = "",
  status: Status | "all" = "all",
  selected?: string,
) {
  const incoming = new Map(graph.nodes.map((n) => [n.id, 0]))
  const children = new Map<string, string[]>()
  for (const { source, target } of graph.edges) {
    if (!incoming.has(source) || !incoming.has(target)) continue
    incoming.set(target, incoming.get(target)! + 1)
    const list = children.get(source) ?? []
    list.push(target)
    children.set(source, list)
  }
  const byId = new Map(graph.nodes.map((n) => [n.id, n]))
  const stages: Point[][] = []
  let queue = graph.nodes.filter((n) => incoming.get(n.id) === 0)
  const placed = new Set<string>()
  while (queue.length) {
    stages.push(queue)
    const next: Point[] = []
    for (const { id } of queue) {
      placed.add(id)
      for (const child of children.get(id) ?? []) {
        const count = incoming.get(child)! - 1
        incoming.set(child, count)
        if (!count) next.push(byId.get(child)!)
      }
    }
    queue = next
  }
  // Malformed cyclic components remain reachable in one final group.
  if (placed.size < graph.nodes.length) stages.push(graph.nodes.filter((n) => !placed.has(n.id)))
  const query = keyword.trim().toLowerCase()
  const visible = new Set<string>()
  const columns = stages
    .map((nodes, i) => {
      const all = nodes.filter(
        (n) =>
          (!onlyVisited || classify(n) !== "unseen") &&
          (status === "all" || classify(n) === status) &&
          n.name.toLowerCase().includes(query),
      )
      for (const n of all) visible.add(n.id)
      const shown = all.slice(0, 6)
      const focus = all.find((n) => n.id === selected)
      if (focus && !shown.includes(focus)) shown[5] = focus
      return { number: i + 1, all, shown }
    })
    .filter((c) => c.all.length)
  return { columns, edges: graph.edges.filter((e) => visible.has(e.source) && visible.has(e.target)) }
}

export function focusGraph(graph: Graph, id?: string) {
  const neighbors = new Set([id])
  const mastered = new Set(graph.nodes.filter((n) => classify(n) === "mastered").map((n) => n.id))
  for (const edge of graph.edges) {
    if (edge.source === id) neighbors.add(edge.target)
    if (edge.target === id) neighbors.add(edge.source)
  }
  return {
    dim: (key: string) => !!id && !neighbors.has(key),
    tone: (edge: Edge) =>
      edge.target === id
        ? mastered.has(edge.source)
          ? "success"
          : "danger"
        : edge.source === id
          ? "sea"
          : "line",
  }
}

export function diagnosisModel(
  gaps: Gap[],
  vulnerabilities: Vulnerability[],
  violations: Violation[],
  domain: string,
) {
  const points = new Map<string, Point>()
  const edges = new Map<string, Edge>()
  const findings = new Map<string, Finding>()
  const add = (id: string, name: string, mastery: number | null, score?: Gap) => {
    const prev = points.get(id)
    if (prev && !score) return prev
    const point = {
      id,
      name: nodeName(name || id),
      mastery,
      visited: score?.visited,
      status: score?.status,
      attempts: score?.attempts,
    }
    points.set(id, point)
    return point
  }
  const connect = (source: string, target: string) =>
    edges.set(JSON.stringify([source, target]), { source, target })
  for (const gap of gaps) {
    const n = add(gap.node_id, gap.name, gap.mastery, gap)
    for (const id of gap.prereq_ids ?? []) {
      add(id, nodeName(id), null)
      connect(id, n.id)
    }
    if (classify(n) === "risk")
      findings.set(n.id, {
        ...n,
        domain: gap.domain,
        kind: "risk",
        reason: gap.child_count ? `基础偏弱，影响 ${gap.child_count} 个后续点` : "掌握度偏低，建议再独立练习",
      })
  }
  for (const item of vulnerabilities) {
    const n = points.get(item.node_id) ?? add(item.node_id, item.name, item.mastery, item)
    const weak = item.weak_prereqs ?? []
    for (const p of weak) {
      add(p.node_id, p.name, p.mastery)
      connect(p.node_id, n.id)
    }
    if (classify(n, undefined, true) !== "familiar") continue
    n.status = "familiar"
    findings.set(n.id, {
      ...n,
      domain: item.domain,
      kind: "familiar",
      reason: weak.length
        ? "还需巩固前置 " + weak.map((p) => nodeName(p.name || p.node_id)).join("、")
        : "需要独立复测",
      metric: "脆弱度 " + item.vulnerability_score,
    })
  }
  const blocked = new Map<string, Set<string>>()
  for (const v of [...violations].sort((a, b) => b.gap - a.gap)) {
    const parent = add(v.parent_id, v.parent_name, v.parent_mastery)
    const child = add(v.child_id, v.child_name, v.child_mastery)
    connect(parent.id, child.id)
    if (classify(parent) !== "risk") continue
    const names = blocked.get(parent.id) ?? new Set<string>()
    names.add(child.name)
    blocked.set(parent.id, names)
    findings.set(parent.id, {
      ...parent,
      domain: v.domain || parent.id.split(":")[0],
      kind: "prereq",
      reason: "阻挡后续 " + [...names].join("、"),
      metric: findings.get(parent.id)?.metric ?? "前后掌握度差值 " + v.gap,
    })
  }
  const rank = { prereq: 0, familiar: 1, risk: 2 }
  const items = [...findings.values()].sort((a, b) => rank[a.kind] - rank[b.kind])
  const nodes = [...points.values()].filter(
    (n) => n.id.startsWith(domain + ":") || findings.get(n.id)?.domain === domain,
  )
  const ids = new Set(nodes.map((n) => n.id))
  const graph: Graph = {
    domain,
    nodes,
    edges: [...edges.values()].filter((e) => ids.has(e.source) && ids.has(e.target)),
    next_nodes: [],
  }
  return { items, graph }
}
