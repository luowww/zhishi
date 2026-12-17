import { useLayoutEffect, useRef } from "react"
import {
  clearSelectedSkill,
  findSelectedSkill,
  SelectedSkillBadge,
  type TinaSkillPickerProps,
} from "@/features/chat/TinaSkillPicker"
import { ArrowUp } from "lucide-react"
import { AttachMenuButton, AttachmentThumbnails } from "@/components/blocks/ImageAttachments"
import { Button } from "@/components/ui/button"
import type { useImageAttachments } from "@/hooks/useImageAttachments"
import { isPlainEnterSubmit, syncTextareaHeight } from "@/lib/sanitizeHtml"
import { cn } from "@/lib/utils"

interface AiComposerProps {
  variant?: "rail" | "workspace"
  value: string
  onChange: (value: string) => void
  onSend: () => void
  placeholder?: string
  disabled?: boolean
  attachments?: ReturnType<typeof useImageAttachments>
  cameraTrigger?: number
  className?: string
  skills?: TinaSkillPickerProps
}

export function AiComposer({
  variant = "rail", value, onChange, onSend, placeholder = "卡在哪一步了？问 Tina",
  disabled, attachments, cameraTrigger, className, skills,
}: AiComposerProps) {
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const multiline = value.includes("\n")
  const canSend = !disabled && !attachments?.uploading && (value.trim() || attachments?.ids.length)
  const hasSkills = Boolean(skills && skills.available.length > 0)
  const selectedSkill = findSelectedSkill(skills)
  const showPlusMenu = Boolean(attachments || hasSkills)

  useLayoutEffect(() => {
    if (multiline) syncTextareaHeight(inputRef.current, 140)
    else if (inputRef.current) {
      inputRef.current.style.height = ""
      inputRef.current.style.overflowY = "hidden"
    }
  }, [value, multiline])

  const submit = () => { if (canSend) onSend() }

  return (
    <form className={cn("min-w-0 shrink-0 space-y-2", className)} onSubmit={(event) => {
      event.preventDefault()
      submit()
    }}>
      {attachments?.error && <p role="alert" className="text-caption text-danger">{attachments.error}</p>}
      {attachments && attachments.items.length > 0 && (
        <AttachmentThumbnails items={attachments.items} onRemove={attachments.remove} />
      )}
      <div className={cn(
        "flex min-h-[46px] items-center gap-1 rounded-capsule border border-line-strong bg-surface pr-0 md:gap-2 md:px-1.5",
        "transition-[border-color,box-shadow,background-color] duration-[140ms] ease-out-snappy focus-within:border-sea/50",
        !showPlusMenu && "pl-3.5 md:pl-3.5",
      )}>
        {showPlusMenu && (
          <AttachMenuButton
            onFiles={attachments?.addFiles}
            skills={skills}
            disabled={disabled}
            uploadDisabled={attachments?.uploading}
            cameraTrigger={cameraTrigger}
          />
        )}
        {selectedSkill && skills && (
          <SelectedSkillBadge
            skill={selectedSkill}
            disabled={disabled}
            onClear={() => clearSelectedSkill(skills)}
          />
        )}
        <textarea
          ref={inputRef}
          aria-label="给 Tina 发消息"
          placeholder={placeholder}
          rows={1}
          wrap={multiline ? "soft" : "off"}
          value={value}
          disabled={disabled}
          className={cn(
            "min-w-0 flex-1 resize-none overflow-hidden bg-transparent py-1 text-ink outline-none placeholder:text-ink-disabled placeholder:whitespace-nowrap",
            variant === "rail" ? "text-[13.5px] leading-6" : "text-[16px] leading-6 md:text-[15px]",
          )}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (isPlainEnterSubmit(event)) {
              event.preventDefault()
              submit()
            }
          }}
          onPaste={attachments && !disabled && !attachments.uploading ? (event) => {
            const files = event.clipboardData.files
            if (Array.from(files).some((file) => file.type.startsWith("image/"))) {
              event.preventDefault()
              void attachments.addFiles(files)
            }
          } : undefined}
        />
        <Button type="submit" size="icon-sm" shape="pill" disabled={!canSend} aria-label="发送给 Tina">
          <ArrowUp aria-hidden />
        </Button>
      </div>
    </form>
  )
}
