import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Headphones, Pause, Play } from "lucide-react"
import { cn } from "@/lib/utils"
import { CueList } from "./Timeline"
import {
  PLAYER_SPEEDS,
  estimateCues,
  formatTime,
  normalizeCues,
  textSegments,
  type PlayerCue,
} from "./types"

/**
 * M1 听力播放器：`<audio>` 内核 + 逐句时间轴 + AB 循环 + 倍速。
 *
 * 设计取舍
 * --------
 * - **基于原生 `HTMLAudioElement`**：后端已支持 Range（206），拖动/长音频 seek 由
 *   浏览器处理，不用自己缓冲；组件不引第三方播放器库。
 * - **每帧不 setState**：进度条由 rAF 驱动，但只有变化 ≥0.1s 才写 state（≈10 次/秒）；
 *   另外监听 `timeupdate`（≈4 次/秒）兜住后台标签页 rAF 被节流的情况。
 * - **卸载即停声**：捕获挂载时的 `<audio>` 元素，cleanup 时 `pause()`（React 19 在
 *   卸载时会先清 ref，直接读 `audioRef.current` 可能已经是 null）。
 * - **空态不白屏**：没有 `src` 时显示一张空态卡片；`cues` 为空时显示提示而不是报错。
 * - **数据是外部输入**：cue / 文本段都先走 `types.ts` 的归一化，非法项丢弃。
 *
 * `src` 需要调用方补成可播地址（相对路径先拼 `getApiBase()`）；本组件不关心
 * 数据来自实体扩展槽、卷子 payload 还是 C2 页面节点。
 */
export interface PlayerProps {
  /** 可播地址；空/undefined 时显示空态 */
  src?: string
  /** 展示名（如「听力 1」） */
  label?: string
  /** 逐句时间轴（外部输入，`normalizeCues` 清洗） */
  cues?: unknown
  /**
   * 没有真实 cue 时的占位文本段（如卷面段落）。`src` 的 metadata 加载完后，
   * 按文本长度把总时长切成「估算 cue」，见 `types.estimateCues`。
   */
  fallbackSegments?: unknown
  className?: string
  preload?: "none" | "metadata" | "auto"
}

/** 进度条 state 的最小变化量（秒）：rAF 每帧都写 state 会让长列表掉帧。 */
const PAINT_INTERVAL = 0.1
/** AB 循环判定余量：`timeupdate` 只有 ~4Hz，留一点容差避免冲过头。 */
const AB_EPSILON = 0.06

