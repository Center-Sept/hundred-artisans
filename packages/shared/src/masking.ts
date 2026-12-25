/**
 * 统一敏感字段与脱敏规则。
 *
 * 网关的审计写入/读取序列化层与管理台的 CSV 导出共用这一份清单和函数，
 * 保证「API 看到的」「页面看到的」「导出的 CSV」三者一致。规则分两类：
 *
 * 1. 凭据类（{@link SENSITIVE_KEY_PATTERN}）：值永久丢弃，连键都不保留，
 *    避免口令/令牌进入任何持久化或导出内容。
 * 2. 个人信息类（{@link PII_KEY_PATTERN}）：键保留、值按类型打码（邮箱、手机号、
 *    工号/证件号），既满足最小展示需要，又不把原文写进日志、审计或导出文件。
 *
 * 所有打码函数都是幂等的：对已经打过码的值再次调用结果不变，因此写入时
 * 打码 + 读取时再打码（覆盖历史数据）不会产生双重痕迹。
 */

/** 凭据类键：命中则整条丢弃（大小写不敏感）。 */
export const SENSITIVE_KEY_PATTERN =
  /pass(phrase|word|wd)?|pwd|api[-_]?key|private[-_]?key|secret|token|cookie|hash|authorization|credential|salt|session|otp|csrf|signature|bearer|jwt|auth/i

/** 个人信息类键：命中则值打码而不是丢弃。 */
export const PII_KEY_PATTERN =
  /e-?mail|phone|mobile|employee[-_]?(?:no|id)|staff[-_]?(?:no|id)|job[-_]?number|id[-_]?card|身份证|手机号|邮箱|工号/i

/** 统一的打码占位。 */
export const MASK = '***'

/** 值里直接内嵌凭据的形态：Authorization 头、Bearer、URL 查询参数、URL userinfo。 */
const AUTHORIZATION_VALUE = /\bauthorization\s*[:=]/i
const BEARER_VALUE = /\bbearer\s+\S+/i
const SECRET_QUERY_PARAM = /\b(?:pass(?:word)?|passwd|pwd|token|secret|api[-_]?key)=/i
const URL_USERINFO = /^[a-z][a-z0-9+.-]*:\/\/[^/@\s]*@/i

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key)
}

export function isPiiKey(key: string): boolean {
  return PII_KEY_PATTERN.test(key)
}

/** 字符串是否带有内嵌凭据（用于普通字段值的兜底脱敏）。 */
export function containsInlineCredential(value: string): boolean {
  return (
    AUTHORIZATION_VALUE.test(value) ||
    BEARER_VALUE.test(value) ||
    SECRET_QUERY_PARAM.test(value) ||
    URL_USERINFO.test(value)
  )
}

/**
 * 邮箱打码：保留本地部分首字符与完整域名（`alice@example.com` → `a***@example.com`）。
 * 没有 `@` 或域名缺失时整体打码。
 */
export function maskEmail(value: string): string {
  const at = value.lastIndexOf('@')
  if (at <= 0 || at === value.length - 1) return MASK
  const local = value.slice(0, at)
  const domain = value.slice(at + 1)
  const head = local.slice(0, 1)
  return `${head === '*' ? MASK : `${head}${MASK}`}@${domain}`
}

/**
 * 手机号打码：仅保留数字，前 3 位 + `****` + 后 4 位。
 * 分隔符不保留；少于 7 位数字整体打码。
 */
export function maskPhone(value: string): string {
  const digits = value.replace(/\D/g, '')
  if (digits.length < 7) return MASK
  return `${digits.slice(0, 3)}****${digits.slice(-4)}`
}

/**
 * 工号 / 证件号等标识打码：保留末尾 2 位（`EMP-0012` → `***12`）。
 * 长度不超过 2 时整体打码。
 */
export function maskIdentifier(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length <= 2) return MASK
  return `${MASK}${trimmed.slice(-2)}`
}

/** 按字段名选择打码方式；非字符串值统一视为标识处理。 */
export function maskPiiValue(key: string, value: unknown): string {
  const text = typeof value === 'string' ? value : String(value)
  if (/e-?mail|邮箱/i.test(key)) return maskEmail(text)
  if (/phone|mobile|手机号/i.test(key)) return maskPhone(text)
  return maskIdentifier(text)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value) as object | null
  return prototype === Object.prototype || prototype === null
}

const MAX_DEPTH = 8

/**
 * 对任意 JSON 形态的值做统一脱敏：丢弃凭据键、打码个人信息键、普通字符串里
 * 内嵌的凭据整体替换为占位。数组与普通对象递归处理，其它类型原样返回。
 * 不含预算截断（调用方读取的是已按 32KB 上限落库的数据）；超过递归上限时
 * 用 `[truncated]` 标记，与审计写入层的截断语义一致。
 */
export function maskDeep(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return '[truncated]'
  if (typeof value === 'string') {
    return containsInlineCredential(value) ? MASK : value
  }
  if (Array.isArray(value)) {
    return value.map((child) => maskDeep(child, depth + 1))
  }
  if (isPlainObject(value)) {
    const cleaned: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value)) {
      if (isSensitiveKey(key)) continue
      cleaned[key] = isPiiKey(key) ? maskPiiValue(key, child) : maskDeep(child, depth + 1)
    }
    return cleaned
  }
  return value
}
