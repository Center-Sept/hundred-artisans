import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Database } from 'better-sqlite3'
import {
  isApiKeyScope,
  type ApiKeyScope,
  type ApiKeySummary,
} from '@hundred-artisans/shared'

/**
 * API Key 存储层。
 *
 * 令牌格式 `ha.<prefix>.<secret>`：prefix 是 12 字符 base64url 随机串，
 * 用于 O(1) 定位；secret 是 32 字节随机串，只在创建响应中出现一次。
 * 库里保存 secret 的 sha256 摘要——密钥本身有 256 位熵，不需要慢哈希，
 * 而且每请求校验必须足够快。比较使用常量时间实现。
 */

export const API_KEY_TOKEN_VERSION = 'ha'
const PREFIX_PATTERN = /^[A-Za-z0-9_-]{12}$/
const SECRET_MIN_CHARS = 32
/** 同一把 key 的 last_used_at 最多每 60 秒写一次，避免每请求都写 WAL。 */
const LAST_USED_TOUCH_MS = 60_000

export interface ApiKeyPrincipal {
  id: number
  name: string
  prefix: string
  scopes: ApiKeyScope[]
  orgId: number | null
  expiresAt: string | null
  userId: number
  username: string
  displayName: string
  roleId: number
}

interface KeyRow {
  id: number
  name: string
  prefix: string
  secret_hash: string
  scopes_json: string
  org_id: number | null
  created_at: string
  expires_at: string | null
  last_used_at: string | null
  revoked_at: string | null
  created_by: number | null
  created_by_username: string | null
}

interface AuthRow extends KeyRow {
  user_id: number | null
  username: string | null
  display_name: string | null
  role_id: number | null
  user_status: 'active' | 'disabled' | null
}

export interface ApiKeyCreateStoreInput {
  name: string
  scopes: ApiKeyScope[]
  createdBy: number
  expiresAt: string | null
  now: Date
}

export interface ApiKeyCreateResult {
  key: ApiKeySummary
  /** 完整令牌：`ha.<prefix>.<secret>`，仅此一次。 */
  secret: string
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest()
}

function parseScopes(json: string): ApiKeyScope[] {
  try {
    const parsed: unknown = JSON.parse(json)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isApiKeyScope)
  } catch {
    return []
  }
}

function toSummary(row: KeyRow): ApiKeySummary {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    scopes: parseScopes(row.scopes_json),
    createdBy: row.created_by,
    createdByUsername: row.created_by_username,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
  }
}

const KEY_SELECT = `
  select k.id, k.name, k.prefix, k.secret_hash, k.scopes_json, k.org_id,
         k.created_at, k.expires_at, k.last_used_at, k.revoked_at, k.created_by,
         u.username as created_by_username
  from api_keys k
  left join users u on u.id = k.created_by
`

export class ApiKeyStore {
  readonly #db: Database

  constructor(db: Database) {
    this.#db = db
  }

  create(input: ApiKeyCreateStoreInput): ApiKeyCreateResult {
    const prefix = randomBytes(9).toString('base64url')
    const secret = randomBytes(32).toString('base64url')
    const createdAt = input.now.toISOString()
    const result = this.#db
      .prepare(
        `insert into api_keys
           (name, prefix, secret_hash, scopes_json, org_id, created_by, created_at, expires_at)
         values (?, ?, ?, ?, null, ?, ?, ?)`,
      )
      .run(
        input.name,
        prefix,
        sha256(secret).toString('hex'),
        JSON.stringify(input.scopes),
        input.createdBy,
        createdAt,
        input.expiresAt,
      )
    const key = this.getById(Number(result.lastInsertRowid))
    if (key === null) throw new Error('api key insert did not return a row')
    return { key, secret: `${API_KEY_TOKEN_VERSION}.${prefix}.${secret}` }
  }

  list(): ApiKeySummary[] {
    const rows = this.#db
      .prepare(`${KEY_SELECT} order by k.id desc`)
      .all() as KeyRow[]
    return rows.map(toSummary)
  }

  getById(id: number): ApiKeySummary | null {
    const row = this.#db.prepare(`${KEY_SELECT} where k.id = ?`).get(id) as KeyRow | undefined
    return row === undefined ? null : toSummary(row)
  }

  /** 撤销是幂等的：已撤销的 key 再次撤销仍返回当前行；不存在返回 null。 */
  revoke(id: number, revokedBy: number, now: Date): ApiKeySummary | null {
    const existing = this.getById(id)
    if (existing === null) return null
    if (existing.revokedAt === null) {
      this.#db
        .prepare('update api_keys set revoked_at = ?, revoked_by = ? where id = ? and revoked_at is null')
        .run(now.toISOString(), revokedBy, id)
    }
    return this.getById(id)
  }

  /**
   * 校验 Bearer 令牌。任何一步失败都返回 null（对外统一 401，不区分原因，
   * 避免向调用方泄露「前缀存在但密钥错误」之类的信息）。
   */
  authenticate(token: string, now: Date): ApiKeyPrincipal | null {
    const parts = token.split('.')
    if (parts.length !== 3) return null
    const [version, prefix, secret] = parts
    if (version !== API_KEY_TOKEN_VERSION) return null
    if (!PREFIX_PATTERN.test(prefix!) || (secret?.length ?? 0) < SECRET_MIN_CHARS) return null

    const row = this.#db
      .prepare(
        `select k.id, k.name, k.prefix, k.secret_hash, k.scopes_json, k.org_id,
                k.created_at, k.expires_at, k.last_used_at, k.revoked_at, k.created_by,
                k.created_by as user_id,
                u.username, u.display_name, u.role_id, u.status as user_status
         from api_keys k
         left join users u on u.id = k.created_by
         where k.prefix = ?`,
      )
      .get(prefix) as AuthRow | undefined
    if (row === undefined) return null
    if (row.revoked_at !== null) return null
    const nowIso = now.toISOString()
    if (row.expires_at !== null && row.expires_at <= nowIso) return null
    if (row.user_id === null || row.user_status !== 'active') return null
    if (row.username === null || row.display_name === null || row.role_id === null) return null

    const expected = Buffer.from(row.secret_hash, 'hex')
    const actual = sha256(secret!)
    if (expected.length !== actual.length) return null
    if (!timingSafeEqual(expected, actual)) return null

    this.#touch(row.id, row.last_used_at, now)

    return {
      id: row.id,
      name: row.name,
      prefix: row.prefix,
      scopes: parseScopes(row.scopes_json),
      orgId: row.org_id,
      expiresAt: row.expires_at,
      userId: row.user_id,
      username: row.username,
      displayName: row.display_name,
      roleId: row.role_id,
    }
  }

  #touch(id: number, lastUsedAt: string | null, now: Date): void {
    if (lastUsedAt !== null && now.getTime() - Date.parse(lastUsedAt) < LAST_USED_TOUCH_MS) {
      return
    }
    this.#db.prepare('update api_keys set last_used_at = ? where id = ?').run(now.toISOString(), id)
  }
}
