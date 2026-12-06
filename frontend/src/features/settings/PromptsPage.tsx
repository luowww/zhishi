import { useCallback, useEffect, useMemo, useState } from "react"
import { useNavigate, useParams } from "react-router-dom"
import { ChevronLeft, FileText, Loader2, MessageSquareText } from "lucide-react"
import { AppShell } from "@/components/layout/AppShell"
import { PageHeader } from "@/components/blocks/PageHeader"
import { Card } from "@/components/ui/card"
import { MarkdownWithMath } from "@/components/blocks/MarkdownWithMath"
import { systemApi, type PromptDetail, type PromptItem } from "@/lib/api"
import { cn } from "@/lib/utils"

/** 分类的中文名（后端按目录名给，这里只做展示翻译） */
const CATEGORY_LABELS: Record<string, string> = {
  chat: "对话与 Agent",
  companion: "陪读",
  dashboard: "首页建议",
  question_gen: "出题",
  quiz: "判题",
  report: "学习报告",
  study_plan: "关卡学习",
  training: "专项训练",
  tutor: "讲题",
  通用: "通用",
}

/**
 * 提示词浏览页：左边分类 + 列表，右边渲染原文。
 *
 * 原文**原样渲染**（不渲染 Jinja 变量）—— `{{ tier }}` 这些占位符要让用户看见，
 * 渲染成成品反而看不出「哪里是模型自己填的」。
 */
export function PromptsPage() {
  const navigate = useNavigate()
  const { category: routeCategory, name: routeName } = useParams<{
    category?: string
    name?: string
  }>()

  const [items, setItems] = useState<PromptItem[]>([])
  const [loading, setLoading] = useState(true)
  const [detail, setDetail] = useState<PromptDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const active = useMemo(() => {
    if (!routeCategory || !routeName) return null
    return { category: routeCategory, name: routeName }
  }, [routeCategory, routeName])

  const loadList = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await systemApi.listPrompts()
      setItems(res.prompts || [])
      // 没指定具体条目时，默认打开第一个
      if (!active && (res.prompts || []).length > 0) {
        const first = res.prompts[0]
        navigate(`/settings/prompts/${first.category}/${first.name}`, { replace: true })
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载提示词清单失败")
    } finally {
      setLoading(false)
    }
    // active 变化不该重新拉列表
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navigate])

  useEffect(() => {
    void loadList()
  }, [loadList])

  useEffect(() => {
    if (!active) {
      setDetail(null)
      return
    }
    let cancelled = false
    setDetailLoading(true)
    systemApi
      .getPrompt(active.category, active.name)
      .then((res) => {
        if (!cancelled) setDetail(res)
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "加载提示词失败")
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [active])

  // 按分类分组
  const grouped = useMemo(() => {
    const map = new Map<string, PromptItem[]>()
    for (const item of items) {
      const list = map.get(item.category) || []
      list.push(item)
      map.set(item.category, list)
    }
    return [...map.entries()]
  }, [items])

  return (
    <AppShell maxWidth={null} noPadding>
      <div className="flex h-full min-h-0">
        {/* 左：分类 + 清单 */}
        <aside className="hidden w-72 shrink-0 flex-col border-r border-line-light bg-paper-2/30 md:flex">
          <div className="flex items-center gap-2 px-4 py-3">
            <button
              type="button"
              onClick={() => navigate("/settings")}
              className="rounded-sm p-1 text-ink-tertiary transition-colors hover:bg-paper-2 hover:text-ink-primary"
              aria-label="返回设置"
            >
              <ChevronLeft className="h-4 w-4" strokeWidth={2} />
            </button>
            <span className="text-small font-medium text-ink-primary">提示词</span>
            <span className="ml-auto text-caption text-ink-disabled">{items.length}</span>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto scroll-thin px-2 pb-4">
            {loading ? (
              <div className="flex items-center gap-2 px-2 py-6 text-caption text-ink-tertiary">
                <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
                加载中…
              </div>
            ) : (
              grouped.map(([category, list]) => (
                <div key={category} className="mb-3">
                  <p className="px-2 py-1 text-caption font-medium uppercase tracking-wider text-ink-disabled">
                    {CATEGORY_LABELS[category] || category}
                  </p>
                  <ul className="space-y-0.5">
                    {list.map((item) => {
                      const isActive =
                        active?.category === item.category && active?.name === item.name
                      return (
                        <li key={`${item.category}/${item.name}`}>
                          <button
                            type="button"
                            onClick={() =>
                              navigate(`/settings/prompts/${item.category}/${item.name}`)
                            }
                            className={cn(
                              "w-full rounded-sm px-2 py-1.5 text-left text-small transition-colors",
                              isActive
                                ? "bg-black/[0.06] dark:bg-white/[0.08] font-medium text-ink"
                                : "text-ink-soft hover:bg-paper-2 hover:text-ink-primary",
                            )}
                          >
                            {item.title}
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              ))
            )}
          </div>
        </aside>

        {/* 右：正文 */}
        <div className="min-w-0 flex-1 overflow-y-auto scroll-thin">
          <div className="mx-auto w-full max-w-3xl px-4 py-5 md:px-8">
            <PageHeader
              title={detail?.title || "提示词"}
              subtitle={detail?.description || ""}
            >
              <span className="text-caption text-ink-disabled">
                {detail ? `${detail.file} · ${detail.size} 字符` : ""}
              </span>
            </PageHeader>

            {error ? (
              <Card className="p-5 text-small text-danger">{error}</Card>
            ) : detailLoading ? (
              <div className="flex items-center gap-2 py-10 text-small text-ink-tertiary">
                <Loader2 className="h-4 w-4 animate-spin" strokeWidth={2} />
                加载中…
              </div>
            ) : detail ? (
              <Card className="p-5 sm:p-6">
                <div className="mb-4 flex items-center gap-1.5 text-caption text-ink-disabled">
                  <MessageSquareText className="h-3.5 w-3.5" strokeWidth={2} />
                  原文（<code className="mx-1">{"{{ }}"}</code> 是模型运行时填的变量，这里不渲染）
                </div>
                <MarkdownWithMath className="text-body leading-relaxed">
                  {detail.content}
                </MarkdownWithMath>
              </Card>
            ) : (
              <Card className="flex flex-col items-center gap-2 p-10 text-center">
                <FileText className="h-6 w-6 text-ink-tertiary" strokeWidth={1.5} />
                <p className="text-small text-ink-soft">从左边选一个提示词</p>
              </Card>
            )}
          </div>
        </div>
      </div>
    </AppShell>
  )
}
