import { useCallback, useEffect, useRef, useState } from "react"
import { pluginUiApi, type PluginSkillOption } from "@/lib/api"
import { PLUGINS_CHANGED_EVENT } from "@/features/settings/pluginEvents"
import { skillKey } from "./TinaSkillPicker"

const storageKey = "zhishi_chat_skill_selection"
type Selections = Record<string, string>

function readSelections(): Selections | null {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "{}")
    return saved && typeof saved === "object" && !Array.isArray(saved)
      ? Object.fromEntries(Object.entries(saved).filter(([id, value]) => id !== "__new__" && typeof value === "string"))
      : {}
  } catch {
    return null
  }
}

export function useTinaSkills(sessionId: string | null) {
  const [available, setAvailable] = useState<PluginSkillOption[]>([])
  const [draft, setDraft] = useState<string>()
  const [selections, setSelections] = useState(() => readSelections() ?? {})
  const selectionsRef = useRef(selections)
  const update = useCallback((mutate: (next: Selections) => void) => {
    const next = { ...(readSelections() ?? selectionsRef.current) }
    mutate(next)
    selectionsRef.current = next
    setSelections(next)
    try {
      localStorage.setItem(storageKey, JSON.stringify(next))
    } catch { /* Keep the choice in memory when storage is unavailable. */ }
  }, [])

  const request = useRef(0)
  const reload = useCallback(async () => {
    const current = ++request.current
    try {
      const response = await pluginUiApi.listSkills()
      if (current !== request.current) return
      const skills = response.skills
      const keys = new Set(skills.map(skillKey))
      setAvailable(skills)
      setDraft((key) => key && keys.has(key) ? key : undefined)
      update((next) => {
        for (const [id, key] of Object.entries(next)) {
          if (!keys.has(key)) delete next[id]
        }
      })
    } catch { /* Keep the last successful list. Focus or plugin changes refresh it. */ }
  }, [update])

  useEffect(() => {
    void reload()
    window.addEventListener("focus", reload)
    window.addEventListener(PLUGINS_CHANGED_EVENT, reload)
    return () => {
      request.current++
      window.removeEventListener("focus", reload)
      window.removeEventListener(PLUGINS_CHANGED_EVENT, reload)
    }
  }, [reload])

  const selected = available.find((skill) => skillKey(skill) === (sessionId ? selections[sessionId] : draft))
  const clearDraft = useCallback(() => setDraft(undefined), [])
  const bindDraft = useCallback((id: string, sentSkill?: Pick<PluginSkillOption, "plugin_id" | "name">) => {
    setDraft(undefined)
    if (sentSkill) update((next) => { next[id] = skillKey(sentSkill) })
  }, [update])
  const recoverSkill = useCallback((error: unknown, id: string | null) => {
    const code = (error as { code?: string } | null)?.code
    if (code !== "PLUGIN_SKILL_DENIED" && code !== "PLUGIN_SKILL_INVALID") return
    if (id) update((next) => { delete next[id] })
    else setDraft(undefined)
    void reload()
    return { message: "所选技能已失效，已取消选择，请重新发送。", action: undefined }
  }, [reload, update])

  const clearSelected = useCallback(() => {
    if (!sessionId) setDraft(undefined)
    else update((next) => { delete next[sessionId] })
  }, [sessionId, update])

  return {
    picker: {
      available,
      selectedKey: selected ? skillKey(selected) : undefined,
      onSelect: (key: string) => {
        if (!sessionId) setDraft((previous) => previous === key ? undefined : key)
        else update((next) => {
          if (next[sessionId] === key) delete next[sessionId]
          else next[sessionId] = key
        })
      },
      onClear: clearSelected,
    },
    selection: selected && { plugin_id: selected.plugin_id, name: selected.name },
    clearDraft,
    bindDraft,
    recoverSkill,
  }
}
