const BLANK_REDO_KEY = "zhujian.blankRedo"

/** 默认开启「空白二刷」：进入历史错题或复测时默认遮蔽历史笔迹与解析 */
export function getBlankRedoPref(): boolean {
  try {
    const raw = localStorage.getItem(BLANK_REDO_KEY)
    return raw === null ? true : raw === "1"
  } catch {
    return true
  }
}

export function setBlankRedoPref(enabled: boolean): void {
  try {
    localStorage.setItem(BLANK_REDO_KEY, enabled ? "1" : "0")
  } catch {
    /* ignore */
  }
}
