import type { Database } from 'better-sqlite3'
import {
  RoleTreeError,
  assertValidApprover,
  type ApprovalPolicy,
  type CapabilityTemplate,
  type Role,
  type RoleKind,
  type RoleWithCapabilities,
  type SandboxMode,
} from '@hundred-artisans/shared'

/** Error codes surfaced by {@link RoleStore}; routes map them to HTTP status codes. */
export type RoleStoreErrorCode =
  | 'invalid_role_kind'
  | 'invalid_name'
  | 'invalid_parent'
  | 'invalid_approver'
  | 'invalid_capability'
  | 'not_found'
  | 'role_in_use'

/** A domain error thrown by {@link RoleStore} with a stable, route-mappable code. */
export class RoleStoreError extends Error {
  readonly code: RoleStoreErrorCode

  constructor(code: RoleStoreErrorCode, message: string) {
    super(`${code}: ${message}`)
    this.name = 'RoleStoreError'
    this.code = code
  }
}

export interface CreateRoleInput {
  parentId: number | null
  name: string
  kind: string
}

export interface UpdateRoleInput {
  name?: string
  approverRoleId?: number | null
}

interface RoleRow {
  id: number
  parent_id: number | null
  name: string
  kind: RoleKind
  approver_role_id: number | null
}

interface RoleCapabilityRow extends RoleRow {
  capabilities_json: string | null
}

const ROLE_COLUMNS = 'id, parent_id, name, kind, approver_role_id'

const SANDBOX_MODES: readonly SandboxMode[] = [
  'read-only',
  'workspace-write',
  'danger-full-access',
]
const APPROVAL_POLICIES: readonly ApprovalPolicy[] = ['ask', 'never']
const STRING_ARRAY_FIELDS = ['tools', 'mcpServers', 'skills', 'networkEgress', 'approvalRules']
const BOOLEAN_FIELDS = ['pluginInstall', 'webAccess', 'subagents', 'shell']
const CAPABILITY_FIELDS = new Set<string>([
  ...STRING_ARRAY_FIELDS,
  ...BOOLEAN_FIELDS,
  'sandboxMode',
  'approvalPolicy',
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value) as object | null
  return prototype === Object.prototype || prototype === null
}

function toRole(row: RoleRow): Role {
  return {
    id: row.id,
    parentId: row.parent_id,
    name: row.name,
    kind: row.kind,
    approverRoleId: row.approver_role_id,
  }
}

function parseCapabilities(raw: string | null): CapabilityTemplate {
  if (raw === null) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  return isPlainObject(parsed) ? (parsed as CapabilityTemplate) : {}
}

function assertStringArray(key: string, value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new RoleStoreError('invalid_capability', `${key} must be an array of strings`)
  }
  return value
}

/**
 * Validates an untrusted capability template. Unknown fields, wrong value
 * types and out-of-range enums all raise `invalid_capability` so a bad admin
 * payload can never be persisted.
 */
export function validateCapabilities(value: unknown): CapabilityTemplate {
  if (!isPlainObject(value)) {
    throw new RoleStoreError('invalid_capability', 'capabilities must be an object')
  }

  const result: Record<string, unknown> = {}
  for (const [key, raw] of Object.entries(value)) {
    if (raw === undefined) continue
    if (!CAPABILITY_FIELDS.has(key)) {
      throw new RoleStoreError('invalid_capability', `unknown capability field ${key}`)
    }

    if (key === 'sandboxMode') {
      if (typeof raw !== 'string' || !(SANDBOX_MODES as readonly string[]).includes(raw)) {
        throw new RoleStoreError('invalid_capability', 'sandboxMode is not a valid mode')
      }
      result[key] = raw
    } else if (key === 'approvalPolicy') {
      if (typeof raw !== 'string' || !(APPROVAL_POLICIES as readonly string[]).includes(raw)) {
        throw new RoleStoreError('invalid_capability', 'approvalPolicy is not a valid policy')
      }
      result[key] = raw
    } else if (STRING_ARRAY_FIELDS.includes(key)) {
      result[key] = assertStringArray(key, raw)
    } else {
      if (typeof raw !== 'boolean') {
        throw new RoleStoreError('invalid_capability', `${key} must be a boolean`)
      }
      result[key] = raw
    }
  }

  return result as CapabilityTemplate
}

/**
 * Persistence for the role tree and per-role capability templates. Reads return
 * each role's own stored capabilities; inheritance is left to
 * `resolveCapabilities` in the shared package.
 */
export class RoleStore {
  readonly #db: Database

  constructor(db: Database) {
    this.#db = db
  }

