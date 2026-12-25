import { expect, test } from 'vitest'
import {
  InvalidSecretValueError,
  MANAGED_BEGIN,
  MANAGED_END,
  ManagedBlockError,
  buildManagedFiles,
  mergeGitCredentials,
  mergeKnownHosts,
  mergeManagedBlock,
  validateSecretValue,
} from '../src/secrets/managed-files'
import { buildTar, extractSingleFile } from '../src/secrets/tar'
import type { ManagedFile } from '../src/secrets/managed-files'

const ALL_VALUES = {
  'oag-pat': 'oag-token-value',
  'gitlab-pat': 'glpat-abc',
  'gitlab-ssh-key': 'PRIVATE-KEY-CONTENT',
  'mail-authcode': 'auth-code',
  'tencent-meeting-token': 'meeting-token-value',
  'deploy-env': 'JUMP_HOST=cm-105\nTOTP_SECRET=xyz\n',
} as const

function contentOf(files: ManagedFile[], path: string): string {
  const file = files.find((f) => f.path === path)
  if (file === undefined) throw new Error(`missing managed file ${path}`)
  return file.content
}

interface TarEntry {
  name: string
  mode: number
  uid: number
  gid: number
  size: number
  type: string
  body: Buffer
}

function readString(block: Buffer, offset: number, length: number): string {
  const raw = block.subarray(offset, offset + length)
  const end = raw.indexOf(0)
  return raw.subarray(0, end === -1 ? raw.length : end).toString('utf8')
}

function readOctal(block: Buffer, offset: number, length: number): number {
  return parseInt(readString(block, offset, length).trim(), 8)
}

/** 独立解析 tar，避免用被测实现验证自己。 */
function parseTar(tar: Buffer): TarEntry[] {
  const entries: TarEntry[] = []
  let offset = 0
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break

    // 校验和：计算时把 checksum 字段当空格。
    const stored = readOctal(header, 148, 8)
    let sum = 0
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : (header[i] ?? 0)
    expect(sum).toBe(stored)

    const size = readOctal(header, 124, 12)
    const bodyStart = offset + 512
    const bodyEnd = bodyStart + size
    entries.push({
      name: readString(header, 0, 100),
      mode: readOctal(header, 100, 8),
      uid: readOctal(header, 108, 8),
      gid: readOctal(header, 116, 8),
      size,
      type: readString(header, 156, 1),
      body: tar.subarray(bodyStart, bodyEnd),
    })
    offset = bodyStart + Math.ceil(size / 512) * 512
  }
  return entries
}

const MANAGED_PATHS = [
  '.oag-token',
  '.git-credentials',
  '.gitconfig',
  '.ssh/hundred-artisans',
  '.ssh/config',
  '.ssh/known_hosts',
  '.config/hundred-artisans/mail.env',
  '.claude/skills/team-report/env.local.sh',
  '.config/hundred-artisans/tencent-meeting.token',
  '.enterprise-deploy.env',
]

test('all six kinds land on the documented paths in order', () => {
  const files = buildManagedFiles(ALL_VALUES)
  expect(files.map((f) => f.path)).toEqual(MANAGED_PATHS)
  expect(files.every((f) => f.mode === 0o600)).toBe(true)

  expect(contentOf(files, '.oag-token')).toContain('oag-token-value')
  expect(contentOf(files, '.git-credentials')).toMatch(/^https:\/\/oauth2:.+@git\.example\.com\n$/)
  expect(contentOf(files, '.gitconfig')).toContain('helper = store')
  expect(contentOf(files, '.gitconfig')).not.toContain('insteadOf')
  expect(contentOf(files, '.ssh/hundred-artisans')).toBe('PRIVATE-KEY-CONTENT\n')
  expect(contentOf(files, '.ssh/config')).toContain('IdentityFile ~/.ssh/hundred-artisans')
  expect(contentOf(files, '.ssh/config')).toContain('IdentitiesOnly yes')
  expect(contentOf(files, '.ssh/config')).toContain('StrictHostKeyChecking yes')
  expect(contentOf(files, '.ssh/known_hosts')).toBe(
    'git.example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIZmFrZSBob3N0IGtleSBmb3IgZG9jcw\n',
  )
  expect(contentOf(files, '.config/hundred-artisans/mail.env')).toContain('MAIL_AUTHCODE')
  expect(contentOf(files, '.claude/skills/team-report/env.local.sh')).toBe(
    '[ -f "$HOME/.config/hundred-artisans/mail.env" ] && . "$HOME/.config/hundred-artisans/mail.env"\n',
  )
  expect(contentOf(files, '.config/hundred-artisans/tencent-meeting.token')).toBe('meeting-token-value\n')
  expect(contentOf(files, '.enterprise-deploy.env')).toBe(ALL_VALUES['deploy-env'])
})

