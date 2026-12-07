import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"

import { request } from "@/lib/api"
import {
  PluginLayoutRenderer,
  type PluginHostAction,
  type PluginLayout,
} from "./PluginLayoutRenderer"

vi.mock("@/lib/api", () => ({ request: vi.fn(), getApiBase: () => "" }))

// jsdom 不实现媒体播放；player 卸载时会 pause()，这里替到文件结束（auto cleanup
// 发生在 afterEach，若先 restore 再卸载会刷 not-implemented 噪音）
beforeAll(() => {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve())
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {})
})

afterAll(() => {
  vi.restoreAllMocks()
})

function renderLayout(layout: unknown, props: Record<string, unknown> = {}) {
  return render(
    <MemoryRouter>
      <PluginLayoutRenderer layout={layout as PluginLayout} {...props} />
    </MemoryRouter>,
  )
}

afterEach(() => {
  vi.mocked(request).mockReset()
})

describe("PluginLayoutRenderer", () => {
  it("按组件树渲染 heading / text / card / list / divider / link", () => {
    const layout: PluginLayout = {
      type: "grid",
      columns: 1,
      children: [
        { type: "heading", text: "页面标题", level: 2 },
        { type: "heading", text: "小节", level: 3 },
        { type: "text", text: "一段说明文字" },
        {
          type: "card",
          title: "卡片标题",
          text: "卡片说明",
          children: [{ type: "list", items: ["第一条", "第二条"], ordered: true }],
        },
        { type: "divider" },
        { type: "link", label: "去题库", href: "/quiz" },
        { type: "link", label: "外链", href: "https://example.com/x" },
      ],
    }

    const { container } = renderLayout(layout)

    expect(screen.getByRole("heading", { level: 2, name: "页面标题" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 3, name: "小节" })).toBeInTheDocument()
    expect(screen.getByText("一段说明文字")).toBeInTheDocument()
    expect(screen.getByText("卡片标题")).toBeInTheDocument()
    expect(screen.getByText("卡片说明")).toBeInTheDocument()
    const list = screen.getByRole("list")
    expect(list.tagName).toBe("OL")
    expect(screen.getByText("第一条")).toBeInTheDocument()
    expect(container.querySelector("hr")).not.toBeNull()
    // 站内链接走 router（href="/quiz"），外链开新窗口
    expect(screen.getByRole("link", { name: "去题库" })).toHaveAttribute("href", "/quiz")
    const external = screen.getByRole("link", { name: "外链" })
    expect(external).toHaveAttribute("href", "https://example.com/x")
    expect(external).toHaveAttribute("target", "_blank")
  })

  it("按钮点击调用插件接口并展示返回 JSON", async () => {
    vi.mocked(request).mockResolvedValue({ ok: true, message: "hello" })
    const user = userEvent.setup()

    renderLayout({
      type: "button",
      label: "刷新",
      action: { type: "route", path: "/api/v1/plugins/demo/stats", method: "POST" },
    })

    await user.click(screen.getByRole("button", { name: "刷新" }))

    await waitFor(() => {
      expect(vi.mocked(request)).toHaveBeenCalledWith("POST", "/api/v1/plugins/demo/stats")
    })
    expect(await screen.findByText(/hello/)).toBeInTheDocument()
  })

  it("未知组件类型 / 脏数据被跳过，不白屏也不抛错", () => {
    const layout = [
      { type: "iframe", src: "https://evil.example.com" },
      { type: "heading" },
      null,
      "not-a-node",
      { type: "text", text: "能渲染的部分" },
    ] as unknown as PluginLayout

    const { container } = renderLayout(layout)
    expect(screen.getByText("能渲染的部分")).toBeInTheDocument()
    expect(container.querySelector("iframe")).toBeNull()
  })

  it("空 layout 渲染为空", () => {
    const { container } = renderLayout(null)
    expect(container.firstChild).toBeNull()
  })

  it("危险链接不渲染成可点击（反斜杠 / javascript:，P2-3）", () => {
    renderLayout([
      { type: "link", label: "钓鱼", href: "/\\evil.com" },
      { type: "link", label: "脚本", href: "javascript:alert(1)" },
      { type: "link", label: "数据", href: "data:text/html,x" },
      { type: "link", label: "正常", href: "/quiz" },
    ])
    expect(screen.queryByRole("link", { name: "钓鱼" })).toBeNull()
    expect(screen.queryByRole("link", { name: "脚本" })).toBeNull()
    expect(screen.queryByRole("link", { name: "数据" })).toBeNull()
    expect(screen.getByRole("link", { name: "正常" })).toHaveAttribute("href", "/quiz")
  })

  it("host 组件交给 renderHost 渲染，host 按钮动作回调", async () => {
    const user = userEvent.setup()
    const onHostAction = vi.fn()
    const renderHost = vi.fn((component: string, props: Record<string, unknown>) => (
      <div data-testid="host-panel">
        {component}:{String(props.context && (props.context as Record<string, unknown>).word)}
      </div>
    ))

    renderLayout(
      {
        type: "split",
        ratio: 0.4,
        left: {
          type: "host",
          component: "tina.chat",
          props: { compact: true, context: { word: "apple" } },
        },
        right: {
          type: "grid",
          columns: 1,
          children: [
            { type: "text", text: "右栏插件内容" },
            {
              type: "button",
              label: "让 Tina 看这个词",
              action: {
                type: "host",
                component: "tina.chat",
                method: "send",
                args: { text: "看看 apple", context: { word: "apple" } },
              },
            },
          ],
        },
      },
      { renderHost, onHostAction },
    )

    // 左栏宿主组件被渲染，props 原样传给宿主
    expect(screen.getByTestId("host-panel")).toHaveTextContent("tina.chat:apple")
    expect(renderHost).toHaveBeenCalledWith("tina.chat", {
      compact: true,
      context: { word: "apple" },
    })
    expect(screen.getByText("右栏插件内容")).toBeInTheDocument()

    // 右栏按钮把 host 动作交给页面宿主
    await user.click(screen.getByRole("button", { name: "让 Tina 看这个词" }))
    const expected: PluginHostAction = {
      type: "host",
      component: "tina.chat",
      method: "send",
      args: { text: "看看 apple", context: { word: "apple" } },
    }
    expect(onHostAction).toHaveBeenCalledWith(expected)
  })

  it("没有 renderHost 时 host 节点不渲染，页面其它部分照常", () => {
    renderLayout({
      type: "grid",
      columns: 1,
      children: [
        { type: "host", component: "tina.chat" },
        { type: "text", text: "没有宿主也能看" },
      ],
    })
    expect(screen.queryByTestId("host-panel")).toBeNull()
    expect(screen.getByText("没有宿主也能看")).toBeInTheDocument()
  })
})

