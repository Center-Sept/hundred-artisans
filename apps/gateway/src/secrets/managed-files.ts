import type { SecretKind } from './crypto.js'

export { buildTar } from './tar.js'

/** 托管文件落点相对 /home/artisan；content 原样解包。 */
export interface ManagedFile {
  path: string
  content: string
  mode: number
}

const FILE_MODE = 0o600

export const MANAGED_BEGIN = '# hundred-artisans managed begin'
export const MANAGED_END = '# hundred-artisans managed end'

/** 标记损坏（只有 begin、只有 end、顺序颠倒或重复）时抛出，调用方据此 409。 */
export class ManagedBlockError extends Error {
  readonly code: 'corrupt' = 'corrupt'

  constructor(detail: string) {
    super(`corrupt: ${detail}`)
    this.name = 'ManagedBlockError'
  }
}

/**
 * 凭据值会直接参与 shell/git 配置拼装，出现空白、控制字符时拒绝写入，
 * 避免把额外配置行注入 .git-credentials。
 */
export class InvalidSecretValueError extends Error {
  readonly code: 'invalid-secret-value' = 'invalid-secret-value'

  constructor(kind: SecretKind, detail: string) {
    super(`invalid-secret-value: ${kind} ${detail}`)
    this.name = 'InvalidSecretValueError'
  }
}

/** Git 主机默认占位（RFC 2606 示例域）；部署时用 HA_GIT_HOST 指向企业自有 Git 服务。 */
const GITLAB_HOST = process.env.HA_GIT_HOST ?? 'git.example.com'
const SSH_HOST = GITLAB_HOST
// 占位 host key（非真实指纹），部署时替换为企业 Git 服务真实公钥。
const SSH_KNOWN_HOST_KEY =
  `${GITLAB_HOST} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIZmFrZSBob3N0IGtleSBmb3IgZG9jcw`

const SSH_CONFIG = [
  `Host ${SSH_HOST}`,
  '    IdentityFile ~/.ssh/hundred-artisans',
  '    IdentitiesOnly yes',
  '    StrictHostKeyChecking yes',
  '',
].join('\n')

const MAIL_ENV_SHIM = '[ -f "$HOME/.config/hundred-artisans/mail.env" ] && . "$HOME/.config/hundred-artisans/mail.env"\n'

function withNewline(value: string): string {
  return value.endsWith('\n') ? value : `${value}\n`
}

/** 单引号包裹，内部单引号按 shell 规则转义。 */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function gitConfig(sshPresent: boolean): string {
  const lines = ['[credential]', '\thelper = store']
  // SSH 优先：PAT 保留但不改写 URL，避免两种认证方式互相打架。
  if (!sshPresent) {
    lines.push('[url "https://git.example.com/"]', '\tinsteadOf = git@git.example.com:')
  }
  return `${lines.join('\n')}\n`
}

function assertCredentialToken(kind: SecretKind, value: string): string {
  if (/[\s\0]/.test(value)) {
    throw new InvalidSecretValueError(kind, 'contains whitespace or control characters')
  }
  return value
}

/**
 * 唯一的凭据值校验入口：路由在落库前、apply 在拼装托管文件前都走这里。
 * 复用 PAT 的空白/控制字符检查，SSH 私钥要求 PEM 头，所有类型拒绝 `\0`/`\r`。
 */
export function validateSecretValue(kind: SecretKind, value: string): void {
  if (value === '') throw new InvalidSecretValueError(kind, 'is empty')
  if (value.includes('\0') || value.includes('\r')) {
    throw new InvalidSecretValueError(kind, 'contains control characters')
  }
  if (kind === 'gitlab-pat') assertCredentialToken(kind, value.trim())
  // 腾讯会议 Token 是单个不透明串，直接放进文件并在请求头回传；空白/控制字符没有合法用途。
  if (kind === 'tencent-meeting-token') assertCredentialToken(kind, value.trim())
  if (kind === 'gitlab-ssh-key' && !value.startsWith('-----BEGIN')) {
    throw new InvalidSecretValueError(kind, 'is not a private key')
  }
}

function managedBlock(body: string): string {
  const text = body.replace(/\r\n/g, '\n').replace(/^\n+/, '').replace(/\n+$/, '')
  if (text === '') return ''
  return [MANAGED_BEGIN, ...text.split('\n'), MANAGED_END].join('\n')
}

function appendBlock(existing: string, block: string): string {
  const lines = existing === '' ? [] : existing.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  lines.push(...block.split('\n'), '')
  return lines.join('\n')
}

/**
 * 只替换 `# hundred-artisans managed begin/end` 之间的段落，保留用户自己的配置。
 * 没有标记时追加；body 为空时移除托管段；标记不完整/重复时抛 ManagedBlockError。
 */
export function mergeManagedBlock(existing: string, body: string): string {
  const block = managedBlock(body)
  const lines = existing === '' ? [] : existing.split('\n')
  const begins: number[] = []
  const ends: number[] = []
  lines.forEach((line, index) => {
    const marker = line.trim()
    if (marker === MANAGED_BEGIN) begins.push(index)
    else if (marker === MANAGED_END) ends.push(index)
  })

  if (begins.length === 0 && ends.length === 0) {
    if (block === '') return existing
    return appendBlock(existing, block)
  }
  if (begins.length !== 1 || ends.length !== 1) {
    throw new ManagedBlockError('managed block markers are repeated or incomplete')
  }
  const begin = begins[0] as number
  const end = ends[0] as number
  if (end < begin) throw new ManagedBlockError('managed block end precedes begin')

  const merged = [...lines.slice(0, begin)]
  if (block !== '') merged.push(...block.split('\n'))
  merged.push(...lines.slice(end + 1))
  return merged.join('\n')
}

