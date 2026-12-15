import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { BookOpen, Check, Eye, Loader2, Plus, RotateCcw, Volume2 } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { request } from "@/lib/api"
import { speakText } from "@/lib/speech"
import { cn } from "@/lib/utils"

type Deck = {
  id: string
  title: string
  short: string
  total: number
  new_total: number
  due: number
  reviewed_today: number
  builtin?: boolean
}

type Card = {
  deck_id: string
  word: string
  phonetic: string
  meaning: string
  example: string
  state: string
  is_new: boolean
  reps: number
}

type NextResponse = {
  ok: boolean
  card: Card | null
  total: number
  new_total: number
  due: number
  reviewed_today: number
}

const RATING_META = [
  { key: "again", label: "忘记", hint: "重新学习", className: "border-danger/30 bg-danger/5 text-danger hover:bg-danger/10" },
  { key: "hard", label: "模糊", hint: "较短间隔", className: "border-warning/30 bg-warning/5 text-warning hover:bg-warning/10" },
  { key: "good", label: "记得", hint: "正常间隔", className: "border-sea/30 bg-sea-subtle text-sea hover:bg-sea-subtle/80" },
  { key: "easy", label: "简单", hint: "更长间隔", className: "border-success/30 bg-success/5 text-success hover:bg-success/10" },
] as const

