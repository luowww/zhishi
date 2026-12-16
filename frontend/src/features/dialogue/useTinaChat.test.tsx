import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ApiError, chatApi, pluginUiApi } from "@/lib/api"
import { useTinaChat } from "./useTinaChat"

const sessionId = "tina-session"
const history = { messages: [{ id: "m1", role: "user", content: "继续学习" }] }

beforeEach(() => {
  vi.spyOn(pluginUiApi, "listSkills").mockResolvedValue({ skills: [] })
})

afterEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("useTinaChat 会话恢复", () => {
  it.each([true, false])("删除成功后清除缓存，删除时会话打开：%s", async (active) => {
    vi.spyOn(chatApi, "getHistory").mockResolvedValue(history)
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ deleted: true })))
    const { result, unmount } = renderHook(useTinaChat)
    await act(() => result.current.loadSession(sessionId))
    if (!active) act(() => result.current.startNew())
    expect(result.current.lastConversation?.sessionId).toBe(sessionId)

    await act(async () => { await chatApi.deleteSession(sessionId) })

    expect(result.current.sessionId).toBeNull()
    expect(result.current.messages).toEqual([])
    expect(result.current.lastConversation).toBeNull()
    unmount()
    expect(renderHook(useTinaChat).result.current.lastConversation).toBeNull()
  })

  it.each([
    { label: "空历史", fetchHistory: () => Promise.resolve({ messages: [] }) },
    { label: "HTTP 404", fetchHistory: () => Promise.reject(new ApiError("会话不存在", 404)) },
  ])("自动恢复遇到$label 时移除过期缓存", async ({ fetchHistory }) => {
    const getHistory = vi.spyOn(chatApi, "getHistory").mockResolvedValue(history)
    const original = renderHook(useTinaChat)
    await act(() => original.result.current.loadSession(sessionId))
    original.unmount()
    getHistory.mockImplementation(fetchHistory)

    const { result } = renderHook(useTinaChat)

    await waitFor(() => expect(result.current.lastConversation).toBeNull())
    expect(result.current.sessionId).toBeNull()
    expect(result.current.messages).toEqual([])
  })

  it("恢复暂时失败时保留重试入口，历史验证成功后才激活会话", async () => {
    const getHistory = vi.spyOn(chatApi, "getHistory").mockResolvedValueOnce(history)
    const original = renderHook(useTinaChat)
    await act(() => original.result.current.loadSession(sessionId))
    original.unmount()
    getHistory.mockRejectedValueOnce(new ApiError("服务暂不可用", 503)).mockResolvedValue(history)

    const { result } = renderHook(useTinaChat)
    expect(result.current.sessionId).toBeNull()
    expect(result.current.lastConversation?.sessionId).toBe(sessionId)

    await act(async () => result.current.restoreLast())

    expect(result.current.sessionId).toBe(sessionId)
    expect(result.current.messages[0].text).toBe("继续学习")
  })

  it("删除后忽略已经在途的恢复请求", async () => {
    const getHistory = vi.spyOn(chatApi, "getHistory").mockResolvedValueOnce(history)
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ deleted: true })))
    const original = renderHook(useTinaChat)
    await act(() => original.result.current.loadSession(sessionId))
    original.unmount()
    let resolveHistory!: (value: typeof history) => void
    getHistory.mockReturnValue(new Promise((resolve) => { resolveHistory = resolve }))
    const { result } = renderHook(useTinaChat)

    await act(async () => { await chatApi.deleteSession(sessionId) })
    await act(async () => resolveHistory(history))

    expect(result.current.sessionId).toBeNull()
    expect(result.current.lastConversation).toBeNull()
  })
})