test('every managed path is emitted even when all kinds are absent', () => {
  const files = buildManagedFiles({})
  expect(files.map((f) => f.path)).toEqual(MANAGED_PATHS)
  expect(files.every((f) => f.content === '')).toBe(true)
  expect(files.every((f) => f.mode === 0o600)).toBe(true)
})

test('PAT alone rewrites SSH remotes to HTTPS', () => {
  const files = buildManagedFiles({ 'gitlab-pat': 'glpat-abc' })
  const gitconfig = contentOf(files, '.gitconfig')
  expect(gitconfig).toContain('helper = store')
  expect(gitconfig).toContain('[url "https://git.example.com/"]')
  expect(gitconfig).toContain('insteadOf = git@git.example.com:')
  // 未提供的 SSH 落点仍存在，但为空（清除语义）。
  expect(contentOf(files, '.ssh/hundred-artisans')).toBe('')
  expect(contentOf(files, '.ssh/config')).toBe('')
  expect(contentOf(files, '.ssh/known_hosts')).toBe('')
})

test('PAT and SSH together: SSH wins, no insteadOf rewrite', () => {
  const files = buildManagedFiles({
    'gitlab-pat': 'glpat-abc',
    'gitlab-ssh-key': 'ssh-key',
  })
  const gitconfig = contentOf(files, '.gitconfig')
  expect(gitconfig).not.toContain('insteadOf')
  expect(contentOf(files, '.ssh/hundred-artisans')).toBe('ssh-key\n')
  expect(contentOf(files, '.ssh/config')).toContain('StrictHostKeyChecking yes')
})

test('PAT with whitespace or control characters is rejected', () => {
  for (const value of ['a b', 'a\tb', 'a\nb', 'a\rb', 'a\0b', 'a b']) {
    expect(() => buildManagedFiles({ 'gitlab-pat': value })).toThrow(InvalidSecretValueError)
  }
})

test('Tencent Meeting token with whitespace or control characters is rejected', () => {
  for (const value of ['a b', 'a\tb', 'a\nb', 'a\rb', 'a\0b']) {
    expect(() => buildManagedFiles({ 'tencent-meeting-token': value })).toThrow(
      InvalidSecretValueError,
    )
  }
})

test('only the provided kinds have content', () => {
  const files = buildManagedFiles({ 'mail-authcode': 'auth-code' })
  expect(files.map((f) => f.path)).toEqual(MANAGED_PATHS)
  expect(contentOf(files, '.config/hundred-artisans/mail.env')).toContain('MAIL_AUTHCODE')
  expect(contentOf(files, '.claude/skills/team-report/env.local.sh')).not.toBe('')
  for (const path of ['.oag-token', '.git-credentials', '.gitconfig', '.ssh/hundred-artisans', '.ssh/config', '.ssh/known_hosts', '.config/hundred-artisans/tencent-meeting.token', '.enterprise-deploy.env']) {
    expect(contentOf(files, path)).toBe('')
  }
})

