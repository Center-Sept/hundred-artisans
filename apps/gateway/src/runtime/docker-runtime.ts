/**
 * 租户 Docker 运行时驱动。
 *
 * 全部请求都经受限代理（apps/docker-proxy），因此：
 * - 只按**名字**寻址容器/网络/卷（代理只放行 `hundred-artisans-u-*` / `hundred-artisans-u*` / `hundred-artisans-home-*`），
 *   十六进制 id 只作记录，绝不出现在请求路径里；
 * - 不使用 `GET /containers/json`（会枚举宿主全部容器，不能作为安全判断依据）；
 * - 创建请求体只带代理白名单内的字段（fail closed，多一个字段就是 403）。
 */

import { createHash } from 'node:crypto'
import {
  createDockerClient,
  DockerApiError,
  loadDockerClientConfig,
  type DockerClient,
} from './docker-client.js'
import { isValidUsername, USERNAME_MAX_LENGTH } from '../username.js'
import { extractSingleFile } from '../secrets/tar.js'
import type {
  EnsureAttachedOptions,
  LaunchTokenOptions,
  TenantContext,
  TenantHandle,
  TenantRuntime,
  TenantSpec,
  TenantState,
} from './types.js'

/** 网关容器名：代理只允许把这个名字接入租户网络。 */
export const DEFAULT_GATEWAY_CONTAINER = 'hundred-artisans-gateway'
/** dsh 运行时镜像在容器 eth0 上监听的端口（Task 2 实测 3080）。 */
export const DEFAULT_TENANT_PORT = 3080
export const DEFAULT_PROBE_INTERVAL_MS = 500
export const DEFAULT_PROBE_TIMEOUT_MS = 30_000
export const TENANT_START_TIMEOUT_CODE = 'tenant_start_timeout'
/** 日志里暂无令牌时，多少毫秒内不再重复读 Docker 日志（启动页每 2 秒刷新）。 */
export const NO_TOKEN_RETRY_MS = 2_000
/** 镜像 ID 的进程内缓存 TTL：避免每个反代请求都查一次 Docker 镜像元数据。 */
export const IMAGE_ID_TTL_MS = 60_000

/** 容器资源上限（代理只接受整数）。 */
export const DEFAULT_TENANT_LIMITS = {
  nanoCpus: 2_000_000_000,
  memoryBytes: 2 * 1024 * 1024 * 1024,
  memorySwapBytes: 2 * 1024 * 1024 * 1024,
  pidsLimit: 512,
} as const

const CONTAINER_NAME_RE = /^hundred-artisans-u-[A-Za-z0-9_.-]+$/
const IMAGE_RE = /^hundred-artisans-runtime:[A-Za-z0-9_.-]+$/
/** 容器标签：角色 skill 列表指纹（排序逗号串，无 skill 时为空串）。 */
export const SKILLS_LABEL = 'hundred-artisans.skills'
/** 容器标签：角色 patch（能力）指纹；无 patch 时为空串。 */
export const CAPABILITIES_LABEL = 'hundred-artisans.capabilities'
/** 容器标签：共享知识库挂载指纹；未启用时为空串。 */
export const KNOWLEDGE_LABEL = 'hundred-artisans.knowledge'
/** 容器标签：分层上下文（生效 Markdown）指纹；无上下文时为空串。 */
export const CONTEXT_LABEL = 'hundred-artisans.context'
/** 共享知识库在租户容器内的固定挂载点（只读）。 */
export const KNOWLEDGE_MOUNT_TARGET = '/home/artisan/knowledge'
/** 知识库宿主挂载串：绝对路径 + 固定目标 + `:ro`，与代理的放行规则一致。 */
const KNOWLEDGE_BIND_RE = /^\/[A-Za-z0-9._/-]+:\/home\/artisan\/knowledge:ro$/
/** archive 允许写入的根路径（与代理的 validateArchivePath 一致）。 */
const ARCHIVE_ROOT = '/home/artisan'
const ARCHIVE_PATH_RE = /^\/home\/artisan(?:\/[A-Za-z0-9_.-]+)*$/

/** skill 列表的稳定指纹：去重、排序后用逗号连接（角色变更比较不关心重复与顺序）。 */
export function skillsFingerprint(skills: readonly string[] | undefined): string {
  return [...new Set(skills ?? [])].sort().join(',')
}

/**
 * 角色 patch 的稳定指纹：sha256(utf8 YAML) 前 16 位 hex；无 patch 时为空串。
 * 只用于容器标签比较，绝不输出 patch 内容。
 */
export function capabilitiesFingerprint(yaml: string | undefined): string {
  if (yaml === undefined || yaml === '') return ''
  return createHash('sha256').update(yaml, 'utf8').digest('hex').slice(0, 16)
}

/**
 * 共享知识库挂载的稳定指纹：sha256(bind 串) 前 16 位 hex；未启用时为空串。
 * 启用/停用或宿主路径变化都会让指纹变化，从而触发租户容器重建。
 */
export function knowledgeFingerprint(bind: string | undefined): string {
  if (bind === undefined || bind === '') return ''
  return createHash('sha256').update(bind, 'utf8').digest('hex').slice(0, 16)
}

/**
 * 分层上下文的容器标签值：composer 已算好的 sha256 指纹（内容寻址，不含生成时间）；无上下文时为空串。
 * 标签只存指纹，正文只在 `HA_CONTEXT_B64` 环境变量里。
 */
export function contextFingerprint(context: TenantContext | undefined): string {
  return context?.fingerprint ?? ''
}

/**
 * 从 `HA_KNOWLEDGE_DIR` 组装唯一的宿主挂载串。未配置返回 undefined；
 * 路径不合法直接抛错（启动失败），不把可疑路径交给 Docker。
 */
