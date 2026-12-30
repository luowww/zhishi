import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Link } from "react-router-dom"
import { BookOpen, Download, FileText, Loader2, RefreshCw, Trash2 } from "lucide-react"
import { toast } from "sonner"
import { InsetGroup } from "@/components/blocks/InsetGroup"
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Progress } from "@/components/ui/progress"
import { Skeleton } from "@/components/ui/skeleton"
import {
  kbApi, publicLibraryApi,
  type PublicLibraryCatalog, type PublicLibraryItem, type PublicLibraryLicense,
} from "@/lib/api"
import { cn } from "@/lib/utils"

const TOUCH_TARGET = "min-h-[44px] min-w-[44px] md:min-h-0 md:min-w-0"
const ELEVATED_DIALOG = "rounded-xl border-0 bg-surface-elevated shadow-float"
const POLL_MS = 800

interface ActiveInstall {
  itemId: string
  jobId: string
  message: string
  progress: number | null
}

function formatSize(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return ""
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

/** 后台作业 error 形如 "AppError: 文件校验失败（SHA-256 不一致），已取消安装"：只给用户看人话部分。 */
function jobErrorMessage(raw: string | null | undefined, fallback: string) {
  const text = (raw || "").trim()
  if (!text) return fallback
  const index = text.indexOf(": ")
  return index >= 0 && index < 24 ? text.slice(index + 2) : text
}

function licenseBadgeVariant(license: PublicLibraryLicense) {
  return license.share_alike ? "warning" : "primary"
}

function PublicItemRow({
  item, install, busy, onDownload, onRemove,
}: {
  item: PublicLibraryItem
  install: ActiveInstall | null
  busy: boolean
  onDownload: (item: PublicLibraryItem) => void
  onRemove: (item: PublicLibraryItem) => void
}) {
  const docId = item.installed?.document_id
  const installing = install != null
  const Icon = item.file_type === "pdf" ? BookOpen : FileText
  const meta = [
    item.category,
    item.pages ? `${item.pages} 页` : null,
    formatSize(item.size),
  ].filter(Boolean).join(" · ")

  return (
    <div className="flex items-start gap-3 px-4 py-3 md:px-3">
      <span className="mt-0.5 grid size-9 shrink-0 place-items-center rounded-[11px] bg-surface-subtle text-sea">
        <Icon aria-hidden className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="min-w-0 text-[15.5px] font-medium leading-snug text-ink md:text-[14px]">{item.title}</span>
          <Badge variant={licenseBadgeVariant(item.license)}>{item.license.name}</Badge>
          {docId && !item.update_available && <Badge variant="success">已加入</Badge>}
          {docId && item.update_available && <Badge variant="info">有更新</Badge>}
        </div>
        {item.subtitle && (
          <p className="mt-0.5 truncate text-[13px] text-ink-soft md:text-caption">{item.subtitle}</p>
        )}
        <p className="mt-0.5 text-[13px] text-ink-soft tabular-nums md:text-caption">{meta}</p>
        <p className="mt-1 line-clamp-2 text-[13px] text-ink-disabled md:text-caption">{item.summary}</p>
        {installing && install && (
          <div role="status" className="mt-2 space-y-1">
            <p className="text-caption text-ink-soft tabular-nums">{install.message}</p>
            {typeof install.progress === "number" && (
              <Progress value={Math.round(install.progress * 100)} aria-label="下载进度" className="max-w-[260px]" />
            )}
          </div>
        )}
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1.5 sm:flex-row sm:items-center">
        {installing ? (
          <Button type="button" variant="secondary" size="sm" className={TOUCH_TARGET} disabled>
            <Loader2 aria-hidden className="size-4 animate-spin motion-reduce:animate-none" />处理中
          </Button>
        ) : docId ? (
          <>
            {item.update_available ? (
              <Button type="button" variant="soft" size="sm" className={TOUCH_TARGET} disabled={busy} onClick={() => onDownload(item)}>
                <Download aria-hidden />更新
              </Button>
            ) : (
              <Button asChild variant="soft" size="sm" className={TOUCH_TARGET}>
                <Link to={`/study/workspace/${encodeURIComponent(docId)}`}>打开</Link>
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className={TOUCH_TARGET}
              aria-label={`从资料库移除：${item.title}`}
              disabled={busy}
              onClick={() => onRemove(item)}
            >
              <Trash2 aria-hidden />
            </Button>
          </>
        ) : (
          <Button type="button" size="sm" className={TOUCH_TARGET} disabled={busy} onClick={() => onDownload(item)}>
            <Download aria-hidden />下载
          </Button>
        )}
      </div>
    </div>
  )
}

/**
 * 资料库「公开资料」书架：列出远端目录里已上架的公开资料与开放教材。
 * 下载由后端抓取并校验（大小 + SHA-256）后导入现有资料库；下载前展示协议与署名。
 */
export function PublicLibraryShelf({
  query, onChanged,
}: {
  query: string
  onChanged?: () => void
}) {
  const [catalog, setCatalog] = useState<PublicLibraryCatalog | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [dialogItem, setDialogItem] = useState<PublicLibraryItem | null>(null)
  const [install, setInstall] = useState<ActiveInstall | null>(null)
  const [removeItem, setRemoveItem] = useState<PublicLibraryItem | null>(null)
  const [removing, setRemoving] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const pollRef = useRef<number | null>(null)
  const mountedRef = useRef(true)
  const onChangedRef = useRef(onChanged)
  onChangedRef.current = onChanged

  const stopPolling = useCallback(() => {
    if (pollRef.current != null) {
      window.clearTimeout(pollRef.current)
      pollRef.current = null
    }
  }, [])

  const loadCatalog = useCallback(async (refresh = false) => {
    if (refresh) setRefreshing(true)
    else setLoading(true)
    setError(null)
    try {
      const next = await publicLibraryApi.catalog(refresh)
      if (mountedRef.current) setCatalog(next)
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : "公开资料目录加载失败")
      }
    } finally {
      if (mountedRef.current) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    void loadCatalog(false)
    return () => {
      mountedRef.current = false
      stopPolling()
    }
  }, [loadCatalog, stopPolling])

  const pollJob = useCallback((jobId: string, itemId: string) => {
    const tick = async () => {
      try {
        const job = await kbApi.getJob(jobId)
        if (!mountedRef.current) return
        if (job.status === "queued" || job.status === "running") {
          setInstall({
            itemId,
            jobId,
            message: job.message || "正在下载…",
            progress: typeof job.progress === "number" ? job.progress : null,
          })
          pollRef.current = window.setTimeout(() => void tick(), POLL_MS)
          return
        }
        stopPolling()
        setInstall(null)
        if (job.status === "done") {
          const result = (job.result ?? {}) as { indexing_status?: string }
          toast.success(result.indexing_status === "processing" ? "已加入资料库，正在后台解析" : "已加入资料库")
        } else {
          const message = jobErrorMessage(job.error, "下载失败，请稍后重试")
          setActionError(message)
          toast.error(message)
        }
        void loadCatalog(false)
        onChangedRef.current?.()
      } catch (err) {
        if (!mountedRef.current) return
        stopPolling()
        setInstall(null)
        const message = err instanceof Error ? err.message : "进度查询失败，请稍后重试"
        setActionError(message)
        toast.error(message)
      }
    }
    void tick()
  }, [loadCatalog, stopPolling])

  const startInstall = useCallback(async (item: PublicLibraryItem, force: boolean) => {
    setActionError(null)
    setDialogItem(null)
    setInstall({ itemId: item.id, jobId: "", message: "准备下载…", progress: null })
    try {
      const started = await publicLibraryApi.install(item.id, force)
      if (!mountedRef.current) return
      if (started.status === "already_installed") {
        setInstall(null)
        toast.success("该资料已在资料库中")
        void loadCatalog(false)
        onChangedRef.current?.()
        return
      }
      if (started.status === "started" && started.job_id) {
        setInstall({ itemId: item.id, jobId: started.job_id, message: "正在下载…", progress: null })
        pollJob(started.job_id, item.id)
        return
      }
      setInstall(null)
      const message = started.message || "下载没有开始，请稍后重试"
      setActionError(message)
      toast.error(message)
    } catch (err) {
      if (!mountedRef.current) return
      setInstall(null)
      const message = err instanceof Error ? err.message : "下载开始失败，请稍后重试"
      setActionError(message)
      toast.error(message)
    }
  }, [loadCatalog, pollJob])

  const confirmRemove = useCallback(async () => {
    const item = removeItem
    const docId = item?.installed?.document_id
    if (!item || !docId || removing) return
    setRemoving(true)
    setActionError(null)
    try {
      await kbApi.deleteDocument(docId)
      if (!mountedRef.current) return
      setRemoveItem(null)
      toast.success("已从资料库移除，可随时重新下载")
      void loadCatalog(false)
      onChangedRef.current?.()
    } catch (err) {
      if (mountedRef.current) {
        setActionError(err instanceof Error ? err.message : "移除失败，请稍后重试")
      }
    } finally {
      if (mountedRef.current) setRemoving(false)
    }
  }, [removeItem, removing, loadCatalog])

  const search = query.trim().toLowerCase()
  const groups = useMemo(() => {
    if (!catalog) return []
    return catalog.groups.map((group) => ({
      ...group,
      items: catalog.items.filter((item) => {
        if (item.group !== group.id) return false
        if (!search) return true
        return [item.title, item.subtitle, item.summary, item.category, item.license.name]
          .some((value) => (value || "").toLowerCase().includes(search))
      }),
    })).filter((group) => group.items.length > 0)
  }, [catalog, search])
  const total = groups.reduce((sum, group) => sum + group.items.length, 0)
  const license = dialogItem?.license

  if (loading && !catalog) {
    return <Skeleton role="status" aria-label="正在加载公开资料" className="h-14" />
  }
  if (error && !catalog) {
    return (
      <div role="alert" className="border-t border-line-light py-8 text-center">
        <p className="text-small text-ink">{error}</p>
        <Button
          type="button"
          variant="soft"
          size="sm"
          className={cn(TOUCH_TARGET, "mt-3")}
          onClick={() => void loadCatalog(true)}
        >
          重新加载
        </Button>
      </div>
    )
  }
  if (!catalog) return null

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <p className="text-caption text-ink-soft">
          官方整理与开放教材 · 共 {total} 份。下载前展示协议与署名，加入资料库后可随时删除、重新下载。
        </p>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={TOUCH_TARGET}
          disabled={refreshing}
          onClick={() => void loadCatalog(true)}
        >
          <RefreshCw aria-hidden className={cn("size-4", refreshing && "animate-spin motion-reduce:animate-none")} />
          刷新目录
        </Button>
      </div>

      {error && (
        <p role="alert" className="border-b border-line-light px-1 pb-2 text-small text-danger">{error}</p>
      )}
      {actionError && (
        <p role="alert" className="border-b border-line-light px-1 pb-2 text-small text-danger">{actionError}</p>
      )}

      {groups.length > 0 ? (
        groups.map((group) => (
          <div key={group.id} className="space-y-1.5">
            <InsetGroup
              title={group.name}
              rightHint={`${group.items.length} 份`}
              className="tabular-nums"
            >
              {group.items.map((item) => (
                <PublicItemRow
                  key={item.id}
                  item={item}
                  install={install?.itemId === item.id ? install : null}
                  busy={install != null || removing}
                  onDownload={(next) => {
                    setActionError(null)
                    setDialogItem(next)
                  }}
                  onRemove={(next) => {
                    setActionError(null)
                    setRemoveItem(next)
                  }}
                />
              ))}
            </InsetGroup>
            {group.description && (
              <p className="px-1 text-caption text-ink-disabled">{group.description}</p>
            )}
          </div>
        ))
      ) : (
        <div className="border-t border-line-light py-10 text-center">
          <p className="text-small font-medium text-ink">
            {search ? "没有找到匹配的公开资料" : "公开资料暂未上架"}
          </p>
        </div>
      )}

      <Dialog open={dialogItem != null} onOpenChange={(open) => { if (!open) setDialogItem(null) }}>
        <DialogContent className={ELEVATED_DIALOG}>
          {dialogItem && license && (
            <div className="space-y-4">
              <DialogHeader>
                <DialogTitle>{dialogItem.installed ? "更新公开资料？" : "下载并加入资料库？"}</DialogTitle>
                <DialogDescription className="tabular-nums">
                  {dialogItem.title}（{dialogItem.version}
                  {dialogItem.pages ? ` · ${dialogItem.pages} 页` : ""} · {formatSize(dialogItem.size)}）
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-2 rounded-[16px] border border-line-light bg-surface-subtle p-3">
                <div className="flex flex-wrap items-center gap-2 text-small">
                  <span className="font-medium text-ink">许可协议</span>
                  <Badge variant={licenseBadgeVariant(license)}>{license.name}</Badge>
                  {license.url && (
                    <a
                      href={license.url}
                      target="_blank"
                      rel="noreferrer"
                      className="text-sea underline underline-offset-2 focus-ring"
                    >
                      协议全文
                    </a>
                  )}
                </div>
                <p className="whitespace-pre-wrap break-words text-caption text-ink-soft">{license.attribution}</p>
                <p className="text-caption text-ink-soft">修改声明：{license.modifications || "未修改"}</p>
                {license.source_url && (
                  <p className="text-caption text-ink-soft">
                    来源：
                    <a
                      href={license.source_url}
                      target="_blank"
                      rel="noreferrer"
                      className="text-sea underline underline-offset-2 focus-ring"
                    >
                      原始页面
                    </a>
                  </p>
                )}
                {license.notes && <p className="text-caption text-ink-disabled">{license.notes}</p>}
              </div>
              <p className="text-caption text-ink-soft">
                下载会校验文件大小与 SHA-256；加入资料库「公开资料」分区后，可随时删除或重新下载。
              </p>
              {dialogItem.installed && (
                <p className="text-caption text-ink-soft">
                  更新会替换资料正文与解析内容，你的笔记、刷题记录与学习计划会保留在这份资料上；新版本解析失败时继续使用当前版本。
                </p>
              )}
              <DialogFooter>
                <Button
                  type="button"
                  variant="secondary"
                  className={TOUCH_TARGET}
                  onClick={() => setDialogItem(null)}
                >
                  取消
                </Button>
                <Button
                  type="button"
                  className={TOUCH_TARGET}
                  onClick={() => void startInstall(dialogItem, dialogItem.installed != null)}
                >
                  {dialogItem.installed ? "同意并更新" : "同意并下载"}
                </Button>
              </DialogFooter>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={removeItem != null}
        onOpenChange={(open) => {
          if (!open && !removing) {
            setRemoveItem(null)
            setActionError(null)
          }
        }}
      >
        <AlertDialogContent className={ELEVATED_DIALOG}>
          <AlertDialogHeader>
            <AlertDialogTitle>从资料库移除？</AlertDialogTitle>
            <AlertDialogDescription>
              将删除「{removeItem?.title}」及其解析内容、题库与相关记录；之后可在公开资料书架重新下载。此操作无法撤销。
            </AlertDialogDescription>
          </AlertDialogHeader>
          {actionError && <p role="alert" className="text-small text-danger">{actionError}</p>}
          <AlertDialogFooter>
            <AlertDialogCancel className={TOUCH_TARGET} disabled={removing}>取消</AlertDialogCancel>
            <AlertDialogAction
              className={cn(TOUCH_TARGET, "bg-danger text-danger-foreground hover:bg-danger/90")}
              disabled={removing}
              onClick={(event) => {
                event.preventDefault()
                void confirmRemove()
              }}
            >
              {removing ? "移除中…" : "移除"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
