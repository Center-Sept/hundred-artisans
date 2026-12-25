import type { Database } from 'better-sqlite3'

export type ReadyCheckStatus = 'ok' | 'failed' | 'disabled'

export interface ReadyCheck {
  status: ReadyCheckStatus
  detail?: string
}

export interface ReadyResult {
  status: 'ok' | 'degraded'
  at: string
  checks: Record<string, ReadyCheck>
}

export interface ReadyServiceOptions {
  db: Database
  /** `loadSecretsKey(process.env) !== null` 的结果，只传布尔值，不传密钥本体。 */
  secretsKeyPresent: boolean
  /** 未配置租户入口时缺省；配置后探测 docker-proxy 的 `/_ping`。 */
  probeDocker?: () => Promise<boolean>
  now?: () => Date
  dockerTimeoutMs?: number
}

const DEFAULT_DOCKER_TIMEOUT_MS = 2000

/**
 * 就绪检查：DB 可写、secrets 主密钥、docker-proxy 连通。
 *
 * - DB 用 `BEGIN IMMEDIATE` + `ROLLBACK` 证明可写，不落任何数据；探测期间把
 *   `busy_timeout` 临时压到 500ms，避免写锁竞争时探针被默认 5s 拖住。
 * - secrets 主密钥缺失只标记 `disabled`：凭据接口会 fail closed（503），
 *   但登录/项目/租户等核心请求仍可用，不应让整个就绪探针失败。
 * - 未配置租户入口时 docker 标记 `disabled`；配置后 `/_ping` 失败即 `failed`。
 */
export class ReadyService {
  readonly #db: Database
  readonly #secretsKeyPresent: boolean
  readonly #probeDocker: (() => Promise<boolean>) | undefined
  readonly #now: () => Date
  readonly #dockerTimeoutMs: number

  constructor(options: ReadyServiceOptions) {
    this.#db = options.db
    this.#secretsKeyPresent = options.secretsKeyPresent
    this.#probeDocker = options.probeDocker
    this.#now = options.now ?? (() => new Date())
    this.#dockerTimeoutMs = options.dockerTimeoutMs ?? DEFAULT_DOCKER_TIMEOUT_MS
  }

  async check(): Promise<ReadyResult> {
    const checks: Record<string, ReadyCheck> = {
      db: this.#checkDb(),
      secrets: this.#secretsKeyPresent
        ? { status: 'ok' }
        : { status: 'disabled', detail: 'secrets_key_missing' },
      docker: await this.#checkDocker(),
    }
    const degraded = Object.values(checks).some((check) => check.status === 'failed')
    return {
      status: degraded ? 'degraded' : 'ok',
      at: this.#now().toISOString(),
      checks,
    }
  }

  #checkDb(): ReadyCheck {
    let previous: number | null = null
    try {
      previous = this.#db.pragma('busy_timeout', { simple: true }) as number
      this.#db.pragma('busy_timeout = 500')
      this.#db.exec('begin immediate; rollback;')
      return { status: 'ok' }
    } catch {
      return { status: 'failed', detail: 'db_not_writable' }
    } finally {
      if (previous !== null) {
        try {
          this.#db.pragma(`busy_timeout = ${previous}`)
        } catch {
          // 数据库在探测期间被关闭：保留 failed 结果，恢复超时设置已无意义。
        }
      }
    }
  }

  async #checkDocker(): Promise<ReadyCheck> {
    const probe = this.#probeDocker
    if (probe === undefined) {
      return { status: 'disabled', detail: 'tenant_ingress_disabled' }
    }
    let timer: NodeJS.Timeout | undefined
    try {
      const timeout = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), this.#dockerTimeoutMs)
        timer.unref()
      })
      const ok = await Promise.race([probe(), timeout])
      return ok
        ? { status: 'ok' }
        : { status: 'failed', detail: 'docker_proxy_unreachable' }
    } catch {
      return { status: 'failed', detail: 'docker_proxy_unreachable' }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}
