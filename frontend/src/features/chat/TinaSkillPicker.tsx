import { Chip } from "@/components/ui/chip"
import type { PluginSkillOption } from "@/lib/api"

export const skillKey = (skill: Pick<PluginSkillOption, "plugin_id" | "name">) => `${skill.plugin_id}::${skill.name}`

export interface TinaSkillPickerProps {
  available: PluginSkillOption[]
  selectedKey?: string
  onSelect: (key: string) => void
  disabled?: boolean
}

export function TinaSkillPicker({ available, selectedKey, onSelect, disabled }: TinaSkillPickerProps) {
  if (!available.length) return null
  return (
    <div role="group" aria-label="技能" className="flex flex-wrap items-center gap-1.5 pt-1">
      <span className="text-caption text-ink-soft">技能</span>
      {available.map((skill) => {
        const key = skillKey(skill)
        const selected = key === selectedKey
        return (
          <Chip key={key} size="sm" variant={selected ? "selected" : "default"}
            className="min-h-11 min-w-11 justify-center shadow-none md:[@media(pointer:fine)]:min-h-7" disabled={disabled}
            aria-pressed={selected}
            title={skill.description} onClick={() => onSelect(key)}>
            {skill.name}
          </Chip>
        )
      })}
    </div>
  )
}
