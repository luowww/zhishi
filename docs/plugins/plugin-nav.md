# 插件页面侧栏入口（插件导航）

> 适用：插件作者 / 前端维护者。
> 相关：[plugin-c2-page-api.md](./plugin-c2-page-api.md)（`api.page()` 声明式页面）、
> [plugin-c6-sdk.md](./plugin-c6-sdk.md)（C6 sandbox 页面）。
> 实现：`frontend/src/features/settings/pluginNav.ts`（纯函数）+
> `frontend/src/components/layout/Sidebar.tsx`（渲染 + 刷新）。

插件用 `api.page(name, layout, title=..., icon=..., nav=...)` 声明的页面，会自动出现在左侧导航里；
不需要改前端代码，也不需要前端知道页面长什么样。点条目直接进
`/plugins/<plugin_id>/page/<page_name>`。

`nav` 决定分组：默认 `plugins`（「插件页面」），也可选 `main`（「主要」）或 `learning`（「学习」）。

---

## 1. 数据从哪来

只有一处：**`GET /api/v1/system/plugins`**（前端 `systemApi.getPlugins()`）。

返回体里每个插件（`builtin[]` / `external[]`）都带页面摘要：

```json
{
  "plugin_id": "english",
  "name": "英语",
  "enabled": true,
  "state": "ready",
  "pages": [
    { "name": "listening", "title": "听力", "icon": "headphones", "nav": "learning" },
    { "name": "review", "title": "背单词", "icon": "repeat", "nav": "plugins" }
  ]
}
```

侧栏**只用摘要**，不拉页面组件树（组件树是 `GET /api/v1/plugins-ui/pages/...`，
只在真正打开页面时取）。所以插件多了页面，侧栏请求体也不会变大。

## 2. 哪些页面会出现

生成条目时逐项过滤（`buildPluginNavEntries()`）：

| 条件 | 结果 |
|---|---|
| `enabled === false` | 跳过（明确停用） |
| `state === "failed"` / `state === "blocked"` | 跳过（加载失败 / 依赖缺失被阻塞） |
| `plugin_id` 不是合法 id（`^[a-z0-9_-]{1,64}$`） | 跳过（防御脏数据） |
| 页面 `name` 不符合 `^[a-z][a-z0-9_-]{0,63}$` | 跳过（这种条目点了也只会 404） |
| 一个可用页面 | 一个导航条目（一个插件可以贡献多条） |
| 同插件内重复声明同名页面 | 只保留第一次（后端同名页面本来就是「覆盖」语义） |

> 说明：后端 `status()` 只在插件真正加载成功时才返回 `pages`，前端这些过滤是第二道保险，
> 防止旧版本后端 / 半加载状态把坏入口带进侧栏。

## 3. 分组与位置

- 按页面摘要的 `nav` 分组：`plugins`（默认）→**「插件页面」**，`main` →**「主要」**，
  `learning` →**「学习」**；对应分组没有可用页面时**整个分组不渲染**。
- 「插件页面」分组位置在「学习」之后、**「个人」之前**；`main`/`learning` 页面与原有分组条目
  使用同一套分组顺序和排序规则。
- 侧栏折叠（图标栏）与移动端抽屉复用同一套分组：折叠时按现有规则隐藏文字、用 `title`
  展示名称，不新增移动端专属逻辑。

## 4. 排序规则

稳定、可预期的排序（`buildPluginNavEntries()` 内实现）：

1. **内置插件（builtin）在前，外部插件（external）在后**；
2. 同来源内按**插件展示名**排序（`localeCompare(..., "zh-CN")`），再按 `plugin_id`；
3. **同一个插件内保持 `plugin.pages` 的声明顺序**（也就是插件作者 `api.page()` 的调用顺序）。

排序只在数据生成时做一次；侧栏刷新后顺序不会因为请求返回时机而抖动。

## 5. 数量上限与「更多」

- 侧栏最多显示 **5 个**插件页面条目（`PLUGIN_NAV_MAX_ITEMS`）。
- 超出 5 个时，分组末尾追加一条 **「更多」**，点击进入 `/plugins`（插件列表页）。
  该条目是普通 `NavLink` 且 `end`，在插件页面里不会和具体页面条目一起高亮。
- 恰好 5 个及以下时不显示「更多」。

## 6. 展示名与图标

- **展示名**：`插件名 · 页面 title`；两者相同 / 标题已包含插件名时只显示一次；
  `title` 缺失回退页面 `name`，插件名缺失回退 `plugin_id`。
