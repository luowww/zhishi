import { act, render, screen, fireEvent, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { UpdateCard } from "./UpdateCard"
import type { UpdateState } from "@/types/electron"

function installBridge(overrides: Record<string, unknown> = {}) {
  const bridge = {
    isElectron: true,
    getUpdateState: vi.fn<() => Promise<UpdateState>>().mockResolvedValue({
      supported: true,
      status: "up-to-date",
      currentVersion: "0.5.0",
      shellVersion: "0.5.0",
    }),
    checkForUpdates: vi.fn<() => Promise<UpdateState>>().mockResolvedValue({
      supported: true,
      status: "up-to-date",
      currentVersion: "0.5.0",
      shellVersion: "0.5.0",
    }),
    restartToUpdate: vi.fn().mockResolvedValue({ ok: true }),
    onUpdateStatus: vi.fn().mockReturnValue(() => undefined),
    ...overrides,
  }
  ;(window as unknown as { zhishi?: unknown }).zhishi = bridge
  return bridge
}

afterEach(() => {
  delete (window as unknown as { zhishi?: unknown }).zhishi
})

describe("UpdateCard", () => {
  it("非 Electron 环境不渲染", () => {
    const { container } = render(<UpdateCard />)
    expect(container).toBeEmptyDOMElement()
  })

  it("显示当前版本并响应更新事件，已下载时可重启更新", async () => {
    let onStatus: ((state: UpdateState) => void) | undefined
    const bridge = installBridge({
      getUpdateState: vi.fn().mockResolvedValue({
        supported: true,
        status: "idle",
        currentVersion: "0.5.0",
        shellVersion: "0.5.0",
      }),
      onUpdateStatus: vi.fn((handler: (state: UpdateState) => void) => {
        onStatus = handler
        return () => undefined
      }),
    })
    render(<UpdateCard />)
    expect(await screen.findByText("v0.5.0")).toBeInTheDocument()
    expect(screen.getByText("应用启动后会自动检查更新")).toBeInTheDocument()

    await waitFor(() => expect(onStatus).toBeTypeOf("function"))
    act(() => onStatus?.({
      supported: true,
      status: "ready",
      currentVersion: "0.5.0",
      latestVersion: "0.5.1",
      updateType: "frontend",
      notes: "修复若干问题",
    }))
    expect(await screen.findByText(/新版本 v0\.5\.1 已下载/)).toBeInTheDocument()
    expect(screen.getByText("修复若干问题")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "重启并更新" }))
    await waitFor(() => expect(bridge.restartToUpdate).toHaveBeenCalled())
  })

  it("点击检查更新会调用桥接并显示失败原因", async () => {
    const bridge = installBridge({
      getUpdateState: vi.fn().mockResolvedValue({
        supported: true,
        status: "idle",
        currentVersion: "0.5.0",
        shellVersion: "0.5.0",
      }),
      checkForUpdates: vi.fn().mockResolvedValue({
        supported: true,
        status: "error",
        currentVersion: "0.5.0",
        shellVersion: "0.5.0",
        error: "检查更新超时，请检查网络连接",
      }),
    })
    render(<UpdateCard />)
    fireEvent.click(await screen.findByRole("button", { name: "检查更新" }))
    await waitFor(() => expect(bridge.checkForUpdates).toHaveBeenCalledTimes(1))
    expect(await screen.findByText("更新失败：检查更新超时，请检查网络连接")).toBeInTheDocument()
  })

  it("下载中展示百分比进度", async () => {
    installBridge({
      getUpdateState: vi.fn().mockResolvedValue({
        supported: true,
        status: "downloading",
        currentVersion: "0.5.0",
        latestVersion: "0.5.2",
        progress: { received: 50, total: 100, percent: 50 },
      }),
    })
    render(<UpdateCard />)
    expect(await screen.findByText(/正在下载新版本 v0\.5\.2… 50%/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /检查更新|检查中/ })).toBeDisabled()
  })
})
