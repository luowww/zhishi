import { useCallback, useRef } from "react"
import { ArrowLeft } from "lucide-react"

import { AppLogo } from "@/components/layout/AppLogo"
import { BRAND_CONFIG } from "@/lib/brand"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog"
import { LegalDocument } from "./LegalDocument"
import { LEGAL_DOCS, type LegalDoc } from "./legalDocs"
import { useSwipeBack } from "./useSwipeBack"

/**
 * 登录/注册页内的协议全文弹层：
 * 不切路由，打开再返回不会卸载表单，已填的邮箱、验证码、密码和勾选状态都保留。
 * 顶部返回栏固定不动，正文独立滚动；手机端从左右边缘快速滑动也可关闭。
 * 关闭后把焦点还给打开弹层的触发按钮。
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
  const restoreFocusRef = useRef<HTMLElement | null>(null)

  const restoreFocus = useCallback(() => {
    const target = restoreFocusRef.current
    restoreFocusRef.current = null
    if (target && document.contains(target)) {
      target.focus({ preventScroll: true })
    }
  }, [])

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
        onOpenAutoFocus={() => {
          // 自动聚焦弹层之前先记住触发按钮，关闭时还原焦点
          const active = document.activeElement
          if (active instanceof HTMLElement && !active.closest('[role="dialog"]')) {
            restoreFocusRef.current = active
          }
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          restoreFocus()
        }}
        {...swipe}
      >
        <DialogTitle className="sr-only">{meta?.title ?? "协议全文"}</DialogTitle>
        <DialogDescription className="sr-only">
          {meta ? `版本：${meta.version}，从左右边缘滑动或点返回关闭` : ""}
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

        <div
          data-swipe-scroll
          className="min-h-0 flex-1 overflow-y-auto scroll-thin px-5 pb-12 pt-5 sm:px-8 sm:pt-6"
        >
          {doc && <LegalDocument doc={doc} />}
        </div>
      </DialogContent>
    </Dialog>
  )
}
