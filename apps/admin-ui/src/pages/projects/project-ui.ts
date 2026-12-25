import type {
  IntegrationCredentialState,
  ProbeState,
  ProjectAccessRole,
  ProjectIntegrationView,
  ProjectRole,
  SupplyState,
} from '@hundred-artisans/shared'

export type TagType = 'success' | 'warning' | 'danger' | 'info' | 'primary'

export function accessRoleLabel(role: ProjectAccessRole): string {
  if (role === 'admin') return '管理员'
  if (role === 'owner') return '项目负责人'
  return '项目成员'
}

export function accessRoleTag(role: ProjectAccessRole): TagType {
  if (role === 'admin') return 'danger'
  if (role === 'owner') return 'primary'
  return 'info'
}

export function projectRoleLabel(role: ProjectRole): string {
  return role === 'owner' ? '负责人' : '成员'
}

export function projectRoleTag(role: ProjectRole): TagType {
  return role === 'owner' ? 'primary' : 'info'
}

export function configStateLabel(view: ProjectIntegrationView): string {
  if (!view.enabled) return '未启用'
  if (view.missingConfig.length > 0) return '待补项目配置'
  return '配置就绪'
}

export function configStateTag(view: ProjectIntegrationView): TagType {
  if (!view.enabled) return 'info'
  if (view.missingConfig.length > 0) return 'warning'
  return 'success'
}

export function credentialStateLabel(state: IntegrationCredentialState): string {
  switch (state) {
    case 'configured':
      return '我的凭据已配置'
    case 'missing':
      return '我的凭据未配置'
    case 'tenant_oauth':
      return '工作区授权，网关未知'
    default:
      return '无需个人凭据'
  }
}

export function credentialStateTag(state: IntegrationCredentialState): TagType {
  if (state === 'configured') return 'success'
  if (state === 'missing') return 'warning'
  return 'info'
}

export function probeStateLabel(state: ProbeState): string {
  switch (state) {
    case 'ok':
      return '端点可达'
    case 'http_error':
      return 'HTTP 异常'
    case 'timeout':
      return '端点超时'
    case 'unreachable':
      return '端点不可达'
    case 'circuit_open':
      return '熔断冷却中'
    default:
      return '端点未检测'
  }
}

export function probeStateTag(state: ProbeState): TagType {
  if (state === 'ok') return 'success'
  if (state === 'not_checked') return 'info'
  if (state === 'timeout' || state === 'circuit_open') return 'warning'
  return 'danger'
}

export function supplyStateLabel(state: SupplyState): string {
  switch (state) {
    case 'supplied':
      return '已供给'
    case 'stale':
      return '待更新'
    case 'not_running':
      return '未运行'
    default:
      return '未知'
  }
}

export function supplyStateTag(state: SupplyState): TagType {
  if (state === 'supplied') return 'success'
  if (state === 'stale') return 'warning'
  if (state === 'not_running') return 'info'
  return 'danger'
}

export function formatDateTime(value: string | null): string {
  if (value === null || value === '') return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date)
}
