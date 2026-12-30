import { fireEvent, render, screen, waitFor } from "@testing-library/react"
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
    // F11：TinaPanel 挂载时会拉技能摘要；测试里固定为空，避免真发请求
    pluginUiApi: { ...actual.pluginUiApi, listSkills: vi.fn() },
  }
})

import { authApi, chatApi, kbApi, pluginUiApi, quizApi } from "@/lib/api"
import { TinaPanel, type TinaPanelHandle } from "./TinaPanel"

function renderPanel(props: Partial<React.ComponentProps<typeof TinaPanel>> = {}) {
  return render(
    <MemoryRouter>
      <TinaCrisisProvider>
        <TinaPanel {...props} />
      </TinaCrisisProvider>
    </MemoryRouter>,
  )
}

/** 打开历史会话栏（桌面内联栏默认是折叠的，列表不渲染） */
function openHistorySidebar() {
  localStorage.setItem("zhishi_chat_history_sidebar", "open")
}

beforeEach(() => {
  vi.clearAllMocks()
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
    options.onChunk?.({ content: "你好呀" })
    // 只有「新对话」（还没有 session_id）时后端才会回一个新会话 id
    if (!options.session_id) options.onChunk?.({ session_id: "s-new" })
    options.onChunk?.({ event: "assistant_saved", message_id: "real-1" })
    return ""
  })
  vi.mocked(chatApi.setQuizContext).mockResolvedValue({ ok: true } as never)
  vi.mocked(chatApi.deleteSession).mockResolvedValue({ ok: true } as never)
  vi.mocked(quizApi.listSessionHistory).mockResolvedValue({ sessions: [] } as never)
  vi.mocked(pluginUiApi.listSkills).mockResolvedValue({ skills: [] } as never)
})

/**
 * 欢迎语里的英文单词会被拆成 span[data-word]，默认 getByText 只拼直接文本子节点，
 * 这里按段落的整体 textContent 匹配。
 */
function paragraphMatching(re: RegExp) {
  return (_content: string, element: Element | null) =>
    Boolean(element && element.tagName === "P" && re.test(element.textContent || ""))
}

