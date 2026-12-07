/**
 * C2 动态数据源加载器（frontend/src/lib/api.ts 的 loadPluginSource）。
 *
 * 覆盖安全边界：pluginId/route/params 白名单、只 GET、同源 + credentials、
 * 不跟随重定向、8s 总超时（含 body 阶段）、成功 body 流式 256KB 上限、
 * 错误 body 8KB 上限、错误响应/非 JSON/网络失败的可读错误。
 */
import { afterEach, describe, expect, it, vi } from "vitest"

import { isSafePluginSourceRoute, loadPluginSource } from "@/lib/api"

const ORIGIN = window.location.origin

/** 构造一个带 url 的 Response（真实 fetch 会设置 url；jsdom 的 Response 默认空串）。 */
function responseWith(
  path: string,
  body: BodyInit | null,
  init: ResponseInit & { redirected?: boolean } = {},
): Response {
  const res = new Response(body, init)
  Object.defineProperty(res, "url", {
    value: `${ORIGIN}${path}`,
    configurable: true,
  })
  if (init.redirected) {
    Object.defineProperty(res, "redirected", { value: true, configurable: true })
  }
  return res
}

function jsonResponse(path: string, data: unknown, init: ResponseInit = {}) {
  return responseWith(path, JSON.stringify(data), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  })
}

/** 一个可控的字节流：chunks 依次吐出；never 时永不结束（模拟 body 挂起）。 */
function byteStream(chunks: Uint8Array[], opts: { never?: boolean } = {}) {
  let index = 0
  let pulls = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++
      if (opts.never) return new Promise<void>(() => undefined)
      if (index >= chunks.length) {
        controller.close()
        return
      }
      controller.enqueue(chunks[index++])
    },
  })
  return { stream, pulls: () => pulls }
}

