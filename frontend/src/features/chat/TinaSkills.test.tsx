import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { MemoryRouter } from "react-router-dom"
import { TinaCrisisProvider } from "@/context/TinaCrisisContext"

// 只替换网络层，其它（uploadUrl / uploadsApi / quizApi…）保留真实实现
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      getSessions: vi.fn(),
      getHistory: vi.fn(),
      sendStream: vi.fn(),
      deleteSession: vi.fn(),
      setQuizContext: vi.fn(),
    },
    kbApi: { ...actual.kbApi, listCollections: vi.fn() },
    quizApi: { ...actual.quizApi, listSessionHistory: vi.fn() },
    pluginUiApi: { ...actual.pluginUiApi, listSkills: vi.fn() },
  }
})

import { chatApi, kbApi, pluginUiApi, quizApi } from "@/lib/api"
import { TinaPanel } from "./TinaPanel"

const SKILLS = [
  {
    plugin_id: "skill-demo",
    plugin_name: "提示词与技能演示",
    name: "词汇精讲",
    description: "把生词拆成音标、词性、例句讲清楚",
    icon: "book",
  },
  {
    plugin_id: "skill-demo",
    plugin_name: "提示词与技能演示",
    name: "语法纠错",
    description: "检查用户句子的语法并给出修改版",
    icon: "check",
  },
]

function renderPanel() {
  return render(
    <MemoryRouter>
      <TinaCrisisProvider>
        <TinaPanel />
      </TinaCrisisProvider>
    </MemoryRouter>,
  )
}

async function waitReady() {
  await waitFor(() => expect(screen.getByText("历史消息甲")).toBeInTheDocument())
}

type QueryScope = Pick<typeof screen, "findByRole" | "getByRole" | "queryByRole">

async function openSkillsSubmenu(scope: QueryScope = screen) {
  const trigger = await scope.findByRole("button", { name: "添加附件或技能" })
  fireEvent.click(trigger)
  const skillItem = await scope.findByRole("menuitem", { name: "技能" })
  fireEvent.click(skillItem)
  return scope.findByRole("menu", { name: "技能" })
}

async function pickSkill(name: string, scope: QueryScope = screen) {
  const submenu = await openSkillsSubmenu(scope)
  fireEvent.click(within(submenu).getByRole("menuitemradio", { name }))
}

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  vi.mocked(kbApi.listCollections).mockResolvedValue({
    collections: [{ id: "col-1", is_default: true }],
  } as never)
  vi.mocked(chatApi.getSessions).mockResolvedValue({
    sessions: [{ id: "s1", title: "会话一" }],
  } as never)
  vi.mocked(chatApi.getHistory).mockResolvedValue({
    messages: [{ id: "m1", role: "assistant", content: "历史消息甲", time: "10:00" }],
  } as never)
  vi.mocked(chatApi.sendStream).mockImplementation(async (options) => {
    options.onChunk?.({ content: "好的" })
    if (!options.session_id) options.onChunk?.({ session_id: "s-new" })
    options.onChunk?.({ event: "assistant_saved", message_id: "real-1" })
    return ""
  })
  vi.mocked(chatApi.setQuizContext).mockResolvedValue({ ok: true } as never)
  vi.mocked(chatApi.deleteSession).mockResolvedValue({ ok: true } as never)
  vi.mocked(quizApi.listSessionHistory).mockResolvedValue({ sessions: [] } as never)
  vi.mocked(pluginUiApi.listSkills).mockResolvedValue({ skills: SKILLS } as never)
})

