import { useCallback } from "react"
import { ArrowLeft } from "lucide-react"

import { AppLogo } from "@/components/layout/AppLogo"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog"
import { BRAND_CONFIG } from "@/lib/brand"
import { LegalDocument } from "./LegalDocument"
import { LEGAL_DOCS, type LegalDoc } from "./legalDocs"
import { useSwipeBack } from "./useSwipeBack"

/**
 * 登录/注册页内的协议全文弹层：
 * 不切路由，打开再返回不会卸载表单，已填的邮箱、验证码、密码和勾选状态都保留。
 * 顶部返回栏固定不动，正文独立滚动；手机端左右滑动也可关闭。
 */
export function LegalDocDialog({
  doc,
  onClose,
}: {
  doc: LegalDoc | null
  onClose: () => void
}) {
  const close = useCallback(() => onClose(), [onClose])
  const swipe = useSwipeBack(close)
  const meta = doc ? LEGAL_DOCS[doc] : null

  return (
    <Dialog
      open={doc !== null}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="flex h-[min(90dvh,880px)] w-[calc(100%-1.5rem)] max-w-3xl flex-col gap-0 overflow-hidden rounded-2xl border border-line-soft bg-paper p-0 shadow-float sm:max-w-3xl"
        {...swipe}
      >
        <DialogTitle className="sr-only">{meta?.title ?? "协议全文"}</DialogTitle>
        <DialogDescription className="sr-only">
          {meta ? `版本：${meta.version}，左右滑动或点返回关闭` : ""}
        </DialogDescription>

        <header className="flex shrink-0 items-center justify-between gap-4 border-b border-line-soft/80 bg-paper/95 px-4 py-3 sm:px-6">
          <button
            type="button"
            onClick={onClose}
            className="-ml-2 inline-flex min-h-10 items-center gap-1.5 rounded-full px-2.5 text-small text-ink-soft transition-colors can-hover:hover:bg-paper-2 can-hover:hover:text-sea focus:outline-none focus-visible:ring-2 focus-visible:ring-sea-bright/40"
          >
            <ArrowLeft className="h-4 w-4" strokeWidth={2} />
            返回
          </button>
          <div className="flex items-center gap-2 text-ink-tertiary">
            <AppLogo className="h-6 w-6" />
            <span className="text-caption font-medium">{BRAND_CONFIG.name}</span>
          </div>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto scroll-thin px-5 pb-12 pt-5 sm:px-8 sm:pt-6">
          {doc && <LegalDocument doc={doc} />}
        </div>
      </DialogContent>
    </Dialog>
  )
}
