import type { IntegrationKey, ProjectIntegrationView } from '@hundred-artisans/shared'
import type { AuditLog } from '../audit.js'
import type { WebhookPublisher } from '../webhooks/service.js'
import type { IntegrationStatusService } from './status.js'

/**
 * 项目集成更新的共享实现：管理台路由与 Open API 路由都走这里，
 * 避免两套入口在校验、审计字段或快照口径上分叉。
 *
 * 只处理非敏感配置；凭据值永远不经过本函数。`viaApiKey` 只记 key 的
 * id 与前缀，不记任何秘密。
 */
export interface ProjectIntegrationUpdateInput {
  projectId: number
  systemKey: IntegrationKey
  body: unknown
  actorId: number
  canSeeTeam: boolean
  viaApiKey?: { id: number; prefix: string }
  /** 事件通知里的操作者展示信息；Open API 用 key 名代替用户名。 */
  actor?: { id: number; username: string }
}

export type ProjectIntegrationUpdateResult =
  | { ok: true; integration: ProjectIntegrationView }
  | { ok: false; error: 'invalid_request' | 'invalid_config' | 'config_incomplete' }

export interface ProjectIntegrationUpdateDeps {
  status: IntegrationStatusService
  audit: AuditLog
  /** 事件通知；测试或未启用 Webhook 时可省略。 */
  webhooks?: WebhookPublisher
}

export function applyProjectIntegrationUpdate(
  deps: ProjectIntegrationUpdateDeps,
  input: ProjectIntegrationUpdateInput,
): ProjectIntegrationUpdateResult {
  const body = input.body as { enabled?: unknown; config?: unknown } | undefined
  if (typeof body?.enabled !== 'boolean') return { ok: false, error: 'invalid_request' }

  const viewer = { userId: input.actorId, canSeeTeam: input.canSeeTeam }
  const before = deps.status.getFor(input.projectId, input.systemKey, viewer)
  const result = deps.status.update({
    projectId: input.projectId,
    key: input.systemKey,
    enabled: body.enabled,
    config: body.config,
    updatedBy: input.actorId,
  })
  if (!result.ok) return result

  deps.audit.record({
    kind: 'project.integration.update',
    actorId: input.actorId,
    detail: {
      projectId: input.projectId,
      systemKey: input.systemKey,
      enabled: result.enabled,
      changedKeys: result.changedKeys,
      ...(input.viaApiKey === undefined
        ? {}
        : {
            via: 'api_key',
            // `keyId`/`keyPrefix` 不含敏感词，能通过审计脱敏保留下来；
            // 不要改成 `apiKeyId`——那会命中凭据键规则被整条丢弃。
            keyId: input.viaApiKey.id,
            keyPrefix: input.viaApiKey.prefix,
          }),
    },
    // 配置值可能含团队凭据引用，快照只留开关；字段级变化由 changedKeys 表达。
    ...(before === null ? {} : { before: { enabled: before.enabled } }),
    after: { enabled: result.enabled },
  })

  deps.webhooks?.publish({
    kind: 'project.integration.updated',
    projectId: input.projectId,
    ...(input.actor === undefined ? {} : { actor: input.actor }),
    data: {
      projectId: input.projectId,
      systemKey: input.systemKey,
      enabled: result.enabled,
      changedKeys: result.changedKeys,
      ...(input.viaApiKey === undefined ? {} : { via: 'api_key', keyPrefix: input.viaApiKey.prefix }),
    },
  })

  const integration = deps.status.getFor(input.projectId, input.systemKey, viewer)
  if (integration === null) return { ok: false, error: 'invalid_request' }
  return { ok: true, integration }
}