export function resolveKnowledgeBind(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === '') return undefined
  const bind = `${raw.replace(/\/+$/, '')}:${KNOWLEDGE_MOUNT_TARGET}:ro`
  if (!KNOWLEDGE_BIND_RE.test(bind) || bind.includes('..')) {
    throw new TenantSpecError(
      `HA_KNOWLEDGE_DIR must be a safe absolute host path, got ${JSON.stringify(raw)}`,
    )
  }
  return bind
}

/** `tenant_start_timeout`：容器已启动但 HTTP 探测在超时内没有拿到非 5xx。 */
export class TenantStartTimeoutError extends Error {
  readonly code = TENANT_START_TIMEOUT_CODE

  constructor(message: string) {
    super(message)
    this.name = 'TenantStartTimeoutError'
  }
}

/** `tenant_network_missing`：容器在跑，但 inspect 里没有租户网络的 IP（网络未接入/被断开）。 */
export class TenantNetworkMissingError extends Error {
  readonly code = 'tenant_network_missing'

  constructor(containerName: string, networkName: string) {
    super(
      `tenant container ${containerName} has no NetworkSettings.Networks entry for ${networkName}`,
    )
    this.name = 'TenantNetworkMissingError'
  }
}

/** 输入不满足命名/镜像/路径契约（代理会 403 的那类问题，在本地先失败）。 */
export class TenantSpecError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TenantSpecError'
  }
}

export function tenantContainerName(username: string): string {
  return `hundred-artisans-u-${username}`
}

export function tenantNetworkName(userId: number): string {
  return `hundred-artisans-u${userId}`
}

export function tenantVolumeName(userId: number): string {
  return `hundred-artisans-home-${userId}`
}

/** 容器 create 的最小权限配置。导出以便测试逐字段断言。 */
export interface ContainerCreateBody {
  Image: string
  Env: string[]
  Labels: Record<string, string>
  HostConfig: {
    Binds: string[]
    NetworkMode: string
    ReadonlyRootfs: true
    CapDrop: string[]
    SecurityOpt: string[]
    Tmpfs: Record<string, string>
    NanoCpus: number
    Memory: number
    MemorySwap: number
    PidsLimit: number
  }
}

export function buildContainerCreateBody(
  spec: TenantSpec,
  networkName: string,
  volumeName: string,
  knowledgeBind?: string,
  seccompProfile?: string,
): ContainerCreateBody {
  const skills = skillsFingerprint(spec.skills)
  const capabilities = capabilitiesFingerprint(spec.rolePatchYaml)
  const knowledge = knowledgeFingerprint(knowledgeBind)
  const context = contextFingerprint(spec.context)
  return {
    Image: spec.image,
    Env: [
      'HOME=/home/artisan',
      'DSH_AGENTS_HOME=/home/artisan/.agents',
      `HA_PUBLIC_URL=${spec.publicUrl}`,
      `HA_TRUSTED_HOSTS=${spec.trustedHosts.join(',')}`,
      // 角色 skill 列表：排序逗号串；无 skill 时不注入该变量。
      ...(skills === '' ? [] : [`HA_SKILLS=${skills}`]),
      // 角色名：租户内 `enterprise-workspace-init` 据此选择仓库分组。不参与重建指纹。
      ...(spec.roleName === undefined || spec.roleName === '' ? [] : [`HA_ROLE_NAME=${spec.roleName}`]),
      // 角色能力 patch：入口脚本解码为第二个 --patch（在模型 patch 之后加载）。
      ...(spec.rolePatchYaml === undefined
        ? []
        : [`HA_ROLE_PATCH_B64=${Buffer.from(spec.rolePatchYaml, 'utf8').toString('base64')}`]),
      // 分层上下文：入口脚本解码后写入 $DSH_AGENTS_HOME/AGENTS.md 的托管块。
      // 只注入正文（base64 单行）；空上下文不出现该变量。
      ...(spec.context === undefined || spec.context.markdown === ''
        ? []
        : [`HA_CONTEXT_B64=${Buffer.from(spec.context.markdown, 'utf8').toString('base64')}`]),
      // 模型配置覆盖层：入口脚本写到 home 卷再以 dsh --patch 加载。含网关 apiKey，
      // 只存在于容器环境变量，不进镜像、不落库。未配置时不出现该变量。
      ...(spec.modelPatchB64 === undefined ? [] : [`HA_MODEL_PATCH_B64=${spec.modelPatchB64}`]),
      ...(spec.modelApiKey === undefined ? [] : [`HA_MODEL_API_KEY=${spec.modelApiKey}`]),
      // 团队只读 DB 口令：enterprise_dbq / enterprise_db_schema 直接读 DBQ_PASS。只放只读账号，
      // 与个人凭据分离；不落库、不打印。未配置时工具会给出可行动的缺失错误。
      ...(spec.dbqPass === undefined ? [] : [`DBQ_PASS=${spec.dbqPass}`]),
    ],
    Labels: {
      'hundred-artisans.user-id': String(spec.userId),
      'hundred-artisans.username': spec.username,
      // 指纹始终写入（空串表示无 skill / 无角色 patch / 无上下文），用于判断规格变化后是否需要重建容器。
      [SKILLS_LABEL]: skills,
      [CAPABILITIES_LABEL]: capabilities,
      [KNOWLEDGE_LABEL]: knowledge,
      [CONTEXT_LABEL]: context,
    },
    HostConfig: {
      Binds: [`${volumeName}:/home/artisan`, ...(knowledgeBind === undefined ? [] : [knowledgeBind])],
      NetworkMode: networkName,
      ReadonlyRootfs: true,
      CapDrop: ['ALL'],
      SecurityOpt: [
        'no-new-privileges:true',
        // 可选：`TENANT_SECCOMP=unconfined`。当前 Docker 默认 seccomp 会拒绝
        // unshare/clone(CLONE_NEWUSER)，导致镜像内的 bwrap 无法建立 workspace-write
        // 沙箱；开启后 dsh 的 workspace-write 才能工作。只允许显式配置，默认保持
        // Docker 默认 profile。该值同时受 docker-proxy 白名单约束。
        ...(seccompProfile === undefined ? [] : [`seccomp=${seccompProfile}`]),
      ],
      // ReadonlyRootfs 下 /tmp 必须可写；Task 2 要求可执行（node-pty 原生缓存）。
      Tmpfs: { '/tmp': 'rw,exec,nosuid,size=256m' },
      NanoCpus: DEFAULT_TENANT_LIMITS.nanoCpus,
      Memory: DEFAULT_TENANT_LIMITS.memoryBytes,
      MemorySwap: DEFAULT_TENANT_LIMITS.memorySwapBytes,
      PidsLimit: DEFAULT_TENANT_LIMITS.pidsLimit,
    },
  }
}

