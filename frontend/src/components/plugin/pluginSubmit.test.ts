/**
 * C2 表单提交加载器（frontend/src/lib/api.ts 的 submitPluginForm）。
 *
 * 覆盖安全边界：pluginId/route/提交体白名单、只 POST、同源 + credentials、
 * 不跟随重定向、8s 总超时（含 body 阶段）、成功 body 流式 64KB 上限、
 * 错误 body 8KB 上限、204/空响应、错误响应/非 JSON/网络失败的可读错误、
 * 401 派发 UNAUTHORIZED_EVENT、外层 signal 取消。
 */
import { afterEach, describe, expect, it, vi } from "vitest"

import { submitPluginForm, UNAUTHORIZED_EVENT } from "@/lib/api"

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

function chunk(size: number, fill = 120): Uint8Array {
  return new Uint8Array(size).fill(fill)
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe("submitPluginForm", () => {
  it("同源 JSON POST + credentials include + redirect error，返回解析后的 JSON", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse("/api/v1/plugins/page-demo/form/add", { ok: true }))
    vi.stubGlobal("fetch", fetchMock)

    const data = await submitPluginForm("page-demo", "/form/add", {
      word: "apple",
      goal: 3,
      mastered: true,
    })

    expect(data).toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe(`${ORIGIN}/api/v1/plugins/page-demo/form/add`)
    expect(init).toMatchObject({
      method: "POST",
      credentials: "include",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Zhishi-Plugin-Form": "1",
      },
    })
    expect(JSON.parse(String(init.body))).toEqual({
      word: "apple",
      goal: 3,
      mastered: true,
    })
  })

  it("非法 pluginId / route / 提交体直接拒绝，不发请求", async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)

    for (const pluginId of ["", "..", "a/b", "UPPER", "a".repeat(65), null, 42]) {
      await expect(
        submitPluginForm(pluginId as never, "/form/add", { word: "x" }),
      ).rejects.toThrow("插件 id 不合法")
    }
    for (const route of [
      "",
      "form/add",
      "//evil.example.com/x",
      "https://evil.example.com/x",
      "/../x",
      "/./x",
      "/a/./b",
      "/form/add?x=1",
      "/form/add#frag",
      "/form/add\\x",
      "/form add",
    ]) {
      await expect(
        submitPluginForm("demo", route, { word: "x" }),
      ).rejects.toThrow("地址不合法")
    }
    // 字段名白名单 / 保留名 / 值类型 / 数量 / 大小
    await expect(
      submitPluginForm("demo", "/form/add", { Bad: "x" } as never),
    ).rejects.toThrow("字段名不合法")
    await expect(
      submitPluginForm("demo", "/form/add", { ["__proto__"]: "x" } as never),
    ).rejects.toThrow("字段名不合法")
    await expect(
      submitPluginForm("demo", "/form/add", { word: { nested: 1 } } as never),
    ).rejects.toThrow("只支持字符串/数字/布尔")
    await expect(
      submitPluginForm("demo", "/form/add", { goal: Number.POSITIVE_INFINITY }),
    ).rejects.toThrow("有限值")
    await expect(
      submitPluginForm(
        "demo",
        "/form/add",
        Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`f${i}`, "x"])),
      ),
    ).rejects.toThrow("最多 10 个字段")
    await expect(
      submitPluginForm("demo", "/form/add", { ["a".repeat(33)]: "x" } as never),
    ).rejects.toThrow("字段名不合法")
    await expect(
      submitPluginForm("demo", "/form/add", { word: "x".repeat(2001) }),
    ).rejects.toThrow("字段值过长")
    expect(fetchMock).not.toHaveBeenCalled()

    // 合法边界（10 字段 / 2000 字）可以提交
    fetchMock.mockResolvedValue(
      jsonResponse("/api/v1/plugins/demo/form/add", { ok: true }),
    )
    await expect(
      submitPluginForm("demo", "/form/add", { word: "x".repeat(2000) }),
    ).resolves.toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: "POST" })
  })

  it("64KB 上限自洽：10 字段 × 2000 字符可提交，超限文案带大小/上限", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse("/api/v1/plugins/demo/form/add", { ok: true }),
    )
    vi.stubGlobal("fetch", fetchMock)

    // P2-3：10 × 2000 个中文（UTF-8 3 字节）≈60KB，旧 16KB 上限会误杀合法输入
    const legal = Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [`f${i}`, "中".repeat(2000)]),
    )
    await expect(submitPluginForm("demo", "/form/add", legal)).resolves.toEqual({
      ok: true,
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // 控制字符在 JSON 里会被转义成 6 字节（\u0001）→ 10×2000 会超过 64KB；
    // 前端在发请求前拒绝，文案带出实际大小/上限（便于用户知道删多少）。
    const tooBig = Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [`f${i}`, "\u0001".repeat(2000)]),
    )
    await expect(submitPluginForm("demo", "/form/add", tooBig)).rejects.toThrow(
      /表单内容过大（\d+ 字节，上限 64KB）/,
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("响应发生重定向 / URL 非预期时拒绝", async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)

    fetchMock.mockResolvedValueOnce(
      responseWith("/api/v1/plugins/demo/form/add", JSON.stringify({ ok: true }), {
        status: 200,
        redirected: true,
      }),
    )
    await expect(
      submitPluginForm("demo", "/form/add", { word: "x" }),
    ).rejects.toThrow("不允许重定向")

    fetchMock.mockResolvedValueOnce(
      responseWith("/api/v1/system/secret", JSON.stringify({ secret: true })),
    )
    await expect(
      submitPluginForm("demo", "/form/add", { word: "x" }),
    ).rejects.toThrow("意外的地址")
  })

  it("非 2xx 抛后端 detail（表单内展示）；401 派发未登录事件", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        responseWith(
          "/api/v1/plugins/demo/form/add",
          JSON.stringify({ detail: "单词 已存在" }),
          { status: 400 },
        ),
      )
      .mockResolvedValueOnce(
        responseWith("/api/v1/plugins/demo/form/add", "oops", { status: 500 }),
      )
    vi.stubGlobal("fetch", fetchMock)

    await expect(
      submitPluginForm("demo", "/form/add", { word: "x" }),
    ).rejects.toThrow("已存在")
    await expect(
      submitPluginForm("demo", "/form/add", { word: "x" }),
    ).rejects.toThrow("HTTP 500")

    const listener = vi.fn()
    window.addEventListener(UNAUTHORIZED_EVENT, listener)
    try {
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(
            responseWith("/api/v1/plugins/demo/form/add", JSON.stringify({ detail: "未登录" }), {
              status: 401,
            }),
          ),
      )
      await expect(
        submitPluginForm("demo", "/form/add", { word: "x" }),
      ).rejects.toThrow("未登录")
      expect(listener).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener(UNAUTHORIZED_EVENT, listener)
    }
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
    const res = responseWith("/api/v1/plugins/demo/form/add", stream, { status: 500 })
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(res))

    await expect(
      submitPluginForm("demo", "/form/add", { word: "x" }),
    ).rejects.toThrow("HTTP 500")
    expect(pulled.length).toBeLessThanOrEqual(4)
  })

  it("非 JSON 响应 / 204 / 空响应体", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(responseWith("/api/v1/plugins/demo/form/add", "<html>"))
        .mockResolvedValueOnce(responseWith("/api/v1/plugins/demo/form/add", null, { status: 204 }))
        .mockResolvedValueOnce(responseWith("/api/v1/plugins/demo/form/add", "")),
    )
    await expect(
      submitPluginForm("demo", "/form/add", { word: "x" }),
    ).rejects.toThrow("不是 JSON")
    await expect(
      submitPluginForm("demo", "/form/add", { word: "x" }),
    ).resolves.toBeNull()
    await expect(
      submitPluginForm("demo", "/form/add", { word: "x" }),
    ).resolves.toBeNull()
  })

  it("Content-Length 超过 64KB 时早失败", async () => {
    const res = responseWith("/api/v1/plugins/demo/form/add", JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-length": String(80 * 1024) },
    })
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(res))
    await expect(
      submitPluginForm("demo", "/form/add", { word: "x" }),
    ).rejects.toThrow("响应过大")
  })

  it("流式 body 累计超过 64KB 时中止", async () => {
    const chunks = Array.from({ length: 3 }, () => chunk(32 * 1024))
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunks.length === 0) {
          controller.close()
          return
        }
        controller.enqueue(chunks.shift())
      },
    })
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(responseWith("/api/v1/plugins/demo/form/add", stream)),
    )
    await expect(
      submitPluginForm("demo", "/form/add", { word: "x" }),
    ).rejects.toThrow("响应过大")
  })

  it("响应头到了但 body 挂起：8s 后超时（定时器覆盖 body 读取）", async () => {
    vi.useFakeTimers()
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => undefined)
      },
    })
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(responseWith("/api/v1/plugins/demo/form/add", stream)),
    )

    const pending = expect(
      submitPluginForm("demo", "/form/add", { word: "x" }),
    ).rejects.toThrow("超时")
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
      submitPluginForm("demo", "/form/add", { word: "x" }, { signal: controller.signal }),
    ).rejects.toThrow("已取消")
    controller.abort()
    await pending
  })

  it("网络失败给可读错误", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")))
    await expect(
      submitPluginForm("demo", "/form/add", { word: "x" }),
    ).rejects.toThrow("检查网络")
  })
})
