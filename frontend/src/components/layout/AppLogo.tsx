import { BRAND_CONFIG } from "@/lib/brand"
import { cn } from "@/lib/utils"

const logoSrc = `${import.meta.env.BASE_URL}logo.png?v=3`

const sizeMap = {
  sm: "w-7 h-7",
  md: "w-9 h-9",
  lg: "w-12 h-12",
} as const

interface AppLogoProps {
  size?: keyof typeof sizeMap
  className?: string
}

export function AppLogo({ size = "md", className }: AppLogoProps) {
  return (
    <img
      src={logoSrc}
      alt={BRAND_CONFIG.name}
      className={cn(sizeMap[size], "object-cover rounded-[5px] shrink-0 ring-1 ring-line-light", className)}
    />
  )
}
