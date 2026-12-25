/**
 * 写操作请求体校验。
 *
 * 代理不仅限制「能调哪些 Docker 接口」，还限制「请求体能把资源配置成什么样」：
 * - `POST /containers/create` 只允许创建租户容器所需的最小字段，危险字段一律拒绝；
 * - `POST /networks/create` 只允许创建本地 bridge 租户网络，禁止 macvlan/ipvlan/overlay 与自定义 Options/IPAM；
 * - `POST /volumes/create` 只允许创建 local 驱动的租户卷，禁止任何 DriverOpts（bind/nfs 等会把宿主路径带进来）；
 * - `POST /networks/<name>/connect|disconnect` 只允许把网关容器接入/断开租户网络。
 *
 * 校验采用 fail-closed：未显式列入允许清单的字段一律拒绝，不做静默丢弃。
 * 通过校验后返回**重新序列化**的 JSON（只含校验过的字段），转发时绝不使用原始字节，
 * 避免「校验一份、转发另一份」的差异。
 */

const CONTAINER_NAME = /^hundred-artisans-u-[A-Za-z0-9_.-]+$/
const NETWORK_NAME = /^hundred-artisans-u[A-Za-z0-9_.-]*$/
const NETWORK_CREATE_NAME = /^hundred-artisans-u[0-9]+$/
const VOLUME_NAME = /^hundred-artisans-home-[0-9]+$/
const IMAGE = /^hundred-artisans-runtime:[A-Za-z0-9_.-]+$/

/** 卷绑定只允许命名卷本身，目标固定 `/home/artisan`；不接受宿主路径、不接受 `:ro/:rw` 后缀。 */
const BIND = /^hundred-artisans-home-[0-9]+:\/home\/artisan$/
/**
 * 共享知识库的只读宿主挂载：目标固定 `/home/artisan/knowledge`，源路径必须由运维在代理侧
 * 显式配置（`DOCKER_PROXY_KNOWLEDGE_MOUNT`），网关只能原样请求这一条，无法自选宿主路径。
 */
const KNOWLEDGE_BIND = /^\/[A-Za-z0-9._/-]+:\/home\/artisan\/knowledge:ro$/

/**
 * 解析运维配置的知识库挂载串。未配置返回 null；格式不合法直接抛错（拒绝启动），
 * 绝不静默降级成「允许任意宿主路径」。
 */
export function parseKnowledgeBind(raw: string | undefined): string | null {
  if (raw === undefined || raw === '') return null
  if (!KNOWLEDGE_BIND.test(raw) || raw.includes('..')) {
    throw new Error(`DOCKER_PROXY_KNOWLEDGE_MOUNT is not a safe host bind: ${raw}`)
  }
  return raw
}

/** `HostConfig` 里出现即拒绝的字段。 */
const DANGEROUS_HOST_CONFIG_KEYS: readonly string[] = ['Privileged', 'PidMode', 'UsernsMode', 'Devices']

/** `HostConfig` 的完整允许清单（其余字段一律拒绝）。 */
const ALLOWED_HOST_CONFIG_KEYS: readonly string[] = [
  'Binds',
  'NetworkMode',
  'ReadonlyRootfs',
  'CapDrop',
  'SecurityOpt',
  'Tmpfs',
  'NanoCpus',
  'Memory',
  'MemorySwap',
  'PidsLimit',
]

/** 容器级允许字段（`Image` 与 `HostConfig` 单独处理）。 */
const ALLOWED_CONTAINER_KEYS: readonly string[] = [
  'Env',
  'Cmd',
  'Entrypoint',
  'WorkingDir',
  'User',
  'Tty',
  'OpenStdin',
  'Labels',
  'ExposedPorts',
  'Hostname',
  'AttachStdout',
  'AttachStderr',
]

/** 网络创建允许的字段；`Options`/`IPAM` 等一律拒绝。 */
const ALLOWED_NETWORK_CREATE_KEYS: readonly string[] = ['Name', 'Driver', 'Labels']

/** 卷创建允许的字段；`DriverOpts` 等一律拒绝。 */
const ALLOWED_VOLUME_CREATE_KEYS: readonly string[] = ['Name', 'Driver', 'Labels']

const SECURITY_OPTS: readonly string[] = [
  'no-new-privileges',
  'no-new-privileges:true',
  // 仅用于让租户内的 bwrap 建立 workspace-write 沙箱（Docker 默认 seccomp 阻止
  // unshare/clone(CLONE_NEWUSER)）。必须由网关显式配置 TENANT_SECCOMP=unconfined。
  'seccomp=unconfined',
]

export type ValidationResult = { readonly ok: true; readonly body: string } | { readonly ok: false }

export type ArchiveValidationResult = { readonly ok: true; readonly path: string } | { readonly ok: false }

/** 租户 home 卷的挂载点（与容器创建时 Binds 的目标一致）。 */
const ARCHIVE_ROOT = '/home/artisan'

