import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { UpdatePrompt } from "./UpdatePrompt"
import { SNOOZE_STORAGE_KEY } from "./updateNotes"
import type { UpdateState } from "@/types/electron"

function installBridge(initial: UpdateState, overrides: Record<string, unknown> = {}) {
  let onStatus: ((state: UpdateState) => void) | undefined
  const bridge = {
    isElectron: true,
    getUpdateState: vi.fn().mockResolvedValue(initial),
    onUpdateStatus: vi.fn((handler: (state: UpdateState) => void) => {
      onStatus = handler
      return () => undefined
    }),
    startUpdate: vi.fn().mockResolvedValue({ status: "downloading" }),
    backgroundUpdate: vi.fn().mockResolvedValue({ ok: true }),
    restartToUpdate: vi.fn().mockResolvedValue({ ok: true }),
    checkForUpdates: vi.fn().mockResolvedValue(initial),
    ...overrides,
  }
  ;(window as unknown as { zhishi?: unknown }).zhishi = bridge
  return { bridge, emit: (state: UpdateState) => act(() => onStatus?.(state)) }
}

const highlights = [
  { type: "new" as const, text: "拍照搜题支持手写公式识别" },
  { type: "fix" as const, text: "修复部分电脑上启动失败的问题" },
]

afterEach(() => {
  delete (window as unknown as { zhishi?: unknown }).zhishi
})

