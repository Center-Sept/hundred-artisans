<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue'
import {
  ElAlert,
  ElButton,
  ElDialog,
  ElForm,
  ElFormItem,
  ElInput,
  ElMessage,
  ElMessageBox,
  ElSkeleton,
  ElTag,
} from 'element-plus'
import type { MfaStatus, SessionSummary } from '@hundred-artisans/shared'
import { api, ApiError } from '../api'
import MfaEnrollment from '../components/MfaEnrollment.vue'

/** 安全页：两步验证（TOTP）与登录会话管理。 */
const mfa = ref<MfaStatus | null>(null)
const sessions = ref<SessionSummary[]>([])
const loading = ref(true)
const loadError = ref('')

const disableDialog = ref(false)
const disableForm = reactive({ password: '', code: '' })
const disabling = ref(false)
const disableError = ref('')

const revoking = ref<string | null>(null)
const revokingOthers = ref(false)

function formatTime(iso: string | null): string {
  if (iso === null) return '—'
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString()
}

async function load(): Promise<void> {
  loading.value = true
  loadError.value = ''
  try {
    const [status, list] = await Promise.all([api.mfaStatus(), api.listSessions()])
    mfa.value = status
    sessions.value = list.sessions
  } catch {
    loadError.value = '加载安全设置失败，请稍后重试'
  } finally {
    loading.value = false
  }
}

async function refreshStatus(): Promise<void> {
  try {
    mfa.value = await api.mfaStatus()
  } catch {
    ElMessage.error('刷新两步验证状态失败')
  }
}

async function refreshSessions(): Promise<void> {
  try {
    sessions.value = (await api.listSessions()).sessions
  } catch {
    ElMessage.error('刷新登录会话失败')
  }
}

function onEnrollmentDone(): void {
  ElMessage.success('两步验证已启用')
  void refreshStatus()
}

function openDisable(): void {
  disableForm.password = ''
  disableForm.code = ''
  disableError.value = ''
  disableDialog.value = true
}

async function submitDisable(): Promise<void> {
  if (disabling.value) return
  disableError.value = ''
  if (disableForm.password === '') {
    disableError.value = '请输入登录密码'
    return
  }
  if (disableForm.code.trim() === '') {
    disableError.value = '请输入验证码或恢复码'
    return
  }
  disabling.value = true
  try {
    await api.mfaDisable(disableForm.password, disableForm.code.trim())
    disableForm.password = ''
    disableForm.code = ''
    disableDialog.value = false
    ElMessage.success('两步验证已停用')
    await refreshStatus()
  } catch (error) {
    if (error instanceof ApiError) {
      if (error.code === 'invalid_credentials') disableError.value = '密码不正确'
      else if (error.code === 'invalid_code') disableError.value = '验证码不正确'
      else disableError.value = '停用失败，请稍后重试'
    } else {
      disableError.value = '停用失败，请稍后重试'
    }
  } finally {
    disabling.value = false
  }
}

