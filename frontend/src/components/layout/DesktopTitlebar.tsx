import { useEffect, useState } from "react"
import { Minus, Square, X, Copy, PanelLeftClose, PanelLeftOpen, Sparkles } from "lucide-react"
import { useLocation } from "react-router-dom"
import { hasDedicatedAiStream } from "@/data/nav"
import { useUI } from "@/context/UIContext"
import { cn } from "@/lib/utils"

type ElectronBridge = {
  isElectron?: boolean
  minimizeWindow?: () => Promise<void>
  toggleMaximizeWindow?: () => Promise<boolean>
  closeWindow?: () => Promise<void>
  isWindowMaximized?: () => Promise<boolean>
  onWindowMaximizedChange?: (handler: (maximized: boolean) => void) => () => void
}

function bridge(): ElectronBridge | undefined {
  return (window as unknown as { zhishi?: ElectronBridge }).zhishi
}

/**
 * 桌面端 40px 极简窗栏（02.05.03 冻结规范）：
 * 与左侧栏无缝共用 bg-shell 暖灰外框，零沉重边框，仅 Electron 渲染。
 */
export function DesktopTitlebar() {
  const api = bridge()
  const { pathname } = useLocation()
  const { sidebarCollapsed, toggleSidebar, tinaOpen, toggleTina } = useUI()
  const [maximized, setMaximized] = useState(false)
  const dedicatedAi = hasDedicatedAiStream(pathname)

  useEffect(() => {
    if (!api?.isElectron) return
    void api.isWindowMaximized?.().then((value) => setMaximized(Boolean(value)))
    const off = api.onWindowMaximizedChange?.((value) => setMaximized(value))
    return () => off?.()
  }, [api])

  if (!api?.isElectron) return null

  return (
    <div
      data-no-tip
      className="electron-titlebar relative z-[60] flex h-[40px] shrink-0 select-none items-center gap-1.5 bg-shell px-3 text-ink"
    >
      <div className="electron-drag-region absolute inset-0" aria-hidden="true" />
      <button
        type="button"
        onClick={toggleSidebar}
        className="electron-no-drag relative inline-flex h-7 w-7 items-center justify-center rounded-md text-ink-soft transition-colors hover:bg-hover-soft hover:text-ink"
        aria-label={sidebarCollapsed ? "展开侧边栏" : "折叠侧边栏"}
        title={sidebarCollapsed ? "展开侧边栏" : "折叠侧边栏"}
      >
        {sidebarCollapsed ? (
          <PanelLeftOpen className="h-[15px] w-[15px]" strokeWidth={1.75} />
        ) : (
          <PanelLeftClose className="h-[15px] w-[15px]" strokeWidth={1.75} />
        )}
      </button>
      {sidebarCollapsed && (
        <span className="relative ml-1 text-[13.5px] font-semibold tracking-[-0.01em] text-ink">
          竹渐
        </span>
      )}
      <div className="flex-1" />
      <div className="electron-no-drag relative flex items-center gap-0.5">
        {!dedicatedAi && (
          <>
            <button
              type="button"
              onClick={toggleTina}
              className={cn(
                "mr-1.5 inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium transition-colors",
                tinaOpen
                  ? "bg-sea-subtle text-sea"
                  : "text-ink-soft hover:bg-hover-soft hover:text-ink",
              )}
              aria-label="Tina 伴读"
              aria-pressed={tinaOpen}
              title="展开/收起 Tina 伴读栏（Ctrl+J）"
            >
              <Sparkles className="h-3.5 w-3.5" strokeWidth={1.8} />
              Tina
            </button>
            <span className="mx-1 h-3.5 w-px bg-line-light" aria-hidden="true" />
          </>
        )}
        <button
          type="button"
          onClick={() => void api.minimizeWindow?.()}
          className="inline-flex h-7 w-8 items-center justify-center rounded-md text-ink-soft transition-colors hover:bg-hover-soft hover:text-ink"
          aria-label="最小化"
          title="最小化"
        >
          <Minus className="h-3.5 w-3.5" strokeWidth={1.8} />
        </button>
        <button
          type="button"
          onClick={() => void api.toggleMaximizeWindow?.().then((value) => setMaximized(Boolean(value)))}
          className="inline-flex h-7 w-8 items-center justify-center rounded-md text-ink-soft transition-colors hover:bg-hover-soft hover:text-ink"
          aria-label={maximized ? "还原" : "最大化"}
          title={maximized ? "还原" : "最大化"}
        >
          {maximized ? <Copy className="h-3 w-3" strokeWidth={1.8} /> : <Square className="h-3 w-3" strokeWidth={1.8} />}
        </button>
        <button
          type="button"
          onClick={() => void api.closeWindow?.()}
          className="inline-flex h-7 w-8 items-center justify-center rounded-md text-ink-soft transition-colors hover:bg-danger hover:text-white"
          aria-label="关闭"
          title="关闭"
        >
          <X className="h-3.5 w-3.5" strokeWidth={1.8} />
        </button>
      </div>
    </div>
  )
}