test('mergeManagedBlock preserves existing user content', () => {
  const merged = mergeManagedBlock('# mine\ninclude x\n', '[credential]\n\thelper = store')
  const lines = merged.split('\n')
  expect(lines[0]).toBe('# mine')
  expect(lines[1]).toBe('include x')
  expect(merged).toContain(MANAGED_BEGIN)
  expect(merged).toContain('helper = store')
  expect(merged).toContain(MANAGED_END)
  // 追加在用户内容之后，且仍以换行结尾。
  expect(merged.endsWith('\n')).toBe(true)
})

test('mergeManagedBlock replaces an existing managed block idempotently', () => {
  const first = mergeManagedBlock('# mine\n', 'old')
  const second = mergeManagedBlock(first, 'new')
  expect(second).toContain('# mine')
  expect(second).not.toContain('old')
  expect(second).toContain('new')
  expect(mergeManagedBlock(second, 'new')).toBe(second)
  expect(second.match(new RegExp(MANAGED_BEGIN, 'g'))).toHaveLength(1)
  expect(second.match(new RegExp(MANAGED_END, 'g'))).toHaveLength(1)
})

test('empty body removes the managed block', () => {
  const merged = mergeManagedBlock('# mine\n', 'body')
  expect(mergeManagedBlock(merged, '')).toBe('# mine\n')
})

test('user content after the managed block survives replacement and removal', () => {
  const withTail = `${MANAGED_BEGIN}\nold\n${MANAGED_END}\n[alias]\n\tco = checkout\n`
  const replaced = mergeManagedBlock(withTail, 'new')
  expect(replaced).toContain('new')
  expect(replaced).not.toContain('old')
  expect(replaced).toContain('[alias]')
  expect(replaced).toContain('co = checkout')
  expect(replaced.endsWith('co = checkout\n')).toBe(true)

  const removed = mergeManagedBlock(withTail, '')
  expect(removed).not.toContain(MANAGED_BEGIN)
  expect(removed).not.toContain(MANAGED_END)
  expect(removed).toBe('[alias]\n\tco = checkout\n')
})

test('corrupt managed markers fail closed', () => {
  const beginOnly = `# mine\n${MANAGED_BEGIN}\nold\n`
  expect(() => mergeManagedBlock(beginOnly, 'x')).toThrow('corrupt')
  expect(() => mergeManagedBlock(beginOnly, 'x')).toThrow(ManagedBlockError)

  const endOnly = `# mine\n${MANAGED_END}\n`
  expect(() => mergeManagedBlock(endOnly, 'x')).toThrow('corrupt')

  const reversed = `# mine\n${MANAGED_END}\nold\n${MANAGED_BEGIN}\n`
  expect(() => mergeManagedBlock(reversed, 'x')).toThrow('corrupt')

  const duplicated = `# mine\n${MANAGED_BEGIN}\na\n${MANAGED_END}\n${MANAGED_BEGIN}\nb\n${MANAGED_END}\n`
  expect(() => mergeManagedBlock(duplicated, 'x')).toThrow('corrupt')
})

test('mergeGitCredentials keeps third-party credentials and manages only the GitLab host', () => {
  const existing =
    'https://user:{{FAKE_GITHUB_TOKEN}}@github.com\nhttps://oauth2:{{FAKE_OLD_PAT}}@git.example.com\n'
  const managed = 'https://oauth2:{{FAKE_NEW_PAT}}@git.example.com\n'

  const merged = mergeGitCredentials(existing, managed)
  expect(merged).toContain('https://user:{{FAKE_GITHUB_TOKEN}}@github.com')
  expect(merged).toContain('https://oauth2:{{FAKE_NEW_PAT}}@git.example.com')
  expect(merged).not.toContain('{{FAKE_OLD_PAT}}')
  expect(merged.match(/@git\.example\.com/g)).toHaveLength(1)

  // 再次 apply 是幂等的：托管行被替换而不是重复。
  const again = mergeGitCredentials(merged, managed)
  expect(again).toBe(merged)
  expect(again.match(/@git\.example\.com/g)).toHaveLength(1)

  // 清除 PAT：只删除托管行，第三方行保留。
  expect(mergeGitCredentials(merged, '')).toBe('https://user:{{FAKE_GITHUB_TOKEN}}@github.com\n')
  // 原本只有托管行时清除得到空文件。
  expect(mergeGitCredentials(managed, '')).toBe('')
})