async function revoke(session: SessionSummary): Promise<void> {
  if (session.current || revoking.value !== null) return
  try {
    await ElMessageBox.confirm(
      `确定要让会话 ${session.id} 退出登录吗？该设备需要重新登录。`,
      '退出会话',
      { type: 'warning', confirmButtonText: '退出会话', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  revoking.value = session.id
  try {
    await api.revokeSession(session.id)
    sessions.value = sessions.value.filter((item) => item.id !== session.id)
    ElMessage.success('已退出该会话')
  } catch {
    ElMessage.error('退出会话失败，请稍后重试')
  } finally {
    revoking.value = null
  }
}

async function revokeOthers(): Promise<void> {
  if (revokingOthers.value) return
  try {
    await ElMessageBox.confirm(
      '除当前设备外，其他已登录设备都会立即下线。确定继续吗？',
      '退出其他设备',
      { type: 'warning', confirmButtonText: '全部退出', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  revokingOthers.value = true
  try {
    const result = await api.revokeOtherSessions()
    await refreshSessions()
    ElMessage.success(result.revoked === 0 ? '没有其他活跃会话' : `已退出 ${result.revoked} 个会话`)
  } catch {
    ElMessage.error('退出其他设备失败，请稍后重试')
  } finally {
    revokingOthers.value = false
  }
}

onMounted(load)
</script>

<template>
  <section class="security-page">
    <header class="security-page__header">
      <div>
        <h1>安全</h1>
        <p>管理两步验证与当前账号的登录会话。</p>
      </div>
      <ElButton :loading="loading" @click="load">刷新</ElButton>
    </header>

    <ElAlert v-if="loadError !== ''" :title="loadError" type="error" :closable="false" show-icon>
      <template #default>
        <ElButton size="small" type="primary" @click="load">重新加载</ElButton>
      </template>
    </ElAlert>

    <ElSkeleton v-else-if="loading" :rows="6" animated />

    <template v-else>
      <section class="security-card" aria-labelledby="mfa-heading">
        <h2 id="mfa-heading">两步验证（TOTP）</h2>
        <ElAlert
          v-if="mfa !== null && !mfa.available"
          title="当前部署未配置凭据主密钥（HA_SECRETS_KEY），两步验证不可用。请联系运维。"
          type="info"
          :closable="false"
          show-icon
        />
        <template v-else-if="mfa !== null">
          <template v-if="mfa.enabled">
            <dl class="mfa-status">
              <div>
                <dt>状态</dt>
                <dd><ElTag type="success" size="small">已启用</ElTag></dd>
              </div>
              <div>
                <dt>启用时间</dt>
                <dd>{{ formatTime(mfa.confirmedAt) }}</dd>
              </div>
              <div>
                <dt>剩余恢复码</dt>
                <dd>{{ mfa.recoveryCodesRemaining }} 个</dd>
              </div>
            </dl>
            <ElAlert
              v-if="mfa.recoveryCodesRemaining <= 3"
              title="恢复码即将用完。停用后重新启用可生成一组新的恢复码。"
              type="warning"
              :closable="false"
              show-icon
            />
            <ElAlert
              v-if="mfa.required"
              title="当前部署要求启用两步验证。停用后，下次登录会被要求重新绑定。"
              type="info"
              :closable="false"
              show-icon
            />
            <div class="security-actions">
              <ElButton type="danger" plain @click="openDisable">停用两步验证</ElButton>
            </div>
          </template>
          <MfaEnrollment v-else @done="onEnrollmentDone" />
        </template>
      </section>

      <section class="security-card" aria-labelledby="sessions-heading">
        <h2 id="sessions-heading">登录会话</h2>
        <p class="security-hint">
          每个登录设备对应一个会话。修改密码会自动退出其他设备；下面是当前账号的活跃会话。
        </p>
        <p v-if="sessions.length === 0" class="security-hint">没有活跃会话。</p>
        <ul v-else class="session-list">
          <li v-for="session in sessions" :key="session.id" class="session">
            <div class="session__main">
              <div class="session__title">
                <code>{{ session.id }}</code>
                <ElTag v-if="session.current" size="small" type="success">当前会话</ElTag>
              </div>
              <div class="session__meta">
                {{ session.ip ?? '未知地址' }} · 最近活动 {{ formatTime(session.lastSeenAt) }} ·
                {{ formatTime(session.expiresAt) }} 过期
              </div>
              <div class="session__agent" :title="session.userAgent ?? ''">
                {{ session.userAgent ?? '未知客户端' }}
              </div>
            </div>
            <ElButton
              size="small"
              :disabled="session.current"
              :loading="revoking === session.id"
              @click="revoke(session)"
            >
              退出
            </ElButton>
          </li>
        </ul>
        <div class="security-actions">
          <ElButton :loading="revokingOthers" @click="revokeOthers">退出其他设备</ElButton>
        </div>
      </section>
    </template>

    <ElDialog v-model="disableDialog" title="停用两步验证" width="420px">
      <ElAlert
        v-if="disableError !== ''"
        :title="disableError"
        type="error"
        :closable="false"
        show-icon
      />
      <ElForm label-position="top" @submit.prevent="submitDisable">
        <ElFormItem label="登录密码">
          <ElInput
            v-model="disableForm.password"
            type="password"
            show-password
            autocomplete="current-password"
          />
        </ElFormItem>
        <ElFormItem label="验证码">
          <ElInput
            v-model="disableForm.code"
            placeholder="6 位验证码或恢复码"
            autocomplete="one-time-code"
          />
        </ElFormItem>
      </ElForm>
      <template #footer>
        <ElButton :disabled="disabling" @click="disableDialog = false">取消</ElButton>
        <ElButton type="danger" :loading="disabling" @click="submitDisable">停用</ElButton>
      </template>
    </ElDialog>
  </section>
</template>

<style scoped>
.security-page {
  max-width: 880px;
  margin: 0 auto;
  padding: 24px 20px 48px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.security-page__header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}

.security-page__header h1 {
  margin: 0 0 4px;
  font-size: 22px;
}

.security-page__header p {
  margin: 0;
  font-size: 13px;
  color: var(--ha-text-secondary);
}

.security-card {
  padding: 20px;
  background: var(--ha-panel);
  border: 1px solid var(--ha-border);
  border-radius: var(--ha-radius);
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.security-card h2 {
  margin: 0;
  font-size: 16px;
}

.security-card .el-alert {
  margin: 0;
}

.security-hint {
  margin: 0;
  font-size: 13px;
  color: var(--ha-text-secondary);
}

.mfa-status {
  display: flex;
  flex-wrap: wrap;
  gap: 12px 32px;
  margin: 0;
}

.mfa-status dt {
  font-size: 12px;
  color: var(--ha-text-secondary);
}

.mfa-status dd {
  margin: 4px 0 0;
  font-size: 14px;
}

.security-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.session-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.session {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 12px;
  border: 1px solid var(--ha-border);
  border-radius: 8px;
}

.session__main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.session__title {
  display: flex;
  align-items: center;
  gap: 8px;
}

.session__title code {
  font-size: 13px;
}

.session__meta {
  font-size: 12px;
  color: var(--ha-text-secondary);
}

.session__agent {
  font-size: 12px;
  color: var(--ha-text-secondary);
  max-width: 560px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (max-width: 640px) {
  .session__agent {
    max-width: 100%;
  }
}
</style>
