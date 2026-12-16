import { useCallback, useEffect, useState } from "react"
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
  const docFromQuery = searchParams.get("doc") || ""
  const { docs, docsAreDemo } = useTinaDocs()
  const [selectedDocId, setSelectedDocId] = useState(docFromQuery)
  const [full, setFull] = useState(false)

  // 优先响应资料页传入的 ?doc= 参数；未指定时默认选第一本
  useEffect(() => {
    if (docs.length === 0) return
    if (docFromQuery && docs.some((doc) => doc.id === docFromQuery)) {
      setSelectedDocId(docFromQuery)
      return
    }
    if (selectedDocId && docs.some((doc) => doc.id === selectedDocId)) return
    setSelectedDocId(docs[0].id)
  }, [docs, docFromQuery, selectedDocId])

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
        setTinaContextLabel(`《${documentName}》 · ${nodeTitle}`)
        openTinaWithPrompt(prompt)
      }}
      onToast={onToast}
      onOpenMode={onOpenMode}
      full={full}
      onMaximize={setFull}
      initialDocId={selectedDocId || undefined}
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

