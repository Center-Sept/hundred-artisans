#!/usr/bin/env node
/**
 * totp-code.mjs — 由 base32 密钥计算当前 TOTP 验证码（RFC 6238，SHA-1/6 位/30 秒）。
 *
 * 只用于 E2E：网关 enroll 返回 secret 后，用它算码完成确认与登录第二步。
 * 不打印密钥本身；参数里的 secret 由调用方从 0600 临时文件读入。
 *
 * 用法：
 *   node totp-code.mjs <base32-secret> [step-offset]
 *   node totp-code.mjs - [step-offset]        # 密钥从 stdin 读入（避免出现在 ps）
 *
 * step-offset 默认 0；传 1 表示算「下一步」的码（服务端接受 ±1 步窗口，
 * 用于绕过「确认时已消费当前步」的重放保护）。
 */
import { createHmac } from 'node:crypto'

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

function base32Decode(input) {
  const normalized = input.toUpperCase().replace(/[\s=-]/g, '')
  if (normalized === '') throw new Error('empty secret')
  let bits = 0
  let value = 0
  const bytes = []
  for (const char of normalized) {
    const index = ALPHABET.indexOf(char)
    if (index === -1) throw new Error('invalid base32')
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return Buffer.from(bytes)
}

function totp(secret, offset, digits = 6, period = 30) {
  const step = Math.floor(Date.now() / 1000 / period) + offset
  const block = Buffer.alloc(8)
  block.writeBigUInt64BE(BigInt(step))
  const mac = createHmac('sha1', secret).update(block).digest()
  const at = mac[mac.length - 1] & 0x0f
  const binary =
    (((mac[at] & 0x7f) << 24) | (mac[at + 1] << 16) | (mac[at + 2] << 8) | mac[at + 3]) >>> 0
  return String(binary % 10 ** digits).padStart(digits, '0')
}

const secretArg = process.argv[2]
const offset = Number(process.argv[3] ?? '0')

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = []
    process.stdin.on('data', (chunk) => chunks.push(chunk))
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    process.stdin.on('error', reject)
  })
}

async function main() {
  let secret = secretArg
  if (secret === '-') secret = (await readStdin()).trim()
  if (typeof secret !== 'string' || secret === '') {
    process.stderr.write('usage: totp-code.mjs <base32-secret|-> [step-offset]\n')
    process.exit(64)
  }
  if (!Number.isInteger(offset) || offset < -1 || offset > 2) {
    process.stderr.write('step-offset must be an integer between -1 and 2\n')
    process.exit(64)
  }
  try {
    process.stdout.write(totp(base32Decode(secret), offset))
  } catch {
    process.stderr.write('invalid secret\n')
    process.exit(65)
  }
}

main().catch(() => process.exit(1))