describe("Tina 输入框「+」菜单技能与内联标签（F11）", () => {
  it("两个同时挂载的草稿各自持久化实际发出的技能", async () => {
    vi.mocked(chatApi.getSessions).mockResolvedValue({ sessions: [] } as never)
    const pending: Array<() => void> = []
    vi.mocked(chatApi.sendStream).mockImplementation((options) => new Promise((resolve) => {
      pending.push(() => {
        options.onChunk?.({ session_id: options.content === "全局问题" ? "global" : "embedded" })
        resolve("")
      })
    }))
    render(<MemoryRouter><TinaCrisisProvider>
      <section aria-label="全局伴读"><TinaPanel /></section>
      <section aria-label="插件伴读"><TinaPanel /></section>
    </TinaCrisisProvider></MemoryRouter>)
    const global = within(screen.getByRole("region", { name: "全局伴读" }))
    const embedded = within(screen.getByRole("region", { name: "插件伴读" }))
    const send = (panel: typeof global, content: string) => {
      const input = panel.getByPlaceholderText("有什么想问 Tina 的…")
      fireEvent.change(input, { target: { value: content } })
      fireEvent.keyDown(input, { key: "Enter" })
    }
    await pickSkill("词汇精讲", global)
    expect(embedded.queryByRole("button", { name: "取消技能 词汇精讲" })).not.toBeInTheDocument()
    send(global, "全局问题")
    await pickSkill("语法纠错", embedded)
    send(embedded, "插件问题")
    await waitFor(() => expect(pending).toHaveLength(2))
    await act(async () => {
      for (const finish of pending) finish()
    })
    expect(vi.mocked(chatApi.sendStream).mock.calls.map(([options]) => options.skills)).toEqual([
      [{ plugin_id: "skill-demo", name: "词汇精讲" }],
      [{ plugin_id: "skill-demo", name: "语法纠错" }],
    ])
    expect(JSON.parse(localStorage.getItem("zhishi_chat_skill_selection") ?? "{}")).toEqual({
      global: "skill-demo::词汇精讲", embedded: "skill-demo::语法纠错",
    })
  })

  it("下方不渲染技能行；点开「+」→「技能」默认选中首项「自主模式」，其后依次列插件技能", async () => {
    renderPanel()
    await waitReady()
    expect(screen.queryByText("词汇精讲")).not.toBeInTheDocument()

    const submenu = await openSkillsSubmenu()
    const items = within(submenu).getAllByRole("menuitemradio")
    expect(items).toHaveLength(3)
    expect(items[0]).toHaveTextContent(/自主模式/)
    expect(items[0]).toHaveAttribute("aria-checked", "true")
    expect(items[1]).toHaveTextContent("词汇精讲")
    expect(items[1]).toHaveAttribute("aria-checked", "false")
    expect(items[2]).toHaveTextContent("语法纠错")
    expect(items[2]).toHaveAttribute("aria-checked", "false")
  })

  it("没有技能时「+」菜单里不出现「技能」入口", async () => {
    vi.mocked(pluginUiApi.listSkills).mockResolvedValue({ skills: [] } as never)
    renderPanel()
    await waitReady()
    await waitFor(() => expect(pluginUiApi.listSkills).toHaveBeenCalled())
    fireEvent.click(screen.getByRole("button", { name: "添加附件" }))
    expect(screen.queryByRole("menuitem", { name: "技能" })).not.toBeInTheDocument()
    expect(screen.queryByText("词汇精讲")).not.toBeInTheDocument()
  })

  it("单选切换技能、内联标签可一键取消，也可在二级菜单切回「自主模式」", async () => {
    renderPanel()
    await waitReady()

    await pickSkill("词汇精讲")
    expect(screen.getByRole("button", { name: "取消技能 词汇精讲" })).toBeInTheDocument()

    // 切换为第二个技能
    await pickSkill("语法纠错")
    expect(screen.queryByRole("button", { name: "取消技能 词汇精讲" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "取消技能 语法纠错" })).toBeInTheDocument()

    // 通过二级菜单第一项「自主模式」清除选择
    const submenu = await openSkillsSubmenu()
    fireEvent.click(within(submenu).getByRole("menuitemradio", { name: /自主模式/ }))
    expect(screen.queryByRole("button", { name: "取消技能 语法纠错" })).not.toBeInTheDocument()

    // 再选中后，通过输入框内联标签的 × 一键清除
    await pickSkill("词汇精讲")
    fireEvent.click(screen.getByRole("button", { name: "取消技能 词汇精讲" }))
    expect(screen.queryByRole("button", { name: "取消技能 词汇精讲" })).not.toBeInTheDocument()
  })

  it("选中后聊天请求带 skills，且按会话持久（不随发送重置）", async () => {
    renderPanel()
    await waitReady()
    await pickSkill("词汇精讲")

    const box = screen.getByPlaceholderText("有什么想问 Tina 的…")
    fireEvent.change(box, { target: { value: "看看 apple" } })
    fireEvent.keyDown(box, { key: "Enter" })

    await waitFor(() => expect(chatApi.sendStream).toHaveBeenCalledTimes(1))
    const payload = vi.mocked(chatApi.sendStream).mock.calls[0][0]
    expect(payload.skills).toEqual([{ plugin_id: "skill-demo", name: "词汇精讲" }])
    // 发送后内联标签仍在（按会话持续，不影响下一条）
    expect(await screen.findByRole("button", { name: "取消技能 词汇精讲" })).toBeInTheDocument()
    // 落盘的是当前会话（s1）的选择
    const stored = JSON.parse(localStorage.getItem("zhishi_chat_skill_selection") || "{}")
    expect(stored["s1"]).toBe("skill-demo::词汇精讲")
  })

  it("未选技能时聊天请求不带 skills 字段（普通聊天协议不变）", async () => {
    renderPanel()
    await waitReady()
    const box = screen.getByPlaceholderText("有什么想问 Tina 的…")
    fireEvent.change(box, { target: { value: "你好" } })
    fireEvent.keyDown(box, { key: "Enter" })

    await waitFor(() => expect(chatApi.sendStream).toHaveBeenCalledTimes(1))
    expect(vi.mocked(chatApi.sendStream).mock.calls[0][0].skills).toBeUndefined()
  })

  it("首拉失败时持久化选择不隐形生效，恢复后才恢复（P2 复核项）", async () => {
    localStorage.setItem(
      "zhishi_chat_skill_selection",
      JSON.stringify({ s1: "skill-demo::词汇精讲" }),
    )
    vi.mocked(pluginUiApi.listSkills).mockRejectedValueOnce(new Error("网络抖动"))

    renderPanel()
    await waitReady()
    // 列表不可用 → 不渲染内联标签，也不把旧选择带进请求
    expect(screen.queryByRole("button", { name: "取消技能 词汇精讲" })).not.toBeInTheDocument()
    let box = screen.getByPlaceholderText("有什么想问 Tina 的…")
    fireEvent.change(box, { target: { value: "第一条" } })
    fireEvent.keyDown(box, { key: "Enter" })
    await waitFor(() => expect(chatApi.sendStream).toHaveBeenCalledTimes(1))
    expect(vi.mocked(chatApi.sendStream).mock.calls[0][0].skills).toBeUndefined()

    // 恢复（窗口重新聚焦 → 列表拿到）→ 从持久化恢复选择，内联标签出现
    await act(async () => {
      window.dispatchEvent(new Event("focus"))
    })
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "取消技能 词汇精讲" })).toBeInTheDocument(),
    )

    // 此后发送才会带上 skills
    box = screen.getByPlaceholderText("有什么想问 Tina 的…")
    fireEvent.change(box, { target: { value: "第二条" } })
    fireEvent.keyDown(box, { key: "Enter" })
    await waitFor(() => expect(chatApi.sendStream).toHaveBeenCalledTimes(2))
    expect(vi.mocked(chatApi.sendStream).mock.calls[1][0].skills).toEqual([
      { plugin_id: "skill-demo", name: "词汇精讲" },
    ])
  })

  it("插件停用/卸载后技能入口与内联标签立即消失，选中态一并清掉", async () => {
    renderPanel()
    await waitReady()
    await pickSkill("词汇精讲")
    expect(screen.getByRole("button", { name: "取消技能 词汇精讲" })).toBeInTheDocument()

    // 插件被停用/卸载：下一次拉到空列表（窗口重新聚焦时刷新）
    vi.mocked(pluginUiApi.listSkills).mockResolvedValue({ skills: [] } as never)
    await act(async () => {
      window.dispatchEvent(new Event("focus"))
    })

    await waitFor(() => expect(screen.queryByRole("button", { name: "取消技能 词汇精讲" })).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole("button", { name: "添加附件" }))
    expect(screen.queryByRole("menuitem", { name: "技能" })).not.toBeInTheDocument()
    const stored = JSON.parse(localStorage.getItem("zhishi_chat_skill_selection") || "{}")
    expect(stored["s1"]).toBeUndefined()
  })

  it("发送被 403（技能已失效）→ 清选择 + 重拉列表 + 可继续发送（P4-7）", async () => {
    const denied = Object.assign(new Error("插件 skill-demo 没有名为 词汇精讲 的技能"), {
      code: "PLUGIN_SKILL_DENIED",
      status: 403,
    })
    vi.mocked(chatApi.sendStream)
      .mockRejectedValueOnce(denied)
      .mockImplementation(async (options) => {
        options.onChunk?.({ content: "好的" })
        options.onChunk?.({ event: "assistant_saved", message_id: "real-2" })
        return ""
      })

    renderPanel()
    await waitReady()
    await pickSkill("词汇精讲")
    const box = screen.getByPlaceholderText("有什么想问 Tina 的…")
    fireEvent.change(box, { target: { value: "看看 apple" } })
    fireEvent.keyDown(box, { key: "Enter" })

    // 错误提示友好化，且选择被清掉
    await waitFor(() => expect(screen.getByText(/已取消选择/)).toBeInTheDocument())
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "取消技能 词汇精讲" })).not.toBeInTheDocument(),
    )
    const stored = JSON.parse(localStorage.getItem("zhishi_chat_skill_selection") || "{}")
    expect(stored["s1"]).toBeUndefined()
    // 列表重新拉过一次（初始 + 自愈）
    expect(vi.mocked(pluginUiApi.listSkills).mock.calls.length).toBeGreaterThanOrEqual(2)

    // 不被锁死：下一条普通消息能发出去，且不带 skills
    fireEvent.change(box, { target: { value: "继续" } })
    fireEvent.keyDown(box, { key: "Enter" })
    await waitFor(() => expect(chatApi.sendStream).toHaveBeenCalledTimes(2))
    expect(vi.mocked(chatApi.sendStream).mock.calls[1][0].skills).toBeUndefined()
  })

  it("listSkills 瞬断（网络失败）不清空已有选择（P4-7）", async () => {
    renderPanel()
    await waitReady()
    await pickSkill("词汇精讲")
    expect(screen.getByRole("button", { name: "取消技能 词汇精讲" })).toBeInTheDocument()

    vi.mocked(pluginUiApi.listSkills).mockRejectedValueOnce(new Error("网络抖动"))
    await act(async () => {
      window.dispatchEvent(new Event("focus"))
    })

    // 选择与内联标签都保留，不会被一次失败清掉
    expect(await screen.findByRole("button", { name: "取消技能 词汇精讲" })).toBeInTheDocument()
    const stored = JSON.parse(localStorage.getItem("zhishi_chat_skill_selection") || "{}")
    expect(stored["s1"]).toBe("skill-demo::词汇精讲")
  })

  it("新会话创建后清掉 __new__ 占位，之后的新对话不继承旧技能（P4-12）", async () => {
    renderPanel()
    await waitReady()
    fireEvent.click(screen.getByText("新对话"))
    await pickSkill("词汇精讲")

    const box = screen.getByPlaceholderText("有什么想问 Tina 的…")
    fireEvent.change(box, { target: { value: "第一条" } })
    fireEvent.keyDown(box, { key: "Enter" })
    await waitFor(() => expect(chatApi.sendStream).toHaveBeenCalledTimes(1))
    await waitFor(() => {
      const stored = JSON.parse(localStorage.getItem("zhishi_chat_skill_selection") || "{}")
      expect(stored["s-new"]).toBe("skill-demo::词汇精讲")
      expect(stored["__new__"]).toBeUndefined()
    })

    // 再开一个新对话：不继承上一次的技能
    fireEvent.click(screen.getByText("新对话"))
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "取消技能 词汇精讲" })).not.toBeInTheDocument(),
    )
  })
})