// ---- C2 动态数据绑定（list / stat）----

const DYNAMIC_STAT = {
  type: "stat",
  source: { route: "/stats", method: "GET" },
  value_path: "total",
  label: "总词数",
}

const DYNAMIC_LIST = {
  type: "list",
  source: { route: "/words", method: "GET", items_path: "words" },
  empty: "还没有词",
  item: { title: "word", subtitle: "meaning", badge: "phonetic" },
}

describe("PluginLayoutRenderer 动态数据", () => {
  const options = () => expect.objectContaining({ signal: expect.anything() })

  it("成功渲染 stat 与 list（loadSource 注入，字段按映射展示）", async () => {
    const loadSource = vi.fn(async (route: string) =>
      route === "/stats"
        ? { total: 12 }
        : { words: [{ word: "apple", meaning: "苹果", phonetic: "/ˈæpl/" }] },
    )
    renderLayout({ type: "grid", columns: 1, children: [DYNAMIC_STAT, DYNAMIC_LIST] }, {
      loadSource,
    })

    expect(await screen.findByText("12")).toBeInTheDocument()
    expect(await screen.findByText("apple")).toBeInTheDocument()
    expect(screen.getByText("苹果")).toBeInTheDocument()
    expect(screen.getByText("/ˈæpl/")).toBeInTheDocument()
    expect(screen.getByText("总词数")).toBeInTheDocument()
    expect(loadSource).toHaveBeenCalledWith("/stats", "GET", options())
    expect(loadSource).toHaveBeenCalledWith("/words", "GET", options())
  })

  it("source.params 传给 loader（拼查询串），没有 params 时不传", async () => {
    const loadSource = vi.fn().mockResolvedValue({ words: [] })
    const first = renderLayout(
      {
        ...DYNAMIC_LIST,
        source: { ...DYNAMIC_LIST.source, params: { limit: "100" } },
      },
      { loadSource },
    )
    await waitFor(() =>
      expect(loadSource).toHaveBeenCalledWith(
        "/words",
        "GET",
        expect.objectContaining({ params: { limit: "100" } }),
      ),
    )
    first.unmount()

    vi.mocked(loadSource).mockClear()
    renderLayout(DYNAMIC_LIST, { loadSource })
    await screen.findByText("还没有词")
    const calls = vi.mocked(loadSource).mock.calls
    const call = calls[calls.length - 1]
    expect(call?.[2]).not.toHaveProperty("params")
  })

  it("空数组显示页面声明的 empty 文案", async () => {
    const loadSource = vi.fn().mockResolvedValue({ words: [] })
    renderLayout(DYNAMIC_LIST, { loadSource })
    expect(await screen.findByText("还没有词")).toBeInTheDocument()
  })

  it("接口失败显示错误态，点重试后恢复", async () => {
    const user = userEvent.setup()
    const loadSource = vi
      .fn()
      .mockRejectedValueOnce(new Error("网络抖动"))
      .mockResolvedValueOnce({ words: [{ word: "恢复成功" }] })
    renderLayout(DYNAMIC_LIST, { loadSource })

    expect(await screen.findByText("网络抖动")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "重试" }))
    expect(await screen.findByText("恢复成功")).toBeInTheDocument()
    expect(loadSource).toHaveBeenCalledTimes(2)
  })

  it("字段截断到 200 字、最多渲染 100 条并提示已截断", async () => {
    const long = "x".repeat(500)
    const words = Array.from({ length: 120 }, (_, i) => ({ word: `${i}-${long}` }))
    const loadSource = vi.fn().mockResolvedValue({ words })
    renderLayout(
      {
        ...DYNAMIC_LIST,
        item: { title: "word" },
      },
      { loadSource },
    )

    const rows = await screen.findAllByRole("listitem")
    expect(rows).toHaveLength(100)
    expect(rows[0].textContent?.length).toBe(200)
    expect(rows[0].textContent?.startsWith("0-")).toBe(true)
    // P2-2：截断不能静默
    expect(screen.getByText("已截断，仅显示前 100 条")).toBeInTheDocument()
  })

  it("total_path 显示「共 M 条，已显示前 N 条」", async () => {
    const loadSource = vi.fn().mockResolvedValue({
      words: [{ word: "a" }, { word: "b" }],
      total: 600,
    })
    renderLayout(
      {
        ...DYNAMIC_LIST,
        source: { ...DYNAMIC_LIST.source, total_path: "total" },
        item: { title: "word" },
      },
      { loadSource },
    )
    expect(await screen.findByText("共 600 条，已显示前 2 条")).toBeInTheDocument()
  })

  it("total_path + 超过 100 条时同时说明总数与截断", async () => {
    const words = Array.from({ length: 150 }, (_, i) => ({ word: `w${i}` }))
    const loadSource = vi.fn().mockResolvedValue({ words, total: 600 })
    renderLayout(
      {
        ...DYNAMIC_LIST,
        source: { ...DYNAMIC_LIST.source, total_path: "total" },
        item: { title: "word" },
      },
      { loadSource },
    )
    expect(await screen.findByText("共 600 条，已显示前 100 条")).toBeInTheDocument()
  })

  it("非对象数组 / 未知字段 / 缺失映射不崩", async () => {
    const loadSource = vi.fn().mockResolvedValue({
      words: [null, 42, "裸字符串", { word: "ok", unknown: { nested: true } }],
    })
    renderLayout({ ...DYNAMIC_LIST, item: { title: "word" } }, { loadSource })

    expect(await screen.findByText("ok")).toBeInTheDocument()
    expect(screen.getByText("42")).toBeInTheDocument()
    expect(screen.getByText("裸字符串")).toBeInTheDocument()
  })

  it("items_path 指向非数组时按空态处理", async () => {
    const loadSource = vi.fn().mockResolvedValue({ words: { not: "an array" } })
    renderLayout(DYNAMIC_LIST, { loadSource })
    expect(await screen.findByText("还没有词")).toBeInTheDocument()
  })

  it("没有 loadSource 时动态组件显示「不支持」", () => {
    renderLayout({ type: "grid", columns: 1, children: [DYNAMIC_STAT, DYNAMIC_LIST] })
    expect(screen.getAllByText("当前环境不支持动态数据")).toHaveLength(2)
  })

  it("stat 的值不是 number/string 时显示占位符而不是崩", async () => {
    const loadSource = vi.fn().mockResolvedValue({ total: { bad: true } })
    renderLayout(DYNAMIC_STAT, { loadSource })
    expect(await screen.findByText("—")).toBeInTheDocument()
  })

  it("动态字段剥离控制符/双向字符，错误文案同样净化", async () => {
    const loadSource = vi.fn().mockResolvedValue({
      words: [{ word: "a\u202Eb\u200Bc\u061Cd\u00ADe\u2060f" }],
    })
    const { unmount } = renderLayout(
      { ...DYNAMIC_LIST, item: { title: "word" } },
      { loadSource },
    )
    expect(await screen.findByText("abcdef")).toBeInTheDocument()
    expect(document.body.textContent).not.toContain("\u202e")
    unmount()

    const failing = vi.fn().mockRejectedValue(new Error("bad\u202Emsg\u200B\u061C!"))
    renderLayout(DYNAMIC_LIST, { loadSource: failing })
    expect(await screen.findByText("badmsg!")).toBeInTheDocument()
  })

  it("item 字段映射拒绝 __proto__/constructor/prototype", async () => {
    const loadSource = vi.fn().mockResolvedValue({
      words: [{ word: "ok", __proto__: { x: 1 } }],
    })
    renderLayout(
      { ...DYNAMIC_LIST, item: { title: "__proto__" }, empty: "映射被拒" },
      { loadSource },
    )
    expect(await screen.findByText("映射被拒")).toBeInTheDocument()
    expect(screen.queryByText("ok")).toBeNull()
  })

  it("组件卸载时 abort 在途请求，迟到响应不 setState", async () => {
    let captured: AbortSignal | undefined
    const loadSource = vi.fn((_route: string, _method: string, opts?: { signal?: AbortSignal }) => {
      captured = opts?.signal
      return new Promise(() => undefined) // 永不 settle：模拟挂起
    })
    const { unmount } = renderLayout(DYNAMIC_LIST, { loadSource })
    await waitFor(() => expect(loadSource).toHaveBeenCalled())
    expect(captured?.aborted).toBe(false)
    unmount()
    expect(captured?.aborted).toBe(true)
  })

  it("c6 节点交给注入的 renderC6，渲染器自己不起 iframe / 不拼 URL", () => {
    const renderC6 = vi.fn(() => <div data-testid="c6-slot">自定义界面</div>)
    renderLayout(
      { type: "c6", bundle: "ui/index.html", title: "演示", height: 480 },
      { renderC6 },
    )
    expect(renderC6).toHaveBeenCalledWith({
      bundle: "ui/index.html",
      title: "演示",
      height: 480,
    })
    expect(screen.getByTestId("c6-slot")).toBeInTheDocument()
    expect(screen.queryByTitle("演示")).toBeNull()
  })

  it("c6 没有 renderC6 / bundle 非法时整块跳过，不白屏", () => {
    const withBadBundle = [
      { type: "c6", bundle: "../escape.html" },
      { type: "c6", bundle: "/etc/index.html" },
      { type: "c6", bundle: "https://evil.example/index.html" },
      { type: "c6", bundle: "ui/index.html" },
      { type: "text", text: "后面的内容照常渲染" },
    ] as unknown as PluginLayout
    const renderC6 = vi.fn(() => <div data-testid="c6-slot">x</div>)
    const { container, unmount } = renderLayout(withBadBundle, { renderC6 })
    // 只有合法 bundle 那一个节点被交给宿主
    expect(renderC6).toHaveBeenCalledTimes(1)
    expect(renderC6).toHaveBeenCalledWith({ bundle: "ui/index.html" })
    expect(screen.getByText("后面的内容照常渲染")).toBeInTheDocument()
    expect(container.querySelector("iframe")).toBeNull()
    unmount()

    renderLayout({ type: "c6", bundle: "ui/index.html" })
    expect(screen.queryByTestId("c6-slot")).toBeNull()
  })
})

