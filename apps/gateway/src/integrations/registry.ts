import {
  INTEGRATION_KEYS,
  type IntegrationConfigField,
  type IntegrationCredentialMode,
  type IntegrationKey,
} from '@hundred-artisans/shared'
import type { SecretKind } from '../secrets/crypto.js'

/**
 * 企业系统集成的固定目录。
 *
 * 这里只放非敏感信息：项目级配置字段、个人凭据类型、固定探针地址与深链
 * 规则。任何 token/secret/password 都不能成为项目配置字段；凭据只存在
 * `user_secrets`，网关这里只读元数据。
 */

export interface IntegrationCredentialKind {
  kind: SecretKind
  label: string
}

export interface IntegrationDefinition {
  key: IntegrationKey
  name: string
  category: 'dev' | 'office' | 'ops'
  description: string
  configFields: IntegrationConfigField[]
  credential: {
    mode: IntegrationCredentialMode
    kinds: IntegrationCredentialKind[]
  }
  /** 固定公网探针；内部系统用 `probeEnvVar` 由部署侧提供。 */
  probeUrl: string | null
  probeEnvVar?: string
  /** 深链只由「固定 origin + 校验后的配置片段」拼成，绝不接收完整用户 URL。 */
  deepLink: (config: Record<string, string>, env: NodeJS.ProcessEnv) => string | null
  helpText: string
  relatedCapabilities: string[]
}

const RELATIVE_PATH = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/
const OAG_PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,9}$/
const MAIL_DOMAIN = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/

function pathField(
  key: string,
  label: string,
  placeholder: string,
  help: string,
): IntegrationConfigField {
  return { key, label, required: true, placeholder, help, maxLength: 200 }
}

/** 固定 origin；运算符配置的 URL 只在同源下拼校验后的路径。 */
function fixedOrigin(envVar: string, env: NodeJS.ProcessEnv): string | null {
  const raw = env[envVar]?.trim()
  if (raw === undefined || raw === '') return null
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    return url.origin
  } catch {
    return null
  }
}

function joinPath(segments: string[]): string {
  return segments.map((segment) => encodeURIComponent(segment)).join('/')
}