/** Docker `GET /containers/<name>/json` 里驱动用到的字段。 */
interface ContainerInspect {
  Id?: string
  /** 容器创建时所用镜像的 ID（`sha256:…`）；用于判断镜像内容是否已更新。 */
  Image?: string
  Config?: { Labels?: Record<string, string> }
  State?: { Status?: string; Running?: boolean; StartedAt?: string }
  NetworkSettings?: { Networks?: Record<string, { IPAddress?: string }> }
  /** 部分版本/测试替身直接放在顶层；驱动两者都接受。 */
  Networks?: Record<string, { IPAddress?: string }>
}

interface NetworkInspect {
  Containers?: Record<string, { Name?: string } | null>
}

export interface DockerRuntimeOptions {
  client: DockerClient
  gatewayContainerName?: string
  tenantPort?: number
  probeIntervalMs?: number
  probeTimeoutMs?: number
  /** HTTP 探测：返回状态码，网络错误返回 null。默认 GET http://<ip>:<port>/。 */
  probe?: (url: string) => Promise<number | null>
  /** 测试注入用。 */
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  /** 共享知识库只读挂载（`<宿主路径>:/home/artisan/knowledge:ro`）；必须与代理的放行配置一致。 */
  knowledgeBind?: string
  /**
   * 可选：租户容器的 seccomp profile。`unconfined` 用于让镜像内的 bwrap 建立
   * workspace-write 沙箱（Docker 默认 seccomp 阻止 user namespace）。默认不设置。
   */
  seccompProfile?: string
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

async function defaultProbe(url: string): Promise<number | null> {
  try {
    const response = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(2_000),
    })
    return response.status
  } catch {
    return null
  }
}

function assertUserId(userId: number): void {
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    throw new TenantSpecError(`tenant userId must be a positive integer, got ${JSON.stringify(userId)}`)
  }
}

function assertUsername(username: string): void {
  if (!isValidUsername(username)) {
    throw new TenantSpecError(
      `tenant username must be 1-${USERNAME_MAX_LENGTH} ASCII chars [A-Za-z0-9_.-] without '..', got ${JSON.stringify(username)}`,
    )
  }
}

function assertSpec(spec: TenantSpec): void {
  assertUserId(spec.userId)
  assertUsername(spec.username)
  if (!IMAGE_RE.test(spec.image)) {
    throw new TenantSpecError(`tenant image must be hundred-artisans-runtime:<tag>, got ${JSON.stringify(spec.image)}`)
  }
}

/** archive 只能针对租户容器名；名字直接进请求路径，必须先校验。 */
function assertContainerName(containerName: string): void {
  if (!CONTAINER_NAME_RE.test(containerName)) {
    throw new TenantSpecError(`archive container name must be hundred-artisans-u-<username>, got ${JSON.stringify(containerName)}`)
  }
}

/** 与代理一致：只允许 `/home/artisan` 及其子路径，禁止 `..`、`//` 与非法字符。 */
function assertArchivePath(path: string): void {
  if (!ARCHIVE_PATH_RE.test(path) || path.includes('..') || path.includes('//')) {
    throw new TenantSpecError(`archive path must be ${ARCHIVE_ROOT} or a safe child path, got ${JSON.stringify(path)}`)
  }
}

/** `State.Running` 优先；否则按 Docker 的 Status 映射到对外状态。 */
function mapState(inspect: ContainerInspect): TenantState {
  if (inspect.State?.Running === true) return 'running'
  switch (inspect.State?.Status) {
    case 'created':
      return 'created'
    case 'running':
      return 'running'
    case 'restarting':
      return 'starting'
    case 'paused':
    case 'exited':
      return 'stopped'
    default:
      return 'error'
  }
}

/**
 * 租户网络里的 IP；`undefined` 表示 inspect 里**没有**该网络的条目（网络未接入），
 * 与「有条目但 IP 还没分配」的空字符串区分开。
 */
function networkIp(inspect: ContainerInspect, networkName: string): string | undefined {
  const entry = inspect.NetworkSettings?.Networks?.[networkName] ?? inspect.Networks?.[networkName]
  return entry === undefined ? undefined : (entry.IPAddress ?? '')
}

function ipAddress(inspect: ContainerInspect, networkName: string): string {
  return networkIp(inspect, networkName) ?? ''
}

/** 容器标签上的 skills 指纹；老容器没有标签时为空串。 */
function skillsLabel(inspect: ContainerInspect): string {
  return inspect.Config?.Labels?.[SKILLS_LABEL] ?? ''
}

