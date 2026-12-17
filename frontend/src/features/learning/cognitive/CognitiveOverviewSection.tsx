import { useEffect, useState, type ReactNode } from "react"
import { Link, useLocation } from "react-router-dom"
import { toast } from "sonner"
import { ChevronDown, ChevronRight, CloudCheck, CloudAlert } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { SegmentedTabs } from "@/components/ui/segmented-tabs"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { InsetGroup, InsetRow } from "@/components/blocks/InsetGroup"
import { ProgressMeter } from "@/components/blocks/ProgressMeter"
import { SectionHeader } from "@/components/blocks/SectionHeader"
import { InlineErrorCard } from "@/components/blocks/InlineErrorCard"
import type { TagStats, DocumentProgress } from "@/types"
import { SyncInfo } from "./CorePluginCheckPanel"
import { PointActions, StateBadge, usePointDetail } from "./NodeDetailPanel"
import { domainName, evidenceText, lvrLabels, percent, todayTask, type Finding } from "./types"
import { setDiagnosisEnabled, type Diagnosis } from "./useCognitiveDiagnosis"

export function DomainPicker({ d }: { d: Diagnosis }) {
  if (!d.related.length) return null
  return (
    <Select
      value={d.map ? d.domain : (d.selected?.domain ?? "all")}
      onValueChange={(v) => d.change({ domain: v === "all" ? undefined : v, node: undefined })}
    >
      <SelectTrigger aria-label="选择学科" className="max-md:min-h-11 max-md:min-w-0 max-md:max-w-[38vw] [&>span]:truncate">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {!d.map && (
          <SelectItem className="max-md:min-h-11" value="all">
            全部学科
          </SelectItem>
        )}
        {d.related.map((s) => (
          <SelectItem className="max-md:min-h-11" key={s.domain} value={s.domain}>
            {domainName(s.domain, s.domain_label)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
function age(at?: number | string | null) {
  if (!at) return ""
  const minutes = Math.floor((Date.now() - new Date(at).getTime()) / 60000)
  return minutes < 1 ? "刚刚" : minutes < 60 ? minutes + " 分钟前" : new Date(at).toLocaleString("zh-CN")
}
export function SyncButton({ d }: { d: Diagnosis }) {
  const sync = d.sync
  const time = age(sync?.last_synced_at || d.summary?.updated_at)
  const text =
    d.mode === "offline"
      ? "离线"
      : !sync
        ? "诊断记录"
        : sync.failed
          ? "部分同步失败"
          : sync.queued
            ? "待同步"
            : sync.last_synced_at
              ? "已同步"
              : "暂无同步记录"
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button size="sm" variant="ghost" aria-label={[text,time].filter(Boolean).join(" · ")} className="tabular-nums max-md:size-11 max-md:p-0">
          <span className="md:hidden">{text==="已同步" ? <CloudCheck/> : <CloudAlert/>}</span>
          <span className={"hidden md:inline-block size-2 rounded-full " + (text === "已同步" ? "bg-success" : "bg-ink-disabled")} />
          <span className="hidden md:inline">{text}</span>
          <ChevronDown className="hidden md:block" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="space-y-3 tabular-nums">
        {time && <p className="text-small text-ink-soft">{text} · {time}</p>}
        <SyncInfo data={sync ?? { logged_in: true }} />
        <Button size="sm" variant="secondary" disabled={d.busy} onClick={d.refresh}>
          立即刷新
        </Button>
        <Link to="/plugins?select=tcn" className="flex min-h-11 items-center text-small text-sea">
          管理核心能力 →
        </Link>
      </PopoverContent>
    </Popover>
  )
}

export function DiagnosisNotice({ d, hasPractice }: { d: Diagnosis; hasPractice: boolean }) {
  const location = useLocation()
  if (d.mode === "loading") return <Skeleton className="my-3 h-12 w-full" />
  if (d.mode === "missing" || (d.mode === "ready" && d.diagnosed)) return null
  const offline = d.summary
    ? "暂时连不上诊断服务，正在显示上次结果（" + age(d.summary.updated_at || d.saved) + "）"
    : "诊断服务暂时不可用，本地刷题记录不受影响"
  return (
    <div className="flex flex-wrap items-center gap-2 py-3 text-small text-ink-soft tabular-nums">
      {d.mode === "logged_out" ? (
        <>
          登录竹渐账号后即可查看前置断点与知识地图，以下为你的本地刷题记录。
          <Button size="sm" variant="soft" asChild>
            <Link to="/login" state={{ returnTo: location.pathname + location.search + location.hash }}>
              登录账号
            </Link>
          </Button>
        </>
      ) : d.mode === "paused" ? (
        <>
          已暂停实时知识追踪，当前仅显示本地刷题统计
          <Button
            size="sm"
            variant="soft"
            onClick={() =>
              void setDiagnosisEnabled(true).catch(() => toast.error("未能重新开启，请稍后重试"))
            }
          >
            重新开启
          </Button>
        </>
      ) : d.mode === "sandbox" || d.mode === "unavailable" ? (
        <>
          {d.mode === "sandbox" ? "当前运行方式无法读取账号登录态，暂仅展示本地统计" : "认知诊断暂未就绪"}
          <Button size="sm" variant="ghost" asChild>
            <Link to="/plugins?select=tcn">查看插件状态 →</Link>
          </Button>
        </>
      ) : d.mode === "offline" ? (
        <>
          {d.map && !d.summary ? <InlineErrorCard compact message={offline} /> : offline}
          <Button size="sm" variant="secondary" onClick={d.refresh} disabled={d.busy}>
            再试一次
          </Button>
        </>
      ) : (
        <>
          {hasPractice
            ? "你的本地练习暂未生成诊断。仅统计开启后、带知识点标签的已支持学科题目。开启前的旧作答暂不自动补报，后续新完成的练习会自动计入。"
            : "完成几道练习后，这里会帮你定位前置断点。"}
          <Button size="sm" asChild>
            <Link to="/practice">去刷题</Link>
          </Button>
          <Button variant="secondary" size="sm" asChild>
            <Link to="/knowledge/upload">导入讲义</Link>
          </Button>
        </>
      )}
    </div>
  )
}

type Props = { d: Diagnosis; tags: TagStats[]; mobile: boolean }
function Group({ title, mobile, children }: { title: string; mobile: boolean; children: ReactNode }) {
  return mobile ? (
    <InsetGroup title={title}>{children}</InsetGroup>
  ) : (
    <>
      <SectionHeader title={title} />
      <div className="divide-y divide-line-light">{children}</div>
    </>
  )
}
function FindingRow({
  d,
  item,
  tags,
  focus = false,
}: {
  d: Diagnosis
  item: Finding
  tags: TagStats[]
  focus?: boolean
}) {
  const [active, setActive] = useState(false)
  const task = todayTask(d.tasks ?? [], item)
  const { detail, loading } = usePointDetail(item, item.domain, d, tags, focus || active)
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 py-3 max-md:px-4">
      <button
        className="min-h-11 min-w-0 flex-1 basis-60 rounded-sm text-left hover:bg-hover-soft focus-ring"
        onClick={() => d.change({ tab: "map", domain: item.domain, node: item.id, onlyVisited: undefined })}
      >
        <span className="flex flex-wrap items-center gap-2 font-medium">
          <span className="break-all">{item.name}</span>
          {item.kind === "prereq" ? (
            <Badge variant="danger">前置断点</Badge>
          ) : (
            <StateBadge status={item.kind} />
          )}
          {task && <Badge variant="primary">已在今日</Badge>}
          <ChevronRight className="size-4 text-ink-disabled" />
        </span>
        <span className="mt-1 block text-[13px] text-ink-soft" title={item.metric}>
          {[
            domainName(item.domain, detail.domain_label),
            item.reason,
            percent(item.mastery),
            focus && evidenceText(detail.local_evidence ?? detail),
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
      </button>
      {focus || active || task ? (
        <PointActions compact detail={detail} task={task} loading={loading} />
      ) : (
        <Button size="sm" variant="secondary" onClick={() => setActive(true)}>
          {item.kind === "familiar" ? "去验证" : "去练题"}
        </Button>
      )}
    </div>
  )
}

// Template E. The local document API does not guarantee a domain mapping.
export function CognitiveOverviewSection({
  d,
  tags,
  mobile,
  documents,
}: { documents: DocumentProgress[] } & Props) {
  const { summary, items } = d
  const { hash } = useLocation()
  const [expanded, setExpanded] = useState(false)
  useEffect(() => {
    if (hash === "#domains" || hash === "#checklist")
      document.getElementById(hash.slice(1))?.scrollIntoView?.()
  }, [hash])
  if (!summary) return null
  const filters = { all: "全部", prereq: "前置断点", familiar: "表面熟悉", risk: "存在风险" }
  const raw = d.params.get("kind") || "all"
  const kind = Object.hasOwn(filters, raw) ? raw : "all"
  const filtered = items.filter((i) => kind === "all" || kind === i.kind)
  const known = new Set([...d.graph.nodes, ...items].flatMap((i) => [i.name, i.id]))
  const other = tags.filter((t) => (t.wrong_count || t.unknown_count) && !known.has(t.tag))
  const local = documents.filter((doc) => "domain" in doc && !d.related.some((s) => s.domain === doc.domain))
  const focus = ["prereq", "familiar", "risk"]
    .map((k) => items.find((i) => i.kind === k))
    .filter((i): i is Finding => !!i)
  const highlights = [...focus, ...items.filter((i) => !focus.includes(i))].slice(0, 3)
  return (
    <div
      className={
        "divide-y divide-line-light text-[15.5px] tabular-nums md:text-[14px] " +
        (d.mode === "offline" ? "text-ink-disabled grayscale" : "")
      }
    >
      <section className="py-5">
        <Group title="当前诊断焦点" mobile={mobile}>
          <div className="space-y-2 pb-3 max-md:p-4">
            <p className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-small text-ink-soft">
              <span title="仅基于已覆盖学科的推断结果，不含未归类题目">
                综合掌握度{" "}
                <strong className="text-[22px] text-sea">{percent(summary.overall_mastery, 1)}</strong>
              </span>
              <span title={`先修断层率（LVR）${summary.global_lvr ?? "—"} · 学会进阶点但基础偏弱的比例`}>
                基础结构 · {lvrLabels[summary.lvr_level] ?? "待评估"} ⓘ
              </span>
              <span>已分析作答 {summary.total_steps} 次</span>
            </p>
            <p>
              {!items.length
                ? "当前没有可展示的待补点。"
                : items[0].kind === "prereq"
                  ? `先补「${items[0].name}」，再回到受阻的后续知识点。`
                  : `建议先独立复测「${items[0].name}」，确认能否熟练运用。`}
            </p>
          </div>
          {highlights.map((item) => (
            <FindingRow key={item.id} focus d={d} tags={tags} item={item} />
          ))}
        </Group>
      </section>
      <section id="domains" className="py-5">
        <Group title="各学科掌握一览" mobile={mobile}>
          {d.related.map((s) => {
            const title = domainName(s.domain, s.domain_label)
            const caption = `已接触 ${s.visited_count} / ${s.node_count} · ${items.filter((i) => i.domain === s.domain).length} 处待补`
            const open = () => d.change({ tab: "map", domain: s.domain, node: undefined })
            return mobile ? (
              <InsetRow
                key={s.domain}
                title={title}
                subtitle={caption}
                trailing={percent(s.mastery_avg)}
                onClick={open}
              />
            ) : (
              <button
                key={s.domain}
                onClick={open}
                className="flex w-full items-center gap-6 rounded-sm py-3 text-left hover:bg-hover-soft focus-ring"
              >
                <span className="w-1/4 font-medium">{title}</span>
                {s.mastery_avg != null ? (
                  <ProgressMeter className="flex-1" label="推断掌握度" value={s.mastery_avg * 100} />
                ) : (
                  <span className="flex-1">未开始</span>
                )}
                <span className="text-small text-ink-soft">{caption}</span>
                <ChevronRight className="size-4" />
              </button>
            )
          })}
          <div className="py-3 text-small text-ink-soft max-md:px-4">
            个人资料与未覆盖学科（仅本地统计）
            {local.length ? (
              local.map((row) => (
                <p key={row.document_id}>
                  {row.document_name} · 已作答 {row.answered_count} / {row.question_total} · 正确率{" "}
                  {percent(row.accuracy_rate)}
                </p>
              ))
            ) : (
              <p>
                暂未支持先修断点诊断。
                <a className="inline-flex min-h-11 items-center text-sea" href="#local-progress">
                  查看下方按文档刷题进度 ↓
                </a>
              </p>
            )}
          </div>
        </Group>
      </section>
      <section className="py-5" id="checklist">
        <Group title={`待补清单（${items.length}）`} mobile={mobile}>
          <div className="py-2 max-md:px-3">
            <SegmentedTabs
              size="sm"
              className="max-md:[&_button]:min-h-11"
              tabs={Object.entries(filters).map(([value, label]) => ({
                label:
                  label +
                  " " +
                  (value === "all" ? items.length : items.filter((i) => i.kind === value).length),
                value,
              }))}
              value={kind}
              onChange={(kind) => {
                setExpanded(false)
                d.change({ kind })
              }}
            />
          </div>
          {d.failures
            ?.filter((k) => kind === "all" || kind === k)
            .map((k) => (
              <div key={k} className="py-2 text-small text-ink-soft">
                {filters[k]} · 该部分明细暂时没取到{" "}
                <Button size="sm" variant="ghost" onClick={d.refresh} disabled={d.busy}>
                  重试
                </Button>
              </div>
            ))}
          {(expanded ? filtered : filtered.slice(0, 6)).map((item) => (
            <FindingRow key={item.id} d={d} item={item} tags={tags} />
          ))}
          {!filtered.length && !d.failures?.length && <p className="p-3 text-ink-soft">当前没有这类待补点</p>}
          {filtered.length > 6 && (
            <Button variant="ghost" onClick={() => setExpanded(!expanded)}>
              {expanded ? "收起" : `展开全部 ${filtered.length} 条`}
            </Button>
          )}
          {!!d.sync?.skipped_no_node && (
            <p className="py-3 text-caption text-ink-disabled max-md:px-4">
              另有 {d.sync.skipped_no_node} 题未归类到知识点，暂未计入诊断。
            </p>
          )}
          {!!other.length && (
            <details className="text-small max-md:px-4">
              <summary className="cursor-pointer py-3">未归类本地标签（{other.length}）</summary>
              {other.map((t) => (
                <Link
                  className="flex min-h-11 items-center justify-between text-sea"
                  key={t.tag}
                  to={"/practice?tab=weak&tag=" + encodeURIComponent(t.tag)}
                >
                  {t.tag} · 错 {t.wrong_count} · 不会 {t.unknown_count} <span>专项练 →</span>
                </Link>
              ))}
            </details>
          )}
        </Group>
      </section>
    </div>
  )
}
