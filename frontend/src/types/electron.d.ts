export {}

export type UpdateHighlightType = "new" | "improve" | "fix" | "note"

export interface UpdateHighlight {
  type: UpdateHighlightType
  text: string
}

export interface UpdateRelease {
  version: string
  date?: string
  highlights: UpdateHighlight[]
}

export interface UpdateState {
  supported?: boolean
  platform?: string
  status:
    | "idle"
    | "checking"
    | "available"
    | "up-to-date"
    | "downloading"
    | "ready"
    | "installing"
    | "error"
    | string
  shellVersion?: string
  currentVersion?: string
  currentVersionCode?: number
  latestVersion?: string
  latestVersionCode?: number
  updateType?: string
  notes?: string
  highlights?: UpdateHighlight[]
  releases?: UpdateRelease[]
  size?: number
  progress?: { received: number; total: number; percent: number } | null
  error?: string
  checkedAt?: string
}

declare global {
  interface Window {
    zhishi?: {
      isElectron?: boolean
      isAndroid?: boolean
      platform?: string
      backendUrl?: string
      versions?: { electron?: string; chrome?: string }
      minimizeWindow?: () => Promise<void>
      toggleMaximizeWindow?: () => Promise<boolean>
      closeWindow?: () => Promise<void>
      isWindowMaximized?: () => Promise<boolean>
      onWindowMaximizedChange?: (handler: (maximized: boolean) => void) => () => void
      getBackendLogs?: () => Promise<unknown>
      clearBackendLogs?: () => Promise<unknown>
      openBackendLogFile?: () => Promise<unknown>
      openExternal?: (url: string) => Promise<boolean>
      onBackendLog?: (handler: (line: string) => void) => () => void
      getUpdateState?: () => Promise<UpdateState>
      checkForUpdates?: () => Promise<UpdateState>
      restartToUpdate?: () => Promise<{ ok: boolean; message?: string }>
      startUpdate?: () => Promise<UpdateState | { ok: boolean }>
      backgroundUpdate?: () => Promise<{ ok: boolean }>
      onUpdateStatus?: (handler: (state: UpdateState) => void) => () => void
    }
  }
}
