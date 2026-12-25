#!/usr/bin/env node
/**
 * kb CLI —— 在网关容器内批量导入人读知识库的 Markdown（K3）：
 *
 *   node /app/dist/cli/kb.js import --dir PATH --scope tenant|project|group|user
 *        [--project-id N | --org-unit N | --owner-user N]
 *        [--category SLUG] [--source LABEL] [--publish] [--dry-run]
 *
 * 约束（与《公共知识库规划》§4.7 一致）：
 * - 幂等键 `import_source + import_path`；正文哈希相同跳过，变化则更新并记版本。
 * - 敏感信息扫描默认拒绝写入：命中文件整篇跳过，报告只列命中类型与路径，不打印值。
 * - 归档文章不会被重导入复活；需要时先在管理台恢复，再导入。
 * - `--dry-run` 只读：不写库、不写审计；输出与真实执行相同的 created/updated/skipped 预判。
 * - 导入批次记一条 `kb.article.import` 审计（计数与范围，不含正文与敏感值）。
 *
 * 输出一律是 JSON，便于夜间任务与发布脚本消费。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import {
  KB_BODY_MAX,
  KB_SUMMARY_MAX,
  KB_TAGS_MAX,
  KB_TAG_MAX,
  KB_TITLE_MAX,
  isKbScope,
  type KbScope,
} from '@hundred-artisans/shared'
import { AuditLog, resolveAuditKeyFromEnv } from '../audit.js'
import { openDb } from '../db.js'
import {
  KB_IMPORT_MAX_FILE_BYTES,
  contentHash,
  deriveTitle,
  parseFrontmatter,
  relativeImportPath,
  scanSensitive,
  walkMarkdownFiles,
} from '../kb/importer.js'
import { KbStore, KbStoreError } from '../kb/store.js'

interface ParsedArgs {
  positionals: string[]
  flags: Map<string, string>
}

interface ScopeIds {
  projectId: number | null
  orgUnitId: number | null
  ownerUserId: number | null
}

interface FileReport {
  path: string
  action: 'created' | 'updated' | 'skipped' | 'blocked'
  reason?: string
  sensitive?: string[]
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
  process.stderr.write(`kb: ${message}\n`)
  process.exit(2)
}

function requireFlag(args: ParsedArgs, name: string): string {
  const value = args.flags.get(name)
  if (value === undefined || value === '' || value === 'true') fail(`--${name} is required`)
  return value
}

function readPositiveInt(args: ParsedArgs, name: string): number | null {
  const raw = args.flags.get(name)
  if (raw === undefined || raw === 'true' || raw === '') return null
  if (!/^[1-9]\d{0,9}$/.test(raw)) fail(`--${name} must be a positive integer`)
  return Number(raw)
}

function parseScope(args: ParsedArgs): KbScope {
  const raw = requireFlag(args, 'scope')
  if (!isKbScope(raw)) fail(`unknown --scope ${raw}`)
  return raw
}

/** 范围与归属键一一对应；多余的归属参数直接拒绝，避免“以为导进了项目”。 */
function parseScopeIds(scope: KbScope, args: ParsedArgs): ScopeIds {
  const ids: ScopeIds = {
    projectId: readPositiveInt(args, 'project-id'),
    orgUnitId: readPositiveInt(args, 'org-unit'),
    ownerUserId: readPositiveInt(args, 'owner-user'),
  }
  const expected =
    scope === 'project'
      ? ids.projectId !== null && ids.orgUnitId === null && ids.ownerUserId === null
      : scope === 'group'
        ? ids.orgUnitId !== null && ids.projectId === null && ids.ownerUserId === null
        : scope === 'user'
          ? ids.ownerUserId !== null && ids.projectId === null && ids.orgUnitId === null
          : ids.projectId === null && ids.orgUnitId === null && ids.ownerUserId === null
  if (!expected) {
    const usage =
      scope === 'project'
        ? '--project-id'
        : scope === 'group'
          ? '--org-unit'
          : scope === 'user'
            ? '--owner-user'
            : 'no ownership flag'
    fail(`--scope ${scope} requires exactly ${usage}`)
  }
  return ids
}

/** 提前校验归属对象，避免批处理到一半才因外键失败。 */
function assertReferences(db: ReturnType<typeof openDb>, ids: ScopeIds): void {
  if (ids.projectId !== null) {
    if (db.prepare('select 1 from projects where id = ?').get(ids.projectId) === undefined) {
      fail(`--project-id ${ids.projectId} does not exist`)
    }
  }
  if (ids.orgUnitId !== null) {
    const unit = db.prepare('select status from org_units where id = ?').get(ids.orgUnitId) as
      | { status: string }
      | undefined
    if (unit === undefined) fail(`--org-unit ${ids.orgUnitId} does not exist`)
    if (unit.status !== 'active') fail(`--org-unit ${ids.orgUnitId} is archived`)
  }
  if (ids.ownerUserId !== null) {
    if (db.prepare('select 1 from users where id = ?').get(ids.ownerUserId) === undefined) {
      fail(`--owner-user ${ids.ownerUserId} does not exist`)
    }
  }
}

