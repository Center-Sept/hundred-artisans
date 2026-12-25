// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus, { ElMessageBox, ElSelect } from 'element-plus'
import type {
  IdentityProviderSummary,
  LdapIdentityProviderSummary,
  RoleWithCapabilities,
} from '@hundred-artisans/shared'
import IdentityProvidersPage from '../src/pages/IdentityProvidersPage.vue'
import { api, ApiError } from '../src/api'

vi.mock('../src/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      listIdentityProviders: vi.fn(),
      listRoles: vi.fn(),
      createIdentityProvider: vi.fn(),
      updateIdentityProvider: vi.fn(),
      rotateIdentityProviderSecret: vi.fn(),
      rotateIdentityProviderBindSecret: vi.fn(),
      testIdentityProvider: vi.fn(),
      deleteIdentityProvider: vi.fn(),
    },
  }
})

vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('element-plus')>()
  return { ...actual, ElMessageBox: { ...actual.ElMessageBox, confirm: vi.fn() } }
})

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const originalResizeObserver = globalThis.ResizeObserver
const NOW = '2026-12-10T08:00:00.000Z'

const corp: IdentityProviderSummary = {
  id: 1,
  slug: 'corp',
  name: '企业统一登录',
  type: 'oidc',
  issuer: 'https://idp.example.com',
  clientId: 'hundred-artisans',
  tokenAuthMethod: 'client_secret_basic',
  scopes: ['openid', 'profile', 'email'],
  autoProvision: true,
  defaultRoleId: 2,
  defaultRoleName: '开发',
  enabled: true,
  createdBy: 1,
  createdAt: NOW,
  updatedAt: NOW,
}

const partner: IdentityProviderSummary = {
  ...corp,
  id: 2,
  slug: 'partner',
  name: '合作方登录',
  tokenAuthMethod: 'client_secret_post',
  autoProvision: false,
  defaultRoleId: null,
  defaultRoleName: null,
  enabled: false,
}

const ad: LdapIdentityProviderSummary = {
  id: 3,
  slug: 'ad',
  name: '公司 AD',
  type: 'ldap',
  url: 'ldaps://ad.example.com:636',
  baseDn: 'dc=example,dc=com',
  bindDn: 'cn=svc-dsh,ou=service,dc=example,dc=com',
  userFilter: '(sAMAccountName={username})',
  attrUsername: 'sAMAccountName',
  attrEmail: 'mail',
  attrDisplayName: 'displayName',
  caConfigured: true,
  autoProvision: false,
  defaultRoleId: null,
  defaultRoleName: null,
  enabled: true,
  createdBy: 1,
  createdAt: NOW,
  updatedAt: NOW,
}

const anonymousAd: LdapIdentityProviderSummary = {
  ...ad,
  id: 4,
  slug: 'open-ad',
  name: '匿名目录',
  bindDn: null,
  caConfigured: false,
  enabled: false,
}

const roles = [
  { id: 1, name: '管理员', kind: 'admin' },
  { id: 2, name: '开发', kind: 'category' },
] as unknown as RoleWithCapabilities[]

let wrapper: VueWrapper | null = null

beforeEach(() => {
  globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver
  vi.mocked(api.listIdentityProviders).mockResolvedValue({ providers: [corp, partner] })
  vi.mocked(api.listRoles).mockResolvedValue({ roles })
  vi.mocked(ElMessageBox.confirm).mockResolvedValue('confirm' as never)
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  vi.clearAllMocks()
  if (originalResizeObserver === undefined) {
    Reflect.deleteProperty(globalThis, 'ResizeObserver')
  } else {
    globalThis.ResizeObserver = originalResizeObserver
  }
})

async function mountPage(): Promise<VueWrapper> {
  wrapper = mount(IdentityProvidersPage, { global: { plugins: [ElementPlus] } })
  await flushPromises()
  return wrapper
}

function button(page: VueWrapper, label: string) {
  return page.findAll('button').find((candidate) => candidate.text() === label)
}

async function fillCreateForm(page: VueWrapper, overrides: Record<string, string> = {}): Promise<void> {
  const values = {
    '#idp-slug': 'corp-2',
    '#idp-name': '新身份源',
    '#idp-issuer': 'https://idp2.example.com',
    '#idp-client-id': 'hundred-artisans-2',
    ...overrides,
  }
  for (const [selector, value] of Object.entries(values)) {
    await page.find(selector).setValue(value)
  }
}

