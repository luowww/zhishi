import { useEffect, useState, type FormEvent } from "react"
import { Link, Navigate, useNavigate } from "react-router-dom"
import { Cloud, KeyRound, Loader2, LogIn, ShieldCheck, UserPlus } from "lucide-react"
import { cn } from "@/lib/utils"
import { authApi, isServerConfigured, type ZhixuStatus } from "@/lib/api"
import { useAuth } from "@/context/AuthContext"
import { AppLogo } from "@/components/layout/AppLogo"
import { AUTH_BUTTON_CLASS, AUTH_INPUT_CLASS, AuthScaffold } from "@/components/layout/AuthScaffold"

/** 登录方式：本地账号（单机）/ 云端账号（zhixu） */
type LoginMode = "local" | "cloud"

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export function LoginPage() {
  const navigate = useNavigate()
  const { authPhase, login, setupAccount, refreshAuth } = useAuth()
  const [mode, setMode] = useState<LoginMode>("local")
  const [username, setUsername] = useState("")
  const [password, setPassword] = useState("")
  const [confirm, setConfirm] = useState("")
  const [email, setEmail] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  /** 云端连接状态（服务器地址 / 已登录邮箱）；后端没这个接口时为 null */
  const [zhixu, setZhixu] = useState<ZhixuStatus | null>(null)

  const isSetup = authPhase === "need_setup"

  // 云端账号 Tab 底部要显示 zhixu 服务器地址：后端还没有该接口时静默跳过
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

  const submitLocal = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    setError("")
    const name = username.trim()
    if (!name || !password) {
      setError("请输入用户名和密码")
      return
    }
    if (isSetup) {
      if (name.length < 3) return setError("用户名至少 3 个字符")
      if (password.length < 6) return setError("密码至少 6 位")
      if (password !== confirm) return setError("两次输入的密码不一致")
    }
    setBusy(true)
    try {
      if (isSetup) await setupAccount(name, password)
      else await login(name, password)
      navigate("/", { replace: true })
    } catch (err) {
      setError(err instanceof Error ? err.message : "操作失败，请重试")
    } finally {
      setBusy(false)
    }
  }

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

  const title =
    mode === "cloud"
      ? isSetup
        ? "登录云端账号"
        : "登录"
      : isSetup
        ? "创建管理员账号"
        : "登录"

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
          {isSetup ? (
            <ShieldCheck className="w-5 h-5 text-sea" strokeWidth={2} />
          ) : mode === "cloud" ? (
            <Cloud className="w-5 h-5 text-sea" strokeWidth={2} />
          ) : (
            <KeyRound className="w-5 h-5 text-sea" strokeWidth={2} />
          )}
          <h2 className="font-display text-display-m text-ink">{title}</h2>
        </div>

        {/* 登录方式切换：首次部署（need_setup）也允许直接云端登录
            —— 云端登录成功后后端会自动建本地账号，不用先手动建一个 */}
        <div
          role="tablist"
          aria-label="登录方式"
          className="mt-4 mb-5 flex gap-1 rounded-full border border-line bg-paper-2 p-1"
        >
          {(
            [
              { value: "local" as const, label: isSetup ? "新建本地账号" : "本地账号" },
              { value: "cloud" as const, label: "云端账号" },
            ] as const
          ).map((tab) => (
            <button
              key={tab.value}
              type="button"
              role="tab"
              aria-selected={mode === tab.value}
              onClick={() => {
                setMode(tab.value)
                setError("")
              }}
              className={cn(
                "flex-1 h-9 rounded-full text-small font-medium transition-colors",
                mode === tab.value
                  ? "bg-ink text-paper"
                  : "text-ink-soft hover:text-sea",
              )}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <p className="text-caption text-ink-soft mb-6 leading-relaxed">
          {mode === "cloud"
            ? "用云端（zhixu）账号登录，学习记录会在多台设备间同步。"
            : isSetup
              ? "这是首次部署，请设置用于访问知拾的用户名和密码。"
              : "请输入用户名和密码进入知拾。"}
        </p>

        {mode === "cloud" ? (
          <>
            <form className="space-y-4" onSubmit={submitCloud} noValidate>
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
                <div className="text-small px-3 py-2.5 rounded-[4px] border bg-danger-soft border-danger/20 text-danger">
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

            {/* 服务器地址：zhixu 服务器地址存在后端 config.yml 的 zhixu.base_url
                TODO(改地址)：等后端提供 PUT /api/v1/auth/zhixu/base-url（写 config.zhixu.base_url）
                后，把这里换成可编辑输入框 + 保存按钮；目前只读展示。 */}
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
          </>
        ) : (
          <form className="space-y-4" onSubmit={submitLocal}>
            <input
              type="text"
              name="username"
              autoComplete="username"
              // 移动端键盘默认首字母大写 / 自动纠错 —— 会把用户名改成 Wangchuri 之类
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="next"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="用户名"
              className={AUTH_INPUT_CLASS}
            />
            <input
              type="password"
              name="password"
              autoComplete={isSetup ? "new-password" : "current-password"}
              enterKeyHint={isSetup ? "next" : "go"}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="密码"
              className={AUTH_INPUT_CLASS}
            />
            {isSetup && (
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
            )}

            {error && (
              <div className="text-small px-3 py-2.5 rounded-[4px] border bg-danger-soft border-danger/20 text-danger">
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
              ) : isSetup ? (
                <UserPlus className="w-4 h-4" strokeWidth={2} />
              ) : (
                <LogIn className="w-4 h-4" strokeWidth={2} />
              )}
              {busy ? "处理中…" : isSetup ? "创建并进入" : "登录"}
            </button>
          </form>
        )}
      </div>
    </AuthScaffold>
  )
}
