import ReactMarkdown, { type Components } from "react-markdown"
import remarkGfm from "remark-gfm"
import { ShieldCheck } from "lucide-react"

import { LEGAL_DOCS, type LegalDoc } from "./legalDocs"

export type { LegalDoc }

/** 去掉 Markdown 自带的 H1 标题，页面头部统一渲染标题与版本。 */
function stripLeadingTitle(markdown: string): string {
  return markdown.replace(/^#\s+[^\n]*\n+/, "")
}

const markdownComponents: Components = {
  h1: ({ children }) => <h1 className="font-display text-display-m text-ink">{children}</h1>,
  h2: ({ children }) => <h2 className="mt-8 text-body font-semibold text-ink">{children}</h2>,
  h3: ({ children }) => <h3 className="mt-6 text-body font-semibold text-ink">{children}</h3>,
  p: ({ children }) => (
    <p className="mt-2 text-small leading-relaxed text-ink-soft">{children}</p>
  ),
  blockquote: ({ children }) => (
    <blockquote className="mt-3 border-l-2 border-sea/40 pl-3 text-caption leading-relaxed text-ink-tertiary [&_p]:mt-1 [&_p]:text-caption [&_p]:leading-relaxed [&_p]:text-ink-tertiary">
      {children}
    </blockquote>
  ),
  ul: ({ children }) => (
    <ul className="mt-2 list-disc space-y-1 pl-5 text-small leading-relaxed text-ink-soft">
      {children}
    </ul>
  ),
  ol: ({ children }) => (
    <ol className="mt-2 list-decimal space-y-1 pl-5 text-small leading-relaxed text-ink-soft">
      {children}
    </ol>
  ),
  li: ({ children }) => <li className="leading-relaxed">{children}</li>,
  hr: () => <hr className="my-5 border-line-soft" />,
  strong: ({ children }) => <strong className="font-semibold text-ink">{children}</strong>,
  a: ({ href, children }) => (
    <a href={href} className="font-medium text-sea hover:underline" rel="noreferrer">
      {children}
    </a>
  ),
}

/** 协议正文（标题 + 版本 + Markdown 全文），供独立协议页与注册/登录弹层复用。 */
export function LegalDocument({ doc }: { doc: LegalDoc }) {
  const { title, version, content } = LEGAL_DOCS[doc]
  const body = stripLeadingTitle(content)

  return (
    <>
      <div className="flex items-start gap-3">
        <span className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-sea-subtle text-sea">
          <ShieldCheck className="h-5 w-5" strokeWidth={2} />
        </span>
        <div>
          <h1 className="font-display text-display-m text-ink">{title}</h1>
          <p className="mt-1 text-caption text-ink-tertiary">版本：{version}</p>
        </div>
      </div>

      <article className="mt-6">
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
          {body}
        </ReactMarkdown>
      </article>
    </>
  )
}
