/**
 * 英语词条查询的前端缓存。
 *
 * 插件只给 `dictUrl`，释义要等用户 hover / 点开时才查——卷面正文一屏几十个词，
 * 每个词都同步请求会把后端和词源打爆。这里做三件事：
 *
 * 1. **进程内缓存**（Map，上限 600 条，超出丢最早写入的）：同一个词只查一次，
 *    卷面里 "the"、"abandon" 这类词会反复出现；
 * 2. **并发合并**：同一个词正在查时，后来的请求直接复用那个 Promise；
 * 3. **查不到也缓存**（空释义），避免鼠标扫过一行就反复重试。
 *
 * 只缓存内存不落盘：释义是「看一眼」的数据，刷新页面重新查一遍比处理
 * localStorage 的容量/过期/跨设备不一致要省事得多。
 */

import { getApiBase } from "@/lib/api"

export type EnglishDictEntry = {
  word: string
  phonetic?: string | null
  meanings?: string[]
}

const MAX_ENTRIES = 600

const cache = new Map<string, EnglishDictEntry>()
const inflight = new Map<string, Promise<EnglishDictEntry>>()

function normalize(word: string): string {
  return (word || "").trim().toLowerCase()
}

/** 只看缓存，不发请求（hover 时先用它做即时回显） */
export function peekDict(word: string): EnglishDictEntry | undefined {
  return cache.get(normalize(word))
}

/** 写缓存（插件直接给了释义时用，连请求都不用发） */
export function rememberDict(entry: EnglishDictEntry): void {
  const key = normalize(entry.word)
  if (!key) return
  cache.set(key, { ...entry, word: key })
  if (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest) cache.delete(oldest)
  }
}

/** 拼出查词地址：插件给了 dictUrl 就用它，否则走英语插件的默认接口 */
export function dictUrlFor(word: string, dictUrl?: string): string {
  const base = getApiBase()
  if (dictUrl) return `${base}${dictUrl}`
  return `${base}/api/v1/plugins/english/dict?word=${encodeURIComponent(word)}`
}

/** 查一个词（带缓存 + 并发合并）。查不到返回空释义，不抛错。 */
export function lookupDict(word: string, dictUrl?: string): Promise<EnglishDictEntry> {
  const key = normalize(word)
  if (!key) return Promise.resolve({ word: "", meanings: [] })

  const cached = cache.get(key)
  if (cached) return Promise.resolve(cached)

  const running = inflight.get(key)
  if (running) return running

  const task = (async (): Promise<EnglishDictEntry> => {
    const empty: EnglishDictEntry = { word: key, meanings: [] }
    try {
      const res = await fetch(dictUrlFor(key, dictUrl), { credentials: "include" })
      if (!res.ok) return empty
      const data = (await res.json()) as EnglishDictEntry | null
      const entry: EnglishDictEntry = {
        word: key,
        phonetic: data?.phonetic ?? undefined,
        meanings: Array.isArray(data?.meanings) ? data.meanings : [],
      }
      rememberDict(entry)
      return entry
    } catch {
      // 查词失败就只显示发音，不打扰用户
      return empty
    } finally {
      inflight.delete(key)
    }
  })()

  inflight.set(key, task)
  return task
}

/** 当前缓存了多少条（排查 / 单测用） */
export function dictCacheSize(): number {
  return cache.size
}
