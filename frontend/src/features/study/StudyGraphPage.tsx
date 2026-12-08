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
import { useNavigate } from "react-router-dom"
import { ArrowLeft, Network, RefreshCw } from "lucide-react"
import { toast } from "sonner"

import { AppShell } from "@/components/layout/AppShell"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { GraphCanvas } from "@/features/dialogue/canvas/GraphCanvas"
import { useTinaDocs } from "@/features/dialogue/useTinaDocs"
import { chatApi } from "@/lib/api"
import { cn } from "@/lib/utils"
import type { CanvasMode } from "@/features/dialogue/canvas/types"

export function StudyGraphPage() {
  const navigate = useNavigate()
  const { docs, docsAreDemo, loading, refresh } = useTinaDocs()
  const [selectedDocId, setSelectedDocId] = useState("")
  const [full, setFull] = useState(false)
  const [refreshing, setRefreshing] = useState(false)

  // 资料列表到位后默认选第一本；刷新后如果当前这本还在，保持选中
  useEffect(() => {
    if (docs.length === 0) return
    if (selectedDocId && docs.some((doc) => doc.id === selectedDocId)) return
    setSelectedDocId(docs[0].id)
  }, [docs, selectedDocId])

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

  const handleRefresh = async () => {
    setRefreshing(true)
    try {
      await refresh()
    } finally {
      setRefreshing(false)
    }
  }

  return (
    <AppShell noPadding maxWidth={null}>
      <div className="flex h-full min-h-0 flex-col px-4 py-4 md:px-6 lg:px-8">
        {/* 顶栏已经显示「知识图谱」，这里不再重复大标题，只保留操作 */}
        <div className="mb-3 flex flex-wrap items-center justify-end gap-2">
          <Button variant="secondary" size="sm" onClick={() => navigate("/study")}>
            <ArrowLeft className="h-4 w-4" strokeWidth={2} />
            学习首页
          </Button>
          <Button variant="ghost" size="sm" onClick={() => void handleRefresh()} disabled={refreshing}>
            <RefreshCw className={cn("h-4 w-4", refreshing && "animate-spin")} strokeWidth={2} />
            刷新
          </Button>
        </div>

        {/* 资料选择：图谱按「一本书」组织，切书就换图 */}
        <div className="mb-3 flex items-center gap-2 overflow-x-auto scroll-thin pb-1">
          <span className="flex shrink-0 items-center gap-1.5 text-caption text-ink-tertiary">
            <Network className="h-3.5 w-3.5 text-sea" strokeWidth={2} />
            资料
          </span>
          {loading && docs.length === 0 ? (
            Array.from({ length: 3 }).map((_, i) => (
              <Skeleton key={i} className="h-7 w-24 shrink-0 rounded-full" />
            ))
          ) : (
            docs.map((doc) => {
              const active = doc.id === selectedDocId
              return (
                <button
                  key={doc.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setSelectedDocId(doc.id)}
                  title={doc.name}
                  className={cn(
                    "max-w-[14rem] shrink-0 truncate rounded-full border px-3 py-1 text-caption transition-colors",
                    active
                      ? "border-sea/40 bg-sea-subtle text-sea"
                      : "border-line-soft bg-surface text-ink-soft hover:border-sea/30 hover:text-ink",
                  )}
                >
                  {doc.name}
                </button>
              )
            })
          )}
          {docsAreDemo && (
            <span className="shrink-0 text-[11px] text-ink-disabled">
              （演示资料，上传后自动换成你的书）
            </span>
          )}
        </div>

        <div
          className={cn(
            "min-h-0 flex-1 overflow-hidden rounded-2xl border border-line-soft bg-surface/40",
            full && "fixed inset-0 z-50 rounded-none border-0 bg-paper p-3",
          )}
        >
          <GraphCanvas
            docs={docs}
            docsAreDemo={docsAreDemo}
            onAskTina={onAskTina}
            full={full}
            onMaximize={setFull}
            onToast={onToast}
            onOpenMode={onOpenMode}
            initialDocId={selectedDocId || undefined}
          />
        </div>
      </div>
    </AppShell>
  )
}
