import type {
  IntegrationCredentialKind,
  IntegrationCredentialState,
  IntegrationKey,
  ProbeResult,
  ProjectIntegrationView,
  TeamCredentialCoverage,
} from '@hundred-artisans/shared'
import type { SecretKind } from '../secrets/crypto.js'
import type { SecretsStore } from '../secrets/store.js'
import type { ProjectStore } from '../projects/store.js'
import {
  configValueValid,
  deepLinkFor,
  getIntegrationDefinition,
  listIntegrationDefinitions,
  normalizeIntegrationConfig,
  type IntegrationDefinition,
} from './registry.js'
import type { ProbeService } from './probe.js'

export interface IntegrationStatusViewer {
  userId: number
  /** owner/admin 才可见团队凭据覆盖人数。 */
  canSeeTeam: boolean
}

export interface IntegrationUpdateInput {
  projectId: number
  key: IntegrationKey
  enabled: boolean
  config: unknown
  updatedBy: number
}

export type IntegrationUpdateResult =
  | {
      ok: true
      enabled: boolean
      changedKeys: string[]
      configComplete: boolean
    }
  | { ok: false; error: 'invalid_config' | 'config_incomplete' }

export interface IntegrationStatusServiceOptions {
  store: ProjectStore
  secrets: SecretsStore
  probe: ProbeService
  env?: NodeJS.ProcessEnv
}

function parseConfig(json: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(json)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const config: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') config[key] = value
    }
    return config
  } catch {
    return {}
  }
}

/**
 * 组装项目集成的四层状态：项目配置、当前查看者个人凭据、团队聚合覆盖、
 * 缓存中的端点探测。它不判断「健康」，也不解密任何凭据。
 */
export class IntegrationStatusService {
  private readonly store: ProjectStore
  private readonly secrets: SecretsStore
  private readonly probeService: ProbeService
  private readonly env: NodeJS.ProcessEnv

  constructor(options: IntegrationStatusServiceOptions) {
    this.store = options.store
    this.secrets = options.secrets
    this.probeService = options.probe
    this.env = options.env ?? process.env
  }

  listFor(projectId: number, viewer: IntegrationStatusViewer): ProjectIntegrationView[] {
    const rows = new Map(
      this.store.listIntegrationRows(projectId).map((row) => [row.system_key, row]),
    )
    return listIntegrationDefinitions().map((definition) =>
      this.buildView(projectId, definition, rows.get(definition.key), viewer),
    )
  }

  getFor(
    projectId: number,
    key: string,
    viewer: IntegrationStatusViewer,
  ): ProjectIntegrationView | null {
    const definition = getIntegrationDefinition(key)
    if (definition === undefined) return null
    return this.buildView(projectId, definition, this.store.getIntegrationRow(projectId, key), viewer)
  }

  update(input: IntegrationUpdateInput): IntegrationUpdateResult {
    const definition = getIntegrationDefinition(input.key)
    if (definition === undefined) return { ok: false, error: 'invalid_config' }
    const previous = this.store.getIntegrationRow(input.projectId, input.key)
    const previousConfig = previous === undefined ? {} : parseConfig(previous.config_json)
    // A PUT that omits `config` (for example, only toggling `enabled`) must not
    // erase the stored draft; an explicit `{}` still means "clear".
    const normalized = normalizeIntegrationConfig(
      definition,
      input.config === undefined ? previousConfig : input.config,
    )
    if (!normalized.ok) return normalized

    for (const field of definition.configFields) {
      const value = normalized.config[field.key] ?? ''
      if (value !== '' && !configValueValid(field.key, value)) {
        return { ok: false, error: 'invalid_config' }
      }
    }
    if (input.enabled && normalized.missing.length > 0) {
      return { ok: false, error: 'config_incomplete' }
    }

    const changedKeys: string[] = []
    for (const field of definition.configFields) {
      if ((previousConfig[field.key] ?? '') !== normalized.config[field.key]) {
        changedKeys.push(field.key)
      }
    }
    const changedEnabled = (previous?.enabled === 1) !== input.enabled
    if (changedEnabled) changedKeys.unshift('enabled')

    this.store.upsertIntegration({
      projectId: input.projectId,
      systemKey: input.key,
      enabled: input.enabled,
      configJson: JSON.stringify(normalized.config),
      updatedBy: input.updatedBy,
    })

    return {
      ok: true,
      enabled: input.enabled,
      changedKeys,
      configComplete: normalized.missing.length === 0,
    }
  }

