/**
 * 刷题向导（Step1~6）：同一张画布里逐步引导，不用弹窗。
 *
 * 纯展示组件：选项与当前步骤由 QuizCanvas 持有（要做 localStorage 持久化），
 * 这里只负责把每一步画清楚、把「能不能继续」算出来。
 */

import type { ReactNode } from "react"
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  FileText,
  Layers,
  ListChecks,
  Loader2,
  Maximize2,
  Play,
  Shuffle,
  Sparkles,
  Timer,
  Zap,
} from "lucide-react"
import { EmptyState } from "@/components/ui/empty-state"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import type { DocLite } from "../types"
import {
  COUNT_PRESETS,
  MODE_OPTIONS,
  ORDER_OPTIONS,
  TIME_LIMIT_MAX,
  TIME_LIMIT_MIN,
  TIME_LIMIT_PRESETS,
  TIME_LIMIT_STEP,
  TYPE_OPTIONS,
  WIZARD_STEPS,
  WIZARD_STEP_COUNT,
  canAdvance,
  formatSeconds,
  type QuizMode,
  type QuizOrder,
  type WizardOptions,
} from "./quizCanvasModel"

type WizardViewProps = {
  docs: DocLite[]
  docsAreDemo: boolean
  step: number
  options: WizardOptions
  starting: boolean
  error: string | null
  onChange: (patch: Partial<WizardOptions>) => void
  onStep: (step: number) => void
  onStart: () => void
  onCancel: () => void
  onOpenDocs?: () => void
  headerActions?: ReactNode
}

const STEP_ICONS = [BookOpen, Zap, Layers, ListChecks, ArrowUp, Sparkles] as const

const ORDER_ICONS: Record<QuizOrder, typeof ArrowUp> = {
  asc: ArrowUp,
  shuffle: Shuffle,
  desc: ArrowDown,
}

const MODE_ICONS: Record<QuizMode, typeof Zap> = {
  instant: Zap,
  deferred: ListChecks,
}

