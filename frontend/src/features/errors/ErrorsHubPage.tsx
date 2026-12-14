import { useEffect, useMemo, useState } from "react"
import { useNavigate } from "react-router-dom"
import { ChevronRight, Loader2, Play, RotateCcw, Sparkles } from "lucide-react"
import { toast } from "sonner"
import { AppShell } from "@/components/layout/AppShell"
import { Switch } from "@/components/ui/switch"
import { Skeleton } from "@/components/ui/skeleton"
import { analyticsApi, quizApi, trainingApi } from "@/lib/api"
import { getBlankRedoPref, setBlankRedoPref } from "@/lib/blankRedo"
import { formatAccuracy } from "@/lib/utils"
import type { QuizSessionSummary, TagStatsResult } from "@/types"

type ErrorTab = "全部" | "进行中" | "已完成"

/**
 * 新版「错题与复测」一级入口（02.05.02 · 100% 真实后端接口 + 纯前端空白二刷开关）：
 * - 对接真实 quizApi.listSessionHistory / createSession(filter="wrong") / analyticsApi.getTagStats / trainingApi.startTargeted
 * - 纯前端真实可用「空白二刷」偏好开关，零假按钮、零占位假数据
 */
export function ErrorsHubPage() {
  const navigate = useNavigate()
  const [blankRedo, setBlankRedo] = useState(() => getBlankRedoPref())
  const [tab, setTab] = useState<ErrorTab>("全部")
  const [sessions, setSessions] = useState<QuizSessionSummary[]>([])
  const [tagStats, setTagStats] = useState<TagStatsResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [reloadTick, setReloadTick] = useState(0)
  const [startingWrong, setStartingWrong] = useState(false)
  const [startingTargeted, setStartingTargeted] = useState(false)

  const sessionUrl = (sessionId: string) =>
    `/quiz/session?session_id=${encodeURIComponent(sessionId)}${blankRedo ? "&blank=1" : ""}`

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    Promise.all([
      quizApi.listSessionHistory(40),
      analyticsApi.getTagStats().catch(() => null),
    ])
      .then(([hist, tags]) => {
        if (cancelled) return
        setSessions(hist.sessions || [])
        setTagStats(tags)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setLoadError(err instanceof Error ? err.message : "复测记录加载失败")
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [reloadTick])

  const toggleBlankRedo = (next: boolean) => {
    setBlankRedo(next)
    setBlankRedoPref(next)
    toast.success(next ? "已开启空白二刷：复测时默认遮蔽上次笔迹与解析" : "已关闭空白二刷：复测时直接展示历史解析")
  }

  const startWrongRedo = async () => {
    if (startingWrong) return
    setStartingWrong(true)
    try {
      const res = await quizApi.createSession({
        filter: "wrong",
        title: blankRedo ? "错题空白二刷" : "错题复测",
        count: 10,
      })
      const sid = res?.session_id || res?.id || res?.session?.id
      if (sid) {
        navigate(sessionUrl(String(sid)))
      } else {
        toast.info("目前没有待重做的历史错题，先去资料里刷一组题吧")
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "暂时没有可重做的错题记录")
    } finally {
      setStartingWrong(false)
    }
  }

  const startTargetedTraining = async () => {
    if (startingTargeted) return
    setStartingTargeted(true)
    try {
      const res = await trainingApi.startTargeted()
      const sid = (res as { session_id?: string })?.session_id
      navigate(sid ? `/training/targeted/${encodeURIComponent(sid)}` : "/training/targeted")
    } catch {
      navigate("/training/targeted")
    } finally {
      setStartingTargeted(false)
    }
  }

  const weakTags = useMemo(() => {
    const items = tagStats?.by_tag || []
    return items
      .map((t) => {
        const total = t.correct_count + t.wrong_count + t.unknown_count
        const acc = total > 0 ? t.correct_count / total : 1
        return { tag: t.tag, total, accuracy: acc }
      })
      .filter((t) => t.total > 0)
      .sort((a, b) => a.accuracy - b.accuracy)
      .slice(0, 6)
  }, [tagStats])

  const filteredSessions = useMemo(() => {
    return sessions.filter((s) => {
      if (tab === "进行中") return s.status !== "completed"
      if (tab === "已完成") return s.status === "completed"
      return true
    })
  }, [sessions, tab])

  return (
    <AppShell maxWidth={920} mobileSurface="grouped">
      {/* ================= 移动端原生 iOS 26 视图 (<md) ================= */}
      <div className="space-y-4 md:hidden">
        <div className="flex items-end justify-between px-1 pt-1">
          <div>
            <div className="text-[12.5px] font-medium text-ink-disabled">错题专项重做与历史会话</div>
            <h1 className="mt-0.5 text-[30px] font-bold leading-[1.15] tracking-[-0.028em] text-ink">
              错题与复测
            </h1>
          </div>
          <button
            type="button"
            onClick={() => toggleBlankRedo(!blankRedo)}
            className={
              blankRedo
                ? "flex h-[36px] items-center gap-1.5 rounded-full border border-sea/25 bg-sea-subtle px-3 text-[12px] font-medium text-sea"
                : "flex h-[36px] items-center gap-1.5 rounded-full border border-line-light bg-ios-card px-3 text-[12px] font-medium text-ink-soft"
            }
          >
            <span
              className="h-1.5 w-1.5 rounded-full"
              style={{ backgroundColor: blankRedo ? "var(--action-bg)" : "var(--ink-disabled)" }}
            />
            空白二刷
          </button>
        </div>

        {/* 主操作双按钮 */}
        <div className="grid grid-cols-2 gap-2.5">
          <button
            type="button"
            disabled={startingWrong}
            onClick={() => void startWrongRedo()}
            className="flex h-[44px] items-center justify-center gap-1.5 rounded-[14px] bg-action text-[14px] font-medium text-action-foreground active:scale-[0.98] disabled:opacity-50"
          >
            {startingWrong ? <Loader2 className="h-4 w-4 animate-spin" /> : <RotateCcw className="h-4 w-4" />}
            开始错题复测
          </button>
          <button
            type="button"
            disabled={startingTargeted}
            onClick={() => void startTargetedTraining()}
            className="flex h-[44px] items-center justify-center gap-1.5 rounded-[14px] bg-sea-subtle text-[14px] font-medium text-sea active:scale-[0.98] disabled:opacity-50"
          >
            <Sparkles className="h-4 w-4" />
            薄弱点针对练
          </button>
        </div>

        {/* 分段筛选 */}
        <div className="ios-scroll flex items-center gap-1.5 overflow-x-auto pb-1">
          {(["全部", "进行中", "已完成"] as ErrorTab[]).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => setTab(t)}
              className={
                tab === t
                  ? "shrink-0 rounded-full bg-action px-3.5 py-1.5 text-[12.5px] font-medium text-action-foreground"
                  : "shrink-0 rounded-full border border-line-light bg-ios-card px-3.5 py-1.5 text-[12.5px] font-medium text-ink-soft"
              }
            >
              {t}
            </button>
          ))}
        </div>

        {/* 分离式圆角卡片 */}
        <div className="space-y-2.5">
          {loading ? (
            <>
              <Skeleton className="h-24 w-full rounded-[20px]" />
              <Skeleton className="h-24 w-full rounded-[20px]" />
            </>
          ) : filteredSessions.length === 0 ? (
            <div className="rounded-[20px] border border-line-light bg-ios-card p-6 text-center">
              <div className="text-[14.5px] font-medium text-ink">还没有刷题或错题记录</div>
              <p className="mt-1 text-[12.5px] text-ink-disabled">去「资料」选一份讲义或真题开始练习后，错题会自动归集到这里。</p>
            </div>
          ) : (
            filteredSessions.map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => navigate(sessionUrl(s.id))}
                className="block w-full rounded-[20px] border border-line-light bg-ios-card p-4 text-left transition-transform active:scale-[0.985]"
              >
                <div className="flex items-center justify-between text-[12px]">
                  <span className="text-ink-disabled">{s.status === "completed" ? "已完成" : "进行中"}</span>
                  <span className="font-mono font-medium tabular-nums text-success">
                    {s.answered_count ?? 0} / {s.total_questions ?? 0} 题
                  </span>
                </div>
                <div className="mt-1.5 text-[15px] font-medium leading-snug text-ink">
                  {s.title || "练习会话"}
                </div>
                <div className="mt-2.5 flex items-center justify-between text-[12px] text-ink-disabled">
                  <span className="truncate pr-2">
                    {s.document_name || "综合题库"}
                  </span>
                  <span className="flex items-center gap-0.5 text-sea font-medium">
                    {blankRedo ? "空白二刷" : "查看重做"}
                    <ChevronRight className="h-3.5 w-3.5" />
                  </span>
                </div>
              </button>
            ))
          )}
        </div>
      </div>

      {/* ================= 桌面端无框视图 (md+) ================= */}
      <div className="hidden py-4 md:block">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-[26px] font-semibold tracking-[-0.02em] text-ink">错题与复测</h1>
            <p className="mt-1 text-[13px] text-ink-disabled">
              聚合历史错题、薄弱考点与近期练习记录，支持开启空白二刷独立重做。
            </p>
          </div>
          <div className="flex items-center gap-2.5">
            <label className="flex h-[34px] cursor-pointer items-center gap-2 rounded-full border border-line-light bg-surface-subtle px-3.5 text-[12.5px] text-ink-soft">
              <span>空白二刷</span>
              <Switch checked={blankRedo} onCheckedChange={toggleBlankRedo} aria-label="空白二刷" />
            </label>
            <button
              type="button"
              disabled={startingTargeted}
              onClick={() => void startTargetedTraining()}
              className="flex h-[34px] items-center gap-1.5 rounded-full border border-line-strong bg-surface px-3.5 text-[12.5px] font-medium text-ink transition-colors hover:bg-hover-soft"
            >
              <Sparkles className="h-3.5 w-3.5 text-sea" />
              薄弱点针对训练
            </button>
            <button
              type="button"
              disabled={startingWrong}
              onClick={() => void startWrongRedo()}
              className="flex h-[34px] items-center gap-1.5 rounded-full bg-action px-4 text-[12.5px] font-medium text-action-foreground transition-transform active:scale-[0.97] disabled:opacity-50"
            >
              {startingWrong ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
              开始错题复测
            </button>
          </div>
        </div>

        {/* 薄弱考点快速定位行（真实 analyticsApi.getTagStats） */}
        {weakTags.length > 0 && (
          <div className="mt-5 rounded-xl border border-line-light bg-surface-subtle p-4">
            <div className="mb-2.5 text-[12px] font-medium text-ink-disabled">
              近期正确率偏低的考点（点击直接开专项复测）
            </div>
            <div className="flex flex-wrap gap-2">
              {weakTags.map((t) => (
                <button
                  key={t.tag}
                  type="button"
                  onClick={async () => {
                    try {
                      const res = await quizApi.createSession({
                        tags: [t.tag],
                        title: `薄弱考点复测 · ${t.tag}`,
                        count: 8,
                      })
                      const sid = res?.session_id || res?.id || res?.session?.id
                      if (sid) {
                        navigate(sessionUrl(String(sid)))
                      }
                    } catch {
                      toast.info(`「${t.tag}」暂无可抽取题目`)
                    }
                  }}
                  className="inline-flex items-center gap-2 rounded-full border border-line-light bg-surface px-3 py-1 text-[12.5px] transition-colors hover:bg-hover-soft"
                >
                  <span className="font-medium text-ink">{t.tag}</span>
                  <span className="font-mono text-[11.5px] tabular-nums text-ember">
                    {formatAccuracy(t.accuracy)}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* 轻筛选 */}
        <div className="mt-5 flex items-center gap-1 text-[13px]">
          {(["全部", "进行中", "已完成"] as ErrorTab[]).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => setTab(t)}
              className={
                tab === t
                  ? "rounded-full bg-hover-soft px-3 py-1 font-medium text-ink"
                  : "rounded-full px-3 py-1 text-ink-soft transition-colors hover:text-ink"
              }
            >
              {t}
            </button>
          ))}
        </div>

        {loadError && (
          <div className="mt-4 flex items-center justify-between rounded-xl border border-danger/25 bg-danger-soft px-4 py-2.5 text-[13px] text-danger">
            <span>{loadError}</span>
            <button
              type="button"
              onClick={() => setReloadTick((n) => n + 1)}
              className="rounded-full bg-surface px-3 py-1 text-[12px] font-medium text-ink"
            >
              重试
            </button>
          </div>
        )}

        {/* 历史刷题与错题复测发丝线列表 */}
        <div className="mt-4">
          {loading ? (
            <div className="space-y-2.5">
              <Skeleton className="h-14 w-full rounded-xl" />
              <Skeleton className="h-14 w-full rounded-xl" />
            </div>
          ) : filteredSessions.length === 0 ? (
            <div className="rounded-2xl border border-line-light bg-surface-subtle py-12 text-center">
              <div className="text-[15px] font-medium text-ink">暂无复测记录</div>
              <p className="mt-1 text-[13px] text-ink-disabled">
                在「资料与试卷」里完成一组刷题后，错题与练习记录会自动汇聚到这里。
              </p>
            </div>
          ) : (
            filteredSessions.map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => navigate(sessionUrl(s.id))}
                className="group flex w-full cursor-pointer items-center justify-between border-b border-line-light px-3.5 py-3.5 text-left transition-colors hover:bg-hover-soft/70"
              >
                <div className="min-w-0 pr-4">
                  <div className="truncate text-[14px] font-medium text-ink">{s.title || "练习会话"}</div>
                  <div className="mt-1 flex items-center gap-2.5 text-[12px] text-ink-disabled">
                    <span>{s.status === "completed" ? "已完成" : "进行中"}</span>
                    <span>·</span>
                    <span className="tabular-nums">
                      已答 {s.answered_count ?? 0} / {s.total_questions ?? 0} 题
                    </span>
                    {s.document_name && (
                      <>
                        <span>·</span>
                        <span className="truncate">{s.document_name}</span>
                      </>
                    )}
                  </div>
                </div>
                <span className="shrink-0 rounded-lg bg-sea-subtle px-2.5 py-1 text-[12px] font-medium text-sea opacity-80 transition-opacity group-hover:opacity-100">
                  {blankRedo ? "空白二刷" : "继续查看"}
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </AppShell>
  )
}