async function chooseType(page: VueWrapper, type: 'oidc' | 'ldap'): Promise<void> {
  // 新建对话框的类型是可选项：直接驱动 ElSelect 的 v-model。
  const select = page.findAllComponents(ElSelect)[0]
  select.vm.$emit('update:modelValue', type)
  await flushPromises()
}

async function fillLdapCreateForm(page: VueWrapper, overrides: Record<string, string> = {}): Promise<void> {
  const values = {
    '#idp-slug': 'ad-2',
    '#idp-name': '公司 AD 2',
    '#idp-url': 'ldaps://ad2.example.com:636',
    '#idp-base-dn': 'dc=example,dc=com',
    '#idp-bind-dn': 'cn=svc-dsh,ou=service,dc=example,dc=com',
    '#idp-user-filter': '(sAMAccountName={username})',
    '#idp-attr-username': 'sAMAccountName',
    ...overrides,
  }
  for (const [selector, value] of Object.entries(values)) {
    await page.find(selector).setValue(value)
  }
}

describe('IdentityProvidersPage', () => {
  it('lists providers, auth methods and auto-provision targets without secrets', async () => {
    const page = await mountPage()

    expect(page.text()).toContain('企业统一登录')
    expect(page.text()).toContain('合作方登录')
    expect(page.text()).toContain('HTTP Basic（client_secret_basic）')
    expect(page.text()).toContain('请求体（client_secret_post）')
    expect(page.text()).toContain('自动建号 → 开发')
    expect(page.text()).toContain('不自动建号')
    expect(page.text()).toContain('启用中')
    expect(page.text()).toContain('已停用')
    expect(page.text()).toContain('共 2 个身份源，1 个启用中。')
    // 认证方式标签含 client_secret_*，但 secret 本身从不出现在列表里。
    expect(page.text()).not.toContain('clientSecret')
    // 每个身份源都有编辑/测试/轮换密钥/停用或启用/删除五个动作。
    expect(page.findAll('button').filter((item) => item.text() === '编辑')).toHaveLength(2)
  })

  it('creates a provider with the typed fields', async () => {
    vi.mocked(api.createIdentityProvider).mockResolvedValue({
      provider: { ...corp, id: 9, slug: 'corp-2', name: '新身份源' },
    })
    const clientSecretValue = ['new', 'secret'].join('-')

    const page = await mountPage()
    await button(page, '新建身份源')!.trigger('click')
    await flushPromises()
    await fillCreateForm(page)
    await page.find('#idp-client-secret').setValue(clientSecretValue)
    await button(page, '创建')!.trigger('click')
    await flushPromises()

    expect(api.createIdentityProvider).toHaveBeenCalledWith({
      slug: 'corp-2',
      name: '新身份源',
      issuer: 'https://idp2.example.com',
      clientId: 'hundred-artisans-2',
      clientSecret: clientSecretValue,
      tokenAuthMethod: 'client_secret_post',
      scopes: ['openid', 'profile', 'email'],
      autoProvision: false,
      defaultRoleId: null,
    })
    expect(api.listIdentityProviders).toHaveBeenCalledTimes(2)
  })

  it('blocks creation without a client secret and does not call the API', async () => {
    const page = await mountPage()
    await button(page, '新建身份源')!.trigger('click')
    await flushPromises()
    await fillCreateForm(page)
    await button(page, '创建')!.trigger('click')
    await flushPromises()

    expect(api.createIdentityProvider).not.toHaveBeenCalled()
    expect(page.text()).toContain('请填写 Client Secret')
  })

  it('requires a non-admin role once auto-provision is switched on', async () => {
    const page = await mountPage()
    await button(page, '新建身份源')!.trigger('click')
    await flushPromises()
    await fillCreateForm(page)
    await page.find('#idp-client-secret').setValue('secret-value')
    await page.find('.el-switch').trigger('click')
    await flushPromises()
    await button(page, '创建')!.trigger('click')
    await flushPromises()

    expect(api.createIdentityProvider).not.toHaveBeenCalled()
    expect(page.text()).toContain('自动建号需要选择一个非管理员角色')
  })

  it('edits only the changed fields', async () => {
    vi.mocked(api.updateIdentityProvider).mockResolvedValue({
      provider: { ...corp, name: '企业登录（新）' },
    })
    const page = await mountPage()
    await button(page, '编辑')!.trigger('click')
    await flushPromises()

    await page.find('#idp-name').setValue('企业登录（新）')
    await button(page, '保存')!.trigger('click')
    await flushPromises()

    expect(api.updateIdentityProvider).toHaveBeenCalledWith(1, { name: '企业登录（新）' })
  })

  it('reports a failed connectivity test without changing the provider', async () => {
    vi.mocked(api.testIdentityProvider).mockResolvedValue({ ok: false, error: 'oidc_network' })
    const page = await mountPage()

    await button(page, '测试')!.trigger('click')
    await flushPromises()

    expect(api.testIdentityProvider).toHaveBeenCalledWith(1)
    expect(document.body.textContent).toContain('oidc_network')
    expect(api.updateIdentityProvider).not.toHaveBeenCalled()
  })

  it('rotates the client secret without echoing it', async () => {
    const rotated = ['rotated', 'secret'].join('-')
    vi.mocked(api.rotateIdentityProviderSecret).mockResolvedValue({ provider: corp })
    const page = await mountPage()

    await button(page, '轮换密钥')!.trigger('click')
    await flushPromises()
    await page
      .findAll('input')
      .find((input) => input.attributes('placeholder') === '新的 Client Secret')!
      .setValue(rotated)
    await page.findAll('button').find((item) => item.text() === '轮换')!.trigger('click')
    await flushPromises()

    expect(api.rotateIdentityProviderSecret).toHaveBeenCalledWith(1, rotated)
    expect(page.text()).not.toContain(rotated)
  })

  it('disables and re-enables a provider through the toggle action', async () => {
    vi.mocked(api.updateIdentityProvider).mockResolvedValue({ provider: corp })
    const page = await mountPage()

    await page.findAll('button').find((item) => item.text() === '停用')!.trigger('click')
    await flushPromises()
    expect(ElMessageBox.confirm).toHaveBeenCalled()
    expect(api.updateIdentityProvider).toHaveBeenCalledWith(1, { enabled: false })

    await page.findAll('button').find((item) => item.text() === '启用')!.trigger('click')
    await flushPromises()
    expect(api.updateIdentityProvider).toHaveBeenCalledWith(2, { enabled: true })
  })

  it('explains that a bound provider can only be disabled, not deleted', async () => {
    vi.mocked(api.deleteIdentityProvider).mockRejectedValue(
      new ApiError(409, 'identity_provider_in_use'),
    )
    const page = await mountPage()

    await page.findAll('button').find((item) => item.text() === '删除')!.trigger('click')
    await flushPromises()

    expect(api.deleteIdentityProvider).toHaveBeenCalledWith(1)
    expect(document.body.textContent).toContain('不能删除')
  })
})

