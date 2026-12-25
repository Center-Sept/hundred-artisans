#!/usr/bin/env node
/**
 * mfa CLI —— TOTP MFA 的运维工具（在网关容器内执行）：
 *
 *   node /app/dist/cli/mfa.js status <username> [--json]
 *   node /app/dist/cli/mfa.js reset <username> --yes-really [--json]
 *
 * - status 只读：是否已启用、确认时间、剩余恢复码、活跃会话数。
 * - reset 是破窗手段（用户丢失验证器且恢复码用完）：删除该用户的 TOTP 密钥
 *   与恢复码，并吊销其全部登录会话；随后该用户下次登录只凭密码（若部署强制
 *   MFA，则进入重新绑定流程）。操作写入审计 auth.mfa.reset。
 * - 环境变量：DB_PATH（默认 /data/hundred-artisans.db）、HA_AUDIT_HMAC_KEY /
 *   HA_SECRETS_KEY（与网关切一致，仅用于校验链）。
 * - 输出不包含任何密钥、恢复码或验证码。
 */

import { AuditLog, resolveAuditKeyFromEnv } from '../audit.js'
import { MfaStore } from '../auth/mfa.js'
import { SessionStore } from '../auth/sessions.js'
import { migrate, openDb } from '../db.js'

interface ParsedArgs {
  positionals: string[]
  flags: Set<string>
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = []
  const flags = new Set<string>()
  for (const item of argv) {
    if (item.startsWith('--')) {
      flags.add(item.slice(2))
    } else {
      positionals.push(item)
    }
  }
  return { positionals, flags }
}

function fail(message: string): never {
  process.stderr.write(`mfa: ${message}\n`)
  process.exit(2)
}

function print(value: unknown, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(value)}\n`)
    return
  }
  if (typeof value === 'string') {
    process.stdout.write(`${value}\n`)
    return
  }
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

const { positionals, flags } = parseArgs(process.argv.slice(2))
const json = flags.has('json')
const command = positionals[0]
const username = positionals[1]

if (command === undefined || username === undefined) {
  fail('用法: mfa <status|reset> <username> [--yes-really] [--json]')
}

const db = openDb(process.env.DB_PATH === undefined || process.env.DB_PATH === '' ? '/data/hundred-artisans.db' : process.env.DB_PATH)
migrate(db)

try {
  const user = db
    .prepare('select id, username, status from users where username = ?')
    .get(username) as { id: number; username: string; status: string } | undefined
  if (user === undefined) fail(`用户不存在: ${username}`)

  const mfa = new MfaStore(db, null)
  const sessions = new SessionStore(db)

  if (command === 'status') {
    const status = mfa.status(user.id)
    const sessionCount = (
      db.prepare('select count(*) as c from login_sessions where user_id = ?').get(user.id) as {
        c: number
      }
    ).c
    print(
      {
        username: user.username,
        status: user.status,
        mfaEnabled: status.enabled,
        confirmedAt: status.confirmedAt,
        recoveryCodesRemaining: status.recoveryCodesRemaining,
        activeSessions: sessionCount,
      },
      json,
    )
    process.exit(0)
  }

  if (command === 'reset') {
    if (!flags.has('yes-really')) {
      fail('reset 会删除 MFA 并吊销全部会话；确认请加 --yes-really')
    }
    const existed = mfa.disable(user.id)
    const sessionsBefore = (
      db.prepare('select count(*) as c from login_sessions where user_id = ?').get(user.id) as {
        c: number
      }
    ).c
    sessions.revokeAllForUser(user.id)

    const audit = new AuditLog(db, undefined, { hmacKey: resolveAuditKeyFromEnv(process.env) })
    audit.record({
      kind: 'auth.mfa.reset',
      actorId: null,
      target: user.username,
      detail: { hadMfa: existed, sessionsRevoked: sessionsBefore, source: 'cli' },
    })

    print(
      {
        username: user.username,
        reset: existed,
        sessionsRevoked: sessionsBefore,
      },
      json,
    )
    process.exit(0)
  }

  fail(`未知命令: ${command}`)
} finally {
  db.close()
}
