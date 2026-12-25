#!/usr/bin/env node
/**
 * context CLI —— 夜间复盘与管理脚本在网关容器内操作分层上下文：
 *
 *   node /app/dist/cli/context.js list [--scope system|role|project|user] [--scope-id N]
 *                                       [--include-archived] [--json]
 *   node /app/dist/cli/context.js get <id|stable-id>
 *   node /app/dist/cli/context.js revisions <id|stable-id>
 *   node /app/dist/cli/context.js upsert --scope S [--scope-id N] --slug X
 *                                       --title T (--body TEXT | --body-file PATH)
 *                                       [--source manual|nightly]
 *   node /app/dist/cli/context.js archive <id|stable-id> [--source manual|nightly]
 *   node /app/dist/cli/context.js revert <id|stable-id> --version N [--source manual|nightly]
 *   node /app/dist/cli/context.js propose --scope user|project --scope-id N --slug X
 *                                       --title T (--body TEXT | --body-file PATH)
 *                                       [--rationale R] [--evidence-json J]
 *   node /app/dist/cli/context.js apply <proposalId> [--reviewer USER_ID]
 *   node /app/dist/cli/context.js reject <proposalId> [--reviewer USER_ID]
 *   node /app/dist/cli/context.js export [--dir DIR]
 *   node /app/dist/cli/context.js lint
 *
 * 约束（与夜间任务提示词一致，代码层再兜底）：
 * - `--source nightly` 只能写 / 归档 / 回滚 system / role 作用域，且禁止动 `system/safety`；
 *   单条正文 ≤ CONTEXT_NIGHTLY_BODY_MAX（1200 字符）。
 * - user / project 层只能通过 propose 生成提议，由本人/项目负责人确认。
 * - 提议的 apply / reject 必须由人工执行；nightly 模式一律拒绝。
 * - CLI 需要容器内执行权限（docker exec，即宿主机 root）：这些守卫是策略约束，
 *   不是权限边界；每次变更都写审计，来源（source）与操作者（reviewer）留痕。
 * - 输出不包含密钥；笔记正文只在 get / revisions 里打印。
 * - `<id>` 是 list 输出里的数字主键，也接受稳定 id：`system/<slug>` 或
 *   `<scope>/<scopeId>/<slug>`（与文档、双向链接里的写法一致）。
 */

import { readFileSync } from 'node:fs'
import {
  CONTEXT_NIGHTLY_BODY_MAX,
  CONTEXT_MANUAL_ONLY_SLUG,
  isContextScope,
  parseContextId,
  type ContextNote,
  type ContextScope,
} from '@hundred-artisans/shared'
import { AuditLog, resolveAuditKeyFromEnv } from '../audit.js'
import { composeForUser } from '../context/compose.js'
import { exportContext } from '../context/export.js'
import { lintContext } from '../context/compose.js'
import { ContextStore, ContextStoreError } from '../context/store.js'
import { openDb } from '../db.js'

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
  process.stderr.write(`context: ${message}\n`)
  process.exit(2)
}

function requireFlag(args: ParsedArgs, name: string): string {
  const value = args.flags.get(name)
  if (value === undefined || value === '' || value === 'true') fail(`--${name} is required`)
  return value
}

function readBody(args: ParsedArgs): string {
  const file = args.flags.get('body-file')
  if (file !== undefined && file !== 'true') {
    try {
      return readFileSync(file, 'utf8')
    } catch {
      fail(`cannot read --body-file ${file}`)
    }
  }
  return args.flags.get('body') ?? ''
}

function parseScope(args: ParsedArgs): ContextScope {
  const raw = requireFlag(args, 'scope')
  if (!isContextScope(raw)) fail(`unknown --scope ${raw}`)
  return raw
}

function parseScopeId(scope: ContextScope, args: ParsedArgs): number {
  if (scope === 'system') return 0
  const raw = requireFlag(args, 'scope-id')
  if (!/^[1-9]\d{0,9}$/.test(raw)) fail('--scope-id must be a positive integer')
  return Number(raw)
}

/**
 * get / revisions / archive / revert 的定位参数：数字主键或稳定 id
 * （`system/<slug>`、`<scope>/<scopeId>/<slug>`，与 list 输出和文档一致）。
 * 稳定 id 在这里解析成数字主键后再走原有 store 方法，行为不变。
 */
function resolveNoteId(store: ContextStore, raw: string | undefined): number {
  if (raw === undefined || raw === '') fail('note id is required')
  if (/^[1-9]\d{0,9}$/.test(raw)) return Number(raw)
  const parsed = parseContextId(raw)
  if (parsed === null) {
    fail(
      `invalid note id ${raw} (use the numeric id from list, or system/<slug> / <scope>/<scopeId>/<slug>)`,
    )
  }
  const note = store.getBySlug(parsed.scope, parsed.scopeId, parsed.slug)
  if (note === null) fail(`note ${raw} does not exist`)
  return note.id
}

