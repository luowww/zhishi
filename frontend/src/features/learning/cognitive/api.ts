import { request } from "@/lib/api"
import type { Summary, Gap, Vulnerability, Violation, Graph, Detail, Sync, Check, Status } from "./types"

type Items<T> = { total: number; items: T[] }

export const cognitiveApi = {
  summary: () => request<Summary>("GET", "/api/v1/plugins/tcn/summary"),
  gaps: (domain = "") =>
    request<Items<Gap>>(
      "GET",
      `/api/v1/plugins/tcn/gaps?limit=50&threshold=0.6&domain=${encodeURIComponent(domain)}`,
    ),
  vulnerabilities: (domain = "") =>
    request<Items<Vulnerability>>(
      "GET",
      `/api/v1/plugins/tcn/vulnerabilities?limit=50&domain=${encodeURIComponent(domain)}`,
    ),
  lvr: (domain = "") =>
    request<Pick<Summary, "global_lvr" | "lvr_level"> & { items: Violation[] }>(
      "GET",
      `/api/v1/plugins/tcn/lvr?limit=20&domain=${encodeURIComponent(domain)}`,
    ),
  check: () => request<Check>("POST", "/api/v1/plugins/tcn/check"),
  graph: (domain: string, onlyVisited = false) =>
    request<Graph>(
      "GET",
      `/api/v1/plugins/tcn/graph?domain=${encodeURIComponent(domain)}&only_visited=${onlyVisited ? 1 : 0}`,
    ),
  node: (id: string) => request<Detail>("GET", `/api/v1/plugins/tcn/node?node_id=${encodeURIComponent(id)}`),
  sync: (sessionId?: string) =>
    sessionId
      ? request<Sync>("GET", `/api/v1/plugins/tcn/sync-status?session_id=${encodeURIComponent(sessionId)}`)
      : request<Sync>("GET", "/api/v1/plugins/tcn/sync-status"),
  // Only the verified Tina event may supply an outcome. Opening the conversation is not evidence.
  verify: (node_id: string, outcome: "pass" | "fail" | "uncertain", note?: string) =>
    request<{ ok: boolean; node_id: string; status: Status; mastery: number | null; updated_at: string }>(
      "POST",
      "/api/v1/plugins/tcn/verify",
      { node_id, outcome, evidence_type: "tina_check", note },
    ),
}
