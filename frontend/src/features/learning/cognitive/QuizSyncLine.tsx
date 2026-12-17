import { useEffect, useState } from "react"
import { Link } from "react-router-dom"
import { useAuth } from "@/context/AuthContext"
import { checkAccess } from "./useCognitiveDiagnosis"
import { cognitiveApi } from "./api"
import { nodeName, type Sync } from "./types"

export function QuizSyncLine({ sessionId }: { sessionId: string }) {
  const { authPhase, username } = useAuth()
  const [sync, setSync] = useState<Sync | null>()
  useEffect(() => {
    let live = true
    let timer: number | undefined
    async function read(attempt: number) {
      try {
        const data = await cognitiveApi.sync(sessionId)
        if (!live) return
        if (!data.logged_in || data.mode === "paused" || data.mode === "sandbox_restricted") {
          setSync(undefined)
          return
        }
        setSync(data)
        if (data.session_result?.status === "pending" && attempt < 4)
          timer = window.setTimeout(() => void read(attempt + 1), 2000)
      } catch (error) {
        if (!live) return
        const status = (error as { status?: number }).status
        if (status !== 401)
          setSync(status === 404 || status === 501 ? null : ({ logged_in: true, mode: "offline" } as Sync))
      }
    }
    setSync(undefined)
    if (authPhase === "authed")
      checkAccess()
        .then((a) => {
          if (live && a.mode === "ready") void read(0)
        })
        .catch(() => {
          if (live) setSync(undefined)
        })
    return () => {
      live = false
      window.clearTimeout(timer)
    }
  }, [authPhase, username, sessionId])
  if (sync === undefined) return null
  const result = sync?.session_result
  const nodes = result?.updated_nodes ?? []
  return (
    <div role="status" className="mt-3 border-t border-line-light pt-3 text-small text-ink-soft tabular-nums">
      {sync?.mode === "offline" || result?.status === "failed" ? (
        "本次作答已保存到本地，待联网或稍后自动同步。"
      ) : result?.status === "pending" ? (
        "正在同步本次作答到认知诊断…"
      ) : result?.status === "skipped" ? (
        "本次作答已保存到本地，暂无可归类到诊断学科的知识点。"
      ) : result?.status === "synced" && nodes.length ? (
        <>
          已更新「{nodeName(nodes[0].name)}」{nodes.length > 1 ? `等 ${nodes.length} 个知识点` : ""}的状态 ·{" "}
          <Link className="inline-flex min-h-11 items-center text-sea" to="/analytics?tab=overview">
            查看学情 →
          </Link>
        </>
      ) : (
        "本次作答已保存到本地。"
      )}
    </div>
  )
}
