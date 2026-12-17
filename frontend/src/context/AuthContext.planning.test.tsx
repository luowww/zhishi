import { act, renderHook, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { usePlanningIdentity } from "@/features/calendar/calendarModel"
import { AuthProvider, useAuth } from "./AuthContext"

const mocks = vi.hoisted(() => ({ status: vi.fn(), profile: vi.fn() }))
vi.mock("@/lib/api", async (original) => ({
  ...await original<typeof import("@/lib/api")>(),
  isServerConfigured: () => true,
  authApi: { status: mocks.status },
  profileApi: { get: mocks.profile },
}))
vi.mock("@/hooks/usePageSync", () => ({ invalidateZhixuLoginCache: vi.fn() }))

afterEach(() => vi.unstubAllGlobals())

it("probes anew when the authenticated account changes A → B → A", async () => {
  let username = "A"
  mocks.status.mockImplementation(async () => ({ configured: true, authenticated: true, username }))
  mocks.profile.mockResolvedValue({ nickname: "学习者" })
  const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ items: [] })).mockResolvedValueOnce(Response.json({ items: [] }))
  vi.stubGlobal("fetch", fetch)
  const { result } = renderHook(() => ({ ...usePlanningIdentity(), refreshAuth: useAuth().refreshAuth }), {
    wrapper: ({ children }: { children: ReactNode }) => <AuthProvider>{children}</AuthProvider>,
  })
  await waitFor(() => expect(result.current.account).toBe("A"))
  const original = result.current.api!
  await expect(original.getReminders()).rejects.toMatchObject({ kind: "unavailable" })
  await expect(original.getReminders()).rejects.toMatchObject({ kind: "unavailable" })
  for (const account of ["B", "A"]) {
    username = account
    await act(async () => { await result.current.refreshAuth() })
    expect(result.current.account).toBe(account)
    await expect(result.current.api!.getReminders()).resolves.toMatchObject({ items: [] })
  }
  expect(original.isCurrent()).toBe(false)
  expect(fetch).toHaveBeenCalledTimes(3)
})
