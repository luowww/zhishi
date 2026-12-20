import { Link, useNavigate } from "react-router-dom"
import ReactMarkdown, { type Components } from "react-markdown"
import remarkGfm from "remark-gfm"
import { ArrowLeft, ShieldCheck } from "lucide-react"

import { AppLogo } from "@/components/layout/AppLogo"
import { BRAND_CONFIG } from "@/lib/brand"
import termsV17 from "./docs/terms-v1.7.md?raw"
import privacyV17 from "./docs/privacy-v1.7.md?raw"

type LegalDoc = "terms" | "privacy"

const LEGAL_DOCS: Record<LegalDoc, { title: string; version: string; content: string }> = {
  terms: {
    title: "竹渐用户服务协议",
    version: "V1.7",
    content: termsV17,
  },
  privacy: {
    title: "竹渐隐私政策",
    version: "V1.7",
    content: privacyV17,
  },
}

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

export function LegalPage({ doc }: { doc: LegalDoc }) {
  const navigate = useNavigate()
  const { title, version, content } = LEGAL_DOCS[doc]
  const body = stripLeadingTitle(content)

  return (
    <div className="h-full overflow-y-auto scroll-thin bg-paper">
      <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col px-5 pb-16 pt-6 md:px-8 md:pt-10">
        <div className="mb-8 flex items-center justify-between gap-4">
          <Link
            to="/login"
            onClick={(event) => {
              event.preventDefault()
              navigate(-1)
            }}
            className="inline-flex items-center gap-1.5 text-small text-ink-soft transition-colors hover:text-sea"
          >
            <ArrowLeft className="h-4 w-4" strokeWidth={2} />
            返回
          </Link>
          <div className="flex items-center gap-2 text-ink-tertiary">
            <AppLogo className="h-6 w-6" />
            <span className="text-caption font-medium">{BRAND_CONFIG.name}</span>
          </div>
        </div>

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
      </div>
    </div>
  )
}
