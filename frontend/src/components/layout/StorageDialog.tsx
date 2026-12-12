import { useCallback, useEffect, useState } from "react"
import { Cloud, CloudOff, Download, HardDrive, Loader2, Upload } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { authApi, storageApi, type StorageItem } from "@/lib/api"
import { toast } from "sonner"

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B"
  const gb = bytes / 1024 ** 3
  if (gb >= 1) return `${gb.toFixed(2)} GB`
  const mb = bytes / 1024 ** 2
  if (mb >= 1) return `${mb.toFixed(1)} MB`
  return `${Math.round(bytes / 1024)} KB`
}

export function StorageDialog({
  open,
  onOpenChange,
  onChanged,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onChanged?: () => void
}) {
  const [items, setItems] = useState<StorageItem[]>([])
  const [usage, setUsage] = useState<{ used_bytes: number; limit_bytes: number } | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState<string>("")

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const [list, quota] = await Promise.all([storageApi.items(), authApi.storage()])
      setItems(list.items ?? [])
      setUsage(quota)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "存储信息加载失败")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (open) void refresh()
  }, [open, refresh])

  const run = async (docId: string, action: () => Promise<unknown>, success: string) => {
    setBusy(docId)
    try {
      await action()
      toast.success(success)
      await refresh()
      onChanged?.()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "操作失败")
    } finally {
      setBusy("")
    }
  }

  const used = usage?.used_bytes ?? 0
  const limit = usage?.limit_bytes ?? 5 * 1024 ** 3
  const percent = Math.min(100, (used / Math.max(1, limit)) * 100)
  const full = used >= limit

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <HardDrive className="h-4 w-4" />
            云存储
          </DialogTitle>
          <DialogDescription>只统计资料文件，不统计聊天、学习和刷题记录。</DialogDescription>
        </DialogHeader>

        <div className="rounded-lg border border-line-light bg-paper-2/60 p-3">
          <div className="flex items-center justify-between text-caption">
            <span className="text-ink-soft">已用空间</span>
            <span className="tabular-nums text-ink">
              {formatBytes(used)} / {formatBytes(limit)}
            </span>
          </div>
          <div className="mt-2 h-2 overflow-hidden rounded-full bg-line-light">
            <div
              className={full ? "h-full rounded-full bg-danger" : "h-full rounded-full bg-sea"}
              style={{ width: `${percent}%` }}
            />
          </div>
          {full ? <p className="mt-2 text-[11px] text-danger">云空间已满，无法继续上传新资料。</p> : null}
        </div>

        <div className="max-h-[50vh] space-y-2 overflow-y-auto pr-1">
          {loading ? (
            <div className="flex items-center justify-center py-8 text-caption text-ink-tertiary">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              正在加载资料…
            </div>
          ) : items.length === 0 ? (
            <p className="py-8 text-center text-caption text-ink-tertiary">还没有资料</p>
          ) : (
            items.map((item) => {
              const isBusy = busy === item.id
              const size = item.local_cached ? item.local_bytes : item.cloud_bytes
              return (
                <div
                  key={item.id}
                  className="flex items-center gap-3 rounded-lg border border-line-light px-3 py-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      {item.state === "cloud_only" ? (
                        <Cloud className="h-3.5 w-3.5 text-ink-disabled" />
                      ) : item.state === "synced" ? (
                        <Cloud className="h-3.5 w-3.5 text-sea" />
                      ) : item.state === "paused" ? (
                        <CloudOff className="h-3.5 w-3.5 text-ink-tertiary" />
                      ) : null}
                      <p className="truncate text-small font-medium text-ink">{item.name}</p>
                    </div>
                    <p className="mt-0.5 text-[11px] text-ink-tertiary">
                      {formatBytes(size)}
                      {item.state === "local" ? " · 仅本机" : null}
                      {item.state === "synced" ? " · 已同步到云" : null}
                      {item.state === "cloud_only" ? " · 仅云端，本机未缓存" : null}
                      {item.state === "paused" ? " · 云端副本保留，已暂停同步" : null}
                    </p>
                  </div>

                  {item.state === "local" ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={isBusy || full}
                      onClick={() =>
                        void run(item.id, () => storageApi.upload(item.id), "已上传到云端")
                      }
                    >
                      {isBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
                      上传到云
                    </Button>
                  ) : null}

                  {item.state === "cloud_only" ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={isBusy}
                      onClick={() =>
                        void run(item.id, () => storageApi.download(item.id), "已下载到本机")
                      }
                    >
                      {isBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
                      下载到本机
                    </Button>
                  ) : null}

                  {item.state === "synced" ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={isBusy}
                      onClick={() =>
                        void run(item.id, () => storageApi.pause(item.id, true), "已暂停同步")
                      }
                    >
                      暂停同步
                    </Button>
                  ) : null}

                  {item.state === "paused" ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={isBusy}
                      onClick={() =>
                        void run(item.id, () => storageApi.pause(item.id, false), "已恢复同步")
                      }
                    >
                      恢复同步
                    </Button>
                  ) : null}
                </div>
              )
            })
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
