import { useEffect, useRef, useState } from "react"
import { useLocation, useNavigate } from "react-router-dom"

import { reportsApi, trainingApi } from "@/lib/api"
import type { LearningReport, TargetedTrainingActiveSession } from "@/types"

/** 学习报告二级页；进度页的入口与生成成功后的落点都指向这里。 */
export const LEARNING_REPORT_ROUTE = "/analytics/report"

/** 报告 id 在列表接口里可能落在 report_id 或 id，统一取一次。 */
export function reportIdOf(report: LearningReport | null | undefined): string | undefined {
  if (!report || typeof report !== "object") return undefined
  const id = report.report_id || report.id
  return typeof id === "string" && id.trim() ? id : undefined
}

export function formatReportTime(value?: string | null): string {
  if (!value) return "—"
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })
}

/** 报告正文：优先完整 Markdown，其次 summary 兜底，不截断。 */
export function reportContent(report: LearningReport | null | undefined): string {
  if (!report) return ""
  const text = report.content_md || report.content || report.summary || ""
  return typeof text === "string" && text.trim() ? text : "报告已生成，可开始针对训练。"
}

/**
 * 入口卡摘要：优先后端 summary，其次取正文里第一个真正的段落。
 *
 * 报告开头往往是「标题 + 概览表格」，直接把全文压平会把两者拼成一句话，
 * 读起来是碎的；这里跳过标题、表格、引用、列表与代码块。
 */
