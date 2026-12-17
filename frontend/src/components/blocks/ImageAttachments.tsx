import { useCallback, useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { Camera, ChevronLeft, ChevronRight, ImagePlus, Plus, RefreshCw, Sparkles, X } from "lucide-react"
import {
  findSelectedSkill,
  TinaSkillMenuItems,
  type TinaSkillPickerProps,
} from "@/features/chat/TinaSkillPicker"
import { uploadUrl } from "@/lib/api"
import { cn } from "@/lib/utils"
import type { AttachmentItem } from "@/hooks/useImageAttachments"

/**
 * 平板浏览器（iPad Safari / 安卓平板 Chrome / 桌面模式）经常忽略 `<input capture="environment">`，
 * 点「拍照上传」会退化成打开文件/相册选择器。
 * - Android 原生 WebView 壳：走 `<input capture="environment">` → `MainActivity.onShowFileChooser` 直呼系统相机；
 * - iPhone / iPod Safari：走 `<input capture="environment">` 直呼系统相机；
 * - 其余支持 `getUserMedia` 的平板/桌面浏览器：弹出内置相机取景窗直接拍照。
 */
export function shouldUseWebCamera(): boolean {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) return false
  const ua = navigator.userAgent || ""
  const isAndroidWebView = /\bwv\b/i.test(ua) || (/Android/i.test(ua) && /Version\/\d/i.test(ua))
  const isPhoneSafari = /(iPhone|iPod)/i.test(ua)
  return !isAndroidWebView && !isPhoneSafari
}