export const INTEGRATION_DEFINITIONS: Record<IntegrationKey, IntegrationDefinition> = {
  gitlab: {
    key: 'gitlab',
    name: 'GitLab',
    category: 'dev',
    description: '代码托管、合并请求与代码扫描',
    configFields: [
      pathField(
        'groupPath',
        '项目组路径',
        'enterprise/hundred-artisans',
        'GitLab 群组或项目路径，例如 enterprise/xxx；只接受字母、数字、点、短横线和斜杠。',
      ),
    ],
    credential: {
      mode: 'any',
      kinds: [
        { kind: 'gitlab-pat', label: '个人访问令牌' },
        { kind: 'gitlab-ssh-key', label: 'SSH 私钥' },
      ],
    },
    probeUrl: null,
    probeEnvVar: 'HA_PROBE_GITLAB_URL',
    deepLink: (config, env) => {
      const origin = fixedOrigin('HA_GITLAB_WEB_URL', env)
      const path = config.groupPath ?? ''
      if (origin === null || !validRelativePath(path)) return null
      return `${origin}/${joinPath(path.split('/'))}`
    },
    helpText:
      '在 GitLab「Preferences → Access Tokens」创建 read_api 个人令牌，或上传只读 SSH 私钥。凭据只保存在你的个人密钥中。',
    relatedCapabilities: ['enterprise-gitlab', 'enterprise-code-scan'],
  },
  oag: {
    key: 'oag',
    name: 'OAG',
    category: 'dev',
    description: '上线工单与版本流转',
    configFields: [
      {
        key: 'projectKey',
        label: 'Jira 项目 Key',
        required: true,
        placeholder: 'ENTERPRISE',
        help: 'OAG 项目的 Key，例如 ENTERPRISE；只接受大写字母、数字和下划线。',
        maxLength: 10,
      },
    ],
    credential: {
      mode: 'any',
      kinds: [{ kind: 'oag-pat', label: 'OAG 个人访问令牌' }],
    },
    probeUrl: null,
    probeEnvVar: 'HA_PROBE_OAG_URL',
    deepLink: (config, env) => {
      const origin = fixedOrigin('HA_OAG_WEB_URL', env)
      const key = config.projectKey ?? ''
      if (origin === null || !OAG_PROJECT_KEY.test(key)) return null
      return `${origin}/browse/${encodeURIComponent(key)}`
    },
    helpText: '在 OAG「个人设置 → 访问令牌」创建令牌；网关只读取令牌是否已配置，不解密。',
    relatedCapabilities: ['enterprise-oag', 'enterprise-ticket'],
  },
  jenkins: {
    key: 'jenkins',
    name: 'Jenkins',
    category: 'dev',
    description: '持续集成与部署流水线',
    configFields: [
      pathField(
        'jobPrefix',
        '作业前缀',
        'ENTERPRISE',
        'Jenkins 作业名或目录前缀，例如 ENTERPRISE；只接受字母、数字、点、短横线和斜杠。',
      ),
    ],
    credential: { mode: 'none', kinds: [] },
    probeUrl: null,
    probeEnvVar: 'HA_PROBE_JENKINS_URL',
    deepLink: (config, env) => {
      const origin = fixedOrigin('HA_JENKINS_WEB_URL', env)
      const prefix = config.jobPrefix ?? ''
      if (origin === null || !validRelativePath(prefix)) return null
      return `${origin}/job/${joinPath(prefix.split('/'))}/`
    },
    helpText: 'Jenkins 由部署侧接入；本批次不保存 Jenkins 个人凭据，只登记项目可见的作业前缀。',
    relatedCapabilities: ['enterprise-ops'],
  },
  mail: {
    key: 'mail',
    name: '企业邮箱',
    category: 'office',
    description: '发信、收信与上线合并邮件',
    configFields: [
      {
        key: 'domain',
        label: '邮箱域名',
        required: true,
        placeholder: 'mail.example.com',
        help: '项目成员使用的邮箱域名，例如 mail.example.com；只接受小写域名，不含协议与路径。',
        maxLength: 100,
      },
    ],
    credential: {
      mode: 'any',
      kinds: [{ kind: 'mail-authcode', label: '邮箱授权码' }],
    },
    probeUrl: null,
    probeEnvVar: 'HA_PROBE_MAIL_URL',
    deepLink: (_config, env) => fixedOrigin('HA_MAIL_WEB_URL', env),
    helpText: '在企业网页邮箱设置中生成授权码，填入「我的密钥 → 邮箱授权码」。网关不保存邮箱密码。',
    relatedCapabilities: ['enterprise-launch-merge'],
  },
  'tencent-meeting': {
    key: 'tencent-meeting',
    name: '腾讯会议',
    category: 'office',
    description: '会议预约、纪要与录制查询',
    configFields: [],
    credential: {
      mode: 'any',
      kinds: [{ kind: 'tencent-meeting-token', label: '腾讯会议 Token' }],
    },
    probeUrl: 'https://meeting.tencent.com/',
    deepLink: () => 'https://meeting.tencent.com/',
    helpText: '腾讯会议 Token 在「我的密钥 → 腾讯会议 Token」单独配置；工作区通过环境变量读取。',
    relatedCapabilities: ['tencent-meeting-mcp'],
  },
  'tencent-docs': {
    key: 'tencent-docs',
    name: '腾讯文档',
    category: 'office',
    description: '在线文档、表格与知识沉淀',
    configFields: [],
    credential: { mode: 'tenant_oauth', kinds: [] },
    probeUrl: 'https://docs.qq.com/',
    deepLink: () => 'https://docs.qq.com/',
    helpText: '腾讯文档在工作区内扫码授权，网关不接触 OAuth 凭据，因此这里不判断个人授权状态。',
    relatedCapabilities: ['tencent-docs'],
  },
  'enterprise-ops': {
    key: 'enterprise-ops',
    name: 'enterprise-ops',
    category: 'ops',
    description: '发版、日志与开发测试环境运维',
    configFields: [],
    credential: {
      mode: 'any',
      kinds: [{ kind: 'deploy-env', label: '部署环境变量文件' }],
    },
    probeUrl: null,
    deepLink: () => null,
    helpText: '在「我的密钥 → 部署环境变量」填写 enterprise-ops 所需变量；网关只读元数据。',
    relatedCapabilities: ['enterprise-ops'],
  },
}

