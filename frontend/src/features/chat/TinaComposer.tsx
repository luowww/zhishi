import { useEffect, useLayoutEffect, useRef, useState } from "react"
import {
  clearSelectedSkill,
  findSelectedSkill,
  SelectedSkillBadge,
  type TinaSkillPickerProps,
} from "./TinaSkillPicker"
import { ArrowUp } from "lucide-react"
import {
  AttachMenuButton,
  AttachmentThumbnails,
} from "@/components/blocks/ImageAttachments"
import { useImageAttachments } from "@/hooks/useImageAttachments"
import { cn } from "@/lib/utils"
import { isPlainEnterSubmit } from "@/lib/sanitizeHtml"
import { SLASH_COMMANDS, isGlitchCmd } from "@/features/chat/tinaGlitch"

export interface TinaComposerProps {
  /**
   * 发送一条消息（文本 + 已上传的图片 id）。
   * 返回 false 表示这次没发出去（外部拒绝），输入框内容会保留。
   */
  onSend: (text: string, attachmentIds: string[]) => boolean
  /** 流式接收 / 加载历史中：禁用输入与发送 */
  disabled?: boolean
  /** 输入框占位文案 */
  placeholder?: string
  /** 内容最大宽度 px（默认 860） */
  maxWidth?: number
  className?: string
  draftText?: string
  skills?: TinaSkillPickerProps
}

/**
 * Tina 的输入区：多行输入 + 斜杠指令面板 + 图片附件（选图/拍照/粘贴）+ 发送。
 * 输入内容与附件都由它自己管，外部只需要给 onSend。
 */
export function TinaComposer({
  onSend,
  disabled = false,
  placeholder = "有什么想问 Tina 的…",
  maxWidth = 860,
  className,
  draftText,
  skills,
}: TinaComposerProps) {
  const [input, setInput] = useState(draftText ?? "")
  const [slashIndex, setSlashIndex] = useState(0)
  const attachments = useImageAttachments()
  const inputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (draftText?.trim()) setInput(draftText)
  }, [draftText])

  // 多行输入自动长高（上限 200px，单行隐藏滚动条保持胶囊纯净）
  useLayoutEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = "0px"
    const next = Math.min(el.scrollHeight, 200)
    el.style.height = `${Math.max(next, 36)}px`
    el.style.overflowY = el.scrollHeight > 200 ? "auto" : "hidden"
  }, [input])

  const slashQuery = input.startsWith("/") ? input.trim() : ""
  // 只保留「指令以输入为前缀」：输入 /tina 时同时出现 /tina 与 /tina?
  const slashHits = slashQuery ? SLASH_COMMANDS.filter((c) => c.cmd.startsWith(slashQuery)) : []
  const slashOpen = slashHits.length > 0 && !disabled
  const canSend = (Boolean(input.trim()) || attachments.ids.length > 0) && !disabled && !attachments.uploading
  const selectedSkill = findSelectedSkill(skills)

  const handleSend = () => {
    if (disabled || attachments.uploading) return
    const ids = attachments.ids
    if (!input.trim() && ids.length === 0) return
    if (!onSend(input, ids)) return
    setInput("")
    attachments.clear()
  }

  return (
    <div className={cn("px-4 sm:px-8 pt-3 pb-3", className)}>
      <div className="mx-auto" style={{ maxWidth }}>
        <div className="relative rounded-[28px] border border-line bg-surface focus-within:border-line-strong transition-fine">
          {slashOpen && (
            <div className="absolute left-0 right-0 bottom-full mb-2 rounded-2xl border border-line bg-popover shadow-float overflow-hidden z-20 animate-in fade-in-0 zoom-in-95 duration-150">
              <div className="px-3.5 py-1.5 text-small font-medium text-ink-disabled border-b border-line-light">
                指令
              </div>
              {slashHits.map((item, i) => (
                <button
                  key={item.cmd}
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault()
                    setInput(item.cmd)
                    setSlashIndex(0)
                  }}
                  className={cn(
                    "w-full flex items-center gap-3 px-3.5 py-2.5 text-left text-small transition-colors",
                    i === slashIndex
                      ? "bg-black/[0.06] dark:bg-white/[0.08] text-ink font-medium"
                      : "text-ink-soft can-hover:hover:bg-paper-2",
                  )}
                >
                  <span className="font-mono">{item.cmd}</span>
                  <span className="text-caption text-ink-disabled">{item.hint}</span>
                </button>
              ))}
            </div>
          )}
          {attachments.items.length > 0 && (
            <AttachmentThumbnails
              items={attachments.items}
              onRemove={attachments.remove}
              className="px-4 pt-3"
            />
          )}
          <div className="flex items-end gap-2.5 p-2">
            <AttachMenuButton
              onFiles={attachments.addFiles}
              skills={skills}
              disabled={disabled}
              uploadDisabled={attachments.uploading}
            />
            {selectedSkill && skills && (
              <SelectedSkillBadge
                skill={selectedSkill}
                disabled={disabled}
                onClear={() => clearSelectedSkill(skills)}
                className="mb-1"
              />
            )}
            <textarea
              ref={inputRef}
              value={input}
              onChange={(e) => {
                setInput(e.target.value)
                setSlashIndex(0)
              }}
              onPaste={(e) => {
                const files = e.clipboardData?.files
                if (files?.length && Array.from(files).some((f) => f.type.startsWith("image/"))) {
                  e.preventDefault()
                  void attachments.addFiles(files)
                }
              }}
              onKeyDown={(e) => {
                if (slashOpen && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                  e.preventDefault()
                  setSlashIndex((n) => {
                    const next = e.key === "ArrowDown" ? n + 1 : n - 1
                    return (next + slashHits.length) % slashHits.length
                  })
                  return
                }
                if (slashOpen && e.key === "Tab") {
                  e.preventDefault()
                  setInput(slashHits[slashIndex]?.cmd || slashHits[0].cmd)
                  return
                }
                if (isPlainEnterSubmit(e)) {
                  e.preventDefault()
                  if (slashOpen && !isGlitchCmd(input) && input.trim() !== slashHits[slashIndex]?.cmd) {
                    setInput(slashHits[slashIndex]?.cmd || slashHits[0].cmd)
                    return
                  }
                  handleSend()
                }
              }}
              placeholder={placeholder}
              rows={1}
              className="flex-1 min-h-[36px] resize-none bg-transparent py-1.5 text-[16px] lg:text-[15px] text-ink placeholder:text-ink-disabled focus:outline-none leading-6"
              style={{ maxHeight: "200px", overflowY: "hidden" }}
              disabled={disabled}
            />
            <button
              type="button"
              onClick={handleSend}
              disabled={!canSend}
              aria-label="发送"
              className={cn(
                "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-fine focus-ring active:scale-[0.96]",
                canSend
                  ? "bg-action text-action-foreground can-hover:hover:bg-action-hover"
                  : "bg-paper-2/90 text-ink-disabled cursor-not-allowed",
              )}
            >
              <ArrowUp className="h-[18px] w-[18px]" strokeWidth={2} />
            </button>
          </div>
        </div>
        {attachments.error && (
          <div className="text-small text-danger mt-2 text-center">{attachments.error}</div>
        )}
        <div className="text-small text-ink-tertiary mt-2 text-center">
          Enter 发送 · Shift + Enter 换行 · 可直接粘贴图片 · Tina 可能会出错，请核实重要信息
        </div>
      </div>
    </div>
  )
}
