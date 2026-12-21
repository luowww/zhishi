import { useEffect, useState, type FormEvent } from "react"
import { Link, Navigate, useNavigate } from "react-router-dom"
import { AlertCircle, CheckCircle2, Loader2, UserPlus } from "lucide-react"
import { toast } from "sonner"
import { cn } from "@/lib/utils"
import { authApi, isServerConfigured, type ZhixuRegisterPolicy } from "@/lib/api"
import { humanizeError } from "@/lib/errors"
import { BRAND_CONFIG } from "@/lib/brand"
import { useAuth } from "@/context/AuthContext"
import { AppLogo } from "@/components/layout/AppLogo"
import { hasFullWidthChars, PasswordField } from "./PasswordField"
import { accountIdentifierError, isPhoneIdentifier } from "./accountIdentifier"
import { RegisterCaptcha, type CaptchaValue } from "./RegisterCaptcha"
import { HumanCaptcha, type HumanCaptchaValue } from "./HumanCaptcha"
import { LegalDocDialog } from "@/features/legal/LegalDocDialog"
import type { LegalDoc } from "@/features/legal/LegalDocument"
import {
  AUTH_BUTTON_CLASS,
  AUTH_INPUT_CLASS,
  AuthMobileHeader,
  AuthScaffold,
} from "@/components/layout/AuthScaffold"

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
  /** 云端注册策略（决定要不要人机校验、用哪种）；拿不到不阻断，交给云端兜底 */
  const [policy, setPolicy] = useState<ZhixuRegisterPolicy | null>(null)
  const [policyError, setPolicyError] = useState("")
  const [captchaValue, setCaptchaValue] = useState<CaptchaValue>({})
  /** 递增即让验证码控件重置（注册失败换一张，防重放） */
  const [captchaReset, setCaptchaReset] = useState(0)
  /** 本地图形人机验证（始终要求，与云端 register-policy 的 captcha 相互独立） */
  const [humanCaptcha, setHumanCaptcha] = useState<HumanCaptchaValue>({ id: "", answer: "" })
  const [humanCaptchaReset, setHumanCaptchaReset] = useState(0)
  /** 协议弹层层：当前查看哪份协议；null = 关闭。不切路由，避免表单被卸载 */
  const [legalDoc, setLegalDoc] = useState<LegalDoc | null>(null)

  // 倒计时：每秒减一，归零后按钮恢复可点
  useEffect(() => {
    if (countdown <= 0) return
    const timer = window.setTimeout(() => setCountdown((n) => n - 1), 1000)
    return () => window.clearTimeout(timer)
  }, [countdown])

  // 注册策略：每次进页面都重新取，不缓存（provider / site_key 都可能被云端换）
  useEffect(() => {
    let cancelled = false
    authApi
      .zhixuRegisterPolicy()
      .then((data) => {
        if (!cancelled) setPolicy(data)
      })
      .catch((err) => {
        if (cancelled) return
        setPolicyError(humanizeError(err, { context: "auth" }).message)
      })
    return () => {
      cancelled = true
    }
  }, [])

  if (!isServerConfigured()) return <Navigate to="/setup" replace />
  if (authPhase === "authed") return <Navigate to="/" replace />

  const sendCode = async () => {
    if (sending || countdown > 0) return
    setError("")
    setNotice("")
    const account = email.trim()
    const formatError = accountIdentifierError(account)
    if (formatError) return setError(formatError)
    setSending(true)
    try {
      await authApi.zhixuSendCode({ email: account })
      setCountdown(RESEND_SECONDS)
      setNotice(
        isPhoneIdentifier(account)
          ? "验证码已发送，请查收短信"
          : "验证码已发送，请查收邮箱（也可能在垃圾箱里）",
      )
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
    const account = email.trim()
    const verificationCode = code.trim()
    if (!account || !verificationCode || !password) {
      setError("请填写邮箱或手机号、验证码和密码")
      return
    }
    const formatError = accountIdentifierError(account)
    if (formatError) return setError(formatError)
    if (password.length < 6) return setError("密码至少 6 位")
    // 全角符号在密码里与半角不等价，注册时存进去、之后自己都复现不出来
    if (hasFullWidthChars(password)) {
      return setError("密码里混入了全角字符，换回半角再试试")
    }
    if (password !== confirm) return setError("两次输入的密码不一致")
    // 服务端会以 422 ADULT_CONFIRM_REQUIRED 拒绝，前端先拦一次，省一次请求
    if (!adult) return setError("请先确认已年满 18 周岁")

    if (!humanCaptcha.id || !humanCaptcha.answer.trim()) {
      return setError("请先完成人机验证（输入图中字符）")
    }

    // 人机校验：云端要求就必须过（BUG-20261210-01），不在前端做任何「跳过」
    const captchaCfg = policy?.captcha
    const provider = (captchaCfg?.provider || "").toLowerCase()
    if (captchaCfg?.enabled) {
      if (provider === "turnstile" && !(captchaValue.token || "").trim()) {
        return setError("请先完成人机校验（页面下方的校验框）")
      }
      if (provider === "image" && !(captchaValue.answer || "").trim()) {
        return setError("请输入图中的验证码")
      }
    }

    setBusy(true)
    let registered: { login_ticket?: string } = {}
    try {
      registered = await authApi.zhixuRegister({
        email: account,
        password,
        verification_code: verificationCode,
        confirmed_adult: true,
        agreed_terms: true,
        agreed_privacy: true,
        captcha_token: captchaValue.token,
        captcha_id: captchaValue.id,
        captcha_answer: captchaValue.answer,
        human_captcha_id: humanCaptcha.id,
        human_captcha_answer: humanCaptcha.answer.trim(),
      })
    } catch (err) {
      setError(humanizeError(err, { context: "auth" }).message)
      // 注册失败后凭据可能已消费/过期：换一张，避免用户拿旧码反复撞
      if (captchaCfg?.enabled) {
        setCaptchaValue({})
        setCaptchaReset((n) => n + 1)
      }
      setHumanCaptcha({ id: "", answer: "" })
      setHumanCaptchaReset((n) => n + 1)
      setBusy(false)
      return
    }

    // 注册成功 → 自动登录（后端建立本地会话）→ 回首页
    try {
      const loginPayload: { username: string; password: string; login_ticket?: string } = {
        username: account,
        password,
      }
      if (registered?.login_ticket) loginPayload.login_ticket = registered.login_ticket
      await authApi.zhixuLogin(loginPayload)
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
      toast.error("账号已注册，登录差一步没连上，请用新账号登录")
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
      <div className="w-full rounded-2xl border border-line-soft bg-surface/95 p-6 shadow-float sm:p-8">
        <AuthMobileHeader />

        <div className="mb-6 flex flex-col items-center text-center">
          <AppLogo size="lg" className="mb-3.5" />
          <h2 className="text-section-title font-semibold text-ink-primary">创建账号</h2>
          <p className="text-caption text-ink-secondary mt-1.5 leading-relaxed">
            用邮箱或手机号注册{BRAND_CONFIG.name}账号，学习记录将在多台设备间自动同步
          </p>
        </div>

        <form className="space-y-3.5" onSubmit={submit} noValidate>
          <input
            type="text"
            inputMode="email"
            name="email"
            autoComplete="username"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="next"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="邮箱或手机号"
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

          <HumanCaptcha scene="register" onChange={setHumanCaptcha} resetKey={humanCaptchaReset} />

          <RegisterCaptcha
            captcha={policy?.captcha}
            onChange={setCaptchaValue}
            resetKey={captchaReset}
          />

          {policyError && (
            <p className="text-[11px] leading-relaxed text-ink-tertiary">
              没能读取注册策略（{policyError}），提交时以服务端校验为准。
            </p>
          )}

          <label className="flex items-start gap-2.5 text-small text-ink-soft leading-relaxed cursor-pointer pt-0.5">
            <input
              type="checkbox"
              name="confirmed-adult"
              checked={adult}
              onChange={(e) => setAdult(e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 rounded-xs accent-sea"
            />
            <span>
              我已年满 <strong className="text-ink">18 周岁</strong>，并同意
              <button
                type="button"
                onClick={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  setLegalDoc("terms")
                }}
                className="mx-0.5 inline cursor-pointer border-0 bg-transparent p-0 align-baseline font-medium text-sea underline-offset-2 hover:underline"
              >
                《竹渐用户服务协议》
              </button>
              与
              <button
                type="button"
                onClick={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  setLegalDoc("privacy")
                }}
                className="mx-0.5 inline cursor-pointer border-0 bg-transparent p-0 align-baseline font-medium text-sea underline-offset-2 hover:underline"
              >
                《竹渐隐私政策》
              </button>
              。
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
      <LegalDocDialog doc={legalDoc} onClose={() => setLegalDoc(null)} />
    </AuthScaffold>
  )
}
