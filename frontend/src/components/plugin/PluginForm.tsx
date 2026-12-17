import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react"
import { Loader2 } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"

/**
 * C2 表单组件（``form``）：插件页面里唯一能**写**的组件。
 *
 * 页面只声明「字段描述 + 一个 POST 提交动作」，前端负责：
 *
 * - 按白名单渲染字段（text / number / textarea / select / checkbox），
 *   未知/非法字段整块跳过，不白屏；
 * - 本地必填/数字/长度校验（不做业务规则——业务规则属于插件 handler）；
 * - 通过页面宿主注入的 ``submitForm`` 同源 JSON POST 到 ``submit.route``
 *   （渲染器不拼 URL、不 import 网络层，和动态数据源的 ``loadSource`` 同一模式）；
 * - 成功/失败都显示在表单内（不 alert），失败文案剥控制符/截断后展示；
 * - 卸载时 abort 在途请求，迟到响应不再 setState。
 *
 * 提交体是**扁平 JSON** ``{字段名: 值}``，字段名与后端 ``FORM_FIELD_NAME_RE``
 * 同一套白名单；未知属性/嵌套对象在前后端都会被拒绝。
 */

/**
 * 页面表单提交函数（由页面宿主注入）。
 *
 * 宿主负责同源 URL、credentials、8s 超时、响应体上限、redirect/signal 防护；
 * 表单组件只把「本插件相对 route + 扁平值」交出去。没有注入时表单只读。
 */
export type PluginFormSubmitter = (
  route: string,
  values: Record<string, string | number | boolean>,
  options?: { signal?: AbortSignal },
) => Promise<unknown>

export type PluginFormFieldType =
  | "text"
  | "number"
  | "textarea"
  | "select"
  | "checkbox"

/** 页面声明的表单字段（后端已严格校验；前端仍按外部输入兜底解析）。 */
export type PluginFormField = {
  name: string
  label: string
  type: PluginFormFieldType
  required: boolean
  placeholder?: string
  /** text / textarea 的字符上限（number/select/checkbox 没有） */
  maxLength?: number
  /** select 的选项（值即展示文本） */
  options?: string[]
}

/** 页面声明的提交动作。 */
export type PluginFormSubmitAction = {
  label: string
  /** 本插件相对路径（如 /words/add），由宿主拼成同源 URL */
  route: string
  /** v1 只允许 POST */
  method: "POST"
  /** 成功后在表单内显示的文案（默认「提交成功」） */
  success_text?: string
  /** 成功后是否清空字段（默认 false） */
  reset?: boolean
}

export type PluginFormDefinition = {
  type: "form"
  title?: string
  fields: PluginFormField[]
  submit: PluginFormSubmitAction
}

/** 前端防御上限：与后端 pages.py 的常量对齐（脏数据不能撑爆表单）。 */
const MAX_FIELDS = 10
const MAX_FORM_TITLE = 200
const MAX_FIELD_LABEL = 60
const MAX_FIELD_PLACEHOLDER = 200
const MAX_SELECT_OPTIONS = 20
const MAX_SELECT_OPTION_TEXT = 64
const MAX_FIELD_MAX_LENGTH = 2000
const MAX_SUBMIT_LABEL = 60
const MAX_SUCCESS_TEXT = 200

const MAX_ROUTE_CHARS = 500
const FIELD_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/
const ROUTE_RE = /^\/[A-Za-z0-9/_.-]*$/
const FIELD_TYPES: ReadonlySet<string> = new Set([
  "text",
  "number",
  "textarea",
  "select",
  "checkbox",
])
const FORBIDDEN_FIELD_NAMES: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 与 PluginLayoutRenderer / 后端同一套文本安全标准：剥控制符/双向字符/零宽字符。
 *
 * 除经典 bidi/零宽集合外，包含 ALM（U+061C）、软连字符（U+00AD）、蒙古文元音分隔符
 * （U+180E）、word joiner / 不可见运算符（U+2060-U+2064）与 interlinear annotation
 * （U+FFF9-U+FFFB）——服务端 detail 是外部输入，展示前必须净化。 */
function sanitizeText(text: string): string {
  return text
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, "")
    .replace(/[\u00AD\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\uFFF9-\uFFFB]/g, "")
    .replace(/[\uD800-\uDFFF]/g, "")
}

