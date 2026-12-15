import { useState, useRef, useCallback, useEffect } from "react"
import { useSearchParams } from "react-router-dom"
import {
  UploadCloud,
  FileText,
  Image,
  Camera,
  CheckCircle2,
  Loader2,
  FileUp,
  XCircle,
  Package,
} from "lucide-react"
import { AppShell } from "@/components/layout/AppShell"
import { PageHeader } from "@/components/blocks/PageHeader"
import { SectionHeader } from "@/components/blocks/SectionHeader"
import { EmptyState } from "@/components/ui/empty-state"
import { TimelineStep } from "@/components/blocks/TimelineStep"
import { cn } from "@/lib/utils"
import { SegmentedTabs } from "@/components/ui/segmented-tabs"
import { kbApi, systemApi, type MaterialKindItem } from "@/lib/api"
import { notifyCompletedTasks } from "@/lib/taskNotify"
import { toast } from "sonner"
import { addPendingUpload, removePendingUpload } from "./pendingUploads"
import type { DocumentGroupItem, KbCollection } from "@/types"

const SUPPORTED_EXTENSIONS = [".txt", ".md", ".csv", ".json", ".html", ".htm", ".pdf", ".docx"]
const SUPPORTED_LABEL = "TXT, MD, CSV, JSON, HTML, PDF, DOCX"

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
    return reason || "需要 OCR，但当前不可用（可换小一点的 PDF，或先在设置里装 MinerU）"
  }
  if (status === "error" || status === "failed") {
    return reason || "索引失败"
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
  completedSegments?: number
  totalSegments?: number
  ocrCurrentPage?: number
  ocrTotalPages?: number
}

const uploadMethods = [
  {
    id: "doc",
    icon: FileText,
    title: "上传文档",
    desc: "PDF、TXT、MD、DOCX",
    accept: ".pdf,.txt,.md,.docx,.csv,.json,.html,.htm",
  },
  {
    id: "image",
    icon: Image,
    title: "图片 OCR",
    desc: "从图片识别文字",
    accept: ".png,.jpg,.jpeg,.webp",
  },
  {
    id: "camera",
    icon: Camera,
    title: "拍照识别",
    desc: "拍照后整理成资料",
    accept: "image/*",
  },
  {
    id: "package",
    icon: Package,
    title: "导入书本包",
    desc: "别人分享的 zip，分页/图片/题库一起复用",
    accept: ".zip",
  },
]

