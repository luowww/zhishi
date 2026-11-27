import { useCallback, useEffect, useState } from "react"
import { useNavigate, useParams } from "react-router-dom"
import { ArrowLeft, Loader2 } from "lucide-react"
import { AppShell } from "@/components/layout/AppShell"
import { PageHeader } from "@/components/blocks/PageHeader"
import { EntityExtensionsView } from "@/components/blocks/EntityExtensions"
import { englishApi, type EnglishPaperEntity } from "@/features/english/englishApi"

/**
 * 卷子页：拉插件下发的卷子实体，交给**通用扩展渲染器**画。
 *
 * 这个页面不认识卷子的具体结构（卷面/听力/题目都在 `extensions.<plugin>.paper` 里），
 * 换一个插件、换一套键，页面本身不用改——插件不碰前端代码。
 */
export function EnglishPaperPage() {
  const { paperId = "" } = useParams()
  const navigate = useNavigate()
  const [paper, setPaper] = useState<EnglishPaperEntity | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!paperId) return
    setLoading(true)
    setError(null)
    try {
      setPaper(await englishApi.getPaper(paperId))
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "打开卷子失败（英语插件可能已在设置里停用）",
      )
    } finally {
      setLoading(false)
    }
  }, [paperId])

  useEffect(() => {
    void load()
  }, [load])

  return (
    <AppShell maxWidth={860}>
      <button
        type="button"
        onClick={() => navigate("/english/papers")}
        className="mb-2 inline-flex items-center gap-1 text-caption text-ink-soft hover:text-sea"
      >
        <ArrowLeft className="w-3.5 h-3.5" strokeWidth={2} />
        返回卷子列表
      </button>

      <PageHeader title={paper?.title || "卷子"} subtitle="卷面 · 听力 · 做题（鼠标停在单词上查释义）" />

      {loading ? (
        <div className="flex items-center gap-2 text-small text-ink-tertiary">
          <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
          加载中…
        </div>
      ) : error ? (
        <p className="text-small text-danger">{error}</p>
      ) : paper?.extensions ? (
        <EntityExtensionsView extensions={paper.extensions} />
      ) : (
        <p className="text-small text-ink-tertiary">这份卷子还没有可展示的数据。</p>
      )}
    </AppShell>
  )
}
