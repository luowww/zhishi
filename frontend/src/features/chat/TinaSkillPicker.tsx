import { Check, Sparkles, X } from "lucide-react"
import type { PluginSkillOption } from "@/lib/api"
import { cn } from "@/lib/utils"

export const skillKey = (skill: Pick<PluginSkillOption, "plugin_id" | "name">) => `${skill.plugin_id}::${skill.name}`

export interface TinaSkillPickerProps {
  available: PluginSkillOption[]
  selectedKey?: string
  onSelect: (key: string) => void
  onClear?: () => void
  disabled?: boolean
}

export function findSelectedSkill(skills?: TinaSkillPickerProps): PluginSkillOption | undefined {
  if (!skills?.selectedKey) return undefined
  return skills.available.find((skill) => skillKey(skill) === skills.selectedKey)
}

export function clearSelectedSkill(skills: TinaSkillPickerProps) {
  if (skills.onClear) skills.onClear()
  else if (skills.selectedKey) skills.onSelect(skills.selectedKey)
}

/** 「+」菜单二级「技能」子菜单列表：首项为默认自主模式，其后为已启用插件技能。 */
export function TinaSkillMenuItems({
  skills,
  disabled,
  onPicked,
}: {
  skills: TinaSkillPickerProps
  disabled?: boolean
  onPicked?: () => void
}) {
  const { available, selectedKey, onSelect } = skills
  if (!available.length) return null
  const isAuto = !selectedKey
  const isDisabled = Boolean(disabled || skills.disabled)

  return (
    <div role="group" aria-label="技能列表" className="space-y-0.5">
      <button
        type="button"
        role="menuitemradio"
        aria-checked={isAuto}
        disabled={isDisabled}
        title="默认模式：由 Tina 根据对话自主决定"
        onClick={() => {
          if (!isAuto) clearSelectedSkill(skills)
          onPicked?.()
        }}
        className={cn(
          "flex min-h-11 w-full items-center gap-2 rounded-sm px-2.5 py-2 text-left transition-colors can-hover:hover:bg-paper-2 focus-ring md:[@media(pointer:fine)]:min-h-9",
          "disabled:pointer-events-none disabled:opacity-45",
          isAuto && "bg-sea-subtle/60",
        )}
      >
        <div className="min-w-0 flex-1">
          <div className={cn("text-small font-medium leading-tight", isAuto ? "text-sea" : "text-ink")}>
            自主模式
          </div>
          <div className="mt-0.5 truncate text-[11px] leading-tight text-ink-disabled">
            Tina 自动判断
          </div>
        </div>
        <Check
          className={cn("h-3.5 w-3.5 shrink-0 text-sea transition-opacity", isAuto ? "opacity-100" : "opacity-0")}
          strokeWidth={2.2}
          aria-hidden
        />
      </button>

      <div role="separator" className="my-1 border-t border-line-light" />

      {available.map((skill) => {
        const key = skillKey(skill)
        const selected = key === selectedKey
        return (
          <button
            key={key}
            type="button"
            role="menuitemradio"
            aria-checked={selected}
            disabled={isDisabled}
            title={skill.description}
            onClick={() => {
              if (!selected) onSelect(key)
              onPicked?.()
            }}
            className={cn(
              "flex min-h-11 w-full items-center gap-2 rounded-sm px-2.5 py-2 text-left transition-colors can-hover:hover:bg-paper-2 focus-ring md:[@media(pointer:fine)]:min-h-9",
              "disabled:pointer-events-none disabled:opacity-45",
              selected && "bg-sea-subtle/60",
            )}
          >
            <span className={cn("min-w-0 flex-1 truncate text-small font-medium", selected ? "text-sea" : "text-ink")}>
              {skill.name}
            </span>
            <Check
              className={cn("h-3.5 w-3.5 shrink-0 text-sea transition-opacity", selected ? "opacity-100" : "opacity-0")}
              strokeWidth={2.2}
              aria-hidden
            />
          </button>
        )
      })}
    </div>
  )
}

/** 输入框内当前已选技能的紧凑标签（未选时不渲染，带 × 一键恢复自主模式）。 */
export function SelectedSkillBadge({
  skill,
  onClear,
  disabled,
  className,
}: {
  skill: PluginSkillOption
  onClear: () => void
  disabled?: boolean
  className?: string
}) {
  return (
    <span
      data-slot="selected-skill-badge"
      title={skill.description ? `${skill.name}：${skill.description}` : skill.name}
      className={cn(
        "inline-flex h-7 max-w-[124px] shrink-0 items-center gap-1 rounded-full border border-sea/25 bg-sea-subtle pl-2.5 pr-1 text-caption font-medium text-sea sm:max-w-[152px]",
        className,
      )}
    >
      <Sparkles className="size-3 shrink-0" aria-hidden strokeWidth={2} />
      <span className="truncate">{skill.name}</span>
      <button
        type="button"
        disabled={disabled}
        onClick={onClear}
        aria-label={`取消技能 ${skill.name}`}
        title="取消当前技能，恢复自主模式"
        className={cn(
          "relative inline-flex size-5 shrink-0 items-center justify-center rounded-full text-sea/80 transition-colors duration-[140ms] ease-out-snappy focus-ring",
          "can-hover:hover:bg-sea/15 can-hover:hover:text-sea disabled:pointer-events-none disabled:opacity-45",
          "before:absolute before:-inset-1.5 before:content-[''] md:[@media(pointer:fine)]:before:inset-0",
        )}
      >
        <X className="size-3" strokeWidth={2.2} aria-hidden />
      </button>
    </span>
  )
}
