import { maskDeep } from '@hundred-artisans/shared'
import type { AuditEvent } from '../api'
import { csvField } from './csv'

export { csvField }

/**
 * Chinese labels for every audit kind the gateway records. Kept next to the
 * CSV builder so the table and the exported file always agree.
 */
export const AUDIT_KIND_LABELS: Record<string, string> = {
  'role.create': '创建角色',
  'role.update': '更新角色',
  'role.remove': '删除角色',
  'role.capabilities': '更新角色权限',
  'user.create': '创建用户',
  'user.update': '更新用户',
  'user.delete': '删除用户',
  'user.reset_password': '重置密码',
  'secret.set': '设置个人凭据',
  'secret.delete': '删除个人凭据',
  token_issued: '签发访问令牌',
  'project.create': '创建项目',
  'project.update': '更新项目',
  'project.delete': '删除项目',
  'project.member.add': '添加项目成员',
  'project.member.update': '更新项目成员角色',
  'project.member.remove': '移除项目成员',
  'project.integration.update': '更新项目集成配置',
  'tenant.start': '启动租户',
  'tenant.stop': '停止租户',
  'tenant.idle_stop': '空闲停止租户',
  'tenant.restart': '重启租户',
  'tenant.error': '租户异常',
  'audit.archive': '归档审计日志',
}

/** Chinese label for an audit kind, falling back to the raw code. */
export function auditKindLabel(kind: string): string {
  return AUDIT_KIND_LABELS[kind] ?? kind
}

/**
 * Formats a stored UTC timestamp in the viewer's local timezone, matching the
 * 时间 column of the audit table.
 */
export function formatAuditTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (value: number): string => String(value).padStart(2, '0')
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    ` ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  )
}

/** 导出水印：随 CSV 末尾追加一行，记录导出人、时间、用途与筛选条件摘要。 */
export interface AuditCsvWatermark {
  exportedBy: string
  /** ISO-8601 时间戳，写进水印行时按本地时区展示。 */
  exportedAt: string
  purpose: string
  /** 导出时的筛选条件快照（页面直接传查询对象，字段由调用方决定）。 */
  filters: object
}

/**
 * Builds the CSV document for the given audit events. Columns are
 * 时间,事件,事件代码,操作者,对象,详情; the time is local, the detail is JSON and
 * `actorLabel` resolves an actor id (or `null` for system events) to the text
 * shown in the table. When a watermark is supplied it becomes the last row,
 * making every exported file traceable to a person, time, purpose and filter
 * set. The returned text has no BOM; the download helper adds one so Excel
 * detects UTF-8.
 */
export function buildAuditCsv(
  events: readonly AuditEvent[],
  actorLabel: (actorId: number | null) => string,
  watermark?: AuditCsvWatermark,
): string {
  const header = ['时间', '事件', '事件代码', '操作者', '对象', '详情']
  const lines = [header.map(csvField).join(',')]
  for (const event of events) {
    lines.push(
      [
        csvField(formatAuditTime(event.createdAt)),
        csvField(auditKindLabel(event.kind)),
        csvField(event.kind),
        csvField(actorLabel(event.actorId)),
        csvField(event.target ?? ''),
        // 与 API/页面共用同一份脱敏规则：即使服务端返回了历史未脱敏数据，
        // 导出文件里也只会出现打码后的个人信息。
        csvField(JSON.stringify(maskDeep(event.detail))),
      ].join(','),
    )
  }
  if (watermark !== undefined) {
    lines.push(
      [
        csvField(formatAuditTime(watermark.exportedAt)),
        csvField('导出水印'),
        csvField('export.watermark'),
        csvField(watermark.exportedBy),
        csvField(watermark.purpose),
        csvField(
          JSON.stringify(
            maskDeep({
              exportedBy: watermark.exportedBy,
              exportedAt: watermark.exportedAt,
              purpose: watermark.purpose,
              filters: watermark.filters,
            }),
          ),
        ),
      ].join(','),
    )
  }
  return lines.join('\r\n')
}
