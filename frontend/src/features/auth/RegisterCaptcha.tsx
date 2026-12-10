import { useCallback, useEffect, useRef, useState } from "react"
import { Loader2, RefreshCw, ShieldCheck, TriangleAlert } from "lucide-react"

import { authApi, type ZhixuRegisterPolicy } from "@/lib/api"
import { humanizeError } from "@/lib/errors"
import { cn } from "@/lib/utils"
import { AUTH_INPUT_CLASS } from "@/components/layout/AuthScaffold"

/** 注册时回传给后端的人机校验凭据（按 provider 二选一） */
export interface CaptchaValue {
  token?: string
  id?: string
  answer?: string
}

type Provider = "turnstile" | "image"

interface Props {
  /** 云端 register-policy 里的 captcha 段；null = 还没取到 */
  captcha: ZhixuRegisterPolicy["captcha"] | undefined | null
  onChange: (value: CaptchaValue) => void
  /** 递增即重置：图形码重新拉、turnstile 重新渲染 */
  resetKey?: number
}

interface TurnstileApi {
  render: (target: HTMLElement | string, options: Record<string, unknown>) => string
  remove: (widgetId: string) => void
  reset: (widgetId?: string) => void
}

declare global {
  interface Window {
    turnstile?: TurnstileApi
  }
}

const TURNSTILE_SRC =
  "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"
/** widget 起来后多久还没 iframe 就判定「渲染失败」——白名单没配时是静默失败 */
const TURNSTILE_RENDER_TIMEOUT = 5000

let turnstileLoader: Promise<void> | null = null

/** 全局只加载一次 Turnstile 脚本（多实例共享） */
function loadTurnstile(): Promise<void> {
  if (typeof window !== "undefined" && window.turnstile) return Promise.resolve()
  if (turnstileLoader) return turnstileLoader
  turnstileLoader = new Promise<void>((resolve, reject) => {
    const script = document.createElement("script")
    script.src = TURNSTILE_SRC
    script.async = true
    script.defer = true
    script.onload = () => resolve()
    script.onerror = () => {
      turnstileLoader = null
      reject(new Error("人机校验脚本加载失败"))
    }
    document.head.appendChild(script)
    window.setTimeout(() => {
      if (!window.turnstile) {
        turnstileLoader = null
        reject(new Error("人机校验脚本加载超时"))
      }
    }, 15000)
  })
  return turnstileLoader
}

/**
 * 注册页人机校验（BUG-20261210-01）。
 *
 * 云端 `register-policy` 决定用哪种：`turnstile` 渲染 Cloudflare widget，
 * `image` 拉本地图形码。两者都不做「跳过」——云端要求就必须过。
 *
 * 失败不静默：脚本加载失败、白名单没配（widget 不出 iframe）都会显式提示，
 * 否则用户只会看到「注册按钮点了没反应」。
 */