  /** All roles in id order, each carrying only its own stored capabilities. */
  list(): RoleWithCapabilities[] {
    const rows = this.#db
      .prepare(
        `select r.id, r.parent_id, r.name, r.kind, r.approver_role_id, c.capabilities_json
         from roles r
         left join role_capabilities c on c.role_id = r.id
         order by r.id`,
      )
      .all() as RoleCapabilityRow[]

    return rows.map((row) => ({
      ...toRole(row),
      capabilities: parseCapabilities(row.capabilities_json),
    }))
  }

  /** A single role, or null when the id is unknown or malformed. */
  get(id: number): Role | null {
    if (!Number.isInteger(id) || id <= 0) return null
    const row = this.#db
      .prepare(`select ${ROLE_COLUMNS} from roles where id = ?`)
      .get(id) as RoleRow | undefined
    return row === undefined ? null : toRole(row)
  }

  /** Roles without capabilities, for tree traversal helpers that only need structure. */
  #tree(): Role[] {
    const rows = this.#db
      .prepare(`select ${ROLE_COLUMNS} from roles order by id`)
      .all() as RoleRow[]
    return rows.map(toRole)
  }

  create(input: CreateRoleInput): Role {
    if (input.kind !== 'category' && input.kind !== 'subrole') {
      throw new RoleStoreError('invalid_role_kind', 'kind must be category or subrole')
    }
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (name === '') {
      throw new RoleStoreError('invalid_name', 'name must not be blank')
    }

    const parentId = input.parentId
    if (parentId !== null) {
      if (!Number.isInteger(parentId) || parentId <= 0 || this.get(parentId) === null) {
        throw new RoleStoreError('invalid_parent', 'parent role does not exist')
      }
    }

    const result = this.#db
      .prepare('insert into roles (parent_id, name, kind) values (?, ?, ?)')
      .run(parentId, name, input.kind)
    const id = Number(result.lastInsertRowid)
    const created = this.get(id)
    if (created === null) {
      throw new Error(`created role ${id} could not be read back`)
    }
    return created
  }

  update(id: number, input: UpdateRoleInput): Role {
    const current = this.get(id)
    if (current === null) {
      throw new RoleStoreError('not_found', `role ${id} does not exist`)
    }

    let name = current.name
    if (input.name !== undefined) {
      const trimmed = input.name.trim()
      if (trimmed === '') {
        throw new RoleStoreError('invalid_name', 'name must not be blank')
      }
      name = trimmed
    }

    let approverRoleId = current.approverRoleId
    if (input.approverRoleId !== undefined) {
      const candidate = input.approverRoleId
      if (candidate !== null && !Number.isInteger(candidate)) {
        throw new RoleStoreError('invalid_approver', 'approver must be an ancestor role id or null')
      }
      try {
        assertValidApprover(this.#tree(), id, candidate)
      } catch (error) {
        if (error instanceof RoleTreeError) {
          throw new RoleStoreError('invalid_approver', error.message)
        }
        throw error
      }
      approverRoleId = candidate
    }

    this.#db
      .prepare('update roles set name = ?, approver_role_id = ? where id = ?')
      .run(name, approverRoleId, id)

    const updated = this.get(id)
    if (updated === null) {
      throw new RoleStoreError('not_found', `role ${id} does not exist`)
    }
    return updated
  }

  /**
   * Deletes a role. Only unused leaves are removable: a role that has children,
   * is assigned to a user, or is referenced as another role's approver raises
   * `role_in_use`. Capability rows are removed by the schema's ON DELETE CASCADE.
   */
  remove(id: number): void {
    if (this.get(id) === null) {
      throw new RoleStoreError('not_found', `role ${id} does not exist`)
    }

    const children = this.#db
      .prepare('select count(*) as count from roles where parent_id = ?')
      .get(id) as { count: number }
    const users = this.#db
      .prepare('select count(*) as count from users where role_id = ?')
      .get(id) as { count: number }
    const approverRefs = this.#db
      .prepare('select count(*) as count from roles where approver_role_id = ?')
      .get(id) as { count: number }

    if (children.count > 0 || users.count > 0 || approverRefs.count > 0) {
      throw new RoleStoreError('role_in_use', `role ${id} is still in use`)
    }

    this.#db.prepare('delete from roles where id = ?').run(id)
  }

  /** Stores a role's own capability template, validating it first. */
  setCapabilities(id: number, capabilities: unknown): CapabilityTemplate {
    if (this.get(id) === null) {
      throw new RoleStoreError('not_found', `role ${id} does not exist`)
    }
    const validated = validateCapabilities(capabilities)
    this.#db
      .prepare(
        `insert into role_capabilities (role_id, capabilities_json) values (?, ?)
         on conflict(role_id) do update set capabilities_json = excluded.capabilities_json`,
      )
      .run(id, JSON.stringify(validated))
    return validated
  }
}
