<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import {
  ElAlert,
  ElButton,
  ElCheckbox,
  ElDialog,
  ElInput,
  ElMessage,
  ElMessageBox,
  ElOption,
  ElSelect,
  ElSwitch,
  ElTable,
  ElTableColumn,
  ElTag,
} from 'element-plus'
import {
  OIDC_TOKEN_AUTH_METHODS,
  OIDC_TOKEN_AUTH_METHOD_LABELS,
  type IdentityProviderCreateInput,
  type IdentityProviderSummary,
  type IdentityProviderType,
  type IdentityProviderUpdateInput,
  type LdapIdentityProviderCreateInput,
  type LdapIdentityProviderSummary,
  type LdapIdentityProviderUpdateInput,
  type OidcIdentityProviderCreateInput,
  type OidcIdentityProviderUpdateInput,
  type OidcTokenAuthMethod,
  type RoleWithCapabilities,
} from '@hundred-artisans/shared'
import { api, ApiError } from '../api'

/**
 * 身份源（OIDC + LDAP/AD，仅管理员）。
 *
 * secret 只写不回显：OIDC client secret / LDAP 绑定密码在新建时必须填写，
 * 编辑时不出现，轮换走单独的入口。列表、审计与错误响应永远不含 secret。
 * 类型创建后不可修改；自动建号只能分配非管理员角色；已绑定用户的身份源
 * 不能删除，只能停用。
 */
const providers = ref<IdentityProviderSummary[]>([])
const roles = ref<RoleWithCapabilities[]>([])
const loading = ref(true)
const errorMessage = ref('')

const dialogOpen = ref(false)
const editing = ref<IdentityProviderSummary | null>(null)
const saving = ref(false)
const formError = ref('')

// 新建时可选类型；编辑时取当前行的类型（类型不可变，只读展示）。
const formType = ref<IdentityProviderType>('oidc')

const form = reactive<{
  slug: string
  name: string
  // OIDC
  issuer: string
  clientId: string
  clientSecret: string
  tokenAuthMethod: OidcTokenAuthMethod
  scopesText: string
  // LDAP / AD
  url: string
  baseDn: string
  bindDn: string
  bindSecret: string
  userFilter: string
  attrUsername: string
  attrEmail: string
  attrDisplayName: string
  caPemText: string
  clearCa: boolean
  // 共通
  autoProvision: boolean
  defaultRoleId: number | null
}>({
  slug: '',
  name: '',
  issuer: '',
  clientId: '',
  clientSecret: '',
  tokenAuthMethod: 'client_secret_post',
  scopesText: 'openid profile email',
  url: '',
  baseDn: '',
  bindDn: '',
  bindSecret: '',
  userFilter: '(uid={username})',
  attrUsername: 'uid',
  attrEmail: 'mail',
  attrDisplayName: 'displayName',
  caPemText: '',
  clearCa: false,
  autoProvision: false,
  defaultRoleId: null,
})

const rotateOpen = ref(false)
const rotateFor = ref<IdentityProviderSummary | null>(null)
const rotateSecret = ref('')
const rotating = ref(false)
const rotateError = ref('')
const rotateIsLdap = computed(() => rotateFor.value?.type === 'ldap')

const testingId = ref<number | null>(null)

const enabledCount = computed(() => providers.value.filter((item) => item.enabled).length)

/** 自动建号只能分配非管理员角色；`kind !== 'admin'` 与网关校验一致。 */
const assignableRoles = computed(() => roles.value.filter((role) => role.kind !== 'admin'))

function typeLabel(type: IdentityProviderType): string {
  return type === 'ldap' ? 'LDAP / AD' : 'OIDC'
}

function statusOf(item: IdentityProviderSummary): { label: string; type: 'success' | 'info' } {
  return item.enabled ? { label: '启用中', type: 'success' } : { label: '已停用', type: 'info' }
}

function autoProvisionText(item: IdentityProviderSummary): string {
  if (!item.autoProvision) return '不自动建号'
  return item.defaultRoleName === null ? '自动建号' : `自动建号 → ${item.defaultRoleName}`
}

/** 配置地址：OIDC 是 Issuer，LDAP 是目录 URL。 */
function configAddress(item: IdentityProviderSummary): string {
  return item.type === 'oidc' ? item.issuer : item.url
}

/** 配置地址的副标题：只有 LDAP 显示 Base DN。 */
function configSub(item: IdentityProviderSummary): string | null {
  return item.type === 'ldap' ? item.baseDn : null
}

