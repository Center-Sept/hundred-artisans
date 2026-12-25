import type { Database } from 'better-sqlite3'
import {
  emptySupplyCounts,
  type IntegrationCoverage,
  type ProjectReadinessOverview,
  type ProjectSupplyCheck,
  type RoleReadiness,
  type SupplyMemberState,
} from '@hundred-artisans/shared'
import { listIntegrationDefinitions } from '../integrations/registry.js'
import type { MetricsRegistry } from '../metrics.js'
import { buildRolePatch, SUPPORTED_MCP_SERVERS } from '../runtime/role-patch.js'
import { capabilitiesFingerprint, skillsFingerprint } from '../runtime/docker-runtime.js'
import { resolveSkillsForUser } from '../runtime/role-skills.js'
import type { SkillResolution, TenantHandle } from '../runtime/types.js'
import type { ProjectStore } from './store.js'

const SUPPLY_CACHE_TTL_MS = 30_000
const SUPPLY_CONCURRENCY = 4
const SUPPLY_MAX_MEMBERS = 100

export interface ReadinessServiceOptions {
  db: Database
  store: ProjectStore
  /** 未注入时不访问 Docker，显式检查全部返回 unknown/tenants_unavailable。 */
  tenants?: {
    inspectForUser(user: { id: number; username: string }): Promise<TenantHandle | null>
  }
  /** 可选指标：显式供给检查次数与成员状态分布。 */
  metrics?: MetricsRegistry
  now?: () => Date
}

interface MemberRow {
  user_id: number
  username: string
  display_name: string
  status: 'active' | 'disabled'
  role_id: number
  role_name: string
}

interface ResolvedMember {
  row: MemberRow
  resolution: SkillResolution
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort()
}

/**
 * 项目能力就绪。
 *
 * 概览只读数据库，不访问 Docker；容器标签供给状态必须由 owner/admin 显式
 * 触发检查，30s 缓存，只读 inspect，不写状态、不审计、不重建。
 */
export class ReadinessService {
  private readonly db: Database
  private readonly store: ProjectStore
  private readonly tenants: ReadinessServiceOptions['tenants']
  private readonly metrics: MetricsRegistry | undefined
  private readonly now: () => Date
  private readonly supplyCache = new Map<number, { at: number; check: ProjectSupplyCheck }>()

  constructor(options: ReadinessServiceOptions) {
    this.db = options.db
    this.store = options.store
    this.tenants = options.tenants
    this.metrics = options.metrics
    this.now = options.now ?? (() => new Date())
  }

  overview(projectId: number): ProjectReadinessOverview {
    const rows = this.memberRows(projectId)
    const resolved = rows.map((row) => ({
      row,
      resolution: resolveSkillsForUser(this.db, row.user_id),
    }))
    const cached = this.cachedSupply(projectId)

    const byRole = new Map<number, ResolvedMember[]>()
    for (const member of resolved) {
      const group = byRole.get(member.row.role_id)
      if (group === undefined) byRole.set(member.row.role_id, [member])
      else group.push(member)
    }

    const roles: RoleReadiness[] = []
    for (const [roleId, members] of byRole) {
      const first = members[0]!
      const capabilities =
        members.map((entry) => entry.resolution).find((entry) => entry.ok)?.capabilities ?? {}
      const requestedMcp = sortedUnique(capabilities.mcpServers ?? [])
      const supplyCounts = emptySupplyCounts()
      if (cached !== undefined) {
        for (const member of cached.members) {
          if (member.roleId === roleId) supplyCounts[member.supply] += 1
        }
      }
      roles.push({
        roleId,
        roleName: first.row.role_name,
        memberCount: members.length,
        mcpServers: requestedMcp,
        unsupportedMcpServers: requestedMcp.filter((name) => !SUPPORTED_MCP_SERVERS.has(name)),
        skills: sortedUnique(capabilities.skills ?? []),
        tools: sortedUnique(capabilities.tools ?? []),
        sandboxMode: capabilities.sandboxMode ?? null,
        approvalPolicy: capabilities.approvalPolicy ?? null,
        shell: capabilities.shell ?? null,
        webAccess: capabilities.webAccess ?? null,
        subagents: capabilities.subagents ?? null,
        supplyCounts,
      })
    }
    roles.sort((left, right) => left.roleName.localeCompare(right.roleName, 'zh-CN'))

    const totals = {
      mcpServers: sortedUnique(roles.flatMap((role) => role.mcpServers)),
      unsupportedMcpServers: sortedUnique(roles.flatMap((role) => role.unsupportedMcpServers)),
      skills: sortedUnique(roles.flatMap((role) => role.skills)),
      tools: sortedUnique(roles.flatMap((role) => role.tools)),
      supply: cached?.totals ?? emptySupplyCounts(),
    }

    return {
      projectId,
      generatedAt: this.now().toISOString(),
      memberCount: rows.length,
      activeMemberCount: rows.filter((row) => row.status === 'active').length,
      roles,
      totals,
      integrationCoverage: this.integrationCoverage(resolved),
      tenantsAvailable: this.tenants !== undefined,
    }
  }