function resolveCategoryId(db: ReturnType<typeof openDb>, args: ParsedArgs): number | null {
  const slug = args.flags.get('category')
  if (slug === undefined || slug === '' || slug === 'true') return null
  const row = db.prepare('select id from kb_categories where slug = ?').get(slug) as
    | { id: number }
    | undefined
  if (row === undefined) fail(`--category ${slug} does not exist`)
  return row.id
}

function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

function main(): void {
  const argv = process.argv.slice(2)
  const command = argv[0]
  if (command === undefined || command === '--help' || command === 'help') {
    process.stdout.write(
      'usage: kb import --dir PATH --scope tenant|project|group|user ' +
        '[--project-id N | --org-unit N | --owner-user N] [--category SLUG] ' +
        '[--source LABEL] [--publish] [--dry-run]\n',
    )
    return
  }
  if (command !== 'import') fail(`unknown command ${command}`)

  const args = parseArgs(argv.slice(1))
  const dir = requireFlag(args, 'dir')
  if (!existsSync(dir) || !statSync(dir).isDirectory()) fail(`--dir ${dir} is not a directory`)

  const scope = parseScope(args)
  const ids = parseScopeIds(scope, args)
  const dryRun = args.flags.has('dry-run')
  const publish = args.flags.has('publish')
  const source = args.flags.get('source') ?? `cli:${basename(dir)}`

  const dbPath = process.env.DB_PATH ?? '/data/hundred-artisans.db'
  const db = openDb(dbPath)
  assertReferences(db, ids)
  const categoryId = resolveCategoryId(db, args)
  const store = new KbStore(db)

  const now = new Date()
  const files: FileReport[] = []
  let created = 0
  let updated = 0
  let skipped = 0
  let sensitiveBlocked = 0

  for (const file of walkMarkdownFiles(dir)) {
    const importPath = relativeImportPath(dir, file)
    const report = (action: FileReport['action'], reason?: string): void => {
      files.push({ path: importPath, action, ...(reason === undefined ? {} : { reason }) })
    }

    if (statSync(file).size > KB_IMPORT_MAX_FILE_BYTES) {
      skipped++
      report('skipped', 'too_large')
      continue
    }
    const raw = readFileSync(file, 'utf8')
    const sensitive = scanSensitive(raw)
    if (sensitive.length > 0) {
      sensitiveBlocked++
      files.push({
        path: importPath,
        action: 'blocked',
        reason: 'sensitive',
        sensitive: sensitive.map((hit) => hit.type),
      })
      continue
    }

    const frontmatter = parseFrontmatter(raw)
    const body = frontmatter.body
    const title = (frontmatter.title ?? deriveTitle(body, file)).trim()
    const summary = frontmatter.summary ?? ''
    const tags = frontmatter.tags ?? []

    if (title === '' || title.length > KB_TITLE_MAX) {
      skipped++
      report('skipped', 'invalid_title')
      continue
    }
    if (summary.length > KB_SUMMARY_MAX) {
      skipped++
      report('skipped', 'invalid_summary')
      continue
    }
    if (body.length > KB_BODY_MAX) {
      skipped++
      report('skipped', 'invalid_body')
      continue
    }
    if (tags.length > KB_TAGS_MAX || tags.some((tag) => tag.length > KB_TAG_MAX)) {
      skipped++
      report('skipped', 'invalid_tags')
      continue
    }

    const hash = contentHash(body)
    const existing = store.findImported(source, importPath)
    if (existing !== null && existing.status === 'archived') {
      // 与 upsertImported 同口径：重导入不复活归档文章。
      skipped++
      report('skipped', 'archived')
      continue
    }
    const willUpdate =
      existing !== null && (existing.contentHash !== hash || (publish && existing.status !== 'published'))

    if (dryRun) {
      if (existing === null) {
        created++
        report('created')
      } else if (willUpdate) {
        updated++
        report('updated')
      } else {
        skipped++
        report('skipped', 'unchanged')
      }
      continue
    }

    try {
      const result = store.upsertImported({
        source,
        path: importPath,
        title,
        summary,
        body,
        tags,
        categoryId,
        scope,
        projectId: ids.projectId,
        orgUnitId: ids.orgUnitId,
        ownerUserId: ids.ownerUserId,
        contentHash: hash,
        publish,
        actorId: null,
        now,
      })
      if (result.action === 'created') created++
      else if (result.action === 'updated') updated++
      else skipped++
      report(result.action, result.action === 'skipped' ? 'unchanged' : undefined)
    } catch (error) {
      if (error instanceof KbStoreError) {
        skipped++
        report('skipped', error.code)
        continue
      }
      throw error
    }
  }

  const report = {
    dryRun,
    source,
    scope,
    projectId: ids.projectId,
    orgUnitId: ids.orgUnitId,
    ownerUserId: ids.ownerUserId,
    publish,
    scanned: files.length,
    created,
    updated,
    skipped,
    sensitiveBlocked,
    files,
  }

  if (!dryRun) {
    const audit = new AuditLog(db, undefined, { hmacKey: resolveAuditKeyFromEnv(process.env) })
    audit.record({
      kind: 'kb.article.import',
      actorId: null,
      target: source,
      detail: {
        source,
        dir,
        scope,
        projectId: ids.projectId,
        orgUnitId: ids.orgUnitId,
        ownerUserId: ids.ownerUserId,
        publish,
        scanned: files.length,
        created,
        updated,
        skipped,
        sensitiveBlocked,
      },
    })
  }

  print(report)
}

main()
