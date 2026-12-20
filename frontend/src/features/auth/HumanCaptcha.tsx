import { useCallback, useEffect, useRef, useState } from "react"
import { Loader2, RefreshCw, ShieldCheck, TriangleAlert } from "lucide-react"
import { authApi } from "@/lib/api"
import { humanizeError } from "@/lib/errors"
import { cn } from "@/lib/utils"
import { AUTH_INPUT_CLASS } from "@/components/layout/AuthScaffold"

export interface HumanCaptchaValue {
  id: string
  answer: string
}

interface Props {
  scene: "login" | "register"
  onChange: (value: HumanCaptchaValue) => void
  /** 递增即刷新一张新图（提交失败后旧码已作废） */
  resetKey?: number
}

/**
 * 本地图形人机验证：登录、注册都要求。
 * 图形由本地后端生成（PNG data URL），答案只在后端校验，一次一验。
 */
export function HumanCaptcha({ scene, onChange, resetKey = 0 }: Props) {
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const [image, setImage] = useState("")
  const [captchaId, setCaptchaId] = useState("")
  const [answer, setAnswer] = useState("")
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")

  const fetchCaptcha = useCallback(async () => {
    setLoading(true)
    setError("")
    setAnswer("")
    try {
      const res = await authApi.captcha(scene)
      const src = String(res?.image_data_url || "")
      const id = String(res?.captcha_id || "")
      if (!src || !id) {
        setImage("")
        setCaptchaId("")
        setError("人机验证码获取失败，请点击刷新重试")
        onChangeRef.current({ id: "", answer: "" })
        return
      }
      setImage(src)
      setCaptchaId(id)
      onChangeRef.current({ id, answer: "" })
    } catch (err) {
      setImage("")
      setCaptchaId("")
      onChangeRef.current({ id: "", answer: "" })
      setError(humanizeError(err, { context: "auth" }).message || "人机验证码获取失败，请点击刷新重试")
    } finally {
      setLoading(false)
    }
  }, [scene])

  useEffect(() => {
    void fetchCaptcha()
  }, [fetchCaptcha, resetKey])

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1.5 text-caption text-ink-soft">
        <ShieldCheck className="w-3.5 h-3.5" strokeWidth={2} />
        人机验证（区分大小写）
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => void fetchCaptcha()}
          disabled={loading}
          aria-label="刷新图形验证码"
          className={cn(
            "h-12 w-[132px] shrink-0 rounded-xs border border-line-soft bg-canvas overflow-hidden",
            "flex items-center justify-center hover:border-line-strong transition-colors",
          )}
        >
          {loading ? (
            <Loader2 className="w-4 h-4 animate-spin text-ink-tertiary" strokeWidth={2} />
          ) : image ? (
            <img src={image} alt="图形验证码" className="h-full w-full object-contain" />
          ) : (
            <RefreshCw className="w-4 h-4 text-ink-tertiary" strokeWidth={2} />
          )}
        </button>
        <input
          type="text"
          name="human-captcha-answer"
          inputMode="text"
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="next"
          value={answer}
          maxLength={16}
          onChange={(e) => {
            const next = e.target.value
            setAnswer(next)
            onChangeRef.current({ id: captchaId, answer: next })
          }}
          placeholder="请输入图中字符（区分大小写）"
          className={cn(AUTH_INPUT_CLASS, "flex-1 min-w-0")}
        />
      </div>
      <p className="text-[11px] text-ink-tertiary">看不清可以点左侧图片换一张 · 区分大小写</p>
      {error && (
        <p className="flex items-start gap-1.5 text-[11px] leading-relaxed text-danger">
          <TriangleAlert className="w-3.5 h-3.5 mt-px shrink-0" strokeWidth={2} />
          {error}
        </p>
      )}
    </div>
  )
}
