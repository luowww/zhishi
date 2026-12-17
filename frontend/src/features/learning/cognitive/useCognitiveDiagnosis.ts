import { useCallback, useEffect, useMemo, useState } from "react"
import { useSearchParams } from "react-router-dom"
import { useAuth } from "@/context/AuthContext"
import { authApi, systemApi, tasksApi, type PluginsStatus } from "@/lib/api"
import { PLUGINS_CHANGED_EVENT, notifyPluginsChanged } from "@/features/settings/pluginEvents"
import type { DailyTaskItem } from "@/types"
import { cognitiveApi as api } from "./api"
import { diagnosisModel } from "./stageLayout"
import type { Summary, Sync, Graph, Gap, Vulnerability, Violation, Kind } from "./types"

export function findDiagnosis(status: PluginsStatus) {
  return [...(status.builtin ?? []), ...(status.external ?? [])].find((p) => p.plugin_id === "tcn")
}
export async function setDiagnosisEnabled(enabled: boolean) {
  const status = await systemApi.setPluginEnabled("tcn", enabled)
  notifyPluginsChanged()
  return status
}
export function availability(status: PluginsStatus) {
  const plugin = findDiagnosis(status)
  if (!plugin) return "missing"
  if (plugin.state === "failed" || (plugin.state === "blocked" && plugin.enabled !== false))
    return "unavailable"
  if (plugin.enabled === false) return "paused"
  if (plugin.trust === "explicit") return "sandbox"
  return plugin.state === "ready" ? "ready" : "unavailable"
}
export async function checkAccess(): Promise<{
  mode: ReturnType<typeof availability> | "logged_out"
  account?: string | null
}> {
  const mode = availability(await systemApi.getPlugins())
  if (mode !== "ready") return { mode }
  const cloud = await authApi.zhixuStatus()
  if (!cloud.logged_in || cloud.revoked) return { mode: "logged_out" as const }
  return { mode, account: cloud.email }
}
type Mode = ReturnType<typeof availability> | "logged_out" | "offline" | "loading" | "empty"
interface Snapshot {
  mode: Mode
  owner?: string | null
  summary?: Summary
  sync?: Sync
  tasks?: DailyTaskItem[]
  gaps?: Gap[]
  vulnerabilities?: Vulnerability[]
  lvr?: Violation[]
  failures?: Kind[]
  saved?: number
}
const unauthorized = (error: unknown) => (error as { status?: number })?.status === 401
export function useCognitiveDiagnosis() {
  const { authPhase, username } = useAuth()
  const [params, setParams] = useSearchParams()
  const change = (patch: Record<string, string | undefined>) => {
    const next = new URLSearchParams(params)
    for (const [k, v] of Object.entries(patch))
      if (v) next.set(k, v)
      else next.delete(k)
    setParams(next, { replace: true })
  }
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision((n) => n + 1), [])
  useEffect(() => {
    window.addEventListener(PLUGINS_CHANGED_EVENT, refresh)
    return () => window.removeEventListener(PLUGINS_CHANGED_EVENT, refresh)
  }, [refresh])
  const [data, setData] = useState<Snapshot & { identity?: string | null }>({ mode: "loading" })
  const [busy, setBusy] = useState(false)
  const requested = params.get("domain") || ""
  const onlyVisited = params.get("onlyVisited") === "1"
  const map = params.get("tab") === "map"
  const [lookup, setLookup] = useState<{ key: string; graph?: Graph; missing?: boolean; stale?: boolean }>()
  const [expired, setExpired] = useState(false)
  const expire = useCallback(() => {
    setExpired(true)
    setLookup(undefined)
    setData({ mode: "logged_out", identity: username })
  }, [username])

  useEffect(() => {
    let live = true
    if (authPhase !== "authed") {
      setData({ mode: authPhase === "unknown" ? "loading" : "logged_out", identity: username })
      setLookup(undefined)
      return
    }
    function commit(snapshot: Snapshot) {
      if (!live) return
      if (!snapshot.summary) setLookup(undefined)
      setData({ ...snapshot, identity: username })
    }
    async function run() {
      setBusy(true)
      setExpired(false)
      let owner: string | null | undefined
      try {
        const access = await checkAccess()
        if (!live) return
        if (access.mode !== "ready") return commit({ mode: access.mode })
        owner = access.account
        const [summary, sync, gaps, weak, lvr, today] = await Promise.allSettled([
          api.summary(),
          api.sync(),
          api.gaps(),
          api.vulnerabilities(),
          api.lvr(),
          tasksApi.getToday(),
        ])
        if (!live) return
        if ([summary, sync, gaps, weak, lvr].some((r) => r.status === "rejected" && unauthorized(r.reason)))
          return commit({ mode: "logged_out" })
        const info = sync.status === "fulfilled" ? sync.value : undefined
        if (info?.mode === "sandbox_restricted") return commit({ mode: "sandbox" })
        if (info?.mode === "paused") return commit({ mode: "paused" })
        if (info?.logged_in === false) return commit({ mode: "logged_out" })
        if (summary.status === "rejected") throw summary.reason
        const s = summary.value
        if (!Array.isArray(s.domain_summary)) return commit({ mode: "unavailable" })
        const failures: Kind[] = []
        if (gaps.status === "rejected") failures.push("risk")
        if (weak.status === "rejected") failures.push("familiar")
        if (lvr.status === "rejected") failures.push("prereq")
        commit({
          mode:
            info?.mode === "offline" || info?.service_ok === false
              ? "offline"
              : s.total_steps
                ? "ready"
                : "empty",
          owner,
          summary: s,
          sync: info,
          failures,
          saved: Date.now(),
          tasks: today.status === "fulfilled" ? today.value.tasks : [],
          gaps: s.total_steps && gaps.status === "fulfilled" ? gaps.value.items : [],
          vulnerabilities: s.total_steps && weak.status === "fulfilled" ? weak.value.items : [],
          lvr: s.total_steps && lvr.status === "fulfilled" ? lvr.value.items : [],
        })
      } catch (error) {
        if (!live) return
        if (unauthorized(error)) return commit({ mode: "logged_out" })
        setData((prev) =>
          prev.identity === username && owner && prev.owner === owner
            ? { ...prev, mode: "offline" }
            : { mode: "offline", identity: username },
        )
      } finally {
        if (live) setBusy(false)
      }
    }
    void run()
    return () => {
      live = false
    }
  }, [authPhase, username, revision])

  const snapshot: Snapshot = data.identity === username ? data : { mode: "loading" }
  const { summary } = snapshot
  const related = useMemo(
    () =>
      summary?.domain_summary.filter(
        (d) => d.user_related || (summary.total_steps > 0 && (d.visited_count > 0 || d.total_steps)),
      ) ?? [],
    [summary],
  )
  const selected = related.find((d) => d.domain === requested)
  const domain = selected?.domain ?? related[0]?.domain ?? ""
  const model = useMemo(
    () => diagnosisModel(snapshot.gaps ?? [], snapshot.vulnerabilities ?? [], snapshot.lvr ?? [], domain),
    [snapshot, domain],
  )
  const key = JSON.stringify([username, snapshot.owner, domain, onlyVisited, summary?.total_steps === 0])
  useEffect(() => {
    if (!domain || !summary || expired) return
    let live = true
    api
      .graph(domain, onlyVisited)
      .then((graph) => {
        if (!Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) throw new Error("图谱暂不可用")
        if (live)
          setLookup({
            key,
            graph: summary.total_steps
              ? graph
              : {
                  ...graph,
                  nodes: graph.nodes.map((n) => ({
                    ...n,
                    visited: false,
                    mastery: null,
                    status: "unseen" as const,
                  })),
                  next_nodes: [],
                },
          })
      })
      .catch((error) => {
        if (!live) return
        if (unauthorized(error)) return expire()
        const missing = [404, 501].includes(error?.status)
        setLookup((prev) =>
          !missing && prev?.key === key && prev.graph ? { ...prev, stale: true } : { key, missing },
        )
      })
    return () => {
      live = false
    }
  }, [domain, summary, onlyVisited, key, expired, expire])
  const graphResult = lookup?.key === key ? lookup : undefined
  const items = model.items.filter(
    (i) => (!selected || i.domain === selected.domain) && related.some((d) => d.domain === i.domain),
  )
  const diagnosed = !!summary?.total_steps && !!domain
  return {
    ...snapshot,
    params,
    change,
    map,
    onlyVisited,
    domain,
    selected,
    related,
    diagnosed,
    items,
    refresh,
    busy,
    expire,
    graph: graphResult?.graph ?? model.graph,
    graphLoading: !!domain && !graphResult,
    missing: graphResult?.missing,
    graphError: !!graphResult && !graphResult.missing && (!graphResult.graph || !!graphResult.stale),
    fallback: !graphResult?.graph,
  }
}
export type Diagnosis = ReturnType<typeof useCognitiveDiagnosis>