test('mergeGitCredentials matches the host field exactly, not by prefix', () => {
  const existing = 'https://user:{{FAKE_NEAR_HOST_TOKEN}}@git.example.com0\nowner-token\n'
  const body = 'https://oauth2:{{FAKE_NEW_GITLAB_PAT}}@git.example.com\n'

  const merged = mergeGitCredentials(existing, body)
  expect(merged).toContain('https://user:{{FAKE_NEAR_HOST_TOKEN}}@git.example.com0')
  expect(merged).toContain('owner-token')
  expect(merged).toContain('https://oauth2:{{FAKE_NEW_GITLAB_PAT}}@git.example.com')
  expect(mergeGitCredentials(merged, '')).toBe(
    'https://user:{{FAKE_NEAR_HOST_TOKEN}}@git.example.com0\nowner-token\n',
  )
})

test('mergeKnownHosts keeps other hosts and manages only the GitLab host key', () => {
  const existing =
    'example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample\ngit.example.com ssh-ed25519 oldkey\n'
  const managed = 'git.example.com ssh-ed25519 {{FAKE_HOST_KEY}}\n'

  const merged = mergeKnownHosts(existing, managed)
  expect(merged).toContain('example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample')
  expect(merged).not.toContain('oldkey')
  expect(merged.split('\n').filter((line) => line.startsWith('git.example.com '))).toHaveLength(1)
  expect(mergeKnownHosts(merged, managed)).toBe(merged)

  // 没有 SSH 私钥：只删托管行，用户其它 host key 原样保留。
  expect(mergeKnownHosts(merged, '')).toBe(
    'example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample\n',
  )
  expect(mergeKnownHosts(managed, '')).toBe('')
})

test('validateSecretValue rejects PAT whitespace and accepts valid kinds', () => {
  expect(() => validateSecretValue('gitlab-pat', 'a b')).toThrow(InvalidSecretValueError)
  expect(() => validateSecretValue('gitlab-pat', 'a\nb')).toThrow(InvalidSecretValueError)
  expect(() => validateSecretValue('gitlab-pat', 'a\rb')).toThrow(InvalidSecretValueError)
  expect(() => validateSecretValue('gitlab-pat', 'a\0b')).toThrow(InvalidSecretValueError)
  expect(() => validateSecretValue('gitlab-pat', '')).toThrow(InvalidSecretValueError)
  expect(() => validateSecretValue('gitlab-ssh-key', 'not a key')).toThrow(InvalidSecretValueError)
  expect(() => validateSecretValue('gitlab-ssh-key', '-----BEGIN OPENSSH PRIVATE KEY-----\nx\n')).not.toThrow()
  expect(() => validateSecretValue('oag-pat', 'token-with-dashes')).not.toThrow()
  expect(() => validateSecretValue('deploy-env', 'A=1\nB=2\n')).not.toThrow()
})

