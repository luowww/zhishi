import { useCallback, useEffect } from "react"
import { useLocation, useNavigate } from "react-router-dom"

import { AppLogo } from "@/components/layout/AppLogo"
import { BRAND_CONFIG } from "@/lib/brand"
import { ArrowLeft } from "lucide-react"
import { LegalDocument, type LegalDoc } from "./LegalDocument"
import { useSwipeBack } from "./useSwipeBack"

export function LegalPage({ doc }: { doc: LegalDoc }) {
  const navigate = useNavigate()
  const location = useLocation()

  /** 直接打开 /terms、/privacy（无站内上一页）时回登录页，避免返回到空白页或外部站点。 */
  const goBack = useCallback(() => {
    const historyIdx = (window.history.state as { idx?: number } | null)?.idx
    if (location.key === "default" || historyIdx === 0) {
      navigate("/login", { replace: true })
      return
    }
    navigate(-1)
  }, [location.key, navigate])

  const swipe = useSwipeBack(goBack)

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") goBack()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [goBack])

  return (
    <div
      data-swipe-scroll
      className="h-full overflow-y-auto scroll-thin bg-paper"
      {...swipe}
    >
      {/* 顶部返回栏吸顶：手机上滑到协议中段也能随时返回（左右滑动同样可返回） */}
      <header className="sticky top-0 z-20 border-b border-line-soft/80 bg-paper/90 backdrop-blur-md">
        <div className="pt-[env(safe-area-inset-top)]">
          <div className="mx-auto flex w-full max-w-3xl items-center justify-between gap-4 px-5 py-3 md:px-8">
            <button
              type="button"
              onClick={goBack}
              className="-ml-2 inline-flex min-h-10 items-center gap-1.5 rounded-full px-2.5 text-small text-ink-soft transition-colors can-hover:hover:bg-paper-2 can-hover:hover:text-sea focus:outline-none focus-visible:ring-2 focus-visible:ring-sea-bright/40"
            >
              <ArrowLeft className="h-4 w-4" strokeWidth={2} />
              返回
            </button>
            <div className="flex items-center gap-2 text-ink-tertiary">
              <AppLogo className="h-6 w-6" />
              <span className="text-caption font-medium">{BRAND_CONFIG.name}</span>
            </div>
          </div>
        </div>
      </header>

      <div className="mx-auto w-full max-w-3xl px-5 pb-16 pt-6 md:px-8 md:pt-8">
        <LegalDocument doc={doc} />
      </div>
    </div>
  )
}