describe("TinaPanel", () => {
  it("首屏恢复会话：历史消息与会话列表都在", async () => {
    openHistorySidebar()
    renderPanel()
    await waitFor(() => expect(screen.getByText("历史消息甲")).toBeInTheDocument())
    expect(chatApi.getHistory).toHaveBeenCalledWith("s1")
    // 会话列表里当前会话被标出来
    expect(screen.getAllByText("会话一").length).toBeGreaterThan(0)
  })

  it("发消息走流式：内容出现、输入框清空、带上当前会话", async () => {
    const onSessionChange = vi.fn()
    renderPanel({ onSessionChange })
    await waitFor(() => expect(screen.getByText("历史消息甲")).toBeInTheDocument())

    const box = screen.getByPlaceholderText("有什么想问 Tina 的…")
    fireEvent.change(box, { target: { value: "在吗" } })
    fireEvent.keyDown(box, { key: "Enter" })

    await waitFor(() => expect(screen.getByText("你好呀")).toBeInTheDocument())
    expect(screen.getByText("在吗")).toBeInTheDocument()
    expect(chatApi.sendStream).toHaveBeenCalledTimes(1)
    expect(vi.mocked(chatApi.sendStream).mock.calls[0][0]).toMatchObject({
      content: "在吗",
      session_id: "s1",
      collection_id: "col-1",
    })
    // 已有会话：后端回的 session_id 不会顶掉当前会话
    expect(onSessionChange).not.toHaveBeenCalledWith("s-new")
    // 发出后输入框清空
    expect((box as HTMLTextAreaElement).value).toBe("")
  })

  it("新对话发第一条：后端分配的会话 id 抛给外部", async () => {
    const onSessionChange = vi.fn()
    renderPanel({ onSessionChange })
    await waitFor(() => expect(screen.getByText("历史消息甲")).toBeInTheDocument())

    fireEvent.click(screen.getByText("新对话"))
    const box = screen.getByPlaceholderText("有什么想问 Tina 的…")
    fireEvent.change(box, { target: { value: "你好" } })
    fireEvent.keyDown(box, { key: "Enter" })

    await waitFor(() => expect(onSessionChange).toHaveBeenCalledWith("s-new"))
    expect(vi.mocked(chatApi.sendStream).mock.calls[0][0].session_id).toBeUndefined()
  })

  it("initialPrompt：打开即自动发一条，且只发一次", async () => {
    const onInitialPromptSent = vi.fn()
    renderPanel({ initialPrompt: "帮我出两道题", onInitialPromptSent })
    await waitFor(() => expect(chatApi.sendStream).toHaveBeenCalledTimes(1))
    expect(vi.mocked(chatApi.sendStream).mock.calls[0][0].content).toBe("帮我出两道题")
    await waitFor(() => expect(onInitialPromptSent).toHaveBeenCalled())
    expect(chatApi.sendStream).toHaveBeenCalledTimes(1)
  })

  it("hideHistoryBefore：只显示这条消息之后的记录", async () => {
    vi.mocked(chatApi.getHistory).mockResolvedValue({
      messages: [
        { id: "m1", role: "user", content: "很早的问题" },
        { id: "m2", role: "assistant", content: "很早的回答" },
        { id: "m3", role: "user", content: "刚才的问题" },
      ],
    } as never)

    renderPanel({ hideHistoryBefore: "m3" })
    await waitFor(() => expect(screen.getByText("刚才的问题")).toBeInTheDocument())
    expect(screen.queryByText("很早的问题")).not.toBeInTheDocument()
    expect(screen.queryByText("很早的回答")).not.toBeInTheDocument()
  })

  it("sceneContext：把当前刷题场景同步给后端 quiz-context", async () => {
    renderPanel({ sceneContext: { kind: "quiz", quizSessionId: "qs-1", questionId: "q-1" } })
    await waitFor(() => expect(chatApi.setQuizContext).toHaveBeenCalledWith("s1", "qs-1", "q-1"))
  })

  it("pluginContext：随消息带给后端，但不进用户气泡", async () => {
    renderPanel({
      pluginContext: { plugin_id: "page-demo", page: "split", context: { word: "apple" } },
    })
    await waitFor(() => expect(screen.getByText("历史消息甲")).toBeInTheDocument())

    const box = screen.getByPlaceholderText("有什么想问 Tina 的…")
    fireEvent.change(box, { target: { value: "这个词什么意思" } })
    fireEvent.keyDown(box, { key: "Enter" })

    await waitFor(() => expect(chatApi.sendStream).toHaveBeenCalledTimes(1))
    expect(vi.mocked(chatApi.sendStream).mock.calls[0][0]).toMatchObject({
      content: "这个词什么意思",
      plugin_context: { plugin_id: "page-demo", page: "split", context: { word: "apple" } },
    })
    // 气泡里是用户原话，plugin_context 只走请求体
    expect(screen.getByText("这个词什么意思")).toBeInTheDocument()
  })

  it("/shuati：quiz_mode 事件把刷题面板挂到右侧画布栏", async () => {
    const onQuizMode = vi.fn()
    vi.mocked(chatApi.sendStream).mockImplementation(async (options) => {
      options.onChunk?.({ event: "quiz_mode" })
      options.onChunk?.({ content: "好，我们开始刷题" })
      return ""
    })

    renderPanel({ onQuizMode })
    await waitFor(() => expect(screen.getByText("历史消息甲")).toBeInTheDocument())

    const box = screen.getByPlaceholderText("有什么想问 Tina 的…")
    fireEvent.change(box, { target: { value: "/shuati" } })
    fireEvent.keyDown(box, { key: "Enter" })

    await waitFor(() => expect(screen.getByText("现在没有进行中的刷题")).toBeInTheDocument())
    expect(vi.mocked(chatApi.sendStream).mock.calls[0][0].content).toBe("/shuati")
    // 画布栏出现「刷题 / 画布」两个 tab
    expect(screen.getByRole("button", { name: "刷题" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "画布" })).toBeInTheDocument()
    // 状态抛给外部
    expect(onQuizMode).toHaveBeenLastCalledWith({ active: true, quizSessionId: null, title: "刷题" })
  })

  it("命令式 sendMessage：路由层可以补发一条消息", async () => {
    const panelRef: { current: TinaPanelHandle | null } = { current: null }
    renderPanel({ ref: panelRef })
    await waitFor(() => expect(screen.getByText("历史消息甲")).toBeInTheDocument())

    panelRef.current?.sendMessage("X已经被删除了")
    await waitFor(() =>
      expect(vi.mocked(chatApi.sendStream).mock.calls[0][0].content).toBe("X已经被删除了"),
    )
  })

  it("draftPrompt：只预填输入框，不自动发送（P1-3）", async () => {
    renderPanel({ draftPrompt: "帮我看看 apple" })
    await waitFor(() => expect(screen.getByText("历史消息甲")).toBeInTheDocument())

    const box = screen.getByPlaceholderText("有什么想问 Tina 的…") as HTMLTextAreaElement
    await waitFor(() => expect(box.value).toBe("帮我看看 apple"))
    // 关键：没有触发任何一轮 LLM 请求（不会写成用户消息/落库/建会话标题）
    expect(chatApi.sendStream).not.toHaveBeenCalled()
  })

  it("initialSessionId：首屏优先打开指定会话（URL ?session=）", async () => {
    vi.mocked(chatApi.getSessions).mockResolvedValue({
      sessions: [{ id: "s1", title: "会话一" }, { id: "s2", title: "会话二" }],
    } as never)
    vi.mocked(chatApi.getHistory).mockImplementation(
      async (id: string) =>
        ({ messages: [{ id: `h-${id}`, role: "assistant", content: `来自 ${id} 的消息` }] }) as never,
    )

    renderPanel({ initialSessionId: "s2" })
    await waitFor(() => expect(screen.getByText("来自 s2 的消息")).toBeInTheDocument())
    expect(chatApi.getHistory).toHaveBeenCalledWith("s2")
  })

  it("hideHistoryFromNow：收起此刻之前的消息，只留之后的新对话", async () => {
    const panelRef: { current: TinaPanelHandle | null } = { current: null }
    renderPanel({ ref: panelRef })
    await waitFor(() => expect(screen.getByText("历史消息甲")).toBeInTheDocument())

    panelRef.current?.hideHistoryFromNow()
    await waitFor(() => expect(screen.queryByText("历史消息甲")).not.toBeInTheDocument())

    // 收起之后新说的一轮照常显示（学习页换题后只留当前这题的对话）
    const box = screen.getByPlaceholderText("有什么想问 Tina 的…")
    fireEvent.change(box, { target: { value: "这一关我没看懂" } })
    fireEvent.keyDown(box, { key: "Enter" })
    await waitFor(() => expect(screen.getByText("你好呀")).toBeInTheDocument())
    expect(screen.getByText("这一关我没看懂")).toBeInTheDocument()
    expect(screen.queryByText("历史消息甲")).not.toBeInTheDocument()
  })

  it("同会话刷新保留回复", async () => {
    const panelRef: { current: TinaPanelHandle | null } = { current: null }
    renderPanel({ ref: panelRef })
    await waitFor(() => expect(screen.getByText("历史消息甲")).toBeInTheDocument())

    panelRef.current?.hideHistoryFromNow()
    await waitFor(() => expect(screen.queryByText("历史消息甲")).not.toBeInTheDocument())

    // 收起之后新说的一轮照常显示（学习页换题后只留当前这题的对话）
    const box = screen.getByPlaceholderText("有什么想问 Tina 的…")
    fireEvent.change(box, { target: { value: "这一关我没看懂" } })
    fireEvent.keyDown(box, { key: "Enter" })
    await waitFor(() => expect(screen.getByText("你好呀")).toBeInTheDocument())
    expect(screen.getByText("这一关我没看懂")).toBeInTheDocument()
    expect(screen.queryByText("历史消息甲")).not.toBeInTheDocument()

    // 同会话刷新（窗口聚焦同步）：云端返回完整历史后，当前题的提问与回复仍要显示，旧历史仍收起
    vi.spyOn(authApi, "zhixuPull").mockResolvedValue({} as never)
    vi.mocked(chatApi.getHistory).mockClear().mockResolvedValue({ messages: [
      {id:"m1", role:"assistant", content:"历史消息甲"},
      {id:"m2", role:"user", content:"这一关我没看懂"},
      {id:"real-1", role:"assistant", content:"你好呀"}
    ]} as never)
    fireEvent.focus(window)
    await waitFor(() => expect(chatApi.getHistory).toHaveBeenCalled())
    expect(screen.queryByText("你好呀")).toBeInTheDocument()
    expect(screen.getByText("这一关我没看懂")).toBeInTheDocument()
    expect(screen.queryByText("历史消息甲")).not.toBeInTheDocument()
  })

  it("同会话刷新失败保留当前对话", async () => {
    const panelRef: { current: TinaPanelHandle | null } = { current: null }
    renderPanel({ ref: panelRef })
    await waitFor(() => expect(screen.getByText("历史消息甲")).toBeInTheDocument())

    panelRef.current?.hideHistoryFromNow()
    const box = screen.getByPlaceholderText("有什么想问 Tina 的…")
    fireEvent.change(box, { target: { value: "这一关我没看懂" } })
    fireEvent.keyDown(box, { key: "Enter" })
    await waitFor(() => expect(screen.getByText("你好呀")).toBeInTheDocument())

    // 聚焦同步失败：不清空当前对话，也不拿旧历史覆盖
    const pull = vi.spyOn(authApi, "zhixuPull").mockRejectedValue(new Error("network down"))
    vi.mocked(chatApi.getHistory).mockClear()
    fireEvent.focus(window)
    await waitFor(() => expect(pull).toHaveBeenCalled())
    expect(chatApi.getHistory).not.toHaveBeenCalled()
    expect(screen.getByText("你好呀")).toBeInTheDocument()
    expect(screen.getByText("这一关我没看懂")).toBeInTheDocument()
  })

  it("同会话刷新拿到空响应保留当前对话", async () => {
    const panelRef: { current: TinaPanelHandle | null } = { current: null }
    renderPanel({ ref: panelRef })
    await waitFor(() => expect(screen.getByText("历史消息甲")).toBeInTheDocument())

    panelRef.current?.hideHistoryFromNow()
    const box = screen.getByPlaceholderText("有什么想问 Tina 的…")
    fireEvent.change(box, { target: { value: "这一关我没看懂" } })
    fireEvent.keyDown(box, { key: "Enter" })
    await waitFor(() => expect(screen.getByText("你好呀")).toBeInTheDocument())

    // 同步成功但历史暂时为空（云端竞态）：保留当前对话，别清成欢迎语
    vi.spyOn(authApi, "zhixuPull").mockResolvedValue({} as never)
    vi.mocked(chatApi.getHistory).mockClear().mockResolvedValue({ messages: [] } as never)
    fireEvent.focus(window)
    await waitFor(() => expect(chatApi.getHistory).toHaveBeenCalled())
    expect(screen.getByText("你好呀")).toBeInTheDocument()
    expect(screen.getByText("这一关我没看懂")).toBeInTheDocument()
  })

  it("hideHistoryFromNow：新对话里收起历史不会把欢迎语也收掉", async () => {
    // sessionId=null 是受控的「新对话」：面板里只有欢迎语
    const panelRef: { current: TinaPanelHandle | null } = { current: null }
    renderPanel({ sessionId: null, ref: panelRef })
    await waitFor(() => expect(screen.getByText(paragraphMatching(/我是 Tina/))).toBeInTheDocument())

    panelRef.current?.hideHistoryFromNow()

    const box = screen.getByPlaceholderText("有什么想问 Tina 的…")
    fireEvent.change(box, { target: { value: "这一题没思路" } })
    fireEvent.keyDown(box, { key: "Enter" })
    await waitFor(() => expect(screen.getByText("你好呀")).toBeInTheDocument())
    // 收起之后：欢迎语还在（不然右栏整屏空白）+ 新的一轮照常显示
    expect(screen.getByText(paragraphMatching(/我是 Tina/))).toBeInTheDocument()
    expect(screen.getByText("这一题没思路")).toBeInTheDocument()
  })

  it("hideHistoryFromNow：会话后加载（学习页先收起、chat_session_id 后到）也不把编排卡片露出来", async () => {
    // 学习页右侧挂的是计划专属会话，里面只有一张「学习关卡已排好」的编排卡片。
    // 进页面时 chat_session_id 还没回来（受控 sessionId=null），收起先打在这个空会话上；
    // 会话后加载时标记必须跟着换，否则那条卡片会连着「开始学这一章」一起露出来。
    vi.mocked(chatApi.getHistory).mockResolvedValue({
      messages: [{ id: "plan-card-1", role: "assistant", content: "第 1 讲 行列式" }],
    } as never)

    const panelRef: { current: TinaPanelHandle | null } = { current: null }
    const view = render(
      <MemoryRouter>
        <TinaCrisisProvider>
          <TinaPanel sessionId={null} ref={panelRef} />
        </TinaCrisisProvider>
      </MemoryRouter>,
    )
    await waitFor(() => expect(screen.getByText(paragraphMatching(/我是 Tina/))).toBeInTheDocument())

    panelRef.current?.hideHistoryFromNow()

    view.rerender(
      <MemoryRouter>
        <TinaCrisisProvider>
          <TinaPanel sessionId="plan-session" ref={panelRef} />
        </TinaCrisisProvider>
      </MemoryRouter>,
    )
    await waitFor(() => expect(chatApi.getHistory).toHaveBeenCalledWith("plan-session"))
    await waitFor(() => expect(screen.queryByText("第 1 讲 行列式")).not.toBeInTheDocument())
    // 收起之后一条不剩时给一句提示，别让右栏看起来像坏了
    expect(screen.getByText(/这一题的对话从这里开始/)).toBeInTheDocument()
  })

  it("关卡页：这份计划自己的「编排已排好」卡片不显示（按钮只会跳到当前页）", async () => {
    vi.mocked(chatApi.getHistory).mockResolvedValue({
      messages: [
        {
          id: "plan-card-1",
          role: "assistant",
          content: "第 4 讲 一元函数微分学的计算",
          payload: { type: "study_plan", plan_id: "plan-a", level_count: 6 },
        },
      ],
    } as never)

    const view = render(
      <MemoryRouter>
        <TinaCrisisProvider>
          <TinaPanel sessionId="plan-session" sceneContext={{ kind: "study", studyPlanId: "plan-a" }} />
        </TinaCrisisProvider>
      </MemoryRouter>,
    )
    await waitFor(() => expect(chatApi.getHistory).toHaveBeenCalledWith("plan-session"))
    await waitFor(() => expect(screen.queryByText("学习关卡已排好")).not.toBeInTheDocument())
    expect(screen.queryByText("开始学这一章")).not.toBeInTheDocument()

    // 换成别的计划的关卡页：这张卡是「上一份计划」的通知，照常显示
    view.rerender(
      <MemoryRouter>
        <TinaCrisisProvider>
          <TinaPanel sessionId="plan-session" sceneContext={{ kind: "study", studyPlanId: "plan-b" }} />
        </TinaCrisisProvider>
      </MemoryRouter>,
    )
    await waitFor(() => expect(screen.getByText("学习关卡已排好")).toBeInTheDocument())
  })

  it("受控会话：外部换 sessionId 就切过去", async () => {
    vi.mocked(chatApi.getHistory).mockImplementation(async (id: string) => {
      return { messages: [{ id: `h-${id}`, role: "assistant", content: `来自 ${id} 的消息` }] } as never
    })

    const view = render(
      <MemoryRouter>
        <TinaCrisisProvider>
          <TinaPanel sessionId="s1" />
        </TinaCrisisProvider>
      </MemoryRouter>,
    )
    await waitFor(() => expect(screen.getByText("来自 s1 的消息")).toBeInTheDocument())

    view.rerender(
      <MemoryRouter>
        <TinaCrisisProvider>
          <TinaPanel sessionId="s2" />
        </TinaCrisisProvider>
      </MemoryRouter>,
    )
    await waitFor(() => expect(screen.getByText("来自 s2 的消息")).toBeInTheDocument())
  })
})
