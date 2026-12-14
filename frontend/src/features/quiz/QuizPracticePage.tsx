import { useEffect, useState } from "react"
import { useNavigate } from "react-router-dom"
import { ArrowRight } from "lucide-react"
import { AppShell } from "@/components/layout/AppShell"
import { PageHeader } from "@/components/blocks/PageHeader"
import { Button } from "@/components/ui/button"
import { quizApi } from "@/lib/api"
import { QuizSessionPicker } from "@/features/quiz/QuizSessionPicker"
import type { QuizSessionSummary } from "@/types"

/**
 * 独立刷题页：顶部最显眼的是「继续最近刷题」，下面是历史刷题会话。
 * 已完成的会话折叠起来，默认收起，避免把进行中的会话挤下去。
 */
export function QuizPracticePage() {
  const navigate = useNavigate()
  // 嵌在 Tina 画布 iframe 里时，标题/按钮由画布外壳负责，页面自己不再重复一套
  const embedded = typeof window !== "undefined" && window.self !== window.top
  const [sessions, setSessions] = useState<QuizSessionSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    let cancelled = false
    quizApi
      .listSessionHistory(40)
      .then((res) => {
        if (cancelled) return
        setSessions(res.sessions || [])
        setError(null)
      })
      .catch((err) => {
        if (cancelled) return
        setSessions([])
        setError(err instanceof Error ? err.message : "刷题记录加载失败")
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [reloadKey])

  const retry = () => {
    setLoading(true)
    setReloadKey((k) => k + 1)
  }

  return (
    <AppShell maxWidth={720}>
      {!embedded ? (
        <PageHeader title="刷题" subtitle="接着上次的进度继续，或回看历史会话">
          <Button variant="secondary" size="md" onClick={() => navigate("/library")}>
            去资料
            <ArrowRight className="w-4 h-4" />
          </Button>
        </PageHeader>
      ) : (
        <div className="mb-2 flex justify-end">
          <Button size="md" onClick={() => navigate("/practice")}>
            + 新刷题
          </Button>
        </div>
      )}

      <QuizSessionPicker
        sessions={sessions}
        loading={loading}
        error={error}
        onRetry={retry}
        onPick={(session) =>
          navigate(`/quiz/session?session_id=${encodeURIComponent(session.id)}`)
        }
        onOpenLibrary={() => navigate("/library")}
      />
    </AppShell>
  )
}

