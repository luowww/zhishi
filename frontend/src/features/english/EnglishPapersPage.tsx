import { useCallback, useEffect, useRef, useState } from "react"
import { useNavigate } from "react-router-dom"
import { ArrowLeft, FileAudio, FileText, Headphones, Loader2, Trash2, UploadCloud } from "lucide-react"
import { toast } from "sonner"
import { AppShell } from "@/components/layout/AppShell"
import { PageHeader } from "@/components/blocks/PageHeader"
import { Card } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { kbApi } from "@/lib/api"
import { cn } from "@/lib/utils"
import { englishApi, type EnglishPaperSummary } from "@/features/english/englishApi"

/**
 * 英语卷子：上传卷面（PDF/图片）+ 听力音频，列出已建的卷子。
 *
 * 卷面文件走**现成的知识库上传链路**（`POST /api/v1/kb/upload`）：解析、分页、
 * 扫描件 OCR 都在那条链路上，插件只做「文档 → 卷子」的关联（见插件手册第 8 节）。
 * 听力音频不是文档，直接挂到卷子下面（插件自己的接口）。
 */

const PAPER_ACCEPT = ".pdf,.png,.jpg,.jpeg,.webp"
const AUDIO_ACCEPT = ".mp3,.m4a,.aac,.wav,.ogg,audio/*"

function baseName(file: File): string {
  return file.name.replace(/\.[^.]+$/, "")
}

