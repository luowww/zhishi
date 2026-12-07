import { describe, expect, it } from "vitest"
import {
  isPlainEnterSubmit,
  isSafeExternalUrl,
  sanitizeHtml,
  sanitizeMarkdownUrl,
} from "./sanitizeHtml"

describe("sanitizeHtml & URL safety helpers", () => {
  it("strips script/iframe/event handlers and javascript: URLs from DOCX HTML while keeping safe content and data:image", () => {
    const dirty = [
      '<h1>标题</h1>',
      '<p onclick="alert(1)">正文 <a href="javascript:alert(1)">坏链接</a> <a href="https://example.com">好链接</a></p>',
      '<script>window.pwned = true</script>',
      '<iframe src="https://evil.test"></iframe>',
      '<img src="data:image/png;base64,AAAA" onerror="alert(2)" />',
      '<img src="data:image/svg+xml,<svg onload=alert(3)>" />',
    ].join("")

    const clean = sanitizeHtml(dirty)
    expect(clean).toContain("<h1>标题</h1>")
    expect(clean).toContain('href="https://example.com"')
    expect(clean).toContain('src="data:image/png;base64,AAAA"')
    expect(clean).not.toMatch(/<script|<iframe|onclick|onerror|javascript:|svg\+xml/i)
  })

  it("sanitizeMarkdownUrl blocks javascript: and data:text/html with or without imageBaseUrl", () => {
    expect(sanitizeMarkdownUrl("javascript:alert(1)", "href")).toBe("")
    expect(sanitizeMarkdownUrl("JAVASCRIPT:alert(1)", "href", "/api/v1/kb/docs/1/images")).toBe("")
    expect(sanitizeMarkdownUrl("data:text/html,<script>alert(1)</script>", "href", "/api/v1/kb/docs/1/images")).toBe("")
    expect(sanitizeMarkdownUrl("https://example.com/a", "href")).toBe("https://example.com/a")
    expect(sanitizeMarkdownUrl("images/fig1.png", "src", "/api/v1/kb/docs/1/images")).toBe(
      "/api/v1/kb/docs/1/images/fig1.png",
    )
    expect(sanitizeMarkdownUrl("data:image/png;base64,AAAA", "src")).toBe("data:image/png;base64,AAAA")
    expect(sanitizeMarkdownUrl("data:image/svg+xml;base64,AAAA", "src")).toBe("")
  })

  it("isSafeExternalUrl only accepts http(s) URLs", () => {
    expect(isSafeExternalUrl("https://example.com/plugin")).toBe(true)
    expect(isSafeExternalUrl("http://localhost:3000")).toBe(true)
    expect(isSafeExternalUrl("javascript:alert(1)")).toBe(false)
    expect(isSafeExternalUrl("data:text/html,hi")).toBe(false)
    expect(isSafeExternalUrl("")).toBe(false)
  })

  it("isPlainEnterSubmit ignores Shift+Enter and IME composition events", () => {
    expect(isPlainEnterSubmit({ key: "Enter", shiftKey: false, nativeEvent: { isComposing: false }, keyCode: 13 })).toBe(true)
    expect(isPlainEnterSubmit({ key: "Enter", shiftKey: true, nativeEvent: { isComposing: false }, keyCode: 13 })).toBe(false)
    expect(isPlainEnterSubmit({ key: "Enter", shiftKey: false, nativeEvent: { isComposing: true }, keyCode: 13 })).toBe(false)
    expect(isPlainEnterSubmit({ key: "Enter", shiftKey: false, nativeEvent: { isComposing: false }, keyCode: 229 })).toBe(false)
  })
})
