import { lazy, Suspense, useEffect, useState } from "react"
import { Routes, Route, Navigate, useLocation, useParams } from "react-router-dom"
import { useAuth } from "@/context/AuthContext"
import { isServerConfigured } from "@/lib/api"
import { DashboardPage } from "@/features/dashboard/DashboardPage"
import { CalendarPage } from "@/features/calendar/CalendarPage"
import { OnboardingPage } from "@/features/onboarding/OnboardingPage"
import { NotesPage } from "@/features/notes/NotesPage"
import { NoteDetailPage } from "@/features/notes/NoteDetailPage"
import { NoteEditorPage } from "@/features/notes/NoteEditorPage"
import { DocumentViewPage } from "@/features/knowledge-base/DocumentViewPage"
import { UploadPage } from "@/features/knowledge-base/UploadPage"
import { LearningAnalyticsPage } from "@/features/learning/LearningAnalyticsPage"
import { LearningReportPage } from "@/features/learning/LearningReportPage"
import { TargetedTrainingPage } from "@/features/learning/TargetedTrainingPage"
import { ProfilePage } from "@/features/profile/ProfilePage"
import { SettingsPage } from "@/features/settings/SettingsPage"
import { PromptsPage } from "@/features/settings/PromptsPage"
import { PluginsPage } from "@/features/settings/PluginsPage"
import { PluginMarketPage } from "@/features/settings/PluginMarketPage"
import { PluginPage } from "@/components/plugin/PluginPage"
import { ServerSetupPage } from "@/features/setup/ServerSetupPage"
import { LoginPage } from "@/features/auth/LoginPage"
import { RegisterPage } from "@/features/auth/RegisterPage"
import { LegalPage } from "@/features/legal/LegalPage"
import { AuthScaffold } from "@/components/layout/AuthScaffold"
import { QuizDocDetailPage } from "@/features/quiz/QuizDocDetailPage"
import { QuizQuestionDetailPage } from "@/features/quiz/QuizQuestionDetailPage"
import { QuizQuestionListPage } from "@/features/quiz/QuizQuestionListPage"
import { QuizGroupDetailPage } from "@/features/quiz/QuizGroupDetailPage"
import { StudyPlanPage } from "@/features/quiz/StudyPlanPage"
import { StudyGraphPage } from "@/features/study/StudyGraphPage"
import { StudyHistoryPage } from "@/features/study/StudyHistoryPage"
import { StudyWorkspacePage } from "@/features/study/StudyWorkspacePage"
import { QuizPage } from "@/features/quiz/QuizPage"
import { QuestionGenDocPage } from "@/features/question-gen/QuestionGenDocPage"
import { CompanionReadPage } from "@/features/companion/CompanionReadPage"
import { DocParsePage } from "@/features/doc-parse/DocParsePage"
import { ExamPaperDetailPage, ExamPaperOverviewPage } from "@/features/exam-papers/ExamPaperPages"
import { DialogueFirstPage } from "@/features/dialogue/DialogueFirstPage"
import { LibraryHubPage } from "@/features/library/LibraryHubPage"
import { PracticeHubPage } from "@/features/practice/PracticeHubPage"
import { PointsPage } from "@/features/points/PointsPage"

const DevDesignSystemPage = import.meta.env.DEV
  ? lazy(() => import("@/features/dev-showcase/DesignSystemPage"))
  : null

function ExamPaperDetailPageRoute() {
  const { documentId = "" } = useParams()
  return <ExamPaperDetailPage documentId={documentId} />
}

function ExamPaperOverviewPageRoute() {
  const { documentId = "" } = useParams()
  return <ExamPaperOverviewPage documentId={documentId} />
}

