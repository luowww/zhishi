import { cn } from "@/lib/utils"
import { formatTime, type PlayerCue } from "./types"

/**
 * 逐句时间轴（字幕轨）：一行一句，点击跳到该句起点。
 *
 * 纯展示组件：不做播放、不持有 audio，所有状态（当前句、是否估算）由
 * `Player` 传入，方便单独测试与以后在 C6/页面里复用。
 */
export function CueList({
  cues,
  activeIndex,
  onJump,
  estimated,
  className,
}: {
  cues: PlayerCue[]
  /** 当前时间对应的 cue 下标；-1 表示还没到第一句 */
  activeIndex: number
  onJump: (cue: PlayerCue, index: number) => void
  /** true：时间是按文本长度估算的占位值，显示一行提示 */
  estimated?: boolean
  className?: string
}) {
  if (!cues.length) {
    return (
      <p className={cn("text-caption text-ink-disabled", className)}>
        还没有逐句时间；音频加载完成后会按卷面段落估算，或等插件下发字幕。
      </p>
    )
  }

  return (
    <div className={cn("space-y-1", className)}>
      {estimated ? (
        <p className="text-caption text-ink-disabled">
          逐句时间是按卷面文本长度估算的占位值（payload 未提供真实时间戳），仅供跳转参考。
        </p>
      ) : null}
      <ol className="max-h-56 space-y-0.5 overflow-y-auto scroll-thin pr-1" aria-label="逐句时间轴">
        {cues.map((cue, index) => {
          const active = index === activeIndex
          return (
            <li key={`${cue.start}-${index}`}>
              <button
                type="button"
                onClick={() => onJump(cue, index)}
                aria-current={active ? "true" : undefined}
                className={cn(
                  "flex w-full items-start gap-2 rounded-md border px-2 py-1 text-left transition-colors",
                  active
                    ? "border-sea/40 bg-sea-subtle text-sea"
                    : "border-transparent text-ink-soft hover:border-line-soft hover:bg-paper-2/60",
                )}
              >
                <span
                  className={cn(
                    "w-10 shrink-0 pt-0.5 text-caption tabular-nums",
                    active ? "text-sea" : "text-ink-tertiary",
                  )}
                >
                  {formatTime(cue.start)}
                </span>
                <span className="min-w-0 flex-1 break-words text-small leading-5">
                  {cue.text || `第 ${index + 1} 句`}
                </span>
              </button>
            </li>
          )
        })}
      </ol>
    </div>
  )
}
