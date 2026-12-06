import { useCallback, useEffect, useState } from "react"
import { useLocation, useNavigate } from "react-router-dom"
import { useTheme } from "next-themes"
import { ChevronDown, ChevronRight, FileScan, HardDrive, KeyRound, ListChecks, ListTodo, Loader2, MessageSquareText, Monitor, Moon, Palette, RefreshCw, Server, Sparkles, Sun, UserRound, Wifi, WifiOff } from "lucide-react"
import { toast } from "sonner"
import { AppShell } from "@/components/layout/AppShell"
import { PageHeader } from "@/components/blocks/PageHeader"
import { Card } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { useAuth } from "@/context/AuthContext"
import { useSyncStatus } from "@/context/SyncStatusContext"
import { authApi, getStoredApiBase, profileApi, systemApi, tasksApi, uploadsApi, type LlmSettings, type MineruSettings, type ZhixuStatus, type ZhixuSyncStatus } from "@/lib/api"
import { cn } from "@/lib/utils"
import { humanizeError } from "@/lib/errors"
import { EMPHASIS_PRESETS, applyEmphasisColor, getEmphasisColor } from "@/lib/emphasis"

export function SettingsPage() {
  const navigate = useNavigate()
  const location = useLocation()
  const { theme, setTheme, resolvedTheme } = useTheme()
  const isDark = resolvedTheme === "dark"
  const { refresh: refreshGlobalSync, reportSyncError } = useSyncStatus()
  const [advancedOpen, setAdvancedOpen] = useState(false)

  useEffect(() => {
    const id = location.hash?.replace(/^#/, "")
    if (!id) return
    const timer = window.setTimeout(() => {
      document.getElementById(id)?.scrollIntoView?.({ behavior: "smooth", block: "start" })
    }, 80)
    return () => window.clearTimeout(timer)
  }, [location.hash])

  /** LLM 配置：登录了 zhixu 走云端网关（gateway），否则读 tina.env */
  const [llm, setLlm] = useState<LlmSettings>({
    api_key: "",
    api_key_set: false,
    base_url: "",
    model_name: "",
    env_path: "",
    provider: "tina_env",
    gateway_ready: false,
  })
  const [llmKeyInput, setLlmKeyInput] = useState("")
  const [llmBase, setLlmBase] = useState("")
  const [llmModel, setLlmModel] = useState("")
  const [llmSaving, setLlmSaving] = useState(false)
  const [llmSaved, setLlmSaved] = useState(false)


  /** 关键词强调色（纯前端偏好，存 localStorage） */
  const [emphasisColor, setEmphasisColor] = useState(() => getEmphasisColor())
  const { server, setNickname, logout } = useAuth()
  const apiBase = getStoredApiBase()

  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [nickname, setNicknameDraft] = useState("")
  const [role, setRole] = useState("")
  const [goalText, setGoalText] = useState("")
  const [tinaStyle, setTinaStyle] = useState<"default" | "tsundere">("default")
  /** 学习强度档位：影响「学这一章」排关卡时每关放几道题 */
  const [studyTier, setStudyTier] = useState<"gentle" | "normal" | "strict">("normal")
  const [taskMaxCount, setTaskMaxCount] = useState("")
  const [taskMaxMinutes, setTaskMaxMinutes] = useState("")
  const [savingTasks, setSavingTasks] = useState(false)

  // 图片缓存（对话 / 拍照作答上传的图，存在服务器本地）
  const [imgStats, setImgStats] = useState<{ count: number; bytes: number } | null>(null)
  const [imgBusy, setImgBusy] = useState(false)

  /** 云端同步（zhixu）：当前账号 / 上次同步时间 / 待同步条数 */
  const [zhixu, setZhixu] = useState<ZhixuStatus | null>(null)
  const [syncStatus, setSyncStatus] = useState<ZhixuSyncStatus | null>(null)
  const [syncing, setSyncing] = useState(false)

  const loadSyncInfo = useCallback(async () => {
    // 后端可能还没接 zhixu（老版本/离线），失败就当「未配置」，别弹错误打扰用户
    try {
      setZhixu(await authApi.zhixuStatus())
    } catch {
      setZhixu(null)
    }
    try {
      setSyncStatus(await authApi.zhixuSyncStatus())
    } catch {
      setSyncStatus(null)
    }
  }, [])

  useEffect(() => {
    void loadSyncInfo()
  }, [loadSyncInfo])

  const runSync = async () => {
    if (syncing) return
    setSyncing(true)
    try {
      const res = await authApi.zhixuSync()
      const pushed = res.push?.pushed ?? res.pushed ?? 0
      const pulled = res.pull?.pulled ?? res.pulled ?? 0
      const failed = res.push || res.pull
        ? (res.push?.failed ?? 0) + (res.pull?.failed ?? 0)
        : res.failed ?? 0
      if (failed > 0) {
        const msg = `同步完成，但有 ${failed} 条没传上去，稍后会自动重试`
        reportSyncError(msg)
        toast.error(msg)
      } else {
        reportSyncError(null)
        toast.success(`同步完成：上传 ${pushed} 条，拉取 ${pulled} 条`)
      }
      await loadSyncInfo()
      void refreshGlobalSync()
    } catch (err) {
      const h = humanizeError(err, { context: "sync" })
      reportSyncError(h.message)
      if (h.action?.to) {
        const dest = h.action.to
        const isRelogin = h.action.kind === "relogin"
        toast.error(h.message, {
          action: {
            label: h.action.label,
            onClick: () => {
              if (isRelogin && logout) {
                void logout().finally(() => navigate(dest, { replace: true }))
              } else {
                navigate(dest)
              }
            },
          },
        })
      } else {
        toast.error(h.message)
      }
    } finally {
      setSyncing(false)
    }
  }

  const loadImgStats = useCallback(async () => {
    try {
      setImgStats(await uploadsApi.stats())
    } catch {
      setImgStats(null)
    }
  }, [])

  useEffect(() => {
    void (async () => {
      try {
        const data = await systemApi.getLlm()
        setLlm(data)
        // 走网关时这几个输入框是「备用配置」，别把网关的地址/模型名填进去
        // （否则用户一点保存就把网关地址写进 tina.env 了）
        if (data.provider === "gateway") {
          setLlmBase("")
          setLlmModel("")
        } else {
          setLlmBase(data.base_url || "https://api.deepseek.com")
          setLlmModel(data.model_name || "deepseek-chat")
        }
      } catch {
        /* 老后端没有这个接口，静默跳过 */
      }
    })()
  }, [])

  const saveLlm = async () => {
    setLlmSaving(true)
    setLlmSaved(false)
    try {
      const data = await systemApi.putLlm({
        // 空串 = 不改；填了才覆盖（后端也会忽略打码值）
        api_key: llmKeyInput.trim() || undefined,
        base_url: llmBase.trim() || undefined,
        model_name: llmModel.trim() || undefined,
      })
      setLlm(data)
      setLlmKeyInput("")
      setLlmSaved(true)
      toast.success("已保存，下次对话生效")
    } catch (err) {
      toast.error(humanizeError(err).message)
    } finally {
      setLlmSaving(false)
    }
  }


  useEffect(() => {
    void loadImgStats()
  }, [loadImgStats])

  const cleanupImages = async (days: number) => {
    const label = days > 0 ? `${days} 天前` : "全部"
    const ok = window.confirm(
      `确定清理${label}的图片吗？清理后历史消息、错题回顾里对应的图会显示不出来（已判分的结果不受影响）。`,
    )
    if (!ok) return
    setImgBusy(true)
    try {
      const res = await uploadsApi.cleanup(days)
      const mb = (res.freed_bytes / 1024 / 1024).toFixed(1)
      toast.success(`已清理 ${res.deleted} 张（释放 ${mb} MB）`)
      await loadImgStats()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "清理失败")
    } finally {
      setImgBusy(false)
    }
  }

  const [mineruMode, setMineruMode] = useState<"local" | "cloud">("local")
  const [mineruToken, setMineruToken] = useState("")
  const [mineruBase, setMineruBase] = useState("https://mineru.net")
  const [mineruModel, setMineruModel] = useState<"pipeline" | "vlm">("vlm")
  const [mineruPolicy, setMineruPolicy] = useState<"smart" | "all" | "scanned_only">("smart")
  /** 扫描件优先走 zhixu 网关的 /v1/ocr（默认开；关掉回本地 mineru-api） */
  const [mineruGatewayOcr, setMineruGatewayOcr] = useState(true)
  const [mineruConfigPath, setMineruConfigPath] = useState("")
  const [mineruInstalled, setMineruInstalled] = useState(false)
  const [mineruAvailable, setMineruAvailable] = useState(false)
  const [mineruInstalling, setMineruInstalling] = useState(false)
  const [mineruInstallDir, setMineruInstallDir] = useState("")
  const [mineruLog, setMineruLog] = useState<string[]>([])
  const [mineruBusy, setMineruBusy] = useState(false)
  const [savingMineru, setSavingMineru] = useState(false)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    Promise.all([profileApi.get(), systemApi.getMineru().catch(() => null)])
      .then(([p, mineru]) => {
        if (cancelled) return
        setNicknameDraft(p.nickname || "")
        setRole(p.role || "")
        setGoalText(p.goal?.text || "")
        setTinaStyle(p.tina_style === "tsundere" ? "tsundere" : "default")
        setStudyTier(
          p.study_tier === "gentle" || p.study_tier === "strict" ? p.study_tier : "normal",
        )
        setTaskMaxCount(p.task_max_daily_count && p.task_max_daily_count > 0 ? String(p.task_max_daily_count) : "")
        setTaskMaxMinutes(
          p.task_max_study_minutes && p.task_max_study_minutes > 0 ? String(p.task_max_study_minutes) : "",
        )
        if (mineru) {
          applyMineru(mineru)
        }
      })
      .catch(() => {
        if (!cancelled) toast.error("加载档案失败")
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const applyMineru = (m: MineruSettings) => {
    setMineruMode(m.mode === "cloud" ? "cloud" : "local")
    setMineruToken(m.api_token || "")
    setMineruBase(m.api_base || "https://mineru.net")
    setMineruModel(m.model_version === "pipeline" ? "pipeline" : "vlm")
    setMineruPolicy(m.pdf_parse_policy || "smart")
    setMineruGatewayOcr(m.ocr_via_gateway !== false)
    setMineruConfigPath(m.config_path || "")
    setMineruInstalled(!!m.installed)
    setMineruAvailable(!!m.available)
    setMineruInstalling(!!m.installing)
    setMineruInstallDir(m.install_dir || "")
  }

  const startMineruInstall = async () => {
    setMineruBusy(true)
    try {
      const st = await systemApi.installMineru()
      setMineruInstalling(st.state === "installing")
      setMineruLog(st.log || [])
      toast.success("已开始安装 MinerU（独立环境，后台进行）")
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "安装启动失败")
    } finally {
      setMineruBusy(false)
    }
  }

  const releaseMineru = async () => {
    setMineruBusy(true)
    try {
      await systemApi.releaseMineru()
      toast.success("已释放 MinerU 进程")
      const m = await systemApi.getMineru().catch(() => null)
      if (m) applyMineru(m)
    } finally {
      setMineruBusy(false)
    }
  }

  useEffect(() => {
    if (!mineruInstalling) return
    const timer = window.setInterval(() => {
      void systemApi
        .mineruInstallStatus()
        .then(async (st) => {
          setMineruLog(st.log || [])
          if (st.state !== "installing") {
            setMineruInstalling(false)
            const m = await systemApi.getMineru().catch(() => null)
            if (m) applyMineru(m)
            if (st.state === "done") toast.success("MinerU 安装完成，等待 OCR 的资料会自动重试")
            else if (st.state === "failed") toast.error("MinerU 安装失败，详情见日志")
          }
        })
        .catch(() => {})
    }, 2500)
    return () => window.clearInterval(timer)
  }, [mineruInstalling])
  /** 学习强度：点一下就直接存（不用再点保存） */
  const pickStudyTier = async (tier: "gentle" | "normal" | "strict") => {
    if (tier === studyTier) return
    const prev = studyTier
    setStudyTier(tier)
    try {
      await profileApi.put({ study_tier: tier })
      toast.success("已保存学习强度，下次「学这一章」按新档位排")
    } catch (err: unknown) {
      setStudyTier(prev)
      toast.error(err instanceof Error ? err.message : "保存失败")
    }
  }

  const saveProfile = async () => {
    const name = nickname.trim()
    if (!name) {
      toast.error("请先填写称呼")
      return
    }
    setSaving(true)
    try {
      await profileApi.put({
        nickname: name,
        role: role.trim() || "",
        tina_style: tinaStyle,
      })
      setNickname(name)
      const goal = goalText.trim()
      if (goal) {
        await tasksApi.putGoal({ text: goal })
      }
      toast.success("已保存")
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "保存失败")
    } finally {
      setSaving(false)
    }
  }

  const saveTaskLimits = async () => {
    const parseLimit = (raw: string, label: string): number | null | undefined => {
      const t = raw.trim()
      if (!t) return 0
      const n = Number(t)
      if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
        toast.error(`${label}请填非负整数，留空表示不限制`)
        return undefined
      }
      return n
    }
    const count = parseLimit(taskMaxCount, "每日任务上限")
    if (count === undefined) return
    const minutes = parseLimit(taskMaxMinutes, "学习时长上限")
    if (minutes === undefined) return
    setSavingTasks(true)
    try {
      await profileApi.put({
        task_max_daily_count: count,
        task_max_study_minutes: minutes,
      })
      toast.success("任务偏好已保存")
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "保存失败")
    } finally {
      setSavingTasks(false)
    }
  }

  const saveMineru = async () => {
    if (mineruMode === "cloud" && !mineruToken.trim()) {
      toast.error("云端模式需要填写 API Token")
      return
    }
    setSavingMineru(true)
    try {
      const saved = await systemApi.putMineru({
        mode: mineruMode,
        api_token: mineruToken.trim(),
        api_base: mineruBase.trim() || "https://mineru.net",
        model_version: mineruModel,
        pdf_parse_policy: mineruPolicy,
        ocr_via_gateway: mineruGatewayOcr,
      })
      applyMineru(saved)
      toast.success("MinerU 配置已写入服务器配置文件")
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "保存失败")
    } finally {
      setSavingMineru(false)
    }
  }

  return (
    <AppShell maxWidth={720}>
      <PageHeader title="设置" subtitle="外观偏好、个人目标与本地服务" />

      <div className="space-y-5">
        <Card className="overflow-hidden">
          <div className="flex items-center gap-3 px-5 py-3.5 border-b border-line-light bg-paper-2/50">
            <div className="w-8 h-8 rounded-sm bg-sea-subtle text-sea flex items-center justify-center">
              <Palette className="w-4 h-4" strokeWidth={2} />
            </div>
            <h3 className="text-card-title font-semibold text-ink">外观</h3>
          </div>
          <div className="p-5">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div className="min-w-0">
                <p className="text-[14px] font-medium text-ink">主题模式</p>
                <p className="mt-0.5 text-caption text-ink-soft">
                  浅色融合竹绿 / 深色极黑护眼，支持自动跟随系统切换
                </p>
              </div>
              <div className="inline-flex items-center gap-1 p-1 rounded-md bg-paper-2 border border-line-light shrink-0">
                {(
                  [
                    { id: "light", label: "浅色", Icon: Sun },
                    { id: "dark", label: "深色", Icon: Moon },
                    { id: "system", label: "跟随系统", Icon: Monitor },
                  ] as const
                ).map(({ id, label, Icon }) => {
                  const active = (theme || "system") === id
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setTheme(id)}
                      className={cn(
                        "inline-flex items-center gap-1.5 h-8 px-3 rounded-sm text-caption font-medium transition-all duration-150",
                        active
                          ? "bg-surface text-ink shadow-xs border border-line-light"
                          : "text-ink-soft border border-transparent can-hover:hover:text-ink",
                      )}
                    >
                      <Icon className="w-3.5 h-3.5" strokeWidth={2} />
                      {label}
                    </button>
                  )
                })}
              </div>
            </div>
          </div>
        </Card>

        <Card className="overflow-hidden">
          <div className="flex items-center gap-3 px-5 py-3.5 border-b border-line-light bg-paper-2/50">
            <div className="w-8 h-8 rounded-md bg-sea-subtle text-sea flex items-center justify-center">
              <UserRound className="w-4 h-4" strokeWidth={2} />
            </div>
            <h3 className="text-card-title font-semibold text-ink">个人信息</h3>
          </div>
          <div className="p-5 space-y-4">
            {loading ? (
              <p className="text-body text-ink-soft">加载中…</p>
            ) : (
              <>
                <Field label="称呼">
                  <Input
                    value={nickname}
                    onChange={(e) => setNicknameDraft(e.target.value)}
                    placeholder="Tina 怎么叫你"
                    maxLength={40}
                  />
                </Field>
                <Field label="身份（可选）">
                  <Input
                    value={role}
                    onChange={(e) => setRole(e.target.value)}
                    placeholder="例如：考研党、在职学习"
                    maxLength={80}
                  />
                </Field>
                <Field label="学习目标">
                  <textarea
                    value={goalText}
                    onChange={(e) => setGoalText(e.target.value)}
                    rows={3}
                    placeholder="写清楚你想达成什么，任务会按这个排"
                    className="w-full resize-none rounded-sm bg-surface border border-line px-3.5 py-2.5 text-body text-ink placeholder:text-ink-disabled shadow-xs focus:outline-none focus:border-sea-bright/60 focus:ring-2 focus:ring-sea-bright/15"
                  />
                </Field>
                <div className="flex justify-end">
                  <Button onClick={() => void saveProfile()} disabled={saving || loading}>
                    {saving ? "保存中…" : "保存信息"}
                  </Button>
                </div>
              </>
            )}
          </div>
        </Card>

        <Card className="overflow-hidden">
          <div className="flex items-center gap-3 px-5 py-3.5 border-b border-line-light bg-paper-2/50">
            <div className="w-8 h-8 rounded-md bg-sea-subtle text-sea flex items-center justify-center">
              <Sparkles className="w-4 h-4" strokeWidth={2} />
            </div>
            <h3 className="text-card-title font-semibold text-ink">Tina 说话风格</h3>
          </div>
          <div className="p-5 space-y-3">
            <p className="text-small text-ink-soft">
              对话里发 <span className="font-mono text-ink">/tina</span> 只会影响
              <span className="text-ink">当前会话</span>
              （含颜文字本体）；新开对话默认恢复正常语气。这里的选项是偏好备份，不自动套到所有聊天。
            </p>
            <div className="flex gap-2">
              {(
                [
                  { value: "default" as const, label: "默认" },
                  { value: "tsundere" as const, label: "傲娇缇娜" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  disabled={loading || saving}
                  onClick={() => setTinaStyle(opt.value)}
                  className={cn(
                    "h-9 px-3.5 rounded-full text-small font-medium border transition-colors",
                    tinaStyle === opt.value
                      ? "bg-sea text-paper border-sea"
                      : "bg-paper border-line text-ink-soft hover:border-sea/40 hover:text-sea",
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <div className="flex justify-end">
              <Button
                variant="secondary"
                disabled={loading || saving}
                onClick={() => void saveProfile()}
              >
                保存风格
              </Button>
            </div>
          </div>
        </Card>

        <Card className="overflow-hidden">
          <div className="flex items-center gap-3 px-5 py-3.5 border-b border-line-light bg-paper-2/50">
            <div className="w-8 h-8 rounded-md bg-sea-subtle text-sea flex items-center justify-center">
              <ListChecks className="w-4 h-4" strokeWidth={2} />
            </div>
            <h3 className="text-card-title font-semibold text-ink">学习强度</h3>
          </div>
          <div className="p-5 space-y-3">
            <p className="text-small text-ink-soft">
              决定点「学这一章」时怎么排关卡：<span className="text-ink">每关放几道题</span>。
              温柔档只挑最直接的题，先把概念走通；严格档要覆盖易错点和变式，做透才算过。
              改完对之后新排的关卡生效（已经排好的不变）。
            </p>
            <div className="grid gap-2 sm:grid-cols-3">
              {(
                [
                  { value: "gentle" as const, label: "温柔", desc: "每关 2~3 道，少而准" },
                  { value: "normal" as const, label: "标准", desc: "每关 3~6 道，讲练平衡" },
                  { value: "strict" as const, label: "严格", desc: "每关 5~8 道，覆盖易错" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  disabled={loading}
                  onClick={() => void pickStudyTier(opt.value)}
                  className={cn(
                    "rounded-sm border px-3.5 py-2.5 text-left transition-colors",
                    studyTier === opt.value
                      ? "border-sea bg-sea-subtle"
                      : "border-line-light bg-surface hover:border-sea/40",
                  )}
                >
                  <span
                    className={cn(
                      "block text-small font-medium",
                      studyTier === opt.value ? "text-sea" : "text-ink-primary",
                    )}
                  >
                    {opt.label}
                  </span>
                  <span className="mt-0.5 block text-caption text-ink-tertiary">{opt.desc}</span>
                </button>
              ))}
            </div>
          </div>
        </Card>

        <Card className="overflow-hidden">
          <div className="flex items-center gap-3 px-5 py-3.5 border-b border-line-light bg-paper-2/50">
            <div className="w-8 h-8 rounded-md bg-sea-subtle text-sea flex items-center justify-center">
              <ListTodo className="w-4 h-4" strokeWidth={2} />
            </div>
            <h3 className="text-card-title font-semibold text-ink">任务偏好</h3>
          </div>
          <div className="p-5 space-y-4">
            <p className="text-small text-ink-soft">
              给任务 Agent 设硬上限。留空表示不限制，仍由 Agent 根据目标和学情自行决定。
            </p>
            {loading ? (
              <p className="text-body text-ink-soft">加载中…</p>
            ) : (
              <>
                <Field label="每日最多布置几条任务">
                  <Input
                    type="number"
                    min={0}
                    inputMode="numeric"
                    value={taskMaxCount}
                    onChange={(e) => setTaskMaxCount(e.target.value)}
                    placeholder="例如 3；留空不限制"
                  />
                </Field>
                <Field label="今日学习满多少分钟后不再布置">
                  <Input
                    type="number"
                    min={0}
                    inputMode="numeric"
                    value={taskMaxMinutes}
                    onChange={(e) => setTaskMaxMinutes(e.target.value)}
                    placeholder="例如 90；留空不限制"
                  />
                </Field>
                <div className="flex justify-end">
                  <Button
                    variant="secondary"
                    disabled={loading || savingTasks}
                    onClick={() => void saveTaskLimits()}
                  >
                    {savingTasks ? "保存中…" : "保存任务偏好"}
                  </Button>
                </div>
              </>
            )}
          </div>
        </Card>

        <Card className="overflow-hidden">
          <div className="flex items-center gap-3 px-5 py-3.5 border-b border-line-light bg-paper-2/50">
            <div className="w-8 h-8 rounded-md bg-sea-subtle text-sea flex items-center justify-center">
              <HardDrive className="w-4 h-4" strokeWidth={2} />
            </div>
            <h3 className="text-card-title font-semibold text-ink">图片缓存</h3>
          </div>
          <div className="p-5 space-y-3">
            <p className="text-small text-ink-soft">
              对话里发的图和拍照作答的图都存在服务器本地，不会自动清理。清掉之后，
              历史消息与错题回顾里对应的图会显示不出来 —— 但已判分的结论不受影响。
            </p>
            <div className="text-small text-ink">
              当前占用：
              {imgStats
                ? `${imgStats.count} 张 · ${(imgStats.bytes / 1024 / 1024).toFixed(1)} MB`
                : "统计中…"}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" size="sm" onClick={() => void loadImgStats()} disabled={imgBusy}>
                刷新
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void cleanupImages(30)}
                disabled={imgBusy || !imgStats?.count}
              >
                {imgBusy ? "清理中…" : "清理 30 天前的"}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void cleanupImages(0)}
                disabled={imgBusy || !imgStats?.count}
              >
                全部清理
              </Button>
            </div>
          </div>
        </Card>

        <Card className="overflow-hidden">
          <div className="flex items-center gap-3 px-5 py-3.5 border-b border-line-light bg-paper-2/50">
            <div className="w-8 h-8 rounded-md bg-sea-subtle text-sea flex items-center justify-center">
              <FileScan className="w-4 h-4" strokeWidth={2} />
            </div>
            <h3 className="text-card-title font-semibold text-ink">MinerU 文档解析</h3>
          </div>
          <div className="p-5 space-y-4">
            <p className="text-small text-ink-soft">
              扫描件 / 图片 PDF 走 MinerU；文本型 PDF 若公式/结构缺失（数学、理工卷子）也会按下方策略自动走 MinerU。本地模式拉起本机 mineru-api（无需 Token）；云端模式调用 mineru.net，需在官网创建 Token。云端超过 200 页或 200MB 时会自动拆段上传再合并。保存后写入服务器{" "}
              <span className="font-mono text-ink">config.yml</span>。
            </p>            {loading ? (
              <p className="text-body text-ink-soft">加载中…</p>
            ) : (
              <>
                <div>
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-small font-medium text-ink">扫描件优先使用云端 OCR</div>
                      <p className="mt-0.5 text-caption text-ink-tertiary">
                        登录云端账号后无需自配 MinerU：扫描件优先走云端 OCR（每天 500 页 / 单次 50MB）。
                        关闭或云端不可用时自动回退至下方本地 / mineru.net 配置。
                      </p>
                    </div>
                    <Switch
                      checked={mineruGatewayOcr}
                      disabled={savingMineru}
                      onCheckedChange={setMineruGatewayOcr}
                      aria-label="扫描件用云端 OCR"
                    />
                  </div>
                </div>

                <div>
                  <div className="text-small text-ink-soft mb-1.5 font-medium">解析方式</div>
                  <div className="flex gap-2">
                    {(
                      [
                        { value: "local" as const, label: "本地 mineru-api" },
                        { value: "cloud" as const, label: "云端 mineru.net" },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        disabled={savingMineru}
                        onClick={() => setMineruMode(opt.value)}
                        className={cn(
                          "h-9 px-3.5 rounded-full text-small font-medium border transition-colors",
                          mineruMode === opt.value
                            ? "bg-sea text-paper border-sea"
                            : "bg-paper border-line text-ink-soft hover:border-sea/40 hover:text-sea",
                        )}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <div className="text-small text-ink-soft mb-1.5 font-medium">PDF 解析策略</div>
                  <div className="flex flex-wrap gap-2">
                    {(
                      [
                        { value: "smart" as const, label: "智能（可疑走 MinerU）" },
                        { value: "all" as const, label: "全部 PDF 走 MinerU" },
                        { value: "scanned_only" as const, label: "仅扫描件" },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        disabled={savingMineru}
                        onClick={() => setMineruPolicy(opt.value)}
                        className={cn(
                          "h-9 px-3.5 rounded-full text-small font-medium border transition-colors",
                          mineruPolicy === opt.value
                            ? "bg-sea text-paper border-sea"
                            : "bg-paper border-line text-ink-soft hover:border-sea/40 hover:text-sea",
                        )}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                  <p className="text-caption text-ink-tertiary mt-1.5">
                    公式/结构缺失的文本型 PDF（数学、理工卷子）在「智能」下会自动改用 MinerU（强制 OCR）转成带 LaTeX 的解析稿。
                  </p>
                </div>

                {mineruMode === "cloud" ? (
                  <>
                    <Field label="API Token">
                      <Input
                        type="password"
                        autoComplete="off"
                        value={mineruToken}
                        onChange={(e) => setMineruToken(e.target.value)}
                        placeholder="在 mineru.net API 管理页创建"
                      />
                    </Field>
                    <Field label="API 地址">
                      <Input
                        value={mineruBase}
                        onChange={(e) => setMineruBase(e.target.value)}
                        placeholder="https://mineru.net"
                      />
                    </Field>
                    <div>
                      <div className="text-small text-ink-soft mb-1.5 font-medium">模型版本</div>
                      <div className="flex gap-2">
                        {(
                          [
                            { value: "vlm" as const, label: "vlm（推荐）" },
                            { value: "pipeline" as const, label: "pipeline" },
                          ] as const
                        ).map((opt) => (
                          <button
                            key={opt.value}
                            type="button"
                            disabled={savingMineru}
                            onClick={() => setMineruModel(opt.value)}
                            className={cn(
                              "h-9 px-3.5 rounded-full text-small font-medium border transition-colors",
                              mineruModel === opt.value
                                ? "bg-sea text-paper border-sea"
                                : "bg-paper border-line text-ink-soft hover:border-sea/40 hover:text-sea",
                            )}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="space-y-3">
                    <p className="text-small text-ink-soft rounded-sm border border-line bg-paper-2 px-3 py-2.5">
                      本地模式不需要 Token：按需才拉起 <span className="font-mono text-ink">mineru-api</span>（无任务不启动），空闲自动释放。未安装时可一键装到独立环境，不污染应用依赖。
                    </p>
                    <div className="rounded-sm border border-line bg-paper-2 px-3 py-2.5 space-y-2">
                      <div className="text-small text-ink-soft">
                        MinerU 状态：
                        {mineruInstalled
                          ? mineruAvailable
                            ? "已安装 · 运行中"
                            : "已安装 · 未运行（按需启动）"
                          : "未安装"}
                      </div>
                      {mineruInstallDir ? (
                        <div className="text-caption text-ink-disabled break-all">
                          安装目录：{mineruInstallDir}
                        </div>
                      ) : null}
                      <div className="flex flex-wrap gap-2">
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => void startMineruInstall()}
                          disabled={mineruBusy || mineruInstalling}
                        >
                          {mineruInstalling
                            ? "安装中…"
                            : mineruInstalled
                              ? "重新安装 MinerU"
                              : "一键安装 MinerU（独立环境）"}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => void releaseMineru()}
                          disabled={mineruBusy}
                        >
                          释放进程
                        </Button>
                      </div>
                      {mineruLog.length > 0 ? (
                        <pre className="max-h-40 overflow-auto text-caption text-ink-soft bg-surface border border-line-light rounded-sm p-2.5 whitespace-pre-wrap">
                          {mineruLog.slice(-12).join("\n")}
                        </pre>
                      ) : null}
                    </div>
                  </div>
                )}

                {mineruConfigPath ? (
                  <p className="text-caption text-ink-disabled break-all">配置文件：{mineruConfigPath}</p>
                ) : null}

                <div className="flex justify-end">
                  <Button
                    variant="secondary"
                    disabled={loading || savingMineru}
                    onClick={() => void saveMineru()}
                  >
                    {savingMineru ? "保存中…" : "保存 MinerU 配置"}
                  </Button>
                </div>
              </>
            )}
          </div>
        </Card>

        <Card className="overflow-hidden">
          <div className="flex items-center gap-3 px-5 py-3.5 border-b border-line-light bg-paper-2/50">
            <div className="w-8 h-8 rounded-md bg-sea-subtle text-sea flex items-center justify-center">
              <Palette className="w-4 h-4" strokeWidth={2} />
            </div>
            <h3 className="text-card-title font-semibold text-ink">阅读</h3>
          </div>
          <div className="divide-y divide-line-light">
            <div className="px-5 py-3.5">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-small font-medium text-ink">关键词颜色</p>
                  <p className="mt-0.5 text-caption text-ink-tertiary">
                    Tina 和关卡要点里用 <code className="rounded bg-paper-2 px-1">**粗体**</code>{" "}
                    标出的关键词，用这个颜色显示
                  </p>
                </div>
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                {EMPHASIS_PRESETS.map((p) => (
                  <button
                    key={p.value}
                    type="button"
                    onClick={() => {
                      applyEmphasisColor(p.value)
                      setEmphasisColor(p.value)
                    }}
                    className={cn(
                      "flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-caption transition-colors",
                      emphasisColor.toLowerCase() === p.value.toLowerCase()
                        ? "border-sea/40 bg-sea-subtle font-medium text-ink"
                        : "border-line text-ink-soft can-hover:hover:border-line-strong",
                    )}
                  >
                    <span
                      className="h-3 w-3 rounded-full"
                      style={{ backgroundColor: isDark ? p.darkValue : p.value }}
                    />
                    {p.label}
                  </button>
                ))}
                <label
                  className={cn(
                    "flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-caption transition-colors cursor-pointer",
                    !EMPHASIS_PRESETS.some((p) => p.value.toLowerCase() === emphasisColor.toLowerCase())
                      ? "border-sea/40 bg-sea-subtle font-medium text-ink"
                      : "border-line text-ink-soft can-hover:hover:border-line-strong",
                  )}
                >
                  <span
                    className="h-3 w-3 rounded-full border border-line"
                    style={{ backgroundColor: "var(--emphasis-color)" }}
                  />
                  自定义
                  <input
                    type="color"
                    value={emphasisColor}
                    onChange={(e) => {
                      applyEmphasisColor(e.target.value)
                      setEmphasisColor(e.target.value)
                    }}
                    className="h-0 w-0 opacity-0"
                  />
                </label>
              </div>
              <p className="mt-2.5 text-caption text-ink-soft">
                示例：这一关的关键是{" "}
                <strong style={{ color: "var(--emphasis-color)" }}>单调有界</strong>{" "}
                两个条件缺一不可
              </p>
            </div>
          </div>
        </Card>

        <Card id="llm" className="overflow-hidden scroll-mt-4">
          <div className="flex items-center gap-3 px-5 py-3.5 border-b border-line-light bg-paper-2/50">
            <div className="w-8 h-8 rounded-md bg-sea-subtle text-sea flex items-center justify-center">
              <KeyRound className="w-4 h-4" strokeWidth={2} />
            </div>
            <h3 className="text-card-title font-semibold text-ink">模型（LLM）</h3>
            {llm.provider === "gateway" ? (
              <Badge variant="success">使用云端网关</Badge>
            ) : null}
          </div>
          <div className="divide-y divide-line-light">
            <div className="px-5 py-3.5 space-y-3">
              {llm.provider === "gateway" ? (
                <p className="text-small text-ink-soft rounded-sm border border-line bg-paper-2 px-3 py-2.5">
                  已登录 {llm.gateway_email || "云端账号"}：对话、出题、编排默认走云端网关（
                  <span className="font-mono text-ink">{llm.model_name || "deepseek-flash"}</span>
                  ），无需自配 API Key。下方仅作<b>本地备用配置</b>——云端网关不可用时启用。
                </p>
              ) : null}
              <div>
                <label className="text-small font-medium text-ink">API Key</label>
                <p className="mt-0.5 text-caption text-ink-tertiary">
                  {llm.provider === "gateway"
                    ? llm.local_key_set
                      ? "已配置备用 key。填一个可以换掉它。"
                      : "还没配置备用 key（网关不可用时会没有模型可用）。"
                    : llm.api_key_set
                      ? `已配置（${llm.api_key}）。重新填一个可以换 key。`
                      : "还没配置。Tina 的对话、出题、编排都要用它。"}
                </p>
                <Input
                  type="password"
                  className="mt-2"
                  placeholder={llm.provider === "gateway" ? "可选：sk-..." : "sk-..."}
                  value={llmKeyInput}
                  onChange={(e) => setLlmKeyInput(e.target.value)}
                />
              </div>
              <div>
                <label className="text-small font-medium text-ink">接口地址</label>
                <Input
                  className="mt-1.5"
                  placeholder="https://api.deepseek.com"
                  value={llmBase}
                  onChange={(e) => setLlmBase(e.target.value)}
                />
              </div>
              <div>
                <label className="text-small font-medium text-ink">模型名</label>
                <Input
                  className="mt-1.5"
                  placeholder="deepseek-chat"
                  value={llmModel}
                  onChange={(e) => setLlmModel(e.target.value)}
                />
              </div>
              <div className="flex items-center gap-2">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={llmSaving}
                  onClick={() => void saveLlm()}
                >
                  {llmSaving ? (
                    <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" strokeWidth={2} />
                  ) : null}
                  {llmSaving ? "保存中…" : "保存"}
                </Button>
                {llmSaved ? (
                  <span className="text-caption text-success">已保存，下次对话生效</span>
                ) : null}
              </div>
              <p className="text-caption text-ink-disabled break-all">
                {llm.provider === "gateway"
                  ? `当前模型路由：云端托管网关（${llm.model_name || "默认模型"}）`
                  : `配置文件：${llm.env_path}`}
              </p>
            </div>
          </div>
        </Card>

        {/* ─── 云端同步 ─────────────────────────────────────── */}
        <Card id="sync" className="overflow-hidden scroll-mt-4">
          <div className="flex items-center gap-3 px-5 py-3.5 border-b border-line-light bg-paper-2/50">
            <div className="w-8 h-8 rounded-md bg-sea-subtle text-sea flex items-center justify-center">
              <RefreshCw className="w-4 h-4" strokeWidth={2} />
            </div>
            <h3 className="text-card-title font-semibold text-ink">云端同步</h3>
            {zhixu?.logged_in ? (
              <Badge variant="success">已连接</Badge>
            ) : (
              <Badge variant="neutral">未连接</Badge>
            )}
          </div>
          <div className="divide-y divide-line-light">
            <Row
              icon={UserRound}
              title="当前账号"
              desc={
                zhixu?.logged_in
                  ? zhixu.email || "已登录"
                  : zhixu
                    ? "未登录云端账号（本地功能照常可用）"
                    : "后端暂不支持云端账号"
              }
              control={
                !zhixu?.logged_in && zhixu?.configured ? (
                  <Button variant="secondary" size="sm" onClick={() => navigate("/login")}>
                    去登录
                  </Button>
                ) : null
              }
            />
            <Row
              icon={RefreshCw}
              title="上次同步"
              desc={latestSyncTime(syncStatus) || "还没有同步过"}
              control={null}
            />
            <Row
              icon={RefreshCw}
              title="待同步"
              desc={
                syncStatus
                  ? `${syncStatus.pending} 条等待上传`
                  : "同步状态不可用"
              }
              control={
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={syncing}
                  onClick={() => void runSync()}
                >
                  {syncing ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={2} />
                  ) : (
                    <RefreshCw className="w-3.5 h-3.5" strokeWidth={2} />
                  )}
                  {syncing ? "同步中…" : "立即同步"}
                </Button>
              }
            />
          </div>
          <div className="px-5 py-3 border-t border-line-light">
            <p className="text-caption text-ink-tertiary">
              登录云端账号后，笔记、学习进度和答题记录会自动在多台设备间同步；
              未登录也能照常离线使用。
            </p>
          </div>
        </Card>

        <Card className="overflow-hidden">
          <div className="flex items-center gap-3 px-5 py-3.5 border-b border-line-light bg-paper-2/50">
            <div className="w-8 h-8 rounded-md bg-sea-subtle text-sea flex items-center justify-center">
              <MessageSquareText className="w-4 h-4" strokeWidth={2} />
            </div>
            <h3 className="text-card-title font-semibold text-ink">提示词</h3>
          </div>
          <div className="divide-y divide-line-light">
            <Row
              icon={MessageSquareText}
              title="查看提示词"
              desc="Tina 的人设、出题与编排规则、判题标准——都是可见的"
              control={<ChevronRight className="w-4 h-4 text-ink-disabled" strokeWidth={2} />}
              onClick={() => navigate("/settings/prompts")}
            />
          </div>
        </Card>

        <Card className="overflow-hidden">
          <button
            type="button"
            onClick={() => setAdvancedOpen((v) => !v)}
            aria-expanded={advancedOpen || !server.ok}
            className="w-full flex items-center gap-3 px-5 py-3.5 bg-paper-2/50 text-left can-hover:hover:bg-paper-2 transition-colors"
          >
            <div className="w-8 h-8 rounded-md bg-sea-subtle text-sea flex items-center justify-center shrink-0">
              <Server className="w-4 h-4" strokeWidth={2} />
            </div>
            <div className="min-w-0 flex-1">
              <h3 className="text-card-title font-semibold text-ink">高级 · 本地与云端服务</h3>
            </div>
            {server.ok ? <Badge variant="success">正常</Badge> : <Badge variant="neutral">异常</Badge>}
            <ChevronDown
              className={cn(
                "w-4 h-4 text-ink-disabled transition-transform duration-150 shrink-0",
                (advancedOpen || !server.ok) && "rotate-180",
              )}
              strokeWidth={2}
            />
          </button>
          {(advancedOpen || !server.ok) && (
            <div className="divide-y divide-line-light border-t border-line-light">
              <Row
                icon={server.ok ? Wifi : WifiOff}
                title="本地后端地址"
                desc={apiBase || "默认本机服务"}
                control={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => navigate("/setup")}
                  >
                    重新配置
                  </Button>
                }
              />
              {zhixu?.base_url ? (
                <Row
                  icon={Server}
                  title="云端服务地址"
                  desc={zhixu.base_url}
                  control={<span className="text-caption text-ink-disabled">服务端配置</span>}
                />
              ) : null}
              <Row
                icon={server.ok ? Wifi : WifiOff}
                title="连接状态"
                desc={server.message || "检测中…"}
                control={
                  server.ok ? <Badge variant="success">正常</Badge> : <Badge variant="neutral">异常</Badge>
                }
              />
            </div>
          )}
        </Card>
      </div>
    </AppShell>
  )
}

/** 时间戳 → 「2025-01-02 09:30」；解析不了就原样显示 */
function formatSyncTime(value?: string | null): string {
  if (!value) return ""
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return value
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 上次同步时间 = pull / push 里更晚的那个 */
function latestSyncTime(status: ZhixuSyncStatus | null): string {
  if (!status) return ""
  const candidates = [status.last_pull_at, status.last_push_at].filter(
    (v): v is string => !!v,
  )
  if (candidates.length === 0) return ""
  const parsed = candidates
    .map((raw) => ({ raw, ts: new Date(raw).getTime() }))
    .filter((item) => Number.isFinite(item.ts))
    .sort((a, b) => b.ts - a.ts)
  return formatSyncTime(parsed.length > 0 ? parsed[0].raw : candidates[0])
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="block text-small text-ink-soft mb-1.5 font-medium">{label}</label>
      {children}
    </div>
  )
}

function Row({
  icon: Icon,
  title,
  desc,
  control,
  onClick,
}: {
  icon: typeof Server
  title: string
  desc: string
  control: React.ReactNode
  onClick?: () => void
}) {
  return (
    <div
      className={cn(
        "flex items-center gap-3 px-5 py-3.5",
        onClick && "cursor-pointer hover:bg-paper-2 transition-colors",
      )}
      onClick={onClick}
      role={onClick ? "button" : undefined}
    >
      <Icon className="w-[18px] h-[18px] text-ink-disabled shrink-0" strokeWidth={2} />
      <div className="flex-1 min-w-0">
        <div className="text-body text-ink font-medium">{title}</div>
        <div className="text-small text-ink-soft truncate">{desc}</div>
      </div>
      {control}
    </div>
  )
}