function RequireServer({ children }: { children: React.ReactElement }) {
  const { checkServer, authPhase } = useAuth()
  const [status, setStatus] = useState<"checking" | "ok" | "fail">("checking")

  useEffect(() => {
    let cancelled = false
    checkServer().then((ok) => {
      if (cancelled) return
      setStatus(ok ? "ok" : "fail")
    })
    return () => {
      cancelled = true
    }
  }, [checkServer])

  if (!isServerConfigured()) return <Navigate to="/setup" replace />
  if (status === "fail") {
    return (
      <AuthScaffold layout="centered">
        <div className="text-center">
          <div className="text-body font-medium text-ink mb-4">无法连接服务器</div>
          <a href="/setup" onClick={(e) => { e.preventDefault(); window.location.href = "/setup" }} className="text-sea underline underline-offset-4">重新配置服务器地址</a>
        </div>
      </AuthScaffold>
    )
  }
  if (status === "checking" || authPhase === "unknown") {
    return (
      <AuthScaffold layout="centered">
        <div className="text-center text-body text-ink-soft">正在检测服务器连接...</div>
      </AuthScaffold>
    )
  }
  if (authPhase === "need_setup" || authPhase === "need_login") {
    return <Navigate to="/login" replace />
  }
  return children
}

/**
 * 旧路径 `/quiz/study-plan/:planId` → `/study/chapter/:planId`。
 * 带参数，所以不能写成静态 <Navigate>，要把 planId 原样搬过去（别把老链接弄成 404）。
 */
function LegacyStudyPlanRedirect() {
  const { planId } = useParams<{ planId: string }>()
  return (
    <Navigate
      to={planId ? `/study/chapter/${encodeURIComponent(planId)}` : "/library"}
      replace
    />
  )
}

function LegacyHubRedirect({ to, defaultTab }: { to: string; defaultTab?: string }) {
  const { search } = useLocation()
  const incoming = new URLSearchParams(search)
  if (defaultTab && !incoming.has("tab")) incoming.set("tab", defaultTab)
  const nextSearch = incoming.toString()
  return <Navigate to={{ pathname: to, search: nextSearch ? `?${nextSearch}` : "" }} replace />
}