function chunk(size: number, fill = 120): Uint8Array {
  return new Uint8Array(size).fill(fill)
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe("isSafePluginSourceRoute", () => {
  it("只接受插件自己的相对路径", () => {
    for (const route of ["/words", "/words/abc", "/a_b/c-d.e", "/"]) {
      expect(isSafePluginSourceRoute(route)).toBe(true)
    }
  })

  it("拒绝协议/域名/路径穿越/反斜杠/查询串/空白/点段", () => {
    for (const route of [
      "words",
      "//evil.example.com/words",
      "https://evil.example.com/words",
      "http://evil.example.com/words",
      "/../other",
      "/./items",
      "/a/./b",
      "/words?limit=1",
      "/words#frag",
      "/words\\x",
      "/wo rds",
      " /words",
      "",
    ]) {
      expect(isSafePluginSourceRoute(route)).toBe(false)
    }
    expect(isSafePluginSourceRoute(null)).toBe(false)
    expect(isSafePluginSourceRoute(42)).toBe(false)
  })
})

describe("loadPluginSource", () => {
  it("同源 GET + credentials include + redirect error，返回解析后的 JSON", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse("/api/v1/plugins/page-demo/items", { ok: true }))
    vi.stubGlobal("fetch", fetchMock)

    const data = await loadPluginSource("page-demo", "/items")

    expect(data).toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe(`${ORIGIN}/api/v1/plugins/page-demo/items`)
    expect(init).toMatchObject({
      method: "GET",
      credentials: "include",
      redirect: "error",
    })
  })

  it("params 校验后拼成 URLSearchParams", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse("/api/v1/plugins/demo/words?limit=100&q=abc", []))
    vi.stubGlobal("fetch", fetchMock)
    await loadPluginSource("demo", "/words", "GET", {
      params: { limit: "100", q: "abc" },
    })
    expect(fetchMock.mock.calls[0][0]).toBe(
      `${ORIGIN}/api/v1/plugins/demo/words?limit=100&q=abc`,
    )
  })

  it("非法 pluginId / route / method / params 直接拒绝，不发请求", async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)

    for (const pluginId of ["", "..", "a/b", "UPPER", "a".repeat(65), null, 42]) {
      await expect(loadPluginSource(pluginId as never, "/words")).rejects.toThrow(
        "插件 id 不合法",
      )
    }
    await expect(
      loadPluginSource("demo", "https://evil.example.com/words"),
    ).rejects.toThrow("地址不合法")
    await expect(loadPluginSource("demo", "/./items")).rejects.toThrow("地址不合法")
    await expect(loadPluginSource("demo", "/worls/../words")).rejects.toThrow("地址不合法")
    await expect(loadPluginSource("demo", "/words", "POST")).rejects.toThrow("只支持 GET")
    await expect(
      loadPluginSource("demo", "/words", "GET", {
        params: { a: "1", b: "2", c: "3", d: "4", e: "5", f: "6" },
      }),
    ).rejects.toThrow("最多 5 个")
    await expect(
      loadPluginSource("demo", "/words", "GET", { params: { "bad key": "1" } }),
    ).rejects.toThrow("参数不合法")
    await expect(
      loadPluginSource("demo", "/words", "GET", { params: { limit: "has space" } }),
    ).rejects.toThrow("参数不合法")
    await expect(
      loadPluginSource("demo", "/words", "GET", { params: { limit: 100 as never } }),
    ).rejects.toThrow("参数不合法")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("响应发生重定向 / URL 非预期时拒绝（不把插件前缀外的数据当插件数据）", async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)

    // redirect:"error" 已在浏览器层阻止；这里模拟被绕过后的防御分支
    fetchMock.mockResolvedValueOnce(
      responseWith("/api/v1/plugins/demo/words", JSON.stringify({ ok: true }), {
        status: 200,
        redirected: true,
      }),
    )
    await expect(loadPluginSource("demo", "/words")).rejects.toThrow("不允许重定向")
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: "error" })

    fetchMock.mockResolvedValueOnce(
      responseWith("/api/v1/system/secret", JSON.stringify({ secret: true }), {
        status: 200,
      }),
    )
    await expect(loadPluginSource("demo", "/words")).rejects.toThrow("意外的地址")
  })

  it("非 2xx 抛后端 detail 或带状态码的错误", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        responseWith(
          "/api/v1/plugins/demo/words",
          JSON.stringify({ detail: "未登录" }),
          { status: 401 },
        ),
      )
      .mockResolvedValueOnce(
        responseWith("/api/v1/plugins/demo/words", "oops", { status: 500 }),
      )
    vi.stubGlobal("fetch", fetchMock)

    await expect(loadPluginSource("demo", "/words")).rejects.toThrow("未登录")
    await expect(loadPluginSource("demo", "/words")).rejects.toThrow("HTTP 500")
  })

  it("错误响应体只读 8KB（巨量 body 有界），仍报 HTTP 状态", async () => {
    const pulled: number[] = []
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled.push(1)
        if (pulled.length > 50) {
          controller.close()
          return
        }
        controller.enqueue(chunk(4096, 65))
      },
    })
    const res = responseWith("/api/v1/plugins/demo/words", stream, { status: 500 })
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(res))

    await expect(loadPluginSource("demo", "/words")).rejects.toThrow("HTTP 500")
    // 8KB 上限 → 最多读 2~3 个 4KB chunk 就取消，不会把 50 个 chunk 全读完
    expect(pulled.length).toBeLessThanOrEqual(4)
  })

  it("非 JSON 响应抛可读错误", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(responseWith("/api/v1/plugins/demo/words", "<html>")),
    )
    await expect(loadPluginSource("demo", "/words")).rejects.toThrow("不是 JSON")
  })

  it("Content-Length 超过上限时早失败", async () => {
    const res = responseWith("/api/v1/plugins/demo/words", JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-length": String(300 * 1024) },
    })
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(res))
    await expect(loadPluginSource("demo", "/words")).rejects.toThrow("响应过大")
  })

  it("流式 body 累计超过 256KB 时中止", async () => {
    const chunks = Array.from({ length: 5 }, () => chunk(64 * 1024))
    const { stream } = byteStream(chunks)
    const res = responseWith("/api/v1/plugins/demo/words", stream, { status: 200 })
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(res))

    await expect(loadPluginSource("demo", "/words")).rejects.toThrow("响应过大")
  })

  it("响应头到了但 body 挂起：8s 后超时（定时器覆盖 body 读取）", async () => {
    vi.useFakeTimers()
    const { stream } = byteStream([], { never: true })
    const res = responseWith("/api/v1/plugins/demo/words", stream, { status: 200 })
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(res))

    const pending = expect(loadPluginSource("demo", "/words")).rejects.toThrow("超时")
    await vi.advanceTimersByTimeAsync(8000)
    await pending
  })

  it("外层 signal 取消（组件卸载）时 reject 为已取消", async () => {
    const controller = new AbortController()
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
            })
          }),
      ),
    )
    const pending = expect(
      loadPluginSource("demo", "/slow", "GET", { signal: controller.signal }),
    ).rejects.toThrow("已取消")
    controller.abort()
    await pending
  })

  it("网络失败给可读错误", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")))
    await expect(loadPluginSource("demo", "/words")).rejects.toThrow("检查网络")
  })
})
