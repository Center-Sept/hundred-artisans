/**
 * 对外 Webhook 的事件目录与展示类型。
 *
 * 订阅只保存事件种类、目标 URL 与项目过滤；签名密钥加密后落库，
 * 明文只在创建/轮换响应里出现一次。投递状态只保留可排障的元数据，
 * 不保存接收方响应正文。
 */
export const WEBHOOK_EVENT_KINDS = [
  'project.created',
  'project.updated',
  'project.deleted',
  'project.member.added',
  'project.member.updated',
  'project.member.removed',
  'project.integration.updated',
  'api_key.created',
  'api_key.revoked',
  'webhook.test',
] as const

export type WebhookEventKind = (typeof WEBHOOK_EVENT_KINDS)[number]

export const WEBHOOK_EVENT_LABELS: Record<WebhookEventKind, string> = {
  'project.created': '项目已创建',
  'project.updated': '项目已更新',
  'project.deleted': '项目已删除',
  'project.member.added': '项目成员已加入',
  'project.member.updated': '项目成员角色已变更',
  'project.member.removed': '项目成员已移除',
  'project.integration.updated': '项目集成配置已更新',
  'api_key.created': 'API 密钥已创建',
  'api_key.revoked': 'API 密钥已撤销',
  'webhook.test': 'Webhook 测试事件',
}

export function isWebhookEventKind(value: unknown): value is WebhookEventKind {
  return typeof value === 'string' && (WEBHOOK_EVENT_KINDS as readonly string[]).includes(value)
}

export type WebhookDeliveryStatus = 'pending' | 'delivering' | 'success' | 'dead'

/** 订阅元数据；永远不含签名密钥。 */
export interface WebhookSubscription {
  id: number
  name: string
  url: string
  /** 空数组合法，但创建时至少要求一个事件；`webhook.test` 仅用于手动测试。 */
  events: WebhookEventKind[]
  /** null = 全局订阅（接收所有项目的事件）；非空 = 只看该项目。 */
  projectId: number | null
  projectName: string | null
  enabled: boolean
  createdBy: number | null
  createdByUsername: string | null
  createdAt: string
  updatedAt: string
  disabledReason: string | null
  /** 最近一次投递的创建时间；没有投递时为 null。 */
  lastDeliveryAt: string | null
  /** 最近一次成功投递时间；没有成功过为 null。 */
  lastSuccessAt: string | null
}

/** 创建/轮换响应：`secret` 是完整签名密钥，只在这里返回一次。 */
export interface WebhookSubscriptionCreated {
  subscription: WebhookSubscription
  secret: string
}

export interface WebhookDeliverySummary {
  id: number
  subscriptionId: number
  eventId: string
  eventKind: WebhookEventKind
  status: WebhookDeliveryStatus
  attempts: number
  responseStatus: number | null
  lastError: string | null
  createdAt: string
  updatedAt: string
  nextAttemptAt: string
  deliveredAt: string | null
}