/** 定位/过滤：OIDC 是 Client ID，LDAP 是用户过滤模板。 */
function identityKey(item: IdentityProviderSummary): string {
  return item.type === 'oidc' ? item.clientId : item.userFilter
}

/** 认证方式：OIDC 是令牌认证方式，LDAP 是服务账号绑定还是匿名。 */
function authText(item: IdentityProviderSummary): string {
  if (item.type === 'oidc') return OIDC_TOKEN_AUTH_METHOD_LABELS[item.tokenAuthMethod]
  return item.bindDn === null ? '匿名绑定' : '服务账号绑定'
}

/** 匿名目录没有可轮换的绑定密码。 */
function canRotate(item: IdentityProviderSummary): boolean {
  return item.type === 'oidc' || item.bindDn !== null
}

function rotateLabel(item: IdentityProviderSummary): string {
  return item.type === 'ldap' ? '轮换绑定密码' : '轮换密钥'
}

function saveErrorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'invalid_slug') return 'slug 只能是小写字母、数字和连字符（1–32 位，字母/数字开头）'
    if (error.code === 'invalid_name') return '名称需为 1–64 个字符'
    if (error.code === 'invalid_type') return '不支持的身份源类型'
    if (error.code === 'invalid_issuer') return 'Issuer 必须是 http(s) 地址，且不能带用户信息'
    if (error.code === 'invalid_client_id') return '请填写 Client ID'
    if (error.code === 'invalid_client_secret') return '请填写 Client Secret'
    if (error.code === 'invalid_token_auth_method') return '不支持的令牌认证方式'
    if (error.code === 'invalid_scopes') return 'Scope 只能包含字母、数字和 ._:-，用空格分隔'
    if (error.code === 'invalid_ldap_url') return '目录地址必须是 ldap:// 或 ldaps://，且不能带路径或参数'
    if (error.code === 'ldap_plaintext_forbidden') return '服务端未允许明文 ldap://，请改用 ldaps://'
    if (error.code === 'invalid_ldap_base_dn') return 'Base DN 格式不正确'
    if (error.code === 'invalid_ldap_bind_dn') return '服务账号 DN 格式不正确'
    if (error.code === 'invalid_ldap_bind_secret') return '请填写绑定密码（修改服务账号 DN 时必须提供新密码）'
    if (error.code === 'invalid_ldap_user_filter') {
      return '用户过滤器必须包含 {username} 占位符，且只支持 (=)、(=*)、(!…)、(&…)、(|…) 形式'
    }
    if (error.code === 'invalid_ldap_attr') return '属性名只能包含字母、数字、点和连字符（字母开头）'
    if (error.code === 'invalid_ldap_ca') return 'CA 证书不是有效的 PEM 证书'
    if (error.code === 'invalid_role') return '自动建号必须选择一个已存在的非管理员角色'
    if (error.code === 'invalid_request') return '没有需要保存的修改'
    if (error.code === 'slug_taken') return 'slug 已被占用，请换一个'
    if (error.code === 'secrets_key_missing') return '服务端未配置密钥主密钥，暂不能保存身份源'
  }
  return '保存失败，请稍后重试'
}

async function load(): Promise<void> {
  loading.value = true
  errorMessage.value = ''
  try {
    const [providerResult, roleResult] = await Promise.all([
      api.listIdentityProviders(),
      api.listRoles(),
    ])
    providers.value = providerResult.providers
    roles.value = roleResult.roles
  } catch {
    errorMessage.value = '加载身份源失败，请稍后重试'
  } finally {
    loading.value = false
  }
}

function resetForm(): void {
  formType.value = 'oidc'
  form.slug = ''
  form.name = ''
  form.issuer = ''
  form.clientId = ''
  form.clientSecret = ''
  form.tokenAuthMethod = 'client_secret_post'
  form.scopesText = 'openid profile email'
  form.url = ''
  form.baseDn = ''
  form.bindDn = ''
  form.bindSecret = ''
  form.userFilter = '(uid={username})'
  form.attrUsername = 'uid'
  form.attrEmail = 'mail'
  form.attrDisplayName = 'displayName'
  form.caPemText = ''
  form.clearCa = false
  form.autoProvision = false
  form.defaultRoleId = null
  formError.value = ''
}

function openCreate(): void {
  editing.value = null
  resetForm()
  dialogOpen.value = true
}