describe('IdentityProvidersPage LDAP', () => {
  it('lists directory fields and only offers bind-secret rotation for a bind account', async () => {
    vi.mocked(api.listIdentityProviders).mockResolvedValue({ providers: [ad, anonymousAd] })
    const page = await mountPage()

    expect(page.text()).toContain('LDAP / AD')
    expect(page.text()).toContain('ldaps://ad.example.com:636')
    expect(page.text()).toContain('dc=example,dc=com')
    expect(page.text()).toContain('(sAMAccountName={username})')
    expect(page.text()).toContain('服务账号绑定')
    expect(page.text()).toContain('匿名绑定')
    // 匿名目录没有绑定密码可轮换。
    expect(page.findAll('button').filter((item) => item.text() === '轮换绑定密码')).toHaveLength(1)
  })

  it('creates an LDAP provider with the typed payload', async () => {
    vi.mocked(api.createIdentityProvider).mockResolvedValue({ provider: ad })
    const bindSecretValue = ['bind', 'secret'].join('-')
    const page = await mountPage()
    await button(page, '新建身份源')!.trigger('click')
    await flushPromises()
    await chooseType(page, 'ldap')
    await fillLdapCreateForm(page)
    await page.find('#idp-bind-secret').setValue(bindSecretValue)
    await button(page, '创建')!.trigger('click')
    await flushPromises()

    expect(api.createIdentityProvider).toHaveBeenCalledWith({
      type: 'ldap',
      slug: 'ad-2',
      name: '公司 AD 2',
      url: 'ldaps://ad2.example.com:636',
      baseDn: 'dc=example,dc=com',
      bindDn: 'cn=svc-dsh,ou=service,dc=example,dc=com',
      bindSecret: bindSecretValue,
      userFilter: '(sAMAccountName={username})',
      attrUsername: 'sAMAccountName',
      attrEmail: 'mail',
      attrDisplayName: 'displayName',
      caPem: null,
      autoProvision: false,
      defaultRoleId: null,
    })
  })

  it('requires a bind secret whenever a bind DN is configured', async () => {
    const page = await mountPage()
    await button(page, '新建身份源')!.trigger('click')
    await flushPromises()
    await chooseType(page, 'ldap')
    await fillLdapCreateForm(page)
    await button(page, '创建')!.trigger('click')
    await flushPromises()

    expect(api.createIdentityProvider).not.toHaveBeenCalled()
    expect(page.text()).toContain('填写服务账号 DN 时必须同时填写绑定密码')
  })

  it('requires the {username} placeholder in the user filter', async () => {
    const page = await mountPage()
    await button(page, '新建身份源')!.trigger('click')
    await flushPromises()
    await chooseType(page, 'ldap')
    await fillLdapCreateForm(page, { '#idp-user-filter': '(sAMAccountName=alice)' })
    await page.find('#idp-bind-secret').setValue('bind-value')
    await button(page, '创建')!.trigger('click')
    await flushPromises()

    expect(api.createIdentityProvider).not.toHaveBeenCalled()
    expect(page.text()).toContain('用户过滤器必须包含 {username} 占位符')
  })

  it('edits only the changed LDAP field', async () => {
    vi.mocked(api.listIdentityProviders).mockResolvedValue({ providers: [ad] })
    vi.mocked(api.updateIdentityProvider).mockResolvedValue({
      provider: { ...ad, name: '公司 AD（新）' },
    })
    const page = await mountPage()
    await button(page, '编辑')!.trigger('click')
    await flushPromises()

    await page.find('#idp-name').setValue('公司 AD（新）')
    await button(page, '保存')!.trigger('click')
    await flushPromises()

    expect(api.updateIdentityProvider).toHaveBeenCalledWith(3, { name: '公司 AD（新）' })
  })

  it('requires a new bind secret when the bind DN changes', async () => {
    vi.mocked(api.listIdentityProviders).mockResolvedValue({ providers: [ad] })
    const page = await mountPage()
    await button(page, '编辑')!.trigger('click')
    await flushPromises()

    await page.find('#idp-bind-dn').setValue('cn=other,ou=service,dc=example,dc=com')
    await button(page, '保存')!.trigger('click')
    await flushPromises()

    expect(api.updateIdentityProvider).not.toHaveBeenCalled()
    expect(page.text()).toContain('修改服务账号 DN 时必须同时填写新的绑定密码')
  })

  it('rotates the bind secret through the LDAP endpoint', async () => {
    vi.mocked(api.listIdentityProviders).mockResolvedValue({ providers: [ad] })
    const rotated = ['rotated', 'bind'].join('-')
    vi.mocked(api.rotateIdentityProviderBindSecret).mockResolvedValue({ provider: ad })
    const page = await mountPage()

    await button(page, '轮换绑定密码')!.trigger('click')
    await flushPromises()
    await page
      .findAll('input')
      .find((input) => input.attributes('placeholder') === '新的绑定密码')!
      .setValue(rotated)
    await page.findAll('button').find((item) => item.text() === '轮换')!.trigger('click')
    await flushPromises()

    expect(api.rotateIdentityProviderBindSecret).toHaveBeenCalledWith(3, rotated)
    expect(api.rotateIdentityProviderSecret).not.toHaveBeenCalled()
    expect(page.text()).not.toContain(rotated)
  })

  it('shows the directory host in a successful connectivity test', async () => {
    vi.mocked(api.listIdentityProviders).mockResolvedValue({ providers: [ad] })
    vi.mocked(api.testIdentityProvider).mockResolvedValue({
      ok: true,
      urlHost: 'ad.example.com:636',
      baseDn: 'dc=example,dc=com',
      tls: true,
    })
    const page = await mountPage()

    await button(page, '测试')!.trigger('click')
    await flushPromises()

    expect(api.testIdentityProvider).toHaveBeenCalledWith(3)
    expect(document.body.textContent).toContain('连通性正常：目录 ad.example.com:636')
  })
})
