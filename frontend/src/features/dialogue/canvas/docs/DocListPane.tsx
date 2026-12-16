import { useMemo, useState } from "react"
import { ChevronRight, FileUp, Library, Loader2, Search } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { EmptyState } from "@/components/ui/empty-state"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/utils"

import type { DocLite } from "../types"
import { docStatusMeta, formatWordCount } from "./helpers"

type Props = {
  docs: DocLite[]
  demo: boolean
  importing: boolean
  onOpen: (doc: DocLite) => void
  onImport: () => void
}

/** 书脊配色按 id 稳定取一个，避免每次重渲染换色。 */
const COVER_GRADIENTS = [
  "from-sea-subtle to-sea/25",
  "from-warning-soft to-warning/25",
  "from-info-soft to-info/25",
  "from-danger-soft to-danger/25",
]

function coverGradient(id: string): string {
  let sum = 0
  for (let i = 0; i < id.length; i += 1) sum += id.charCodeAt(i)
  return COVER_GRADIENTS[Math.abs(sum) % COVER_GRADIENTS.length]
}

function coverLabel(doc: DocLite): string {
  const raw = (doc.type || "").trim().toLowerCase()
  if (!raw) return "DOC"
  return raw.slice(0, 4).toUpperCase()
}

export function DocListPane({ docs, demo, importing, onOpen, onImport }: Props) {
  const [query, setQuery] = useState("")

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return docs
    return docs.filter((doc) => doc.name.toLowerCase().includes(q))
  }, [docs, query])

  return (
    <div className="animate-page-in">
      <div className="mb-3 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-card-title font-semibold text-ink-primary">我的资料</div>
          <div className="truncate text-caption text-ink-tertiary">
            {demo ? "演示数据（未登录 / 未连后端）" : "来自知识库"} · {docs.length} 本
          </div>
        </div>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          onClick={onImport}
          disabled={importing}
          title="上传 PDF / Word / Markdown 等，后台解析后即可伴读"
        >
          {importing ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <FileUp className="h-3.5 w-3.5" />
          )}
          {importing ? "上传中…" : "导入资料库"}
        </Button>
      </div>

      {demo && (
        <div className="mb-3 rounded-xl border border-info/20 bg-info-soft px-3 py-2 text-caption leading-relaxed text-ink-secondary">
          当前是演示数据。导入自己的资料会进知识库；登录并连上后端后刷新可见。
        </div>
      )}

      {docs.length > 0 && (
        <div className="relative mb-3">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-disabled" />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索资料名…"
            aria-label="搜索资料"
            className="pl-9"
          />
        </div>
      )}

      {docs.length === 0 ? (
        <EmptyState
          icon={Library}
          title="还没有资料"
          description="上传 PDF / Word / Markdown，Tina 会把它拆成一段段，陪你读、给你出题。"
          primaryAction={{ label: importing ? "上传中…" : "导入资料库", onClick: onImport }}
        />
      ) : filtered.length === 0 ? (
        <div className="rounded-xl border border-line-soft bg-paper px-4 py-10 text-center">
          <div className="text-body font-medium text-ink">没找到匹配的资料</div>
          <div className="mt-1 text-caption text-ink-tertiary">换个关键词，或清空搜索。</div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="mt-3"
            onClick={() => setQuery("")}
          >
            清空搜索
          </Button>
        </div>
      ) : (
        <div className="grid gap-2 [grid-template-columns:repeat(auto-fill,minmax(240px,1fr))]">
          {filtered.map((doc) => {
            const status = docStatusMeta(doc.status)
            const isScanning =
              ["processing", "pending", "importing", "ocr", "splitting"].includes(
                String(doc.status || "").toLowerCase(),
              ) &&
              (doc.isScannedPdf ||
                String(doc.ocrStatus || "").toLowerCase() === "processing" ||
                /扫描|OCR/i.test(String(doc.parseReason || "")))
            return (
              <div key={doc.id} className="group relative">
              <button
                type="button"
                onClick={() => onOpen(doc)}
                className="group flex w-full items-stretch gap-3 rounded-xl border border-line-soft bg-paper p-3 text-left transition-[background-color,border-color,color,transform,box-shadow] duration-150 hover:-translate-y-0.5 hover:border-sea/50 hover:shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sea/30"
              >
                <span
                  className={cn(
                    "flex h-[76px] w-[54px] shrink-0 flex-col justify-between rounded-[4px] bg-gradient-to-br p-1.5 text-[9px] font-semibold leading-tight tracking-wider text-sea shadow-xs",
                    coverGradient(doc.id),
                  )}
                  aria-hidden="true"
                >
                  <span>{coverLabel(doc)}</span>
                </span>

                <span className="min-w-0 flex-1">
                  <span className="flex items-start gap-2">
                    <span className="line-clamp-2 flex-1 text-body font-medium leading-snug text-ink">
                      {doc.name}
                    </span>
                    <ChevronRight className="mt-0.5 h-4 w-4 shrink-0 text-ink-disabled transition-transform group-hover:translate-x-0.5 group-hover:text-sea" />
                  </span>
                  <span className="mt-2 flex flex-wrap items-center gap-1.5 text-small text-ink-tertiary">
                    <Badge variant={status.tone}>{status.label}</Badge>
                    <span>{formatWordCount(doc.wordCount)}</span>
                    <span aria-hidden="true">·</span>
                    <span>
                      {doc.questionCount != null && doc.questionCount > 0
                        ? `${doc.questionCount} 题`
                        : "题数待统计"}
                    </span>
                    {doc.zone && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{doc.zone === "life" ? "生活" : "学习"}</span>
                      </>
                    )}
                  </span>
                </span>
              </button>
              {isScanning ? (
                <div
                  role="tooltip"
                  className="pointer-events-none invisible absolute left-1/2 top-full z-30 mt-1.5 w-64 -translate-x-1/2 rounded-lg border border-sea/20 bg-paper px-3 py-2 text-[11px] leading-5 text-ink-secondary opacity-0 shadow-lg transition-opacity duration-150 group-hover:visible group-hover:opacity-100"
                >
                  检测到这是扫描件，正在 OCR 识别并转成可检索文本；页数多时需要几分钟，完成后即可伴读。
                </div>
              ) : null}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