- **图标**：`icon` 字符串走白名单映射（lucide）：

  | icon | 图标 | icon | 图标 |
  |---|---|---|---|
  | `book` / `wordbook` / `english` | BookOpen | `layout` | LayoutGrid |
  | `check` | Check | `repeat` | Repeat |
  | `list` | List | `table` | Table2 |
  | `chart` / `stats` | BarChart3 | `file` | FileText |
  | `note` / `notes` | NotebookPen | `calendar` | Calendar |
  | `play` | Play | `search` | Search |
  | `globe` | Globe | `star` | Star |
  | `home` | Home | `settings` | Settings |
  | `chat` | MessageSquare | `puzzle` | Puzzle |
  | `zap` | Zap | `headphones` / `audio` / `listening` | Headphones |
  | `gamepad` / `game` | Gamepad2 | 其它/未知/空 | **Puzzle（默认）** |

## 7. 路由与高亮

- 条目路由：`/plugins/{encodeURIComponent(pluginId)}/page/{encodeURIComponent(pageName)}`
  （与插件详情页「打开页面」按钮、`routes/index.tsx` 里的 C2 路由一致）。
  注意：`pluginId` / `pageName` 能进到这个函数之前已经过白名单（`isSafePluginId` 与
  `PAGE_NAME_RE`），`encodeURIComponent` 只负责 URL 编码（`..` 本身不会被编码，穿越靠白名单拦截）。
- 当前路由高亮由 `NavLink` 负责；当处于某个**已出现在侧栏**的插件页面时，「个人 → 插件」
  一级入口会自动让位（临时 `end`），避免两行同时高亮。

## 8. 刷新时机与缓存

没有引入全局状态库，也没有新增后端事件流。`GET /api/v1/system/plugins` 的拉取由
`frontend/src/features/settings/pluginNavCache.ts` 的**模块级缓存**统一负责，
语义是 stale-while-revalidate（先显示缓存，后台再刷新）：

1. **首次挂载**：缓存为空 → 后台拉一次，成功后更新缓存与侧栏；
2. **切页重挂载**：每个页面各自渲染 `AppShell`，`Sidebar` 会卸载再挂载；新实例
   **首帧直接读缓存**（不会先消失再出现），随后后台再刷新一次拿最新状态；
   这同时消掉了「每切一页多打一次 `/system/plugins`」；
3. **`window focus`**：兜底刷新（在别的标签页/别的设备改了插件、或浏览器恢复焦点）；
4. **`zhishi:plugins-changed` 自定义事件**：插件设置页 / 插件市场页在**启停、安装、
   卸载、重载**成功后调用 `notifyPluginsChanged()` 派发；侧栏监听后立即刷新，
   同一标签页里操作完插件不必等 focus。

实现细节：

- **请求去重**：同一时刻只允许一个在途请求，并发挂载/连续触发共享同一个 Promise；
- **竞态**：单飞保证同一时刻没有两个不同请求，晚到的刷新不会把新结果覆盖成旧数据；
- **失败静默**：保留上一次成功的缓存条目（跨挂载也成立），侧栏入口是增强项，
  不能因此报错/白屏；
- **缓存生命周期**：模块变量，只在本标签页的页面会话内有效（刷新页面 / 关标签即清空），
  不跨设备共享；
- 事件名与派发函数只有一处定义：`frontend/src/features/settings/pluginEvents.ts`
  （`PLUGINS_CHANGED_EVENT` / `notifyPluginsChanged()`），设置页与市场页是派发方，
  `Sidebar` 是订阅方。

> 未实现（有意的取舍）：插件状态的 SSE/WebSocket 推送。同页操作已经由事件覆盖，
> 跨标签页/跨设备仍靠 `window focus` 兜底刷新。

## 9. 测试

- 纯函数：`frontend/src/features/settings/pluginNav.test.ts`
  （过滤未启用/失败、一个页面一条、排序、去重、上限 5、未知 icon 回退、展示名）。
- 侧栏渲染：`frontend/src/components/layout/Sidebar.pluginNav.test.tsx`
  （有/无页面、5+「更多」、恰好 5 不显示更多、当前路由高亮、折叠窄屏、focus 刷新、
  缓存命中（重挂载首帧不闪）、在途请求去重、插件变更事件刷新、卸载后条目消失、
  接口失败降级）。
- 事件派发：`frontend/src/features/settings/PluginsPage.pluginEvents.test.tsx`
  （启停 / 卸载 / 重载成功后派发）、`PluginMarketPage.pluginEvents.test.tsx`
  （市场安装 / 本地 zip 安装成功后派发）。
- 命令（在 `frontend/` 下）：`npx tsc -b`、`npx vitest run`。
