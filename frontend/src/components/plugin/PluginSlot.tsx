import { useEffect, useState } from "react"
import { Link } from "react-router-dom"
import { Puzzle } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { pluginUiApi, type PluginSlotGroup } from "@/lib/api"
import { cn } from "@/lib/utils"

import { safeLinkKind } from "./safeHref"

/**
 * 宿主扩展槽：主程序在自己页面的固定位置挂这个组件，插件用
 * ``api.extensions(slot, items)`` 往里塞数据。
 *
 * 槽位名必须和 ``backend/src/plugins/extensions.py`` 的 ``HOST_SLOTS`` 一致；
 * 目前只有题目详情页底部的 ``quiz.question.detail``。
 *
 * - 没有插件注册 → 不渲染任何东西（不占位、不留空标题）
 * - 插件停用/卸载 → 数据消失，组件自动变空
 * - 数据当外部输入处理：字段缺失/类型不对就跳过，不连累宿主页面
 */
export function PluginSlot({ slot, className }: { slot: string; className?: string }) {
  const [groups, setGroups] = useState<PluginSlotGroup[]>([])

  useEffect(() => {
    let cancelled = false
    pluginUiApi
      .getSlot(slot)
      .then((res) => {
        if (!cancelled) setGroups(Array.isArray(res.items) ? res.items : [])
      })
      .catch(() => {
        // 插件扩展块失败只影响这一块：安静地不显示
        if (!cancelled) setGroups([])
      })
    return () => {
      cancelled = true
    }
  }, [slot])

  if (groups.length === 0) return null

  return (
    <section className={cn("space-y-3", className)} aria-label="插件扩展">
      <h2 className="text-card-title font-semibold text-ink">插件扩展</h2>
      {groups.map((group) => (
        <div
          key={group.plugin_id}
          className="rounded-xl border border-line-soft bg-paper p-4 space-y-2"
        >
          <div className="flex items-center gap-2">
            <Puzzle className="h-3.5 w-3.5 text-ink-tertiary" strokeWidth={2} />
            <Badge variant="neutral" size="sm">
              {group.plugin_name || group.plugin_id}
            </Badge>
          </div>
          <div className="space-y-2">
            {(group.items || []).map((item, i) => (
              <div key={item.id || `${group.plugin_id}-${i}`} className="space-y-1">
                {item.title ? (
                  <p className="text-small font-medium text-ink-primary">{item.title}</p>
                ) : null}
                {item.text ? (
                  <p className="whitespace-pre-wrap break-words text-small leading-6 text-ink-soft">
                    {item.text}
                  </p>
                ) : null}
                {item.links && item.links.length > 0 ? (
                  <div className="flex flex-wrap gap-2 pt-0.5">
                    {item.links.map((link, j) => {
                      const kind = safeLinkKind(link.href)
                      if (kind === "internal") {
                        return (
                          <Link
                            key={j}
                            to={link.href}
                            className="text-caption font-medium text-sea hover:underline"
                          >
                            {link.label}
                          </Link>
                        )
                      }
                      if (kind === "external") {
                        return (
                          <a
                            key={j}
                            href={link.href}
                            target="_blank"
                            rel="noreferrer"
                            className="text-caption font-medium text-sea hover:underline"
                          >
                            {link.label}
                          </a>
                        )
                      }
                      // 非法协议（javascript:/data:/反斜杠…）：降级纯文本，不给可点击
                      return (
                        <span key={j} className="text-caption text-ink-soft">
                          {link.label}
                        </span>
                      )
                    })}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      ))}
    </section>
  )
}
