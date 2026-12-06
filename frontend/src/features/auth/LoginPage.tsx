import { useEffect, useState, type FormEvent } from "react"
import { Link, Navigate, useNavigate } from "react-router-dom"
import { Cloud, Loader2, LogIn } from "lucide-react"
import { cn } from "@/lib/utils"
import { authApi, isServerConfigured, type ZhixuStatus } from "@/lib/api"
import { BRAND_CONFIG } from "@/lib/brand"
import { useAuth } from "@/context/AuthContext"
import { AppLogo } from "@/components/layout/AppLogo"
import { AUTH_BUTTON_CLASS, AUTH_INPUT_CLASS, AuthScaffold } from "@/components/layout/AuthScaffold"

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * 登录页：**只用云端（zhixu）账号**。
 *
 * 本地账号不再由用户手动创建——云端登录成功后后端会 `_ensure_local_user`
 * 自动建一条本地账号并建立会话，所以单机功能照样可用。
 */
export function LoginPage() {
  const navigate = useNavigate()
  const { authPhase, refreshAuth } = useAuth()
  const [email, setEmail] = useState("")
  const [password, setPassword] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  /** 云端连接状态（服务器地址）；后端没这个接口时为 null */
  const [zhixu, setZhixu] = useState<ZhixuStatus | null>(null)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const s = await authApi.zhixuStatus()
        if (!cancelled) setZhixu(s)
      } catch {
        if (!cancelled) setZhixu(null)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  if (!isServerConfigured()) return <Navigate to="/setup" replace />
  if (authPhase === "authed") return <Navigate to="/" replace />

  const submitCloud = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    setError("")
    const mail = email.trim()
    if (!mail || !password) return setError("请输入邮箱和密码")
    if (!EMAIL_RE.test(mail)) return setError("邮箱格式不对")
    setBusy(true)
    try {
      // 后端把 zhixu 的 token 存本地并建立本地会话，所以登录后 refreshAuth 即可
      await authApi.zhixuLogin({ username: mail, password })
      const phase = await refreshAuth()
      if (phase === "authed") navigate("/", { replace: true })
      else setError("云端登录成功，但本地会话没建立，请重试")
    } catch (err) {
      setError(err instanceof Error ? err.message : "登录失败，请检查邮箱和密码")
    } finally {
      setBusy(false)
    }
  }

  return (
    <AuthScaffold>
      <div className="text-center mb-6 sm:mb-8">
        <AppLogo size="lg" className="mx-auto mb-3.5 shadow-card" />
        <h1 className="text-[28px] font-semibold tracking-tight text-ink">{BRAND_CONFIG.name}</h1>
        <p className="text-small text-ink-disabled tracking-[0.14em] uppercase mt-1.5">
          {BRAND_CONFIG.englishName}
        </p>
      </div>

      <div className="bg-surface rounded-xl border border-line-light shadow-float p-5 sm:p-7">
        <div className="flex items-center gap-2 mb-1.5">
          <Cloud className="w-[18px] h-[18px] text-sea" strokeWidth={2} />
          <h2 className="text-[18px] font-semibold text-ink">登录</h2>
        </div>

        <p className="text-caption text-ink-soft mb-5 leading-relaxed">
          用云端（zhixu）账号登录，学习记录会在多台设备间同步。
        </p>

        <form className="space-y-3.5" onSubmit={submitCloud} noValidate>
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
          <input
            type="password"
            name="password"
            autoComplete="current-password"
            enterKeyHint="go"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="密码"
            className={AUTH_INPUT_CLASS}
          />

          {error && (
            <div className="text-small px-3 py-2.5 rounded-sm border bg-danger-soft border-danger/25 text-danger">
              {error}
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
              <LogIn className="w-4 h-4" strokeWidth={2} />
            )}
            {busy ? "登录中…" : "登录"}
          </button>
        </form>

        <p className="mt-4 text-center text-small text-ink-soft">
          还没有账号？
          <Link to="/register" className="text-sea hover:underline">
            注册
          </Link>
        </p>

        {/* 服务器地址由后端 config.yml 的 zhixu.base_url 决定，这里只读展示 */}
        <div className="mt-6 border-t border-line-light pt-4">
          <label
            htmlFor="zhixu-base-url"
            className="block text-caption text-ink-tertiary mb-1.5"
          >
            服务器地址
          </label>
          <input
            id="zhixu-base-url"
            type="text"
            readOnly
            value={zhixu?.base_url || ""}
            placeholder={zhixu ? "未配置" : "未知（后端尚未提供云端状态接口）"}
            className="w-full h-9 px-3 rounded-[4px] border border-line bg-paper-2 text-caption text-ink-soft placeholder:text-ink-disabled outline-none"
          />
          <p className="mt-1.5 text-caption text-ink-disabled">
            服务器地址由服务器端的配置文件决定（zhixu.base_url）。
          </p>
        </div>
      </div>
    </AuthScaffold>
  )
}
