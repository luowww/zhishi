/**
 * C2 表单组件（PluginForm）：字段渲染、必填/长度校验、提交成功/失败/重置、
 * 提交中禁用、脏数据防御、卸载 abort。
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, it, vi } from "vitest"

import { submitPluginForm } from "@/lib/api"

import { PluginForm, type PluginFormSubmitter } from "./PluginForm"

const FORM = {
  type: "form",
  title: "新增条目",
  fields: [
    { name: "word", label: "单词", type: "text", required: true, maxLength: 32 },
    { name: "meaning", label: "释义", type: "textarea", maxLength: 300 },
    { name: "goal", label: "目标", type: "number" },
    {
      name: "kind",
      label: "分类",
      type: "select",
      required: true,
      options: ["基础", "进阶"],
    },
    { name: "mastered", label: "已掌握", type: "checkbox" },
  ],
  submit: {
    label: "保存",
    route: "/form/add",
    method: "POST",
    success_text: "已保存",
    reset: true,
  },
}

function renderForm(props: { node?: unknown; submitForm?: PluginFormSubmitter } = {}) {
  return render(<PluginForm node={props.node ?? FORM} submitForm={props.submitForm} />)
}

/** 真实 Response（带 url）：submitPluginForm 会校验 res.url === 预期同源 URL。 */
function jsonResponse(path: string, data: unknown): Response {
  const res = new Response(JSON.stringify(data), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  })
  Object.defineProperty(res, "url", {
    value: `${window.location.origin}${path}`,
    configurable: true,
  })
  return res
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("PluginForm 渲染", () => {
  it("按字段类型渲染 input / textarea / number / select / checkbox", () => {
    renderForm({ submitForm: vi.fn() })

    expect(screen.getByRole("form", { name: "新增条目" })).toBeInTheDocument()
    expect(screen.getByLabelText(/单词/)).toHaveAttribute("type", "text")
    expect(screen.getByLabelText(/单词/)).toHaveAttribute("maxlength", "32")
    expect(screen.getByLabelText(/释义/).tagName).toBe("TEXTAREA")
    expect(screen.getByLabelText(/目标/)).toHaveAttribute("type", "number")
    const select = screen.getByLabelText(/分类/) as HTMLSelectElement
    expect(select.tagName).toBe("SELECT")
    // required select 默认留空（第一项是「请选择」空选项），等用户选择
    expect(select.value).toBe("")
    expect(screen.getByLabelText(/已掌握/)).toHaveAttribute("type", "checkbox")
    expect(screen.getByRole("button", { name: "保存" })).toBeEnabled()
  })

  it("没有注入 submitForm 时表单只读 + 明确提示（不假装能提交）", () => {
    renderForm()
    expect(screen.getByLabelText(/单词/)).toBeDisabled()
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled()
    expect(screen.getByText("当前环境不支持提交")).toBeInTheDocument()
  })

  it("脏数据 / 未知字段类型 / 重名 / 非法 route / 非 POST 整块跳过", () => {
    const base = FORM
    const cases = [
      { ...base, fields: [{ name: "Bad Name", label: "x", type: "text" }] },
      { ...base, fields: [{ name: "a", label: "x", type: "date" }] },
      {
        ...base,
        fields: [
          { name: "a", label: "A", type: "text" },
          { name: "a", label: "B", type: "text" },
        ],
      },
      { ...base, fields: [] },
      { ...base, fields: Array.from({ length: 11 }, (_, i) => ({
        name: `f${i}`,
        label: `F${i}`,
        type: "text",
      })) },
      { ...base, submit: { ...base.submit, route: "https://evil.example.com/x" } },
      { ...base, submit: { ...base.submit, route: "/../x" } },
      { ...base, submit: { ...base.submit, method: "GET" } },
      { ...base, submit: null },
    ]
    for (const node of cases) {
      const { container, unmount } = render(
        <PluginForm node={node} submitForm={vi.fn()} />,
      )
      expect(container.firstChild).toBeNull()
      unmount()
    }
  })
})