test('buildTar writes USTAR headers with uid/gid 10001, dirs 0700, files 0600', () => {
  const files = buildManagedFiles(ALL_VALUES)
  const tar = buildTar(files)
  expect(tar.length % 512).toBe(0)

  const entries = parseTar(tar)
  const dirs = entries.filter((e) => e.type === '5')
  const regular = entries.filter((e) => e.type === '0')

  expect(regular.map((e) => e.name).sort()).toEqual(files.map((f) => f.path).sort())
  expect(regular.every((e) => e.uid === 10001 && e.gid === 10001)).toBe(true)
  expect(regular.every((e) => e.mode === 0o600)).toBe(true)
  expect(dirs.every((e) => e.uid === 10001 && e.gid === 10001)).toBe(true)
  expect(dirs.every((e) => e.mode === 0o700)).toBe(true)
  expect(dirs.every((e) => e.name.endsWith('/'))).toBe(true)
  expect(dirs.map((e) => e.name).sort()).toEqual(
    [
      '.claude/',
      '.claude/skills/',
      '.claude/skills/team-report/',
      '.config/',
      '.config/hundred-artisans/',
      '.ssh/',
    ].sort(),
  )

  const byName = new Map(regular.map((e) => [e.name, e.body.toString('utf8')]))
  expect(byName.get('.oag-token')).toBe(contentOf(files, '.oag-token'))
  expect(byName.get('.enterprise-deploy.env')).toBe(ALL_VALUES['deploy-env'])

  // 结尾两个空块。
  expect(tar.subarray(-1024).every((byte) => byte === 0)).toBe(true)
})

test('extractSingleFile returns the only regular file', () => {
  const tar = buildTar([
    { path: '.ssh/config', content: 'Host git.example.com\n', mode: 0o600 },
  ])
  expect(extractSingleFile(tar)).toEqual({ name: '.ssh/config', body: 'Host git.example.com\n' })
  expect(extractSingleFile(buildTar([]))).toBeNull()
})

test('extractSingleFile rejects multiple files, oversized files and garbage', () => {
  const two = buildTar([
    { path: '.gitconfig', content: 'a', mode: 0o600 },
    { path: '.ssh/config', content: 'b', mode: 0o600 },
  ])
  expect(() => extractSingleFile(two)).toThrow()

  const oversized = buildTar([
    { path: '.gitconfig', content: 'x'.repeat(256 * 1024 + 1), mode: 0o600 },
  ])
  expect(() => extractSingleFile(oversized)).toThrow(/256/)

  expect(() => extractSingleFile(Buffer.alloc(513))).toThrow()
  expect(() => extractSingleFile(Buffer.alloc(512, 1))).toThrow()
})

/** 篡改首个条目的 typeflag/name 并重算校验和，用于构造异常归档。 */
function patchFirstEntry(tar: Buffer, patch: { type?: string; name?: string }): Buffer {
  const copy = Buffer.from(tar)
  if (patch.type !== undefined) copy[156] = patch.type.charCodeAt(0)
  if (patch.name !== undefined) {
    copy.fill(0, 0, 100)
    copy.write(patch.name, 0, 100, 'utf8')
  }
  copy.fill(0x20, 148, 156)
  let sum = 0
  for (let i = 0; i < 512; i++) sum += copy[i] ?? 0
  copy.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return copy
}

test('buildTar rejects unsafe paths', () => {
  for (const path of ['../x', '/abs', 'a\\b', 'a//b', '']) {
    expect(() => buildTar([{ path, content: 'x', mode: 0o600 }]), path).toThrow()
  }
})

test('extractSingleFile validates entry names with the writer rules', () => {
  const tar = buildTar([{ path: '.gitconfig', content: 'x', mode: 0o600 }])
  for (const name of ['../x', '/abs', 'a\\b', 'a//b']) {
    expect(() => extractSingleFile(patchFirstEntry(tar, { name })), name).toThrow()
  }
})

test('extractSingleFile rejects symlinks and truncated archives', () => {
  const tar = buildTar([{ path: '.gitconfig', content: 'x', mode: 0o600 }])
  expect(() => extractSingleFile(patchFirstEntry(tar, { type: '2' }))).toThrow(/not a regular file/)

  const longBody = buildTar([{ path: '.gitconfig', content: 'x'.repeat(600), mode: 0o600 }])
  // 512 头 + 第一个 512 数据块，第二个数据块被截断。
  expect(() => extractSingleFile(longBody.subarray(0, 1024))).toThrow()
  expect(() => extractSingleFile(longBody.subarray(0, 1000))).toThrow()
})
