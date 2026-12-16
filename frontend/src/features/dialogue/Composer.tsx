/**
 * Tina 工作台输入框。
 *
 * 和 /chat 的 TinaComposer 是两套 UI（那边偏聊天，这边偏工作台），但复用同样的
 * 底层能力：
 * - 图片：useImageAttachments（uploadsApi.uploadImage + 压缩）→ 随消息发 attachments
 * - 资料：kbApi.upload 真上传（PDF 后台解析）→ 成功后壳层刷新画布资料列表
 * - 文本：Enter 发送 / Shift+Enter 换行 / 输入法组词保护
 *
 * 上传进度：kbApi.upload 没有 XHR 进度回调，这里用不确定进度条（bar-runner）
 * + 文件名，不假装百分比。
 */

import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { ArrowUp, FileUp, Loader2, X } from "lucide-react"
import { toast } from "sonner"

import {
  AttachImageButton,
  AttachmentThumbnails,
  CaptureImageButton,
} from "@/components/blocks/ImageAttachments"
import { Button } from "@/components/ui/button"
import { useImageAttachments } from "@/hooks/useImageAttachments"
import { kbApi } from "@/lib/api"
import { cn } from "@/lib/utils"
import { toReadableError } from "./utils"

/** 与上传页保持一致的资料格式（另加图片：后端会走 OCR） */
const DOC_ACCEPT =
  ".txt,.md,.markdown,.csv,.json,.html,.htm,.pdf,.docx,.doc,.png,.jpg,.jpeg,.webp,.bmp"

export type ComposerProps = {
  /** 发送消息（文本 + 已上传图片 id）；由壳层决定怎么发 */
  onSend: (text: string, attachmentIds: string[]) => void
  /** 资料上传成功：壳层刷新画布资料列表 */
  onDocsChanged: () => void
  /** 打开资料书架（上传成功后提示用户去查看） */
  onOpenDocs?: () => void
  /** 资料上传成功/已存在：壳层可自动打开资料画布 */
  onUploaded?: (name: string) => void
  /** 选中资料文件：先打开预览，不直接入库 */
  onPreviewFile?: (file: File) => void
  /** 正在等 Tina 回话：输入框可继续打字，但不能发送 */
  busy?: boolean
  /** 预填文本（从别的页面「问 Tina」带过来，只填不发） */
  initialText?: string
  placeholder?: string
  className?: string
}

