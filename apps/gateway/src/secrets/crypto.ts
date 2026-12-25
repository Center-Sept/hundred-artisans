import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

/** 个人凭据的类型；与「我的密钥」页的五类一一对应。 */
export type SecretKind =
  | 'gitlab-pat'
  | 'gitlab-ssh-key'
  | 'oag-pat'
  | 'mail-authcode'
  | 'tencent-meeting-token'
  | 'deploy-env'

export const SECRET_KINDS: readonly SecretKind[] = [
  'gitlab-pat',
  'gitlab-ssh-key',
  'oag-pat',
  'mail-authcode',
  'tencent-meeting-token',
  'deploy-env',
]

/** 主密钥只从环境变量读取，绝不落库、落日志、进仓库。 */
const KEY_ENV = 'HA_SECRETS_KEY'
const KEY_BYTES = 32
const NONCE_BYTES = 12

/** AES-256-GCM 密文的三段，分开存列，便于表结构与排障。 */
export interface SecretRecord {
  nonce: Buffer
  ciphertext: Buffer
  tag: Buffer
}

/**
 * 读取主密钥：环境变量里 base64 编码的 32 字节。
 * 缺失或非法都返回 null（够用即失败，调用方据此关掉凭据功能），告警只提变量名，
 * 绝不打印变量值，避免密钥进日志。
 */
export function loadSecretsKey(env: NodeJS.ProcessEnv): Buffer | null {
  const raw = env[KEY_ENV]
  if (raw === undefined || raw === '') {
    console.warn(`[secrets] ${KEY_ENV} 未配置，个人凭据功能不可用`)
    return null
  }
  // 先做格式校验：Buffer.from(..., 'base64') 对垃圾串过于宽松，不能靠长度兜底。
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) {
    console.warn(`[secrets] ${KEY_ENV} 不是合法的 base64，个人凭据功能不可用`)
    return null
  }
  const key = Buffer.from(raw, 'base64')
  if (key.length !== KEY_BYTES) {
    console.warn(`[secrets] ${KEY_ENV} 解码后不是 ${KEY_BYTES} 字节，个人凭据功能不可用`)
    return null
  }
  return key
}

/** AAD 绑定 userId 与 kind，密文被挪到别的用户/类型下时解密必然失败。 */
function additionalData(userId: number, kind: SecretKind): Buffer {
  return Buffer.from(`${userId}:${kind}`)
}

/** 加密单个凭据值。每次随机 12 字节 nonce，不缓存、不复用。 */
export function encryptSecret(
  key: Buffer,
  userId: number,
  kind: SecretKind,
  plaintext: string,
): SecretRecord {
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(additionalData(userId, kind))
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return { nonce, ciphertext, tag: cipher.getAuthTag() }
}

/** 解密并校验 GCM tag；AAD 不匹配或密文被篡改时抛错（错误信息不含任何明文）。 */
export function decryptSecret(
  key: Buffer,
  userId: number,
  kind: SecretKind,
  rec: SecretRecord,
): string {
  const decipher = createDecipheriv('aes-256-gcm', key, rec.nonce)
  decipher.setAAD(additionalData(userId, kind))
  decipher.setAuthTag(rec.tag)
  const plaintext = Buffer.concat([decipher.update(rec.ciphertext), decipher.final()])
  return plaintext.toString('utf8')
}
