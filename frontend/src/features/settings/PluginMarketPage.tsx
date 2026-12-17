import { useCallback, useEffect, useRef, useState } from "react"
import { ArrowLeft, Download, Loader2, PackagePlus, RefreshCw, Upload } from "lucide-react"
import { useNavigate } from "react-router-dom"

import { AppShell } from "@/components/layout/AppShell"
import { PageHeader } from "@/components/blocks/PageHeader"
import { SearchInput } from "@/components/ui/search-input"
import { Button } from "@/components/ui/button"
import { systemApi, type MarketPlugin, type PluginItem } from "@/lib/api"
import { lifecycleHint } from "@/lib/pluginLifecycle"
import { isCorePlugin } from "./pluginNav"
import { notifyPluginsChanged } from "@/features/settings/pluginEvents"
import { toast } from "sonner"

/** 插件市场：检索远程仓库、一键安装、从本地 zip 安装。 */
export function PluginMarketPage() {
  const navigate = useNavigate()
  const [query, setQuery] = useState("")
  const [items, setItems] = useState<MarketPlugin[]>([])
  const [installed, setInstalled] = useState<PluginItem[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [installing, setInstalling] = useState<string | null>(null)
  const [uploading, setUploading] = useState(false)
  const fileRef = useRef<HTMLInputElement | null>(null)

  const loadInstalled = useCallback(async () => {
    try {
      const status = await systemApi.getPlugins()
      setInstalled([...(status.builtin || []), ...(status.external || [])])
    } catch {
      setInstalled([])
    }
  }, [])

  const loadMarket = useCallback(async (keyword?: string) => {
    setLoading(true)
    setError(null)
    try {
      const res = await systemApi.getMarketPlugins(keyword)
      setItems((res.plugins || []).filter((item) => !isCorePlugin(item) && !item.hide_from_market))
      if (!res.configured) setError(res.error || "插件市场未配置")
    } catch (err) {
      setItems([])
      setError(err instanceof Error ? err.message : "插件市场加载失败")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadInstalled()
    void loadMarket()
  }, [loadInstalled, loadMarket])

  const install = async (pluginId: string, version?: string) => {
    setInstalling(pluginId)
    try {
      const res = await systemApi.installFromMarket(pluginId, version)
      // 安装成功（即使加载失败也已落盘）→ 通知侧栏刷新入口
      notifyPluginsChanged()
      if (res.state && res.state !== "ready") {
        toast.error(`已安装但未加载：${res.state_reason || res.state}`)
      } else {
        const base = `已安装 ${pluginId}${res.version ? ` v${res.version}` : ""}`
        const text = base + lifecycleHint(res.lifecycle)
        if (lifecycleHint(res.lifecycle)) toast.warning(text)
        else toast.success(text)
      }
      void loadInstalled()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "安装失败")
    } finally {
      setInstalling(null)
    }
  }

  const uploadLocal = async (file: File) => {
    setUploading(true)
    try {
      const res = await systemApi.installPlugin(file)
      // 本地 zip 安装成功（即使加载失败也已落盘）→ 通知侧栏刷新入口
      notifyPluginsChanged()
      const base = `已安装 ${res.install?.plugin_id || ""}`
      const text = base + lifecycleHint(res.lifecycle)
      if (lifecycleHint(res.lifecycle)) toast.warning(text)
      else toast.success(text)
      void loadInstalled()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "安装失败")
    } finally {
      setUploading(false)
    }
  }

  const installedVersion = (pluginId: string): string | undefined =>
    installed.find((p) => p.plugin_id === pluginId)?.version

  return (
    <AppShell maxWidth={1120}>
      <PageHeader title="插件市场" subtitle="给竹渐添置词典、发音和顺手的练习工具" />

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Button variant="ghost" size="sm" onClick={() => navigate("/plugins")}>
          <ArrowLeft className="mr-1 h-3.5 w-3.5" strokeWidth={2} />
          返回插件
        </Button>
        <div className="w-full md:mr-auto md:w-auto">
          <SearchInput
            placeholder="搜索插件"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void loadMarket(query.trim())
            }}
          />
        </div>
        <Button variant="ghost" size="sm" onClick={() => void loadMarket(query.trim())} disabled={loading}>
          <RefreshCw className={loading ? "mr-1 h-3.5 w-3.5 animate-spin" : "mr-1 h-3.5 w-3.5"} strokeWidth={2} />
          刷新
        </Button>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => fileRef.current?.click()}
          disabled={uploading}
        >
          {uploading ? (
            <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" strokeWidth={2} />
          ) : (
            <Upload className="mr-1 h-3.5 w-3.5" strokeWidth={2} />
          )}
          从本地安装
        </Button>
        <input
          ref={fileRef}
          type="file"
          accept=".zip,application/zip"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0]
            e.target.value = ""
            if (file) void uploadLocal(file)
          }}
        />
      </div>

      <section className="rounded-lg border border-line-light bg-paper p-3">
        {loading ? (
          <p className="px-1 py-6 text-small text-ink-tertiary">正在连市场…</p>
        ) : error ? (
          <p className="px-1 py-6 text-small text-danger">{error}</p>
        ) : items.length === 0 ? (
          <p className="px-1 py-6 text-small text-ink-disabled">
            {query.trim() ? "没有匹配的插件" : "市场里还没有上架插件"}
          </p>
        ) : (
          <ul className="space-y-2">
            {items.map((item) => {
              const current = installedVersion(item.plugin_id)
              const sameVersion = Boolean(current && item.latest_version && current === item.latest_version)
              return (
                <li
                  key={item.plugin_id}
                  className="flex items-start justify-between gap-4 rounded-md border border-line-light px-3 py-2.5"
                >
                  <div className="min-w-0">
                    <p className="text-small font-medium text-ink-primary">
                      {item.name || item.plugin_id}
                      {item.latest_version ? (
                        <span className="ml-1.5 text-caption font-normal text-ink-tertiary">
                          v{item.latest_version}
                        </span>
                      ) : null}
                      {current ? (
                        <span className="ml-2 text-caption font-normal text-ink-disabled">
                          已安装 {current}
                        </span>
                      ) : null}
                    </p>
                    <p className="mt-0.5 text-caption text-ink-tertiary">
                      {item.summary || item.plugin_id}
                    </p>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={installing === item.plugin_id || sameVersion}
                    onClick={() => void install(item.plugin_id, item.latest_version || undefined)}
                  >
                    {installing === item.plugin_id ? (
                      <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" strokeWidth={2} />
                    ) : (
                      <Download className="mr-1 h-3.5 w-3.5" strokeWidth={2} />
                    )}
                    {installing === item.plugin_id
                      ? "安装中…"
                      : sameVersion
                        ? "已安装"
                        : current
                          ? "更新"
                          : "安装"}
                  </Button>
                </li>
              )
            })}
          </ul>
        )}
      </section>

      <p className="mt-3 flex items-center gap-1 text-caption text-ink-disabled">
        <PackagePlus className="h-3.5 w-3.5" strokeWidth={2} />
        市场里的插件都经过审核；安装后会进入「插件」页，可随时停用或卸载。
      </p>
    </AppShell>
  )
}