function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

function noteSummary(note: {
  id: number
  scope: string
  scopeId: number
  slug: string
  title: string
  status: string
  source: string
  version: number
  updatedAt: string
}): Record<string, unknown> {
  return {
    id: note.id,
    scope: note.scope,
    scopeId: note.scopeId,
    slug: note.slug,
    title: note.title,
    status: note.status,
    source: note.source,
    version: note.version,
    updatedAt: note.updatedAt,
  }
}

function mapError(error: unknown): never {
  if (error instanceof ContextStoreError) {
    print({ error: error.code, message: error.message })
    process.exit(2)
  }
  throw error
}

function parseSource(args: ParsedArgs): 'manual' | 'nightly' {
  const source = args.flags.get('source') ?? 'manual'
  if (source !== 'manual' && source !== 'nightly') fail('--source must be manual or nightly')
  return source
}

function nightlyGuard(scope: ContextScope, slug: string, body: string, source: string): void {
  if (source !== 'nightly') return
  if (scope !== 'system' && scope !== 'role') {
    fail('nightly writes are limited to system and role scopes; use propose for user/project')
  }
  if (scope === 'system' && slug === CONTEXT_MANUAL_ONLY_SLUG) {
    fail(`system/${CONTEXT_MANUAL_ONLY_SLUG} is human-only and cannot be written by nightly`)
  }
  if (body.length > CONTEXT_NIGHTLY_BODY_MAX) {
    fail(`nightly note body exceeds ${CONTEXT_NIGHTLY_BODY_MAX} characters`)
  }
}

/** archive / revert 与 upsert 共用同一套夜间边界（system/role，且不动 system/safety）。 */
function nightlyNoteGuard(note: Pick<ContextNote, 'scope' | 'slug'>, action: string): void {
  if (note.scope !== 'system' && note.scope !== 'role') {
    fail(`nightly ${action} is limited to system and role scopes`)
  }
  if (note.scope === 'system' && note.slug === CONTEXT_MANUAL_ONLY_SLUG) {
    fail(`system/${CONTEXT_MANUAL_ONLY_SLUG} is human-only and cannot be touched by nightly`)
  }
}