/** 容器标签上的角色能力指纹；老容器没有标签时为空串。 */
function capabilitiesLabel(inspect: ContainerInspect): string {
  return inspect.Config?.Labels?.[CAPABILITIES_LABEL] ?? ''
}

/** 容器标签上的分层上下文指纹；老容器没有标签时为空串。 */
function contextLabel(inspect: ContainerInspect): string {
  return inspect.Config?.Labels?.[CONTEXT_LABEL] ?? ''
}

function networkHasContainers(network: NetworkInspect, containerName: string): boolean {
  const containers = network.Containers
  if (containers === undefined || containers === null) return false
  return Object.values(containers).some(
    (entry) => entry !== null && typeof entry === 'object' && entry.Name === containerName,
  )
}

function isMissing(err: unknown): boolean {
  return err instanceof DockerApiError && err.status === 404
}

function isAlreadyStopped(err: unknown): boolean {
  // Docker 对已停止容器的 stop 返回 304 Not Modified。
  return err instanceof DockerApiError && (err.status === 404 || err.status === 304)
}

/** 幂等语义：Docker 对已启动容器的 start 返回 304、对重复 create 返回 409。 */
function isNotModified(err: unknown): boolean {
  return err instanceof DockerApiError && err.status === 304
}

function isConflict(err: unknown): boolean {
  return err instanceof DockerApiError && err.status === 409
}

/** 并发 connect 的 403：Docker 对「该容器已接入该网络」返回 Forbidden。 */
function isForbidden(err: unknown): boolean {
  return err instanceof DockerApiError && err.status === 403
}

/** URL host 形式：IPv6 需要方括号；http.request 的 host 选项用裸地址。 */
export function formatHost(ip: string): string {
  return ip.includes(':') ? `[${ip}]` : ip
}

/** Docker 非 TTY 日志的帧头：`[stream:1][0,0,0][len:4 BE][payload]`。 */
const LOG_FRAME_HEADER_BYTES = 8