export function getIntegrationDefinition(key: string): IntegrationDefinition | undefined {
  // 只认自己的七个 key：`toString`/`constructor`/`__proto__` 等原型成员不是集成。
  if (!Object.prototype.hasOwnProperty.call(INTEGRATION_DEFINITIONS, key)) return undefined
  return (INTEGRATION_DEFINITIONS as Record<string, IntegrationDefinition>)[key]
}

/** 供 UI 使用的固定顺序，与共享常量保持一致。 */
export function listIntegrationDefinitions(): IntegrationDefinition[] {
  return INTEGRATION_KEYS.map((key) => INTEGRATION_DEFINITIONS[key])
}

export function probeUrlFor(
  definition: IntegrationDefinition,
  env: NodeJS.ProcessEnv,
): string | null {
  if (definition.probeEnvVar !== undefined) {
    const raw = env[definition.probeEnvVar]?.trim()
    if (raw === undefined || raw === '') return null
    try {
      const url = new URL(raw)
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
      return url.toString()
    } catch {
      return null
    }
  }
  return definition.probeUrl
}

export type NormalizeConfigResult =
  | { ok: true; config: Record<string, string>; missing: string[] }
  | { ok: false; error: 'invalid_config' }

/**
 * 只接受 registry 声明的字段：非字符串、未知字段、超长、控制字符一律拒绝。
 * 缺必填不算解析错误，由调用方根据 enabled 决定是否 `config_incomplete`。
 */
export function normalizeIntegrationConfig(
  definition: IntegrationDefinition,
  raw: unknown,
): NormalizeConfigResult {
  if (raw === undefined || raw === null) raw = {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'invalid_config' }
  }
  const input = raw as Record<string, unknown>
  const allowed = new Map(definition.configFields.map((field) => [field.key, field]))
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) return { ok: false, error: 'invalid_config' }
    if (/token|secret|password/i.test(key)) return { ok: false, error: 'invalid_config' }
  }

  const config: Record<string, string> = {}
  const missing: string[] = []
  for (const field of definition.configFields) {
    const value = input[field.key]
    if (value === undefined || value === null) {
      config[field.key] = ''
      if (field.required) missing.push(field.key)
      continue
    }
    if (typeof value !== 'string') return { ok: false, error: 'invalid_config' }
    const trimmed = value.trim()
    if (trimmed.length > field.maxLength) return { ok: false, error: 'invalid_config' }
    if (/[\u0000-\u001f\u007f]/.test(trimmed)) return { ok: false, error: 'invalid_config' }
    config[field.key] = trimmed
    if (field.required && trimmed === '') missing.push(field.key)
  }
  return { ok: true, config, missing }
}

/** 配置值是否符合该字段的业务格式；用于启用时的完整性校验。 */
export function configValueValid(fieldKey: string, value: string): boolean {
  if (fieldKey === 'groupPath') return validRelativePath(value)
  if (fieldKey === 'jobPrefix') return validRelativePath(value)
  if (fieldKey === 'projectKey') return OAG_PROJECT_KEY.test(value)
  if (fieldKey === 'domain') return MAIL_DOMAIN.test(value)
  return true
}

/** GitLab 项目组与 Jenkins 作业前缀都只接受不含 `.`/`..` 段的相对路径。 */
function validRelativePath(value: string): boolean {
  if (!RELATIVE_PATH.test(value)) return false
  return value.split('/').every((segment) => segment !== '.' && segment !== '..')
}

/** 深链只在配置通过业务格式校验后拼装；否则返回 null。 */
export function deepLinkFor(
  definition: IntegrationDefinition,
  config: Record<string, string>,
  env: NodeJS.ProcessEnv,
): string | null {
  for (const field of definition.configFields) {
    const value = config[field.key] ?? ''
    if (!configValueValid(field.key, value)) return null
  }
  return definition.deepLink(config, env)
}