// ---- C2 表单（form）----

function formNode() {
  return {
    type: "form",
    title: "新增条目",
    fields: [
      { name: "word", label: "单词", type: "text", required: true },
    ],
    submit: { label: "添加", route: "/form/add", method: "POST", success_text: "已添加" },
  }
}

describe("PluginLayoutRenderer 表单", () => {
  it("form 节点渲染表单，提交交给注入的 submitForm", async () => {
    const user = userEvent.setup()
    const submitForm = vi.fn().mockResolvedValue({ ok: true })
    renderLayout(
      {
        type: "grid",
        columns: 1,
        children: [{ type: "heading", text: "页面" }, formNode()],
      },
      { submitForm },
    )

    expect(screen.getByRole("form", { name: "新增条目" })).toBeInTheDocument()
    await user.type(screen.getByLabelText(/单词/), "apple")
    await user.click(screen.getByRole("button", { name: "添加" }))

    await waitFor(() =>
      expect(submitForm).toHaveBeenCalledWith(
        "/form/add",
        { word: "apple" },
        expect.objectContaining({ signal: expect.anything() }),
      ),
    )
    expect(await screen.findByText("已添加")).toBeInTheDocument()
    // 其它内容照常渲染
    expect(screen.getByText("页面")).toBeInTheDocument()
  })

  it("没有注入 submitForm 时表单只读提示，其它内容照常", () => {
    renderLayout({
      type: "grid",
      columns: 1,
      children: [formNode(), { type: "text", text: "后面的内容照常渲染" }],
    })
    expect(screen.getByText("当前环境不支持提交")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "添加" })).toBeDisabled()
    expect(screen.getByText("后面的内容照常渲染")).toBeInTheDocument()
  })
})