export function reportExcerpt(report: LearningReport | null | undefined, limit = 120): string {
  const summary = typeof report?.summary === "string" ? report.summary.trim() : ""
  const text = cleanInline(summary || firstParagraph(reportContent(report)) || reportContent(report))
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

function firstParagraph(markdown: string): string {
  const lines = markdown.split(/\r?\n/)
  let inCode = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.startsWith("```")) {
      inCode = !inCode
      continue
    }
    if (inCode || !trimmed) continue
    if (/^(#{1,6}\s|\||>|[-*+]\s|\d+[.)]\s|---)/.test(trimmed)) continue
    if (trimmed.length >= 12) return trimmed
  }
  return ""
}

function cleanInline(text: string): string {
  return text
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_`>|]/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
}

function isValidReport(report: unknown): report is LearningReport {
  return Boolean(report && typeof report === "object" && reportIdOf(report as LearningReport))
}

function prependUniqueReport(list: LearningReport[], report: LearningReport): LearningReport[] {
  const targetId = reportIdOf(report)
  return [report, ...list.filter((item) => reportIdOf(item) !== targetId)]
}

function trainingSessionRoute(sessionId: string): string {
  return `/training/targeted/session/${encodeURIComponent(sessionId)}`
}

async function loadReportBundle(initialReportId?: string) {
  const [listRes, latestRes] = await Promise.all([
    reportsApi.list().catch(() => ({ reports: [], total: 0 })),
    reportsApi.getLatest().catch(() => null),
  ])
  const reports = Array.isArray(listRes?.reports) ? listRes.reports.filter(isValidReport) : []
  const latestCandidate = isValidReport(latestRes) ? latestRes : (reports[0] ?? null)

  if (initialReportId) {
    const matched = reports.find((item) => reportIdOf(item) === initialReportId) ?? latestCandidate
    const full = await reportsApi.get(initialReportId).catch(() => matched)
    const activeReport = isValidReport(full) ? full : matched
    return { latest: activeReport, reports }
  }

  if (!latestCandidate) return { latest: null, reports }
  const reportId = reportIdOf(latestCandidate)
  const full = reportId ? await reportsApi.get(reportId).catch(() => latestCandidate) : latestCandidate
  return {
    latest: isValidReport(full) ? full : latestCandidate,
    reports,
  }
}

interface UseLearningReportOptions {
  /** 指定初始查看的报告 ID（如从旧训练路由或深链接进入）。 */
  initialReportId?: string
  /** 是否同步查询当前报告未完成的针对训练会话（报告页需要，进度页无需额外请求）。 */
  trackActiveSession?: boolean
  /** 外部刷新信号（如 usePageSync 同步完成后递增）。 */
  syncTick?: number
}

/**
 * 学习报告的数据与动作：读取、生成、切换历史版本、开始/继续针对训练。
 *
 * 进度页只消费摘要与生成动作，报告页消费完整正文、历史版次与训练入口；
 * 两处共用同一套状态与竞态处理，避免行为分叉。
 */
export function useLearningReport(options: UseLearningReportOptions = {}) {
  const { initialReportId, trackActiveSession = false, syncTick = 0 } = options
  const navigate = useNavigate()
  const location = useLocation()
  const mounted = useRef(true)
  const lock = useRef(false)
  const revision = useRef(0)
  const selectedRouteId = useRef<string | undefined>(undefined)

  const [latest, setLatest] = useState<LearningReport | null>(null)
  const [reports, setReports] = useState<LearningReport[]>([])
  const [activeSession, setActiveSession] = useState<TargetedTrainingActiveSession | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    if (selectedRouteId.current && selectedRouteId.current === initialReportId && syncTick === 0) {
      selectedRouteId.current = undefined
      return
    }
    selectedRouteId.current = undefined
    let ignore = false
    const current = revision.current
    setLoading(true)
    void loadReportBundle(initialReportId)
      .then((result) => {
        if (ignore || current !== revision.current) return
        setLatest(result.latest)
        setReports(result.reports)
      })
      .catch((caught: unknown) => {
        if (!ignore && current === revision.current) {
          setError(caught instanceof Error ? caught.message : "读取报告失败")
        }
      })
      .finally(() => {
        if (!ignore) setLoading(false)
      })
    return () => {
      ignore = true
    }
  }, [initialReportId, syncTick])

  const newest = reports[0] ?? latest
  const newestId = reportIdOf(newest)
  const currentId = reportIdOf(latest)
  const isHistoryView = Boolean(newestId && currentId && newestId !== currentId)

  useEffect(() => {
    setActiveSession(null)
    if (!trackActiveSession || !currentId) {
      return
    }
    let ignore = false
    void trainingApi
      .getActiveSession(currentId)
      .then((session) => {
        if (!ignore) {
          setActiveSession(session && session.status === "active" ? session : null)
        }
      })
      .catch(() => {
        if (!ignore) setActiveSession(null)
      })
    return () => {
      ignore = true
    }
  }, [currentId, trackActiveSession])

  const generate = async () => {
    if (lock.current) return
    lock.current = true
    revision.current += 1
    setBusy(true)
    setError(null)
    try {
      const res = await reportsApi.generate()
      const generated = res?.report
      if (!mounted.current) return
      if (!isValidReport(generated)) {
        setError("报告生成结果异常，请稍后重试")
        return
      }
      setLatest(generated)
      setReports((list) => prependUniqueReport(list, generated))
      const next = await loadReportBundle().catch(() => null)
      if (!mounted.current) return
      if (next) {
        setLatest(generated)
        setReports(prependUniqueReport(next.reports, generated))
      }
      navigate(LEARNING_REPORT_ROUTE)
    } catch (caught: unknown) {
      if (mounted.current) {
        setError(caught instanceof Error ? caught.message : "生成失败")
      }
    } finally {
      lock.current = false
      if (mounted.current) setBusy(false)
    }
  }

  const select = async (report: LearningReport) => {
    if (lock.current) return
    lock.current = true
    revision.current += 1
    const reportId = reportIdOf(report)
    setBusy(true)
    setError(null)
    try {
      const full = reportId ? await reportsApi.get(reportId) : report
      if (mounted.current && isValidReport(full)) {
        setActiveSession(null)
        setLatest(full)
        const nextId = reportIdOf(full)
        if (nextId && location.pathname.startsWith(LEARNING_REPORT_ROUTE)) {
          const targetPath =
            newestId && nextId === newestId
              ? LEARNING_REPORT_ROUTE
              : `${LEARNING_REPORT_ROUTE}/${encodeURIComponent(nextId)}`
          if (location.pathname !== targetPath) {
            selectedRouteId.current = nextId === newestId ? undefined : nextId
            navigate(targetPath, { replace: true })
          }
        }
      }
    } catch (caught: unknown) {
      if (mounted.current) {
        setError(caught instanceof Error ? caught.message : "切换报告失败")
      }
    } finally {
      lock.current = false
      if (mounted.current) setBusy(false)
    }
  }

  const startTraining = async (report: LearningReport | null, forceNew = false) => {
    const reportId = reportIdOf(report)
    if (!reportId || lock.current) return
    lock.current = true
    setBusy(true)
    setError(null)
    try {
      if (!forceNew) {
        const active =
          activeSession && activeSession.report_id === reportId
            ? activeSession
            : await trainingApi.getActiveSession(reportId).catch(() => null)
        if (!mounted.current) return
        if (active && active.status === "active" && active.session_id) {
          navigate(trainingSessionRoute(active.session_id))
          return
        }
      }
      const result = await trainingApi.startTargeted({
        report_id: reportId,
        force_new: forceNew,
      })
      if (!mounted.current) return
      const sessionId = result?.session?.id
      if (!sessionId) throw new Error("训练会话创建失败")
      navigate(trainingSessionRoute(sessionId))
    } catch (caught: unknown) {
      if (mounted.current) {
        setError(caught instanceof Error ? caught.message : "启动训练失败")
      }
    } finally {
      lock.current = false
      if (mounted.current) setBusy(false)
    }
  }

  const continueTraining = () => {
    if (activeSession?.session_id) {
      navigate(trainingSessionRoute(activeSession.session_id))
    }
  }

  return {
    latest,
    reports,
    activeSession,
    loading,
    busy,
    error,
    newest,
    isHistoryView,
    currentId,
    generate,
    select,
    startTraining,
    continueTraining,
  }
}
