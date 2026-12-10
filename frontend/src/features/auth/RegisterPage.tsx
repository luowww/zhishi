import { useEffect, useState, type FormEvent } from "react"
import { Link, Navigate, useNavigate } from "react-router-dom"
import { AlertCircle, CheckCircle2, Loader2, UserPlus } from "lucide-react"
import { toast } from "sonner"
import { cn } from "@/lib/utils"
import { authApi, isServerConfigured } from "@/lib/api"
import { humanizeError } from "@/lib/errors"
import { BRAND_CONFIG } from "@/lib/brand"
import { useAuth } from "@/context/AuthContext"
import { AppLogo } from "@/components/layout/AppLogo"
import { hasFullWidthChars, PasswordField } from "./PasswordField"
import {
  AUTH_BUTTON_CLASS,
  AUTH_INPUT_CLASS,
  AuthMobileHeader,
  AuthScaffold,
} from "@/components/layout/AuthScaffold"

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
/** 验证码倒计时秒数（防重复点） */
const RESEND_SECONDS = 60

/**
 * 注册竹渐云端账号。
 * 流程：发验证码 → 填验证码 + 密码 + 18 岁确认 → 注册 → 自动登录 → 回首页。
 */
export function RegisterPage() {
  const navigate = useNavigate()
  const { authPhase, refreshAuth } = useAuth()

  const [email, setEmail] = useState("")
  const [code, setCode] = useState("")
  const [password, setPassword] = useState("")
  const [confirm, setConfirm] = useState("")
  /** 年满 18 周岁确认：服务端硬性要求，不勾不能注册 */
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
      setError(humanizeError(err, { context: "auth" }).message)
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
    // 全角符号在密码里与半角不等价，注册时存进去、之后自己都复现不出来
    if (hasFullWidthChars(password)) {
      return setError("密码里含全角符号，已切换明文显示，请改成半角后重试")
    }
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
      setError(humanizeError(err, { context: "auth" }).message)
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
      <div className="w-full rounded-2xl border border-line-soft bg-surface/95 backdrop-blur-sm p-6 shadow-float sm:p-8">
        <AuthMobileHeader />

        <div className="mb-6 flex flex-col items-center text-center">
          <AppLogo size="lg" className="mb-3.5 shadow-card" />
          <h2 className="text-section-title font-semibold text-ink-primary">创建账号</h2>
          <p className="text-caption text-ink-secondary mt-1.5 leading-relaxed">
            用邮箱注册{BRAND_CONFIG.name}账号，学习记录将在多台设备间自动同步
          </p>
        </div>

        <form className="space-y-3.5" onSubmit={submit} noValidate>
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
                "shrink-0 px-4 text-small shadow-xs",
                sending || countdown > 0
                  ? "bg-paper-2 text-ink-disabled border border-line cursor-not-allowed"
                  : "bg-surface text-ink border border-line can-hover:hover:border-sea can-hover:hover:text-sea",
              )}
            >
              {codeButtonLabel}
            </button>
          </div>

          <PasswordField
            value={password}
            onChange={setPassword}
            placeholder="密码"
            name="password"
            autoComplete="new-password"
            enterKeyHint="next"
          />
          <PasswordField
            value={confirm}
            onChange={setConfirm}
            placeholder="确认密码"
            name="confirm-password"
            autoComplete="new-password"
            enterKeyHint="go"
          />

          <label className="flex items-start gap-2.5 text-small text-ink-soft leading-relaxed cursor-pointer pt-0.5">
            <input
              type="checkbox"
              name="confirmed-adult"
              checked={adult}
              onChange={(e) => setAdult(e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 rounded-xs accent-sea"
            />
            <span>
              我已年满 <strong className="text-ink">18 周岁</strong>，并同意《用户协议》与《隐私政策》。
              {BRAND_CONFIG.name}只保存与学习相关的数据。
            </span>
          </label>

          {notice && !error && (
            <div className="flex items-start gap-2 text-small px-3 py-2.5 rounded-sm border bg-success-soft border-success/25 text-success">
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" strokeWidth={2} />
              <span>{notice}</span>
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="flex items-start gap-2 text-small px-3 py-2.5 rounded-sm border bg-danger-soft border-danger/25 text-danger"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" strokeWidth={2} />
              <span>{error}</span>
            </div>
          )}

          <button
            type="submit"
            disabled={busy}
            className={cn(
              AUTH_BUTTON_CLASS,
              "w-full shadow-xs",
              busy
                ? "bg-paper-2 text-ink-disabled cursor-not-allowed"
                : "bg-action text-action-foreground can-hover:hover:bg-action-hover",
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

        <p className="mt-5 text-center text-small text-ink-soft">
          已有账号？
          <Link to="/login" className="ml-1 font-medium text-sea can-hover:hover:underline">
            登录
          </Link>
        </p>
      </div>
    </AuthScaffold>
  )
}
