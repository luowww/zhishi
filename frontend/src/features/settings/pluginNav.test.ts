/**
 * 插件页面 → 侧栏导航条目的纯函数测试。
 *
 * 这里锁定的是「入口规则」：哪些插件/页面能出现在侧栏、顺序、去重、上限、
 * 图标回退和展示名——UI 渲染测试见 Sidebar.pluginNav.test.tsx。
 */
import { BookOpen, Check, LayoutGrid, Repeat } from "lucide-react"
import { describe, expect, it } from "vitest"

import type { PluginItem, PluginsStatus } from "@/lib/api"

import {
  DEFAULT_PLUGIN_PAGE_ICON,
  PLUGIN_NAV_MAX_ITEMS,
  buildPluginNavEntries,
  pluginPageIcon,
  pluginPageLabel,
  pluginPagePath,
} from "./pluginNav"

/** 构造一个「启用且可加载」的插件，按需覆盖字段 */
function plugin(overrides: Partial<PluginItem> = {}): PluginItem {
  return {
    plugin_id: "demo",
    name: "演示插件",
    enabled: true,
    routes: [],
    tools: [],
    prompt: false,
    ...overrides,
  }
}

function status(builtin: PluginItem[] = [], external: PluginItem[] = []): PluginsStatus {
  return {
    builtin,
    external,
    mcp: { configured: false, connected: false, servers: [] },
    hooks: {},
    errors: [],
  }
}

it("核心能力和隐藏页不占用插件槽位", () => {
  const pages = [{ name: "overview", title: "概览" }]
  const ordinary = Array.from({ length: 5 }, (_, i) => plugin({ plugin_id: "regular" + i, pages }))
  const result = buildPluginNavEntries(status([plugin({ plugin_id: "tcn", pages }),
    plugin({ tier: "core", pages }), plugin({ plugin_id: "hidden", nav_hidden: true, pages })], ordinary))
  expect(result.total).toBe(5)
  expect(result.items.map(i => i.pluginId)).toEqual(ordinary.map(p => p.plugin_id))
})

describe("pluginPageIcon：icon 白名单映射", () => {
  it("已知 icon 名映射到对应图标", () => {
    expect(pluginPageIcon("book")).toBe(BookOpen)
    expect(pluginPageIcon("layout")).toBe(LayoutGrid)
    expect(pluginPageIcon("check")).toBe(Check)
    expect(pluginPageIcon("repeat")).toBe(Repeat)
  })

  it("大小写/空白归一化", () => {
    expect(pluginPageIcon("  BOOK ")).toBe(BookOpen)
  })

  it("未知/空/非字符串 icon 回退默认图标", () => {
    expect(pluginPageIcon("no-such-icon")).toBe(DEFAULT_PLUGIN_PAGE_ICON)
    expect(pluginPageIcon("")).toBe(DEFAULT_PLUGIN_PAGE_ICON)
    expect(pluginPageIcon(null)).toBe(DEFAULT_PLUGIN_PAGE_ICON)
    expect(pluginPageIcon(undefined)).toBe(DEFAULT_PLUGIN_PAGE_ICON)
    expect(pluginPageIcon(42)).toBe(DEFAULT_PLUGIN_PAGE_ICON)
  })
})

describe("pluginPagePath / pluginPageLabel", () => {
  it("路由带 pluginId 与 pageName，且做 URL 编码", () => {
    expect(pluginPagePath("english-wordbook", "wordbook")).toBe(
      "/plugins/english-wordbook/page/wordbook",
    )
    expect(pluginPagePath("demo", "a b")).toBe("/plugins/demo/page/a%20b")
  })

  it("展示名 = 插件名 + 页面 title（不重复拼接）", () => {
    expect(pluginPageLabel("生词本", "单词本")).toBe("生词本 · 单词本")
    expect(pluginPageLabel("生词本", "")).toBe("生词本")
    expect(pluginPageLabel("", "单词本")).toBe("单词本")
    // 页面标题已经包含插件名时不重复
    expect(pluginPageLabel("英语生词本", "英语生词本 · 单词本")).toBe("英语生词本 · 单词本")
    expect(pluginPageLabel("生词本", "生词本")).toBe("生词本")
  })
})

