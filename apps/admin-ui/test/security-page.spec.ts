// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type DOMWrapper, type VueWrapper } from '@vue/test-utils'
import ElementPlus, { ElMessageBox } from 'element-plus'
import type { MfaStatus, SessionSummary } from '@hundred-artisans/shared'
import SecurityPage from '../src/pages/SecurityPage.vue'
import { api } from '../src/api'

// Keep the real ApiError class (the page checks it with `instanceof`) and only
// replace the network-facing methods.
vi.mock('../src/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      mfaStatus: vi.fn(),
      mfaEnroll: vi.fn(),
      mfaConfirm: vi.fn(),
      mfaDisable: vi.fn(),
      listSessions: vi.fn(),
      revokeSession: vi.fn(),
      revokeOtherSessions: vi.fn(),
    },
  }
})

function status(overrides: Partial<MfaStatus> = {}): MfaStatus {
  return {
    available: true,
    enabled: false,
    confirmedAt: null,
    recoveryCodesRemaining: 0,
    required: false,
    ...overrides,
  }
}

function session(overrides: Partial<SessionSummary>): SessionSummary {
  return {
    id: 'aaaaaaaaaaaa',
    current: false,
    createdAt: '2026-12-09T01:00:00.000Z',
    lastSeenAt: '2026-12-09T02:00:00.000Z',
    expiresAt: '2026-12-09T10:00:00.000Z',
    ip: '127.0.0.1',
    userAgent: 'Mozilla/5.0',
    ...overrides,
  }
}

const currentSession = session({ id: 'aaaaaaaaaaaa', current: true })
const otherSession = session({ id: 'bbbbbbbbbbbb', ip: '10.0.0.8', userAgent: 'curl/8' })

let wrapper: VueWrapper | null = null

async function mountPage(): Promise<VueWrapper> {
  wrapper = mount(SecurityPage, { global: { plugins: [ElementPlus] } })
  await flushPromises()
  return wrapper
}

function buttonWithText(
  scope: { findAll(selector: string): DOMWrapper<Element>[] },
  text: string,
): DOMWrapper<Element> {
  const button = scope.findAll('button').find((candidate) => candidate.text().includes(text))
  if (button === undefined) throw new Error(`button containing "${text}" not found`)
  return button
}

function dialogByTitle(page: VueWrapper, title: string) {
  const dialog = page.findAll('.el-dialog').find((candidate) => candidate.text().includes(title))
  if (dialog === undefined) throw new Error(`dialog "${title}" not found`)
  return dialog
}

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  vi.restoreAllMocks()
})