function main(): void {
  const argv = process.argv.slice(2)
  const command = argv[0]
  if (command === undefined || command === '--help' || command === 'help') {
    process.stdout.write(
      'usage: context <list|get|revisions|upsert|archive|revert|propose|apply|reject|export|lint> [options]\n',
    )
    return
  }
  const args = parseArgs(argv.slice(1))
  const dbPath = process.env.DB_PATH ?? '/data/hundred-artisans.db'
  const db = openDb(dbPath)
  const store = new ContextStore(db)
  const audit = new AuditLog(db, undefined, { hmacKey: resolveAuditKeyFromEnv(process.env) })

  switch (command) {
    case 'list': {
      if (args.flags.has('all') || !args.flags.has('scope')) {
        const notes = store.listAll({ includeArchived: args.flags.has('include-archived') })
        print({ notes: notes.map(noteSummary) })
        return
      }
      const scope = parseScope(args)
      const scopeId = parseScopeId(scope, args)
      const notes = store.list(scope, scopeId, {
        includeArchived: args.flags.has('include-archived'),
      })
      print({ notes: notes.map(noteSummary) })
      return
    }
    case 'get': {
      const id = resolveNoteId(store, args.positionals[0])
      const note = store.get(id)
      if (note === null) fail(`note ${args.positionals[0]} does not exist`)
      print({ note })
      return
    }
    case 'revisions': {
      const id = resolveNoteId(store, args.positionals[0])
      try {
        print({ revisions: store.revisions(id) })
      } catch (error) {
        mapError(error)
      }
      return
    }
    case 'upsert': {
      const scope = parseScope(args)
      const scopeId = parseScopeId(scope, args)
      const slug = requireFlag(args, 'slug')
      const title = requireFlag(args, 'title')
      const body = readBody(args)
      const source = parseSource(args)
      nightlyGuard(scope, slug, body, source)
      try {
        const note = store.upsertBySlug({ scope, scopeId, slug, title, body, source })
        audit.record({
          kind: 'context.note.upsert',
          actorId: null,
          target: note.slug,
          detail: { noteId: note.id, scope, scopeId, slug, version: note.version, length: body.length, source },
        })
        print({ note: noteSummary(note) })
      } catch (error) {
        mapError(error)
      }
      return
    }
    case 'archive': {
      const id = resolveNoteId(store, args.positionals[0])
      const source = parseSource(args)
      try {
        if (source === 'nightly') nightlyNoteGuard(store.getOrThrow(id), 'archive')
        const note = store.archive(id)
        audit.record({
          kind: 'context.note.delete',
          actorId: null,
          target: note.slug,
          detail: {
            noteId: note.id,
            scope: note.scope,
            scopeId: note.scopeId,
            slug: note.slug,
            source,
          },
        })
        print({ note: noteSummary(note) })
      } catch (error) {
        mapError(error)
      }
      return
    }
    case 'revert': {
      const id = resolveNoteId(store, args.positionals[0])
      const version = Number(requireFlag(args, 'version'))
      const source = parseSource(args)
      try {
        if (source === 'nightly') {
          nightlyNoteGuard(store.getOrThrow(id), 'revert')
          const revision = store.revisions(id).find((item) => item.version === version)
          if (revision === undefined) fail(`revision ${version} does not exist`)
          if (revision.body.length > CONTEXT_NIGHTLY_BODY_MAX) {
            fail(`nightly note body exceeds ${CONTEXT_NIGHTLY_BODY_MAX} characters`)
          }
        }
        const note = store.revert(id, version)
        audit.record({
          kind: 'context.note.revert',
          actorId: null,
          target: note.slug,
          detail: { noteId: id, version: note.version, fromVersion: version, source },
        })
        print({ note: noteSummary(note) })
      } catch (error) {
        mapError(error)
      }
      return
    }
    case 'propose': {
      const rawScope = requireFlag(args, 'scope')
      if (rawScope !== 'user' && rawScope !== 'project') fail('proposals only target user or project')
      const scope = rawScope
      const scopeId = Number(requireFlag(args, 'scope-id'))
      const slug = requireFlag(args, 'slug')
      const title = requireFlag(args, 'title')
      const body = readBody(args)
      if (body.length > CONTEXT_NIGHTLY_BODY_MAX) {
        fail(`proposal body exceeds ${CONTEXT_NIGHTLY_BODY_MAX} characters`)
      }
      let evidence: Record<string, unknown> = {}
      const evidenceRaw = args.flags.get('evidence-json')
      if (evidenceRaw !== undefined && evidenceRaw !== 'true') {
        try {
          const parsed = JSON.parse(evidenceRaw) as unknown
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            fail('--evidence-json must be a JSON object')
          }
          evidence = parsed as Record<string, unknown>
        } catch {
          fail('--evidence-json is not valid JSON')
        }
      }
      try {
        const proposal = store.createProposal({
          scope,
          scopeId,
          slug,
          title,
          body,
          rationale: args.flags.get('rationale') ?? '',
          evidence,
          createdBy: 'nightly',
        })
        print({ proposal })
      } catch (error) {
        mapError(error)
      }
      return
    }
    case 'apply':
    case 'reject': {
      const id = Number(args.positionals[0])
      const source = parseSource(args)
      if (source === 'nightly') {
        fail('nightly must not apply or reject proposals; a human reviewer must decide')
      }
      const reviewerRaw = args.flags.get('reviewer')
      const reviewer = reviewerRaw === undefined ? null : Number(reviewerRaw)
      if (reviewer !== null && (!Number.isSafeInteger(reviewer) || reviewer <= 0)) {
        fail('--reviewer must be a user id')
      }
      if (reviewer !== null && !store.scopeExists('user', reviewer)) {
        fail(`--reviewer ${reviewer} is not an existing user`)
      }
      try {
        if (command === 'apply') {
          const result = store.applyProposal(id, reviewer)
          audit.record({
            kind: 'context.proposal.apply',
            actorId: reviewer,
            target: result.proposal.slug,
            detail: { proposalId: id, scope: result.proposal.scope, scopeId: result.proposal.scopeId },
          })
          print(result)
        } else {
          const proposal = store.rejectProposal(id, reviewer)
          audit.record({
            kind: 'context.proposal.reject',
            actorId: reviewer,
            target: proposal.slug,
            detail: { proposalId: id, scope: proposal.scope, scopeId: proposal.scopeId },
          })
          print({ proposal })
        }
      } catch (error) {
        mapError(error)
      }
      return
    }
    case 'export': {
      const dir = args.flags.get('dir') ?? '/data/context-export'
      if (dir === 'true') fail('--dir needs a path')
      const result = exportContext(store, dir)
      audit.record({
        kind: 'context.export',
        actorId: null,
        detail: { dir, notes: result.notes, files: result.files },
      })
      print(result)
      return
    }
    case 'lint': {
      print({ findings: lintContext(store) })
      return
    }
    case 'effective': {
      const userId = Number(requireFlag(args, 'user-id'))
      const roleId = Number(requireFlag(args, 'role-id'))
      print({ effective: composeForUser(store, userId, roleId) })
      return
    }
    default:
      fail(`unknown command ${command}`)
  }
}

main()
