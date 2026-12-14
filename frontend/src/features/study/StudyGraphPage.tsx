/**
 * 知识图谱独立页（/study/graph）。
 *
 * 画布本身和 /tina 的 graph 模式是同一个组件（见 canvas/types.ts 契约），
 * 这里只补三件事：AppShell 页面骨架、资料选择、（可选）整页放大。
 *
 * 页内「问 Tina」不在这里开对话，而是把问题带回 /tina（?draft= 预填输入框），
 * 保证对话只有一份、不出现两个消息流。
 */

import { useCallback, useEffect, useState } from "react"
import { useNavigate, useSearchParams } from "react-router-dom"
import { createPortal } from "react-dom"
import { toast } from "sonner"

import { AppShell } from "@/components/layout/AppShell"
import { GraphCanvas } from "@/features/dialogue/canvas/GraphCanvas"
import { useTinaDocs } from "@/features/dialogue/useTinaDocs"
import { chatApi } from "@/lib/api"
import type { CanvasMode } from "@/features/dialogue/canvas/types"

export function StudyGraphPage() {
  const navigate = useNavigate()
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

  // 图谱里的「问 Tina」→ 回工作台，问题预填在输入框（不自动发，避免偷跑 token）。
  // 运行时返回一个 Promise<string>：GraphCanvas 会优先复用它做节点气泡，
  // 否则它拿不到返回值会自己再发一次 chatApi 请求（我们马上就要跳走，纯浪费）。
  // 图谱里的「和 Tina 一起展开」在当前图谱打开 Tina 浮窗，不再跳 /tina?draft=。
  const onAskTina = useCallback(async (text: string) => {
    const content = text.trim()
    if (!content) return "（问题为空）"
    try {
      const res = (await chatApi.send({ content, stream: false })) as { content?: string } | null
      return String(res?.content || "Tina 没有返回内容。")
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return `（Tina 暂时没回上：${message.slice(0, 160)}）`
    }
  }, [])

  // 画布内部想切去学习/刷题/资料：都回 /tina 的对应画布模式
  const onOpenMode = useCallback(
    (mode: CanvasMode) => {
      if (mode === "graph") return
      navigate(`/tina?canvas=${mode}`)
    },
    [navigate],
  )


  const graphCanvas = (
    <GraphCanvas
      docs={docs}
      docsAreDemo={docsAreDemo}
      onAskTina={onAskTina}
      full={full}
      onMaximize={setFull}
      onToast={onToast}
      onOpenMode={onOpenMode}
      initialDocId={selectedDocId || undefined}
      fill
    />
  )

  // 整页模式：直接 portal 到 body，覆盖 Sidebar/Topbar，整个软件只剩画布
  if (full) {
    return createPortal(
      <div className="fixed inset-0 z-[100] flex flex-col bg-paper p-2">
        {graphCanvas}
      </div>,
      document.body,
    )
  }

  return (
    <AppShell noPadding maxWidth={null}>
      <div className="flex h-full min-h-0 flex-col bg-surface">
        {graphCanvas}
      </div>
    </AppShell>
  )
}

