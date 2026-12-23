import termsV17 from "./docs/terms-v1.7.md?raw"
import privacyV17 from "./docs/privacy-v1.7.md?raw"

export type LegalDoc = "terms" | "privacy"

export const LEGAL_DOCS: Record<
  LegalDoc,
  { title: string; version: string; content: string }
> = {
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