export function AppRoutes() {
  return (
    <Routes>
      {DevDesignSystemPage && (
        <Route
          path="/dev/design-system"
          element={
            <Suspense fallback={<div className="p-8 text-body text-ink-soft">加载设计系统活展板…</div>}>
              <DevDesignSystemPage />
            </Suspense>
          }
        />
      )}
      <Route path="/setup" element={<ServerSetupPage />} />
      <Route path="/login" element={<LoginPage />} />
      <Route path="/register" element={<RegisterPage />} />
      <Route path="/terms" element={<LegalPage doc="terms" />} />
      <Route path="/privacy" element={<LegalPage doc="privacy" />} />
      <Route path="/onboarding" element={<RequireServer><OnboardingPage /></RequireServer>} />
      {/* 02.05.02 方案 1 纯 2 字主路由：/ 今日、/library 资料、/practice 刷题、/notes 笔记、/analytics 学情 */}
      <Route path="/" element={<RequireServer><DashboardPage /></RequireServer>} />
      <Route path="/home" element={<Navigate to="/" replace />} />
      <Route path="/library" element={<RequireServer><LibraryHubPage /></RequireServer>} />
      <Route path="/practice" element={<RequireServer><PracticeHubPage /></RequireServer>} />
      <Route path="/errors" element={<Navigate to="/practice?tab=errors" replace />} />
      <Route path="/chat" element={<LegacyHubRedirect to="/tina" />} />
      <Route path="/tina" element={<RequireServer><DialogueFirstPage /></RequireServer>} />
      <Route path="/notes" element={<RequireServer><NotesPage /></RequireServer>} />
      <Route path="/notes/new" element={<RequireServer><NoteEditorPage /></RequireServer>} />
      <Route path="/notes/:noteId/edit" element={<RequireServer><NoteEditorPage /></RequireServer>} />
      <Route path="/notes/:noteId" element={<RequireServer><NoteDetailPage /></RequireServer>} />
      <Route path="/knowledge" element={<Navigate to="/library" replace />} />
      <Route path="/knowledge/doc/:docId" element={<RequireServer><DocumentViewPage /></RequireServer>} />
      <Route path="/knowledge/upload" element={<RequireServer><UploadPage /></RequireServer>} />
      <Route path="/calendar" element={<RequireServer><CalendarPage /></RequireServer>} />
      <Route path="/tasks" element={<LegacyHubRedirect to="/calendar" />} />
      <Route path="/analytics" element={<RequireServer><LearningAnalyticsPage /></RequireServer>} />
      <Route path="/analytics/report" element={<RequireServer><LearningReportPage /></RequireServer>} />
      <Route path="/analytics/report/:reportId" element={<RequireServer><LearningReportPage /></RequireServer>} />
      <Route path="/training/targeted/*" element={<RequireServer><TargetedTrainingPage /></RequireServer>} />
      <Route path="/achievements" element={<Navigate to="/analytics" replace />} />
      <Route path="/plans" element={<Navigate to="/" replace />} />
      <Route path="/profile" element={<RequireServer><ProfilePage /></RequireServer>} />
      <Route path="/points" element={<RequireServer><PointsPage /></RequireServer>} />
      <Route path="/settings" element={<RequireServer><SettingsPage /></RequireServer>} />
      <Route path="/settings/prompts/:category?/:name?" element={<RequireServer><PromptsPage /></RequireServer>} />
      {/* 插件是独立一级页面；老路径 /settings/plugins 兜底重定向（别让书签 404） */}
      <Route path="/plugins" element={<RequireServer><PluginsPage /></RequireServer>} />
        <Route path="/plugins/market" element={<RequireServer><PluginMarketPage /></RequireServer>} />
      {/* C2 插件页面（P3）：/plugins/:pluginId/page 取第一个页面，兼容省略 pageName */}
      <Route path="/plugins/:pluginId/page" element={<RequireServer><PluginPage /></RequireServer>} />
      <Route path="/plugins/:pluginId/page/:pageName" element={<RequireServer><PluginPage /></RequireServer>} />
      <Route path="/settings/plugins" element={<Navigate to="/plugins" replace />} />
      {/* ─── 学习：学习首页 / 章节关卡 / 刷题记录 ─── */}
      <Route path="/study" element={<LegacyHubRedirect to="/library" defaultTab="studying" />} />
      <Route path="/study/graph" element={<RequireServer><StudyGraphPage /></RequireServer>} />
      <Route path="/study/workspace/:docId" element={<RequireServer><StudyWorkspacePage /></RequireServer>} />
      <Route path="/study/chapter/:planId" element={<RequireServer><StudyPlanPage /></RequireServer>} />
      <Route path="/study/history/:planId" element={<RequireServer><StudyHistoryPage /></RequireServer>} />
      <Route path="/study/practice" element={<LegacyHubRedirect to="/practice" />} />
      <Route path="/quiz" element={<LegacyHubRedirect to="/library" />} />
      {/* 旧路径兜底：刷题、章节关卡都搬到了 /study 下，老链接不能 404 */}
      <Route path="/quiz/practice" element={<Navigate to="/practice" replace />} />
      <Route path="/quiz/ongoing" element={<Navigate to="/practice" replace />} />
      <Route path="/quiz/study-plan/:planId" element={<LegacyStudyPlanRedirect />} />
      <Route path="/quiz/group/:groupId" element={<RequireServer><QuizGroupDetailPage /></RequireServer>} />
      <Route path="/quiz/doc/:docId" element={<RequireServer><QuizDocDetailPage /></RequireServer>} />
      <Route path="/quiz/doc/:docId/questions" element={<RequireServer><QuizQuestionListPage /></RequireServer>} />
      <Route path="/quiz/question/:questionId" element={<RequireServer><QuizQuestionDetailPage /></RequireServer>} />
      <Route path="/quiz/session" element={<RequireServer><QuizPage /></RequireServer>} />
        <Route path="/exam-papers" element={<Navigate to="/library?tab=papers" replace />} />
        <Route path="/exam-papers/:documentId" element={<RequireServer><ExamPaperOverviewPageRoute /></RequireServer>} />
        <Route path="/exam-papers/:documentId/paper" element={<RequireServer><ExamPaperDetailPageRoute /></RequireServer>} />
      <Route path="/question-gen" element={<Navigate to="/library" replace />} />
      <Route path="/question-gen/doc/:documentId" element={<RequireServer><QuestionGenDocPage /></RequireServer>} />
      <Route path="/companion" element={<Navigate to="/library" replace />} />
      <Route path="/companion/doc/:docId" element={<RequireServer><CompanionReadPage /></RequireServer>} />
      <Route path="/doc-parse" element={<RequireServer><DocParsePage /></RequireServer>} />
      <Route path="/settings/diagnostics" element={<Navigate to="/settings" replace />} />
      <Route path="*" element={<Navigate to={isServerConfigured() ? "/" : "/setup"} replace />} />
    </Routes>
  )
}

