import {
  createContext,
  useContext,
  useState,
  useCallback,
  useEffect,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react"
import {
  isServerConfigured,
  checkServerHealth,
  clearApiBase,
  getApiBase,
  getStoredNickname,
  setStoredNickname,
  profileApi,
  authApi,
  UNAUTHORIZED_EVENT,
} from "@/lib/api"
import { invalidateZhixuLoginCache } from "@/hooks/usePageSync"

import { planningGeneration, resetPlanningCapability, subscribePlanningGeneration } from "@/lib/planningCapability"

interface User {
  id: number
  email: string
  nickname: string
  username?: string
  is_active: boolean
  nicknameReady: boolean
}

interface ServerState {
  checked: boolean
  ok: boolean
  message: string
}

/** 登录状态机 */
export type AuthPhase = "unknown" | "need_setup" | "need_login" | "authed"

interface AuthState {
  user: User
  serverConfigured: boolean
  server: ServerState
  /** 登录状态：unknown=检测中 */
  authPhase: AuthPhase
  username: string | null
  /** 每次运行/进入应用时调用：检测当前服务器是否正常运行 */
  checkServer: () => Promise<boolean>
  /** 重新检测登录状态 */
  refreshAuth: () => Promise<AuthPhase>
  /** 首次创建管理员账号 */
  setupAccount: (username: string, password: string) => Promise<void>
  /** 登录 */
  login: (username: string, password: string) => Promise<void>
  /** 退出登录 */
  logout: () => Promise<void>
  /** 重新配置服务器地址（跳回设置页） */
  resetServer: () => void
  /** 设置本地昵称（有无名称时调用） */
  setNickname: (name: string) => void
  nicknameReady: boolean
}

const AuthContext = createContext<AuthState | null>(null)

const LOCAL_EMAIL = "local@zhishi.local"

export function AuthProvider({ children }: { children: ReactNode }) {
  const [serverConfigured] = useState<boolean>(() => isServerConfigured())
  const [server, setServer] = useState<ServerState>({
    checked: false,
    ok: false,
    message: "",
  })
  const [nickname, setNicknameState] = useState<string>(() => getStoredNickname())
  const [nicknameReady, setNicknameReady] = useState(false)
  const base = useSyncExternalStore(subscribePlanningGeneration, getApiBase)
  const [statusBase, setStatusBase] = useState(base)
  const [phase, setAuthPhase] = useState<AuthPhase>("unknown")
  const authPhase = statusBase === base ? phase : "unknown"
  const [username, setUsername] = useState<string | null>(null)
  const previousUsernameRef = useRef<string | null>(null)
  const authCheck = useRef(0)
  const bootstrapRequest = useRef<Promise<void>>(undefined)

  const applyStatus = useCallback((status: Awaited<ReturnType<typeof authApi.status>>): AuthPhase => {
    const phase = !status.configured ? "need_setup" : status.authenticated ? "authed" : "need_login"
    const identity = phase === "authed" ? status.username ?? null : null
    if (previousUsernameRef.current !== identity || phase !== "authed") resetPlanningCapability()
    if (previousUsernameRef.current && identity && previousUsernameRef.current !== identity) {
      setStoredNickname("")
      setNicknameState("")
    }
    previousUsernameRef.current = identity
    setUsername(status.username ?? null)
    if (status.nickname != null) {
      const name = String(status.nickname).trim()
      setStoredNickname(name)
      setNicknameState(name)
      setNicknameReady(true)
    }
    setStatusBase(getApiBase())
    setAuthPhase(phase)
    return phase
  }, [])

  const loadProfile = useCallback(async () => {
    const generation = planningGeneration()
    try {
      const profile = await profileApi.get()
      if (generation !== planningGeneration()) return
      // 切换账号时新账号可能没有昵称；不能继续沿用上一个账号的本地昵称。
      const nextNickname = (profile?.nickname || "").trim()
      setStoredNickname(nextNickname)
      setNicknameState(nextNickname)
      setNicknameReady(true)
    } catch {
      if (generation !== planningGeneration()) return
      // 档案没拿到时不要继续展示上一个账号的本地昵称；宁可先显示“学习者”。
      setStoredNickname("")
      setNicknameState("")
      setNicknameReady(true)
    }
  }, [])

  const refreshAuth = useCallback(async (): Promise<AuthPhase> => {
    // 登录态可能刚变（登录/登出/换账号），云端登录缓存作废，
    // 否则页面级同步会按旧状态决定「要不要 pull」。
    invalidateZhixuLoginCache()
    if (!isServerConfigured()) {
      setAuthPhase("unknown")
      return "unknown"
    }
    const check = ++authCheck.current
    const base = getApiBase()
    const current = () => check === authCheck.current && base === getApiBase()
    try {
      const status = await authApi.status()
      if (!current()) return "unknown"
      const phase = applyStatus(status)
      if (phase === "authed") await loadProfile()
      return phase
    } catch {
      if (current()) {
        resetPlanningCapability()
        setAuthPhase("unknown")
      }
      return "unknown"
    }
  }, [applyStatus, loadProfile])

  useEffect(() => {
    let cancelled = false
    if (!isServerConfigured()) {
      return
    }
    const check = ++authCheck.current
    const base = getApiBase()
    const current = () => !cancelled && check === authCheck.current && base === getApiBase()
    const bootstrap = async () => {
      try {
        let status = await authApi.status()
        if (current() && !status.authenticated) {
          // 桌面端重启后 cookie 可能已过期，但账号凭据仍在：尝试设备级自动恢复
          try {
            const remote = await authApi.zhixuStatus()
            if (current() && remote.logged_in) {
              await authApi.zhixuDeviceSession()
              status = await authApi.status()
            }
          } catch {
            /* 没有可恢复凭据：继续走登录页 */
          }
        }
        if (current() && applyStatus(status) === "authed") void loadProfile()
      } catch {
        if (current()) setAuthPhase("unknown")
      }
    }
    const request = bootstrap()
    bootstrapRequest.current = request
    void request.finally(() => {
      if (bootstrapRequest.current === request) bootstrapRequest.current = undefined
    })
    return () => {
      cancelled = true
    }
  }, [base, applyStatus, loadProfile])

  useEffect(() => {
    const onUnauthorized = () => {
      // 会话失效：重新查状态，别盲目设 need_login（未初始化时还得留在创建账号页）
      void refreshAuth()
    }
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized)
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized)
  }, [refreshAuth])

  const checkServer = useCallback(async (): Promise<boolean> => {
    const result = await checkServerHealth()
    setServer({
      checked: true,
      ok: result.ok,
      message: result.message,
    })
    if (result.ok) {
      if (bootstrapRequest.current) await bootstrapRequest.current
      else await refreshAuth()
    }
    return result.ok
  }, [refreshAuth])

  const setupAccount = useCallback(
    async (name: string, password: string) => {
      await authApi.setup(name, password)
      await refreshAuth()
    },
    [refreshAuth],
  )

  const login = useCallback(
    async (name: string, password: string) => {
      authCheck.current += 1
      resetPlanningCapability()
      setAuthPhase("unknown")
      try {
        await authApi.login(name, password)
      } finally {
        await refreshAuth()
      }
    },
    [refreshAuth],
  )

  const logout = useCallback(async () => {
    authCheck.current += 1
    previousUsernameRef.current = null
    resetPlanningCapability()
    setUsername(null)
    setAuthPhase("need_login")
    try {
      await authApi.logout()
    } catch {
      /* 忽略：本地照样清状态 */
    }
    invalidateZhixuLoginCache()
    setStoredNickname("")
    setNicknameState("")
  }, [])

  const resetServer = useCallback(() => {
    clearApiBase()
    window.location.href = "/setup"
  }, [])

  const setNickname = useCallback((name: string) => {
    setStoredNickname(name)
    setNicknameState(getStoredNickname())
    const trimmed = (name || "").trim()
    if (trimmed) {
      void profileApi.put({ nickname: trimmed }).catch(() => {})
    }
  }, [])

  const user: User = {
    id: 1,
    email: LOCAL_EMAIL,
    nickname: nickname || "学习者",
    username: username || "local",
    is_active: true,
    nicknameReady,
  }

  return (
    <AuthContext.Provider
      value={{
        user,
        serverConfigured,
        server,
        authPhase,
        username,
        checkServer,
        refreshAuth,
        setupAccount,
        login,
        logout,
        resetServer,
        setNickname,
        nicknameReady,
      }}
    >
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error("useAuth must be used within AuthProvider")
  return ctx
}