  /** 显式供给检查；30s 内重复点击直接复用上次结果。 */
  async checkSupplies(projectId: number): Promise<ProjectSupplyCheck> {
    const cached = this.cachedSupply(projectId)
    if (cached !== undefined) return cached

    const active = this.memberRows(projectId).filter((row) => row.status === 'active')
    const truncated = active.length > SUPPLY_MAX_MEMBERS
    const limited = active.slice(0, SUPPLY_MAX_MEMBERS)
    const members = await mapLimit(limited, SUPPLY_CONCURRENCY, (row) => this.checkMember(row))
    const totals = emptySupplyCounts()
    for (const member of members) totals[member.supply] += 1

    this.metrics?.inc('ha_supply_checks_total', 'Explicit project supply checks', {
      project: String(projectId),
    })
    for (const [state, count] of Object.entries(totals)) {
      this.metrics?.set(
        'ha_supply_members',
        'Members by supply state in the last check',
        count,
        { project: String(projectId), state },
      )
    }

    const check: ProjectSupplyCheck = {
      projectId,
      checkedAt: this.now().toISOString(),
      truncated,
      members,
      totals,
    }
    this.supplyCache.set(projectId, { at: this.now().getTime(), check })
    return check
  }

  /** 成员增删改后调用，避免供给状态与成员列表短暂不一致。 */
  invalidate(projectId: number): void {
    this.supplyCache.delete(projectId)
  }

  private cachedSupply(projectId: number): ProjectSupplyCheck | undefined {
    const entry = this.supplyCache.get(projectId)
    if (entry === undefined) return undefined
    if (this.now().getTime() - entry.at > SUPPLY_CACHE_TTL_MS) return undefined
    return entry.check
  }

  private async checkMember(row: MemberRow): Promise<SupplyMemberState> {
    const base = {
      userId: row.user_id,
      username: row.username,
      displayName: row.display_name,
      roleId: row.role_id,
      roleName: row.role_name,
      status: row.status,
    }
    const resolution = resolveSkillsForUser(this.db, row.user_id)
    if (!resolution.ok) {
      return { ...base, supply: 'unknown', reason: 'role_resolve_error' }
    }
    if (this.tenants === undefined) {
      return { ...base, supply: 'unknown', reason: 'tenants_unavailable' }
    }

    let handle: TenantHandle | null
    try {
      handle = await this.tenants.inspectForUser({ id: row.user_id, username: row.username })
    } catch {
      return { ...base, supply: 'unknown', reason: 'inspect_failed' }
    }
    if (handle === null || handle.state !== 'running') {
      return { ...base, supply: 'not_running' }
    }

    const expectedSkills = skillsFingerprint(resolution.skills)
    const patch =
      resolution.capabilities !== undefined && resolution.roleId !== undefined
        ? buildRolePatch({
            capabilities: resolution.capabilities,
            roleId: resolution.roleId,
            roleName: row.role_name,
          })
        : null
    const expectedCapabilities = capabilitiesFingerprint(patch ?? undefined)
    const supplied =
      handle.skills === expectedSkills && handle.capabilities === expectedCapabilities
    return { ...base, supply: supplied ? 'supplied' : 'stale' }
  }

  private memberRows(projectId: number): MemberRow[] {
    return this.db
      .prepare(
        `select pm.user_id, u.username, u.display_name, u.status, u.role_id, r.name as role_name
         from project_members pm
         join users u on u.id = pm.user_id
         join roles r on r.id = u.role_id
         where pm.project_id = ?
         order by case when u.status = 'active' then 0 else 1 end, u.username`,
      )
      .all(projectId) as MemberRow[]
  }

  private integrationCoverage(resolved: ResolvedMember[]): IntegrationCoverage[] {
    return listIntegrationDefinitions().map((definition) => {
      let requestedByMembers = 0
      let unsupported = false
      for (const member of resolved) {
        const capabilities = member.resolution.ok ? member.resolution.capabilities : undefined
        if (capabilities === undefined) continue
        const requestedMcp = new Set(capabilities.mcpServers ?? [])
        const requestedSkills = new Set(capabilities.skills ?? [])
        const hits = definition.relatedCapabilities.filter(
          (name) => requestedMcp.has(name) || requestedSkills.has(name),
        )
        if (hits.length === 0) continue
        requestedByMembers += 1
        if (hits.some((name) => requestedMcp.has(name) && !SUPPORTED_MCP_SERVERS.has(name))) {
          unsupported = true
        }
      }
      return {
        key: definition.key,
        requestedByMembers,
        state:
          requestedByMembers === 0
            ? 'not_requested'
            : unsupported
              ? 'requested_unsupported'
              : 'requested',
      }
    })
  }
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  async function worker(): Promise<void> {
    for (;;) {
      const index = next
      next += 1
      if (index >= items.length) return
      results[index] = await fn(items[index]!)
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker())
  await Promise.all(workers)
  return results
}