export function EnglishPapersPage() {
  const navigate = useNavigate()
  const [papers, setPapers] = useState<EnglishPaperSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [paperFile, setPaperFile] = useState<File | null>(null)
  const [audioFiles, setAudioFiles] = useState<File[]>([])
  const [stage, setStage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const paperInput = useRef<HTMLInputElement>(null)
  const audioInput = useRef<HTMLInputElement>(null)

  const load = useCallback(async () => {
    try {
      const res = await englishApi.listPapers()
      setPapers(res.papers ?? [])
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "加载卷子失败")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const upload = useCallback(async () => {
    if (!paperFile || stage) return
    setError(null)
    try {
      setStage("上传卷面…")
      // 1) 卷面走知识库上传（PDF 会进后台解析，解析完才有卷面正文）
      const uploaded = await kbApi.upload(paperFile)
      const documentId = String(uploaded?.document_id || uploaded?.id || "")
      if (!documentId) throw new Error("上传没有返回文档 id")

      // 2) 登记成卷子（同一份文档只会建一份）
      setStage("登记卷子…")
      const created = await englishApi.createPaper({
        document_id: documentId,
        title: baseName(paperFile),
        kind: "exam",
      })

      // 3) 听力音频挂到卷子下面
      for (const [i, file] of audioFiles.entries()) {
        setStage(`上传听力 ${i + 1}/${audioFiles.length}…`)
        await englishApi.uploadAudio(created.paper_id, file, baseName(file))
      }

      setPaperFile(null)
      setAudioFiles([])
      if (paperInput.current) paperInput.current.value = ""
      if (audioInput.current) audioInput.current.value = ""
      toast.success("卷子已建好，解析完成后就能做题")
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : "上传失败")
    } finally {
      setStage(null)
    }
  }, [audioFiles, load, paperFile, stage])

  const remove = useCallback(
    async (paperId: string) => {
      try {
        await englishApi.deletePaper(paperId)
        toast.success("已删除卷子")
        await load()
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "删除失败")
      }
    },
    [load],
  )

  return (
    <AppShell maxWidth={760}>
      <button
        type="button"
        onClick={() => navigate("/quiz")}
        className="mb-2 inline-flex items-center gap-1 text-caption text-ink-soft hover:text-sea"
      >
        <ArrowLeft className="w-3.5 h-3.5" strokeWidth={2} />
        返回资料
      </button>

      <PageHeader
        title="英语卷子"
        subtitle="上传英文卷子（PDF/图片）+ 听力音频，在软件里做题、看卷面、悬浮查词"
      />

      <div className="space-y-5">
        <Card className="overflow-hidden">
          <div className="flex items-center gap-3 border-b border-line-light bg-paper-2/50 px-5 py-3.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-md bg-sea-subtle text-sea">
              <UploadCloud className="h-4 w-4" strokeWidth={2} />
            </div>
            <div className="flex-1">
              <h3 className="text-card-title font-semibold text-ink">上传卷子</h3>
              <p className="text-caption text-ink-tertiary">
                卷面走资料上传链路（自动解析/OCR），听力音频直接挂到这份卷子上
              </p>
            </div>
          </div>

          <div className="space-y-3 px-5 py-4">
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={paperInput}
                type="file"
                accept={PAPER_ACCEPT}
                className="hidden"
                onChange={(e) => setPaperFile(e.target.files?.[0] ?? null)}
              />
              <Button variant="outline" size="sm" onClick={() => paperInput.current?.click()}>
                <FileText className="mr-1 h-3.5 w-3.5" strokeWidth={2} />
                选择卷面
              </Button>
              <span className="text-small text-ink-soft">
                {paperFile ? paperFile.name : "PDF / 图片（jpg、png、webp）"}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={audioInput}
                type="file"
                accept={AUDIO_ACCEPT}
                multiple
                className="hidden"
                onChange={(e) => setAudioFiles(Array.from(e.target.files ?? []))}
              />
              <Button variant="outline" size="sm" onClick={() => audioInput.current?.click()}>
                <FileAudio className="mr-1 h-3.5 w-3.5" strokeWidth={2} />
                选择听力音频
              </Button>
              <span className="text-small text-ink-soft">
                {audioFiles.length ? `已选 ${audioFiles.length} 段：${audioFiles.map((f) => f.name).join("、")}` : "mp3 / m4a / wav，可多选（可稍后再补）"}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" disabled={!paperFile || Boolean(stage)} onClick={() => void upload()}>
                {stage ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" strokeWidth={2} /> : null}
                {stage || "建卷子"}
              </Button>
              {error ? <span className="text-caption text-danger">{error}</span> : null}
            </div>

            <p className="text-caption text-ink-disabled">
              PDF 解析在后台进行，刚上传完卷面可能是空的；等资料页显示「已完成」再回来打开卷子。
              同一份卷面重复上传会被资料库的去重挡住，此时请到资料页找到那份文档。
            </p>
          </div>
        </Card>

        <Card className="overflow-hidden">
          <div className="flex items-center gap-3 border-b border-line-light bg-paper-2/50 px-5 py-3.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-md bg-ink-tertiary/10 text-ink-soft">
              <Headphones className="h-4 w-4" strokeWidth={2} />
            </div>
            <div className="flex-1">
              <h3 className="text-card-title font-semibold text-ink">我的卷子</h3>
              <p className="text-caption text-ink-tertiary">点开就能看卷面、听听力、做题</p>
            </div>
            <Badge variant="neutral" size="sm">
              {papers.length} 份
            </Badge>
          </div>

          <div className="divide-y divide-line-light">
            {loading ? (
              <div className="px-5 py-6 text-small text-ink-tertiary">加载中…</div>
            ) : papers.length === 0 ? (
              <div className="px-5 py-6 text-small text-ink-tertiary">还没有卷子，先在上面传一份。</div>
            ) : (
              papers.map((paper) => (
                <div key={paper.paper_id} className="flex items-start gap-3 px-5 py-4">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-body font-medium text-ink">{paper.title}</span>
                      {paper.audio_count ? (
                        <span className="text-caption text-ink-tertiary">听力 {paper.audio_count} 段</span>
                      ) : null}
                      {paper.created_at ? (
                        <span className="text-caption text-ink-disabled">
                          {paper.created_at.slice(0, 10)}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    className={cn("shrink-0")}
                    onClick={() => navigate(`/english/paper/${paper.paper_id}`)}
                  >
                    打开
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="shrink-0 text-ink-tertiary hover:text-danger"
                    onClick={() => void remove(paper.paper_id)}
                    aria-label={`删除 ${paper.title}`}
                  >
                    <Trash2 className="h-3.5 w-3.5" strokeWidth={2} />
                  </Button>
                </div>
              ))
            )}
          </div>
        </Card>
      </div>
    </AppShell>
  )
}