/** 展示文本：剥危险字符 + 截断到上限（脏数据返回空串）。 */
function safeText(value: unknown, max: number): string {
  if (typeof value !== "string") return ""
  const clean = sanitizeText(value)
  return clean.length > max ? clean.slice(0, max) : clean
}

/**
 * 表单提交 route 的前端兜底白名单（与 ``isSafePluginSourceRoute`` 同一套）。
 *
 * 后端注册期已严格校验，这里再挡一次是防「组件树按外部输入渲染」：
 * 脏页面不能把协议/域名/``..``/查询串/反斜杠送进 fetch。
 */
function isSafeRoute(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith("/")) return false
  if (value.length > MAX_ROUTE_CHARS) return false
  if (value.startsWith("//")) return false
  if (value.includes("://") || value.includes("..") || value.includes("\\")) return false
  if (value.includes("?") || value.includes("#")) return false
  if (/\s/.test(value)) return false
  if (value.split("/").some((segment) => segment === "." || segment === "..")) return false
  return ROUTE_RE.test(value)
}

function parseField(value: unknown): PluginFormField | null {
  if (!isRecord(value)) return null
  const type = typeof value.type === "string" ? value.type : ""
  if (!FIELD_TYPES.has(type)) return null
  const name = typeof value.name === "string" ? value.name : ""
  if (!FIELD_NAME_RE.test(name) || FORBIDDEN_FIELD_NAMES.has(name)) return null
  const label = safeText(value.label, MAX_FIELD_LABEL)
  if (!label) return null

  const field: PluginFormField = {
    name,
    label,
    type: type as PluginFormFieldType,
    required: value.required === true,
  }
  const placeholder = safeText(value.placeholder, MAX_FIELD_PLACEHOLDER)
  if (placeholder) field.placeholder = placeholder

  if (field.type === "text" || field.type === "textarea") {
    const raw =
      typeof value.maxLength === "number" && Number.isInteger(value.maxLength)
        ? value.maxLength
        : field.type === "textarea"
          ? 1000
          : 200
    field.maxLength = Math.min(MAX_FIELD_MAX_LENGTH, Math.max(1, raw))
  }

  if (field.type === "select") {
    const rawOptions = Array.isArray(value.options) ? value.options : []
    const options: string[] = []
    for (const option of rawOptions) {
      if (options.length >= MAX_SELECT_OPTIONS) break
      const text = safeText(option, MAX_SELECT_OPTION_TEXT)
      if (text && !options.includes(text)) options.push(text)
    }
    if (options.length === 0) return null
    field.options = options
  }
  return field
}

/**
 * 把后端下发的 form 节点解析成可渲染定义。
 *
 * 脏数据/未知字段类型/重名字段/非法 route/非 POST 一律返回 ``null``
 * （渲染器整块跳过，不白屏）。
 */
export function parsePluginFormNode(node: unknown): PluginFormDefinition | null {
  if (!isRecord(node) || node.type !== "form") return null
  const rawFields = Array.isArray(node.fields) ? node.fields : []
  if (rawFields.length === 0 || rawFields.length > MAX_FIELDS) return null
  const fields: PluginFormField[] = []
  const names = new Set<string>()
  for (const raw of rawFields) {
    const field = parseField(raw)
    if (!field || names.has(field.name)) return null
    names.add(field.name)
    fields.push(field)
  }

  const submit = node.submit
  if (!isRecord(submit)) return null
  if (!isSafeRoute(submit.route)) return null
  const method = typeof submit.method === "string" ? submit.method.toUpperCase() : "POST"
  if (method !== "POST") return null
  const submitLabel = safeText(submit.label, MAX_SUBMIT_LABEL)
  if (!submitLabel) return null

  const definition: PluginFormDefinition = {
    type: "form",
    fields,
    submit: { label: submitLabel, route: submit.route, method: "POST" },
  }
  const title = safeText(node.title, MAX_FORM_TITLE)
  if (title) definition.title = title
  const successText = safeText(submit.success_text, MAX_SUCCESS_TEXT)
  if (successText) definition.submit.success_text = successText
  if (typeof submit.reset === "boolean") definition.submit.reset = submit.reset
  return definition
}

