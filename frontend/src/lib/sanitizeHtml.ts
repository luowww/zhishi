import { defaultUrlTransform } from "react-markdown"

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,[a-z0-9+/=\s]+$/i
const SAFE_HTTP_URL_RE = /^https?:\/\//i
const DANGEROUS_TAGS = new Set([
  "script",
  "iframe",
  "object",
  "embed",
  "style",
  "link",
  "meta",
  "base",
  "form",
  "input",
  "button",
  "textarea",
  "select",
  "svg",
  "math",
])

export function isSafeExternalUrl(url: string | null | undefined): boolean {
  if (!url) return false
  return SAFE_HTTP_URL_RE.test(url.trim())
}

/**
 * 安全的 Markdown URL 转换器：
 * - 始终保留 react-markdown 默认协议白名单（阻止 javascript:/vbscript:/data:text/html）
 * - 允许相对图片路径（images/xxx）按 imageBaseUrl 解析
 * - 允许 <img> src 使用安全的位图 data:image/* 与 blob:
 */
export function sanitizeMarkdownUrl(
  url: string,
  key?: string,
  imageBaseUrl?: string,
): string {
  const trimmed = (url || "").trim()
  if (!trimmed) return ""

  if (key === "src" && (SAFE_DATA_IMAGE_RE.test(trimmed) || trimmed.startsWith("blob:"))) {
    return trimmed
  }

  if (imageBaseUrl && !/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !trimmed.startsWith("/") && !trimmed.startsWith("#")) {
    const cleaned = trimmed.replace(/^(?:\.\/)?images\//, "").replace(/^\.\//, "")
    return defaultUrlTransform(`${imageBaseUrl.replace(/\/$/, "")}/${cleaned}`)
  }

  return defaultUrlTransform(trimmed)
}

/**
 * 清洗 Mammoth 生成的 DOCX HTML，剔除脚本、事件属性与危险协议链接，保留正文排版与位图内嵌图。
 */
export function sanitizeHtml(html: string): string {
  if (!html) return ""
  if (typeof DOMParser === "undefined") {
    return html.replace(/<script[\s\S]*?<\/script>/gi, "")
  }

  const doc = new DOMParser().parseFromString(html, "text/html")

  const walk = (root: ParentNode) => {
    const children = Array.from(root.children)
    for (const el of children) {
      const tag = el.tagName.toLowerCase()
      if (DANGEROUS_TAGS.has(tag)) {
        el.remove()
        continue
      }

      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase()
        const value = attr.value.trim()
        if (name.startsWith("on") || name === "srcdoc" || name === "formaction") {
          el.removeAttribute(attr.name)
          continue
        }
        if (name === "href" || name === "xlink:href") {
          const safe = defaultUrlTransform(value)
          if (!safe) {
            el.removeAttribute(attr.name)
          } else {
            el.setAttribute(attr.name, safe)
          }
          continue
        }
        if (name === "src") {
          const isSafeImg = tag === "img" && (SAFE_DATA_IMAGE_RE.test(value) || value.startsWith("blob:"))
          if (!isSafeImg) {
            const safe = defaultUrlTransform(value)
            if (!safe) {
              el.removeAttribute(attr.name)
            } else {
              el.setAttribute(attr.name, safe)
            }
          }
        }
      }

      if (tag === "a" && el.getAttribute("target") === "_blank") {
        el.setAttribute("rel", "noopener noreferrer")
      }

      walk(el)
    }
  }

  walk(doc.body)
  return doc.body.innerHTML
}

/**
 * 统一的「回车发送」判定：忽略 Shift+Enter 及中文/日文输入法合成态（isComposing / keyCode 229）。
 */
export function isPlainEnterSubmit(e: {
  key: string
  shiftKey: boolean
  nativeEvent?: { isComposing?: boolean }
  keyCode?: number
}): boolean {
  if (e.key !== "Enter" || e.shiftKey) return false
  if (e.nativeEvent?.isComposing || e.keyCode === 229) return false
  return true
}

/**
 * 统一的输入框自动增高：单行起步，随输入增高至 maxHeight 后才开启滚动条。
 */
export function syncTextareaHeight(el: HTMLTextAreaElement | null, maxHeight = 140): void {
  if (!el) return
  el.style.height = "auto"
  const next = Math.min(el.scrollHeight, maxHeight)
  el.style.height = `${next}px`
  el.style.overflowY = el.scrollHeight > maxHeight ? "auto" : "hidden"
}