describe("buildPluginNavEntries：过滤", () => {
  it("一个可用页面 = 一个条目（保留页面声明顺序）", () => {
    const { items, total } = buildPluginNavEntries(
      status([
        plugin({
          plugin_id: "english-wordbook",
          name: "英语生词本",
          pages: [
            { name: "wordbook", title: "生词本", icon: "book" },
            { name: "review", title: "背单词", icon: "repeat" },
          ],
        }),
      ]),
    )

    expect(total).toBe(2)
    expect(items.map((item) => item.to)).toEqual([
      "/plugins/english-wordbook/page/wordbook",
      "/plugins/english-wordbook/page/review",
    ])
    expect(items[0]).toMatchObject({
      pluginId: "english-wordbook",
      pluginName: "英语生词本",
      pageName: "wordbook",
      pageTitle: "生词本",
      label: "英语生词本 · 生词本",
      source: "builtin",
    })
    expect(items[0].icon).toBe(BookOpen)
    expect(items[1].icon).toBe(Repeat)
  })

  it("过滤未启用（enabled=false）的插件", () => {
    const { items } = buildPluginNavEntries(
      status([
        plugin({ plugin_id: "off", enabled: false, pages: [{ name: "p", title: "停用页" }] }),
        plugin({ plugin_id: "on", pages: [{ name: "p", title: "启用页" }] }),
      ]),
    )
    expect(items.map((item) => item.pluginId)).toEqual(["on"])
  })

  it("过滤加载失败 / 被依赖阻塞的插件", () => {
    const { items } = buildPluginNavEntries(
      status([
        plugin({
          plugin_id: "failed",
          state: "failed",
          pages: [{ name: "p", title: "失败页" }],
        }),
        plugin({
          plugin_id: "blocked",
          state: "blocked",
          pages: [{ name: "p", title: "阻塞页" }],
        }),
        plugin({ plugin_id: "ready", state: "ready", pages: [{ name: "p", title: "正常页" }] }),
      ]),
    )
    expect(items.map((item) => item.pluginId)).toEqual(["ready"])
  })

  it("过滤没有 pages、页面名非法、插件 id 非法的脏数据（不炸）", () => {
    const { items, total } = buildPluginNavEntries(
      status([
        plugin({ plugin_id: "no-pages", pages: undefined }),
        plugin({
          plugin_id: "bad-page",
          pages: [
            { name: "../escape", title: "非法" },
            { name: "ok", title: "合法" },
          ],
        }),
        plugin({
          plugin_id: "BAD ID",
          pages: [{ name: "p", title: "非法 id" }],
        }),
      ]),
    )
    expect(total).toBe(1)
    expect(items[0].to).toBe("/plugins/bad-page/page/ok")
  })

  it("status 为 null/undefined 时返回空结果", () => {
    expect(buildPluginNavEntries(null)).toEqual({ items: [], total: 0 })
    expect(buildPluginNavEntries(undefined)).toEqual({ items: [], total: 0 })
  })
})

describe("buildPluginNavEntries：排序与去重", () => {
  it("builtin 在前、external 在后；同来源按插件名排序；同插件保持页面顺序", () => {
    const { items } = buildPluginNavEntries(
      status(
        [
          plugin({
            plugin_id: "zeta",
            name: "Zeta",
            pages: [{ name: "z1", title: "Z1" }],
          }),
          plugin({
            plugin_id: "alpha",
            name: "Alpha",
            pages: [
              { name: "a1", title: "A1" },
              { name: "a2", title: "A2" },
            ],
          }),
        ],
        [
          plugin({
            plugin_id: "ext",
            name: "Aardvark",
            pages: [{ name: "e1", title: "E1" }],
          }),
        ],
      ),
    )

    expect(items.map((item) => item.to)).toEqual([
      "/plugins/alpha/page/a1",
      "/plugins/alpha/page/a2",
      "/plugins/zeta/page/z1",
      "/plugins/ext/page/e1",
    ])
  })

  it("同插件重复声明同名页面 / 跨 builtin 与 external 重复 id 时去重", () => {
    const { items, total } = buildPluginNavEntries(
      status(
        [
          plugin({
            plugin_id: "dup",
            pages: [
              { name: "p", title: "页面" },
              { name: "p", title: "页面（重复）" },
            ],
          }),
        ],
        [plugin({ plugin_id: "dup", pages: [{ name: "p", title: "外部重复" }] })],
      ),
    )

    expect(total).toBe(1)
    expect(items).toHaveLength(1)
    expect(items[0].pageTitle).toBe("页面") // 先出现的那条保留
  })

  it("页面 title 缺失时回退 pageName", () => {
    const { items } = buildPluginNavEntries(
      status([plugin({ name: "", pages: [{ name: "wordbook", title: "" }] })]),
    )
    expect(items[0].pluginName).toBe("demo") // 插件名回退 plugin_id
    expect(items[0].pageTitle).toBe("wordbook")
    expect(items[0].label).toBe("demo · wordbook")
  })
})

describe("buildPluginNavEntries：上限", () => {
  const sixPages = status([
    plugin({
      plugin_id: "many",
      name: "多页面插件",
      pages: Array.from({ length: 6 }, (_, i) => ({ name: `p${i + 1}`, title: `页面${i + 1}` })),
    }),
  ])

  it("默认最多 5 个，total 保留截断前总数", () => {
    const { items, total } = buildPluginNavEntries(sixPages)
    expect(PLUGIN_NAV_MAX_ITEMS).toBe(5)
    expect(items).toHaveLength(5)
    expect(total).toBe(6)
    expect(items[4].pageName).toBe("p5")
  })

  it("支持自定义上限（含 0）", () => {
    expect(buildPluginNavEntries(sixPages, 2).items).toHaveLength(2)
    expect(buildPluginNavEntries(sixPages, 2).total).toBe(6)
    expect(buildPluginNavEntries(sixPages, 0).items).toHaveLength(0)
  })
})
