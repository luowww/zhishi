import { useEffect, useState } from "react"
import { useNavigate, useSearchParams } from "react-router-dom"
import { ArrowRight, Check, Loader2 } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { useAuth } from "@/context/AuthContext"
import { authApi, profileApi, tasksApi, type UserProfile } from "@/lib/api"
import { BRAND_CONFIG } from "@/lib/brand"
import { useRouteTransitionKind } from "@/lib/routeMotion"
import { cn } from "@/lib/utils"

const PRESET_GOALS = [
  { label: "考研数学一", detail: "高数 · 线代 · 概率论与数理统计" },
  { label: "考研数学二", detail: "高等数学 · 线性代数" },
  { label: "考研数学三", detail: "微积分 · 线代 · 概率统计" },
  { label: "大学高等数学", detail: "同步讲义伴读与期中期末复测" },
  { label: "考研英语 / 专业课", detail: "真题精读与错题巩固" },
]

/**
 * 新版 1 屏极速冷启动（02.05.02 · 取代 0.4.0 强制 4 轮对话引导）：
 * 仅 1 屏轻选目标，右上角支持一键跳过直达「今日」零阻力开始使用。
 */
export function OnboardingPage() {
  const routeTransition = useRouteTransitionKind()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const replay = searchParams.get("replay") === "1"
  const { user, setNickname } = useAuth()
  const [selected, setSelected] = useState(PRESET_GOALS[0].label)
  const [customGoal, setCustomGoal] = useState("")
  const [nicknameDraft, setNicknameDraft] = useState(
    user?.nickname && user.nickname !== "学习者" ? user.nickname : "",
  )
  const [saving, setSaving] = useState(false)
  const [checkingProfile, setCheckingProfile] = useState(true)
  const [existingGoal, setExistingGoal] = useState<UserProfile["goal"]>(undefined)

  useEffect(() => {
    let cancelled = false
    setCheckingProfile(true)
    authApi.zhixuPull(["user_profiles", "goals"])
      .catch(() => null)
      .then(() => profileApi.get())
      .then((profile) => {
        if (cancelled) return
        if (!replay && (profile.has_goal || profile.onboarding_status === "completed")) {
          navigate("/", { replace: true })
        } else {
          setExistingGoal(profile.goal ?? null)
          if (replay && profile.goal?.text) setCustomGoal(profile.goal.text)
          setCheckingProfile(false)
        }
      })
      .catch(() => {
        if (!cancelled) setCheckingProfile(false)
      })
    return () => {
      cancelled = true
    }
  }, [navigate, replay])

  const finish = async (skip: boolean) => {
    if (saving) return
    setSaving(true)
    try {
      const trimmedName = nicknameDraft.trim()
      const goalText = customGoal.trim() || selected
      if (!skip && goalText) {
        try {
          const goal = existingGoal === undefined ? await tasksApi.getGoal() : existingGoal
          await tasksApi.putGoal({
            text: goalText,
            ...(goal && { attributes: goal.attributes, valid_until: goal.valid_until }),
          })
        } catch {
          toast.error("这次目标暂时没存上，再试一次，或先跳过开始学习")
          return
        }
      }
      if (trimmedName) setNickname(trimmedName)
      await profileApi.put({
        nickname: trimmedName || undefined,
        onboarding_status: "completed",
      })
      navigate("/", { replace: true })
    } catch {
      toast.error("保存初始化状态失败，你仍可先进入主界面")
      navigate("/", { replace: true })
    } finally {
      setSaving(false)
    }
  }

  if (checkingProfile) {
    return (
      <div role="status" className="grid min-h-dvh place-items-center bg-shell text-[13px] text-ink-soft">
        正在检查学习档案…
      </div>
    )
  }

  return (
    <div className={cn("flex min-h-dvh w-full flex-col bg-shell px-4 py-6 text-ink", routeTransition === "modal" && "animate-page-modal")}>
      <div className="mx-auto flex w-full max-w-[560px] items-center justify-between pb-6">
        <span className="text-[15px] font-semibold tracking-[-0.015em] text-ink">
          {BRAND_CONFIG.name}
        </span>
        <button
          type="button"
          disabled={saving}
          onClick={() => void finish(true)}
          className="min-h-[44px] rounded-full px-3 text-[13px] text-ink-soft transition-colors hover:bg-hover-soft hover:text-ink"
        >
          跳过，直接开始
        </button>
      </div>

      <div className="mx-auto my-auto w-full max-w-[560px] rounded-[22px] border border-line-light bg-surface p-6 sm:p-8">
        <div className="text-[12.5px] font-medium text-sea">一步完成准备</div>
        <h1 className="mt-1.5 font-serif text-[26px] font-semibold leading-[1.28] tracking-[-0.02em] text-ink">
          你目前主要准备哪一门？
        </h1>
        <p className="mt-2 text-[13.5px] leading-relaxed text-ink-soft">
          不用先上传整本资料，选好方向即可直接拍题追问、导入讲义或开启今日任务。
        </p>

        <div className="mt-5 grid grid-cols-1 gap-2 sm:grid-cols-2">
          {PRESET_GOALS.map((g) => {
            const active = !customGoal.trim() && selected === g.label
            return (
              <button
                key={g.label}
                type="button"
                onClick={() => {
                  setSelected(g.label)
                  setCustomGoal("")
                }}
                className={cn(
                  "flex min-h-[44px] items-start justify-between rounded-xl border px-3.5 py-3 text-left transition-colors active:scale-[0.99]",
                  active
                    ? "border-sea bg-sea-subtle"
                    : "border-line-light bg-surface hover:bg-surface-subtle",
                )}
              >
                <div className="min-w-0 pr-2">
                  <div className="text-[14px] font-medium text-ink">{g.label}</div>
                  <div className="mt-0.5 text-[12px] text-ink-disabled">{g.detail}</div>
                </div>
                {active && (
                  <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-action text-action-foreground">
                    <Check className="h-3 w-3" strokeWidth={2.5} />
                  </span>
                )}
              </button>
            )
          })}
        </div>

        <div className="mt-4 space-y-3">
          <div>
            <label htmlFor="custom-goal" className="mb-1.5 block text-[12.5px] font-medium text-ink-soft">
              或自定义你的阶段目标（选填）
            </label>
            <Input
              id="custom-goal"
              className="min-h-[44px]"
              value={customGoal}
              onChange={(e) => setCustomGoal(e.target.value)}
              placeholder="例如：2027 考研数学一冲刺 125+"
            />
          </div>

          <div>
            <label htmlFor="nickname-input" className="mb-1.5 block text-[12.5px] font-medium text-ink-soft">
              怎么称呼你（选填）
            </label>
            <Input
              id="nickname-input"
              className="min-h-[44px]"
              value={nicknameDraft}
              onChange={(e) => setNicknameDraft(e.target.value)}
              placeholder="留空则默认显示「学习者」"
            />
          </div>
        </div>

        <div className="mt-6 flex items-center justify-between gap-3">
          <span className="text-[12px] text-ink-disabled">之后随时可在「今日」或「设置」修改</span>
          <Button
            size="lg"
            disabled={saving}
            onClick={() => void finish(false)}
            className="min-h-[44px] min-w-[136px]"
          >
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            进入工作台
            <ArrowRight className="h-4 w-4" />
          </Button>
        </div>
      </div>
    </div>
  )
}
