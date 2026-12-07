import { Navigate, Route, Routes } from "react-router-dom"
import { LearningReportPage } from "@/features/learning/LearningReportPage"
import { TargetedTrainingSessionPage } from "@/features/learning/TargetedTrainingSessionPage"

/** 针对训练：从进度页点报告进入，不再单独占侧栏。 */
export function TargetedTrainingPage() {
  return (
    <Routes>
      <Route index element={<Navigate to="/analytics" replace />} />
      <Route path="report/:reportId" element={<LearningReportPage />} />
      <Route path="session/:sessionId" element={<TargetedTrainingSessionPage />} />
      <Route path="*" element={<Navigate to="/analytics" replace />} />
    </Routes>
  )
}