export function RegisterCaptcha({ captcha, onChange, resetKey = 0 }: Props) {
  const enabled = Boolean(captcha?.enabled)
  const provider = (captcha?.provider || "").toLowerCase() as Provider | ""
  const siteKey = (captcha?.site_key || "").trim()

  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  const boxRef = useRef<HTMLDivElement | null>(null)
  const widgetRef = useRef<string | null>(null)
  const [scriptError, setScriptError] = useState("")
  const [loading, setLoading] = useState(false)
  const [image, setImage] = useState("")
  const [captchaId, setCaptchaId] = useState("")
  const [answer, setAnswer] = useState("")
  const [imageError, setImageError] = useState("")

  // ── turnstile ──────────────────────────────────────────────
  useEffect(() => {
    if (!enabled || provider !== "turnstile") return
    if (!siteKey) {
      setScriptError("云端没下发布局密钥（site_key），无法加载人机校验")
      return
    }
    let cancelled = false
    const box = boxRef.current
    setScriptError("")

    loadTurnstile()
      .then(() => {
        if (cancelled || !box || !window.turnstile) return
        if (widgetRef.current && window.turnstile.remove) {
          try {
            window.turnstile.remove(widgetRef.current)
          } catch {
            // 已被 Cloudflare 自己清掉，忽略
          }
          widgetRef.current = null
        }
        box.innerHTML = ""
        widgetRef.current = window.turnstile.render(box, {
          sitekey: siteKey,
          theme: "light",
          callback: (token: string) => onChangeRef.current({ token }),
          "error-callback": () => {
            if (!cancelled) setScriptError("人机校验校验失败，请刷新后重试")
          },
          "expired-callback": () => onChangeRef.current({ token: "" }),
        })
        // 白名单没配时 render 不报错但不出 iframe —— 必须自己兜这个静默失败
        window.setTimeout(() => {
          if (cancelled || !box) return
          if (box.querySelectorAll("iframe").length === 0) {
            setScriptError(
              "人机校验没有渲染出来（当前域名可能未在 Cloudflare 白名单里），请联系管理员或换网络重试",
            )
          }
        }, TURNSTILE_RENDER_TIMEOUT)
      })
      .catch((err: Error) => {
        if (!cancelled) setScriptError(err.message || "人机校验加载失败")
      })

    return () => {
      cancelled = true
      if (widgetRef.current && window.turnstile?.remove) {
        try {
          window.turnstile.remove(widgetRef.current)
        } catch {
          // 卸载时 widget 已经不在，忽略
        }
        widgetRef.current = null
      }
    }
  }, [enabled, provider, siteKey, resetKey])

  // ── image ──────────────────────────────────────────────────
  const fetchImage = useCallback(async () => {
    setLoading(true)
    setImageError("")
    try {
      const res = await authApi.zhixuRegisterCaptcha("register")
      const src = res.image_data_url || res.image || ""
      const id = String(res.captcha_id || "")
      if (!src || !id) {
        setImageError("云端没有返回图形验证码（可能未启用 image 校验）")
        setImage("")
        setCaptchaId("")
        return
      }
      setImage(src)
      setCaptchaId(id)
      setAnswer("")
      onChangeRef.current({ id, answer: "" })
    } catch (err) {
      setImageError(humanizeError(err, { context: "auth" }).message)
      setImage("")
      setCaptchaId("")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!enabled || provider !== "image") return
    void fetchImage()
  }, [enabled, provider, resetKey, fetchImage])

  if (!enabled) return null

  if (provider === "turnstile") {
    return (
      <div className="space-y-1.5">
        <div ref={boxRef} className="min-h-[65px] flex justify-center" />
        {scriptError && (
          <p className="flex items-start gap-1.5 text-[11px] leading-relaxed text-danger">
            <TriangleAlert className="w-3.5 h-3.5 mt-px shrink-0" strokeWidth={2} />
            {scriptError}
          </p>
        )}
      </div>
    )
  }

  if (provider === "image") {
    return (
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void fetchImage()}
            disabled={loading}
            aria-label="刷新图形验证码"
            className={cn(
              "h-11 w-[104px] shrink-0 rounded-xs border border-line-soft bg-canvas overflow-hidden",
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
            name="captcha-answer"
            inputMode="text"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="next"
            value={answer}
            onChange={(e) => {
              const next = e.target.value
              setAnswer(next)
              onChangeRef.current({ id: captchaId, answer: next })
            }}
            placeholder="图中字符（不区分大小写）"
            className={cn(AUTH_INPUT_CLASS, "flex-1 min-w-0")}
          />
        </div>
        <p className="flex items-center gap-1.5 text-[11px] text-ink-tertiary">
          <ShieldCheck className="w-3.5 h-3.5" strokeWidth={2} />
          看不清可以点图换一张
        </p>
        {imageError && (
          <p className="flex items-start gap-1.5 text-[11px] leading-relaxed text-danger">
            <TriangleAlert className="w-3.5 h-3.5 mt-px shrink-0" strokeWidth={2} />
            {imageError}
          </p>
        )}
      </div>
    )
  }

  return (
    <p className="flex items-start gap-1.5 text-[11px] leading-relaxed text-danger">
      <TriangleAlert className="w-3.5 h-3.5 mt-px shrink-0" strokeWidth={2} />
      云端要求人机校验，但下发的类型「{provider || "未知"}」客户端还不支持，请升级客户端
    </p>
  )
}
