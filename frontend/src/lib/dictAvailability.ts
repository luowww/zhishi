/**
 * 词典能力是否可用（由内置 `english` 插件提供 `/dict`）。
 *
 * 词条浮窗（EnglishText / DictHover）是宿主组件，但释义来自 english 插件。
 * 插件被停用/卸载后接口会 404，宿主不应该继续挂 hover 交互。这里缓存一次插件
 * 状态，并在「插件变更」事件后失效重查。
 */

import { useEffect, useState } from "react"
import { systemApi } from "@/lib/api"
import { PLUGINS_CHANGED_EVENT } from "@/features/settings/pluginEvents"

const ENGLISH_PLUGIN_ID = "english"

let cached: boolean | null = null
let inflight: Promise<boolean> | null = null

function compute(st: Awaited<ReturnType<typeof systemApi.getPlugins>>): boolean {
  const all = [...(st.builtin ?? []), ...(st.external ?? [])]
  const english = all.find((p) => p.plugin_id === ENGLISH_PLUGIN_ID)
  if (!english) return false
  if (english.enabled === false) return false
  // 状态机：ready 才代表注册完成、/dict 已挂上；其它状态按不可用处理
  return english.state === undefined || english.state === "ready"
}

function load(): Promise<boolean> {
  if (cached !== null) return Promise.resolve(cached)
  if (inflight) return inflight
  inflight = systemApi
    .getPlugins()
    .then((st) => {
      cached = compute(st)
      return cached
    })
    .catch(() => {
      cached = false
      return false
    })
    .finally(() => {
      inflight = null
    })
  return inflight
}

/** 插件启停/安装后调用：让下一次查询重新拉状态 */
export function invalidateDictAvailability(): void {
  cached = null
  inflight = null
}

/**
 * 词条浮窗是否应该启用。
 *
 * 初始值取缓存（没有缓存先给 false，首次拿到状态后再开）；插件变更事件会触发重查。
 * 测试环境（无网络 mock）会因请求失败而保持 false —— 刚好让组件退化成纯文本。
 */
export function useEnglishDictAvailable(): boolean {
  const [available, setAvailable] = useState<boolean>(cached ?? false)

  useEffect(() => {
    let cancelled = false
    void load().then((value) => {
      if (!cancelled) setAvailable(value)
    })
    const onChange = () => {
      invalidateDictAvailability()
      void load().then((value) => {
        if (!cancelled) setAvailable(value)
      })
    }
    window.addEventListener(PLUGINS_CHANGED_EVENT, onChange)
    return () => {
      cancelled = true
      window.removeEventListener(PLUGINS_CHANGED_EVENT, onChange)
    }
  }, [])

  return available
}
