/**
 * 知识库批量导入的内容预处理：Markdown 发现、frontmatter、指纹与敏感信息扫描。
 *
 * 这里只放无状态的纯函数（目录遍历除外），参数解析、写库与审计在 CLI 里：
 * - 仅处理 `.md` / `.markdown`，单文件 ≤ 256KB；
 * - 敏感信息扫描只返回命中「类型」，绝不返回命中值——报告会被贴进工单与聊天；
 * - 幂等键是 `import_source + import_path`，指纹默认取正文的 sha256。
 */
import { createHash } from 'node:crypto'
import { readdirSync, statSync } from 'node:fs'
import { basename, join, relative, sep } from 'node:path'

export const KB_IMPORT_MAX_FILE_BYTES = 256 * 1024

export interface KbImportFrontmatter {
  title?: string
  summary?: string
  tags?: string[]
  body: string
}

export interface SensitiveHit {
  /** 命中类别（不含命中值）。 */
  type: string
}

const SENSITIVE_PATTERNS: Array<{ type: string; pattern: RegExp }> = [
  { type: 'private-key', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { type: 'authorization-header', pattern: /^\s*Authorization\s*:\s*\S+/im },
  {
    type: 'secret-assignment',
    pattern:
      /\b(?:password|passwd|pwd|token|secret|api[_-]?key|access[_-]?key|private[_-]?key)\b\s*[:=]\s*[^\s"'`]+/i,
  },
  { type: 'aws-access-key', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { type: 'openai-key', pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
]

/** 命中即拒绝写入该文件；返回值只含类别，便于汇总而不泄露内容。 */
export function scanSensitive(content: string): SensitiveHit[] {
  const hits: SensitiveHit[] = []
  for (const { type, pattern } of SENSITIVE_PATTERNS) {
    if (pattern.test(content)) hits.push({ type })
  }
  return hits
}

export function contentHash(body: string): string {
  return createHash('sha256').update(body, 'utf8').digest('hex')
}

function unquote(value: string): string {
  if (value.length >= 2) {
    const quote = value[0]
    if ((quote === '"' || quote === "'") && value[value.length - 1] === quote) {
      return value.slice(1, -1)
    }
  }
  return value
}

/**
 * 解析可选的 frontmatter：只认 title / summary / tags 三个标量字段，其余键忽略。
 * 没有闭合分隔线时按普通正文处理，不报错。
 */
export function parseFrontmatter(raw: string): KbImportFrontmatter {
  const text = raw.replace(/^﻿/, '')
  const lines = text.split('\n')
  if (lines[0]?.trim() !== '---') return { body: text }
  let end = -1
  for (let index = 1; index < lines.length; index++) {
    if (lines[index]?.trim() === '---') {
      end = index
      break
    }
  }
  if (end === -1) return { body: text }

  const meta = new Map<string, string>()
  for (const line of lines.slice(1, end)) {
    const match = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line)
    if (match === null) continue
    meta.set(match[1]!.toLowerCase(), match[2]!.trim())
  }

  const result: KbImportFrontmatter = {
    body: lines
      .slice(end + 1)
      .join('\n')
      .replace(/^\n+/, ''),
  }
  const title = meta.get('title')
  if (title !== undefined) result.title = unquote(title)
  const summary = meta.get('summary')
  if (summary !== undefined) result.summary = unquote(summary)
  const tags = meta.get('tags')
  if (tags !== undefined) {
    result.tags = tags
      .split(/[,，]/)
      .map((tag) => unquote(tag.trim()))
      .filter((tag) => tag !== '')
  }
  return result
}

/** 标题优先级：frontmatter → 首个一级标题 → 文件名（去扩展名）。 */
export function deriveTitle(body: string, filename: string): string {
  const heading = /^#\s+(.+)$/m.exec(body)
  if (heading !== null && heading[1]!.trim() !== '') return heading[1]!.trim()
  return basename(filename).replace(/\.(md|markdown)$/i, '')
}

/** 递归收集 Markdown 文件；跳过隐藏目录与 node_modules，按名称排序保证输出稳定。 */
export function walkMarkdownFiles(dir: string): string[] {
  const result: string[] = []
  const walk = (current: string): void => {
    const entries = readdirSync(current, { withFileTypes: true }).sort((left, right) =>
      left.name.localeCompare(right.name),
    )
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && /\.(md|markdown)$/i.test(entry.name)) result.push(full)
    }
  }
  walk(dir)
  return result
}

export function relativeImportPath(dir: string, file: string): string {
  return relative(dir, file).split(sep).join('/')
}

export function fileSize(file: string): number {
  return statSync(file).size
}
