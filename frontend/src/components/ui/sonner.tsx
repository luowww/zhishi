import { AlertCircle, AlertTriangle, Check, Info } from "lucide-react"
import { useTheme } from "next-themes"
import { Toaster as Sonner, type ToasterProps } from "sonner"

/** 现代双模 Toaster：自动跟随 next-themes 浅/深模式，桌面放右下角避免遮挡顶栏 */
const Toaster = ({ ...props }: ToasterProps) => {
  const { resolvedTheme } = useTheme()

  return (
    <Sonner
      theme={resolvedTheme === "dark" ? "dark" : "light"}
      position="bottom-right"
      className="toaster group"
      gap={10}
      offset={16}
      mobileOffset={{ top: "calc(env(safe-area-inset-top) + 4rem)", right: "0.75rem" }}
      icons={{
        success: <Check className="size-4 text-success shrink-0" strokeWidth={2.4} />,
        error: <AlertCircle className="size-4 text-danger shrink-0" strokeWidth={2.2} />,
        warning: <AlertTriangle className="size-4 text-warning shrink-0" strokeWidth={2.2} />,
        info: <Info className="size-4 text-info shrink-0" strokeWidth={2.2} />,
      }}
      toastOptions={{
        classNames: {
          toast:
            "group toast !bg-surface !text-ink !border !border-line !shadow-float " +
            "!rounded-lg !font-[inherit] !gap-2.5 !px-4 !py-3",
          title: "!text-ink !text-[14px] !font-medium !leading-snug",
          description: "!text-ink-soft !text-caption !leading-relaxed",
          success: "!border-success/35 !bg-surface",
          error: "!border-danger/45 !bg-surface",
          warning: "!border-warning/40 !bg-surface",
          info: "!border-line !bg-surface",
          closeButton:
            "!bg-paper-2 !border-line !text-ink-soft hover:!bg-paper-deep hover:!text-ink",
          actionButton: "!bg-action !text-action-foreground !rounded-xs !font-medium",
          cancelButton: "!bg-paper-2 !text-ink-soft !rounded-xs",
        },
      }}
      {...props}
    />
  )
}

export { Toaster }