export function WizardView({
  docs,
  docsAreDemo,
  step,
  options,
  starting,
  error,
  onChange,
  onStep,
  onStart,
  onCancel,
  onOpenDocs,
  headerActions,
}: WizardViewProps) {
  const safeStep = Math.max(1, Math.min(WIZARD_STEP_COUNT, step))
  const stepInfo = WIZARD_STEPS[safeStep - 1]
  const StepIcon = STEP_ICONS[safeStep - 1]
  const isLast = safeStep === WIZARD_STEP_COUNT
  const canNext = canAdvance(safeStep, options)
  const canStart = canAdvance(1, options) && !starting
  const selectedDocs = docs.filter((doc) => options.docIds.includes(doc.id))

  const toggleDoc = (id: string) => {
    const next = options.docIds.includes(id)
      ? options.docIds.filter((x) => x !== id)
      : [...options.docIds, id]
    onChange({ docIds: next })
  }

  const toggleType = (key: string) => {
    const next = options.types.includes(key)
      ? options.types.filter((x) => x !== key)
      : [...options.types, key]
    onChange({ types: next })
  }

  return (
    <div className="animate-page-in pb-2">
      <div className="mb-3 flex items-start gap-2">
        <button
          type="button"
          onClick={onCancel}
          disabled={starting}
          className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-tertiary transition-colors hover:bg-surface-soft hover:text-ink-primary disabled:opacity-40"
          title="返回刷题页"
        >
          <ArrowLeft className="h-4 w-4" />
        </button>
        <div className="min-w-0 flex-1">
          <div className="font-display text-display-m text-ink-primary">开始刷题</div>
          <div className="text-caption text-ink-tertiary">
            分 {WIZARD_STEP_COUNT} 步选好范围，最后统一开始
          </div>
        </div>
        {headerActions ? (
          <div className="flex shrink-0 items-center gap-1">{headerActions}</div>
        ) : null}
      </div>

      <StepProgress step={safeStep} onStep={onStep} disabled={starting} />

      <div
        key={safeStep}
        className="animate-page-in mt-3 rounded-2xl border border-line-soft bg-paper p-4"
      >
        <div className="mb-3 flex items-start gap-2.5">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-sea-subtle text-sea">
            <StepIcon className="h-3.5 w-3.5" strokeWidth={2} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-card-title text-ink-primary">{stepInfo.title}</div>
            <div className="mt-0.5 text-caption text-ink-tertiary">{stepInfo.hint}</div>
          </div>
          <span className="shrink-0 text-caption text-ink-tertiary">
            {safeStep} / {WIZARD_STEP_COUNT}
          </span>
        </div>

        {safeStep === 1 && (
          <StepDocs
            docs={docs}
            docsAreDemo={docsAreDemo}
            docIds={options.docIds}
            selectedCount={selectedDocs.length}
            onToggle={toggleDoc}
            onSelectAll={() => onChange({ docIds: docs.map((doc) => doc.id) })}
            onClear={() => onChange({ docIds: [] })}
            onOpenDocs={onOpenDocs}
          />
        )}

        {safeStep === 2 && (
          <div className="space-y-2.5">
            {MODE_OPTIONS.map((option) => {
              const Icon = MODE_ICONS[option.key]
              const active = options.mode === option.key
              return (
                <button
                  key={option.key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onChange({ mode: option.key })}
                  className={cn(
                    "flex w-full items-center gap-3 rounded-xl border px-3.5 py-3 text-left transition-[background-color,border-color,color] duration-150",
                    active
                      ? "border-sea/50 bg-sea-subtle shadow-xs"
                      : "border-line-soft bg-surface hover:border-sea/35 hover:bg-surface-soft",
                  )}
                >
                  <span
                    className={cn(
                      "flex h-10 w-10 shrink-0 items-center justify-center rounded-full transition-colors",
                      active ? "bg-sea text-paper" : "bg-paper-2 text-ink-soft",
                    )}
                  >
                    <Icon className="h-5 w-5" strokeWidth={1.8} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-body font-medium text-ink-primary">
                      {option.label}
                    </span>
                    <span className="mt-0.5 block text-caption leading-snug text-ink-tertiary">
                      {option.hint}
                    </span>
                  </span>
                  <span
                    className={cn(
                      "flex h-5 w-5 shrink-0 items-center justify-center rounded-full border transition-colors",
                      active ? "border-sea bg-sea text-paper" : "border-line",
                    )}
                  >
                    {active ? <Check className="h-3 w-3" strokeWidth={3} /> : null}
                  </span>
                </button>
              )
            })}
          </div>
        )}

        {safeStep === 3 && (
          <div>
            <button
              type="button"
              aria-pressed={options.types.length === 0}
              onClick={() => onChange({ types: [] })}
              className={cn(
                "mb-2.5 flex w-full items-center gap-2 rounded-xl border px-3.5 py-2.5 text-left transition-colors",
                options.types.length === 0
                  ? "border-sea/50 bg-sea-subtle"
                  : "border-line-soft bg-surface hover:border-sea/35",
              )}
            >
              <ListChecks className="h-4 w-4 shrink-0 text-sea" strokeWidth={2} />
              <span className="min-w-0 flex-1">
                <span className="block text-body font-medium text-ink-primary">不限题型（全部）</span>
                <span className="text-caption text-ink-tertiary">有什么刷什么，题型混着来</span>
              </span>
              {options.types.length === 0 ? (
                <Check className="h-4 w-4 shrink-0 text-sea" strokeWidth={2.5} />
              ) : null}
            </button>

            <div className="grid grid-cols-2 gap-2">
              {TYPE_OPTIONS.map((option) => {
                const active = options.types.includes(option.key)
                return (
                  <button
                    key={option.key}
                    type="button"
                    aria-pressed={active}
                    onClick={() => toggleType(option.key)}
                    className={cn(
                      "rounded-xl border px-3 py-2.5 text-left transition-[background-color,border-color,color] duration-150",
                      active
                        ? "border-sea/50 bg-sea-subtle"
                        : "border-line-soft bg-surface hover:border-sea/35 hover:bg-surface-soft",
                    )}
                  >
                    <span className="flex items-center gap-1.5">
                      <span
                        className={cn(
                          "flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] border transition-colors",
                          active ? "border-sea bg-sea" : "border-line",
                        )}
                      >
                        {active ? <Check className="h-2.5 w-2.5 text-paper" strokeWidth={3} /> : null}
                      </span>
                      <span className="truncate text-caption font-medium text-ink-primary">
                        {option.label}
                      </span>
                    </span>
                    <span className="mt-1 block text-small leading-snug text-ink-tertiary">
                      {option.hint}
                    </span>
                  </button>
                )
              })}
            </div>
            <p className="mt-2.5 text-small leading-snug text-ink-tertiary">
              判断题归在「单选题」里；「材料题」会把材料和整组子题一起带出来。
            </p>
          </div>
        )}

        {safeStep === 4 && (
          <div>
            <div className="grid grid-cols-3 gap-2">
              {COUNT_PRESETS.map((count) => {
                const active = options.count === count
                return (
                  <button
                    key={count}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onChange({ count })}
                    className={cn(
                      "flex h-16 flex-col items-center justify-center rounded-xl border transition-[background-color,border-color,color] duration-150",
                      active
                        ? "border-sea/50 bg-sea-subtle text-sea"
                        : "border-line-soft bg-surface text-ink-primary hover:border-sea/35 hover:bg-surface-soft",
                    )}
                  >
                    <span className="text-title-s font-semibold">
                      {count === 0 ? "全部" : count}
                    </span>
                    <span className="text-small text-ink-tertiary">
                      {count === 0 ? "有多少做多少" : "题"}
                    </span>
                  </button>
                )
              })}
            </div>
            <p className="mt-2.5 text-caption leading-snug text-ink-tertiary">
              {options.count > 0
                ? `从所选资料里尽量均衡地抽 ${options.count} 题；可选题目不足时全出。`
                : "把所选资料里符合条件的题目全部刷一遍。"}
            </p>
          </div>
        )}

        {safeStep === 5 && (
          <div className="space-y-2.5">
            {ORDER_OPTIONS.map((option) => {
              const Icon = ORDER_ICONS[option.key]
              const active = options.order === option.key
              return (
                <button
                  key={option.key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onChange({ order: option.key })}
                  className={cn(
                    "flex w-full items-center gap-3 rounded-xl border px-3.5 py-3 text-left transition-[background-color,border-color,color] duration-150",
                    active
                      ? "border-sea/50 bg-sea-subtle shadow-xs"
                      : "border-line-soft bg-surface hover:border-sea/35 hover:bg-surface-soft",
                  )}
                >
                  <span
                    className={cn(
                      "flex h-9 w-9 shrink-0 items-center justify-center rounded-full",
                      active ? "bg-sea text-paper" : "bg-paper-2 text-ink-soft",
                    )}
                  >
                    <Icon className="h-4 w-4" strokeWidth={2} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-body font-medium text-ink-primary">
                      {option.label}
                    </span>
                    <span className="mt-0.5 block text-caption text-ink-tertiary">{option.hint}</span>
                  </span>
                  {active ? <Check className="h-4 w-4 shrink-0 text-sea" strokeWidth={2.5} /> : null}
                </button>
              )
            })}
            <p className="text-small leading-snug text-ink-tertiary">
              按难度排序用的是题目的难度字段；未标注难度的老题统一排在最后。
            </p>
          </div>
        )}

        {safeStep === 6 && (
          <div className="space-y-3">
            <button
              type="button"
              aria-pressed={options.noAgent}
              onClick={() => onChange({ noAgent: !options.noAgent })}
              className={cn(
                "flex w-full items-start gap-3 rounded-xl border px-3.5 py-3 text-left transition-[background-color,border-color,color] duration-150",
                options.noAgent
                  ? "border-sea/50 bg-sea-subtle"
                  : "border-line-soft bg-surface hover:border-sea/35 hover:bg-surface-soft",
              )}
            >
              <span
                className={cn(
                  "mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] border transition-colors",
                  options.noAgent ? "border-sea bg-sea" : "border-line",
                )}
              >
                {options.noAgent ? (
                  <Check className="h-2.5 w-2.5 text-paper" strokeWidth={3} />
                ) : null}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5 text-body font-medium text-ink-primary">
                  <Maximize2 className="h-3.5 w-3.5 text-sea" strokeWidth={2} />
                  不需要 Tina 辅导
                </span>
                <span className="mt-0.5 block text-caption leading-snug text-ink-tertiary">
                  开始后画布会铺满整页，专心答题；退出时自动还原。
                </span>
              </span>
            </button>

            <div className="rounded-xl border border-line-soft bg-surface p-3.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-body font-medium text-ink-primary">
                  <Timer className="h-4 w-4 text-sea" strokeWidth={2} />
                  每题限时
                </div>
                <span className="rounded-full bg-paper-2 px-2 py-0.5 text-caption font-medium text-ink-secondary">
                  {options.timeLimitSec > 0 ? formatSeconds(options.timeLimitSec) : "不限时"}
                </span>
              </div>
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                {TIME_LIMIT_PRESETS.map((seconds) => {
                  const active = options.timeLimitSec === seconds
                  return (
                    <button
                      key={seconds}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onChange({ timeLimitSec: seconds })}
                      className={cn(
                        "h-7 rounded-full border px-2.5 text-small transition-colors",
                        active
                          ? "border-sea/50 bg-sea-subtle font-medium text-sea"
                          : "border-line-soft bg-paper text-ink-secondary hover:border-sea/35",
                      )}
                    >
                      {seconds === 0 ? "不限" : `${seconds}s`}
                    </button>
                  )
                })}
              </div>
              <div className="mt-3 flex items-center gap-3">
                <input
                  type="range"
                  min={TIME_LIMIT_MIN}
                  max={TIME_LIMIT_MAX}
                  step={TIME_LIMIT_STEP}
                  value={options.timeLimitSec || ""}
                  onChange={(event) =>
                    onChange({ timeLimitSec: Number(event.target.value) || 0 })
                  }
                  aria-label="每题限时秒数"
                  className="h-1.5 min-w-0 flex-1 cursor-pointer accent-[rgb(var(--sea-rgb))]"
                />
                <div className="flex shrink-0 items-center gap-1">
                  <input
                    type="number"
                    min={TIME_LIMIT_MIN}
                    max={TIME_LIMIT_MAX}
                    step={TIME_LIMIT_STEP}
                    value={options.timeLimitSec || ""}
                    onChange={(event) => {
                      const value = Number(event.target.value)
                      if (!Number.isFinite(value)) return
                      onChange({
                        timeLimitSec: Math.max(
                          TIME_LIMIT_MIN,
                          Math.min(TIME_LIMIT_MAX, Math.round(value)),
                        ),
                      })
                    }}
                    className="h-8 w-16 rounded-lg border border-line-soft bg-paper px-2 text-center text-caption text-ink-primary focus:border-sea focus:outline-none"
                    aria-label="每题限时秒数输入"
                  />
                  <span className="text-small text-ink-tertiary">秒</span>
                </div>
              </div>
              <p className="mt-2 text-small leading-snug text-ink-tertiary">
                到时间会尝试自动交卷；还没作答时会提示你，不会偷偷跳过。
              </p>
            </div>

            <div className="rounded-xl border border-line-soft bg-surface-soft/70 p-3.5">
              <div className="mb-1.5 flex items-center gap-1.5 text-caption font-medium text-ink-secondary">
                <Clock className="h-3.5 w-3.5" strokeWidth={2} />
                这一组的配置
              </div>
              <div className="flex flex-wrap gap-1.5 text-small">
                <SummaryChip>
                  {selectedDocs.length > 0 ? `${selectedDocs.length} 本资料` : "未选资料"}
                </SummaryChip>
                <SummaryChip>
                  {MODE_OPTIONS.find((option) => option.key === options.mode)?.label}
                </SummaryChip>
                <SummaryChip>
                  {options.types.length === 0
                    ? "全部题型"
                    : options.types
                        .map((key) => TYPE_OPTIONS.find((option) => option.key === key)?.label || key)
                        .join(" / ")}
                </SummaryChip>
                <SummaryChip>{options.count === 0 ? "全部题目" : `${options.count} 题`}</SummaryChip>
                <SummaryChip>
                  {ORDER_OPTIONS.find((option) => option.key === options.order)?.label}
                </SummaryChip>
                {options.noAgent ? <SummaryChip>满页专注</SummaryChip> : null}
              </div>
            </div>

            {docsAreDemo ? (
              <p className="text-small leading-snug text-warning">
                当前是演示资料。演示数据不能真正创建会话，登录后从知识库开始。
              </p>
            ) : null}
          </div>
        )}
      </div>

      {error ? (
        <div className="mt-3 rounded-xl border border-danger/25 bg-danger-soft px-3.5 py-2.5 text-caption text-danger">
          {error}
        </div>
      ) : null}

      <div className="mt-3 flex items-center gap-2">
        {safeStep > 1 ? (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => onStep(safeStep - 1)}
            disabled={starting}
          >
            <ChevronLeft className="h-4 w-4" />
            上一步
          </Button>
        ) : (
          <Button variant="ghost" size="sm" onClick={onCancel} disabled={starting}>
            取消
          </Button>
        )}
        <div className="ml-auto flex items-center gap-2">
          {!canNext ? (
            <span className="text-small text-ink-tertiary">先选资料</span>
          ) : null}
          {isLast ? (
            <Button size="md" onClick={onStart} disabled={!canStart}>
              {starting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Play className="h-4 w-4" strokeWidth={2} />
              )}
              开始刷题
            </Button>
          ) : (
            <Button size="md" onClick={() => onStep(safeStep + 1)} disabled={!canNext}>
              下一步
              <ChevronRight className="h-4 w-4" />
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}

