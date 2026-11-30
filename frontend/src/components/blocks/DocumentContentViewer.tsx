import { MarkdownWithMath } from "@/components/blocks/MarkdownWithMath"
import { renderHighlightedContent } from "@/components/blocks/DocumentPreviewModal"
import { getApiBase } from "@/lib/api"
import { cn } from "@/lib/utils"
import { PdfReader } from "@/components/blocks/PdfReader"

function imageBaseFor(docId: string): string {
  const base = getApiBase().replace(/\/$/, "")
  return `${base}/api/v1/kb/documents/${encodeURIComponent(docId)}/images`
}

interface DocumentContentViewerProps {
  docId: string
  previewMode?: "pdf" | "text" | "markdown"
  content?: string
  charStart?: number | null
  charEnd?: number | null
  className?: string
}

export function DocumentContentViewer({
  docId,
  previewMode = "text",
  content = "",
  charStart = null,
  charEnd = null,
  className,
}: DocumentContentViewerProps) {
  // 原件优先：pdf 走 pdf.js 渲染（看得清版式、文字可选中、能划词做 tip）；
  // 扫描件 / 没原文件时后端会给 markdown，那时才退回解析稿。
  if (previewMode === "pdf") {
    return <PdfReader docId={docId} className={cn("h-full", className)} />
  }

  if (previewMode === "markdown") {
    return (
      <MarkdownWithMath
        className={cn("text-body leading-relaxed", className)}
        imageBaseUrl={imageBaseFor(docId)}
      >
        {content || "（空白页）"}
      </MarkdownWithMath>
    )
  }

  return (
    <pre className={cn("text-body text-ink-primary whitespace-pre-wrap font-sans leading-relaxed", className)}>
      {renderHighlightedContent(content, charStart, charEnd)}
    </pre>
  )
}
