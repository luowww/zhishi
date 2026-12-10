import { useEffect, useState } from "react"
import { AlertCircle, Eye, EyeOff } from "lucide-react"
import { cn } from "@/lib/utils"
import { AUTH_INPUT_CLASS } from "@/components/layout/AuthScaffold"

/**
 * 全角字符检测。
 *
 * 中文输入法下 Shift+数字、Shift+空格 会打出全角标点（`！` U+FF01、`　` U+3000），
 * 它们在字节层与半角的 `!` / 空格**完全不同**，bcrypt 校验必然失败。
 * 密码框显示成圆点，用户看不出来，于是出现「密码没错就是登不上」。
 *
 * 这里不改写用户输入（规范化密码有安全争议：会让两个不同密码映射成同一个），
 * 只做**可见提示**，让用户自己切输入法。
 */
const FULL_WIDTH_RE = /[\uFF01-\uFF5E\u3000]/

export function hasFullWidthChars(value: string): boolean {
  return FULL_WIDTH_RE.test(value)
}

type PasswordFieldProps = {
  value: string
  onChange: (value: string) => void
  placeholder?: string
  name?: string
  autoComplete?: "current-password" | "new-password"
  enterKeyHint?: "next" | "go" | "done"
  disabled?: boolean
}

export function PasswordField({
  value,
  onChange,
  placeholder = "密码",
  name = "password",
  autoComplete = "current-password",
  enterKeyHint = "go",
  disabled,
}: PasswordFieldProps) {
  const [visible, setVisible] = useState(false)
  const fullWidth = hasFullWidthChars(value)

  // 一旦打出全角符号就自动转明文：圆点看不出 `！` 和 `!` 的区别，
  // 让用户亲眼看见那个字符长什么样，比任何文字提示都直接。
  useEffect(() => {
    if (fullWidth) setVisible(true)
  }, [fullWidth])

  return (
    <div className="space-y-1.5">
      <div className="relative">
        <input
          type={visible ? "text" : "password"}
          name={name}
          autoComplete={autoComplete}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint={enterKeyHint}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          disabled={disabled}
          className={cn(AUTH_INPUT_CLASS, "pr-11")}
        />
        <button
          type="button"
          onClick={() => setVisible((v) => !v)}
          aria-label={visible ? "隐藏密码" : "显示密码"}
          aria-pressed={visible}
          tabIndex={-1}
          className="absolute right-1.5 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-md text-ink-tertiary transition-colors can-hover:hover:bg-surface-soft can-hover:hover:text-ink-primary"
        >
          {visible ? <EyeOff className="h-4 w-4" strokeWidth={2} /> : <Eye className="h-4 w-4" strokeWidth={2} />}
        </button>
      </div>
      {fullWidth && (
        <p role="alert" className="flex items-start gap-1.5 px-1 text-caption leading-relaxed text-warning">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" strokeWidth={2} />
          <span>
            检测到全角符号（如 <code className="rounded bg-surface-soft px-1">！</code>）。它与半角字符不通用，
            请切换到英文输入法后重新输入。
          </span>
        </p>
      )}
    </div>
  )
}
