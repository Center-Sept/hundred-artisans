import type { FastifyInstance } from 'fastify'
import type { Database } from 'better-sqlite3'
import { resolveCapabilities, type CapabilityTemplate, type MeHome } from '@hundred-artisans/shared'
import { RoleStore } from '../roles/store.js'
import type { TenantService } from '../runtime/tenant-service.js'
import { selectStarterSamples } from '../starter/catalog.js'

export interface MeHomeRouteDeps {
  db: Database
  tenants?: TenantService
}

function emptyCapabilities(): CapabilityTemplate {
  return {}
}

/**
 * 用户首页只读接口：`GET /api/me/home`。
 *
 * 返回当前用户的角色名、解析后的有效能力摘要、本人工作区状态（只读、不含
 * containerId）和按能力匹配的起步样例。任何登录用户（含管理员）都可访问；
 * 无写路径、无 CSRF、不写审计，也不把异常文案带回响应。
 */
export function registerMeHomeRoutes(app: FastifyInstance, deps: MeHomeRouteDeps): void {
  const roles = new RoleStore(deps.db)

  app.get('/api/me/home', async (request, reply) => {
    const user = request.user
    if (user === null) return reply.code(401).send({ error: 'unauthorized' })

    let roleName = ''
    let resolved: CapabilityTemplate = emptyCapabilities()
    try {
      const allRoles = roles.list()
      const role = allRoles.find((candidate) => candidate.id === user.roleId)
      if (role !== undefined) {
        roleName = role.name
        try {
          resolved = resolveCapabilities(allRoles, role.id)
        } catch {
          // 角色树损坏（例如父角色缺失/成环）时降级为空能力，不影响首页其余部分。
          resolved = emptyCapabilities()
        }
      }
    } catch {
      // 读库失败同样按空角色降级，不把错误细节返回给客户端。
      roleName = ''
      resolved = emptyCapabilities()
    }

    const capabilities: MeHome['capabilities'] = {
      skills: [...(resolved.skills ?? [])],
      mcpServers: [...(resolved.mcpServers ?? [])],
      shell: resolved.shell === true,
      webAccess: resolved.webAccess === true,
    }

    let workspace: MeHome['workspace'] = null
    if (deps.tenants !== undefined) {
      try {
        const status = deps.tenants.statusFor(user.id)
        // 只映射两个字段：containerId 等运行时内部信息绝不外泄。
        workspace = { state: status.state, lastActiveAt: status.lastActiveAt }
      } catch {
        workspace = null
      }
    }

    const body: MeHome = {
      role: { id: user.roleId, name: roleName },
      capabilities,
      workspace,
      samples: selectStarterSamples(capabilities),
    }
    return body
  })
}
