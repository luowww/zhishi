import { useState } from "react"
import { useNavigate } from "react-router-dom"
import { Server, CheckCircle2, XCircle, Loader2, ArrowRight, RefreshCw, User } from "lucide-react"
import { cn } from "@/lib/utils"
import {
  getStoredApiBase,
  setApiBase,
  checkServerHealth,
  getStoredNickname,
  setStoredNickname,
  hasNickname,
} from "@/lib/api"
import { BRAND_CONFIG } from "@/lib/brand"
import { useAuth } from "@/context/AuthContext"
import { AppLogo } from "@/components/layout/AppLogo"
import { AUTH_BUTTON_CLASS, AUTH_INPUT_CLASS, AuthScaffold } from "@/components/layout/AuthScaffold"

type HealthState = "idle" | "checking" | "ok" | "error"

export function ServerSetupPage() {
  const navigate = useNavigate()
  const { setNickname } = useAuth()
  const [input, setInput] = useState(getStoredApiBase())
  const [nickname, setNicknameInput] = useState(getStoredNickname())
  const [healthState, setHealthState] = useState<HealthState>("idle")
  const [healthMessage, setHealthMessage] = useState("")
  const [saved, setSaved] = useState(false)
  const [nicknameSet, setNicknameSet] = useState(hasNickname())

  const handleCheck = async () => {
    if (!input.trim()) {
      setHealthState("error")
      setHealthMessage("请输入后端服务地址")
      return
    }
    setHealthState("checking")
    setHealthMessage("正在检测本地或远端服务…")
    const result = await checkServerHealth(input)
    setHealthState(result.ok ? "ok" : "error")
    setHealthMessage(result.message)
  }

  const handleConnect = () => {
    setApiBase(input)
    if (!hasNickname() && nickname.trim()) {
      setStoredNickname(nickname)
    }
    setNickname(nickname.trim() || getStoredNickname())
    setNicknameSet(true)
    setSaved(true)
    setTimeout(() => navigate("/"), 600)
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
          <Server className="w-[18px] h-[18px] text-sea" strokeWidth={2} />
          <h2 className="text-[18px] font-semibold text-ink">服务地址配置</h2>
        </div>
        <p className="text-caption text-ink-soft mb-5 leading-relaxed">
          输入本地或自定义后端地址（如 127.0.0.1:7777），保存后自动检测连接状态。
        </p>

        <div className="space-y-3.5">
          <input
            type="text"
            name="server-url"
            inputMode="url"
            autoComplete="url"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="go"
            value={input}
            onChange={(e) => {
              setInput(e.target.value)
              setHealthState("idle")
              setHealthMessage("")
            }}
            placeholder="127.0.0.1:7777"
            className={cn(
              AUTH_INPUT_CLASS,
              healthState === "ok" ? "border-success" : "border-line",
            )}
          />

          {!nicknameSet && (
            <div>
              <div className="flex items-center gap-1.5 mb-1.5 text-caption text-ink-soft">
                <User className="w-3.5 h-3.5" strokeWidth={2} />
                给自己取一个名字（可选）
              </div>
              <input
                type="text"
                name="nickname"
                autoComplete="nickname"
                enterKeyHint="done"
                value={nickname}
                onChange={(e) => setNicknameInput(e.target.value)}
                placeholder="例如：小明"
                maxLength={20}
                className={AUTH_INPUT_CLASS}
              />
            </div>
          )}

          {healthState !== "idle" && (
            <div
              className={cn(
                "text-small px-3 py-2.5 rounded-sm border flex items-start gap-2",
                healthState === "ok" && "bg-success-soft border-success/25 text-success",
                healthState === "error" && "bg-danger-soft border-danger/25 text-danger",
                healthState === "checking" && "bg-info-soft border-info/25 text-ink-soft",
              )}
            >
              {healthState === "checking" ? (
                <Loader2 className="w-4 h-4 animate-spin shrink-0 mt-0.5" strokeWidth={2} />
              ) : healthState === "ok" ? (
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" strokeWidth={2} />
              ) : (
                <XCircle className="w-4 h-4 shrink-0 mt-0.5" strokeWidth={2} />
              )}
              <div>{healthMessage}</div>
            </div>
          )}

          <div className="flex gap-2">
            <button
              type="button"
              onClick={handleCheck}
              disabled={healthState === "checking"}
              className={cn(
                AUTH_BUTTON_CLASS,
                "flex-1",
                healthState === "checking"
                  ? "bg-paper-2 text-ink-disabled cursor-not-allowed"
                  : "bg-surface border border-line text-ink shadow-xs can-hover:hover:border-line-strong can-hover:hover:bg-paper-2",
              )}
            >
              <RefreshCw
                className={cn("w-4 h-4", healthState === "checking" && "animate-spin")}
                strokeWidth={2}
              />
              检测
            </button>
            <button
              type="button"
              onClick={handleConnect}
              disabled={healthState !== "ok"}
              className={cn(
                AUTH_BUTTON_CLASS,
                "flex-1 shadow-xs",
                healthState === "ok"
                  ? "bg-action text-action-foreground can-hover:hover:bg-action-hover"
                  : "bg-paper-2 text-ink-disabled cursor-not-allowed",
              )}
            >
              {saved ? "已连接 ✓" : "进入应用"}
              {!saved && <ArrowRight className="w-4 h-4" strokeWidth={2} />}
            </button>
          </div>

          {healthState === "error" && (
            <p className="text-small text-ink-disabled text-center leading-relaxed">
              请确认本地后端服务已启动，且设备处于同一网络
            </p>
          )}
        </div>
      </div>

      <p className="text-center text-small text-ink-disabled mt-5">
        连接成功后自动记住该地址
      </p>
    </AuthScaffold>
  )
}
