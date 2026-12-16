import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createPlanningApi, resetPlanningCapability } from "./planningApi"
import { clearApiBase, setApiBase } from "./api"

const fetchMock = vi.fn<typeof fetch>()
let api: ReturnType<typeof createPlanningApi>
const plan = () => api.getPlan("2026-12-14", "2026-12-20")

beforeEach(() => {
  resetPlanningCapability()
  api = createPlanningApi("learner")
  fetchMock.mockReset()
  vi.stubGlobal("fetch", fetchMock)
})
afterEach(() => vi.unstubAllGlobals())

describe("planning API", () => {
  it.each([404, 501, 200])("caches unavailable responses (%s) by account and resets", async (status) => {
    fetchMock.mockImplementation(async () => new Response("<html></html>", { status }))
    await expect(plan()).rejects.toMatchObject({ kind: "unavailable" })
    await expect(plan()).rejects.toMatchObject({ kind: "unavailable" })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await expect(createPlanningApi("other").getReminders()).rejects.toMatchObject({ kind: "unavailable" })
    resetPlanningCapability()
    await expect(plan()).rejects.toMatchObject({ name: "AbortError" })
    api = createPlanningApi("learner")
    await expect(plan()).rejects.toMatchObject({ kind: "unavailable" })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it("keeps network and server errors retryable", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(new Response("<html>Gateway error</html>", { status: 502 }))
      .mockResolvedValueOnce(Response.json({ items: [] }))
    await expect(api.getReminders()).rejects.toMatchObject({ kind: "transient" })
    await expect(api.getReminders()).rejects.toMatchObject({ kind: "transient" })
    await expect(api.getReminders()).resolves.toMatchObject({ items: [] })
  })

  it("probes again after switching API bases", async () => {
    fetchMock.mockImplementation(async () => new Response(null, { status: 404 }))
    await expect(plan()).rejects.toMatchObject({ kind: "unavailable" })
    setApiBase("http://study-server.example")
    await expect(plan()).rejects.toMatchObject({ name: "AbortError" })
    api = createPlanningApi("learner")
    await expect(plan()).rejects.toMatchObject({ kind: "unavailable" })
    expect(fetchMock).toHaveBeenLastCalledWith(expect.stringMatching(/^http:\/\/study-server\.example\/api/), expect.anything())
    clearApiBase()
    api = createPlanningApi("learner")
    await expect(plan()).rejects.toMatchObject({ kind: "unavailable" })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it("normalizes missing collections and rejects malformed JSON payloads without caching them", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ days: [null] }))
      .mockResolvedValueOnce(Response.json({ version: 12, today: "2026-12-15", timezone: "Asia/Shanghai", day_boundary_hour: 4,
        days: [{ date: "2026-12-15" }] }))
    await expect(plan()).rejects.toMatchObject({ kind: "invalid" })
    await expect(plan()).resolves.toMatchObject({ days: [{ tasks: [], deferred_out_traces: [] }] })
  })

  it.each([[409, "PLAN_VERSION_CONFLICT", "conflict"], [410, "PREVIEW_EXPIRED", "expired"]] as const)(
    "preserves %s and sends the confirmation key", async (status, code, kind) => {
      fetchMock.mockResolvedValueOnce(Response.json({ code, detail: "Try again" }, { status }))
      await expect(api.confirmPreview("preview/id", { expected_version: 12, selected_change_ids: ["a"] }, "confirm-key"))
        .rejects.toMatchObject({ status, code, kind })
      expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/preview\/preview%2Fid\/confirm$/), expect.objectContaining({
        headers: expect.objectContaining({ "Idempotency-Key": "confirm-key" }), credentials: "include", method: "POST",
      }))
    },
  )
})

it("keeps planning available after uncoded resource 404s", async () => {
  const valid = () => Response.json({ version: 12, today: "2026-12-15", timezone: "Asia/Shanghai", day_boundary_hour: 4 })
  fetchMock.mockResolvedValueOnce(valid()).mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ detail: "Not found" }, { status: 404 })).mockResolvedValueOnce(valid())
  await expect(plan()).resolves.toMatchObject({ version: 12 })
  await expect(api.patchPlanTask("missing", { locked: true, expected_version: 12 })).rejects.toMatchObject({ kind: "invalid", status: 404 })
  await expect(api.confirmPreview("missing", { expected_version: 12 }, "confirm")).rejects.toMatchObject({ kind: "invalid", status: 404 })
  await expect(plan()).resolves.toMatchObject({ version: 12 })
})

it("ignores a stale negative probe after the planning generation resets", async () => {
  let finish!: (response: Response) => void
  fetchMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
  const pending = plan()
  resetPlanningCapability()
  api = createPlanningApi("learner")
  finish(new Response(null, { status: 404 }))
  await expect(pending).rejects.toMatchObject({ name: "AbortError" })
  fetchMock.mockResolvedValueOnce(Response.json({ version: 13, today: "2026-12-15", timezone: "Asia/Shanghai", day_boundary_hour: 4 }))
  await expect(plan()).resolves.toMatchObject({ version: 13 })
})
