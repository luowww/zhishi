import { useEffect, useState } from "react"
import { useLocation, useNavigate } from "react-router-dom"
import { Palette, RotateCcw, SlidersHorizontal } from "lucide-react"
import { STYLE_PRESETS, getPreset, resolveStyleConfig, type PresetId } from "./tokens"
import {
  applyLivePreviewToDocument,
  parsePresetQueryParam,
  saveLivePreview,
  type LivePreviewSelection,
} from "./livePreview"

const PREVIEW_CHANGE_EVENT = "zhujian:style-lab-preview-change"

export function setActiveLivePreview(sel: LivePreviewSelection | null): void {
  saveLivePreview(sel)
  applyLivePreviewToDocument(sel)
  window.dispatchEvent(new CustomEvent(PREVIEW_CHANGE_EVENT, { detail: sel }))
}

export function DevStylePreviewOverlay() {
  const location = useLocation()
  const navigate = useNavigate()
  const [selection, setSelection] = useState<LivePreviewSelection | null>(() => {
    const params = new URLSearchParams(window.location.search)
    const raw = params.get("stylePreview")
    if (!raw) return null
    const parsed = parsePresetQueryParam(raw)
    return parsed && parsed !== "off" ? parsed : null
  })

  // 仅当 URL 显式传 ?stylePreview=... 时才启用实时预览与浮条，离开或清空参数即卸载，保证默认首页 100% 纯净无遮挡
  useEffect(() => {
    const params = new URLSearchParams(location.search)
    const raw = params.get("stylePreview")
    if (!raw) {
      setSelection(null)
      return
    }
    const parsed = parsePresetQueryParam(raw)
    if (parsed === "off") {
      setActiveLivePreview(null)
      setSelection(null)
    } else if (parsed) {
      setActiveLivePreview(parsed)
      setSelection(parsed)
    }
  }, [location.search])

  useEffect(() => {
    applyLivePreviewToDocument(selection)
  }, [selection])

  useEffect(() => {
    const onChange = (ev: Event) => {
      const detail = (ev as CustomEvent<LivePreviewSelection | null>).detail ?? null
      setSelection(detail)
    }
    window.addEventListener(PREVIEW_CHANGE_EVENT, onChange)
    return () => window.removeEventListener(PREVIEW_CHANGE_EVENT, onChange)
  }, [])

  // 在对比台本身内不重复显示右下角浮条
  if (!selection || location.pathname.startsWith("/dev/style-lab")) {
    return null
  }

  const resolved = resolveStyleConfig(
    selection.paletteId,
    selection.elevationId,
    selection.typographyId,
    "light",
  )

  const handleQuickSwitch = (id: PresetId) => {
    const p = getPreset(id)
    setActiveLivePreview({
      paletteId: p.paletteId,
      elevationId: p.elevationId,
      typographyId: p.typographyId,
    })
  }

  return (
    <div
      data-no-tip
      className="fixed bottom-4 right-4 z-40 flex flex-wrap items-center gap-1.5 rounded-full border border-line bg-popover/95 px-3 py-1.5 text-small text-ink shadow-float backdrop-blur-md"
    >
      <span className="inline-flex items-center gap-1.5 font-medium text-ink pr-1">
        <Palette className="h-3.5 w-3.5 text-sea" />
        <span>预览：{resolved.matchedPreset ? resolved.matchedPreset.name : resolved.comboCode}</span>
      </span>

      <div className="flex items-center gap-1">
        {STYLE_PRESETS.map((p) => {
          const active = resolved.matchedPreset?.id === p.id
          return (
            <button
              key={p.id}
              type="button"
              onClick={() => handleQuickSwitch(p.id)}
              className="h-6 px-2 rounded-full text-[11px] font-medium transition-colors"
              style={
                active
                  ? {
                      backgroundColor: "var(--action-bg)",
                      color: "var(--action-fg)",
                    }
                  : {
                      backgroundColor: "var(--surface-soft)",
                      color: "var(--ink-soft)",
                    }
              }
            >
              {p.id}
            </button>
          )
        })}
      </div>

      <button
        type="button"
        onClick={() => navigate(`/dev/style-lab?palette=${selection.paletteId}&elevation=${selection.elevationId}&typography=${selection.typographyId}`)}
        className="inline-flex items-center gap-1 h-6 px-2 rounded-full border border-line text-[11px] text-ink-soft hover:text-ink"
      >
        <SlidersHorizontal className="h-3 w-3" />
        <span>对比台</span>
      </button>

      <button
        type="button"
        onClick={() => {
          setActiveLivePreview(null)
          const params = new URLSearchParams(location.search)
          if (params.has("stylePreview")) {
            params.delete("stylePreview")
            const nextSearch = params.toString()
            navigate(
              { pathname: location.pathname, search: nextSearch ? `?${nextSearch}` : "" },
              { replace: true },
            )
          }
        }}
        className="inline-flex items-center gap-1 h-6 px-2 rounded-full border border-line text-[11px] text-ink-soft hover:text-danger"
        title="卸载预览，恢复默认样式"
      >
        <RotateCcw className="h-3 w-3" />
        <span>恢复默认</span>
      </button>
    </div>
  )
}