describe('SecurityPage', () => {
  it('shows an enabled factor and every active session', async () => {
    vi.mocked(api.mfaStatus).mockResolvedValue(
      status({
        enabled: true,
        confirmedAt: '2026-12-01T00:00:00.000Z',
        recoveryCodesRemaining: 8,
      }),
    )
    vi.mocked(api.listSessions).mockResolvedValue({
      sessions: [currentSession, otherSession],
    })

    const page = await mountPage()

    expect(page.text()).toContain('已启用')
    expect(page.text()).toContain('8 个')
    expect(page.text()).toContain('aaaaaaaaaaaa')
    expect(page.text()).toContain('bbbbbbbbbbbb')
    expect(page.text()).toContain('当前会话')
    expect(page.text()).toContain('10.0.0.8')
    expect(buttonWithText(page, '停用两步验证').exists()).toBe(true)
    // The caller's own session cannot be revoked from its own page.
    const revokeButtons = page.findAll('button').filter((item) => item.text() === '退出')
    expect(revokeButtons).toHaveLength(2)
    expect(revokeButtons[0]!.attributes('disabled')).toBeDefined()
    expect(revokeButtons[1]!.attributes('disabled')).toBeUndefined()
  })

  it('disables MFA with the password and a valid code', async () => {
    vi.mocked(api.mfaStatus)
      .mockResolvedValueOnce(
        status({ enabled: true, confirmedAt: '2026-12-01T00:00:00.000Z', recoveryCodesRemaining: 9 }),
      )
      .mockResolvedValueOnce(status())
    vi.mocked(api.listSessions).mockResolvedValue({ sessions: [currentSession] })
    vi.mocked(api.mfaDisable).mockResolvedValue(undefined)

    const page = await mountPage()
    await buttonWithText(page, '停用两步验证').trigger('click')
    await flushPromises()

    const dialog = dialogByTitle(page, '停用两步验证')
    const inputs = dialog.findAll('input')
    await inputs[0]!.setValue('CorrectPass1')
    await inputs[1]!.setValue('123456')
    await buttonWithText(dialog, '停用').trigger('click')
    await flushPromises()

    expect(api.mfaDisable).toHaveBeenCalledWith('CorrectPass1', '123456')
    expect(api.mfaStatus).toHaveBeenCalledTimes(2)
    // The refreshed status says disabled, so the enrollment entry point returns.
    expect(page.text()).toContain('开始设置')
  })

  it('keeps the dialog open with a helpful error when the password is wrong', async () => {
    vi.mocked(api.mfaStatus).mockResolvedValue(
      status({ enabled: true, confirmedAt: '2026-12-01T00:00:00.000Z', recoveryCodesRemaining: 9 }),
    )
    vi.mocked(api.listSessions).mockResolvedValue({ sessions: [currentSession] })
    const { ApiError } = await import('../src/api')
    vi.mocked(api.mfaDisable).mockRejectedValue(new ApiError(401, 'invalid_credentials'))

    const page = await mountPage()
    await buttonWithText(page, '停用两步验证').trigger('click')
    await flushPromises()
    const dialog = dialogByTitle(page, '停用两步验证')
    const inputs = dialog.findAll('input')
    await inputs[0]!.setValue('WrongPass1')
    await inputs[1]!.setValue('123456')
    await buttonWithText(dialog, '停用').trigger('click')
    await flushPromises()

    expect(dialogByTitle(page, '停用两步验证').text()).toContain('密码不正确')
  })

  it('revokes another session after confirmation and keeps the current one', async () => {
    vi.mocked(api.mfaStatus).mockResolvedValue(status({ enabled: true }))
    vi.mocked(api.listSessions).mockResolvedValue({
      sessions: [currentSession, otherSession],
    })
    vi.mocked(api.revokeSession).mockResolvedValue(undefined)
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)

    const page = await mountPage()
    const other = page.findAll('.session').find((item) => item.text().includes('bbbbbbbbbbbb'))
    const revoke = other!.findAll('button').find((item) => item.text() === '退出')
    await revoke!.trigger('click')
    await flushPromises()

    expect(api.revokeSession).toHaveBeenCalledWith('bbbbbbbbbbbb')
    expect(page.text()).not.toContain('bbbbbbbbbbbb')
    expect(page.text()).toContain('aaaaaaaaaaaa')
  })

  it('revokes every other session and refreshes the list', async () => {
    vi.mocked(api.mfaStatus).mockResolvedValue(status({ enabled: true }))
    vi.mocked(api.listSessions)
      .mockResolvedValueOnce({ sessions: [currentSession, otherSession] })
      .mockResolvedValueOnce({ sessions: [currentSession] })
    vi.mocked(api.revokeOtherSessions).mockResolvedValue({ revoked: 1 })
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)

    const page = await mountPage()
    await buttonWithText(page, '退出其他设备').trigger('click')
    await flushPromises()

    expect(api.revokeOtherSessions).toHaveBeenCalled()
    expect(page.text()).not.toContain('bbbbbbbbbbbb')
  })

  it('walks through enrollment and only finishes after recovery codes are acknowledged', async () => {
    vi.mocked(api.mfaStatus).mockResolvedValue(status())
    vi.mocked(api.listSessions).mockResolvedValue({ sessions: [currentSession] })
    vi.mocked(api.mfaEnroll).mockResolvedValue({
      secret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP',
      otpauthUri: 'otpauth://totp/HundredArtisans:alice?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP',
    })
    const codes = Array.from({ length: 10 }, (_, index) => `AAAA${index}-BBBBB`)
    vi.mocked(api.mfaConfirm).mockResolvedValue({ recoveryCodes: codes })

    const page = await mountPage()
    await buttonWithText(page, '开始设置').trigger('click')
    await flushPromises()

    expect(page.text()).toContain('JBSW Y3DP')
    const codeInput = page.find('.code-input input')
    await codeInput.setValue('123456')
    await buttonWithText(page, '确认启用').trigger('click')
    await flushPromises()

    expect(api.mfaConfirm).toHaveBeenCalledWith('123456')
    expect(page.text()).toContain('两步验证已启用')
    expect(page.text()).toContain('AAAA0-BBBBB')

    vi.mocked(api.mfaStatus).mockResolvedValue(
      status({ enabled: true, confirmedAt: '2026-12-09T00:00:00.000Z', recoveryCodesRemaining: 10 }),
    )
    await buttonWithText(page, '我已保存恢复码，完成设置').trigger('click')
    await flushPromises()

    expect(api.mfaStatus).toHaveBeenCalledTimes(2)
    expect(page.text()).toContain('已启用')
  })

  it('explains that MFA is unavailable without a secrets master key', async () => {
    vi.mocked(api.mfaStatus).mockResolvedValue(status({ available: false }))
    vi.mocked(api.listSessions).mockResolvedValue({ sessions: [currentSession] })

    const page = await mountPage()

    expect(page.text()).toContain('HA_SECRETS_KEY')
    expect(page.findAll('button').some((item) => item.text().includes('开始设置'))).toBe(false)
  })

  it('shows a retry when the initial load fails', async () => {
    vi.mocked(api.mfaStatus).mockRejectedValue(new Error('offline'))
    vi.mocked(api.listSessions).mockResolvedValue({ sessions: [] })

    const page = await mountPage()

    expect(page.text()).toContain('加载安全设置失败')
    expect(buttonWithText(page, '重新加载').exists()).toBe(true)
  })
})
