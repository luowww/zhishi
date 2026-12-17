import { useEffect, useState } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { SettingsRow } from "@/components/blocks/SettingsRow"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { systemApi, type PluginItem } from "@/lib/api"
import { cognitiveApi } from "./api"
import { domainName, type Check } from "./types"
import { findDiagnosis, setDiagnosisEnabled } from "./useCognitiveDiagnosis"

export function PauseDialog({
  open,
  close,
  confirm,
}: {
  open: boolean
  close: () => void
  confirm: () => void
}) {
  return (
    <AlertDialog
      open={open}
      onOpenChange={(value) => {
        if (!value) close()
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>暂停智能诊断？</AlertDialogTitle>
          <AlertDialogDescription>
            暂停后，学情页将仅显示本地刷题统计，不再推断前置断点或上报新做题方向。已有本地记录与历史诊断不会删除，随时可以重新开启。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>保持开启</AlertDialogCancel>
          <AlertDialogAction onClick={confirm}>确认暂停</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

export function DiagnosisSwitchRow() {
  const [plugin, setPlugin] = useState<PluginItem>()
  const [confirm, setConfirm] = useState(false)
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    let live = true
    systemApi
      .getPlugins()
      .then((status) => {
        if (live) setPlugin(findDiagnosis(status))
      })
      .catch(() => {
        if (live) setPlugin(undefined)
      })
    return () => {
      live = false
    }
  }, [])
  async function save(enabled: boolean) {
    setSaving(true)
    try {
      setPlugin(findDiagnosis(await setDiagnosisEnabled(enabled)))
    } catch {
      toast.error("诊断设置未保存，请稍后重试")
    } finally {
      setSaving(false)
    }
  }
  const title = "开启实时知识追踪与前置断点诊断"
  return (
    <>
      <SettingsRow
        title={title}
        desc={plugin ? "暂停后仅使用本地刷题统计，保留已有记录。" : "认知诊断暂未就绪"}
        control={
          <Switch
            className="relative max-md:after:absolute max-md:after:-inset-3"
            aria-label={title}
            disabled={!plugin || saving}
            checked={!!plugin?.enabled}
            onCheckedChange={(on) => (on ? void save(true) : setConfirm(true))}
          />
        }
      />
      <PauseDialog open={confirm} close={() => setConfirm(false)} confirm={() => void save(false)} />
    </>
  )
}

export function SyncInfo({ data }: { data: Check }) {
  const bool = (value?: boolean) => (value == null ? "待检测" : value ? "正常" : "未连接")
  return (
    <div className="space-y-2 text-[13px] text-ink-soft tabular-nums">
      <p>
        账号 {data.logged_in == null ? "待检测" : data.logged_in ? "已登录" : "未登录"} · 服务{" "}
        {data.mode === "sandbox_restricted" ? "沙箱受限" : bool(data.service_ok)}
      </p>
      <p>
        上次同步 {data.last_synced_at ? new Date(data.last_synced_at).toLocaleString("zh-CN") : "暂无记录"}
      </p>
      <p>
        已同步 {data.synced ?? "—"} · 待同步 {data.queued ?? "—"} · 跳过{" "}
        {data.skipped_no_node == null ? "—" : data.skipped_no_node + (data.skipped_unsupported_domain ?? 0)} ·
        失败 {data.failed ?? "—"}
      </p>
      {!!data.skipped_no_node && <p>另有 {data.skipped_no_node} 题未归类到知识点，暂未计入诊断。</p>}
    </div>
  )
}

export function CorePluginCheckPanel({ plugin }: { plugin: PluginItem }) {
  const [data, setData] = useState<Check>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const enabled = plugin.enabled && plugin.state === "ready" && plugin.trust !== "explicit"
  useEffect(() => {
    if (!enabled) return
    let live = true
    cognitiveApi
      .sync()
      .then((info) => {
        if (live) setData(info)
      })
      .catch(() => {
        if (live) setError(true)
      })
    return () => {
      live = false
    }
  }, [enabled])
  async function check() {
    setLoading(true)
    try {
      const result = await cognitiveApi.check()
      setData((old) => ({ ...old, ...result }))
      setError(typeof result?.service_ok !== "boolean")
    } catch {
      setError(true)
    } finally {
      setLoading(false)
    }
  }
  return (
    <section className="mt-5 space-y-3 border-t border-line-light pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">连接与同步自检</h3>
        <Button size="sm" variant="secondary" disabled={!enabled || loading} onClick={check}>
          {loading ? "检测中…" : "立即检测"}
        </Button>
      </div>
      {enabled ? (
        <>
          <SyncInfo data={data ?? {}} />
          <p className="text-small text-ink-soft">
            覆盖学科 {data?.covered_domains?.map((id) => domainName(id)).join("、") || "待检测"}
          </p>
          {error && <p className="text-small text-ink-soft">暂时无法获取完整检测结果，请稍后再试。</p>}
        </>
      ) : (
        <p className="text-small text-ink-soft">
          {!plugin.enabled
            ? "智能诊断已暂停"
            : plugin.trust === "explicit"
              ? "当前运行方式无法读取账号登录态"
              : "认知诊断暂未就绪"}
        </p>
      )}
    </section>
  )
}
