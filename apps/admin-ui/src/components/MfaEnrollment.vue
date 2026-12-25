<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { ElAlert, ElButton, ElInput, ElMessage } from 'element-plus'
import type { InputInstance } from 'element-plus'
import { api, ApiError } from '../api'
import { copyText } from '../clipboard'

/**
 * TOTP enrollment shared by the forced setup page and 安全. The secret is
 * shown once with an otpauth URI, then confirmation swaps it for ten recovery
 * codes that are displayed exactly once — the parent only navigates away when
 * the user confirms they saved them.
 */
const emit = defineEmits<{ done: [] }>()

const starting = ref(false)
const confirming = ref(false)
const secret = ref('')
const otpauthUri = ref('')
const code = ref('')
const codeInput = ref<InputInstance | null>(null)
const recoveryCodes = ref<string[]>([])
const errorMessage = ref('')

const inProgress = computed(() => secret.value !== '' && recoveryCodes.value.length === 0)
const finished = computed(() => recoveryCodes.value.length > 0)

/** Group the base32 secret in fours so it can be typed by hand without losing place. */
const groupedSecret = computed(() => secret.value.replace(/(.{4})/g, '$1 ').trim())

function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'mfa_unavailable') return '网关未配置凭据主密钥，两步验证暂不可用'
    if (error.code === 'mfa_already_enabled') return '两步验证已启用'
    if (error.code === 'invalid_code') return '验证码不正确，请确认验证器中的验证码与设备时间'
  }
  return '操作失败，请稍后重试'
}

async function start(): Promise<void> {
  if (starting.value) return
  errorMessage.value = ''
  starting.value = true
  try {
    const result = await api.mfaEnroll()
    secret.value = result.secret
    otpauthUri.value = result.otpauthUri
    await nextTick()
    codeInput.value?.focus()
  } catch (error) {
    errorMessage.value = errorText(error)
  } finally {
    starting.value = false
  }
}

async function copy(value: string): Promise<void> {
  const copied = await copyText(value)
  if (copied) {
    ElMessage.success('已复制')
  } else {
    ElMessage.warning('复制失败，请手动选择文本复制')
  }
}

async function confirm(): Promise<void> {
  if (confirming.value) return
  errorMessage.value = ''
  const normalized = code.value.replace(/\s+/g, '')
  if (!/^\d{6}$/.test(normalized)) {
    errorMessage.value = '请输入验证器中的 6 位验证码'
    codeInput.value?.focus()
    return
  }
  confirming.value = true
  try {
    const result = await api.mfaConfirm(normalized)
    recoveryCodes.value = result.recoveryCodes
    code.value = ''
  } catch (error) {
    errorMessage.value = errorText(error)
  } finally {
    confirming.value = false
  }
}

function cancel(): void {
  secret.value = ''
  otpauthUri.value = ''
  code.value = ''
  errorMessage.value = ''
}

async function copyAllCodes(): Promise<void> {
  await copy(recoveryCodes.value.join('\n'))
}
</script>

<template>
  <div class="mfa-enrollment">
    <el-alert
      v-if="errorMessage !== ''"
      :title="errorMessage"
      type="error"
      :closable="false"
      show-icon
    />

    <template v-if="finished">
      <el-alert
        title="两步验证已启用"
        description="恢复码只会显示这一次，请离线保存。每个恢复码只能使用一次。"
        type="success"
        :closable="false"
        show-icon
      />
      <ul class="recovery-codes" aria-label="恢复码">
        <li v-for="item in recoveryCodes" :key="item">
          <code>{{ item }}</code>
        </li>
      </ul>
      <div class="mfa-actions">
        <el-button @click="copyAllCodes">复制全部恢复码</el-button>
        <el-button type="primary" @click="emit('done')">我已保存恢复码，完成设置</el-button>
      </div>
      <p class="mfa-hint">保存好恢复码后再继续；离开后无法再次查看。</p>
    </template>

    <template v-else-if="inProgress">
      <ol class="mfa-steps">
        <li>
          <p class="mfa-step-title">在验证器 App 中添加账号</p>
          <p class="mfa-hint">
            使用 Google Authenticator、Microsoft Authenticator、1Password 等应用扫描下方链接，
            或手动输入密钥。算法 SHA1、6 位、30 秒。
          </p>
          <div class="secret-box">
            <code class="secret-value">{{ groupedSecret }}</code>
            <el-button size="small" @click="copy(secret)">复制密钥</el-button>
          </div>
          <div class="uri-row">
            <code class="uri-value" :title="otpauthUri">{{ otpauthUri }}</code>
            <el-button size="small" @click="copy(otpauthUri)">复制链接</el-button>
          </div>
        </li>
        <li>
          <p class="mfa-step-title">输入验证器显示的 6 位验证码</p>
          <el-input
            ref="codeInput"
            v-model="code"
            class="code-input"
            maxlength="6"
            inputmode="numeric"
            autocomplete="one-time-code"
            placeholder="000000"
            @keyup.enter="confirm"
          />
        </li>
      </ol>
      <div class="mfa-actions">
        <el-button type="primary" :loading="confirming" @click="confirm">确认启用</el-button>
        <el-button :disabled="confirming" @click="cancel">取消</el-button>
      </div>
    </template>

    <template v-else>
      <p class="mfa-hint">
        启用后，登录时需要输入验证器中的 6 位验证码；即使密码泄露，账号也仍然安全。
      </p>
      <el-button type="primary" :loading="starting" @click="start">开始设置</el-button>
    </template>
  </div>
</template>

<style scoped>
.mfa-enrollment {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.mfa-enrollment .el-alert {
  margin: 0;
}

.mfa-hint {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--ha-text-secondary);
}

.mfa-steps {
  margin: 0;
  padding-left: 20px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.mfa-step-title {
  margin: 0 0 6px;
  font-weight: 600;
}

.secret-box,
.uri-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 8px;
  padding: 8px 12px;
  background: var(--ha-bg);
  border: 1px solid var(--ha-border);
  border-radius: 8px;
}

.secret-value {
  flex: 1;
  font-size: 15px;
  letter-spacing: 1px;
  user-select: all;
  word-break: break-all;
}

.uri-value {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--ha-text-secondary);
  user-select: all;
}

.code-input {
  max-width: 180px;
}

.code-input :deep(input) {
  letter-spacing: 4px;
  font-size: 18px;
}

.mfa-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.recovery-codes {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 8px;
  margin: 0;
  padding: 12px;
  list-style: none;
  background: var(--ha-bg);
  border: 1px solid var(--ha-border);
  border-radius: 8px;
}

.recovery-codes code {
  font-size: 14px;
  letter-spacing: 1px;
  user-select: all;
}
</style>
