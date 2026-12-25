/**
 * 租户运行时（Docker）驱动的公共类型。
 *
 * 网关只通过受限 Docker API 代理（apps/docker-proxy）操作宿主 Docker，代理按白名单放行
 * 接口与请求体字段；本模块的契约就是「网关侧唯一入口」，不直接接触 docker socket。
 */

import type { CapabilityTemplate, TenantState } from '@hundred-artisans/shared'

/**
 * `TenantState` lives in `@hundred-artisans/shared` so the gateway, admin UI and any
 * future consumer cannot drift; re-exported here for existing importers.
 */
export type { TenantState }

/** 该用户的分层上下文：最终 Markdown 与其 sha256 指纹（用于容器重建判定）。 */
export interface TenantContext {
  markdown: string
  fingerprint: string
}

export interface TenantSpec {
  userId: number
  username: string
  /** 只能是 `hundred-artisans-runtime:*`（代理镜像白名单）。 */
  image: string
  /** 由入口方案（路径前缀 `/t/<username>/`）决定的对外 URL，驱动本身不使用。 */
  publicUrl: string
  /** 透传给运行时镜像 `HA_TRUSTED_HOSTS`；dsh 的 Host/Origin 围栏依赖它。 */
  trustedHosts: string[]
  /**
   * 可选：base64 编码的 dsh `--patch` YAML，经 `HA_MODEL_PATCH_B64` 传给容器，
   * 由入口脚本写到 home 卷并作为模型配置覆盖层加载。为空则不注入。
   */
  modelPatchB64?: string
  /**
   * 可选：模型网关 apiKey，经 `HA_MODEL_API_KEY` 传给容器；入口脚本按 patch 里的
   * `apiKeyEnv` 名字导出后 unset 该变量。
   */
  modelApiKey?: string
  /**
   * 可选：团队只读 DB 口令，经 `DBQ_PASS` 传给容器，供 `enterprise_dbq` / `enterprise_db_schema`
   * 使用。只放团队只读账号，不放个人口令；不落库、不打印。
   */
  dbqPass?: string
  /**
   * 该租户角色允许的 skill 列表。写入 `HA_SKILLS`（排序逗号串）并作为
   * `hundred-artisans.skills` 容器标签的指纹；列表变化会触发容器重建（home 卷保留）。
   * 无 skill 时为空数组。
   */
  skills: string[]
  /**
   * 可选：该租户角色名（users.role_id → roles.name）。写入 `HA_ROLE_NAME`，
   * 供 `enterprise-workspace-init` 按角色选择要 clone 的仓库分组。未知用户/角色时缺省。
   * **不参与** 容器标签指纹；能力变化由 `rolePatchYaml` 的指纹负责触发重建。
   */
  roleName?: string
  /**
   * 可选：角色能力生成的 dsh `--patch` YAML。经 `HA_ROLE_PATCH_B64` 传给容器，
   * 入口脚本解码成第二个 patch 文件（在模型 patch 之后加载，后写覆盖）。
   * 没有可施加字段时缺省（容器不注入该变量）。
   */
  rolePatchYaml?: string
  /**
   * 可选：该用户的分层上下文。经 `HA_CONTEXT_B64` 传给容器，入口脚本写入
   * `$DSH_AGENTS_HOME/AGENTS.md` 的托管块。指纹变化会触发容器重建（下次访问生效）；
   * 没有任何可注入笔记时缺省（容器不注入该变量）。
   */
  context?: TenantContext
}

/**
 * 角色 → skill 解析结果。`ok === false` 表示解析暂时失败（DB/角色树错误），
 * 与「解析成功但没有 skill」必须区分：后者可以触发容器重建，前者不能。
 */
export interface SkillResolution {
  ok: boolean
  skills: string[]
  /** 角色名；未知用户或角色不存在时缺省。 */
  roleName?: string
  /** 角色的有效能力模板；未知用户或角色不存在时缺省。 */
  capabilities?: CapabilityTemplate
  /** 用户当前角色 id；未知用户或角色不存在时缺省。 */
  roleId?: number
}

