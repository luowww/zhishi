/**
 * 插件状态变更事件（前端本地事件总线，不依赖全局状态库）。
 *
 * 触发方：插件设置页 / 插件市场页在**启停、安装、卸载、重载**成功后调用
 * ``notifyPluginsChanged()``——后端状态已经落定，侧栏等订阅方可以安全地重新拉取。
 * 订阅方：``Sidebar`` 监听该事件后立即刷新「插件页面」入口；
 * ``window focus`` 只是兜底（例如在别的标签页/别的设备改了插件）。
 *
 * 为什么用 DOM 事件：侧栏和设置页是两棵互不相邻的组件树（每个页面各自渲染
 * AppShell），没有现成的 React 上下文可共享；``window`` 事件是零依赖、可测试、
 * 不引入全局状态库的最小方案。
 */

/** 事件名（唯一来源，避免两侧字符串写错） */
export const PLUGINS_CHANGED_EVENT = "zhishi:plugins-changed"

/** 广播「插件状态变了」。重复调用无副作用（订阅方自行去重/单飞）。 */
export function notifyPluginsChanged(): void {
  if (typeof window === "undefined") return
  window.dispatchEvent(new Event(PLUGINS_CHANGED_EVENT))
}