/** `dsh web: <url>?token=<token>`；候选再按 dsh 的令牌字符集校验。 */
const LAUNCH_TOKEN_RE = /dsh web:\s+\S*?[?&]token=([^\s&#?]+)/g
const LAUNCH_TOKEN_CHARS = /^[\w.~-]+$/

/**
 * 去掉 Docker 日志的 8 字节帧复用头，把各帧 payload 按顺序拼成一个字符串。
 *
 * 帧可能被任意切开（令牌横跨两帧），因此**不能**逐帧匹配，只能拼接后再匹配。
 * 首个字节不是合法流标记、或长度越界时，按非复用（TTY）日志原样解码。
 */
export function demultiplexDockerLogs(raw: Buffer): string {
  const chunks: Buffer[] = []
  let offset = 0
  while (offset + LOG_FRAME_HEADER_BYTES <= raw.length) {
    const stream = raw[offset]
    if (
      (stream !== 0 && stream !== 1 && stream !== 2) ||
      raw[offset + 1] !== 0 ||
      raw[offset + 2] !== 0 ||
      raw[offset + 3] !== 0
    ) {
      break
    }
    const length = raw.readUInt32BE(offset + 4)
    if (offset + LOG_FRAME_HEADER_BYTES + length > raw.length) break
    chunks.push(raw.subarray(offset + LOG_FRAME_HEADER_BYTES, offset + LOG_FRAME_HEADER_BYTES + length))
    offset += LOG_FRAME_HEADER_BYTES + length
  }
  if (offset === 0) return raw.toString('utf8')
  // 末尾不足 8 字节帧头或 payload 被截断的残帧直接丢弃，绝不当作正文拼接。
  return Buffer.concat(chunks).toString('utf8')
}

const LOG_LINE_RE = /^(\d{4}-\d{2}-\d{2}T\S+)\s+(.*)$/

/**
 * 取日志中**最后一条**启动令牌；没有则 null。
 *
 * 请求带 `timestamps=1`，每行以 RFC3339 前缀开头。传入 `notBeforeMs`（容器
 * `State.StartedAt`）时，只接受时间戳不早于它的行——restart 后日志里仍保留旧
 * 进程打印的令牌，不能拿来用。
 */
export function parseLaunchToken(raw: Buffer, notBeforeMs?: number): string | null {
  const text = demultiplexDockerLogs(raw)
  let token: string | null = null
  for (const line of text.split('\n')) {
    const match = LOG_LINE_RE.exec(line)
    if (match === null) continue
    const printedAt = Date.parse(match[1] ?? '')
    if (!Number.isFinite(printedAt)) continue
    if (notBeforeMs !== undefined && printedAt < notBeforeMs) continue
    LAUNCH_TOKEN_RE.lastIndex = 0
    const tokenMatch = LAUNCH_TOKEN_RE.exec(match[2] ?? '')
    const candidate = tokenMatch?.[1]
    if (candidate !== undefined && LAUNCH_TOKEN_CHARS.test(candidate)) token = candidate
  }
  return token
}

class DockerTenantRuntime implements TenantRuntime {
  private readonly client: DockerClient
  private readonly gatewayContainerName: string
  private readonly tenantPort: number
  private readonly probeIntervalMs: number
  private readonly probeTimeoutMs: number
  private readonly probe: (url: string) => Promise<number | null>
  private readonly sleep: (ms: number) => Promise<void>
  private readonly now: () => number
  /** 共享知识库只读挂载串；未配置时租户容器不挂该目录。 */
  private readonly knowledgeBind?: string
  /** 可选 seccomp profile（当前只支持 `unconfined`）；未配置时用 Docker 默认。 */
  private readonly seccompProfile?: string
  /**
   * 同一租户的 ensure 单飞：网关对每个反代请求都会 ensureForUser，冷启动时
   * 一次页面加载的 HTML/静态资源/WS 升级会并发进来。进程内共享同一个 promise，
   * 保证只 create/start/connect 一次（跨进程副本的竞态不在本驱动范围内）。
   */
  private readonly inflight = new Map<string, Promise<TenantHandle>>()
  /**
   * 启动令牌按「容器 id + 进程启动时间」缓存：dsh 每个进程打印一个新令牌，
   * 而容器 id 在 restart 时不变。只用 id 做键会把旧进程的令牌当成新进程的，
   * 外部 `docker restart`（不经过本驱动）后尤其明显。名字键里的 `StartedAt`
   * 与令牌生命周期对齐。驱动自身的 start/stop/remove 仍会清空缓存。
   */
  private readonly launchTokens = new Map<string, string>()
  /** 短 TTL 负缓存：日志里暂时没有令牌时避免每个请求都读一次 Docker 日志。 */
  private readonly noTokenUntil = new Map<string, number>()
  /**
   * 本网关进程已确认接入的租户网络。
   *
   * 网关容器被 compose 重建（或重启）后，它对租户网络的接入会丢失；本集合随进程
   * 重建而清空，因此新进程的首次 ensure/ensureAttached 会重新接入。正常请求命中
   * 集合后不再查 Docker。
   */
  private readonly attachedNetworks = new Set<string>()
  /**
   * 镜像引用 → 镜像 ID（带 60 秒 TTL）。tag 不变而镜像被重新构建/导入时，ID 会变化；
   * 用它比较容器的 `Image` 即可发现「需要重建」。读取失败不缓存，下次请求重试。
   */
  private readonly imageIds = new Map<string, { id: string; expiresAt: number }>()
  /** 镜像元数据读取失败的固定告警只打一次，避免每个反代请求刷日志。 */
  private imageIdWarned = false

  constructor(options: DockerRuntimeOptions) {
    this.client = options.client
    this.gatewayContainerName = options.gatewayContainerName ?? DEFAULT_GATEWAY_CONTAINER
    this.tenantPort = options.tenantPort ?? DEFAULT_TENANT_PORT
    this.probeIntervalMs = options.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
    this.probe = options.probe ?? defaultProbe
    this.sleep = options.sleep ?? defaultSleep
    this.now = options.now ?? Date.now
    this.knowledgeBind = options.knowledgeBind
    this.seccompProfile = options.seccompProfile
  }

  /**
   * 取镜像 ID（`GET /images/<image>/json` 的 `.Id`），按镜像引用缓存 60 秒。
   * 失败时抛出且不缓存。镜像引用先过 `IMAGE_RE`，不合法时不发请求。
   */
  async imageId(image: string): Promise<string> {
    if (!IMAGE_RE.test(image)) {
      throw new TenantSpecError(`tenant image must be hundred-artisans-runtime:<tag>, got ${JSON.stringify(image)}`)
    }
    const cached = this.imageIds.get(image)
    if (cached !== undefined && this.now() < cached.expiresAt) return cached.id

    const info = await this.client.request<{ Id?: unknown }>('GET', `/images/${image}/json`)
    const id = info.Id
    if (typeof id !== 'string' || id === '') {
      throw new Error('docker image inspect returned no Id')
    }
    this.imageIds.set(image, { id, expiresAt: this.now() + IMAGE_ID_TTL_MS })
    return id
  }

  /** 镜像 ID 的容错版本：失败返回 null 并只告警一次（不阻断 ensure/inspect）。 */
  private async tryImageId(image: string): Promise<string | null> {
    try {
      return await this.imageId(image)
    } catch {
      if (!this.imageIdWarned) {
        this.imageIdWarned = true
        console.warn('[runtime] 无法读取运行时镜像 ID，本次跳过镜像新鲜度检查')
      }
      return null
    }
  }

  async ensure(spec: TenantSpec): Promise<TenantHandle> {
    assertSpec(spec)
    const containerName = tenantContainerName(spec.username)
    const existing = this.inflight.get(containerName)
    if (existing !== undefined) return existing

    const promise = this.doEnsure(spec, containerName).finally(() => {
      if (this.inflight.get(containerName) === promise) this.inflight.delete(containerName)
    })
    this.inflight.set(containerName, promise)
    return promise
  }

  private async doEnsure(spec: TenantSpec, containerName: string): Promise<TenantHandle> {
    const networkName = tenantNetworkName(spec.userId)
    const volumeName = tenantVolumeName(spec.userId)

    let inspect = await this.inspectContainer(containerName)
    // 角色 skill 列表或能力 patch 变化：容器规格已过期，删掉重建（home 命名卷保留）。
    // 老容器没有标签时（undefined → ''）与期望指纹不同，同样会重建一次。
    // 镜像 tag 相同但镜像 ID 变化（镜像被重新构建/导入）时同样重建；取不到镜像 ID
    // （Docker 代理异常等）时跳过比较，不能用「未知」把所有容器批量删掉。
    const currentImageId = inspect === null ? null : await this.tryImageId(spec.image)
    if (
      inspect !== null &&
      (inspect.Config?.Labels?.[SKILLS_LABEL] !== skillsFingerprint(spec.skills) ||
        // 能力标签缺失按空指纹处理：没有角色 patch 的老容器不因升级而被批量重建。
        (inspect.Config?.Labels?.[CAPABILITIES_LABEL] ?? '') !==
          capabilitiesFingerprint(spec.rolePatchYaml) ||
        // 共享知识库从关到开（或宿主路径变化）时重建，让挂载立即生效。
        (inspect.Config?.Labels?.[KNOWLEDGE_LABEL] ?? '') !==
          knowledgeFingerprint(this.knowledgeBind) ||
        // 分层上下文变化（笔记新增/编辑/archive）：重建让入口脚本写入新的 AGENTS.md 托管块。
        (inspect.Config?.Labels?.[CONTEXT_LABEL] ?? '') !== contextFingerprint(spec.context) ||
        (currentImageId !== null && inspect.Image !== currentImageId))
    ) {
      await this.deleteContainer(containerName)
      inspect = null
    }
    if (inspect === null) {
      await this.ensureVolume(volumeName)
      await this.ensureNetwork(networkName)
      await this.attachGateway(networkName)
      await this.createContainer(spec, containerName, networkName, volumeName)
      await this.startContainer(containerName)
    } else {
      await this.attachGateway(networkName)
      if (mapState(inspect) !== 'running') await this.startContainer(containerName)
    }

    inspect = await this.waitForReady(containerName, networkName)
    return {
      containerId: inspect.Id ?? '',
      containerName,
      networkName,
      ipAddress: ipAddress(inspect, networkName),
      state: 'running',
      skills: skillsLabel(inspect),
      capabilities: capabilitiesLabel(inspect),
      context: contextLabel(inspect),
      // 刚刚 ensure 过：容器要么新建、要么已确认镜像 ID 一致。
      imageCurrent: true,
    }
  }

  /** Docker 对已启动容器的 start 返回 304；并发下必须当作成功。 */
  private async startContainer(containerName: string): Promise<void> {
    try {
      await this.client.request('POST', `/containers/${containerName}/start`)
      // 新进程会打印新令牌；旧缓存必须作废。
      this.launchTokens.clear()
      this.noTokenUntil.clear()
    } catch (err) {
      if (!isNotModified(err)) throw err
    }
  }

  /**
   * 停止并删除容器（保留 home 命名卷）。用于角色 skill 变化后的重建；
   * 容器已停止/不存在都视为成功。
   */
  private async deleteContainer(containerName: string): Promise<void> {
    try {
      await this.client.request('POST', `/containers/${containerName}/stop?t=10`)
    } catch (err) {
      if (!isAlreadyStopped(err)) throw err
    }
    try {
      // v=0：不删除匿名卷；home 是命名卷，按设计保留。
      await this.client.request('DELETE', `/containers/${containerName}?v=0`)
    } catch (err) {
      if (!isMissing(err)) throw err
    }
    this.launchTokens.clear()
    this.noTokenUntil.clear()
  }

  /**
   * 写入归档（Docker `PUT /containers/<name>/archive`）。
   *
   * 查询参数必须用字面斜杠（`?path=/home/artisan`）：受限代理拒绝百分号编码的 `%2F`。
   * 只允许写 `/home/artisan` 子树，与代理的路径白名单保持一致。
   */
  async putArchive(containerName: string, path: string, tar: Buffer): Promise<void> {
    assertContainerName(containerName)
    assertArchivePath(path)
    await this.client.requestBinary(
      'PUT',
      `/containers/${containerName}/archive?path=${path}`,
      tar,
      'application/x-tar',
    )
  }

  /**
   * 读取归档里的唯一普通文件（Docker `GET /containers/<name>/archive`）。
   * 文件不存在（Docker 404）返回 null；其它错误照常抛出。内容绝不写日志。
   */
  async getArchiveFile(containerName: string, path: string): Promise<string | null> {
    assertContainerName(containerName)
    assertArchivePath(path)
    let raw: Buffer
    try {
      raw = await this.client.requestBinary(
        'GET',
        `/containers/${containerName}/archive?path=${path}`,
        Buffer.alloc(0),
        'application/x-tar',
      )
    } catch (err) {
      if (isMissing(err)) return null
      throw err
    }
    return extractSingleFile(raw)?.body ?? null
  }

  /**
   * 从容器日志读启动令牌：`GET /containers/<name>/logs?stdout=1&stderr=1&tail=200`。
   * 非 TTY 容器输出是 8 字节帧复用流，必须按帧拼接后再匹配（令牌可能横跨两帧）。
   * 任何失败（容器不在/接口错误/日志里还没有该行）都返回 null，绝不回显日志内容。
   */
  async launchToken(
    userId: number,
    username: string,
    options: LaunchTokenOptions = {},
  ): Promise<string | null> {
    assertUserId(userId)
    assertUsername(username)
    const containerName = tenantContainerName(username)

    let inspect: ContainerInspect | null
    try {
      inspect = await this.inspectContainer(containerName)
    } catch {
      return null
    }
    if (inspect === null || mapState(inspect) !== 'running') return null

    const containerId = inspect.Id ?? containerName
    const startedAt = inspect.State?.StartedAt
    // 令牌与「容器的哪一次进程」绑定：同一 id 重启后 StartedAt 变化即缓存未命中。
    const cacheKey = `${containerId}:${startedAt ?? ''}`

    if (options.refresh === true) {
      // 交换失败后调用方要求重读：丢掉这张表里该容器的所有条目（含负缓存）。
      this.forgetLaunchTokens(containerId)
    } else {
      const cached = this.launchTokens.get(cacheKey)
      if (cached !== undefined) return cached
      const retryAt = this.noTokenUntil.get(cacheKey)
      if (retryAt !== undefined && this.now() < retryAt) return null
    }

    let raw: Buffer
    try {
      raw = await this.client.requestRaw(
        'GET',
        `/containers/${containerName}/logs?stdout=1&stderr=1&timestamps=1&tail=200`,
      )
    } catch {
      return null
    }

    const startedAtMs = startedAt === undefined ? Number.NaN : Date.parse(startedAt)
    const token = parseLaunchToken(raw, Number.isFinite(startedAtMs) ? startedAtMs : undefined)
    if (token === null) {
      this.noTokenUntil.set(cacheKey, this.now() + NO_TOKEN_RETRY_MS)
      return null
    }
    // 清掉同一容器旧进程的条目，避免重启反复累积。
    this.forgetLaunchTokens(containerId)
    this.launchTokens.set(cacheKey, token)
    return token
  }

  /** 删除某个容器（不论哪个 StartedAt）的令牌与负缓存。 */
  private forgetLaunchTokens(containerId: string): void {
    const prefix = `${containerId}:`
    for (const key of this.launchTokens.keys()) {
      if (key.startsWith(prefix)) this.launchTokens.delete(key)
    }
    for (const key of this.noTokenUntil.keys()) {
      if (key.startsWith(prefix)) this.noTokenUntil.delete(key)
    }
  }

  /**
   * 只读查询。传入 `image` 时额外比对容器镜像 ID 与期望镜像，结果放在
   * `imageCurrent`；取不到镜像 ID 时按 `false` 处理并告警一次，请求本身不失败。
   */
  async inspect(
    spec: Pick<TenantSpec, 'userId' | 'username'> & { image?: string },
  ): Promise<TenantHandle | null> {
    assertUserId(spec.userId)
    assertUsername(spec.username)
    const containerName = tenantContainerName(spec.username)
    const networkName = tenantNetworkName(spec.userId)
    const inspect = await this.inspectContainer(containerName)
    if (inspect === null) return null
    const state = mapState(inspect)
    // 在跑却没有租户网络条目：容器不可反代，按 error 暴露，而不是 running + 空 IP。
    const networkMissing = state === 'running' && networkIp(inspect, networkName) === undefined

    let imageCurrent = false
    if (spec.image !== undefined) {
      const currentImageId = await this.tryImageId(spec.image)
      imageCurrent = currentImageId !== null && inspect.Image === currentImageId
    }
    return {
      containerId: inspect.Id ?? '',
      containerName,
      networkName,
      ipAddress: ipAddress(inspect, networkName),
      state: networkMissing ? 'error' : state,
      skills: skillsLabel(inspect),
      capabilities: capabilitiesLabel(inspect),
      context: contextLabel(inspect),
      imageCurrent,
    }
  }

  async stop(userId: number, username: string): Promise<void> {
    assertUserId(userId)
    assertUsername(username)
    try {
      await this.client.request('POST', `/containers/${tenantContainerName(username)}/stop?t=10`)
    } catch (err) {
      if (!isAlreadyStopped(err)) throw err
    }
    this.launchTokens.clear()
    this.noTokenUntil.clear()
  }

  async remove(userId: number, username: string): Promise<void> {
    assertUserId(userId)
    assertUsername(username)
    const containerName = tenantContainerName(username)
    try {
      await this.client.request('POST', `/containers/${containerName}/stop?t=10`)
    } catch (err) {
      if (!isAlreadyStopped(err)) throw err
    }
    try {
      // v=0：不删除匿名卷；租户 home 是命名卷，本来就保留。
      await this.client.request('DELETE', `/containers/${containerName}?v=0`)
    } catch (err) {
      if (!isMissing(err)) throw err
    }
    this.launchTokens.clear()
    this.noTokenUntil.clear()
  }

  private async inspectContainer(containerName: string): Promise<ContainerInspect | null> {
    try {
      return await this.client.request<ContainerInspect>('GET', `/containers/${containerName}/json`)
    } catch (err) {
      if (isMissing(err)) return null
      throw err
    }
  }

  private async ensureVolume(volumeName: string): Promise<void> {
    try {
      await this.client.request('GET', `/volumes/${volumeName}`)
      return
    } catch (err) {
      if (!isMissing(err)) throw err
    }
    try {
      await this.client.request('POST', '/volumes/create', { Name: volumeName, Driver: 'local' })
    } catch (err) {
      // 并发 ensure 下另一个请求可能已经建好同名卷（409）；同名即满足需求。
      if (!isConflict(err)) throw err
    }
  }

  private async ensureNetwork(networkName: string): Promise<void> {
    try {
      await this.client.request('GET', `/networks/${networkName}`)
      return
    } catch (err) {
      if (!isMissing(err)) throw err
    }
    try {
      await this.client.request('POST', '/networks/create', { Name: networkName, Driver: 'bridge' })
    } catch (err) {
      // 并发 ensure 下同名网络由另一请求建好（409）；同名即满足需求。
      if (!isConflict(err)) throw err
    }
  }

  /**
   * 网关必须自己接入租户网络才能反代（网关不发布租户端口）。
   * 先 GET 看 `Containers` 是否已含网关名；已含则跳过——Docker 对重复 connect 返回 4xx，
   * 不能依赖错误码判重。
   */
  async ensureAttached(
    spec: Pick<TenantSpec, 'userId' | 'username'>,
    options: EnsureAttachedOptions = {},
  ): Promise<void> {
    assertUserId(spec.userId)
    assertUsername(spec.username)
    await this.attachGateway(tenantNetworkName(spec.userId), options.force === true)
  }

  /**
   * 把网关容器接入租户网络（幂等）。
   *
   * `force` 只是忽略本进程的「已接入」缓存、重新 inspect 一次网络，**不是**无条件 connect：
   * 只有网络里确实没有网关容器时才发起 connect。并发 ensure 可能恰好已接入，
   * 此时 Docker 返回 403/409，视为成功。
   *
   * 注意：接入结果按网关进程缓存。若有人手工删除/重建租户网络而不重启网关进程，
   * 缓存不会自动失效；已带 dsh Cookie 的浏览器不走交换与修复路径，需要重启网关
   * 或等容器再创建（见 deployment.md「已知限制」）。
   */
  private async attachGateway(networkName: string, force = false): Promise<void> {
    if (!force && this.attachedNetworks.has(networkName)) return
    const network = await this.client.request<NetworkInspect>('GET', `/networks/${networkName}`)
    if (!networkHasContainers(network, this.gatewayContainerName)) {
      try {
        await this.client.request('POST', `/networks/${networkName}/connect`, {
          Container: this.gatewayContainerName,
        })
      } catch (err) {
        if (!isForbidden(err) && !isConflict(err)) throw err
      }
    }
    this.attachedNetworks.add(networkName)
  }

  private async createContainer(
    spec: TenantSpec,
    containerName: string,
    networkName: string,
    volumeName: string,
  ): Promise<void> {
    const body = buildContainerCreateBody(spec, networkName, volumeName, this.knowledgeBind, this.seccompProfile)
    try {
      await this.client.request(
        'POST',
        `/containers/create?name=${encodeURIComponent(containerName)}`,
        body,
      )
    } catch (err) {
      // 并发 ensure（或别的副本）已建好同名容器：409 视为成功，随后的 start/inspect 继续走。
      if (!isConflict(err)) throw err
    }
  }

  /** 每 `probeIntervalMs` 一次 GET /containers/<name>/json + HTTP 探测，直到非 5xx 或超时。 */
  private async waitForReady(containerName: string, networkName: string): Promise<ContainerInspect> {
    const deadline = this.now() + this.probeTimeoutMs
    for (;;) {
      const inspect = await this.inspectContainer(containerName)
      if (inspect !== null && mapState(inspect) === 'running') {
        const ip = networkIp(inspect, networkName)
        // 在跑却没有租户网络条目：不可能是「还没分配 IP」，直接报明确错误，不空转到 30 秒。
        if (ip === undefined) throw new TenantNetworkMissingError(containerName, networkName)
        if (ip !== '') {
          const status = await this.probe(`http://${formatHost(ip)}:${this.tenantPort}/`)
          // 401/302 都算活着（dsh 的 `/` 受启动令牌与会话 cookie 保护）；只有 5xx/网络错误继续等。
          if (status !== null && status < 500) return inspect
        }
      }
      const remaining = deadline - this.now()
      if (remaining <= 0) {
        throw new TenantStartTimeoutError(
          `tenant container ${containerName} did not become reachable within ${this.probeTimeoutMs}ms`,
        )
      }
      await this.sleep(Math.min(this.probeIntervalMs, remaining))
    }
  }
}

export function createDockerRuntime(options: DockerRuntimeOptions): TenantRuntime {
  return new DockerTenantRuntime(options)
}

function parseTenantPort(raw: string | undefined): number {
  if (raw === undefined || raw === '') return DEFAULT_TENANT_PORT
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value <= 0 || value > 65_535) {
    throw new TenantSpecError(`TENANT_PORT must be a TCP port number, got ${JSON.stringify(raw)}`)
  }
  return value
}

/**
 * `TENANT_SECCOMP`：未配置/`default` 保持 Docker 默认 profile；只允许 `unconfined`。
 * 不在这里放任意路径，避免把宿主路径当成可注入配置；需要自定义 profile 时再单独评审。
 */
export function parseTenantSeccomp(raw: string | undefined): string | undefined {
  const value = (raw ?? '').trim()
  if (value === '' || value === 'default') return undefined
  if (value === 'unconfined') return value
  throw new TenantSpecError(
    `TENANT_SECCOMP must be "default" or "unconfined", got ${JSON.stringify(raw)}`,
  )
}

/**
 * 从环境组装驱动：`DOCKER_PROXY_URL` / `DOCKER_PROXY_TOKEN` / `GATEWAY_CONTAINER_NAME` /
 * `TENANT_PORT`。测试用 `createDockerRuntime` 注入替代实现。
 *
 * 网关容器名的不变量：代理侧用 `DOCKER_PROXY_GATEWAY_CONTAINER` 校验 connect 的 `Container`，
 * 驱动侧必须用同一个名字，否则代理 403。因此驱动优先读 `GATEWAY_CONTAINER_NAME`，
 * 缺省回落到 `DOCKER_PROXY_GATEWAY_CONTAINER`，再缺省才是 `hundred-artisans-gateway`；
 * compose 只需给两侧设同一个值。
 */
export function resolveGatewayContainerName(env: NodeJS.ProcessEnv): string {
  for (const raw of [env.GATEWAY_CONTAINER_NAME, env.DOCKER_PROXY_GATEWAY_CONTAINER]) {
    if (raw !== undefined && raw !== '') return raw
  }
  return DEFAULT_GATEWAY_CONTAINER
}

export function createTenantRuntime(env: NodeJS.ProcessEnv = process.env): TenantRuntime {
  const { baseUrl, token } = loadDockerClientConfig(env)
  const knowledgeBind = resolveKnowledgeBind(env.HA_KNOWLEDGE_DIR)
  const seccompProfile = parseTenantSeccomp(env.TENANT_SECCOMP)
  return createDockerRuntime({
    client: createDockerClient({ baseUrl, token }),
    gatewayContainerName: resolveGatewayContainerName(env),
    tenantPort: parseTenantPort(env.TENANT_PORT),
    ...(knowledgeBind === undefined ? {} : { knowledgeBind }),
    ...(seccompProfile === undefined ? {} : { seccompProfile }),
  })
}
