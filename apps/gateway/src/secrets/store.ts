import type { Database } from 'better-sqlite3'
import {
  decryptSecret,
  encryptSecret,
  loadSecretsKey,
  type SecretKind,
  type SecretRecord,
} from './crypto.js'

export type { SecretKind } from './crypto.js'

/** 列表只返回元数据，值只写不读。 */
export interface SecretMeta {
  kind: SecretKind
  updatedAt: string
}

/**
 * 主密钥缺失或非法时抛出。路由层映射为 503：宁可凭据功能不可用，
 * 也不降级成明文存储或跳过加密。
 */
export class SecretsKeyMissingError extends Error {
  constructor() {
    super('secrets_key_missing: HA_SECRETS_KEY 缺失或非法')
    this.name = 'SecretsKeyMissingError'
  }
}

interface SecretMetaRow {
  kind: SecretKind
  updated_at: string
}

/** better-sqlite3 返回的 blob 是 Buffer。 */
interface SecretValueRow extends SecretRecord {
  kind: SecretKind
}

/** 密文行快照：不含明文，也不依赖主密钥。 */
export interface StoredSecret extends SecretRecord {
  updatedAt: string
}

interface StoredSecretRow extends SecretRecord {
  updated_at: string
}

/** 个人凭据的加解密 + 存取编排；本身不做 HTTP，也不打印任何值。 */
export class SecretsStore {
  constructor(private readonly db: Database) {}

  /** 每次用时读环境变量并解密，不做内存缓存（设计 §6.2）。 */
  private key(): Buffer {
    const key = loadSecretsKey(process.env)
    if (key === null) throw new SecretsKeyMissingError()
    return key
  }

  /** 只查元数据列，不读密文，也不依赖主密钥。 */
  list(userId: number): SecretMeta[] {
    const rows = this.db
      .prepare('select kind, updated_at from user_secrets where user_id = ? order by kind')
      .all(userId) as SecretMetaRow[]
    return rows.map((row) => ({ kind: row.kind, updatedAt: row.updated_at }))
  }

  get(userId: number, kind: SecretKind): string | undefined {
    const row = this.db
      .prepare('select kind, nonce, ciphertext, tag from user_secrets where user_id = ? and kind = ?')
      .get(userId, kind) as SecretValueRow | undefined
    if (row === undefined) return undefined
    return decryptSecret(this.key(), userId, row.kind, row)
  }

  set(userId: number, kind: SecretKind, value: string): void {
    const rec = encryptSecret(this.key(), userId, kind, value)
    this.db
      .prepare(
        `insert into user_secrets (user_id, kind, nonce, ciphertext, tag, updated_at)
         values (?, ?, ?, ?, ?, ?)
         on conflict (user_id, kind) do update set
           nonce = excluded.nonce,
           ciphertext = excluded.ciphertext,
           tag = excluded.tag,
           updated_at = excluded.updated_at`,
      )
      .run(userId, kind, rec.nonce, rec.ciphertext, rec.tag, new Date().toISOString())
  }

  delete(userId: number, kind: SecretKind): void {
    this.db.prepare('delete from user_secrets where user_id = ? and kind = ?').run(userId, kind)
  }

  /**
   * 原样读出密文行（不读主密钥、不解密），供 DELETE 失败时无损回滚。
   * ciphertext 不变意味着 nonce/tag/updated_at 必须一并还原。
   */
  getRecord(userId: number, kind: SecretKind): StoredSecret | undefined {
    const row = this.db
      .prepare(
        'select nonce, ciphertext, tag, updated_at from user_secrets where user_id = ? and kind = ?',
      )
      .get(userId, kind) as StoredSecretRow | undefined
    if (row === undefined) return undefined
    return {
      nonce: row.nonce,
      ciphertext: row.ciphertext,
      tag: row.tag,
      updatedAt: row.updated_at,
    }
  }

  /** 把 getRecord 的快照逐列写回；只用于回滚，正常写入一律走 set（重新加密）。 */
  restoreRecord(userId: number, kind: SecretKind, record: StoredSecret): void {
    this.db
      .prepare(
        `insert into user_secrets (user_id, kind, nonce, ciphertext, tag, updated_at)
         values (?, ?, ?, ?, ?, ?)
         on conflict (user_id, kind) do update set
           nonce = excluded.nonce,
           ciphertext = excluded.ciphertext,
           tag = excluded.tag,
           updated_at = excluded.updated_at`,
      )
      .run(userId, kind, record.nonce, record.ciphertext, record.tag, record.updatedAt)
  }
}
