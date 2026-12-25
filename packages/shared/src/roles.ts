import type { CapabilityTemplate, Role, RoleWithCapabilities } from './index.js'

export type RoleTreeErrorCode =
  | 'cycle'
  | 'missing-parent'
  | 'not-found'
  | 'self'
  | 'not-ancestor'

export class RoleTreeError extends Error {
  readonly code: RoleTreeErrorCode

  constructor(code: RoleTreeErrorCode, message: string) {
    super(`${code}: ${message}`)
    this.name = 'RoleTreeError'
    this.code = code
  }
}

function indexById<T extends Role>(roles: T[]): Map<number, T> {
  const byId = new Map<number, T>()
  for (const role of roles) {
    byId.set(role.id, role)
  }
  return byId
}

/** Walks from the given role up to the root, returning the path root-first. */
function pathToRoot<T extends Role>(roles: T[], roleId: number): T[] {
  const byId = indexById(roles)
  const start = byId.get(roleId)
  if (start === undefined) {
    throw new RoleTreeError('not-found', `role ${roleId} does not exist`)
  }

  const path: T[] = []
  const seen = new Set<number>()
  let current: T | undefined = start
  while (current !== undefined) {
    if (seen.has(current.id)) {
      throw new RoleTreeError('cycle', `role tree contains a cycle at role ${current.id}`)
    }
    seen.add(current.id)
    path.push(current)
    if (current.parentId === null) {
      break
    }
    const parent = byId.get(current.parentId)
    if (parent === undefined) {
      throw new RoleTreeError(
        'missing-parent',
        `role ${current.id} references missing parent ${current.parentId}`
      )
    }
    current = parent
  }
  return path.reverse()
}

/** Returns the capabilities with undefined fields removed so they can override an accumulator. */
function definedCapabilities(capabilities: CapabilityTemplate): CapabilityTemplate {
  const defined: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(capabilities)) {
    if (value !== undefined) {
      defined[key] = value
    }
  }
  return defined as CapabilityTemplate
}

/**
 * Resolves a role's effective capabilities by walking its ancestor chain and
 * letting each role override the fields of its ancestors. Arrays (and every
 * other value) are replaced wholesale, never concatenated.
 */
export function resolveCapabilities(
  roles: RoleWithCapabilities[],
  roleId: number
): CapabilityTemplate {
  const path = pathToRoot(roles, roleId)
  let resolved: CapabilityTemplate = {}
  for (const role of path) {
    resolved = { ...resolved, ...definedCapabilities(role.capabilities) }
  }
  return resolved
}

/**
 * Validates a proposed approver for a role. Self-approval is forbidden; a
 * non-null approver must be an ancestor of the role; null is allowed and the
 * runtime falls back to an administrator.
 */
export function assertValidApprover(
  roles: Role[],
  roleId: number,
  approverRoleId: number | null
): void {
  if (approverRoleId === null) {
    return
  }
  if (approverRoleId === roleId) {
    throw new RoleTreeError('self', `role ${roleId} cannot approve its own requests`)
  }

  const byId = indexById(roles)
  if (!byId.has(approverRoleId)) {
    throw new RoleTreeError('not-found', `approver role ${approverRoleId} does not exist`)
  }

  const ancestors = pathToRoot(roles, roleId).slice(0, -1)
  if (!ancestors.some((role) => role.id === approverRoleId)) {
    throw new RoleTreeError(
      'not-ancestor',
      `approver role ${approverRoleId} is not an ancestor of role ${roleId}`
    )
  }
}