function openEdit(item: IdentityProviderSummary): void {
  editing.value = item
  formType.value = item.type
  form.slug = item.slug
  form.name = item.name
  form.autoProvision = item.autoProvision
  form.defaultRoleId = item.defaultRoleId
  if (item.type === 'oidc') {
    form.issuer = item.issuer
    form.clientId = item.clientId
    form.clientSecret = ''
    form.tokenAuthMethod = item.tokenAuthMethod
    form.scopesText = item.scopes.join(' ')
  } else {
    form.url = item.url
    form.baseDn = item.baseDn
    form.bindDn = item.bindDn ?? ''
    form.bindSecret = ''
    form.userFilter = item.userFilter
    form.attrUsername = item.attrUsername
    form.attrEmail = item.attrEmail ?? ''
    form.attrDisplayName = item.attrDisplayName ?? ''
    form.caPemText = ''
    form.clearCa = false
  }
  formError.value = ''
  dialogOpen.value = true
}

function scopesList(): string[] {
  return form.scopesText.split(/\s+/).filter((scope) => scope !== '')
}

function optionalText(value: string): string | null {
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

/** OIDC 创建载荷与改造前逐字节一致（不带 `type` 键），既有调用方与测试不受影响。 */
function buildOidcCreate(slug: string, name: string, roleId: number | null): OidcIdentityProviderCreateInput | string {
  const issuer = form.issuer.trim()
  const clientId = form.clientId.trim()
  if (issuer === '' || !/^https?:\/\//.test(issuer)) return 'Issuer 必须是 http(s) 地址'
  if (clientId === '') return '请填写 Client ID'
  if (form.clientSecret === '') return '请填写 Client Secret'
  return {
    slug,
    name,
    issuer,
    clientId,
    clientSecret: form.clientSecret,
    tokenAuthMethod: form.tokenAuthMethod,
    scopes: scopesList(),
    autoProvision: form.autoProvision,
    defaultRoleId: roleId,
  }
}

/** 只提交真正变化的字段，审计里的 changed 列表才有意义。 */
function buildOidcPatch(
  current: Extract<IdentityProviderSummary, { type: 'oidc' }>,
  name: string,
  roleId: number | null,
): OidcIdentityProviderUpdateInput | string {
  const patch: OidcIdentityProviderUpdateInput = {}
  if (name !== current.name) patch.name = name
  const issuer = form.issuer.trim()
  if (issuer === '' || !/^https?:\/\//.test(issuer)) return 'Issuer 必须是 http(s) 地址'
  if (issuer !== current.issuer) patch.issuer = issuer
  const clientId = form.clientId.trim()
  if (clientId === '') return '请填写 Client ID'
  if (clientId !== current.clientId) patch.clientId = clientId
  if (form.tokenAuthMethod !== current.tokenAuthMethod) patch.tokenAuthMethod = form.tokenAuthMethod
  const scopes = scopesList()
  if (scopes.join(' ') !== current.scopes.join(' ')) patch.scopes = scopes
  if (form.autoProvision !== current.autoProvision) patch.autoProvision = form.autoProvision
  if (roleId !== current.defaultRoleId) patch.defaultRoleId = roleId
  return patch
}

function buildLdapCreate(
  slug: string,
  name: string,
  roleId: number | null,
): LdapIdentityProviderCreateInput | string {
  const url = form.url.trim()
  if (!/^ldaps?:\/\//i.test(url)) return '目录地址必须以 ldap:// 或 ldaps:// 开头'
  const baseDn = form.baseDn.trim()
  if (baseDn === '') return '请填写 Base DN'
  const bindDn = form.bindDn.trim()
  if (bindDn !== '' && form.bindSecret === '') return '填写服务账号 DN 时必须同时填写绑定密码'
  if (bindDn === '' && form.bindSecret !== '') return '未填写服务账号 DN 时不能设置绑定密码'
  const userFilter = form.userFilter.trim()
  if (!userFilter.includes('{username}')) return '用户过滤器必须包含 {username} 占位符'
  const attrUsername = form.attrUsername.trim()
  if (attrUsername === '') return '请填写用户名属性'
  return {
    type: 'ldap',
    slug,
    name,
    url,
    baseDn,
    bindDn: bindDn === '' ? null : bindDn,
    bindSecret: bindDn === '' ? null : form.bindSecret,
    userFilter,
    attrUsername,
    attrEmail: optionalText(form.attrEmail),
    attrDisplayName: optionalText(form.attrDisplayName),
    caPem: optionalText(form.caPemText),
    autoProvision: form.autoProvision,
    defaultRoleId: roleId,
  }
}

function buildLdapPatch(
  current: LdapIdentityProviderSummary,
  name: string,
  roleId: number | null,
): LdapIdentityProviderUpdateInput | string {
  const patch: LdapIdentityProviderUpdateInput = {}
  if (name !== current.name) patch.name = name

  const url = form.url.trim()
  if (!/^ldaps?:\/\//i.test(url)) return '目录地址必须以 ldap:// 或 ldaps:// 开头'
  if (url !== current.url) patch.url = url

  const baseDn = form.baseDn.trim()
  if (baseDn === '') return '请填写 Base DN'
  if (baseDn !== current.baseDn) patch.baseDn = baseDn

  const bindDn = form.bindDn.trim()
  const nextBindDn = bindDn === '' ? null : bindDn
  if (nextBindDn !== current.bindDn) {
    if (nextBindDn !== null && form.bindSecret === '') {
      return '修改服务账号 DN 时必须同时填写新的绑定密码'
    }
    if (nextBindDn === null && form.bindSecret !== '') {
      return '清空服务账号 DN 时不能设置绑定密码'
    }
    patch.bindDn = nextBindDn
    if (nextBindDn !== null) patch.bindSecret = form.bindSecret
  } else if (form.bindSecret !== '') {
    if (nextBindDn === null) return '未填写服务账号 DN 时不能设置绑定密码'
    // 同一 DN 下填写了新密码 = 轮换绑定密码。
    patch.bindSecret = form.bindSecret
  }

  const userFilter = form.userFilter.trim()
  if (!userFilter.includes('{username}')) return '用户过滤器必须包含 {username} 占位符'
  if (userFilter !== current.userFilter) patch.userFilter = userFilter

  const attrUsername = form.attrUsername.trim()
  if (attrUsername === '') return '请填写用户名属性'
  if (attrUsername !== current.attrUsername) patch.attrUsername = attrUsername
  const attrEmail = optionalText(form.attrEmail)
  if (attrEmail !== current.attrEmail) patch.attrEmail = attrEmail
  const attrDisplayName = optionalText(form.attrDisplayName)
  if (attrDisplayName !== current.attrDisplayName) patch.attrDisplayName = attrDisplayName

  if (form.clearCa) {
    if (current.caConfigured) patch.caPem = null
  } else {
    const caPem = form.caPemText.trim()
    if (caPem !== '') patch.caPem = caPem
  }

  if (form.autoProvision !== current.autoProvision) patch.autoProvision = form.autoProvision
  if (roleId !== current.defaultRoleId) patch.defaultRoleId = roleId
  return patch
}

async function submitForm(): Promise<void> {
  formError.value = ''
  const slug = form.slug.trim()
  const name = form.name.trim()
  if (editing.value === null && !/^[a-z0-9][a-z0-9-]{0,31}$/.test(slug)) {
    formError.value = 'slug 只能是小写字母、数字和连字符（1–32 位，字母/数字开头）'
    return
  }
  if (name === '') {
    formError.value = '请填写名称'
    return
  }
  const roleId = typeof form.defaultRoleId === 'number' ? form.defaultRoleId : null
  if (form.autoProvision && roleId === null) {
    formError.value = '自动建号需要选择一个非管理员角色'
    return
  }

  let createPayload: IdentityProviderCreateInput | null = null
  let updatePatch: IdentityProviderUpdateInput | null = null
  if (editing.value === null) {
    if (formType.value === 'ldap') {
      const built = buildLdapCreate(slug, name, roleId)
      if (typeof built === 'string') {
        formError.value = built
        return
      }
      createPayload = built
    } else {
      const built = buildOidcCreate(slug, name, roleId)
      if (typeof built === 'string') {
        formError.value = built
        return
      }
      createPayload = built
    }
  } else if (editing.value.type === 'ldap') {
    const built = buildLdapPatch(editing.value, name, roleId)
    if (typeof built === 'string') {
      formError.value = built
      return
    }
    if (Object.keys(built).length === 0) {
      formError.value = '没有需要保存的修改'
      return
    }
    updatePatch = built
  } else {
    const built = buildOidcPatch(editing.value, name, roleId)
    if (typeof built === 'string') {
      formError.value = built
      return
    }
    if (Object.keys(built).length === 0) {
      formError.value = '没有需要保存的修改'
      return
    }
    updatePatch = built
  }

  saving.value = true
  try {
    if (createPayload !== null) {
      await api.createIdentityProvider(createPayload)
      dialogOpen.value = false
      ElMessage.success('身份源已创建')
    } else if (updatePatch !== null && editing.value !== null) {
      await api.updateIdentityProvider(editing.value.id, updatePatch)
      dialogOpen.value = false
      ElMessage.success('身份源已更新')
    }
    await load()
  } catch (error) {
    formError.value = saveErrorText(error)
  } finally {
    saving.value = false
  }
}

async function toggle(item: IdentityProviderSummary): Promise<void> {
  if (!item.enabled) {
    try {
      await api.updateIdentityProvider(item.id, { enabled: true })
      ElMessage.success('身份源已启用')
      await load()
    } catch {
      ElMessage.error('启用失败，请稍后重试')
    }
    return
  }
  try {
    await ElMessageBox.confirm(
      `停用后，登录页不再显示「${item.name}」入口，已绑定的用户只能改用账号密码登录。确定停用？`,
      '停用身份源',
      { type: 'warning', confirmButtonText: '停用', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  try {
    await api.updateIdentityProvider(item.id, { enabled: false })
    ElMessage.success('身份源已停用')
    await load()
  } catch {
    ElMessage.error('停用失败，请稍后重试')
  }
}

async function runTest(item: IdentityProviderSummary): Promise<void> {
  testingId.value = item.id
  try {
    const result = await api.testIdentityProvider(item.id)
    if (item.type === 'ldap') {
      if (result.ok) {
        ElMessage.success(
          `连通性正常：目录 ${result.urlHost ?? '—'}（Base DN ${result.baseDn ?? '—'}）`,
        )
      } else {
        ElMessage.warning(`连通性测试失败：${result.error ?? 'ldap_unavailable'}`)
      }
      return
    }
    if (result.ok) {
      ElMessage.success(
        `连通性正常：授权 ${result.authorizationEndpointHost ?? '—'}，令牌 ${
          result.tokenEndpointHost ?? '—'
        }`,
      )
    } else {
      ElMessage.warning(`连通性测试失败：${result.error ?? 'oidc_network'}`)
    }
  } catch {
    ElMessage.error('连通性测试请求失败，请稍后重试')
  } finally {
    testingId.value = null
  }
}

function openRotate(item: IdentityProviderSummary): void {
  rotateFor.value = item
  rotateSecret.value = ''
  rotateError.value = ''
  rotateOpen.value = true
}

async function submitRotate(): Promise<void> {
  rotateError.value = ''
  if (rotateFor.value === null) return
  if (rotateSecret.value === '') {
    rotateError.value = rotateIsLdap.value ? '请填写新的绑定密码' : '请填写新的 Client Secret'
    return
  }
  rotating.value = true
  try {
    if (rotateFor.value.type === 'ldap') {
      await api.rotateIdentityProviderBindSecret(rotateFor.value.id, rotateSecret.value)
      ElMessage.success('绑定密码已轮换，旧密码立即失效')
    } else {
      await api.rotateIdentityProviderSecret(rotateFor.value.id, rotateSecret.value)
      ElMessage.success('Client Secret 已轮换，旧 secret 立即失效')
    }
    rotateOpen.value = false
  } catch (error) {
    rotateError.value = saveErrorText(error)
  } finally {
    rotating.value = false
  }
}

async function remove(item: IdentityProviderSummary): Promise<void> {
  try {
    await ElMessageBox.confirm(
      `删除后不可恢复，登录页将移除「${item.name}」入口。已有用户绑定时只能停用，不能删除。确定删除？`,
      '删除身份源',
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  try {
    await api.deleteIdentityProvider(item.id)
    ElMessage.success('身份源已删除')
    await load()
  } catch (error) {
    if (error instanceof ApiError && error.code === 'identity_provider_in_use') {
      ElMessage.warning('已有用户绑定该身份源，不能删除；请改用停用')
      return
    }
    ElMessage.error('删除失败，请稍后重试')
  }
}

onMounted(load)
</script>

<template>
  <main class="identity-providers-page" v-loading="loading">
    <header class="page-header">
      <h1>身份源</h1>
      <div class="page-actions">
        <ElButton :loading="loading" @click="load()">刷新</ElButton>
        <ElButton type="primary" @click="openCreate">新建身份源</ElButton>
      </div>
    </header>

    <p class="page-intro">
      企业员工可用现有的 OIDC 身份提供方（IdP）或 AD / LDAP 目录账号登录。OIDC 走授权码 +
      PKCE + state/nonce，ID Token 在网关侧验签；LDAP 由网关做服务账号绑定、用户过滤搜索、
      用户 DN 二次绑定。启用自动建号后，首次登录会创建本地账号，但只能分配非管理员角色；
      管理员始终保留账号密码登录。
    </p>

    <ElAlert
      v-if="errorMessage !== ''"
      class="page-error"
      :title="errorMessage"
      type="error"
      show-icon
      @close="errorMessage = ''"
    />

    <p v-if="!loading && providers.length > 0" class="page-summary">
      共 {{ providers.length }} 个身份源，{{ enabledCount }} 个启用中。
    </p>

    <ElTable :data="providers" border empty-text="还没有身份源">
      <ElTableColumn label="名称" min-width="160">
        <template #default="{ row }">
          <div class="provider-name">{{ (row as IdentityProviderSummary).name }}</div>
          <code class="provider-slug">{{ (row as IdentityProviderSummary).slug }}</code>
        </template>
      </ElTableColumn>
      <ElTableColumn label="类型" width="100">
        <template #default="{ row }">
          <ElTag
            :type="(row as IdentityProviderSummary).type === 'ldap' ? 'warning' : 'primary'"
            size="small"
          >
            {{ typeLabel((row as IdentityProviderSummary).type) }}
          </ElTag>
        </template>
      </ElTableColumn>
      <ElTableColumn label="Issuer / 目录地址" min-width="220">
        <template #default="{ row }">
          <span class="url" :title="configAddress(row as IdentityProviderSummary)">
            {{ configAddress(row as IdentityProviderSummary) }}
          </span>
          <div
            v-if="configSub(row as IdentityProviderSummary) !== null"
            class="provider-slug"
          >{{ configSub(row as IdentityProviderSummary) }}</div>
        </template>
      </ElTableColumn>
      <ElTableColumn label="Client ID / 用户过滤" min-width="200">
        <template #default="{ row }">
          <code class="url" :title="identityKey(row as IdentityProviderSummary)">
            {{ identityKey(row as IdentityProviderSummary) }}
          </code>
        </template>
      </ElTableColumn>
      <ElTableColumn label="认证方式 / 绑定" min-width="170">
        <template #default="{ row }">{{ authText(row as IdentityProviderSummary) }}</template>
      </ElTableColumn>
      <ElTableColumn label="自动建号" min-width="140">
        <template #default="{ row }">{{ autoProvisionText(row as IdentityProviderSummary) }}</template>
      </ElTableColumn>
      <ElTableColumn label="状态" width="90">
        <template #default="{ row }">
          <ElTag :type="statusOf(row as IdentityProviderSummary).type" size="small">
            {{ statusOf(row as IdentityProviderSummary).label }}
          </ElTag>
        </template>
      </ElTableColumn>
      <ElTableColumn label="操作" width="300">
        <template #default="{ row }">
          <ElButton link type="primary" @click="openEdit(row as IdentityProviderSummary)">编辑</ElButton>
          <ElButton
            link
            type="primary"
            :loading="testingId === (row as IdentityProviderSummary).id"
            @click="runTest(row as IdentityProviderSummary)"
          >测试</ElButton>
          <ElButton
            v-if="canRotate(row as IdentityProviderSummary)"
            link
            type="primary"
            @click="openRotate(row as IdentityProviderSummary)"
          >{{ rotateLabel(row as IdentityProviderSummary) }}</ElButton>
          <ElButton
            link
            :type="(row as IdentityProviderSummary).enabled ? 'danger' : 'success'"
            @click="toggle(row as IdentityProviderSummary)"
          >{{ (row as IdentityProviderSummary).enabled ? '停用' : '启用' }}</ElButton>
          <ElButton link type="danger" @click="remove(row as IdentityProviderSummary)">删除</ElButton>
        </template>
      </ElTableColumn>
    </ElTable>
  </main>

  <ElDialog
    v-model="dialogOpen"
    :title="editing === null ? '新建身份源' : '编辑身份源'"
    width="640px"
  >
    <div class="form-field">
      <span class="form-label">类型</span>
      <ElSelect
        v-if="editing === null"
        id="idp-type"
        v-model="formType"
        class="full-width"
      >
        <ElOption value="oidc" label="OIDC（企业统一身份提供方）" />
        <ElOption value="ldap" label="LDAP / AD（企业目录）" />
      </ElSelect>
      <ElTag v-else :type="formType === 'ldap' ? 'warning' : 'primary'">
        {{ typeLabel(formType) }}
      </ElTag>
      <p class="field-hint">类型创建后不可修改。</p>
    </div>
    <div class="form-field">
      <label class="form-label" for="idp-slug">slug</label>
      <ElInput
        id="idp-slug"
        v-model="form.slug"
        :disabled="editing !== null"
        placeholder="corp"
        autocapitalize="off"
        spellcheck="false"
      />
      <p class="field-hint">
        登录入口与审计引用都用它；只能是小写字母、数字和连字符，创建后不可修改。
      </p>
    </div>
    <div class="form-field">
      <label class="form-label" for="idp-name">名称</label>
      <ElInput id="idp-name" v-model="form.name" maxlength="64" placeholder="企业统一登录" />
      <p class="field-hint">登录页按钮文案：「用 &lt;名称&gt; 登录」。</p>
    </div>

    <template v-if="formType === 'oidc'">
      <div class="form-field">
        <label class="form-label" for="idp-issuer">Issuer</label>
        <ElInput id="idp-issuer" v-model="form.issuer" placeholder="https://idp.example.com" />
        <p class="field-hint">
          必须与 ID Token 的 iss 完全一致（去掉尾部斜杠比对）。网关从
          &lt;Issuer&gt;/.well-known/openid-configuration 发现端点。
        </p>
      </div>
      <div class="form-field">
        <label class="form-label" for="idp-client-id">Client ID</label>
        <ElInput id="idp-client-id" v-model="form.clientId" autocapitalize="off" spellcheck="false" />
      </div>
      <div v-if="editing === null" class="form-field">
        <label class="form-label" for="idp-client-secret">Client Secret</label>
        <ElInput id="idp-client-secret" v-model="form.clientSecret" type="password" show-password />
        <p class="field-hint">加密落库，保存后不再回显；之后只能轮换。</p>
      </div>
      <div class="form-field">
        <label class="form-label" for="idp-auth-method">令牌认证方式</label>
        <ElSelect id="idp-auth-method" v-model="form.tokenAuthMethod" class="full-width">
          <ElOption
            v-for="method in OIDC_TOKEN_AUTH_METHODS"
            :key="method"
            :value="method"
            :label="OIDC_TOKEN_AUTH_METHOD_LABELS[method]"
          />
        </ElSelect>
      </div>
      <div class="form-field">
        <label class="form-label" for="idp-scopes">Scope</label>
        <ElInput id="idp-scopes" v-model="form.scopesText" placeholder="openid profile email" />
        <p class="field-hint">用空格分隔；openid 始终包含。</p>
      </div>
    </template>

    <template v-else>
      <div class="form-field">
        <label class="form-label" for="idp-url">目录地址</label>
        <ElInput id="idp-url" v-model="form.url" placeholder="ldaps://ad.example.com:636" spellcheck="false" />
        <p class="field-hint">生产必须用 ldaps://；明文 ldap:// 仅在服务端显式放行时可用。</p>
      </div>
      <div class="form-field">
        <label class="form-label" for="idp-base-dn">Base DN</label>
        <ElInput id="idp-base-dn" v-model="form.baseDn" placeholder="dc=example,dc=com" spellcheck="false" />
      </div>
      <div class="form-field">
        <label class="form-label" for="idp-bind-dn">服务账号 DN</label>
        <ElInput
          id="idp-bind-dn"
          v-model="form.bindDn"
          placeholder="cn=svc-hundred-artisans,ou=service,dc=example,dc=com"
          spellcheck="false"
        />
        <p class="field-hint">留空表示匿名绑定（仅当目录允许匿名搜索时可用）。</p>
      </div>
      <div class="form-field">
        <label class="form-label" for="idp-bind-secret">绑定密码</label>
        <ElInput id="idp-bind-secret" v-model="form.bindSecret" type="password" show-password />
        <p class="field-hint">
          加密落库，保存后不再回显；编辑时仅在修改服务账号 DN 或轮换密码时填写，留空表示不变。
        </p>
      </div>
      <div class="form-field">
        <label class="form-label" for="idp-user-filter">用户过滤器</label>
        <ElInput id="idp-user-filter" v-model="form.userFilter" placeholder="(uid={username})" spellcheck="false" />
        <p class="field-hint">
          必须包含 {username} 占位符；用户输入会按 RFC 4515 转义，只支持 (=)、(=*)、(!…)、(&amp;…)、(|…) 形式。
        </p>
      </div>
      <div class="form-field form-row">
        <div>
          <label class="form-label" for="idp-attr-username">用户名属性</label>
          <ElInput id="idp-attr-username" v-model="form.attrUsername" placeholder="uid" spellcheck="false" />
        </div>
        <div>
          <label class="form-label" for="idp-attr-email">邮箱属性</label>
          <ElInput id="idp-attr-email" v-model="form.attrEmail" placeholder="mail" spellcheck="false" />
        </div>
        <div>
          <label class="form-label" for="idp-attr-display">显示名属性</label>
          <ElInput id="idp-attr-display" v-model="form.attrDisplayName" placeholder="displayName" spellcheck="false" />
        </div>
      </div>
      <p class="field-hint form-row-hint">
        AD 常用：用户名 sAMAccountName、邮箱 mail、显示名 displayName；邮箱与显示名可留空。
      </p>
      <div class="form-field">
        <label class="form-label" for="idp-ca">CA 证书（PEM，可选）</label>
        <ElInput
          id="idp-ca"
          v-model="form.caPemText"
          type="textarea"
          :rows="4"
          placeholder="-----BEGIN CERTIFICATE-----"
          spellcheck="false"
        />
        <p class="field-hint">
          目录使用自签或企业内 CA 时粘贴根证书；使用系统信任链时留空。
          <template v-if="editing !== null">编辑时留空表示保持不变。</template>
        </p>
        <ElCheckbox
          v-if="editing !== null && (editing as LdapIdentityProviderSummary).caConfigured"
          v-model="form.clearCa"
        >清除已配置的 CA</ElCheckbox>
      </div>
    </template>

    <div class="form-field">
      <span class="form-label">首次登录自动建号</span>
      <ElSwitch v-model="form.autoProvision" />
      <span class="switch-hint">关闭时，未绑定的企业账号会被拒绝登录</span>
    </div>
    <div v-if="form.autoProvision" class="form-field">
      <label class="form-label" for="idp-role">默认角色</label>
      <ElSelect
        id="idp-role"
        v-model="form.defaultRoleId"
        class="full-width"
        clearable
        placeholder="选择一个非管理员角色"
      >
        <ElOption
          v-for="role in assignableRoles"
          :key="role.id"
          :value="role.id"
          :label="role.name"
        />
      </ElSelect>
      <p class="field-hint">管理员角色不可分配给自动创建的账号。</p>
    </div>
    <ElAlert v-if="formError !== ''" :title="formError" type="error" show-icon :closable="false" />
    <template #footer>
      <ElButton :disabled="saving" @click="dialogOpen = false">取消</ElButton>
      <ElButton type="primary" :loading="saving" @click="submitForm">
        {{ editing === null ? '创建' : '保存' }}
      </ElButton>
    </template>
  </ElDialog>

  <ElDialog
    v-model="rotateOpen"
    :title="rotateIsLdap ? '轮换绑定密码' : '轮换 Client Secret'"
    width="520px"
  >
    <p class="rotate-intro">
      <template v-if="rotateIsLdap">
        轮换后旧绑定密码立即失效，目录侧服务账号也要同步更新。新密码不会回显。
      </template>
      <template v-else>轮换后旧 secret 立即失效，IdP 侧也要同步更新。新 secret 不会回显。</template>
    </p>
    <ElInput
      v-model="rotateSecret"
      type="password"
      show-password
      :placeholder="rotateIsLdap ? '新的绑定密码' : '新的 Client Secret'"
      :aria-label="rotateIsLdap ? '新的绑定密码' : '新的 Client Secret'"
    />
    <ElAlert
      v-if="rotateError !== ''"
      class="rotate-error"
      :title="rotateError"
      type="error"
      show-icon
      :closable="false"
    />
    <template #footer>
      <ElButton :disabled="rotating" @click="rotateOpen = false">取消</ElButton>
      <ElButton type="primary" :loading="rotating" @click="submitRotate">轮换</ElButton>
    </template>
  </ElDialog>
</template>

<style scoped>
.identity-providers-page {
  padding: 24px;
}

.page-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 12px;
}

.page-header h1 {
  margin: 0;
  font-size: 20px;
}

.page-actions {
  display: flex;
  gap: 8px;
}

.page-intro {
  margin: 0 0 16px;
  color: var(--el-text-color-secondary);
  line-height: 1.7;
}

.page-error {
  margin-bottom: 16px;
}

.page-summary {
  margin: 0 0 12px;
  color: var(--el-text-color-secondary);
}

.provider-name {
  font-weight: 600;
}

.provider-slug,
.url {
  font-family: var(--el-font-family-mono, monospace);
}

.provider-slug {
  color: var(--el-text-color-secondary);
  font-size: 12px;
}

.url {
  display: inline-block;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  vertical-align: bottom;
}

.form-field {
  margin-bottom: 16px;
}

.form-label {
  display: block;
  margin-bottom: 8px;
  font-weight: 600;
}

.field-hint {
  margin: 8px 0 0;
  color: var(--el-text-color-secondary);
  font-size: 13px;
}

.switch-hint {
  margin-left: 12px;
  color: var(--el-text-color-secondary);
  font-size: 13px;
}

.full-width {
  width: 100%;
}

.form-row {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}

.form-row-hint {
  margin-top: -8px;
}

.rotate-intro {
  margin: 0 0 12px;
  color: var(--el-text-color-secondary);
}

.rotate-error {
  margin-top: 12px;
}
</style>