/** GET 只能读取网关需要回填的托管凭据文件（配置与按主机合并的凭据/信任条目）。 */
const ARCHIVE_READ_PATHS: readonly string[] = [
  `${ARCHIVE_ROOT}/.gitconfig`,
  `${ARCHIVE_ROOT}/.git-credentials`,
  `${ARCHIVE_ROOT}/.ssh/config`,
  `${ARCHIVE_ROOT}/.ssh/known_hosts`,
]

/** PUT 单次请求体上限；没有 content-length 的流式请求一律拒绝。 */
const MAX_ARCHIVE_BYTES = 1024 * 1024

const REJECT: ValidationResult = { ok: false }

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (!isObject(value)) return false
  return Object.values(value).every((item) => typeof item === 'string')
}

function parseObject(rawBody: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(rawBody)
    return isObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** 未显式允许的字段一律拒绝（fail-closed）。 */
function hasOnlyAllowedKeys(input: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(input).every((key) => allowed.includes(key))
}

/** `Tmpfs` 只允许 `/tmp` 一个挂载点。 */
function isValidTmpfs(value: unknown): value is Record<string, string> {
  if (!isObject(value)) return false
  const keys = Object.keys(value)
  if (keys.length !== 1 || keys[0] !== '/tmp') return false
  return typeof value['/tmp'] === 'string'
}

function isValidEnv(value: unknown): value is string[] {
  return isStringArray(value) && value.every((entry) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(entry))
}

function isPortMap(value: unknown): value is Record<string, unknown> {
  if (!isObject(value)) return false
  return Object.values(value).every((item) => isObject(item))
}

function validateHostConfig(
  hostConfig: Record<string, unknown>,
  extraBinds: readonly string[],
): Record<string, unknown> | null {
  for (const key of DANGEROUS_HOST_CONFIG_KEYS) {
    if (key in hostConfig) return null
  }
  if (!hasOnlyAllowedKeys(hostConfig, ALLOWED_HOST_CONFIG_KEYS)) return null

  const binds = hostConfig.Binds
  if (
    !isStringArray(binds) ||
    binds.length === 0 ||
    !binds.every((bind) => BIND.test(bind) || extraBinds.includes(bind))
  ) {
    return null
  }

  const networkMode = hostConfig.NetworkMode
  if (typeof networkMode !== 'string' || !NETWORK_NAME.test(networkMode)) return null

  if (hostConfig.ReadonlyRootfs !== true) return null

  const capDrop = hostConfig.CapDrop
  if (!isStringArray(capDrop) || !capDrop.includes('ALL')) return null

  if ('SecurityOpt' in hostConfig) {
    const securityOpt = hostConfig.SecurityOpt
    if (!isStringArray(securityOpt) || !securityOpt.every((entry) => SECURITY_OPTS.includes(entry))) {
      return null
    }
  }

  if ('Tmpfs' in hostConfig && !isValidTmpfs(hostConfig.Tmpfs)) return null

  for (const key of ['NanoCpus', 'Memory', 'MemorySwap', 'PidsLimit']) {
    if (key in hostConfig && !isNonNegativeInteger(hostConfig[key])) return null
  }

  const out: Record<string, unknown> = {}
  for (const key of ALLOWED_HOST_CONFIG_KEYS) {
    if (key in hostConfig) out[key] = hostConfig[key]
  }
  return out
}

function validateContainerField(key: string, value: unknown): boolean {
  switch (key) {
    case 'Env':
      return isValidEnv(value)
    case 'Cmd':
    case 'Entrypoint':
      return isStringArray(value)
    case 'WorkingDir':
    case 'User':
    case 'Hostname':
      return typeof value === 'string'
    case 'Tty':
    case 'OpenStdin':
    case 'AttachStdout':
    case 'AttachStderr':
      return typeof value === 'boolean'
    case 'Labels':
      return isStringRecord(value)
    case 'ExposedPorts':
      return isPortMap(value)
    default:
      return false
  }
}

/**
 * 校验 `POST /containers/create`。
 *
 * @param rawBody 原始 JSON 请求体
 * @param name URL 查询参数 `name`；必须是 `hundred-artisans-u-*`
 */
export function validateCreateBody(
  rawBody: string,
  name: string | null,
  extraBinds: readonly string[] = [],
): ValidationResult {
  if (name === null || !CONTAINER_NAME.test(name)) return REJECT

  const input = parseObject(rawBody)
  if (input === null) return REJECT

  if (!hasOnlyAllowedKeys(input, ['Image', 'HostConfig', ...ALLOWED_CONTAINER_KEYS])) return REJECT

  const image = input.Image
  if (typeof image !== 'string' || !IMAGE.test(image)) return REJECT

  const hostConfig = input.HostConfig
  if (!isObject(hostConfig)) return REJECT
  const safeHostConfig = validateHostConfig(hostConfig, extraBinds)
  if (safeHostConfig === null) return REJECT

  const out: Record<string, unknown> = { Image: image }
  for (const key of ALLOWED_CONTAINER_KEYS) {
    if (!(key in input)) continue
    if (!validateContainerField(key, input[key])) return REJECT
    out[key] = input[key]
  }
  out.HostConfig = safeHostConfig

  return { ok: true, body: JSON.stringify(out) }
}

/**
 * 校验 `POST /networks/create`：只允许本地 bridge 驱动的租户网络。
 * 拒绝 macvlan/ipvlan/overlay、`Options`（如 `parent:eth0`）以及 `IPAM` 覆盖。
 */
export function validateNetworkCreateBody(rawBody: string): ValidationResult {
  const input = parseObject(rawBody)
  if (input === null) return REJECT
  if (!hasOnlyAllowedKeys(input, ALLOWED_NETWORK_CREATE_KEYS)) return REJECT

  const name = input.Name
  if (typeof name !== 'string' || !NETWORK_CREATE_NAME.test(name)) return REJECT

  if ('Driver' in input && input.Driver !== 'bridge') return REJECT
  if ('Labels' in input && !isStringRecord(input.Labels)) return REJECT

  const out: Record<string, unknown> = { Name: name }
  if ('Driver' in input) out.Driver = 'bridge'
  if ('Labels' in input) out.Labels = input.Labels
  return { ok: true, body: JSON.stringify(out) }
}

/**
 * 校验 `POST /volumes/create`：只允许 local 驱动的租户卷。
 * `DriverOpts` 一律拒绝——即使卷名合法，bind/nfs 等驱动选项也能把宿主路径带进 `/home/artisan`。
 */
export function validateVolumeCreateBody(rawBody: string): ValidationResult {
  const input = parseObject(rawBody)
  if (input === null) return REJECT
  if (!hasOnlyAllowedKeys(input, ALLOWED_VOLUME_CREATE_KEYS)) return REJECT

  const name = input.Name
  if (typeof name !== 'string' || !VOLUME_NAME.test(name)) return REJECT

  if ('Driver' in input && input.Driver !== 'local') return REJECT
  if ('Labels' in input && !isStringRecord(input.Labels)) return REJECT

  const out: Record<string, unknown> = { Name: name }
  if ('Driver' in input) out.Driver = 'local'
  if ('Labels' in input) out.Labels = input.Labels
  return { ok: true, body: JSON.stringify(out) }
}

/**
 * 校验网络 connect/disconnect 请求体：只允许操作环境变量指定的网关容器。
 *
 * @param rawBody 原始 JSON 请求体
 * @param gatewayContainer 允许接入租户网络的容器名，来自 `DOCKER_PROXY_GATEWAY_CONTAINER`
 */
export function validateNetworkRequestBody(rawBody: string, gatewayContainer: string): ValidationResult {
  const input = parseObject(rawBody)
  if (input === null) return REJECT

  const container = input.Container
  if (typeof container !== 'string' || container !== gatewayContainer) return REJECT

  // 只转发 Container，丢弃 EndpointConfig 等其它字段。
  return { ok: true, body: JSON.stringify({ Container: container }) }
}

const ARCHIVE_REJECT: ArchiveValidationResult = { ok: false }

/**
 * 校验 `GET|PUT /containers/<租户>/archive` 的 `path` 查询参数。
 *
 * - `PUT`：只允许写入 `/home/artisan` 或其子路径（镜像里的 home 卷），禁止 `..`、`//`、控制字符；
 *   请求体必须带 `content-length` 且不超过 1 MiB——没有长度的流式上传一律拒绝。
 * - `GET`：只允许四个托管凭据文件，避免把 home 卷里的其它内容（token、会话等）读出来。
 *
 * 查询参数只接受唯一的 `path`，重复或额外参数一律拒绝（fail-closed）。
 *
 * @param method 规范化后的大写 HTTP 方法
 * @param search 请求查询串（已由 parseRequestTarget 解析、版本前缀无关）
 * @param contentLength 请求头 `content-length` 的数值；缺失或非法时传 null
 */
export function validateArchivePath(
  method: string,
  search: URLSearchParams,
  contentLength: number | null,
): ArchiveValidationResult {
  const keys = [...search.keys()]
  if (keys.length !== 1 || keys[0] !== 'path') return ARCHIVE_REJECT

  const paths = search.getAll('path')
  if (paths.length !== 1) return ARCHIVE_REJECT
  const path = paths[0]

  if (path !== ARCHIVE_ROOT && !path.startsWith(`${ARCHIVE_ROOT}/`)) return ARCHIVE_REJECT
  if (path.includes('..') || path.includes('//')) return ARCHIVE_REJECT
  if (/[\u0000-\u001f\u007f]/.test(path)) return ARCHIVE_REJECT

  if (method === 'GET') {
    if (!ARCHIVE_READ_PATHS.includes(path)) return ARCHIVE_REJECT
    return { ok: true, path }
  }

  if (method === 'PUT') {
    if (contentLength === null || !Number.isSafeInteger(contentLength) || contentLength < 0) {
      return ARCHIVE_REJECT
    }
    if (contentLength > MAX_ARCHIVE_BYTES) return ARCHIVE_REJECT
    return { ok: true, path }
  }

  return ARCHIVE_REJECT
}
