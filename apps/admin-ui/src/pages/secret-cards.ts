import type { SecretKind } from '../api'

export interface CardDef {
  kind: SecretKind
  title: string
  /** SSH 私钥与部署环境是多行内容。 */
  multiline: boolean
  limitLabel: string
  placeholder: string
  /** 简要说明：凭据用在哪。 */
  hint: string
  guide?: { heading: string; steps: string[] }
}

/** 顺序与设计稿一致：GitLab PAT、GitLab SSH、OAG、邮箱授权码、部署环境。 */
export const SECRET_CARDS: readonly CardDef[] = [
  {
    kind: 'gitlab-pat',
    title: 'GitLab 访问令牌 (PAT)',
    multiline: false,
    limitLabel: '4 KiB',
    placeholder: '粘贴 GitLab 个人访问令牌',
    hint: '用于 HTTPS 克隆与 API 访问',
    guide: {
      heading: '获取 PAT 的步骤',
      steps: [
        '登录 GitLab（git.example.com），点击右上角头像 → Preferences（偏好设置）。',
        '打开 Access Tokens（访问令牌），勾选 read_api 与 read_repository 权限。',
        '创建令牌后复制生成的字符串，粘贴到下方输入框。',
        '保存后克隆仓库会自动走 HTTPS。',
      ],
    },
  },
  {
    kind: 'gitlab-ssh-key',
    title: 'GitLab SSH 私钥',
    multiline: true,
    limitLabel: '32 KiB',
    placeholder: '粘贴 SSH 私钥（-----BEGIN ...-----）',
    hint: '用于 git@git.example.com: 形式的 SSH 克隆',
    guide: {
      heading: '配置 SSH 的步骤',
      steps: [
        '在终端执行 ssh-keygen -t ed25519 生成密钥对（一路回车即可）。',
        '把私钥文件（默认 ~/.ssh/id_ed25519）的内容粘贴到下方文本域。',
        '把公钥（~/.ssh/id_ed25519.pub）添加到 GitLab → Preferences → SSH Keys。',
        '保存后可直接用 git@git.example.com: 克隆仓库。',
      ],
    },
  },
  {
    kind: 'oag-pat',
    title: 'OAG 个人访问令牌',
    multiline: false,
    limitLabel: '4 KiB',
    placeholder: '粘贴 OAG 个人访问令牌',
    hint: '用于填报与查询 OAG 上线工单',
  },
  {
    kind: 'mail-authcode',
    title: '企业邮箱授权码',
    multiline: false,
    limitLabel: '4 KiB',
    placeholder: '粘贴企业邮箱授权码',
    hint: '用于网页邮箱接口与发信能力',
  },
  {
    kind: 'tencent-meeting-token',
    title: '腾讯会议 Token',
    multiline: false,
    limitLabel: '4 KiB',
    placeholder: '粘贴腾讯会议个人 Token',
    hint: '用于腾讯会议 skill：预约/查询会议、录制、转写与智能纪要',
    guide: {
      heading: '获取腾讯会议 Token',
      steps: [
        '打开 https://meeting.tencent.com/ai-skill 并登录腾讯会议企业账号。',
        '按页面提示创建或复制个人 Token（通常只展示一次）。',
        '粘贴到下方输入框并保存；token 会写入你的租户工作区，下一次腾讯会议操作生效。',
        'Token 代表你个人的会议权限，请勿分享给他人；离职或泄露时在该页面吊销。',
      ],
    },
  },
  {
    kind: 'deploy-env',
    title: '部署环境配置',
    multiline: true,
    limitLabel: '32 KiB',
    placeholder: 'KEY=VALUE，每行一个',
    hint: '部署脚本读取的环境变量，不会回显',
  },
]

/** The GitLab pair is presented in tabs; everything else follows in the grid. */
export const GITLAB_KINDS: readonly SecretKind[] = ['gitlab-pat', 'gitlab-ssh-key']

export function cardFor(kind: SecretKind): CardDef {
  const found = SECRET_CARDS.find((card) => card.kind === kind)
  if (found === undefined) throw new Error(`missing card definition for ${kind}`)
  return found
}
