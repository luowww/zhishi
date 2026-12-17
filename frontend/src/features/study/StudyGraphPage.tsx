import { useCallback, useEffect, useLayoutEffect, useState } from "react"
import { useNavigate, useSearchParams } from "react-router-dom"
import { createPortal } from "react-dom"
import { toast } from "sonner"

import { AppShell } from "@/components/layout/AppShell"
import { GraphCanvas } from "@/features/dialogue/canvas/GraphCanvas"
import { useTinaDocs } from "@/features/dialogue/useTinaDocs"
import { useUI } from "@/context/UIContext"
import type { CanvasMode } from "@/features/dialogue/canvas/types"

export function StudyGraphPage() {
  const navigate = useNavigate()
  const { openTinaWithPrompt, setTinaContextLabel } = useUI()
  const [searchParams] = useSearchParams()
  const docFromQuery = searchParams.get("doc") || null
  const { docs, docsAreDemo } = useTinaDocs()
  const [requestedDocId, setRequestedDocId] = useState(docFromQuery)
  const [full, setFull] = useState(false)

  // 仅在链接参数变化时重新选书。未指定或资料已移除时选第一本，点「换一本」时保留选择页。
  useEffect(() => setRequestedDocId(docFromQuery), [docFromQuery])
  const selectedDocId = requestedDocId === ""
    ? ""
    : docs.find((doc) => doc.id === requestedDocId)?.id ?? docs[0]?.id ?? ""

  // 在新资料显示前清除旧节点，离开图谱页时也清除。
  useLayoutEffect(() => () => setTinaContextLabel(null), [selectedDocId, docFromQuery, setTinaContextLabel])

  const onToast = useCallback((message: string, kind: "info" | "success" | "error" = "info") => {
    if (!message) return
    if (kind === "success") toast.success(message)
    else if (kind === "error") toast.error(message)
    else toast(message)
  }, [])

  const onOpenMode = useCallback(
    (mode: CanvasMode) => {
      if (mode === "graph") return
      navigate(mode === "quiz" ? "/practice" : "/library")
    },
    [navigate],
  )

  const graphCanvas = (
    <GraphCanvas
      docs={docs}
      docsAreDemo={docsAreDemo}
      onAskAboutNode={({ documentName, nodeTitle, prompt }) => {
        setTinaContextLabel(`《${documentName}》 · ${nodeTitle}`, "document")
        openTinaWithPrompt(prompt)
      }}
      onToast={onToast}
      onOpenMode={onOpenMode}
      full={full}
      onMaximize={setFull}
      selectedDocId={selectedDocId}
      onSelectedDocChange={setRequestedDocId}
      fill
    />
  )

  if (full) {
    return createPortal(
      <div data-tip-doc={selectedDocId || undefined} className="fixed inset-0 z-[100] flex flex-col bg-paper p-2">
        {graphCanvas}
      </div>,
      document.body,
    )
  }

  return (
    <AppShell noPadding maxWidth={null}>
      <div data-tip-doc={selectedDocId || undefined} className="flex h-full min-h-0 flex-col bg-surface">
        {graphCanvas}
      </div>
    </AppShell>
  )
}