describe("UpdatePrompt", () => {
  it("发现整包更新时展示结构化说明与标签，点立即更新调用 startUpdate", async () => {
    const { bridge } = installBridge({
      supported: true,
      status: "available",
      currentVersion: "0.5.0",
      latestVersion: "0.6.0",
      updateType: "installer",
      size: 242 * 1024 * 1024,
      highlights,
    })
    render(<UpdatePrompt />)
    expect(await screen.findByText("发现新版本 v0.6.0")).toBeInTheDocument()
    expect(screen.getByText(/当前 v0\.5\.0/)).toBeInTheDocument()
    expect(screen.getByText(/242 MB/)).toBeInTheDocument()
    expect(screen.getByText("新增")).toBeInTheDocument()
    expect(screen.getByText("修复")).toBeInTheDocument()
    expect(screen.getByText("拍照搜题支持手写公式识别")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "立即更新" }))
    await waitFor(() => expect(bridge.startUpdate).toHaveBeenCalledTimes(1))
  })

  it("稍后提醒后按版本静默 24 小时，同一版本再次广播不再弹出", async () => {
    const state: UpdateState = {
      supported: true,
      status: "available",
      currentVersion: "0.5.0",
      latestVersion: "0.6.0",
      updateType: "installer",
      highlights,
    }
    const { emit } = installBridge(state)
    render(<UpdatePrompt />)
    expect(await screen.findByText("发现新版本 v0.6.0")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "稍后提醒" }))
    await waitFor(() => expect(screen.queryByText("发现新版本 v0.6.0")).not.toBeInTheDocument())
    expect(localStorage.getItem(SNOOZE_STORAGE_KEY)).toContain("0.6.0")

    emit({ ...state })
    expect(screen.queryByText("发现新版本 v0.6.0")).not.toBeInTheDocument()

    emit({ ...state, latestVersion: "0.6.1" })
    expect(await screen.findByText("发现新版本 v0.6.1")).toBeInTheDocument()
  })

  it("没有 highlights 但有 notes 时按行展示；都没有时显示内置通用文案", async () => {
    const { bridge, emit } = installBridge({
      supported: true,
      status: "ready",
      currentVersion: "0.5.0",
      latestVersion: "0.5.1",
      updateType: "frontend",
      notes: "修复若干问题\n优化启动速度",
    })
    render(<UpdatePrompt />)
    expect(await screen.findByText("新版本 v0.5.1 已就绪")).toBeInTheDocument()
    expect(screen.getByText("修复若干问题")).toBeInTheDocument()
    expect(screen.getByText("优化启动速度")).toBeInTheDocument()
    expect(screen.queryByText("新增")).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "立即重启并更新" }))
    await waitFor(() => expect(bridge.restartToUpdate).toHaveBeenCalledTimes(1))

    emit({
      supported: true,
      status: "ready",
      currentVersion: "0.5.0",
      latestVersion: "0.5.2",
      updateType: "frontend",
    })
    expect(await screen.findByText("新版本 v0.5.2 已就绪")).toBeInTheDocument()
    expect(screen.getByText(/本次更新包含界面与功能改进 v0\.5\.2/)).toBeInTheDocument()
  })

  it("整包下载中显示进度并可转后台下载；后台后弹窗关闭", async () => {
    const { bridge, emit } = installBridge({
      supported: true,
      status: "available",
      currentVersion: "0.5.0",
      latestVersion: "0.6.0",
      updateType: "installer",
      size: 100 * 1024 * 1024,
    })
    render(<UpdatePrompt />)
    expect(await screen.findByText("发现新版本 v0.6.0")).toBeInTheDocument()

    emit({
      supported: true,
      status: "downloading",
      currentVersion: "0.5.0",
      latestVersion: "0.6.0",
      updateType: "installer",
      progress: { received: 62 * 1024 * 1024, total: 100 * 1024 * 1024, percent: 62 },
    })
    expect(await screen.findByText("正在下载 v0.6.0")).toBeInTheDocument()
    expect(screen.getByText("62%")).toBeInTheDocument()
    expect(screen.getByText("62.0 MB / 100 MB")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "后台下载" }))
    await waitFor(() => expect(bridge.backgroundUpdate).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(screen.queryByText("正在下载 v0.6.0")).not.toBeInTheDocument(),
    )
  })

  it("前端/运行时小包静默下载不弹窗打断", async () => {
    installBridge({
      supported: true,
      status: "downloading",
      currentVersion: "0.5.0",
      latestVersion: "0.5.1",
      updateType: "frontend",
      progress: { received: 50, total: 100, percent: 50 },
    })
    render(<UpdatePrompt />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.queryByText("正在下载 v0.5.1")).not.toBeInTheDocument()
  })

  it("整包下载完成后的就绪态使用安装并重启按钮，点击调用 restartToUpdate", async () => {
    const { bridge } = installBridge({
      supported: true,
      status: "ready",
      currentVersion: "0.5.0",
      latestVersion: "0.6.0",
      updateType: "installer",
      highlights,
    })
    render(<UpdatePrompt />)
    expect(await screen.findByText("更新 v0.6.0 已下载完成")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "立即安装并重启" }))
    await waitFor(() => expect(bridge.restartToUpdate).toHaveBeenCalledTimes(1))
  })

  it("有历史版本时可打开更新日志，跨版本展示变更", async () => {
    installBridge({
      supported: true,
      status: "available",
      currentVersion: "0.5.0",
      latestVersion: "0.6.0",
      updateType: "installer",
      highlights,
      releases: [
        { version: "0.6.0", date: "2026-12-30", highlights },
        {
          version: "0.5.1",
          date: "2026-12-01",
          highlights: [{ type: "improve", text: "对话响应更快" }],
        },
      ],
    })
    render(<UpdatePrompt />)
    expect(await screen.findByText("发现新版本 v0.6.0")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: /查看完整更新日志/ }))
    expect(await screen.findByText("更新日志")).toBeInTheDocument()
    expect(screen.getByText("v0.5.1")).toBeInTheDocument()
    expect(screen.getByText("对话响应更快")).toBeInTheDocument()
  })

  it("弹窗打开时下载失败展示错误，点知道了关闭", async () => {
    const { emit } = installBridge({
      supported: true,
      status: "available",
      currentVersion: "0.5.0",
      latestVersion: "0.6.0",
      updateType: "installer",
    })
    render(<UpdatePrompt />)
    expect(await screen.findByText("发现新版本 v0.6.0")).toBeInTheDocument()

    emit({
      supported: true,
      status: "downloading",
      currentVersion: "0.5.0",
      latestVersion: "0.6.0",
      updateType: "installer",
      progress: { received: 0, total: 100, percent: 0 },
    })
    expect(await screen.findByText("正在下载 v0.6.0")).toBeInTheDocument()

    emit({
      supported: true,
      status: "error",
      currentVersion: "0.5.0",
      latestVersion: "0.6.0",
      updateType: "installer",
      error: "下载更新失败：HTTP 500",
    })
    expect(await screen.findByText("更新失败")).toBeInTheDocument()
    expect(screen.getByText("下载更新失败：HTTP 500")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "知道了" }))
    await waitFor(() => expect(screen.queryByText("更新失败")).not.toBeInTheDocument())
  })

  it("非 Electron/Android 环境不渲染", async () => {
    const { container } = render(<UpdatePrompt />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(container).toBeEmptyDOMElement()
  })
})