function appendLine(existing: string, line: string): string {
  const lines = existing === '' ? [] : existing.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  lines.push(line, '')
  return lines.join('\n')
}

/** 删除匹配的托管行后追加托管行；body 为空时只保留用户自己的行。 */
function mergeManagedLines(
  existing: string,
  body: string,
  isManaged: (trimmed: string) => boolean,
): string {
  const kept = existing.split('\n').filter((line) => !isManaged(line.trim()))
  const merged = kept.join('\n')
  return body === '' ? merged : appendLine(merged, body.replace(/\n+$/, ''))
}

/** credential-store 行的主机字段：最后一个 `@` 之后、路径/端口之前。 */
function credentialHost(line: string): string | null {
  const at = line.lastIndexOf('@')
  if (at === -1) return null
  const host = line.slice(at + 1).split('/')[0] ?? ''
  return host.split(':')[0] ?? null
}

/**
 * `.git-credentials` 按主机合并：只管理 `git.example.com` 那一行，其它凭据行原样保留。
 * 主机按字段精确比较（`@git.example.com.evil` 不能被误删）；标记注释不是 credential-store
 * 的合法语法，因此这里按行过滤而不是插入标记段。
 */
export function mergeGitCredentials(existing: string, body: string): string {
  return mergeManagedLines(
    existing,
    body,
    (trimmed) => trimmed !== '' && credentialHost(trimmed) === GITLAB_HOST,
  )
}

/**
 * `.ssh/known_hosts` 按主机字段合并：只管理 `git.example.com` 的 host key，
 * 其它主机的信任条目原样保留；没有 SSH 私钥时只保留用户自己的行。
 */
export function mergeKnownHosts(existing: string, body: string): string {
  return mergeManagedLines(
    existing,
    body,
    (trimmed) => trimmed !== '' && trimmed.split(/\s+/)[0] === GITLAB_HOST,
  )
}

/**
 * 由解密后的凭据生成完整托管文件集合。**始终返回全部托管路径**：缺失的凭据
 * 以空内容覆盖旧文件（Docker archive 只会新增/覆盖，不会删除），空内容的
 * .gitconfig / .ssh/config 交给 Task 6 用空托管段移除。没有实质内容的文件
 * （.oag-token 等）被覆盖成空文件，凭据即不再存在。凭据缺失、值非法时 fail closed。
 */
export function buildManagedFiles(values: Partial<Record<SecretKind, string>>): ManagedFile[] {
  const files: ManagedFile[] = []
  const add = (path: string, content: string): void => {
    files.push({ path, content, mode: FILE_MODE })
  }

  const oag = values['oag-pat']
  const hasOag = oag !== undefined && oag.trim() !== ''
  add('.oag-token', hasOag ? withNewline(oag.trim()) : '')

  const pat = values['gitlab-pat']
  const sshKey = values['gitlab-ssh-key']
  const hasPat = pat !== undefined && pat.trim() !== ''
  const hasSsh = sshKey !== undefined && sshKey.trim() !== ''

  add(
    '.git-credentials',
    hasPat ? `https://oauth2:${assertCredentialToken('gitlab-pat', pat.trim())}@${GITLAB_HOST}\n` : '',
  )
  add('.gitconfig', hasPat ? gitConfig(hasSsh) : '')

  add('.ssh/hundred-artisans', hasSsh ? withNewline(sshKey) : '')
  add('.ssh/config', hasSsh ? SSH_CONFIG : '')
  add('.ssh/known_hosts', hasSsh ? `${SSH_KNOWN_HOST_KEY}\n` : '')

  const authcode = values['mail-authcode']
  const hasAuthcode = authcode !== undefined && authcode !== ''
  add(
    '.config/hundred-artisans/mail.env',
    hasAuthcode ? `export MAIL_AUTHCODE=${shellQuote(authcode.trim())}\n` : '',
  )
  add('.claude/skills/team-report/env.local.sh', hasAuthcode ? MAIL_ENV_SHIM : '')

  const meetingToken = values['tencent-meeting-token']
  const hasMeetingToken = meetingToken !== undefined && meetingToken.trim() !== ''
  // tencent-meeting-mcp 的脚本在 TENCENT_MEETING_TOKEN 缺失时读取本文件（见该 skill 的
  // tencent_meeting.py）；保存后下一次工具调用即可用，不需要重启租户。
  add(
    '.config/hundred-artisans/tencent-meeting.token',
    hasMeetingToken
      ? withNewline(assertCredentialToken('tencent-meeting-token', meetingToken.trim()))
      : '',
  )

  const deployEnv = values['deploy-env']
  // 用户本机文件的全文，原样落盘，不解析。
  add('.enterprise-deploy.env', deployEnv !== undefined && deployEnv !== '' ? deployEnv : '')

  return files
}
