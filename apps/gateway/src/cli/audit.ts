#!/usr/bin/env node
/**
 * audit CLI —— 审计 2.0 的校验、归档与回放（在网关容器内执行，或对备份库离线执行）：
 *
 *   node /app/dist/cli/audit.js verify [--json]
 *   node /app/dist/cli/audit.js archive [--before YYYY-MM-DD | --older-than-days N]
 *                                        [--dir DIR] [--apply] [--json]
 *   node /app/dist/cli/audit.js replay --file PATH [--apply] [--json]
 *   node /app/dist/cli/audit.js state-mac [status|init [--adopt-existing-chain] [--yes-really]]
 *
 * 约定：
 * - verify 全量重算哈希链；失败时退出码 1，并定位到第一条坏行（id + reason）。
 * - archive 默认只报告（dry-run）；`--apply` 才写 `audit-YYYYMM.jsonl.gz` + `.sha256`，
 *   然后删除已归档前缀并推进链的归档游标。归档前会先全链校验，坏链拒绝归档。
 * - replay 校验归档文件内部链后，可 `--apply` 以原 id 写回当前库（insert or ignore），
 *   用于取证/检查库；不重建 audit_chain_state。
 * - state-mac 查看/播种链游标 MAC：在已有关联的库上首次启用密钥时，写路径会拒绝追加，
 *   需一次性 `state-mac init --adopt-existing-chain --yes-really`（以当前游标为准）。
 *   绝不要用它掩盖 verify 报出的 mismatch——那是安全事故信号。
 * - 环境变量：DB_PATH（默认 /data/hundred-artisans.db）、HA_AUDIT_ARCHIVE_DIR
 *   （默认 /data/audit-archive）、HA_AUDIT_RETENTION_DAYS（默认 180）、
 *   HA_AUDIT_HMAC_KEY / HA_SECRETS_KEY（链密钥，与网关切一致）。
 * - 输出不包含任何密钥。
 */

import { AuditLog, resolveAuditKeyFromEnv } from '../audit.js'
import { archiveAudit, replayAudit } from '../audit-archive.js'
import { migrate, openDb } from '../db.js'

interface ParsedArgs {
  positionals: string[]
  flags: Map<string, string>
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = []
  const flags = new Map<string, string>()
  for (let index = 0; index < argv.length; index++) {
    const item = argv[index]!
    if (item.startsWith('--')) {
      const name = item.slice(2)
      const next = argv[index + 1]
      if (next === undefined || next.startsWith('--')) {
        flags.set(name, 'true')
      } else {
        flags.set(name, next)
        index++
      }
    } else {
      positionals.push(item)
    }
  }
  return { positionals, flags }
}

function fail(message: string): never {
  process.stderr.write(`audit: ${message}\n`)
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

/**
 * A key is configured but the archive holds no HMAC rows: a segment written
 * before the key existed. It verifies as SHA-256 only, so say so instead of
 * implying keyed integrity; its authenticity is anchored by the
 * `audit.archive` event (file sha256) inside the keyed live chain.
 */
function legacyNote(key: Buffer | undefined, hmacRows: number): string {
  if (key === undefined || hmacRows > 0) return ''
  return '；文件无 HMAC 行（启用密钥前的 SHA 段），真实性以主库 audit.archive 的文件 sha256 为准'
}

/** `--before YYYY-MM-DD` → inclusive start of that UTC day's end boundary. */function cutoffFromArgs(args: ParsedArgs): string {
  const before = args.flags.get('before')
  if (before !== undefined && before !== 'true') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(before)) fail('--before must be YYYY-MM-DD')
    const parsed = Date.parse(`${before}T00:00:00.000Z`)
    if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== before) {
      fail('--before is not a real calendar date')
    }
    return new Date(parsed).toISOString()
  }

  const daysRaw = args.flags.get('older-than-days')
  if (daysRaw !== undefined && daysRaw !== 'true') {
    const days = Number(daysRaw)
    if (!Number.isSafeInteger(days) || days <= 0) fail('--older-than-days must be a positive integer')
    return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
  }

  const configured = Number(
    process.env.HA_AUDIT_RETENTION_DAYS ?? '180',
  )
  if (!Number.isFinite(configured) || configured <= 0) {
    fail('HA_AUDIT_RETENTION_DAYS must be a positive number')
  }
  return new Date(Date.now() - configured * 24 * 60 * 60 * 1000).toISOString()
}

