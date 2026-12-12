import { useRef, useState } from "react"
import { FileUp, Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { examPaperApi } from "./examPaperApi"
import { toast } from "sonner"

type Preview = {
  detected_set?: string
  parsed: number
  applied: number
  matched_numbers: string[]
  unmatched_numbers: string[]
  missing_sections: string[]
  answer_key: Record<string, string>
}

export function AnswerImportDialog({
  open,
  onOpenChange,
  documentId,
  onImported,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  documentId: string
  onImported?: () => void
}) {
  const [text, setText] = useState("")
  const [preview, setPreview] = useState<Preview | null>(null)
  const [busy, setBusy] = useState(false)
  const fileRef = useRef<HTMLInputElement | null>(null)

  const readFile = async (file: File) => {
    const content = await file.text()
    setText(content)
    setPreview(null)
  }

  const doImport = async (apply: boolean) => {
    if (!text.trim() || busy) return
    setBusy(true)
    try {
      const result = await examPaperApi.importAnswers(documentId, text, apply)
      setPreview(result)
      if (apply) {
        toast.success(`已导入答案：匹配 ${result.applied} 题`)
        onImported?.()
        onOpenChange(false)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "答案导入失败")
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>导入答案</DialogTitle>
          <DialogDescription>
            答案可以来自另一个文件。支持 26. I) once、26A、26 I 这类格式；会按当前试卷的 section 题号回填。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => fileRef.current?.click()}
              disabled={busy}
            >
              <FileUp className="h-3.5 w-3.5" />
              选择答案文件
            </Button>
            <span className="text-caption text-ink-tertiary">.md / .txt / 纯文本</span>
            <input
              ref={fileRef}
              type="file"
              accept=".md,.txt,.csv,text/plain"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0]
                if (file) void readFile(file)
                event.currentTarget.value = ""
              }}
            />
          </div>
          <textarea
            value={text}
            onChange={(event) => {
              setText(event.target.value)
              setPreview(null)
            }}
            rows={10}
            placeholder={"直接粘贴答案，例如：\n26. I) once\n27. B) cognitive\n...\n36. F\n37. K"}
            className="w-full resize-y rounded-xl border border-line-light bg-paper px-3.5 py-3 font-mono text-small leading-6 text-ink outline-none focus:border-sea/50 focus:ring-2 focus:ring-sea/10"
          />
          {preview ? (
            <div className="rounded-lg border border-line-light bg-paper-2/50 px-3 py-2 text-caption text-ink-soft">
              {preview.detected_set ? <p className="mb-1 text-sea">识别到答案套次：{preview.detected_set}</p> : null}
              <p>识别 {preview.parsed} 条，匹配 {preview.applied} 题</p>
              {preview.unmatched_numbers.length ? (
                <p className="mt-1 text-warning">未匹配题号：{preview.unmatched_numbers.join("、")}</p>
              ) : null}
              {preview.missing_sections.length ? (
                <p className="mt-1 text-ink-tertiary">这些部分没有可用答案：{preview.missing_sections.join("、")}</p>
              ) : null}
            </div>
          ) : null}
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
            取消
          </Button>
          <Button variant="secondary" onClick={() => void doImport(false)} disabled={busy || !text.trim()}>
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            预览匹配
          </Button>
          <Button onClick={() => void doImport(true)} disabled={busy || !text.trim()}>
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            确认导入
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
