/**
 * 壳层资料列表：一次拉取，各画布共用（DocsLite 见 canvas/types.ts）。
 *
 * - 优先学习区（zone=study），学习区为空时退回全部资料
 * - 接口失败/真的没有资料时用演示资料兜底，画布不至于空着
 * - 上传资料后壳层调 `refresh()` 就能把新书刷出来
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { kbApi } from "@/lib/api"
import type { DocLite } from "./canvas/types"

/** 后端 /kb/documents 返回项 → 画布轻量模型（字段全 optional，脏数据不崩） */
export function mapDocLite(raw: unknown): DocLite {
  const d = (raw ?? {}) as Record<string, unknown>
  return {
    id: String(d.id ?? d.document_id ?? ""),
    name: String(d.name ?? d.display_name ?? d.file_name ?? "未命名资料"),
    type: typeof d.type === "string" ? d.type : typeof d.file_type === "string" ? d.file_type : undefined,
    status: typeof d.status === "string" ? d.status : undefined,
    zone: typeof d.zone === "string" ? d.zone : undefined,
    questionCount: typeof d.questionCount === "number" ? d.questionCount : undefined,
    wordCount: typeof d.wordCount === "number" ? d.wordCount : undefined,
    updatedAt: typeof d.updatedAt === "string" ? d.updatedAt : undefined,
  }
}

/** 没登录/没资料时的演示书目：让画布能看见交互，但不冒充真实数据 */
export const DEMO_DOCS: DocLite[] = [
  {
    id: "demo-flutter",
    name: "Flutter 核心组件",
    type: "pdf",
    status: "completed",
    zone: "study",
    questionCount: 48,
    wordCount: 32600,
  },
  {
    id: "demo-lsc",
    name: "学习科学导论",
    type: "md",
    status: "completed",
    zone: "study",
    questionCount: 32,
    wordCount: 18400,
  },
  {
    id: "demo-ds",
    name: "数据结构与算法",
    type: "pdf",
    status: "completed",
    zone: "study",
    questionCount: 64,
    wordCount: 51200,
  },
]

async function fetchDocList(): Promise<DocLite[]> {
  // 列表读侧优先走云端（cloud_read），刚上传、还没完成云同步的资料不在云端列表里；
  // 再补一次本地 collection=default-study 的列表，按 id 去重合并，保证「上传成功就能看到」。
  const [cloud, local] = await Promise.all([
    kbApi.listDocuments(1, 50).catch(() => null),
    kbApi.listDocuments(1, 50, "default-study").catch(() => null),
  ])
  const merged = new Map<string, DocLite>()
  for (const raw of [
    ...((local as { documents?: unknown[] } | null)?.documents ?? []),
    ...((cloud as { documents?: unknown[] } | null)?.documents ?? []),
  ]) {
    const doc = mapDocLite(raw)
    if (doc.id) merged.set(doc.id, doc)
  }
  return [...merged.values()]
}

export function useTinaDocs() {
  const [docs, setDocs] = useState<DocLite[]>([])
  const [docsAreDemo, setDocsAreDemo] = useState(false)
  const [loading, setLoading] = useState(true)
  const aliveRef = useRef(true)
  // 曾经拿到过真实资料：后续刷新失败时保留它，不要把真实列表换成演示数据
  const hasRealDocsRef = useRef(false)

  const refresh = useCallback(async () => {
    try {
      const list = await fetchDocList()
      if (!aliveRef.current) return
      if (list.length > 0) {
        hasRealDocsRef.current = true
        setDocs(list)
        setDocsAreDemo(false)
      } else {
        hasRealDocsRef.current = false
        setDocs(DEMO_DOCS)
        setDocsAreDemo(true)
      }
    } catch {
      if (!aliveRef.current) return
      if (hasRealDocsRef.current) {
        setDocsAreDemo(false)
      } else {
        setDocs(DEMO_DOCS)
        setDocsAreDemo(true)
      }
    } finally {
      if (aliveRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    aliveRef.current = true
    void refresh()
    return () => {
      aliveRef.current = false
    }
  }, [refresh])

  return { docs, docsAreDemo, loading, refresh }
}