// ---- M1 player 节点 ----

describe("PluginLayoutRenderer 播放器", () => {
  it("player 节点渲染播放器：标题 / 音频地址 / 逐句时间轴", () => {
    const { container } = renderLayout({
      type: "player",
      src: "/api/v1/plugins/demo/audio/a1",
      title: "听力 1",
      cues: [
        { start: 0, end: 3, text: "第一句" },
        { start: 3.5, end: 7, text: "第二句" },
      ],
    })

    expect(screen.getByText("听力 1")).toBeInTheDocument()
    const audio = container.querySelector("audio")
    expect(audio).not.toBeNull()
    expect(audio).toHaveAttribute("src", "/api/v1/plugins/demo/audio/a1")
    expect(screen.getByText("第一句")).toBeInTheDocument()
    expect(screen.getByText("第二句")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "播放" })).toBeInTheDocument()
  })

  it("player 的脏数据整块跳过，其它内容照常（不白屏）", () => {
    const layout = [
      { type: "player", src: "javascript:alert(1)" },
      { type: "player" },
      { type: "player", src: "/\\evil.example/a.mp3" },
      { type: "text", text: "后面的内容照常渲染" },
    ] as unknown as PluginLayout
    const { container } = renderLayout(layout)
    expect(container.querySelector("audio")).toBeNull()
    expect(screen.getByText("后面的内容照常渲染")).toBeInTheDocument()
  })
})
