import { Link, useInRouterContext, useNavigate } from "react-router-dom"
import { AlertCircle, ArrowRight } from "lucide-react"
import { useAuth } from "@/context/AuthContext"
import type { ErrorAction } from "@/lib/errors"
import { cn } from "@/lib/utils"

function SafeAuthActions() {
  try {
    return useAuth()
  } catch {
    return null
  }
}

/**
 * 统一内联错误卡片（对话 / 辅导 / 伴学侧栏共用）：
 * - 本地模型 Key 无效 401 → 跳 `/settings#llm`
 * - 云端网关 401 / 登录失效 → 先 `logout()` 清本地会话，再跳 `/login`（避免被已登录守卫弹回首页）
 */
export function InlineErrorCard({
  message,
  action,
  compact = false,
}: {
  message: string
  action?: ErrorAction
  compact?: boolean
}) {
  const inRouter = useInRouterContext()
  const auth = SafeAuthActions()

  return (
    <div
      role="alert"
      className={cn(
        "rounded-md border border-danger/30 bg-danger-soft/75 text-danger flex flex-col gap-2.5",
        compact ? "px-3 py-2.5 text-small" : "px-4 py-3 text-body",
      )}
    >
      <div className="flex items-start gap-2">
        <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" strokeWidth={2} />
        <span className="leading-relaxed break-words">{message}</span>
      </div>
      {action?.to && (
        <div className="pl-6">
          {action.kind === "relogin" ? (
            <ReloginButton
              label={action.label}
              to={action.to}
              inRouter={inRouter}
              logout={auth?.logout}
            />
          ) : inRouter ? (
            <Link
              to={action.to}
              className="inline-flex items-center gap-1.5 min-h-[36px] sm:min-h-0 sm:h-8 px-3 rounded-sm bg-action text-action-foreground text-small font-medium shadow-xs can-hover:hover:bg-action-hover transition-colors"
            >
              {action.label}
              <ArrowRight className="w-3.5 h-3.5" strokeWidth={2} />
            </Link>
          ) : (
            <a
              href={action.to}
              className="inline-flex items-center gap-1.5 min-h-[36px] sm:min-h-0 sm:h-8 px-3 rounded-sm bg-action text-action-foreground text-small font-medium shadow-xs can-hover:hover:bg-action-hover transition-colors"
            >
              {action.label}
              <ArrowRight className="w-3.5 h-3.5" strokeWidth={2} />
            </a>
          )}
        </div>
      )}
    </div>
  )
}

function ReloginButton({
  label,
  to,
  inRouter,
  logout,
}: {
  label: string
  to: string
  inRouter: boolean
  logout?: () => Promise<void>
}) {
  if (!inRouter) {
    return (
      <a
        href={to}
        onClick={(e) => {
          if (!logout) return
          e.preventDefault()
          void logout().finally(() => {
            window.location.href = to
          })
        }}
        className="inline-flex items-center gap-1.5 min-h-[36px] sm:min-h-0 sm:h-8 px-3 rounded-sm bg-action text-action-foreground text-small font-medium shadow-xs can-hover:hover:bg-action-hover transition-colors"
      >
        {label}
        <ArrowRight className="w-3.5 h-3.5" strokeWidth={2} />
      </a>
    )
  }
  return <RouterReloginButton label={label} to={to} logout={logout} />
}

function RouterReloginButton({
  label,
  to,
  logout,
}: {
  label: string
  to: string
  logout?: () => Promise<void>
}) {
  const navigate = useNavigate()
  return (
    <button
      type="button"
      onClick={() => {
        if (logout) {
          void logout().finally(() => navigate(to, { replace: true }))
        } else {
          navigate(to, { replace: true })
        }
      }}
      className="inline-flex items-center gap-1.5 min-h-[36px] sm:min-h-0 sm:h-8 px-3 rounded-sm bg-action text-action-foreground text-small font-medium shadow-xs can-hover:hover:bg-action-hover transition-colors"
    >
      {label}
      <ArrowRight className="w-3.5 h-3.5" strokeWidth={2} />
    </button>
  )
}