  async probe(key: IntegrationKey): Promise<ProbeResult> {
    return this.probeService.probe(key)
  }

  private buildView(
    projectId: number,
    definition: IntegrationDefinition,
    row: { enabled: number; config_json: string; updated_by: number | null; updated_at: string } | undefined,
    viewer: IntegrationStatusViewer,
  ): ProjectIntegrationView {
    const enabled = row?.enabled === 1
    const config = row === undefined ? {} : parseConfig(row.config_json)
    const missingConfig = definition.configFields
      .filter((field) => field.required)
      .filter((field) => {
        const value = config[field.key] ?? ''
        return value === '' || !configValueValid(field.key, value)
      })
      .map((field) => field.key)

    return {
      key: definition.key,
      name: definition.name,
      category: definition.category,
      description: definition.description,
      enabled,
      config,
      missingConfig,
      configFields: definition.configFields,
      credential: this.credentialView(definition, viewer.userId),
      teamCredential:
        viewer.canSeeTeam && definition.credential.mode !== 'none' && definition.credential.mode !== 'tenant_oauth'
          ? this.teamCoverage(projectId, definition)
          : null,
      probe: this.probeService.getCached(definition.key),
      deepLink: deepLinkFor(definition, config, this.env),
      helpText: definition.helpText,
      relatedCapabilities: definition.relatedCapabilities,
      updatedAt: row?.updated_at ?? null,
      updatedBy: row?.updated_by ?? null,
    }
  }

  private credentialView(
    definition: IntegrationDefinition,
    userId: number,
  ): ProjectIntegrationView['credential'] {
    const mode = definition.credential.mode
    if (mode === 'none') {
      return { mode, state: 'not_applicable', kinds: [] }
    }
    if (mode === 'tenant_oauth') {
      return { mode, state: 'tenant_oauth', kinds: [] }
    }

    const stored = new Map(this.secrets.list(userId).map((meta) => [meta.kind, meta.updatedAt]))
    const kinds: IntegrationCredentialKind[] = definition.credential.kinds.map((entry) => ({
      kind: entry.kind,
      label: entry.label,
      configured: stored.has(entry.kind),
      updatedAt: stored.get(entry.kind) ?? null,
    }))
    const configuredCount = kinds.filter((entry) => entry.configured).length
    const configured =
      mode === 'all'
        ? kinds.length > 0 && configuredCount === kinds.length
        : configuredCount > 0

    return {
      mode,
      state: (configured ? 'configured' : 'missing') satisfies IntegrationCredentialState,
      kinds,
    }
  }

  private teamCoverage(
    projectId: number,
    definition: IntegrationDefinition,
  ): TeamCredentialCoverage {
    const memberIds = this.store
      .listMembers(projectId)
      .filter((member) => member.status === 'active')
      .map((member) => member.userId)
    return this.coverageForUsers(memberIds, definition.credential.kinds, definition.credential.mode)
  }

  private coverageForUsers(
    userIds: number[],
    kinds: Array<{ kind: SecretKind }>,
    mode: IntegrationDefinition['credential']['mode'],
  ): TeamCredentialCoverage {
    let configuredMembers = 0
    for (const userId of userIds) {
      const stored = new Set(this.secrets.list(userId).map((meta) => meta.kind))
      const configuredCount = kinds.filter((entry) => stored.has(entry.kind)).length
      const configured =
        mode === 'all'
          ? kinds.length > 0 && configuredCount === kinds.length
          : configuredCount > 0
      if (configured) configuredMembers += 1
    }
    return { configuredMembers, activeMembers: userIds.length }
  }
}
