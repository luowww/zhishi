import { useEffect, useState } from "react"
import { getCachedPluginNav, refreshPluginNav } from "./pluginNavCache"
import { PLUGINS_CHANGED_EVENT } from "./pluginEvents"

export function usePluginNav(active = true) {
  const [result, setResult] = useState(getCachedPluginNav)

  useEffect(() => {
    if (!active) return
    let mounted = true
    const refresh = () => {
      void refreshPluginNav().then((next) => {
        if (mounted && next) setResult(next)
      })
    }
    refresh()
    window.addEventListener("focus", refresh)
    window.addEventListener(PLUGINS_CHANGED_EVENT, refresh)
    return () => {
      mounted = false
      window.removeEventListener("focus", refresh)
      window.removeEventListener(PLUGINS_CHANGED_EVENT, refresh)
    }
  }, [active])

  return result
}