export function UploadPage() {
  const [materialKinds, setMaterialKinds] = useState<MaterialKindItem[]>([])

  useEffect(() => {
    systemApi
      .getPlugins()
      .then((status) => setMaterialKinds(status.kinds ?? []))
      .catch(() => setMaterialKinds([]))
  }, [])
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
            selectedGroupId || undefined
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
    (e: React.DragEvent<HTMLButtonElement>) => {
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

  const completedCount = tasks.filter((t) => t.status === "completed").length
  const processingCount = tasks.filter((t) => t.status === "uploading" || t.status === "ocr" || t.status === "indexing").length

  // 第 4 个方式（导入书本包）走另一条链路：XHR 上传 + job 轮询
  const isPackageMode = active === "package"
  const busy = isPackageMode ? importing : uploading
  const busyText = isPackageMode ? importStage?.message || "导入中…" : "正在上传..."
  const errorCount = tasks.filter((t) => t.status === "error").length
  const duplicateCount = tasks.filter((t) => t.status === "duplicate").length
  const recognitionDone = processingCount === 0 && completedCount + duplicateCount > 0
  const recognitionFailed = errorCount > 0 && errorCount === tasks.length

  return (
    <AppShell maxWidth={1180}>
      <PageHeader title="上传到知识库" subtitle="把文档、图片或拍照资料交给 Tina 整理" />

      <section aria-labelledby="upload-stats-title" className="mb-8 border-t border-line-light pt-4">
        <h2 id="upload-stats-title" className="mb-3 text-[15px] font-semibold text-ink">上传统计</h2>
        <dl className="grid grid-cols-4 gap-2 tabular-nums">
          {[
            { label: "总数", value: tasks.length },
            { label: "处理中", value: processingCount },
            { label: "完成", value: completedCount + duplicateCount },
            { label: "失败", value: errorCount },
          ].map(({ label, value }) => (
            <div key={label}>
              <dt className="text-caption text-ink-soft">{label}</dt>
              <dd className="mt-0.5 text-[20px] font-semibold text-ink">{value}</dd>
            </div>
          ))}
        </dl>
      </section>

      {materialKinds.length > 0 && (
        <div className="mb-6 rounded-lg border border-line-soft bg-surface px-4 py-3 text-small text-ink-soft">
          <span className="font-medium text-ink-primary">插件资料类型</span>
          <span className="ml-2">
            上传解析完成后会自动识别：{materialKinds.map((k) => k.title).join("、")}
          </span>
          <span className="ml-2 text-caption text-ink-tertiary">
            （识别与处理在后台进行，不阻塞上传）
          </span>
        </div>
      )}

      {collections.length > 0 && (
        <div className="mb-6 space-y-4">
          <div>
            <div className="text-small text-ink-tertiary mb-2">上传到分区</div>
            <SegmentedTabs
              tabs={collections.map((c) => ({
                label: `${c.name}${c.zone === "life" ? " · 生活" : " · 学习"}`,
                value: c.id,
              }))}
              value={selectedCollectionId}
              onChange={(id) => {
                setSelectedCollectionId(id)
                setSelectedGroupId("")
              }}
            />
          </div>
          {groups.length > 0 && (
            <div>
              <div className="text-small text-ink-tertiary mb-2">可选：加入资料组</div>
              <select
                className="h-11 px-3 rounded-sm border border-line bg-surface text-body w-full sm:h-10 sm:w-auto sm:min-w-[220px]"
                value={selectedGroupId}
                onChange={(e) => setSelectedGroupId(e.target.value)}
              >
                <option value="">不加入资料组</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
      )}

      {/* 流程条 */}
      <div className="mb-8 border-y border-line-light py-5">
        <div className="flex items-center justify-between max-w-2xl mx-auto">
          {[
            { label: "上传", icon: UploadCloud, done: tasks.length > 0 },
            {
              label: recognitionFailed ? "解析/索引失败" : "解析/索引",
              icon: recognitionFailed ? XCircle : Loader2,
              done: recognitionDone,
              active: processingCount > 0,
              failed: recognitionFailed,
            },
            { label: "摘要/标签", icon: FileText, done: completedCount > 0 },
            { label: "加入知识库", icon: CheckCircle2, done: completedCount > 0 },
          ].map((step, i, arr) => (
            <div key={step.label} className="flex items-center flex-1 last:flex-none">
              <div className="flex flex-col items-center gap-2">
                <div
                  className={cn(
                    "w-10 h-10 rounded-full flex items-center justify-center transition-colors",
                    step.failed
                      ? "bg-surface-soft text-danger border border-line-soft"
                      : step.done
                      ? "bg-success text-primary-foreground"
                      : step.active
                        ? "bg-primary text-primary-foreground"
                        : "bg-surface-soft text-ink-tertiary border border-line-soft"
                  )}
                >
                  <step.icon
                    className={cn("w-5 h-5", step.active && "animate-spin")}
                    strokeWidth={2}
                  />
                </div>
                <span
                  className={cn(
                    "text-small font-medium",
                    step.failed ? "text-danger" : step.done ? "text-success" : step.active ? "text-primary" : "text-ink-tertiary"
                  )}
                >
                  {step.label}
                </span>
              </div>
              {i < arr.length - 1 && (
                <div
                  className={cn(
                    "flex-1 h-0.5 mx-3 mb-6 rounded-full",
                    step.done ? "bg-success" : "bg-line-soft"
                  )}
                />
              )}
            </div>
          ))}
        </div>
      </div>

      {/* 上传方式与书本包导入 */}
      <div className="mb-8 divide-y divide-line-light">
        {uploadMethods.map((m) => (
          <button
            key={m.id}
            type="button"
            aria-pressed={active === m.id}
            onClick={() => setActive(m.id)}
            className="flex min-h-11 w-full items-center gap-3 rounded-sm px-2 py-2.5 text-left transition-colors focus-ring can-hover:hover:bg-hover-soft aria-pressed:bg-hover-soft"
          >
            <div
              className={cn(
                "flex size-9 shrink-0 items-center justify-center rounded-md transition-colors",
                active === m.id ? "bg-primary text-primary-foreground" : "bg-primary-soft text-primary"
              )}
            >
              <m.icon className="w-5 h-5" strokeWidth={2} />
            </div>
            <span className="min-w-0">
              <span className="block text-[14px] font-medium text-ink">{m.title}</span>
              <span className="block text-caption text-ink-soft">{m.desc}</span>
            </span>
          </button>
        ))}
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
                  导入成功：新建 {importResult.imported ?? 0} 题，复用 {importResult.reused ?? 0} 题。书本已分段并完成向量化。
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

      {/* 导入文件选择器 */}
      <input
        ref={importInputRef}
        type="file"
        accept=".zip"
        className="hidden"
        onChange={onImportInputChange}
      />

      {/* 隐藏的文件选择器 */}
      <input
        ref={fileInputRef}
        type="file"
        accept={currentAccept}
        multiple
        className="hidden"
        onChange={onFileInputChange}
      />

      {/* 拖拽上传区（第 4 个方式「导入书本包」复用这块，只是换成选 zip + 显示作业进度） */}
      <button
        type="button"
        aria-disabled={busy}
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
        onClick={() => {
          if (busy) return
          if (isPackageMode) importInputRef.current?.click()
          else fileInputRef.current?.click()
        }}
        className={cn(
          "block w-full rounded-2xl border border-dashed p-10 text-center tabular-nums transition-colors focus-ring",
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
      </button>

      {/* PDF 强制 OCR 选项（导入书本包时不适用） */}
      {!isPackageMode && (
        <label className="mt-3 flex min-h-11 items-center gap-2 text-small text-ink-soft cursor-pointer select-none">
          <input
            type="checkbox"
            checked={forceOcr}
            onChange={(e) => setForceOcr(e.target.checked)}
            className="h-4 w-4"
          />
          强制 OCR：把 PDF 当扫描件整篇走 MinerU（公式/结构缺失的会自动识别，一般无需勾选）
        </label>
      )}

      {/* 任务区 */}
      <div className="mt-8">
        <SectionHeader title="上传任务">
          {tasks.length > 0 && (
            <button
              type="button"
              onClick={() => setTasks((prev) => prev.filter((t) => t.status === "uploading" || t.status === "ocr" || t.status === "indexing"))}
              className="min-h-11 rounded-sm px-2 text-small text-ink-tertiary transition-colors focus-ring hover:text-ink-primary"
            >
              清空已完成
            </button>
          )}
        </SectionHeader>
        {tasks.length > 0 ? (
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
                    ? "正在上传到服务器..."
                    : task.status === "ocr"
                      ? task.ocrTotalPages
                        ? `OCR 识别中：第 ${task.ocrCurrentPage ?? 0}/${task.ocrTotalPages} 页`
                        : "OCR 识别中..."
                      : task.status === "indexing"
                      ? `正在索引 ${task.completedSegments ?? 0}/${task.totalSegments ?? "?"} 段`
                      : task.status === "completed"
                        ? "已入库 · 索引完成"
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
        ) : (
          <EmptyState
            icon={FileUp}
            title="还没有上传任务"
            description="选择上方的上传方式或拖拽文件开始上传"
            size="md"
          />
        )}
      </div>
    </AppShell>
  )
}
