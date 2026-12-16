import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react"
import { hasDedicatedAiStream } from "@/data/nav"

export type AiRailSide = "right" | "left"
export type TinaContextKind = "page" | "document"

const AI_RAIL_SIDE_KEY = "zhujian.aiRailSide"

interface UIState {
  aiRailSide: AiRailSide
  toggleAiRailSide: () => void
  sidebarCollapsed: boolean
  rightPanelOpen: boolean
  mobileMenuOpen: boolean
  hasCustomRightPanel: boolean
  /** 全局上下文 Tina 伴读栏（桌面右侧 368px / 移动底部 BottomSheet） */
  tinaOpen: boolean
  tinaContextLabel: string | null
  tinaContextKind: TinaContextKind
  tinaContextPath: string | null
  setTinaContextPath: (pathname: string) => void
  tinaPendingPrompt: string | null
  tinaCameraPending: boolean
  toggleSidebar: () => void
  setSidebarCollapsed: (v: boolean) => void
  toggleRightPanel: () => void
  setRightPanelOpen: (v: boolean) => void
  setMobileMenuOpen: (v: boolean) => void
  toggleMobileMenu: () => void
  registerRightPanel: () => () => void
  toggleTina: () => void
  setTinaOpen: (v: boolean) => void
  setTinaContextLabel: (label: string | null, kind?: TinaContextKind) => void
  openTinaWithPrompt: (prompt: string) => void
  consumeTinaPrompt: () => string | null
  openTinaCamera: () => void
  consumeTinaCamera: () => boolean
}

const UIContext = createContext<UIState | null>(null)

const isElectronShell = () =>
  typeof window !== "undefined" && Boolean((window as unknown as { zhishi?: { isElectron?: boolean } }).zhishi?.isElectron)

export function UIProvider({ children }: { children: ReactNode }) {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    const w = typeof window !== "undefined" ? window.innerWidth : 1280
    // 平板（768–1199）默认收起窄图标轨，桌面 ≥1200 默认展开 254px 无框侧栏
    return w >= 768 && w < 1200
  })
  const [aiRailSide, setAiRailSide] = useState<AiRailSide>(() => {
    try {
      return localStorage.getItem(AI_RAIL_SIDE_KEY) === "left" ? "left" : "right"
    } catch {
      return "right"
    }
  })
  const toggleAiRailSide = useCallback(() => {
    setAiRailSide((side) => side === "right" ? "left" : "right")
  }, [])
  useEffect(() => {
    try {
      localStorage.setItem(AI_RAIL_SIDE_KEY, aiRailSide)
    } catch {
      // The preference still applies for this session when storage is unavailable.
    }
  }, [aiRailSide])
  const [rightPanelOpen, setRightPanelOpen] = useState(false)
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const [hasCustomRightPanel, setHasCustomRightPanel] = useState(false)
  const [tinaOpen, setTinaOpen] = useState(false)
  const [tinaContext, setTinaContext] = useState<{
    pathname: string | null; label: string | null; kind: TinaContextKind
  }>({ pathname: null, label: null, kind: "page" })
  const setTinaContextPath = useCallback((pathname: string) => {
    setTinaContext((current) => current.pathname === pathname ? current : { pathname, label: null, kind: "page" })
  }, [])
  const setTinaContextLabel = useCallback((label: string | null, kind: TinaContextKind = "page") => {
    setTinaContext((current) => ({ pathname: current.pathname, label, kind }))
  }, [])
  const [tinaPendingPrompt, setTinaPendingPrompt] = useState<string | null>(null)
  const [tinaCameraPending, setTinaCameraPending] = useState(false)
  const customCountRef = useRef(0)
  const promptRef = useRef<string | null>(null)
  const cameraPendingRef = useRef(false)
  const prevWidthRef = useRef(typeof window !== "undefined" ? window.innerWidth : 1280)

  const registerRightPanel = useCallback(() => {
    customCountRef.current += 1
    setHasCustomRightPanel(true)
    return () => {
      customCountRef.current = Math.max(0, customCountRef.current - 1)
      setHasCustomRightPanel(customCountRef.current > 0)
    }
  }, [])

  const toggleTina = useCallback(() => setTinaOpen((v) => !v), [])

  const openTinaWithPrompt = useCallback((prompt: string) => {
    const trimmed = prompt.trim()
    if (trimmed) {
      promptRef.current = trimmed
      setTinaPendingPrompt(trimmed)
    }
    setTinaOpen(true)
  }, [])

  const consumeTinaPrompt = useCallback(() => {
    const next = promptRef.current
    promptRef.current = null
    setTinaPendingPrompt(null)
    return next
  }, [])

  const openTinaCamera = useCallback(() => {
    cameraPendingRef.current = true
    setTinaCameraPending(true)
    setTinaOpen(true)
  }, [])

  const consumeTinaCamera = useCallback(() => {
    const next = cameraPendingRef.current
    cameraPendingRef.current = false
    setTinaCameraPending(false)
    return next
  }, [])

  useEffect(() => {
    const onResize = () => {
      const prev = prevWidthRef.current
      const w = window.innerWidth
      prevWidthRef.current = w
      if (isElectronShell()) {
        setMobileMenuOpen(false)
        return
      }
      if (w >= 768 && w < 1200) {
        if (prev < 768 || prev >= 1200) setSidebarCollapsed(true)
        setMobileMenuOpen(false)
      } else if (w >= 1200) {
        if (prev < 1200) setSidebarCollapsed(false)
        setMobileMenuOpen(false)
      }
    }
    window.addEventListener("resize", onResize)
    return () => window.removeEventListener("resize", onResize)
  }, [])

  // 全局 Ctrl/Cmd + J 快捷键一键展开/收起 Tina 伴读栏（单对话流页自动忽略）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "j") {
        if (typeof window !== "undefined" && hasDedicatedAiStream(window.location.pathname)) {
          return
        }
        e.preventDefault()
        setTinaOpen((v) => !v)
      }
      if (e.key === "Escape" && rightPanelOpen) {
        setRightPanelOpen(false)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [rightPanelOpen])

  return (
    <UIContext.Provider
      value={{
        aiRailSide,
        toggleAiRailSide,
        sidebarCollapsed,
        rightPanelOpen,
        mobileMenuOpen,
        hasCustomRightPanel,
        tinaOpen,
        tinaContextLabel: tinaContext.label,
        tinaContextKind: tinaContext.kind,
        tinaContextPath: tinaContext.pathname,
        setTinaContextPath,
        tinaPendingPrompt,
        tinaCameraPending,
        toggleSidebar: () => setSidebarCollapsed((v) => !v),
        setSidebarCollapsed,
        toggleRightPanel: () => setRightPanelOpen((v) => !v),
        setRightPanelOpen,
        setMobileMenuOpen,
        toggleMobileMenu: () => setMobileMenuOpen((v) => !v),
        registerRightPanel,
        toggleTina,
        setTinaOpen,
        setTinaContextLabel,
        openTinaWithPrompt,
        consumeTinaPrompt,
        openTinaCamera,
        consumeTinaCamera,
      }}
    >
      {children}
    </UIContext.Provider>
  )
}

export function useUI() {
  const ctx = useContext(UIContext)
  if (!ctx) throw new Error("useUI must be used within UIProvider")
  return ctx
}