describe("PluginForm 校验与提交", () => {
  it("必填/必选校验在本地拦截，不发请求", async () => {
    const user = userEvent.setup()
    const submitForm = vi.fn()
    renderForm({ submitForm })

    await user.click(screen.getByRole("button", { name: "保存" }))

    expect(screen.getByText("请填写「单词」")).toBeInTheDocument()
    expect(screen.getByText("请选择「分类」")).toBeInTheDocument()
    expect(submitForm).not.toHaveBeenCalled()
  })

  it("收集扁平提交体并展示成功文案，成功后按 reset 清空", async () => {
    const user = userEvent.setup()
    const submitForm = vi.fn().mockResolvedValue({ ok: true })
    renderForm({ submitForm })

    await user.type(screen.getByLabelText(/单词/), "apple")
    await user.type(screen.getByLabelText(/释义/), "苹果")
    await user.type(screen.getByLabelText(/目标/), "3")
    await user.selectOptions(screen.getByLabelText(/分类/), "进阶")
    await user.click(screen.getByLabelText(/已掌握/))
    await user.click(screen.getByRole("button", { name: "保存" }))

    await waitFor(() =>
      expect(submitForm).toHaveBeenCalledWith(
        "/form/add",
        {
          word: "apple",
          meaning: "苹果",
          goal: 3,
          kind: "进阶",
          mastered: true,
        },
        expect.objectContaining({ signal: expect.anything() }),
      ),
    )
    expect(await screen.findByRole("status")).toHaveTextContent("已保存")
    // reset=true：文本/数字清空，必选 select 回到「请选择」，checkbox 取消
    expect(screen.getByLabelText(/单词/)).toHaveValue("")
    expect(screen.getByLabelText(/目标/)).toHaveValue(null)
    expect((screen.getByLabelText(/分类/) as HTMLSelectElement).value).toBe("")
    expect(screen.getByLabelText(/已掌握/)).not.toBeChecked()
  })

  it("reset 默认 false：成功后保留用户输入", async () => {
    const user = userEvent.setup()
    const submitForm = vi.fn().mockResolvedValue({ ok: true })
    renderForm({
      node: {
        type: "form",
        fields: [{ name: "word", label: "单词", type: "text" }],
        submit: { label: "提交", route: "/form/add", method: "POST" },
      },
      submitForm,
    })
    await user.type(screen.getByLabelText(/单词/), "apple")
    await user.click(screen.getByRole("button", { name: "提交" }))
    expect(await screen.findByRole("status")).toHaveTextContent("提交成功")
    expect(screen.getByLabelText(/单词/)).toHaveValue("apple")
  })

  it("失败显示服务端 detail（剥控制符/双向字符），不 alert", async () => {
    const user = userEvent.setup()
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => undefined)
    const submitForm = vi
      .fn()
      .mockRejectedValue(new Error("单词 已存在\u202E!\u200B"))
    renderForm({
      node: {
        type: "form",
        fields: [{ name: "word", label: "单词", type: "text" }],
        submit: { label: "提交", route: "/form/add", method: "POST" },
      },
      submitForm,
    })

    await user.type(screen.getByLabelText(/单词/), "apple")
    await user.click(screen.getByRole("button", { name: "提交" }))

    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent("单词 已存在!")
    expect(document.body.textContent).not.toContain("\u202e")
    expect(document.body.textContent).not.toContain("\u200b")
    expect(alertSpy).not.toHaveBeenCalled()
  })

  it("提交中按钮禁用并显示 loading，结束后恢复", async () => {
    const user = userEvent.setup()
    let resolveSubmit: (value: unknown) => void = () => undefined
    const submitForm = vi.fn(
      () => new Promise<unknown>((resolve) => {
        resolveSubmit = resolve
      }),
    )
    renderForm({
      node: {
        type: "form",
        fields: [{ name: "word", label: "单词", type: "text" }],
        submit: { label: "提交", route: "/form/add", method: "POST" },
      },
      submitForm,
    })

    await user.type(screen.getByLabelText(/单词/), "apple")
    await user.click(screen.getByRole("button", { name: "提交" }))
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "提交" })).toBeDisabled(),
    )
    resolveSubmit({ ok: true })
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "提交" })).toBeEnabled(),
    )
  })

  it("过长的字段值被本地长度校验拦下", async () => {
    const user = userEvent.setup()
    const submitForm = vi.fn()
    renderForm({
      node: {
        type: "form",
        fields: [
          { name: "word", label: "单词", type: "text", maxLength: 5 },
        ],
        submit: { label: "提交", route: "/form/add", method: "POST" },
      },
      submitForm,
    })
    // jsdom 的 maxlength 会阻止 userEvent 输入超长内容；这里用 change 事件模拟
    // 「粘贴/程序写入超长值」，验证组件自己的长度校验（第二道防线）。
    fireEvent.change(screen.getByLabelText(/单词/), {
      target: { value: "abcdefgh" },
    })
    await user.click(screen.getByRole("button", { name: "提交" }))
    expect(screen.getByText("「单词」最多 5 个字符")).toBeInTheDocument()
    expect(submitForm).not.toHaveBeenCalled()
  })

  it("非必选 select 默认「未选择」且不发送该键；选中后才发送", async () => {
    const user = userEvent.setup()
    const submitForm = vi.fn().mockResolvedValue({ ok: true })
    renderForm({
      node: {
        type: "form",
        fields: [
          { name: "word", label: "单词", type: "text" },
          {
            name: "kind",
            label: "分类",
            type: "select",
            options: ["基础", "进阶"],
          },
        ],
        submit: { label: "提交", route: "/form/add", method: "POST", reset: true },
      },
      submitForm,
    })

    const select = screen.getByLabelText(/分类/) as HTMLSelectElement
    expect(select.value).toBe("")
    expect(screen.getByText("未选择")).toBeInTheDocument()

    await user.type(screen.getByLabelText(/单词/), "apple")
    await user.click(screen.getByRole("button", { name: "提交" }))
    await waitFor(() =>
      expect(submitForm).toHaveBeenLastCalledWith(
        "/form/add",
        { word: "apple" },
        expect.objectContaining({ signal: expect.anything() }),
      ),
    )

    // 选中后正常发送；reset 后回到「未选择」
    await user.selectOptions(screen.getByLabelText(/分类/), "进阶")
    await user.type(screen.getByLabelText(/单词/), "pear")
    await user.click(screen.getByRole("button", { name: "提交" }))
    await waitFor(() =>
      expect(submitForm).toHaveBeenLastCalledWith(
        "/form/add",
        { word: "pear", kind: "进阶" },
        expect.objectContaining({ signal: expect.anything() }),
      ),
    )
    expect((screen.getByLabelText(/分类/) as HTMLSelectElement).value).toBe("")
  })

  it("失败显示的 detail 会剥离 ALM/软连字符/word joiner 等不可见字符", async () => {
    const user = userEvent.setup()
    const submitForm = vi
      .fn()
      .mockRejectedValue(new Error("错误\u061c信息\u00ad!\u2060"))
    renderForm({
      node: {
        type: "form",
        fields: [{ name: "word", label: "单词", type: "text" }],
        submit: { label: "提交", route: "/form/add", method: "POST" },
      },
      submitForm,
    })
    await user.type(screen.getByLabelText(/单词/), "apple")
    await user.click(screen.getByRole("button", { name: "提交" }))

    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent("错误信息!")
    for (const char of ["\u061c", "\u00ad", "\u2060"]) {
      expect(document.body.textContent).not.toContain(char)
    }
  })

  it("与真实 submitPluginForm 组合：同源 POST + 自定义 form 头到达 fetch（P3-7）", async () => {
    const user = userEvent.setup()
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse("/api/v1/plugins/demo/form/add", { ok: true }))
    vi.stubGlobal("fetch", fetchMock)

    render(
      <PluginForm
        node={{
          type: "form",
          fields: [{ name: "word", label: "单词", type: "text" }],
          submit: {
            label: "提交",
            route: "/form/add",
            method: "POST",
            success_text: "已提交",
          },
        }}
        submitForm={(route, values, options) =>
          submitPluginForm("demo", route, values, options)
        }
      />,
    )

    await user.type(screen.getByLabelText(/单词/), "apple")
    await user.click(screen.getByRole("button", { name: "提交" }))
    expect(await screen.findByRole("status")).toHaveTextContent("已提交")

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(`${window.location.origin}/api/v1/plugins/demo/form/add`)
    expect(init.method).toBe("POST")
    expect((init.headers as Record<string, string>)["X-Zhishi-Plugin-Form"]).toBe("1")
    expect(JSON.parse(String(init.body))).toEqual({ word: "apple" })
  })

  it("卸载时 abort 在途请求，迟到响应不再 setState", async () => {
    const user = userEvent.setup()
    let captured: AbortSignal | undefined
    const submitForm = vi.fn((_route: string, _values: unknown, options?: { signal?: AbortSignal }) => {
      captured = options?.signal
      return new Promise(() => undefined) // 永不 settle：模拟挂起
    })
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const { unmount } = renderForm({
      node: {
        type: "form",
        fields: [{ name: "word", label: "单词", type: "text" }],
        submit: { label: "提交", route: "/form/add", method: "POST" },
      },
      submitForm,
    })

    await user.type(screen.getByLabelText(/单词/), "apple")
    await user.click(screen.getByRole("button", { name: "提交" }))
    await waitFor(() => expect(submitForm).toHaveBeenCalled())
    expect(captured?.aborted).toBe(false)
    unmount()
    expect(captured?.aborted).toBe(true)
    expect(consoleError).not.toHaveBeenCalled()
  })
})