export function Composer({
  onSend,
  onDocsChanged,
  onOpenDocs,
  onUploaded,
  onPreviewFile,
  busy = false,
  initialText = "",
  placeholder = "和 Tina 说点什么…（Enter 发送，Shift + Enter 换行）",
  className,
}: ComposerProps) {
  const [input, setInput] = useState(initialText)
  const [docUpload, setDocUpload] = useState<{ name: string } | null>(null)
  const [docError, setDocError] = useState<string | null>(null)
  const [docNotice, setDocNotice] = useState<{ name: string; duplicate: boolean } | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const docInputRef = useRef<HTMLInputElement>(null)
  const attachments = useImageAttachments()

  // 外部换了一段预填内容（例如从知识图谱页带问题回来）→ 覆盖输入框
  const lastInitialRef = useRef(initialText)
  useEffect(() => {
    if (initialText === lastInitialRef.current) return
    lastInitialRef.current = initialText
    if (initialText) setInput(initialText)
  }, [initialText])

  // 多行输入自动长高（上限 200px）
  useLayoutEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = "0px"
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`
  }, [input])

  const hasContent = Boolean(input.trim()) || attachments.ids.length > 0
  const canSend = hasContent && !busy && !attachments.uploading

  const handleSend = () => {
    if (!canSend) return
    const text = input
    const ids = attachments.ids
    onSend(text, ids)
    setInput("")
    attachments.clear()
  }

  const handleDocFiles = async (files: FileList | null) => {
    const file = files?.[0]
    if (!file) return
    // 用户只是想读一读：先本地预览，确认后再入库
    if (onPreviewFile) {
      onPreviewFile(file)
      toast.info(`已打开《${file.name}》预览，确认后再加入资料库`, { duration: 3500 })
      if (docInputRef.current) docInputRef.current.value = ""
      return
    }
    setDocUpload({ name: file.name })
    setDocError(null)
    setDocNotice(null)
    try {
      const res = (await kbApi.upload(file)) as { status?: string; file_name?: string } | null
      const fileName = res?.file_name || file.name
      if (res?.status === "duplicate") {
        setDocNotice({ name: fileName, duplicate: true })
        toast.info(`《${fileName}》已经上传过，书架里已有这本`)
        onDocsChanged()
        onUploaded?.(fileName)
      } else {
        setDocNotice({ name: fileName, duplicate: false })
        toast.success(`已上传《${fileName}》，后台解析中`, { duration: 5000 })
        onDocsChanged()
        onUploaded?.(fileName)
      }
    } catch (err) {
      const message = toReadableError(err, "资料上传失败")
      setDocError(message)
      toast.error(message)
    } finally {
      setDocUpload(null)
      if (docInputRef.current) docInputRef.current.value = ""
    }
  }

  return (
    <div className={cn("px-4 pb-3 pt-2 sm:px-8", className)}>
      <div className="mx-auto w-full max-w-[860px]">
        {/* 资料上传中：不确定进度条 + 文件名（不假装百分比） */}
        {docUpload && (
          <div className="mb-2 overflow-hidden rounded-xl border border-line-soft bg-surface px-3 py-2 animate-msg-in">
            <div className="flex items-center gap-2 text-caption text-ink-secondary">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-sea" />
              <span className="min-w-0 flex-1 truncate">正在上传《{docUpload.name}》…</span>
              <span className="shrink-0 text-[11px] text-ink-disabled">解析在后台继续</span>
            </div>
            <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-paper-2">
              <div className="h-full w-1/3 rounded-full bg-sea animate-bar-runner" />
            </div>
          </div>
        )}
        {docNotice && !docUpload && (
          <div className="mb-2 flex items-center gap-2 rounded-xl border border-success/25 bg-success-soft px-3 py-2 text-caption text-ink-secondary animate-msg-in">
            <span className="min-w-0 flex-1">
              {docNotice.duplicate
                ? `《${docNotice.name}》已在书架里`
                : `《${docNotice.name}》已上传，后台解析中，会自动出现在书架`}
            </span>
            {onOpenDocs && (
              <button
                type="button"
                onClick={onOpenDocs}
                className="shrink-0 rounded-full border border-success/30 bg-paper px-2 py-0.5 text-[11px] font-medium text-ink transition-colors hover:border-success/60"
              >
                查看资料
              </button>
            )}
            <button
              type="button"
              onClick={() => setDocNotice(null)}
              aria-label="关闭上传结果提示"
              className="shrink-0 rounded p-0.5 text-ink-tertiary transition-colors hover:bg-paper-2 hover:text-ink"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
        {docError && !docUpload && (
          <div className="mb-2 flex items-center gap-2 rounded-xl border border-danger/20 bg-danger-soft px-3 py-2 text-caption text-danger animate-msg-in">
            <span className="min-w-0 flex-1">{docError}</span>
            <button
              type="button"
              onClick={() => setDocError(null)}
              aria-label="关闭上传错误提示"
              className="shrink-0 rounded p-0.5 text-danger/70 transition-colors hover:bg-danger/10 hover:text-danger"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        <div className="rounded-[24px] border border-line bg-surface shadow-xs transition-[background-color,border-color,color,box-shadow] duration-200 focus-within:border-primary/50 focus-within:ring-2 focus-within:ring-primary/10">
          {attachments.items.length > 0 && (
            <AttachmentThumbnails
              items={attachments.items}
              onRemove={attachments.remove}
              className="px-4 pt-3"
            />
          )}

          <textarea
            ref={textareaRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onPaste={(e) => {
              const files = e.clipboardData?.files
              if (files?.length && Array.from(files).some((f) => f.type.startsWith("image/"))) {
                e.preventDefault()
                void attachments.addFiles(files)
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                handleSend()
              }
            }}
            rows={1}
            placeholder={busy ? "Tina 正在想… 你可以先接着写下一句" : placeholder}
            className="max-h-[200px] w-full resize-none bg-transparent px-4 pt-3 text-body leading-relaxed text-ink placeholder:text-ink-tertiary focus:outline-none"
          />

          <div className="flex items-center justify-between gap-1 px-2 pb-2">
            <div className="flex min-w-0 items-center gap-0.5">
              <CaptureImageButton
                onFiles={attachments.addFiles}
                disabled={busy || attachments.uploading}
                className="lg:hidden"
              />
              <AttachImageButton
                onFiles={attachments.addFiles}
                disabled={busy || attachments.uploading}
              />
              {/* 资料上传：真上传 + 进度 + 刷新画布资料 */}
              <label
                role="button"
                aria-label="上传资料"
                title="上传资料（PDF / Word / Markdown / 图片），上传后后台解析"
                className={cn(
                  "inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full text-ink-soft transition-colors",
                  "hover:bg-sea-subtle hover:text-sea",
                  (busy || docUpload) && "pointer-events-none opacity-50",
                )}
              >
                <FileUp className="h-[18px] w-[18px]" strokeWidth={2} />
                <input
                  ref={docInputRef}
                  type="file"
                  accept={DOC_ACCEPT}
                  disabled={busy || Boolean(docUpload)}
                  className="sr-only"
                  onChange={(e) => void handleDocFiles(e.target.files)}
                />
              </label>
              {attachments.uploading && (
                <span className="ml-1 hidden text-[11px] text-ink-disabled sm:inline">图片上传中…</span>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <span className="hidden text-[11px] text-ink-disabled sm:inline">
                Enter 发送 · Shift + Enter 换行
              </span>
              <Button
                size="sm"
                onClick={handleSend}
                disabled={!canSend}
                aria-label="发送给 Tina"
                className="h-9 rounded-full"
              >
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ArrowUp className="h-4 w-4" />}
                {busy ? "等回复" : "发送"}
              </Button>
            </div>
          </div>
        </div>

        {attachments.error && (
          <div className="mt-1.5 text-center text-small text-danger">{attachments.error}</div>
        )}
      </div>
    </div>
  )
}