function StepProgress({
  step,
  onStep,
  disabled,
}: {
  step: number
  onStep: (step: number) => void
  disabled: boolean
}) {
  return (
    <div className="flex items-center gap-1.5" aria-label={`向导进度：第 ${step} 步，共 ${WIZARD_STEP_COUNT} 步`}>
      {WIZARD_STEPS.map((item, index) => {
        const number = index + 1
        const done = number < step
        const current = number === step
        return (
          <button
            key={item.key}
            type="button"
            disabled={disabled || number > step}
            onClick={() => onStep(number)}
            title={item.title}
            className={cn(
              "h-1.5 flex-1 rounded-full transition-[background-color,border-color,color] duration-200",
              done ? "bg-sea/70" : current ? "bg-sea" : "bg-line-light",
              number <= step && !disabled ? "hover:opacity-80" : "",
            )}
          />
        )
      })}
    </div>
  )
}

function StepDocs({
  docs,
  docsAreDemo,
  docIds,
  selectedCount,
  onToggle,
  onSelectAll,
  onClear,
  onOpenDocs,
}: {
  docs: DocLite[]
  docsAreDemo: boolean
  docIds: string[]
  selectedCount: number
  onToggle: (id: string) => void
  onSelectAll: () => void
  onClear: () => void
  onOpenDocs?: () => void
}) {
  if (docs.length === 0) {
    return (
      <EmptyState
        icon={BookOpen}
        title="还没有可刷的资料"
        description={
          docsAreDemo
            ? "演示资料只用于预览。登录后上传资料、等题目生成完成就能开始刷题。"
            : "先上传资料并等待出题完成，再回来选一本（或几本）开始。"
        }
        primaryAction={onOpenDocs ? { label: "去资料", onClick: onOpenDocs } : undefined}
        size="sm"
      />
    )
  }

  return (
    <div>
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-caption text-ink-tertiary">
          已选 {selectedCount} 本
          {selectedCount > 0 ? "，多本会混着出题" : ""}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={onSelectAll}
            className="rounded-full px-2 py-0.5 text-small text-sea transition-colors hover:bg-sea-subtle"
          >
            全选
          </button>
          <span className="text-small text-ink-tertiary">·</span>
          <button
            type="button"
            onClick={onClear}
            className="rounded-full px-2 py-0.5 text-small text-ink-tertiary transition-colors hover:bg-surface-soft hover:text-ink-secondary"
          >
            清空
          </button>
        </div>
      </div>

      <div className="scroll-thin max-h-[19rem] space-y-2 overflow-y-auto pr-0.5">
        {docs.map((doc) => {
          const active = docIds.includes(doc.id)
          const count = typeof doc.questionCount === "number" ? doc.questionCount : null
          return (
            <button
              key={doc.id}
              type="button"
              aria-pressed={active}
              onClick={() => onToggle(doc.id)}
              className={cn(
                "flex w-full items-center gap-3 rounded-xl border px-3 py-2.5 text-left transition-[background-color,border-color,color] duration-150",
                active
                  ? "border-sea/50 bg-sea-subtle shadow-xs"
                  : "border-line-soft bg-surface hover:border-sea/35 hover:bg-surface-soft",
              )}
            >
              <span
                className={cn(
                  "flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] border transition-colors",
                  active ? "border-sea bg-sea" : "border-line",
                )}
              >
                {active ? <Check className="h-2.5 w-2.5 text-paper" strokeWidth={3} /> : null}
              </span>
              <span className="flex h-10 w-8 shrink-0 flex-col items-center justify-end rounded-[3px] bg-gradient-to-br from-sea-subtle to-sea/25 pb-1 text-[8px] font-medium text-sea">
                {doc.type?.toUpperCase() || "DOC"}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-body text-ink-primary">{doc.name}</span>
                <span className="mt-0.5 flex items-center gap-1 text-small text-ink-tertiary">
                  <FileText className="h-3 w-3 shrink-0" strokeWidth={1.8} />
                  {count == null ? "题数未知" : count > 0 ? `${count} 题` : "还没有题目"}
                  {doc.type ? <span className="truncate">· {doc.type.toUpperCase()}</span> : null}
                </span>
              </span>
              {active ? <Check className="h-4 w-4 shrink-0 text-sea" strokeWidth={2.5} /> : null}
            </button>
          )
        })}
      </div>

      {docsAreDemo ? (
        <p className="mt-2.5 text-small leading-snug text-warning">
          当前是演示资料，创建真实会话可能失败；登录后使用知识库资料。
        </p>
      ) : null}
    </div>
  )
}

function SummaryChip({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex items-center rounded-full border border-line-light bg-paper px-2 py-0.5 text-small text-ink-secondary">
      {children}
    </span>
  )
}