export function Player({
  src,
  label,
  cues,
  fallbackSegments,
  className,
  preload = "metadata",
}: PlayerProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const rafRef = useRef<number | null>(null)
  /** 上一次真正写进 state 的时间；用于节流 rAF / timeupdate 的 setState。 */
  const lastPaintRef = useRef(-1)

  const [playing, setPlaying] = useState(false)
  const [time, setTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [rate, setRate] = useState(1)
  const [error, setError] = useState("")
  /** AB 循环的 A/B 点（秒）；两点都有且 B>A 时循环生效 */
  const [aPoint, setAPoint] = useState<number | null>(null)
  const [bPoint, setBPoint] = useState<number | null>(null)

  const explicitCues = useMemo(() => normalizeCues(cues), [cues])
  const segments = useMemo(() => textSegments(fallbackSegments), [fallbackSegments])
  const estimatedCues = useMemo(() => {
    if (explicitCues.length || !segments.length || !(duration > 0)) return []
    return estimateCues(segments, duration)
  }, [duration, explicitCues.length, segments])
  /** 优先用真实字幕；没有就退到「按文本长度估算」的占位时间轴 */
  const activeCues = explicitCues.length ? explicitCues : estimatedCues
  const cuesEstimated = explicitCues.length === 0 && estimatedCues.length > 0
  const loopOn = aPoint !== null && bPoint !== null && bPoint > aPoint
  const canMarkB = aPoint !== null && time > aPoint + AB_EPSILON

  const stopRaf = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
  }, [])

  // 换音频 / 卸载时停声：在 effect 里捕获元素，避免卸载时 ref 已被 React 置空
  useEffect(() => {
    const el = audioRef.current
    if (!el) return
    return () => {
      try {
        el.pause()
      } catch {
        // 浏览器卸载媒体时 pause 可能抛，忽略即可（卸载路径上不能再出错）
      }
    }
  }, [src])

  // 换音频：清掉上一段的播放状态、进度与 AB 点
  useEffect(() => {
    lastPaintRef.current = -1
    setPlaying(false)
    setTime(0)
    setDuration(0)
    setError("")
    setAPoint(null)
    setBPoint(null)
  }, [src])

  // 倍速：`playbackRate` 是元素属性，不触发重渲染
  useEffect(() => {
    const el = audioRef.current
    if (el) el.playbackRate = rate
  }, [rate, src])

  // 播放中：rAF 推进进度 + 在 AB 区间内夹紧（顺带把 setState 节流到 ~10 次/秒）
  useEffect(() => {
    if (!playing) {
      stopRaf()
      return
    }
    const tick = () => {
      const el = audioRef.current
      if (el) {
        let current = el.currentTime || 0
        if (aPoint !== null && bPoint !== null && current >= bPoint - AB_EPSILON) {
          el.currentTime = aPoint
          current = aPoint
          lastPaintRef.current = aPoint
          setTime(aPoint)
        } else if (Math.abs(current - lastPaintRef.current) >= PAINT_INTERVAL) {
          lastPaintRef.current = current
          setTime(current)
        }
      }
      rafRef.current = requestAnimationFrame(tick)
    }
    rafRef.current = requestAnimationFrame(tick)
    return stopRaf
  }, [aPoint, bPoint, playing, stopRaf])

  const startPlay = useCallback(() => {
    const el = audioRef.current
    if (!el) return
    try {
      // 老 WebView 的 play() 可能返回 undefined（不是所有实现都返回 Promise）
      const result = el.play() as unknown
      if (result && typeof (result as Promise<void>).then === "function") {
        void (result as Promise<void>)
          .then(() => setPlaying(true))
          .catch(() => {
            setPlaying(false)
            setError("播放失败：音频地址不可用，或浏览器拦截了自动播放")
          })
      } else {
        setPlaying(true)
      }
    } catch {
      setPlaying(false)
      setError("播放失败：音频地址不可用，或浏览器拦截了自动播放")
    }
  }, [])

  const toggle = useCallback(() => {
    const el = audioRef.current
    if (!el) return
    if (playing) {
      el.pause()
      setPlaying(false)
      return
    }
    startPlay()
  }, [playing, startPlay])

  const seek = useCallback(
    (target: number) => {
      const el = audioRef.current
      if (!el || !Number.isFinite(target)) return
      const upper = duration > 0 ? duration : Math.max(target, 0)
      const next = Math.min(Math.max(target, 0), upper)
      el.currentTime = next
      lastPaintRef.current = next
      setTime(next)
    },
    [duration],
  )

  /** 点某一句：跳到该句起点（不改变播放/暂停状态，精听时不会突然开声） */
  const jumpToCue = useCallback(
    (cue: PlayerCue) => {
      seek(cue.start)
    },
    [seek],
  )

  const handleLoadedMetadata = useCallback(() => {
    const el = audioRef.current
    if (!el) return
    setDuration(Number.isFinite(el.duration) ? el.duration : 0)
    setError("")
  }, [])

  const handleTimeUpdate = useCallback(() => {
    const el = audioRef.current
    if (!el) return
    const current = el.currentTime || 0
    // 后台标签页 rAF 会被节流，用 timeupdate 兜住 AB 循环与进度同步
    if (aPoint !== null && bPoint !== null && current >= bPoint - AB_EPSILON) {
      el.currentTime = aPoint
      lastPaintRef.current = aPoint
      setTime(aPoint)
      return
    }
    if (Math.abs(current - lastPaintRef.current) >= PAINT_INTERVAL) {
      lastPaintRef.current = current
      setTime(current)
    }
  }, [aPoint, bPoint])

  const handleEnded = useCallback(() => {
    if (loopOn && aPoint !== null) {
      const el = audioRef.current
      if (el) {
        el.currentTime = aPoint
        lastPaintRef.current = aPoint
        setTime(aPoint)
        startPlay()
        return
      }
    }
    const el = audioRef.current
    const end = el && Number.isFinite(el.duration) ? el.duration : time
    lastPaintRef.current = end
    setTime(end)
    setPlaying(false)
  }, [aPoint, loopOn, startPlay, time])

  const handleError = useCallback(() => {
    setPlaying(false)
    setError("音频加载失败：检查文件是否存在、格式是否支持")
  }, [])

  const markA = useCallback(() => {
    setAPoint(Math.max(0, Math.round(time * 100) / 100))
  }, [time])

  const markB = useCallback(() => {
    const current = Math.max(0, Math.round(time * 100) / 100)
    if (aPoint === null) {
      setAPoint(current)
      return
    }
    if (current > aPoint + AB_EPSILON) setBPoint(current)
  }, [aPoint, time])

  const clearLoop = useCallback(() => {
    setAPoint(null)
    setBPoint(null)
  }, [])

  const activeCueIndex = useMemo(() => {
    if (!activeCues.length) return -1
    let index = -1
    for (let i = 0; i < activeCues.length; i += 1) {
      if (time + 0.05 >= activeCues[i].start) index = i
      else break
    }
    return index
  }, [activeCues, time])

  // 空态：没有音频也照常画一张卡片，不白屏、不解释不出错
  if (!src) {
    return (
      <div
        className={cn(
          "space-y-1 rounded-xl border border-dashed border-line-soft bg-paper px-3 py-2.5",
          className,
        )}
        data-testid="audio-player-empty"
      >
        <div className="flex items-center gap-2 text-caption text-ink-tertiary">
          <Headphones className="h-3.5 w-3.5" strokeWidth={2} />
          没有可播放的音频
        </div>
        <p className="text-caption leading-5 text-ink-disabled">
          {label ? `${label}：` : ""}这份内容还没有上传听力音频，或插件没有下发音频地址。
        </p>
      </div>
    )
  }

  const total = duration > 0 ? duration : 0
  const progressMax = total > 0 ? total : Math.max(time, 1)

  return (
    <div
      className={cn("space-y-2 rounded-xl border border-line-soft bg-paper p-3", className)}
      data-testid="audio-player"
    >
      <audio
        ref={audioRef}
        src={src}
        preload={preload}
        onLoadedMetadata={handleLoadedMetadata}
        onDurationChange={handleLoadedMetadata}
        onTimeUpdate={handleTimeUpdate}
        onPlay={() => {
          setPlaying(true)
          setError("")
        }}
        onPause={() => setPlaying(false)}
        onEnded={handleEnded}
        onError={handleError}
        className="hidden"
      />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Headphones className="h-4 w-4 shrink-0 text-sea" strokeWidth={2} />
          <span className="truncate font-display text-[15px] text-ink">{label || "听力"}</span>
          <span className="shrink-0 text-caption tabular-nums text-ink-tertiary">
            {formatTime(time)} / {formatTime(total)}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="播放倍速">
          {PLAYER_SPEEDS.map((speed) => (
            <button
              key={speed}
              type="button"
              onClick={() => setRate(speed)}
              aria-pressed={rate === speed}
              title={`${speed} 倍速`}
              className={cn(
                "h-6 rounded-full border px-1.5 text-caption tabular-nums transition-colors",
                rate === speed
                  ? "border-sea/50 bg-sea-subtle text-sea"
                  : "border-line-soft text-ink-soft hover:border-sea/40 hover:text-sea",
              )}
            >
              {speed}×
            </button>
          ))}
        </div>
      </div>

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={toggle}
          aria-label={playing ? "暂停" : "播放"}
          title={playing ? "暂停" : "播放"}
          className={cn(
            "inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full border transition-colors",
            playing
              ? "border-sea/50 bg-sea-subtle text-sea"
              : "border-sea/40 bg-sea text-paper hover:bg-sea-bright",
          )}
        >
          {playing ? (
            <Pause className="h-4 w-4" strokeWidth={2} />
          ) : (
            <Play className="h-4 w-4" strokeWidth={2} />
          )}
        </button>
        <input
          type="range"
          min={0}
          max={progressMax}
          step={0.05}
          value={Math.min(time, progressMax)}
          onChange={(event) => seek(Number(event.target.value))}
          aria-label="播放进度"
          className="h-1.5 min-w-0 flex-1 accent-[var(--sea)]"
        />
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={markA}
          title="把当前时间设为 AB 循环的 A 点"
          className="h-6 rounded-full border border-line-soft px-2 text-caption text-ink-soft transition-colors hover:border-sea/40 hover:text-sea"
        >
          A 点
        </button>
        <button
          type="button"
          onClick={markB}
          disabled={!canMarkB}
          title={canMarkB ? "把当前时间设为 AB 循环的 B 点" : "先把当前时间往后拖过 A 点"}
          className={cn(
            "h-6 rounded-full border px-2 text-caption transition-colors",
            canMarkB
              ? "border-line-soft text-ink-soft hover:border-sea/40 hover:text-sea"
              : "border-line-soft text-ink-disabled",
          )}
        >
          B 点
        </button>
        <button
          type="button"
          onClick={clearLoop}
          disabled={aPoint === null && bPoint === null}
          className={cn(
            "h-6 rounded-full border border-line-soft px-2 text-caption transition-colors",
            aPoint === null && bPoint === null
              ? "text-ink-disabled"
              : "text-ink-soft hover:border-sea/40 hover:text-sea",
          )}
        >
          清除 AB
        </button>
        <span
          className={cn(
            "text-caption tabular-nums",
            loopOn ? "text-sea" : "text-ink-tertiary",
          )}
        >
          {loopOn
            ? `AB 循环 ${formatTime(aPoint ?? 0)} – ${formatTime(bPoint ?? 0)}`
            : aPoint !== null
              ? `A ${formatTime(aPoint)}`
              : "AB 循环"}
        </span>
      </div>

      {error ? <p className="text-caption text-danger">{error}</p> : null}

      <CueList
        cues={activeCues}
        activeIndex={activeCueIndex}
        onJump={jumpToCue}
        estimated={cuesEstimated}
      />
    </div>
  )
}