/** Anki 式翻卡：左侧词表，右侧单词卡，底部四档评分。 */
export function EnglishReviewPage() {
  const [decks, setDecks] = useState<Deck[]>([])
  const [selectedId, setSelectedId] = useState("")
  const [card, setCard] = useState<Card | null>(null)
  const [counts, setCounts] = useState<Pick<NextResponse, "total" | "new_total" | "due" | "reviewed_today"> | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingCard, setLoadingCard] = useState(false)
  const [revealed, setRevealed] = useState(false)
  const [grading, setGrading] = useState("")
  const [error, setError] = useState("")
  const [createOpen, setCreateOpen] = useState(false)
  const [newTitle, setNewTitle] = useState("")
  const [createBusy, setCreateBusy] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
  const [newWord, setNewWord] = useState("")
  const [newMeaning, setNewMeaning] = useState("")
  const [newPhonetic, setNewPhonetic] = useState("")
  const [addBusy, setAddBusy] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [dailyGoal, setDailyGoal] = useState(10)
  const [newLimit, setNewLimit] = useState(20)
  const [settingsBusy, setSettingsBusy] = useState(false)
  const gradingRef = useRef(false)

  const selected = useMemo(
    () => decks.find((deck) => deck.id === selectedId) ?? null,
    [decks, selectedId],
  )

  const loadDecks = useCallback(async () => {
    try {
      const res = await request<{ decks: Deck[] }>("GET", "/api/v1/plugins/english/decks")
      const next = res.decks ?? []
      setDecks(next)
      setSelectedId((current) => current || next[0]?.id || "")
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "加载词表失败")
    } finally {
      setLoading(false)
    }
  }, [])

  const loadSettings = useCallback(async () => {
    try {
      const res = await request<{ goal: number; new_limit: number }>(
        "GET",
        "/api/v1/plugins/english/review/settings",
      )
      setDailyGoal(res.goal)
      setNewLimit(res.new_limit)
    } catch {
      // 设置接口不可用时保留默认值，不阻塞背单词
    }
  }, [])

  useEffect(() => {
    void loadSettings()
  }, [loadSettings])

  const saveSettings = async () => {
    if (settingsBusy) return
    setSettingsBusy(true)
    try {
      const res = await request<{ goal: number; new_limit: number }>(
        "POST",
        "/api/v1/plugins/english/review/settings",
        { goal: dailyGoal, new_limit: newLimit },
      )
      setDailyGoal(res.goal)
      setNewLimit(res.new_limit)
      setSettingsOpen(false)
      if (selectedId) await loadNext(selectedId)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "保存设置失败")
    } finally {
      setSettingsBusy(false)
    }
  }

  const createDeck = async () => {
    const title = newTitle.trim()
    if (!title || createBusy) return
    setCreateBusy(true)
    setError("")
    try {
      const res = await request<{ ok: boolean; deck_id: string }>(
        "POST",
        "/api/v1/plugins/english/decks",
        { title },
      )
      await loadDecks()
      setSelectedId(res.deck_id)
      setCreateOpen(false)
      setNewTitle("")
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "创建词表失败")
    } finally {
      setCreateBusy(false)
    }
  }

  const addWord = async () => {
    if (!selected || !newWord.trim() || addBusy) return
    setAddBusy(true)
    setError("")
    try {
      await request("POST", "/api/v1/plugins/english/review/add", {
        deck_id: selected.id,
        word: newWord.trim(),
        meaning: newMeaning.trim(),
        phonetic: newPhonetic.trim(),
      })
      setAddOpen(false)
      setNewWord("")
      setNewMeaning("")
      setNewPhonetic("")
      await loadNext(selected.id)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "添加单词失败")
    } finally {
      setAddBusy(false)
    }
  }

  const loadNext = useCallback(async (deckId: string) => {
    if (!deckId) return
    setLoadingCard(true)
    setError("")
    try {
      const res = await request<NextResponse>(
        "GET",
        `/api/v1/plugins/english/review/next?deck=${encodeURIComponent(deckId)}`,
      )
      setCard(res.card)
      setCounts({
        total: res.total,
        new_total: res.new_total,
        due: res.due,
        reviewed_today: res.reviewed_today,
      })
      setRevealed(false)
      setDecks((current) =>
        current.map((deck) =>
          deck.id === deckId
            ? {
                ...deck,
                total: res.total,
                new_total: res.new_total,
                due: res.due,
                reviewed_today: res.reviewed_today,
              }
            : deck,
        ),
      )
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "取下一张卡失败")
    } finally {
      setLoadingCard(false)
    }
  }, [])

  useEffect(() => {
    void loadDecks()
  }, [loadDecks])

  useEffect(() => {
    if (selectedId) void loadNext(selectedId)
  }, [selectedId, loadNext])

  const grade = useCallback(
    async (rating: string) => {
      if (!card || gradingRef.current) return
      gradingRef.current = true
      setGrading(rating)
      try {
        await request("POST", "/api/v1/plugins/english/review/grade", {
          deck_id: card.deck_id,
          word: card.word,
          rating,
        })
        await loadNext(card.deck_id)
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : "记录复习失败")
      } finally {
        gradingRef.current = false
        setGrading("")
      }
    },
    [card, loadNext],
  )

  // 空格显示答案，1~4 评分
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!card) return
      const target = event.target as HTMLElement | null
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return
      if (event.code === "Space") {
        event.preventDefault()
        if (!revealed) setRevealed(true)
        return
      }
      if (revealed && ["1", "2", "3", "4"].includes(event.key)) {
        event.preventDefault()
        void grade(RATING_META[Number(event.key) - 1].key)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [card, revealed, grade])

  return (
    <div className="grid min-h-[560px] gap-4 lg:h-[calc(100vh-250px)] lg:grid-cols-[260px_minmax(0,1fr)]">
      {/* 左：词表目录 */}
      <aside className="flex min-h-0 flex-col rounded-2xl border border-line-soft bg-paper">
        <div className="flex items-center gap-2 border-b border-line-light px-4 py-3">
          <BookOpen className="h-4 w-4 text-sea" strokeWidth={2} />
          <div className="min-w-0 flex-1">
            <p className="text-small font-semibold text-ink">词表</p>
            <p className="text-caption text-ink-tertiary">{decks.length} 套词表</p>
          </div>
          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            className="flex h-8 w-8 items-center justify-center rounded-md text-ink-tertiary hover:bg-paper-2 hover:text-sea"
            title="新建词表"
            aria-label="新建词表"
          >
            <Plus className="h-4 w-4" />
          </button>
        </div>
        <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
          {loading ? (
            <div className="flex items-center gap-2 px-2 py-4 text-caption text-ink-tertiary">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> 加载中…
            </div>
          ) : (
            decks.map((deck) => {
              const active = deck.id === selectedId
              return (
                <button
                  key={deck.id}
                  type="button"
                  onClick={() => setSelectedId(deck.id)}
                  className={cn(
                    "w-full rounded-xl px-3 py-2.5 text-left transition-colors",
                    active ? "bg-sea-subtle text-sea" : "text-ink-soft hover:bg-paper-2 hover:text-ink",
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-small font-medium">{deck.title}</span>
                    <span className="text-caption tabular-nums">{deck.total}</span>
                  </div>
                  <div className="mt-1 flex items-center gap-2 text-caption text-ink-tertiary">
                    <span>待复习 {deck.due}</span>
                    <span>·</span>
                    <span>新词 {deck.new_total}</span>
                  </div>
                </button>
              )
            })
          )}
        </div>
        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          className="border-t border-line-light px-4 py-2.5 text-left text-caption text-ink-tertiary transition-colors hover:bg-paper-2 hover:text-sea"
        >
          每天最多学 {newLimit} 个新词
        </button>
      </aside>

      {/* 右：单词卡 */}
      <section className="flex min-h-0 flex-col overflow-hidden rounded-2xl border border-line-soft bg-paper">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-light px-4 py-3">
          <div>
            <p className="text-small font-semibold text-ink">{selected?.title || "背单词"}</p>
            <p className="mt-0.5 text-caption text-ink-tertiary">
              今日已复习 {counts?.reviewed_today ?? 0} · 待复习 {counts?.due ?? 0} · 新词{" "}
              {counts?.new_total ?? 0}
            </p>
          </div>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => selectedId && void loadNext(selectedId)}
            disabled={loadingCard}
          >
            <RotateCcw className={cn("h-3.5 w-3.5", loadingCard && "animate-spin")} />
            换一张
          </Button>
          {selected && selected.builtin === false ? (
            <Button size="sm" variant="secondary" onClick={() => setAddOpen(true)}>
              <Plus className="h-3.5 w-3.5" />
              添加单词
            </Button>
          ) : null}
        </div>

        {error ? (
          <p className="mx-4 mt-3 rounded-lg bg-danger/10 px-3 py-2 text-caption text-danger">{error}</p>
        ) : null}

        <div className="flex min-h-0 flex-1">
          <div className="flex min-w-0 flex-1 items-center justify-center p-5 sm:p-8">
          {loadingCard && !card ? (
            <Loader2 className="h-6 w-6 animate-spin text-ink-disabled" />
          ) : !card ? (
            <div className="flex flex-col items-center gap-2 text-center text-ink-tertiary">
              <Check className="h-8 w-8" strokeWidth={1.5} />
              <p className="text-small">
                {selected && selected.builtin === false && selected.total === 0
                  ? "这个词表还是空的"
                  : "这套词表今天已经学完了"}
              </p>
              <p className="text-caption">
                {selected && selected.builtin === false && selected.total === 0
                  ? "点右上角「添加单词」开始"
                  : "明天再来，或者换一套词表"}
              </p>
            </div>
          ) : (
            <div
              className={cn(
                "w-full max-w-2xl border-t border-line-light bg-paper p-6 transition-[transform,opacity] duration-300 ease-fluid sm:p-10",
                revealed && "bg-paper",
              )}
            >
              <div className="flex items-center justify-between gap-3">
                <span className="rounded-full bg-sea-subtle px-2.5 py-1 text-caption text-sea">
                  {card.is_new ? "新词" : "复习"} · {selected?.short}
                </span>
                <button
                  type="button"
                  onClick={() => speakText(card.word)}
                  className="flex h-9 w-9 items-center justify-center rounded-full text-ink-soft transition-colors hover:bg-paper-2 hover:text-sea"
                  aria-label="朗读单词"
                  title="朗读"
                >
                  <Volume2 className="h-4 w-4" strokeWidth={2} />
                </button>
              </div>

              <div className="flex min-h-[190px] flex-col items-center justify-center py-8 text-center">
                <h2 className="font-display text-4xl font-semibold tracking-wide text-ink sm:text-5xl">
                  {card.word}
                </h2>
                {card.phonetic ? (
                  <p className="mt-2 text-small text-ink-tertiary">{card.phonetic}</p>
                ) : null}
              </div>

              {revealed ? (
                <div className="border-t border-line-light pt-4 animate-in fade-in-0 slide-in-from-bottom-2 duration-200">
                  <p className="text-body leading-7 text-ink">{card.meaning}</p>
                  {card.example ? (
                    <p className="mt-3 whitespace-pre-wrap rounded-xl bg-paper-2 px-4 py-3 text-small leading-7 text-ink-soft">
                      {card.example}
                    </p>
                  ) : null}
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setRevealed(true)}
                  className="flex w-full items-center justify-center gap-2 rounded-xl border border-dashed border-line px-4 py-3 text-small text-ink-soft transition-colors hover:border-sea/40 hover:bg-sea-subtle/40"
                >
                  <Eye className="h-4 w-4" />
                  显示答案
                  <span className="text-caption text-ink-disabled">空格</span>
                </button>
              )}
            </div>
          )}
          </div>

          {card ? (
            <aside className="flex w-[156px] shrink-0 flex-col border-l border-line-light bg-paper-2/35 p-2.5 sm:w-[176px] sm:p-3">
              <p className="mb-2 px-1 text-caption font-medium text-ink-tertiary">记忆程度</p>
              <div className="flex flex-1 flex-col justify-center gap-2">
                {RATING_META.map((meta, index) => (
                  <button
                    key={meta.key}
                    type="button"
                    disabled={Boolean(grading) || !revealed}
                    onClick={() => void grade(meta.key)}
                    className={cn(
                      "flex min-h-[62px] flex-col items-center justify-center rounded-xl border px-2 text-center transition-colors disabled:cursor-not-allowed disabled:opacity-40",
                      meta.className,
                    )}
                  >
                    <span className="text-small font-medium">
                      {grading === meta.key ? "记录中…" : meta.label}
                    </span>
                    <span className="mt-0.5 text-caption opacity-70">{meta.hint}</span>
                    <span className="mt-0.5 text-[10px] opacity-50">{index + 1}</span>
                  </button>
                ))}
              </div>
              {!revealed ? (
                <p className="mt-2 px-1 text-center text-[10px] leading-4 text-ink-disabled">
                  先显示答案
                </p>
              ) : null}
            </aside>
          ) : null}
        </div>
      </section>

      <Dialog open={createOpen} onOpenChange={(open) => !createBusy && setCreateOpen(open)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>新建词表</DialogTitle>
          </DialogHeader>
          <input
            value={newTitle}
            onChange={(event) => setNewTitle(event.target.value)}
            placeholder="例如：我的六级高频词"
            maxLength={40}
            className="w-full rounded-lg border border-line bg-paper px-3 py-2 text-small text-ink outline-none focus:border-sea"
            onKeyDown={(event) => {
              if (event.key === "Enter") void createDeck()
            }}
          />
          <DialogFooter>
            <Button variant="ghost" onClick={() => setCreateOpen(false)} disabled={createBusy}>
              取消
            </Button>
            <Button onClick={() => void createDeck()} disabled={createBusy || !newTitle.trim()}>
              {createBusy ? "创建中…" : "创建"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={addOpen} onOpenChange={(open) => !addBusy && setAddOpen(open)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>添加单词 · {selected?.title}</DialogTitle>
          </DialogHeader>
          <div className="space-y-2">
            <input
              value={newWord}
              onChange={(event) => setNewWord(event.target.value)}
              placeholder="单词"
              className="w-full rounded-lg border border-line bg-paper px-3 py-2 text-small text-ink outline-none focus:border-sea"
            />
            <input
              value={newPhonetic}
              onChange={(event) => setNewPhonetic(event.target.value)}
              placeholder="音标（可选）"
              className="w-full rounded-lg border border-line bg-paper px-3 py-2 text-small text-ink outline-none focus:border-sea"
            />
            <textarea
              value={newMeaning}
              onChange={(event) => setNewMeaning(event.target.value)}
              placeholder="释义"
              rows={3}
              className="w-full resize-none rounded-lg border border-line bg-paper px-3 py-2 text-small text-ink outline-none focus:border-sea"
            />
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setAddOpen(false)} disabled={addBusy}>
              取消
            </Button>
            <Button onClick={() => void addWord()} disabled={addBusy || !newWord.trim()}>
              {addBusy ? "添加中…" : "添加"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={settingsOpen} onOpenChange={(open) => !settingsBusy && setSettingsOpen(open)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>单词本设置</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <label className="block text-caption text-ink-soft">
              每日新词上限（0–50）
              <input
                type="number"
                min={0}
                max={50}
                value={newLimit}
                onChange={(event) => setNewLimit(Math.max(0, Math.min(50, Number(event.target.value) || 0)))}
                className="mt-1 w-full rounded-lg border border-line bg-paper px-3 py-2 text-small text-ink outline-none focus:border-sea"
              />
            </label>
            <label className="block text-caption text-ink-soft">
              每日复习目标（1–100）
              <input
                type="number"
                min={1}
                max={100}
                value={dailyGoal}
                onChange={(event) => setDailyGoal(Math.max(1, Math.min(100, Number(event.target.value) || 1)))}
                className="mt-1 w-full rounded-lg border border-line bg-paper px-3 py-2 text-small text-ink outline-none focus:border-sea"
              />
            </label>
            <p className="text-[11px] leading-4 text-ink-tertiary">此设置按设备保存，不会覆盖其他设备的节奏。</p>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setSettingsOpen(false)} disabled={settingsBusy}>取消</Button>
            <Button onClick={() => void saveSettings()} disabled={settingsBusy}>
              {settingsBusy ? "保存中…" : "保存设置"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
