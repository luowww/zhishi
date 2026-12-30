import { useState, useRef, useCallback, useEffect } from "react"
import { useSearchParams } from "react-router-dom"
import {
  UploadCloud,
  CheckCircle2,
  Loader2,
  FileUp,
  XCircle,
  Package,
} from "lucide-react"
import { AppShell } from "@/components/layout/AppShell"
import { PageHeader } from "@/components/blocks/PageHeader"
import { SectionHeader } from "@/components/blocks/SectionHeader"
import { TimelineStep } from "@/components/blocks/TimelineStep"
import { cn } from "@/lib/utils"
import { kbApi } from "@/lib/api"
import { notifyCompletedTasks } from "@/lib/taskNotify"
import { toast } from "sonner"
import { addPendingUpload, removePendingUpload } from "./pendingUploads"
import type { DocumentGroupItem, KbCollection } from "@/types"

const DOCUMENT_EXTENSIONS = [".txt", ".md", ".markdown", ".csv", ".json", ".html", ".htm", ".pdf", ".docx"]
const IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp", ".bmp"]
const SUPPORTED_EXTENSIONS = [...DOCUMENT_EXTENSIONS, ...IMAGE_EXTENSIONS]
const SUPPORTED_LABEL = "PDF、Word、文本、表格和常见图片"

/**
 * 把「文档状态」翻译成任务提示：返回非 null 表示**终态**，轮询应当停止。
 *
 * 背景（实测踩过）：扫描件上传后后端会给文档打 `blocked`（需要 OCR 但云端不可用，
 * 例如超过大小上限、或当日 OCR 页数额度用完）。早期实现只认 completed/error，
 * 其余一律当「还在索引」，界面于是永远显示「正在索引 0/0」，用户以为卡死。
 * 收敛成纯函数，顺便让未知状态也不再无限转圈。
 */
export function terminalErrorMessage(
  res: { status?: string; error_message?: string; parse_reason?: string } | null | undefined,
  status: string,
): string | null {
  const reason = res?.error_message || res?.parse_reason || ""
  if (status === "blocked") {
    return reason || "暂时无法识别这份扫描件，可以换小一点的 PDF 再试试"
  }
  if (status === "error" || status === "failed") {
    return reason || "这份资料暂时没整理好，请再试一次"
  }
  if (status !== "processing" && status !== "pending" && status !== "queued") {
    return reason || `文档状态：${status}`
  }
  return null
}

interface UploadTask {
  id: string // batch_id
  documentId: string
  fileName: string
  fileSize: number
  status: "uploading" | "ocr" | "indexing" | "completed" | "error" | "duplicate"
  /** 自定进度文案（导入书本包时用它自己的阶段，如「解包中…」） */
  stage?: string
  errorMessage?: string
  /** 上传进度 0-100（大文件分片上传时实时更新） */
  progress?: number
  completedSegments?: number
  totalSegments?: number
  ocrCurrentPage?: number
  ocrTotalPages?: number
}

const uploadMethods = [
  {
    id: "doc",
    title: "文档或图片",
    accept: SUPPORTED_EXTENSIONS.join(","),
  },
  {
    id: "camera",
    title: "拍照",
    accept: "image/*",
  },
  {
    id: "package",
    title: "导入书本包",
    accept: ".zip",
  },
]