/** 浏览器内嵌相机拍照弹窗（平板/桌面浏览器兜底，默认优先后置摄像头）。 */
export function CameraCaptureDialog({
  open,
  onClose,
  onCapture,
}: {
  open: boolean
  onClose: () => void
  onCapture: (files: FileList | File[]) => void
}) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const [facingMode, setFacingMode] = useState<"environment" | "user">("environment")
  const [ready, setReady] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setReady(false)
    setError(null)

    const stopStream = () => {
      streamRef.current?.getTracks().forEach((track) => track.stop())
      streamRef.current = null
    }

    const start = async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: facingMode } },
          audio: false,
        })
        if (cancelled) {
          stream.getTracks().forEach((track) => track.stop())
          return
        }
        streamRef.current = stream
        const video = videoRef.current
        if (video) {
          video.srcObject = stream
          await video.play().catch(() => {})
        }
        setReady(true)
      } catch {
        if (!cancelled) {
          setError("未能打开相机，请检查摄像头权限或改从相册选择图片。")
        }
      }
    }

    void start()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener("keydown", onKey, true)
    return () => {
      cancelled = true
      window.removeEventListener("keydown", onKey, true)
      stopStream()
    }
  }, [open, facingMode, onClose])

  if (!open) return null

  const takePhoto = () => {
    const video = videoRef.current
    if (!video || !video.videoWidth || !video.videoHeight) return
    const canvas = document.createElement("canvas")
    canvas.width = video.videoWidth
    canvas.height = video.videoHeight
    const ctx = canvas.getContext("2d")
    if (!ctx) return
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
    canvas.toBlob(
      (blob) => {
        if (!blob) return
        const file = new File([blob], `camera-${Date.now()}.jpg`, { type: "image/jpeg" })
        onCapture([file])
        onClose()
      },
      "image/jpeg",
      0.92,
    )
  }

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label="拍照上传"
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/75 p-4"
      onClick={onClose}
    >
      <div
        className="flex w-full max-w-[520px] flex-col overflow-hidden rounded-xl border border-line bg-surface-elevated shadow-float"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-line-light px-4 py-3">
          <span className="text-[14px] font-semibold text-ink">拍照上传</span>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭相机"
            className="inline-flex size-8 items-center justify-center rounded-full text-ink-soft transition-colors can-hover:hover:bg-paper-2 can-hover:hover:text-ink focus-ring"
          >
            <X className="size-4" strokeWidth={2} />
          </button>
        </div>

        <div className="relative flex aspect-[4/3] w-full items-center justify-center bg-black">
          {error ? (
            <div className="px-6 text-center">
              <p className="text-[13.5px] leading-relaxed text-white/85">{error}</p>
              <label className="mt-4 inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-full bg-surface px-4 py-2 text-[13.5px] font-medium text-ink">
                <ImagePlus className="size-4 text-ink-soft" />
                <span>从相册选择图片</span>
                <input
                  type="file"
                  accept="image/*"
                  className="sr-only"
                  onChange={(e) => {
                    if (e.target.files?.length) onCapture(e.target.files)
                    e.target.value = ""
                    onClose()
                  }}
                />
              </label>
            </div>
          ) : (
            <video
              ref={videoRef}
              autoPlay
              playsInline
              muted
              className="h-full w-full object-cover"
            />
          )}
        </div>

        {!error && (
          <div className="flex items-center justify-between gap-3 px-4 py-3">
            <button
              type="button"
              onClick={() => setFacingMode((m) => (m === "environment" ? "user" : "environment"))}
              className="inline-flex min-h-10 items-center gap-1.5 rounded-full border border-line px-3.5 text-[13px] font-medium text-ink-soft transition-colors can-hover:hover:bg-paper-2 can-hover:hover:text-ink focus-ring"
            >
              <RefreshCw className="size-3.5" />
              <span>切换镜头</span>
            </button>
            <button
              type="button"
              disabled={!ready}
              onClick={takePhoto}
              className="inline-flex min-h-10 items-center gap-2 rounded-full bg-action px-5 text-[13.5px] font-medium text-action-foreground transition-transform active:scale-[0.97] disabled:opacity-45 focus-ring"
            >
              <Camera className="size-4" />
              <span>拍照</span>
            </button>
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}

function findRightClipEdge(el: HTMLElement | null): number {
  let edge = typeof window !== "undefined" ? window.innerWidth : 0
  let node = el?.parentElement ?? null
  while (node && node !== document.body) {
    const style = window.getComputedStyle(node)
    if (
      style.overflowX === "hidden" ||
      style.overflowX === "clip" ||
      style.overflowX === "auto" ||
      style.overflowX === "scroll"
    ) {
      const rect = node.getBoundingClientRect()
      if (rect.width > 0) edge = Math.min(edge, rect.right)
    }
    node = node.parentElement
  }
  return edge
}

/** 统一的圆形「+」入口：点开弹出「上传图片 / 拍照上传」以及可选的「技能 ›」二级菜单。
 *  依然使用原生 <label> 包裹 <input type="file">，保证手机浏览器稳定调起相册/相机。 */
export function AttachMenuButton({
  onFiles,
  skills,
  disabled,
  uploadDisabled,
  cameraTrigger,
  className,
}: {
  onFiles?: (files: FileList | File[]) => void
  skills?: TinaSkillPickerProps
  disabled?: boolean
  uploadDisabled?: boolean
  cameraTrigger?: number
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const [skillsOpen, setSkillsOpen] = useState(false)
  const [cameraOpen, setCameraOpen] = useState(false)
  const [submenuMode, setSubmenuMode] = useState<"side" | "drill">("side")
  const rootRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const nativeCameraInputRef = useRef<HTMLInputElement>(null)
  const lastCameraTriggerRef = useRef(cameraTrigger ?? 0)
  const useWebCamera = shouldUseWebCamera()

  const hasFiles = Boolean(onFiles)
  const hasSkills = Boolean(skills && skills.available.length > 0)
  const selectedSkill = findSelectedSkill(skills)
  const fileInputsDisabled = Boolean(disabled || uploadDisabled)
  const menuOpen = open && !disabled && (hasFiles || hasSkills)
  const showSkillsSubmenu = menuOpen && skillsOpen && hasSkills

  const closeAll = useCallback(() => {
    setSkillsOpen(false)
    setOpen(false)
  }, [])

  useEffect(() => {
    const next = cameraTrigger ?? 0
    if (next <= lastCameraTriggerRef.current) return
    lastCameraTriggerRef.current = next
    if (!onFiles || fileInputsDisabled) return
    if (useWebCamera) setCameraOpen(true)
    else nativeCameraInputRef.current?.click()
  }, [cameraTrigger, fileInputsDisabled, onFiles, useWebCamera])

  const openSkillsSubmenu = useCallback(() => {
    const menuEl = menuRef.current
    if (menuEl && typeof window !== "undefined") {
      const rect = menuEl.getBoundingClientRect()
      if (rect.width > 0) {
        const rightSpace = findRightClipEdge(menuEl) - rect.right
        setSubmenuMode(rightSpace >= 184 ? "side" : "drill")
      } else {
        setSubmenuMode("side")
      }
    } else {
      setSubmenuMode("side")
    }
    setSkillsOpen(true)
  }, [])

  const supportsFineHover = () =>
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(hover: hover) and (pointer: fine)").matches

  useEffect(() => {
    if (!menuOpen) return
    const onDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        closeAll()
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        closeAll()
      }
    }
    document.addEventListener("pointerdown", onDown)
    window.addEventListener("keydown", onKey, true)
    return () => {
      document.removeEventListener("pointerdown", onDown)
      window.removeEventListener("keydown", onKey, true)
    }
  }, [menuOpen, closeAll])

  if (!hasFiles && !hasSkills) return null

  const triggerLabel = hasFiles && hasSkills ? "添加附件或技能" : hasSkills ? "选择技能" : "添加附件"
  const triggerTitle =
    hasFiles && hasSkills
      ? "添加图片、拍照或选择技能（也可直接粘贴截图）"
      : hasSkills
        ? "选择技能"
        : "添加图片或拍照（也可直接粘贴截图）"

  return (
    <div ref={rootRef} className={cn("relative shrink-0", className)}>
      <button
        type="button"
        disabled={disabled}
        onClick={() => {
          if (menuOpen) closeAll()
          else setOpen(true)
        }}
        aria-label={triggerLabel}
        aria-expanded={menuOpen}
        aria-haspopup="menu"
        title={triggerTitle}
        className={cn(
          "inline-flex size-11 md:size-8 items-center justify-center rounded-full bg-paper-2 text-ink transition-fine focus-ring active:scale-[0.96]",
          "can-hover:hover:bg-paper-deep disabled:opacity-45 disabled:pointer-events-none",
          menuOpen && "bg-paper-deep",
        )}
      >
        <Plus
          className={cn("h-[18px] w-[18px] transition-transform duration-150", menuOpen && "rotate-45")}
          strokeWidth={2}
        />
      </button>

      {menuOpen && (
        <div
          ref={menuRef}
          role="menu"
          aria-label={triggerLabel}
          className="absolute left-0 bottom-full mb-2.5 w-[152px] rounded-md border border-line bg-surface-elevated p-1.5 shadow-float z-30 animate-in fade-in-0 zoom-in-95 duration-150"
        >
          {submenuMode === "drill" && showSkillsSubmenu && skills ? (
            <div>
              <button
                type="button"
                onClick={() => setSkillsOpen(false)}
                className="flex min-h-11 w-full items-center gap-1.5 rounded-sm px-2.5 py-2 text-small font-medium text-ink-soft transition-colors can-hover:hover:bg-paper-2 can-hover:hover:text-ink focus-ring md:[@media(pointer:fine)]:min-h-8"
              >
                <ChevronLeft className="h-4 w-4 shrink-0" strokeWidth={2} aria-hidden />
                <span>技能</span>
              </button>
              <div role="separator" className="my-1 border-t border-line-light" />
              <div role="menu" aria-label="技能">
                <TinaSkillMenuItems skills={skills} disabled={disabled} onPicked={closeAll} />
              </div>
            </div>
          ) : (
            <>
              {onFiles && (
                <>
                  <label
                    role="menuitem"
                    className={cn(
                      "flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-sm px-2.5 py-2 text-small font-medium text-ink transition-colors can-hover:hover:bg-paper-2 md:[@media(pointer:fine)]:min-h-9",
                      fileInputsDisabled && "pointer-events-none opacity-45",
                    )}
                  >
                    <ImagePlus className="h-4 w-4 text-ink-soft shrink-0" strokeWidth={2} />
                    <span>上传图片</span>
                    <input
                      type="file"
                      accept="image/*"
                      multiple
                      disabled={fileInputsDisabled}
                      className="sr-only"
                      onChange={(e) => {
                        if (e.target.files?.length) onFiles(e.target.files)
                        e.target.value = ""
                        closeAll()
                      }}
                    />
                  </label>
                  {useWebCamera ? (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={fileInputsDisabled}
                      onClick={() => {
                        closeAll()
                        setCameraOpen(true)
                      }}
                      className={cn(
                        "flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-sm px-2.5 py-2 text-left text-small font-medium text-ink transition-colors can-hover:hover:bg-paper-2 focus-ring md:[@media(pointer:fine)]:min-h-9",
                        fileInputsDisabled && "pointer-events-none opacity-45",
                      )}
                    >
                      <Camera className="h-4 w-4 text-ink-soft shrink-0" strokeWidth={2} />
                      <span>拍照上传</span>
                    </button>
                  ) : (
                    <label
                      role="menuitem"
                      className={cn(
                        "flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-sm px-2.5 py-2 text-small font-medium text-ink transition-colors can-hover:hover:bg-paper-2 md:[@media(pointer:fine)]:min-h-9",
                        fileInputsDisabled && "pointer-events-none opacity-45",
                      )}
                    >
                      <Camera className="h-4 w-4 text-ink-soft shrink-0" strokeWidth={2} />
                      <span>拍照上传</span>
                      <input
                        type="file"
                        accept="image/*"
                        capture="environment"
                        disabled={fileInputsDisabled}
                        className="sr-only"
                        onChange={(e) => {
                          if (e.target.files?.length) onFiles(e.target.files)
                          e.target.value = ""
                          closeAll()
                        }}
                      />
                    </label>
                  )}
                </>
              )}

              {hasFiles && hasSkills && (
                <div role="separator" className="my-1 border-t border-line-light" />
              )}

              {hasSkills && skills && (
                <div
                  className="relative"
                  onMouseEnter={() => {
                    if (supportsFineHover()) openSkillsSubmenu()
                  }}
                  onMouseLeave={() => {
                    if (supportsFineHover() && submenuMode === "side") setSkillsOpen(false)
                  }}
                >
                  <button
                    type="button"
                    role="menuitem"
                    aria-haspopup="menu"
                    aria-expanded={showSkillsSubmenu}
                    onClick={() => {
                      if (showSkillsSubmenu) setSkillsOpen(false)
                      else openSkillsSubmenu()
                    }}
                    className={cn(
                      "flex min-h-11 w-full items-center gap-2.5 rounded-sm px-2.5 py-2 text-small font-medium text-ink transition-colors can-hover:hover:bg-paper-2 focus-ring md:[@media(pointer:fine)]:min-h-9",
                      showSkillsSubmenu && "bg-paper-2",
                    )}
                  >
                    <Sparkles
                      className={cn("h-4 w-4 shrink-0", selectedSkill ? "text-sea" : "text-ink-soft")}
                      strokeWidth={2}
                      aria-hidden
                    />
                    <span className="flex-1 text-left">技能</span>
                    {selectedSkill && (
                      <span className="size-1.5 shrink-0 rounded-full bg-sea" aria-hidden />
                    )}
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-ink-disabled" strokeWidth={2} aria-hidden />
                  </button>

                  {showSkillsSubmenu && submenuMode === "side" && (
                    <div className="absolute left-full bottom-0 z-40 pl-1.5">
                      <div
                        role="menu"
                        aria-label="技能"
                        className="w-[176px] max-h-[260px] overflow-y-auto rounded-md border border-line bg-surface-elevated p-1.5 shadow-float animate-in fade-in-0 zoom-in-95 duration-150"
                      >
                        <TinaSkillMenuItems skills={skills} disabled={disabled} onPicked={closeAll} />
                      </div>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
      {onFiles && !useWebCamera && (
        <input
          ref={nativeCameraInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          disabled={fileInputsDisabled}
          className="hidden"
          onChange={(e) => {
            if (e.target.files?.length) onFiles(e.target.files)
            e.target.value = ""
          }}
        />
      )}
      {onFiles && (
        <CameraCaptureDialog
          open={cameraOpen}
          onClose={() => setCameraOpen(false)}
          onCapture={onFiles}
        />
      )}
    </div>
  )
}

/** 「+ 图片」按钮：<label> 包 input，靠原生 label 行为触发，不依赖 JS click
 *  （部分手机浏览器对 display:none 的 file input 不弹选择器）。 */
export function AttachImageButton({
  onFiles,
  disabled,
  className,
}: {
  onFiles: (files: FileList) => void
  disabled?: boolean
  className?: string
}) {
  return (
    <label
      role="button"
      aria-label="添加图片"
      title="添加图片（也可直接粘贴截图）"
      className={cn(
        "shrink-0 inline-flex items-center justify-center w-9 h-9 rounded-full text-ink-soft transition-colors cursor-pointer",
        "hover:bg-sea-subtle hover:text-sea",
        disabled && "opacity-50 pointer-events-none",
        className,
      )}
    >
      <ImagePlus className="w-[18px] h-[18px]" strokeWidth={2} />
      <input
        type="file"
        accept="image/*"
        multiple
        disabled={disabled}
        className="sr-only"
        onChange={(e) => {
          if (e.target.files?.length) onFiles(e.target.files)
          e.target.value = ""
        }}
      />
    </label>
  )
}

/** 「拍照」按钮：手机上直接调起后置相机（capture 让系统跳过选择器）。
 *  同样用 <label> 包 input，避免 JS click 在部分手机浏览器上不弹。
 *  桌面浏览器会忽略 capture，退化成普通文件选择，无副作用。 */
export function CaptureImageButton({
  onFiles,
  disabled,
  className,
}: {
  onFiles: (files: FileList | File[]) => void
  disabled?: boolean
  className?: string
}) {
  const [cameraOpen, setCameraOpen] = useState(false)
  const useWebCamera = shouldUseWebCamera()

  if (useWebCamera) {
    return (
      <>
        <button
          type="button"
          disabled={disabled}
          onClick={() => setCameraOpen(true)}
          aria-label="拍照"
          title="拍照上传"
          className={cn(
            "shrink-0 inline-flex items-center justify-center w-9 h-9 rounded-full text-ink-soft transition-colors cursor-pointer",
            "hover:bg-sea-subtle hover:text-sea",
            disabled && "opacity-50 pointer-events-none",
            className,
          )}
        >
          <Camera className="w-[18px] h-[18px]" strokeWidth={2} />
        </button>
        <CameraCaptureDialog
          open={cameraOpen}
          onClose={() => setCameraOpen(false)}
          onCapture={onFiles}
        />
      </>
    )
  }

  return (
    <label
      role="button"
      aria-label="拍照"
      title="拍照上传"
      className={cn(
        "shrink-0 inline-flex items-center justify-center w-9 h-9 rounded-full text-ink-soft transition-colors cursor-pointer",
        "hover:bg-sea-subtle hover:text-sea",
        disabled && "opacity-50 pointer-events-none",
        className,
      )}
    >
      <Camera className="w-[18px] h-[18px]" strokeWidth={2} />
      <input
        type="file"
        accept="image/*"
        capture="environment"
        disabled={disabled}
        className="sr-only"
        onChange={(e) => {
          if (e.target.files?.length) onFiles(e.target.files)
          e.target.value = ""
        }}
      />
    </label>
  )
}

function ImagePreview({ src, onClose }: { src: string; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onClose])

  // 必须 portal 到 body：消息气泡上的 .animate-msg-in 带 transform，
  // 会为 position:fixed 建立包含块，预览层就会被限制在气泡大小里（只剩 860×228）。
  return createPortal(
    <div
      className="fixed inset-0 z-[100] bg-black/75 backdrop-blur-[2px] flex items-center justify-center p-6"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
    >
      <img src={src} alt="预览" className="max-w-full max-h-full rounded-lg shadow-lg" />
      <button
        type="button"
        onClick={onClose}
        aria-label="关闭预览"
        className="absolute top-4 right-4 w-9 h-9 rounded-full bg-white/15 text-white flex items-center justify-center hover:bg-white/25"
      >
        <X className="w-5 h-5" strokeWidth={2} />
      </button>
    </div>,
    document.body,
  )
}

/** 待发送图片缩略图（可移除、可放大）。 */
export function AttachmentThumbnails({
  items,
  onRemove,
  className,
}: {
  items: AttachmentItem[]
  onRemove?: (id: string) => void
  className?: string
}) {
  const [preview, setPreview] = useState<string | null>(null)
  if (items.length === 0) return null
  return (
    <>
      <div className={cn("flex flex-wrap gap-2", className)}>
        {items.map((item) => (
          <div key={item.id} className="relative">
            <button type="button" onClick={() => setPreview(uploadUrl(item.id))} className="block">
              <img
                src={uploadUrl(item.id)}
                alt={item.name || "图片"}
                className="w-16 h-16 object-cover rounded-md border border-line bg-paper-2"
              />
            </button>
            {onRemove && (
              <button
                type="button"
                onClick={() => onRemove(item.id)}
                aria-label="移除图片"
                className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-action text-action-foreground flex items-center justify-center shadow-xs"
              >
                <X className="w-3 h-3" strokeWidth={2.5} />
              </button>
            )}
          </div>
        ))}
      </div>
      {preview && <ImagePreview src={preview} onClose={() => setPreview(null)} />}
    </>
  )
}

/** 消息里回显的已发送图片（点击放大）。 */
export function MessageImages({ ids, className }: { ids?: string[]; className?: string }) {
  const [preview, setPreview] = useState<string | null>(null)
  if (!ids || ids.length === 0) return null
  return (
    <>
      <div className={cn("flex flex-wrap gap-2", className)}>
        {ids.map((id) => (
          <button key={id} type="button" onClick={() => setPreview(uploadUrl(id))} className="block">
            <img
              src={uploadUrl(id)}
              alt="图片"
              loading="lazy"
              className="max-h-48 max-w-full rounded-md border border-white/25 object-contain"
            />
          </button>
        ))}
      </div>
      {preview && <ImagePreview src={preview} onClose={() => setPreview(null)} />}
    </>
  )
}
