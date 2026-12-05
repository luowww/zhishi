import { useEffect, useState, type FormEvent } from "react"
import { Link, Navigate, useNavigate } from "react-router-dom"
import { Loader2, MailCheck, UserPlus } from "lucide-react"
import { toast } from "sonner"
import { cn } from "@/lib/utils"
import { authApi, isServerConfigured } from "@/lib/api"
import { useAuth } from "@/context/AuthContext"
import { AppLogo } from "@/components/layout/AppLogo"
import { AUTH_BUTTON_CLASS, AUTH_INPUT_CLASS, AuthScaffold } from "@/components/layout/AuthScaffold"

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
/** 验证码倒计时秒数（防重复点） */
const RESEND_SECONDS = 60

/**
 * 注册云端（zhixu）账号。
 * 流程：发验证码 → 填验证码 + 密码 → 注册 → 自动登录 → 回首页。
 */
export function RegisterPage() {
  const navigate = useNavigate()
  const { authPhase, refreshAuth } = useAuth()

  const [email, setEmail] = useState("")
  const [code, setCode] = useState("")
  const [password, setPassword] = useState("")
  const [confirm, setConfirm] = useState("")
  /** 年满 18 周岁确认：zhixu 服务端硬性要求（协议 V1.6 §1.3），不勾不能注册 */
  const [adult, setAdult] = useState(false)
  const [busy, setBusy] = useState(false)
  const [sending, setSending] = useState(false)
  /** 距离下次可发验证码还剩几秒；0 = 可以发 */
  const [countdown, setCountdown] = useState(0)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")

  // 倒计时：每秒减一，归零后按钮恢复可点
  useEffect(() => {
    if (countdown <= 0) return
    const timer = window.setTimeout(() => setCountdown((n) => n - 1), 1000)
    return () => window.clearTimeout(timer)
  }, [countdown])

  if (!isServerConfigured()) return <Navigate to="/setup" replace />
  if (authPhase === "authed") return <Navigate to="/" replace />

  const sendCode = async () => {
    if (sending || countdown > 0) return
    setError("")
    setNotice("")
    const mail = email.trim()
    if (!mail) return setError("请先填写邮箱")
    if (!EMAIL_RE.test(mail)) return setError("邮箱格式不对")
    setSending(true)
    try {
      await authApi.zhixuSendCode({ email: mail })
      setCountdown(RESEND_SECONDS)
      setNotice("验证码已发送，请查收邮箱（也可能在垃圾箱里）")
    } catch (err) {
      setError(err instanceof Error ? err.message : "验证码发送失败，请稍后重试")
    } finally {
      setSending(false)
    }
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    setError("")
    setNotice("")
    const mail = email.trim()
    const verificationCode = code.trim()
    if (!mail || !verificationCode || !password) {
      setError("请填写邮箱、验证码和密码")
      return
    }
    if (!EMAIL_RE.test(mail)) return setError("邮箱格式不对")
    if (password.length < 6) return setError("密码至少 6 位")
    if (password !== confirm) return setError("两次输入的密码不一致")
    // 服务端会以 422 ADULT_CONFIRM_REQUIRED 拒绝，前端先拦一次，省一次请求
    if (!adult) return setError("请先确认已年满 18 周岁")

    setBusy(true)
    try {
      await authApi.zhixuRegister({
        email: mail,
        password,
        verification_code: verificationCode,
        confirmed_adult: true,
        agreed_terms: true,
        agreed_privacy: true,
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : "注册失败，请检查验证码")
      setBusy(false)
      return
    }

    // 注册成功 → 自动登录（后端建立本地会话）→ 回首页
    try {
      await authApi.zhixuLogin({ username: mail, password })
      const phase = await refreshAuth()
      if (phase === "authed") {
        toast.success("注册成功，已自动登录")
        navigate("/", { replace: true })
      } else {
        toast.success("注册成功，请登录")
        navigate("/login", { replace: true })
      }
    } catch {
      // 注册本身成功了，别让用户以为失败要重注册
      toast.error("注册成功，但自动登录失败，请手动登录")
      navigate("/login", { replace: true })
    } finally {
      setBusy(false)
    }
  }

  const codeButtonLabel = sending
    ? "发送中…"
    : countdown > 0
      ? `${countdown} 秒后重发`
      : "发送验证码"

  return (
    <AuthScaffold>
      <div className="text-center mb-7 sm:mb-10">
        <AppLogo size="lg" className="mx-auto mb-4" />
        <h1 className="font-display text-display-xl text-paper">知拾</h1>
        <p className="text-caption text-mist tracking-[0.16em] uppercase mt-2">
          self-learning companion
        </p>
      </div>

      <div className="bg-paper rounded-[4px] border border-line p-5 sm:p-8">
        <div className="flex items-center gap-2.5 mb-2">
          <MailCheck className="w-5 h-5 text-sea" strokeWidth={2} />
          <h2 className="font-display text-display-m text-ink">注册云端账号</h2>
        </div>
        <p className="text-caption text-ink-soft mb-6 leading-relaxed">
          用邮箱注册，学习记录会在多台设备间同步。
        </p>

        <form className="space-y-4" onSubmit={submit} noValidate>
          <input
            type="email"
            name="email"
            autoComplete="email"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="next"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="邮箱"
            className={AUTH_INPUT_CLASS}
          />

          <div className="flex gap-2">
            <input
              type="text"
              name="verification-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="next"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="验证码"
              className={cn(AUTH_INPUT_CLASS, "flex-1 min-w-0")}
            />
            <button
              type="button"
              onClick={() => void sendCode()}
              disabled={sending || countdown > 0}
              className={cn(
                AUTH_BUTTON_CLASS,
                "shrink-0 px-4 text-small",
                sending || countdown > 0
                  ? "bg-paper-2 text-ink-disabled border border-line cursor-not-allowed"
                  : "bg-paper-2 text-ink border border-line hover:border-sea hover:text-sea",
              )}
            >
              {codeButtonLabel}
            </button>
          </div>

          <input
            type="password"
            name="password"
            autoComplete="new-password"
            enterKeyHint="next"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="密码"
            className={AUTH_INPUT_CLASS}
          />
          <input
            type="password"
            name="confirm-password"
            autoComplete="new-password"
            enterKeyHint="go"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            placeholder="确认密码"
            className={AUTH_INPUT_CLASS}
          />

          <label className="flex items-start gap-2.5 text-small text-ink-soft leading-relaxed cursor-pointer">
            <input
              type="checkbox"
              name="confirmed-adult"
              checked={adult}
              onChange={(e) => setAdult(e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 accent-[#1F5C5A]"
            />
            <span>
              我已年满 <strong className="text-ink">18 周岁</strong>，并同意《用户协议》与《隐私政策》。
              知拾只保存与学习相关的数据。
            </span>
          </label>

          {notice && !error && (
            <div className="text-small px-3 py-2.5 rounded-[4px] border bg-sea-subtle border-sea/20 text-sea">
              {notice}
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="text-small px-3 py-2.5 rounded-[4px] border bg-danger-soft border-danger/20 text-danger"
            >
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={busy}
            className={cn(
              AUTH_BUTTON_CLASS,
              "w-full",
              busy
                ? "bg-ink-disabled text-paper cursor-not-allowed"
                : "bg-ink text-paper hover:bg-sea",
            )}
          >
            {busy ? (
              <Loader2 className="w-4 h-4 animate-spin" strokeWidth={2} />
            ) : (
              <UserPlus className="w-4 h-4" strokeWidth={2} />
            )}
            {busy ? "注册中…" : "注册"}
          </button>
        </form>

        <p className="mt-4 text-center text-small text-ink-soft">
          已有账号？
          <Link to="/login" className="text-sea hover:underline">
            登录
          </Link>
        </p>
      </div>
    </AuthScaffold>
  )
}
