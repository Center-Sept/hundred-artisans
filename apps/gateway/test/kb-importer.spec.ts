import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  contentHash,
  deriveTitle,
  parseFrontmatter,
  relativeImportPath,
  scanSensitive,
  walkMarkdownFiles,
} from '../src/kb/importer'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hundred-artisans-kb-import-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('parseFrontmatter', () => {
  it('reads title/summary/tags and strips the delimiters', () => {
    const parsed = parseFrontmatter(
      ['---', 'title: "导入指南"', 'summary: 给新同学的说明', 'tags: guide, 入门', '---', '', '# 正文', '内容'].join('\n'),
    )

    expect(parsed.title).toBe('导入指南')
    expect(parsed.summary).toBe('给新同学的说明')
    expect(parsed.tags).toEqual(['guide', '入门'])
    expect(parsed.body.startsWith('# 正文')).toBe(true)
  })

  it('treats plain markdown and unclosed frontmatter as body', () => {
    expect(parseFrontmatter('# 标题\n正文').body).toBe('# 标题\n正文')
    const unclosed = '---\ntitle: x\n正文'
    expect(parseFrontmatter(unclosed).body).toBe(unclosed)
    expect(parseFrontmatter(unclosed).title).toBeUndefined()
  })

  it('ignores unknown keys and malformed lines', () => {
    const parsed = parseFrontmatter('---\nnot a pair\nauthor: someone\ntitle: 标题\n---\n正文')
    expect(parsed.title).toBe('标题')
    expect(parsed.body).toBe('正文')
  })
})

describe('deriveTitle', () => {
  it('prefers the first level-one heading', () => {
    expect(deriveTitle('intro\n# 真正标题\n正文', '/docs/fallback.md')).toBe('真正标题')
  })

  it('falls back to the file name when there is no heading', () => {
    expect(deriveTitle('正文', '/docs/team-guide.markdown')).toBe('team-guide')
  })
})

describe('scanSensitive', () => {
  it('reports hit types without leaking the matched value', () => {
    const secretValue = 'super-secret-value-123'
    const hits = scanSensitive(`deploy\npassword=${secretValue}\n`)
    const serialized = JSON.stringify(hits)

    expect(hits.map((hit) => hit.type)).toContain('secret-assignment')
    expect(serialized).not.toContain(secretValue)
  })

  it('detects private keys, authorization headers and cloud keys', () => {
    expect(scanSensitive('-----BEGIN OPENSSH PRIVATE KEY-----').map((hit) => hit.type)).toContain(
      'private-key',
    )
    expect(scanSensitive('Authorization: Bearer abc.def').map((hit) => hit.type)).toContain(
      'authorization-header',
    )
    expect(scanSensitive('key = AKIAIOSFODNN7EXAMPLE').map((hit) => hit.type)).toContain(
      'aws-access-key',
    )
  })

  it('passes ordinary documentation', () => {
    expect(scanSensitive('# 发信限频\n管理员可以在策略中心调整阈值。')).toEqual([])
  })
})

describe('walkMarkdownFiles', () => {
  it('collects markdown recursively, skips hidden dirs and non-markdown files', () => {
    const dir = makeTempDir()
    mkdirSync(join(dir, 'nested'))
    mkdirSync(join(dir, '.git'))
    writeFileSync(join(dir, 'b.md'), '# B')
    writeFileSync(join(dir, 'a.markdown'), '# A')
    writeFileSync(join(dir, 'nested', 'c.md'), '# C')
    writeFileSync(join(dir, 'nested', 'ignored.txt'), 'x')
    writeFileSync(join(dir, '.git', 'hidden.md'), 'x')

    const files = walkMarkdownFiles(dir).map((file) => relativeImportPath(dir, file))

    expect(files).toEqual(['a.markdown', 'b.md', 'nested/c.md'])
    expect(files.some((file) => file.includes('.git'))).toBe(false)
  })
})

describe('contentHash', () => {
  it('is stable for the same body and changes with content', () => {
    expect(contentHash('正文')).toBe(contentHash('正文'))
    expect(contentHash('正文')).not.toBe(contentHash('正文二'))
    expect(contentHash('正文')).toMatch(/^[a-f0-9]{64}$/)
  })
})