export function UploadPage() {
  const [searchParams] = useSearchParams()
  const [active, setActive] = useState("doc")
  const [dragging, setDragging] = useState(false)
  const [tasks, setTasks] = useState<UploadTask[]>([])
  const [uploading, setUploading] = useState(false)
  const [forceOcr, setForceOcr] = useState(false)
  const [maxUploadSize, setMaxUploadSize] = useState("")
  const [collections, setCollections] = useState<KbCollection[]>([])
  const [selectedCollectionId, setSelectedCollectionId] = useState("")
  const [groups, setGroups] = useState<DocumentGroupItem[]>([])
  const [selectedGroupId, setSelectedGroupId] = useState("")
  const fileInputRef = useRef<HTMLInputElement>(null)
  const importInputRef = useRef<HTMLInputElement>(null)
  const [importing, setImporting] = useState(false)
  // 导入进度：先「上传中 x%」（XHR 的真实百分比），拿到 job_id 后转「处理中 …」（轮询作业）
  const [importStage, setImportStage] = useState<{
    phase: "upload" | "process"
    pct?: number
    message: string
  } | null>(null)
  const [importResult, setImportResult] = useState<{
    fileName: string
    status: "success" | "duplicate" | "error"
    imported?: number
    reused?: number
    message?: string
  } | null>(null)

  useEffect(() => {
    kbApi.getConfig()
      .then((res) => {
        setMaxUploadSize(res.max_upload_size_display || "")
      })
      .catch(() => {})
    kbApi
      .listCollections()
      .then((res) => {
        const cols = (res.collections || []) as KbCollection[]
        setCollections(cols)
        const fromUrl = searchParams.get("collection_id") || ""
        const defaultCol =
          cols.find((c) => c.id === fromUrl) ||
          cols.find((c) => c.is_default) ||
          cols[0]
        if (defaultCol) setSelectedCollectionId(defaultCol.id)
        const gid = searchParams.get("group_id") || ""
        if (gid) setSelectedGroupId(gid)
      })
      .catch(() => {})
  }, [searchParams])

  useEffect(() => {
    if (!selectedCollectionId) {
      setGroups([])
      return
    }
    kbApi
      .listGroups(selectedCollectionId)
      .then((res) => setGroups(res.groups || []))
      .catch(() => setGroups([]))
  }, [selectedCollectionId])

  // 当前选中方式对应的 accept
  const currentAccept =
    uploadMethods.find((m) => m.id === active)?.accept ?? ".pdf,.txt,.md,.docx,.csv,.json,.html,.htm"

  const pollStatus = useCallback(async (task: UploadTask) => {
    const maxPolls = 900 // OCR/MinerU 可能很久，约 30 分钟
    let polls = 0

    const poll = async () => {
      if (polls >= maxPolls) {
        setTasks((prev) =>
          prev.map((t) => (t.id === task.id ? { ...t, status: "error" as const, errorMessage: "解析超时，可刷新页面查看是否已完成" } : t))
        )
        return
      }
      polls++

      try {
        const res = await kbApi.getDocumentStatus(task.id)
        notifyCompletedTasks(res)
        const status = res.status
        const ocrStatus = res.ocr_status as string | undefined

        if (ocrStatus === "processing") {
          setTasks((prev) =>
            prev.map((t) =>
              t.id === task.id
                ? {
                    ...t,
                    status: "ocr",
                    ocrCurrentPage: Number(res.ocr_current_page ?? 0),
                    ocrTotalPages: Number(res.ocr_total_pages ?? 0),
                  }
                : t
            )
          )
          setTimeout(poll, 2000)
          return
        }

        if (status === "completed" || status === "indexed") {
          setTasks((prev) =>
            prev.map((t) =>
              t.id === task.id
                ? { ...t, status: "completed", completedSegments: res.completed_segments ?? res.total_segments, totalSegments: res.total_segments }
                : t
            )
          )
          return
        }
        // 终态（error / failed / blocked / 未知状态）：立刻停下轮询并显示原因。
        // blocked 是实测最容易踩的：扫描件超过云端 OCR 大小上限或当日页数额度时，
        // 后端会停在这个状态；早期版本把它当「还在索引」，界面永远显示「正在索引 0/0」。
        const terminal = terminalErrorMessage(res, status)
        if (terminal !== null) {
          setTasks((prev) =>
            prev.map((t) => (t.id === task.id ? { ...t, status: "error", errorMessage: terminal } : t))
          )
          return
        }
        // still indexing
        setTasks((prev) =>
          prev.map((t) =>
            t.id === task.id
              ? {
                  ...t,
                  status: "indexing",
                  completedSegments: res.completed_segments ?? 0,
                  totalSegments: res.total_segments ?? 0,
                }
              : t
          )
        )
        setTimeout(poll, 2000)
      } catch {
        setTimeout(poll, 3000)
      }
    }

    setTimeout(poll, 2000) // 等待 2 秒后开始轮询
  }, [])

  // 页面加载时恢复仍在处理中的上传任务（刷新/返回页面后继续轮询）
  useEffect(() => {
    if (!selectedCollectionId) return
    kbApi
      .listDocuments(1, 50, selectedCollectionId)
      .then((res) => {
        const items = (res.documents || []) as Array<Record<string, unknown>>
        const processing = items.filter((d) => {
          const ocr = String(d.ocr_status || "") === "processing"
          const indexing = String(d.status || d.indexing_status || "") === "processing"
          const segment = String(d.segment_status || "") === "processing"
          return ocr || indexing || segment
        })
        if (processing.length === 0) return

        const restored: UploadTask[] = processing.map((d) => {
          const batchId = String(d.dify_batch_id || d.id)
          const ocr = String(d.ocr_status || "") === "processing"
          return {
            id: batchId,
            documentId: String(d.id),
            fileName: String(d.name || "文档"),
            fileSize: Number(d.file_size || 0),
            status: ocr ? "ocr" : "indexing",
            ocrCurrentPage: Number(d.ocr_current_page ?? 0),
            ocrTotalPages: Number(d.ocr_total_pages ?? 0),
          }
        })

        setTasks((prev) => {
          const existing = new Set(prev.map((t) => t.id))
          const merged = restored.filter((t) => !existing.has(t.id))
          if (merged.length) {
            window.setTimeout(() => merged.forEach((task) => pollStatus(task)), 0)
          }
          return merged.length ? [...merged, ...prev] : prev
        })
      })
      .catch(() => {})
  }, [selectedCollectionId, pollStatus])

  const handleFiles = useCallback(
    async (files: FileList | File[]) => {
      setUploading(true)
      const fileArray = Array.from(files)

      for (const file of fileArray) {
        // 检查扩展名（仅文档模式）
        if (active === "doc") {
          const ext = "." + file.name.split(".").pop()?.toLowerCase()
          if (!SUPPORTED_EXTENSIONS.includes(ext)) {
            setTasks((prev) => [
              {
                id: `err-${Date.now()}-${file.name}`,
                documentId: "",
                fileName: file.name,
                fileSize: file.size,
                status: "error",
                errorMessage: `不支持的文件类型: ${ext}`,
              },
              ...prev,
            ])
            continue
          }
        }

        // 判断是否为图片（需要 OCR）
        const isImage = /\.(png|jpg|jpeg|webp|bmp)$/i.test(file.name)

        // PDF：默认自动判断（可疑/公式卷自动走 MinerU OCR）；开启强制则一律按扫描件 OCR
        const isPdf = /\.pdf$/i.test(file.name)
        const forceScanned = isPdf && forceOcr

        // 添加临时任务
        const tempId = `uploading-${Date.now()}-${file.name}`
        const pendingId = addPendingUpload(file.name)
        setTasks((prev) => [
          { id: tempId, documentId: "", fileName: file.name, fileSize: file.size, status: "uploading" },
          ...prev,
        ])

        // 如果是图片，立即切到 OCR 状态（后端会持续处理）
        if (isImage) {
          setTasks((prev) =>
            prev.map((t) => (t.id === tempId ? { ...t, status: "ocr" } : t))
          )
        }

        try {
          const res = await kbApi.upload(
            file,
            selectedCollectionId || undefined,
            forceScanned,
            selectedGroupId || undefined,
            (pct) =>
              setTasks((prev) =>
                prev.map((t) => (t.id === tempId ? { ...t, progress: pct } : t))
              )
          )
          notifyCompletedTasks(res)

          if (res.warning) {
            toast.warning(res.warning, { duration: 8000 })
          }

          if (res.status === "duplicate") {
            removePendingUpload(pendingId)
            setTasks((prev) =>
              prev.map((t) =>
                t.id === tempId
                  ? {
                      ...t,
                      id: res.batch_id,
                      documentId: res.document_id,
                      status: "duplicate",
                    }
                  : t
              )
            )
            continue
          }

          const newTask: UploadTask = {
            id: res.batch_id,
            documentId: res.document_id,
            fileName: res.file_name || file.name,
            fileSize: file.size,
            status:
              res.ocr_processed || res.ocr_status === "processing"
                ? "ocr"
                : "indexing",
            ocrCurrentPage: Number(res.ocr_current_page ?? 0),
            ocrTotalPages: Number(res.ocr_total_pages ?? 0),
          }
          setTasks((prev) => prev.map((t) => (t.id === tempId ? newTask : t)))
          pollStatus(newTask)
        } catch (err: any) {
          removePendingUpload(pendingId)
          setTasks((prev) =>
            prev.map((t) =>
              t.id === tempId
                ? { ...t, id: `err-${tempId}`, status: "error", errorMessage: err?.message || "上传失败" }
                : t
            )
          )
        }
      }

      setUploading(false)
    },
    [active, forceOcr, pollStatus, selectedCollectionId, selectedGroupId]
  )

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault()
      setDragging(false)
      if (e.dataTransfer.files?.length) {
        handleFiles(e.dataTransfer.files)
      }
    },
    [handleFiles]
  )

  const onFileInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      if (e.target.files?.length) {
        handleFiles(e.target.files)
        e.target.value = "" // 重置以允许重复选择同一文件
      }
    },
    [handleFiles]
  )

  const handleImport = useCallback(
    async (file: File) => {
      if (!file) return
      setImporting(true)
      setImportResult(null)
      setImportStage({ phase: "upload", pct: 0, message: "上传中…" })
      // 进度统一走「上传任务」列表（和普通上传同一个 TimelineStep 组件），
      // 不再自造一条进度条 —— 这里的 stage 就是当前阶段文案。
      const taskId = `import-${Date.now()}-${file.name}`
      const patchTask = (patch: Partial<UploadTask>) =>
        setTasks((prev) => prev.map((t) => (t.id === taskId ? { ...t, ...patch } : t)))
      setTasks((prev) => [
        ...prev,
        {
          id: taskId,
          documentId: "",
          fileName: file.name,
          fileSize: file.size,
          status: "uploading",
          stage: "上传中…",
        },
      ])
      try {
        // 第一步：上传（XHR 给真实百分比）→ 后端立刻返回 job_id
        const res = await kbApi.importPackage(file, selectedCollectionId || undefined, (pct) => {
          const msg = `上传中 ${Math.round(pct * 100)}%`
          setImportStage({ phase: "upload", pct, message: msg })
          patchTask({ stage: msg })
        })
        const jobId = res.job_id
        if (!jobId) throw new Error("服务器没有返回作业号，请重试")

        // 第二步：处理进度（解包 → 写入资料 → 分段 → 向量化 → 写入题库）
        setImportStage({ phase: "process", message: "排队中…" })
        patchTask({ status: "indexing", stage: "排队中…" })
        for (let i = 0; i < 900; i++) {
          await new Promise((r) => setTimeout(r, 1200))
          const job = await kbApi.getJob(jobId)
          const stage = job.message || "处理中…"
          setImportStage({ phase: "process", message: stage })
          patchTask({ status: "indexing", stage })
          if (job.status === "done") {
            const r = (job.result || {}) as Record<string, unknown>
            patchTask({ status: "completed", stage: "导入完成" })
            setImportResult({
              fileName: file.name,
              status: "success",
              imported: Number(r.imported_questions ?? 0),
              reused: Number(r.reused_questions ?? 0),
            })
            toast.success(
              `书本导入成功（${r.page_count ?? "?"} 页，含 ${r.imported_questions ?? 0} 题，复用 ${r.reused_questions ?? 0} 题${
                r.has_original ? "，含原文件" : ""
              }）`
            )
            return
          }
          if (job.status === "failed" || job.status === "cancelled") {
            const msg = job.error || job.message || "导入失败"
            if (msg.includes("已上传过")) {
              patchTask({ status: "duplicate" })
              setImportResult({ fileName: file.name, status: "duplicate", reused: 0 })
              toast.info(`《${file.name}》已导入过，跳过`)
            } else {
              patchTask({ status: "error", errorMessage: msg })
              setImportResult({ fileName: file.name, status: "error", message: msg })
              toast.error(msg)
            }
            return
          }
        }
        throw new Error("导入超过 30 分钟还没结束，稍后可在资料页确认结果")
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : "导入失败"
        patchTask({ status: "error", errorMessage: msg })
        setImportResult({
          fileName: file.name,
          status: "error",
          message: msg,
        })
        toast.error(msg)
      } finally {
        setImporting(false)
        setImportStage(null)
      }
    },
    [selectedCollectionId]
  )

  const onImportDrop = useCallback(
    (e: React.DragEvent<HTMLElement>) => {
      e.preventDefault()
      setDragging(false)
      const file = e.dataTransfer.files?.[0]
      if (file) void handleImport(file)
    },
    [handleImport]
  )

  const onImportInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0]
      if (file) {
        void handleImport(file)
        e.target.value = ""
      }
    },
    [handleImport]
  )


  // 第 4 个方式（导入书本包）走另一条链路：XHR 上传 + job 轮询
  const isPackageMode = active === "package"
  const busy = isPackageMode ? importing : uploading
  const busyText = isPackageMode ? importStage?.message || "导入中…" : "正在上传..."

  return (
    <AppShell maxWidth={1180}>
      <PageHeader title="导入资料" subtitle="把文档、图片或拍照资料交给 Tina 整理" />

      {/* 导入文件选择器 */}
      <input
        id="kb-import-input"
        ref={importInputRef}
        type="file"
        accept=".zip"
        className="sr-only"
        onChange={onImportInputChange}
      />

      {/* 文件选择器：sr-only 而不是 hidden —— 部分手机/平板浏览器对 display:none 的
          file input 不弹选择器（下面用 <label htmlFor> 原生触发，不靠 JS click） */}
      <input
        id="kb-upload-input"
        ref={fileInputRef}
        type="file"
        accept={currentAccept}
        capture={active === "camera" ? "environment" : undefined}
        multiple={active !== "camera"}
        className="sr-only"
        onChange={onFileInputChange}
      />

      {/* 拖拽上传区（第 4 个方式「导入书本包」复用这块，只是换成选 zip + 显示作业进度） */}
      <label
        htmlFor={busy ? undefined : isPackageMode ? "kb-import-input" : "kb-upload-input"}
        role="button"
        tabIndex={busy ? -1 : 0}
        aria-disabled={busy}
        onKeyDown={(e) => {
          if (e.key !== "Enter" && e.key !== " ") return
          e.preventDefault()
          if (busy) return
          const id = isPackageMode ? "kb-import-input" : "kb-upload-input"
          const input = document.getElementById(id) as HTMLInputElement | null
          input?.click()
        }}
        onDragOver={(e) => {
          e.preventDefault()
          if (!busy) setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          if (busy) {
            e.preventDefault()
            setDragging(false)
            return
          }
          if (isPackageMode) onImportDrop(e)
          else onDrop(e)
        }}
        onClick={(e) => {
          // 上传中阻止原生 label 触发文件选择
          if (busy) e.preventDefault()
        }}
        className={cn(
          "block w-full cursor-pointer rounded-lg border border-dashed p-10 text-center tabular-nums transition-colors focus-ring",
          dragging
            ? "border-primary bg-primary-soft/50 scale-[1.01]"
            : "border-line bg-surface",
          busy ? "cursor-wait" : "can-hover:hover:border-primary/40 can-hover:hover:bg-surface-soft/50",
        )}
      >
        {busy ? (
          <span className="flex flex-col items-center gap-3">
            <Loader2 className="w-8 h-8 text-primary animate-spin" strokeWidth={2} />
            <span role="status" className="text-card-title font-semibold text-ink-primary">{busyText}</span>
          </span>
        ) : (
          <>
            <span className="w-16 h-16 rounded-xl bg-primary-soft text-primary flex items-center justify-center mx-auto mb-4">
              {isPackageMode ? (
                <Package className="w-8 h-8" strokeWidth={2} />
              ) : (
                <UploadCloud className="w-8 h-8" strokeWidth={2} />
              )}
            </span>
            <span className="mb-1 block text-card-title font-semibold text-ink-primary">
              {isPackageMode
                ? "拖拽书本包（.zip）到这里，或点击选择"
                : "拖拽文件到这里，或点击选择文件"}
            </span>
            <span className="block text-caption text-ink-tertiary">
              {isPackageMode
                ? "书本包 = 分页 + 图片 + 题库；导入后可直接刷题，已导入过的会自动跳过"
                : `支持 ${SUPPORTED_LABEL}${maxUploadSize ? ` · 单文件最大 ${maxUploadSize}` : ""}`}
            </span>
          </>
        )}
      </label>

      <div className="my-3 flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line-light pb-3 text-small text-ink-soft">
        <label className="flex items-center gap-2">
          文件类型
          <select className="min-h-11 rounded-sm border border-line bg-surface px-2 md:min-h-8" value={active} onChange={(event) => setActive(event.target.value)}>
            {uploadMethods.map((method) => <option key={method.id} value={method.id}>{method.title}</option>)}
          </select>
        </label>
        {collections.length > 0 && (
          <label className="flex items-center gap-2">分区
            <select className="min-h-11 rounded-sm border border-line bg-surface px-2 md:min-h-8" value={selectedCollectionId} onChange={(event) => {
              setSelectedCollectionId(event.target.value)
              setSelectedGroupId("")
            }}>
              {collections.map((collection) => <option key={collection.id} value={collection.id}>{collection.name}</option>)}
            </select>
          </label>
        )}
        {groups.length > 0 && (
          <label className="flex items-center gap-2">资料组
            <select className="min-h-11 rounded-sm border border-line bg-surface px-2 md:min-h-8" value={selectedGroupId} onChange={(event) => setSelectedGroupId(event.target.value)}>
              <option value="">不加入资料组</option>
              {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
            </select>
          </label>
        )}
        {!isPackageMode && <label className="flex min-h-11 cursor-pointer items-center gap-2 md:min-h-8">
          <input type="checkbox" checked={forceOcr} onChange={(event) => setForceOcr(event.target.checked)} />
          增强扫描件识别
        </label>}
      </div>

      {/* 导入结果 */}
      {importResult && (
        <div
          className={cn(
            "mb-8 rounded-lg border px-4 py-3 text-body tabular-nums",
            importResult.status === "success"
              ? "border-success/30 bg-success-soft text-ink"
              : importResult.status === "duplicate"
                ? "border-warning/30 bg-warning-soft text-ink"
                : "border-danger/30 bg-danger-soft text-danger"
          )}
        >
          <div className="flex items-start gap-2">
            {importResult.status === "success" ? (
              <CheckCircle2 className="w-4 h-4 mt-0.5 text-success shrink-0" strokeWidth={2} />
            ) : importResult.status === "duplicate" ? (
              <FileUp className="w-4 h-4 mt-0.5 text-warning shrink-0" strokeWidth={2} />
            ) : (
              <XCircle className="w-4 h-4 mt-0.5 shrink-0" strokeWidth={2} />
            )}
            <div>
              <div className="font-medium">《{importResult.fileName}》</div>
              {importResult.status === "success" && (
                <div className="text-small text-ink-soft">
                  导入成功：新建 {importResult.imported ?? 0} 题，复用 {importResult.reused ?? 0} 题。现在可以打开资料开始练习。
                </div>
              )}
              {importResult.status === "duplicate" && (
                <div className="text-small text-ink-soft">该书已在你的知识库中（复用 {importResult.reused ?? 0} 题），已跳过。</div>
              )}
              {importResult.status === "error" && (
                <div className="text-small">{importResult.message || "导入失败"}</div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 任务区 */}
      {tasks.length > 0 && <div className="mt-8">
        <SectionHeader title="导入进度">
            <button
              type="button"
              onClick={() => setTasks((prev) => prev.filter((t) => t.status === "uploading" || t.status === "ocr" || t.status === "indexing"))}
              className="min-h-11 rounded-sm px-2 text-small text-ink-tertiary transition-colors focus-ring hover:text-ink-primary"
            >
              清空已完成
            </button>
        </SectionHeader>
          <div className="divide-y divide-line-light tabular-nums">
            {tasks.map((task, i) => (
              <TimelineStep
                key={task.id}
                index={i + 1}
                title={task.fileName}
                description={
                  task.stage
                    ? task.stage
                    : task.status === "uploading"
                    ? task.progress != null && task.progress > 0 && task.progress < 100
                      ? `正在上传资料… ${task.progress}%`
                      : "正在上传资料…"
                    : task.status === "ocr"
                      ? task.ocrTotalPages
                        ? `正在识别第 ${task.ocrCurrentPage ?? 0}/${task.ocrTotalPages} 页`
                        : "正在识别内容、帮你整理好资料"
                      : task.status === "indexing"
                        ? "正在识别内容、帮你整理好资料"
                      : task.status === "completed"
                        ? "已添加到资料"
                        : task.status === "duplicate"
                          ? "该文件已上传过，跳过"
                          : task.status === "error"
                            ? task.errorMessage || "处理失败"
                            : ""
                }
                status={
                  task.status === "uploading" || task.status === "ocr" || task.status === "indexing"
                    ? "loading"
                    : task.status === "completed"
                      ? "success"
                      : task.status === "duplicate"
                        ? "success"
                        : "error"
                }
                isLast={i === tasks.length - 1}
              />
            ))}
          </div>
      </div>}
    </AppShell>
  )
}