function main(): void {
  const argv = process.argv.slice(2)
  const command = argv[0]
  if (command === undefined || command === '--help' || command === 'help') {
    process.stdout.write(
      'usage: audit <verify|archive|replay|state-mac> [options]\n' +
        '  verify    [--json]\n' +
        '  archive   [--before YYYY-MM-DD | --older-than-days N] [--dir DIR] [--apply] [--json]\n' +
        '  replay    --file PATH [--apply] [--json]\n' +
        '  state-mac [status] | [init [--adopt-existing-chain] [--yes-really]]\n',
    )
    return
  }

  const args = parseArgs(argv.slice(1))
  const dbPath = process.env.DB_PATH ?? '/data/hundred-artisans.db'
  const db = openDb(dbPath)
  // Forward-only migrations are idempotent; this lets the CLI run against an
  // older backup copy without a separate upgrade step.
  migrate(db)
  const auditKey = resolveAuditKeyFromEnv(process.env)
  const audit = new AuditLog(db, undefined, { hmacKey: auditKey })
  const json = args.flags.has('json')

  switch (command) {
    case 'verify': {
      const result = audit.verify()
      if (json) {
        print(result, true)
      } else if (result.ok) {
        print(
          `OK: 链校验通过（${result.checked} 条，id ${result.firstId ?? '-'}..${result.lastId ?? '-'}，` +
            `链头 ${result.head.id}）`,
          false,
        )
      } else {
        print(
          `FAIL: id=${result.error?.id ?? 'head'} reason=${result.error?.reason ?? 'unknown'} ` +
            `（已校验 ${result.checked} 条）`,
          false,
        )
      }
      process.exit(result.ok ? 0 : 1)
      break
    }

    case 'archive': {
      const dir = args.flags.get('dir') ?? process.env.HA_AUDIT_ARCHIVE_DIR ?? '/data/audit-archive'
      const before = cutoffFromArgs(args)
      const apply = args.flags.has('apply')
      try {
        const result = archiveAudit({ db, audit, dir, before, apply })
        if (json) print({ ...result, before, dir }, true)
        else if (result.rows === 0) print('没有需要归档的事件', false)
        else if (!result.applied) {
          print(
            `dry-run: 将归档 ${result.rows} 条（id ${result.firstId}..${result.lastId}，` +
              `created_at < ${before}）→ 加 --apply 执行`,
            false,
          )
        } else {
          print(
            `ARCHIVE_OK file=${result.file} rows=${result.rows} ` +
              `id=${result.firstId}..${result.lastId} sha256=${result.sha256}`,
            false,
          )
        }
      } catch (error) {
        fail(error instanceof Error ? error.message : 'archive failed')
      }
      break
    }

    case 'replay': {
      const file = args.flags.get('file')
      if (file === undefined || file === 'true') fail('replay 需要 --file PATH')
      const apply = args.flags.has('apply')
      try {
        const result = replayAudit({
          db,
          file,
          apply,
          hmacKey: auditKey,
        })
        if (json) print(result, true)
        else if (result.error !== undefined) {
          print(`FAIL: ${result.error}（${result.rows} 条，已校验 ${result.verified} 条）`, false)
        } else if (!apply) {
          print(
            `dry-run: ${result.rows} 条内部链校验通过（${result.verified} 条带哈希，HMAC ${result.hmacRows} 条）` +
              legacyNote(auditKey, result.hmacRows),
            false,
          )
        } else {
          print(
            `REPLAY_OK rows=${result.rows} verified=${result.verified} ` +
              `hmacRows=${result.hmacRows} applied=${result.applied}` +
              legacyNote(auditKey, result.hmacRows),
            false,
          )
        }
        process.exit(result.error === undefined ? 0 : 1)
      } catch (error) {
        fail(error instanceof Error ? error.message : 'replay failed')
      }
      break
    }

    case 'state-mac': {
      const sub = args.positionals[0] ?? 'status'
      if (sub !== 'status' && sub !== 'init') fail('state-mac 支持 status | init')
      const status = audit.stateMacStatus()
      if (sub === 'status') {
        print(`state_mac: ${status}`, false)
        process.exit(status === 'valid' || status === 'no-key' || status === 'pristine' ? 0 : 1)
      }
      if (status === 'no-key') {
        fail('未配置审计密钥（HA_AUDIT_HMAC_KEY 或 64 位 hex HA_SECRETS_KEY），无法写入 state MAC')
      }
      if (status === 'valid') {
        print('state MAC 已就绪，无需初始化', false)
        break
      }
      if (status === 'pristine') {
        print('全新空库：第一条写入会自动播种 state MAC，无需初始化', false)
        break
      }
      if (!args.flags.has('adopt-existing-chain') || !args.flags.has('yes-really')) {
        fail(
          `state MAC ${status === 'missing' ? '缺失' : '与游标不匹配'}；` +
            '确认要以当前游标为准播种请运行 `state-mac init --adopt-existing-chain --yes-really`' +
            '（先审阅 verify 结果；不要在事故后用它掩盖篡改）',
        )
      }
      const adopted = audit.adoptStateMac()
      audit.record({
        kind: 'audit.state_mac.init',
        actorId: null,
        detail: {
          previous: adopted.previous,
          lastId: adopted.lastId,
          lastHash: adopted.lastHash,
        },
      })
      print(
        `STATE_MAC_INIT previous=${adopted.previous} lastId=${adopted.lastId} ` +
          `lastHash=${adopted.lastHash}`,
        false,
      )
      break
    }

    default:
      fail(`unknown command: ${command}`)
  }
}

main()