/** 字段初始值：checkbox=false；select 一律留空（未选择不发送该键，见 collectPayload）；
 *  其它空串。 */
function initialValues(fields: PluginFormField[]): Record<string, string | boolean> {
  const values: Record<string, string | boolean> = {}
  for (const field of fields) {
    if (field.type === "checkbox") {
      values[field.name] = false
    } else {
      values[field.name] = ""
    }
  }
  return values
}

type FormMessage = { kind: "success" | "error"; text: string }

const FIELD_INPUT_CLASS =
  "h-10 w-full rounded-md border border-line bg-surface px-3.5 text-body text-ink-primary " +
  "placeholder:text-ink-tertiary focus:outline-none focus:border-primary/50 " +
  "focus:ring-2 focus:ring-primary/10 transition-[border-color,box-shadow,opacity] duration-[140ms] ease-out-snappy disabled:opacity-50 disabled:cursor-not-allowed"

/**
 * 渲染一个 C2 表单；``submitForm`` 由页面宿主注入，没有时表单只读并提示。
 *
 * 组件内部按外部输入兜底解析：非法定义返回 ``null``，整个表单纯净跳过。
 */
export function PluginForm({
  node,
  submitForm,
}: {
  node: unknown
  submitForm?: PluginFormSubmitter
}) {
  const definition = useMemo(() => parsePluginFormNode(node), [node])
  const formId = useId()
  const [values, setValues] = useState<Record<string, string | boolean>>(() =>
    definition ? initialValues(definition.fields) : {},
  )
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [message, setMessage] = useState<FormMessage | null>(null)
  const [busy, setBusy] = useState(false)
  const inflight = useRef<AbortController | null>(null)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      inflight.current?.abort()
      inflight.current = null
    }
  }, [])

  const setValue = useCallback((name: string, value: string | boolean) => {
    setValues((previous) => ({ ...previous, [name]: value }))
  }, [])

  /** 本地校验 + 收集扁平提交体；有错误时返回 null（错误写进 state）。 */
  const collectPayload = useCallback((): Record<string, string | number | boolean> | null => {
    if (!definition) return null
    const payload: Record<string, string | number | boolean> = {}
    const nextErrors: Record<string, string> = {}
    for (const field of definition.fields) {
      const raw = values[field.name]
      if (field.type === "checkbox") {
        const checked = raw === true
        if (field.required && !checked) nextErrors[field.name] = `请勾选「${field.label}」`
        payload[field.name] = checked
        continue
      }
      const text = typeof raw === "string" ? raw.trim() : ""
      if (field.type === "number") {
        if (!text) {
          if (field.required) nextErrors[field.name] = `请填写「${field.label}」`
          continue
        }
        const number = Number(text)
        if (!Number.isFinite(number)) {
          nextErrors[field.name] = `「${field.label}」必须是数字`
          continue
        }
        payload[field.name] = number
        continue
      }
      if (!text) {
        if (field.required) {
          nextErrors[field.name] =
            field.type === "select" ? `请选择「${field.label}」` : `请填写「${field.label}」`
        }
        continue
      }
      if (field.maxLength !== undefined && text.length > field.maxLength) {
        nextErrors[field.name] = `「${field.label}」最多 ${field.maxLength} 个字符`
        continue
      }
      payload[field.name] = text
    }
    setErrors(nextErrors)
    if (Object.keys(nextErrors).length > 0) return null
    return payload
  }, [definition, values])

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!definition || !submitForm || busy) return
    const payload = collectPayload()
    if (!payload) return
    setMessage(null)
    setBusy(true)
    inflight.current?.abort()
    const controller = new AbortController()
    inflight.current = controller
    try {
      await submitForm(definition.submit.route, payload, { signal: controller.signal })
      if (!mounted.current || controller.signal.aborted) return
      setMessage({
        kind: "success",
        text: definition.submit.success_text || "提交成功",
      })
      if (definition.submit.reset) {
        setValues(initialValues(definition.fields))
        setErrors({})
      }
    } catch (err) {
      if (!mounted.current || controller.signal.aborted) return
      const raw = err instanceof Error ? err.message : ""
      const text = safeText(raw, MAX_SUCCESS_TEXT) || "提交失败，请重试"
      setMessage({ kind: "error", text })
    } finally {
      if (mounted.current) setBusy(false)
      if (inflight.current === controller) inflight.current = null
    }
  }

  if (!definition) return null

  const disabled = busy || !submitForm

  return (
    <form
      className="space-y-3 rounded-xl border border-line-soft bg-paper p-4"
      onSubmit={(event) => void handleSubmit(event)}
      noValidate
      aria-label={definition.title || "插件表单"}
    >
      {definition.title ? (
        <h3 className="text-card-title font-semibold text-ink">{definition.title}</h3>
      ) : null}

      <div className="space-y-3">
        {definition.fields.map((field) => {
          const inputId = `${formId}-${field.name}`
          const error = errors[field.name]
          const requiredMark = field.required ? (
            <span className="ml-0.5 text-danger" aria-hidden="true">
              *
            </span>
          ) : null

          if (field.type === "checkbox") {
            return (
              <div key={field.name} className="space-y-1">
                <label className="flex items-center gap-2 text-small text-ink-soft">
                  <input
                    id={inputId}
                    type="checkbox"
                    className="h-4 w-4 rounded border-line accent-sea"
                    checked={values[field.name] === true}
                    disabled={disabled}
                    aria-invalid={Boolean(error)}
                    aria-required={field.required}
                    onChange={(event) => setValue(field.name, event.target.checked)}
                  />
                  <span>
                    {field.label}
                    {requiredMark}
                  </span>
                </label>
                {error ? (
                  <p className="text-caption text-danger" role="alert">
                    {error}
                  </p>
                ) : null}
              </div>
            )
          }

          return (
            <div key={field.name} className="space-y-1">
              <label
                htmlFor={inputId}
                className="block text-small font-medium text-ink-soft"
              >
                {field.label}
                {requiredMark}
              </label>

              {field.type === "textarea" ? (
                <Textarea
                  id={inputId}
                  rows={3}
                  className={error ? "border-danger" : undefined}
                  placeholder={field.placeholder}
                  maxLength={field.maxLength}
                  value={typeof values[field.name] === "string" ? (values[field.name] as string) : ""}
                  disabled={disabled}
                  aria-invalid={Boolean(error)}
                  aria-required={field.required}
                  onChange={(event) => setValue(field.name, event.target.value)}
                />
              ) : field.type === "select" ? (
                <select
                  id={inputId}
                  className={FIELD_INPUT_CLASS}
                  value={typeof values[field.name] === "string" ? (values[field.name] as string) : ""}
                  disabled={disabled}
                  aria-invalid={Boolean(error)}
                  aria-required={field.required}
                  onChange={(event) => setValue(field.name, event.target.value)}
                >
                  {/* 空选项：必选显示「请选择」；可选显示「未选择」，用户不选就不发送该键 */}
                  <option value="">
                    {field.placeholder || (field.required ? "请选择" : "未选择")}
                  </option>
                  {(field.options ?? []).map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
              ) : (
                <Input
                  id={inputId}
                  type={field.type === "number" ? "number" : "text"}
                  className={error ? "border-danger" : undefined}
                  placeholder={field.placeholder}
                  maxLength={field.type === "text" ? field.maxLength : undefined}
                  value={typeof values[field.name] === "string" ? (values[field.name] as string) : ""}
                  disabled={disabled}
                  aria-invalid={Boolean(error)}
                  aria-required={field.required}
                  onChange={(event) => setValue(field.name, event.target.value)}
                />
              )}

              {error ? (
                <p className="text-caption text-danger" role="alert">
                  {error}
                </p>
              ) : null}
            </div>
          )
        })}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          size="sm"
          disabled={disabled}
          title={!submitForm ? "当前环境不支持提交" : undefined}
        >
          {busy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
          ) : null}
          {definition.submit.label}
        </Button>
        {!submitForm ? (
          <p className="text-caption text-ink-tertiary">当前环境不支持提交</p>
        ) : null}
      </div>

      {message ? (
        <p
          role={message.kind === "success" ? "status" : "alert"}
          className={
            message.kind === "success"
              ? "text-caption text-sea"
              : "text-caption text-danger"
          }
        >
          {message.text}
        </p>
      ) : null}
    </form>
  )
}
