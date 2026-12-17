import type React from "react"
import { useMemo } from "react"
import { ChevronRight, GraduationCap, MessageSquareText, PanelLeftClose, PanelLeftOpen, Plus, Trash2 } from "lucide-react"
import { cn } from "@/lib/utils"

/** 历史会话列表项（与后端 /chat/sessions 返回字段对齐） */
export interface TinaSessionItem {
  id: string
  title: string
  kind?: string
  updated_at?: string
  created_at?: string
}

function formatDate(dateStr?: string) {
  if (!dateStr) return "—"
  try {
    const d = new Date(dateStr)
    const now = new Date()
    const diff = now.getTime() - d.getTime()
    if (diff < 86400000) {
      return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
    }
    if (diff < 604800000) {
      const days = ["日", "一", "二", "三", "四", "五", "六"]
      return `周${days[d.getDay()]}`
    }
    return `${d.getMonth() + 1}/${d.getDate()}`
  } catch {
    return "—"
  }
}

export interface TinaHistoryListProps {
  sessions: TinaSessionItem[]
  /** 当前会话（高亮） */
  sessionId: string | null
  onSelect: (session: TinaSessionItem) => void
  onDelete: (session: TinaSessionItem, e: React.MouseEvent) => void
  className?: string
}

/** 会话列表本体：桌面内联栏与手机覆盖抽屉共用同一份渲染 */
export function TinaHistoryList({
  sessions,
  sessionId,
  onSelect,
  onDelete,
  className,
}: TinaHistoryListProps) {
  // 分两组：普通对话 / 学习关卡。学习会话是「关卡学习·章节名」，
  // 数量会越来越多，和日常对话混在一起很难找。
  const { study, normal } = useMemo(() => {
    const s: TinaSessionItem[] = []
    const n: TinaSessionItem[] = []
    for (const item of sessions) {
      if (item.kind === "study") s.push(item)
      else n.push(item)
    }
    return { study: s, normal: n }
  }, [sessions])

  const renderItem = (s: TinaSessionItem) => (
    <div
      key={s.id}
      role="button"
      tabIndex={0}
      onClick={() => onSelect(s)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") onSelect(s)
      }}
      className={cn(
        "w-full text-left px-3 py-2.5 rounded-sm flex items-center gap-2 group transition-colors mb-0.5 cursor-pointer",
        s.id === sessionId ? "bg-sea-subtle text-sea font-medium" : "hover:bg-paper-2 text-ink-soft",
      )}
    >
      <span className="flex-1 truncate text-small">
        {s.kind === "onboarding" ? "引导 · " : ""}
        {s.title || "新对话"}
      </span>
      <div className="flex items-center gap-1 shrink-0">
        <span className="text-caption text-ink-tertiary">
          {formatDate(s.updated_at || s.created_at)}
        </span>
        <button
          onClick={(e) => onDelete(s, e)}
          className="size-11 md:size-8 rounded flex items-center justify-center opacity-100 can-hover:opacity-0 can-hover:group-hover:opacity-100 focus-within:opacity-100 focus-visible:opacity-100 hover:bg-danger-soft hover:text-danger transition-[opacity,color,background-color] duration-[140ms] ease-out-snappy"
          title="删除会话"
        >
          <Trash2 className="w-3 h-3" strokeWidth={2} />
        </button>
      </div>
    </div>
  )

  const renderGroup = (label: string, items: TinaSessionItem[], icon: React.ReactNode) =>
    items.length > 0 ? (
      <div className="mb-2">
        <p className="flex items-center gap-1 px-3 pb-1 pt-1.5 text-caption font-medium text-ink-disabled">
          {icon}
          {label}
          <span className="ml-auto tabular-nums">{items.length}</span>
        </p>
        {items.map(renderItem)}
      </div>
    ) : null

  return (
    <div className={cn("flex-1 overflow-y-auto scroll-thin px-2 py-2", className)}>
      {sessions.length === 0 ? (
        <div className="text-caption text-ink-tertiary text-center py-8">暂无历史会话</div>
      ) : (
        <>
          {renderGroup(
            "对话",
            normal,
            <MessageSquareText className="h-3 w-3" strokeWidth={2} />,
          )}
          {renderGroup(
            "学习关卡",
            study,
            <GraduationCap className="h-3 w-3" strokeWidth={2} />,
          )}
        </>
      )}
    </div>
  )
}

export interface TinaHistorySidebarProps extends TinaHistoryListProps {
  /** 展开（宽栏）/ 折叠（只剩一条竖排「历史」） */
  open: boolean
  onOpenChange: (open: boolean) => void
  onNewSession: () => void
  /** 工作台里收起时完全隐藏，不保留 44px 竖条（用对话区按钮重新打开） */
  hideCollapsedRail?: boolean
  /** 外部已有历史/新建按钮时，隐藏卡片头里的 + 和折叠按钮 */
  hideHeaderActions?: boolean
}

/**
 * 桌面端内联的历史会话栏：可折叠成 44px 竖条。
 * 手机端不渲染它（TinaPanel 用覆盖抽屉 + TinaHistoryList）。
 */
export function TinaHistorySidebar({
  open,
  onOpenChange,
  onNewSession,
  hideCollapsedRail = false,
  hideHeaderActions = false,
  ...listProps
}: TinaHistorySidebarProps) {
  return (
    <div
      className={cn(
        "shrink-0 overflow-hidden border-r border-line-soft bg-surface/60 flex-col transition-[width,opacity,border-color] duration-200 ease-ease-out-expo hidden lg:flex",
        open
          ? "w-[260px] opacity-100"
          : hideCollapsedRail
            ? "w-0 border-r-0 opacity-0 pointer-events-none"
            : "w-[44px] opacity-100",
      )}
    >
      <div
        className={cn(
          "flex items-center gap-2 px-3 py-3 border-b border-line-soft",
          !open && "justify-center px-0",
        )}
      >
        {open && (
          <span className="text-card-title font-semibold text-ink-primary flex-1">历史会话</span>
        )}
        {!hideHeaderActions && open && (
          <button
            onClick={onNewSession}
            className="w-8 h-8 rounded-[6px] flex items-center justify-center text-ink-tertiary hover:text-primary hover:bg-primary-soft transition-colors"
            title="新建会话"
          >
            <Plus className="w-4 h-4" strokeWidth={2} />
          </button>
        )}
        {!hideHeaderActions && (
          <button
            onClick={() => onOpenChange(!open)}
            className="w-8 h-8 rounded-[6px] flex items-center justify-center text-ink-tertiary hover:text-ink-primary hover:bg-surface-soft transition-colors shrink-0"
            title={open ? "折叠历史" : "展开历史"}
          >
            {open ? (
              <PanelLeftClose className="w-4 h-4" strokeWidth={2} />
            ) : (
              <PanelLeftOpen className="w-4 h-4" strokeWidth={2} />
            )}
          </button>
        )}
      </div>

      {open && <TinaHistoryList {...listProps} />}

      {!open && (
        <div className="flex-1 flex items-center justify-center">
          <button
            onClick={() => onOpenChange(true)}
            className="flex flex-col items-center gap-1.5 text-ink-tertiary hover:text-primary transition-colors py-8"
          >
            <ChevronRight className="w-4 h-4" strokeWidth={2} />
            <span className="text-caption font-medium [writing-mode:vertical-rl] tracking-wider">
              历史
            </span>
          </button>
        </div>
      )}
    </div>
  )
}

