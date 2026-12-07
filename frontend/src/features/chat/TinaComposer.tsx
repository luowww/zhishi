import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { ArrowUp, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  AttachImageButton,
  AttachmentThumbnails,
  CaptureImageButton,
} from "@/components/blocks/ImageAttachments"
import { useImageAttachments } from "@/hooks/useImageAttachments"
import { cn } from "@/lib/utils"
import { SLASH_COMMANDS, isGlitchCmd } from "@/features/chat/tinaGlitch"

/** 技能 chips 的最小展示信息（来自 GET /api/v1/plugins-ui/skills，F11） */
export interface TinaComposerSkill {
  plugin_id: string
  name: string
  description: string
  icon?: string | null
}

/** chips 的稳定 key：plugin_id + name（不同插件可能重名技能） */
export function skillChipKey(skill: { plugin_id: string; name: string }): string {
  return `${skill.plugin_id}::${skill.name}`
}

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
  /**
   * 预填到输入框的文本（只填不发）。插件页 host 的 ``initialMessage`` 用它——
   * 绝不能直接当用户消息自动发送/落库（P1-3）。
   */
  draftText?: string
  /** 内容最大宽度 px（默认 860） */
  maxWidth?: number
  /** 可选的插件技能（F11）；空数组/不传时整行不渲染 */
  skills?: TinaComposerSkill[]
  /** 当前选中的技能 key（``skillChipKey``）；单选，null = 未选 */
  selectedSkillKey?: string | null
  /** 点 chip：选中/再次点击取消；选中态点 × 也取消 */
  onSelectSkill?: (key: string | null) => void
  className?: string
}

/**
 * Tina 的输入区：多行输入 + 斜杠指令面板 + 图片附件（选图/拍照/粘贴）+ 发送
 * + 插件技能 chips（F11，输入框下方一行、单选、可关闭）。
 * 输入内容与附件都由它自己管，外部只需要给 onSend；技能选择状态由外部持有。
 */
export function TinaComposer({
  onSend,
  disabled = false,
  placeholder = "有什么想问 Tina 的…",
  draftText,
  maxWidth = 860,
  skills,
  selectedSkillKey = null,
  onSelectSkill,
  className,
}: TinaComposerProps) {
  const [input, setInput] = useState(draftText ?? "")
  const [slashIndex, setSlashIndex] = useState(0)
  const attachments = useImageAttachments()
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const lastDraftRef = useRef<string | undefined>(draftText)

  // 外部预填（插件页 initialMessage）：只在值变化时填一次，不覆盖用户已输入的内容
  useEffect(() => {
    if (draftText === undefined || draftText === lastDraftRef.current) return
    lastDraftRef.current = draftText
    setInput(draftText)
  }, [draftText])

  // 多行输入自动长高（上限 200px）
  useLayoutEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = "0px"
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`
  }, [input])

  const slashQuery = input.startsWith("/") ? input.trim() : ""
  // 只保留「指令以输入为前缀」：输入 /tina 时同时出现 /tina 与 /tina?
  const slashHits = slashQuery ? SLASH_COMMANDS.filter((c) => c.cmd.startsWith(slashQuery)) : []
  const slashOpen = slashHits.length > 0 && !disabled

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
        <div className="relative rounded-[24px] border border-line bg-surface shadow-xs focus-within:border-primary/50 focus-within:ring-2 focus-within:ring-primary/10 transition-all">
          {slashOpen && (
            <div className="absolute left-0 right-0 bottom-full mb-2 rounded-[4px] border border-line bg-paper shadow-sm overflow-hidden z-20">
              <div className="px-3 py-1.5 text-caption text-ink-disabled border-b border-line-light">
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
                    "w-full flex items-center gap-3 px-3 py-2.5 text-left text-small",
                    i === slashIndex ? "bg-danger-soft text-danger" : "text-ink-soft hover:bg-paper-2",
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
          <div className="flex items-end gap-2 pl-4 pr-2 py-2">
            <CaptureImageButton
              onFiles={attachments.addFiles}
              disabled={disabled || attachments.uploading}
              className="lg:hidden mb-0.5"
            />
            <AttachImageButton
              onFiles={attachments.addFiles}
              disabled={disabled || attachments.uploading}
              className="mb-0.5"
            />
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
                if (e.key === "Enter" && !e.shiftKey) {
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
              className="flex-1 resize-none bg-transparent py-2 text-body text-ink-primary placeholder:text-ink-tertiary focus:outline-none leading-relaxed"
              style={{ maxHeight: "200px", overflowY: "auto" }}
              disabled={disabled}
            />
            <Button
              variant={(input.trim() || attachments.ids.length > 0) && !disabled ? "primary" : "secondary"}
              size="icon"
              onClick={handleSend}
              disabled={
                (!input.trim() && attachments.ids.length === 0) || disabled || attachments.uploading
              }
              aria-label="发送"
              className="shrink-0 rounded-full mb-0.5"
            >
              <ArrowUp className="w-[18px] h-[18px]" strokeWidth={2} />
            </Button>
          </div>
        </div>
        {/* 技能 chips（F11）：没有技能时整行不渲染；单选，选中后随聊天请求发送 */}
        {skills && skills.length > 0 ? (
          <div className="mt-2 flex items-start gap-2" role="group" aria-label="技能">
            <span className="shrink-0 pt-1 text-caption text-ink-tertiary">技能</span>
            <div className="flex flex-1 flex-wrap gap-1.5">
              {skills.map((skill) => {
                const key = skillChipKey(skill)
                const selected = selectedSkillKey === key
                return (
                  <button
                    key={key}
                    type="button"
                    title={skill.description}
                    aria-pressed={selected}
                    aria-label={selected ? `${skill.name}（点击取消）` : skill.name}
                    onClick={() => onSelectSkill?.(selected ? null : key)}
                    className={cn(
                      "inline-flex max-w-[12rem] items-center gap-1 rounded-full border px-2.5 py-1 text-caption transition-colors",
                      selected
                        ? "border-primary bg-primary-soft text-primary"
                        : "border-line bg-paper text-ink-soft hover:border-primary/40 hover:text-ink-primary",
                    )}
                  >
                    <span className="truncate">{skill.name}</span>
                    {selected ? <X className="h-3 w-3 shrink-0" strokeWidth={2} /> : null}
                  </button>
                )
              })}
            </div>
          </div>
        ) : null}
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
