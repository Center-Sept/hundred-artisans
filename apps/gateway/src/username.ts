/**
 * 用户名契约的唯一实现。
 *
 * 管理员创建用户、租户入口 `/t/<username>/` 与 Docker 驱动必须使用**同一套**规则：
 * 任何一处的规则更宽，都会产生「能登录、但永远起不来容器」的账号（容器名/代理白名单
 * 会拒绝这类名字），或者入口可解析但驱动拒绝的路径。因此不要在别处再写一份正则。
 *
 * 规则：
 * - 去掉首尾空白后再校验；带首尾空白的输入直接拒绝（不默认修正，避免“同名”歧义）；
 * - 只允许 ASCII 字母/数字/下划线/点/连字符，首字符为字母、数字或下划线；
 * - 不允许 `..`（会被当成路径穿越的组成部分）；
 * - 长度 1–32。
 */

export const USERNAME_MAX_LENGTH = 32

/** 与驱动容器名 `hundred-artisans-u-<username>` 和入口路径共用的字符集。 */
export const USERNAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/

/** 是否已是规范形式（已 trim、字符集/长度/`..` 都合法）。 */
export function isValidUsername(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= USERNAME_MAX_LENGTH &&
    !value.includes('..') &&
    USERNAME_RE.test(value)
  )
}

/**
 * 把外部输入规范化为用户名；不合法时返回 `null`。
 *
 * 只接受字符串；首尾空白不会被静默去掉后接受，而是整体拒绝（`trim()` 后的值必须与
 * 输入逐字相等）。调用方拿到 null 时统一返回 400。
 */
export function normalizeUsername(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed !== raw) return null
  return isValidUsername(trimmed) ? trimmed : null
}