export interface TenantHandle {
  /** Docker 分配的容器 id，仅用于记录/展示；所有请求一律按容器名寻址。 */
  containerId: string
  containerName: string
  networkName: string
  ipAddress: string
  state: TenantState
  /**
   * 容器标签 `hundred-artisans.skills` 的当前值（无标签/无 skill 时为空串）。
   * 服务层用它和期望指纹比较，决定「运行中」快路径是否可以复用容器。
   */
  skills: string
  /**
   * 容器标签 `hundred-artisans.capabilities` 的当前值（无标签/无角色 patch 时为空串）。
   * 服务层用它和期望指纹比较，决定「运行中」快路径是否可以复用容器。
   */
  capabilities: string
  /**
   * 容器标签 `hundred-artisans.context` 的当前值（无标签/无上下文时为空串）。
   * 服务层用它和期望指纹比较，决定「运行中」快路径是否可以复用容器。
   */
  context: string
  /**
   * 容器当前使用的镜像是否就是配置里期望的镜像（按镜像 ID 比较，而不是 tag）。
   * `inspect()` 在无法读取镜像 ID 时返回 `false`（保守：走完整 ensure 重新确认）；
   * `ensure()` 返回的句柄为 `true`。服务层「运行中」快路径仅在此为 `true` 时复用容器，
   * 镜像 tag 不变但内容更新（镜像 ID 变化）时会触发重建。
   */
  imageCurrent: boolean
}

export interface LaunchTokenOptions {
  /**
   * 丢弃缓存、重新读一次容器日志。用于令牌交换失败后重试：缓存里的令牌可能
   * 已被消耗或轮换，而容器本身（及 `StartedAt`）没有变化。
   */
  refresh?: boolean
}

export interface EnsureAttachedOptions {
  /** 忽略进程内「已接入」缓存，重新检查并接入（令牌交换失败后的修复路径用）。 */
  force?: boolean
}

export interface TenantRuntime {
  /** 不存在则建、停了则启、并等待 HTTP 可达（非 5xx 即视为可用）。 */
  ensure(spec: TenantSpec): Promise<TenantHandle>
  /**
   * 只读查询；容器不存在时返回 null（即 absent）。
   * 传入 `image` 时会比对容器镜像 ID，结果见 `TenantHandle.imageCurrent`；
   * 不传时 `imageCurrent` 为 `false`（调用方只关心容器身份时无需镜像元数据）。
   */
  inspect(
    spec: Pick<TenantSpec, 'userId' | 'username'> & { image?: string },
  ): Promise<TenantHandle | null>
  /** 停止容器（10 秒优雅超时）；容器不存在时为空操作。 */
  stop(userId: number, username: string): Promise<void>
  /**
   * 只确保网关容器已接入该租户网络（不创建/启动/探测租户）。
   *
   * 网关容器被 compose 重建后，它对租户网络的接入会丢失；此时租户仍在 running，
   * 服务层会走「已运行」快路径，必须在这里补接入，否则网关无法到达租户，入口一直 503。
   * 实现按网关进程缓存已接入的网络名，正常请求只有首次会真正查 Docker。
   */
  ensureAttached(
    spec: Pick<TenantSpec, 'userId' | 'username'>,
    options?: EnsureAttachedOptions,
  ): Promise<void>
  /** 先 stop 再删除容器；卷保留（`v=0`），网络保留。 */
  remove(userId: number, username: string): Promise<void>
  /**
   * 从容器启动日志读取 `dsh web: <url>?token=<token>` 里的启动令牌（按容器
   * id + `StartedAt` 缓存）。取不到时返回 null；调用方按「正在启动」处理。
   * 令牌**只**能用于 302 Location。
   */
  launchToken(
    userId: number,
    username: string,
    options?: LaunchTokenOptions,
  ): Promise<string | null>
  /**
   * 把 tar 归档写入容器内路径（Docker `PUT /containers/<name>/archive`）。
   * 路径必须是 `/home/artisan` 或其子路径；请求经受限代理，只能写入 home 卷。
   */
  putArchive(containerName: string, path: string, tar: Buffer): Promise<void>
  /**
   * 读取容器内归档中的唯一普通文件内容（Docker `GET /containers/<name>/archive`）。
   * 文件不存在（Docker 404）返回 null。
   */
  getArchiveFile(containerName: string, path: string): Promise<string | null>
}
