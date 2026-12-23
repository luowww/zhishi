/** 云端账号标识校验：邮箱或 11 位中国大陆手机号（注册/登录共用）。 */

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
export const PHONE_RE = /^1[3-9]\d{9}$/

export function isPhoneIdentifier(value: string): boolean {
  return PHONE_RE.test((value || "").trim())
}

export function isValidAccountIdentifier(value: string): boolean {
  const text = (value || "").trim()
  return PHONE_RE.test(text) || EMAIL_RE.test(text)
}

/** 返回本地化的格式错误文案；合法返回空串。 */
export function accountIdentifierError(value: string): string {
  const text = (value || "").trim()
  if (!text) return "请先填写邮箱或手机号"
  if (PHONE_RE.test(text) || EMAIL_RE.test(text)) return ""
  if (/^\d+$/.test(text)) return "请输入 11 位手机号"
  return "请输入完整的邮箱地址或 11 位手机号"
}
