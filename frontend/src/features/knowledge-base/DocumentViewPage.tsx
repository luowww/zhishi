import { useEffect, useState } from "react"
import { ArrowLeft, Download, Loader2, AlertTriangle, RefreshCw } from "lucide-react"
import { useNavigate, useParams, useSearchParams } from "react-router-dom"
import { AppShell } from "@/components/layout/AppShell"
import { PageHeader } from "@/components/blocks/PageHeader"
import { systemApi, type MaterialKindItem } from "@/lib/api"
import { Button } from "@/components/ui/button"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { DocumentContentViewer } from "@/components/blocks/DocumentContentViewer"
import { cn } from "@/lib/utils"
import { kbApi } from "@/lib/api"
import { toast } from "sonner"
import type { DocumentContentMeta } from "@/types"

export function DocumentViewPage() {
  const { docId = "" } = useParams<{ docId: string }>()
  const [materialKinds, setMaterialKinds] = useState<MaterialKindItem[]>([])
  const [reprocessing, setReprocessing] = useState(false)

  useEffect(() => {
    systemApi
      .getPlugins()
      .then((status) => setMaterialKinds(status.kinds ?? []))
      .catch(() => setMaterialKinds([]))
  }, [])

  async function handleReprocess() {
    if (!docId || reprocessing) return
    setReprocessing(true)
    try {
      const res = await systemApi.reprocessMaterial(docId)
      if (res.queued) {
        toast.success("已提交后台识别（识别完成前不影响资料）")
      } else {
        toast.info(res.reason === "inflight" ? "这份资料正在处理/排队中" : "已跳过")
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "提交识别失败")
    } finally {
      setReprocessing(false)
    }
  }
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()

  const titleParam = searchParams.get("title")
  const charStart = parseOptionalInt(searchParams.get("start"))
  const charEnd = parseOptionalInt(searchParams.get("end"))

  const [meta, setMeta] = useState<DocumentContentMeta | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)

  const handleExport = async () => {
    if (!docId || exporting) return
    setExporting(true)
    try {
      await kbApi.exportPackage(docId, fileName)
      toast.success("书本包已下载，可分享给其他用户导入")
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "导出失败")
    } finally {
      setExporting(false)
    }
  }

  useEffect(() => {
    if (!docId) return
    setLoading(true)
    setError(null)
    kbApi
      .getDocumentContent(docId)
      .then((res) => setMeta(res))
      .catch((err: Error) => setError(err.message || "加载失败"))
      .finally(() => setLoading(false))
  }, [docId])

  const fileName = meta?.file_name || titleParam || "文档"
  const previewMode =
    meta?.preview_mode === "pdf" && meta?.has_raw_file
      ? "pdf"
      : meta?.preview_mode === "docx" && meta?.has_raw_file
        ? "markdown" // 知识库「查看原文」页暂用解析稿；完整阅读请走资料「阅读」
        : meta?.preview_mode === "markdown" ||
            meta?.file_type === "md" ||
            meta?.file_type === "pdf" ||
            meta?.file_type === "docx" ||
            meta?.is_scanned_pdf
          ? "markdown"
          : "text"

  return (
    <AppShell maxWidth={previewMode === "pdf" ? null : 960}>
      <PageHeader title={fileName} subtitle="文档全文预览">
        {materialKinds.length > 0 ? (
          <Button
            variant="secondary"
            size="md"
            onClick={() => void handleReprocess()}
            disabled={reprocessing}
            title="把这份资料重新交给插件的资料类型流水线（安装插件后可回填历史资料）"
          >
            {reprocessing ? (
              <Loader2 className="h-4 w-4 animate-spin mr-2" />
            ) : (
              <RefreshCw className="h-4 w-4 mr-2" />
            )}
            重新识别资料类型
          </Button>
        ) : null}
        <Button variant="secondary" size="md" onClick={handleExport} disabled={exporting}>
          {exporting ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <Download className="h-4 w-4 mr-2" />}
          导出书本+题库
        </Button>
        <Button variant="ghost" size="md" onClick={() => navigate("/library")}>
          <ArrowLeft className="h-4 w-4 mr-2" />
          返回资料
        </Button>
      </PageHeader>

      {meta?.warning && (
        <Alert className="mb-4 border-warning/30 bg-warning-soft text-ink-primary">
          <AlertTriangle className="text-warning" />
          <AlertDescription>{meta.warning}</AlertDescription>
        </Alert>
      )}

      {charStart != null && charEnd != null && previewMode !== "pdf" && (
        <div className="text-caption text-ink-tertiary mb-4">
          高亮位置 {charStart}–{charEnd}
        </div>
      )}

      <div className="bg-surface border border-line-soft rounded-lg shadow-xs min-h-[480px]">
        {loading ? (
          <div className="flex items-center justify-center py-24">
            <div className="flex items-center gap-2 text-ink-tertiary">
              <Loader2 className="w-5 h-5 animate-spin" strokeWidth={2} />
              <span className="text-body">加载中...</span>
            </div>
          </div>
        ) : error ? (
          <div className="p-8 text-body text-danger">{error}</div>
        ) : (
          <div className={cn("overflow-x-auto scroll-thin", previewMode === "pdf" ? "p-2" : "p-4 sm:p-8")}>
            <DocumentContentViewer
              docId={docId}
              previewMode={previewMode}
              content={meta?.content || ""}
              charStart={charStart}
              charEnd={charEnd}
            />
          </div>
        )}
      </div>
    </AppShell>
  )
}

function parseOptionalInt(value: string | null): number | null {
  if (value == null || value === "") return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}
