export {}

declare global {
  interface Window {
    zhishi?: {
      isElectron?: boolean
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
    }
  }
}
