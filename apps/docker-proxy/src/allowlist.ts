/**
 * Docker API 白名单。
 *
 * 只放行网关驱动**租户**容器所必需的接口；规则是「方法 + 完整路径正则」，正则两端锚定，
 * `isAllowed` 只做精确匹配，不做任何前缀放行，未命中一律拒绝。
 *
 * 作用域：容器、网络、卷、镜像都被限制在 hundred-artisans 的命名空间内，代理本身、网关以及其它
 * 非租户容器都无法按名字寻址：
 * - 容器 `hundred-artisans-u-<name>`（与 Task 4 的 `hundred-artisans-u-<username>` 一致）
 * - 网络 `hundred-artisans-u<digits>`
 * - 卷 `hundred-artisans-home-<numbers>`
 * - 镜像 `hundred-artisans-runtime:<tag>`
 *
 * `GET /containers/json` 保留：Docker 的列表接口不支持服务端过滤，代理也无法裁剪响应，
 * 因此该调用仍会枚举宿主上的全部容器（包括网关和代理本身）。部署必须假设宿主上只运行
 * hundred-artisans 自己的工作负载；网关自身不应依赖列表结果，而应用
 * `GET /containers/hundred-artisans-u-<name>/json` 按名字精确 inspect。
 *
 * `GET /version` 是本实现有意增加的接口（brief 未列，但父任务接口清单要求），只读、无副作用。
 *
 * 参数约定：`pathname` 是 `parseRequestTarget` 产出的**规范路径**（已剥离 `/v1.4x` 版本前缀，
 * 不含查询串、不含 fragment）。版本前缀只在 `parseRequestTarget` 里处理一次，本函数和转发、
 * 请求体校验分发都使用同一个值，绝不各自再派生。
 */

/** 容器名：只能是租户容器。 */
const CONTAINER_NAME = 'hundred-artisans-u-[A-Za-z0-9_.-]+'

/** 网络名：租户网络（Task 4 的 `hundred-artisans-u<userId>`）。 */
const NETWORK_NAME = 'hundred-artisans-u[A-Za-z0-9_.-]*'

/** 卷名：每个用户一份 home 卷。 */
const VOLUME_NAME = 'hundred-artisans-home-[0-9]+'

/** 镜像：只允许 hundred-artisans 运行时镜像。 */
const IMAGE_REF = 'hundred-artisans-runtime:[A-Za-z0-9_.-]+'

interface Rule {
  readonly method: string
  readonly path: RegExp
}

const RULES: readonly Rule[] = [
  { method: 'GET', path: /^\/_ping$/ },
  { method: 'GET', path: /^\/version$/ },

  { method: 'GET', path: /^\/containers\/json$/ },
  { method: 'POST', path: /^\/containers\/create$/ },
  { method: 'GET', path: new RegExp(`^/containers/${CONTAINER_NAME}/json$`) },
  { method: 'POST', path: new RegExp(`^/containers/${CONTAINER_NAME}/(?:start|stop|kill)$`) },
  { method: 'GET', path: new RegExp(`^/containers/${CONTAINER_NAME}/logs$`) },
  // 容器内文件读写：路径范围由 validateArchivePath 另行收紧（仅 /home/artisan 与四个托管凭据文件）。
  { method: 'GET', path: new RegExp(`^/containers/${CONTAINER_NAME}/archive$`) },
  { method: 'PUT', path: new RegExp(`^/containers/${CONTAINER_NAME}/archive$`) },
  { method: 'DELETE', path: new RegExp(`^/containers/${CONTAINER_NAME}$`) },

  { method: 'POST', path: /^\/networks\/create$/ },
  { method: 'GET', path: new RegExp(`^/networks/${NETWORK_NAME}$`) },
  { method: 'POST', path: new RegExp(`^/networks/${NETWORK_NAME}/(?:connect|disconnect)$`) },
  { method: 'DELETE', path: new RegExp(`^/networks/${NETWORK_NAME}$`) },

  { method: 'POST', path: /^\/volumes\/create$/ },
  { method: 'GET', path: new RegExp(`^/volumes/${VOLUME_NAME}$`) },
  { method: 'DELETE', path: new RegExp(`^/volumes/${VOLUME_NAME}$`) },

  { method: 'GET', path: new RegExp(`^/images/${IMAGE_REF}/json$`) },
]

/**
 * 判断一个请求是否在白名单内。
 *
 * @param method HTTP 方法（大小写敏感，服务端传入的都是大写）
 * @param pathname `parseRequestTarget` 产出的规范路径（版本前缀已剥离，不含查询串）
 */
export function isAllowed(method: string, pathname: string): boolean {
  if (typeof method !== 'string' || typeof pathname !== 'string') return false

  // 必须以单个 `/` 开头：拒绝相对路径、绝对形式 URL（`http://...`）和协议相对路径（`//host/...`）。
  if (!pathname.startsWith('/') || pathname.startsWith('//')) return false

  // 拒绝路径穿越；百分号编码的 `..` 也无法命中下面的字符集。
  if (pathname.includes('..')) return false

  return RULES.some((rule) => rule.method === method && rule.path.test(pathname))
}
