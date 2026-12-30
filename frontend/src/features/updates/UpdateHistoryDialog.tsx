import { Badge } from "@/components/ui/badge"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import type { UpdateRelease } from "@/types/electron"
import { UpdateNotesList } from "./UpdateNotesList"

/** 「查看完整更新日志」：跨版本累积的更新说明，跳过版本的用户也能看到错过了什么 */
export function UpdateHistoryDialog({
  open,
  onOpenChange,
  releases,
  latestVersion,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  releases: UpdateRelease[]
  latestVersion?: string
}) {
  const entries = releases.filter((release) => release.highlights.length > 0)
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton
        className="w-[calc(100%-2rem)] max-w-lg gap-4 rounded-2xl border border-line-soft bg-paper p-6 sm:max-w-lg"
      >
        <DialogHeader>
          <DialogTitle>更新日志</DialogTitle>
          <DialogDescription>竹渐各版本的功能变化与修复记录</DialogDescription>
        </DialogHeader>
        <div className="max-h-[60vh] space-y-5 overflow-y-auto pr-1">
          {entries.length === 0 ? (
            <p className="text-small text-ink-soft">暂时还没有可查看的历史更新记录。</p>
          ) : (
            entries.map((release) => (
              <section key={release.version}>
                <div className="flex items-baseline gap-2">
                  <h3 className="text-small font-medium text-ink">v{release.version}</h3>
                  {latestVersion && release.version === latestVersion ? (
                    <Badge variant="primary" size="sm">
                      最新
                    </Badge>
                  ) : null}
                  {release.date ? (
                    <span className="text-caption text-ink-tertiary">{release.date}</span>
                  ) : null}
                </div>
                <UpdateNotesList highlights={release.highlights} className="mt-2" />
              </section>
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
