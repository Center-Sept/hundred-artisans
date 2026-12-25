import MarkdownIt from 'markdown-it'
import sanitizeHtml from 'sanitize-html'

/**
 * Markdown 渲染（唯一允许产出 HTML 的入口）。
 *
 * 两道防线：
 * 1. markdown-it 关闭 raw HTML（`html: false`）：正文里的 `<script>` 等标签
 *    被当普通文本转义，而不是原样输出。
 * 2. sanitize-html 白名单：即使未来有人打开 markdown-it 的 html 选项，脚本、
 *    iframe、SVG、事件属性（onerror 等）、`javascript:`/`data:` 链接也会被清除。
 *
 * 图片只允许 https 外链（本期不做上传），统一加 `loading="lazy"`；链接统一加
 * `rel="noopener noreferrer"`。站点相对路径允许通过。
 * 管理台对 `bodyHtml` 的 `v-html` 使用是唯一的例外，原因见
 * docs/runtime/knowledge-base.md「渲染与 XSS 边界」。
 */
const md = new MarkdownIt({
  html: false,
  linkify: false,
  breaks: false,
  typographer: false,
})

const SANITIZE_OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'p',
    'br',
    'hr',
    'ul',
    'ol',
    'li',
    'blockquote',
    'pre',
    'code',
    'table',
    'thead',
    'tbody',
    'tr',
    'th',
    'td',
    'a',
    'img',
    'strong',
    'em',
    'del',
    'sup',
    'sub',
  ],
  allowedAttributes: {
    a: ['href', 'title', 'rel'],
    img: ['src', 'alt', 'title', 'loading'],
    code: ['class'],
    pre: ['class'],
    th: ['align'],
    td: ['align'],
  },
  allowedSchemes: ['http', 'https'],
  // 图片只收 https；相对路径（无 scheme）本身允许。
  allowedSchemesByTag: { img: ['https'] },
  // 协议相对地址（//evil.example）会被当成外站，直接拒绝。
  allowProtocolRelative: false,
  disallowedTagsMode: 'discard',
  transformTags: {
    a: (tagName, attribs) => ({
      tagName,
      attribs: { ...attribs, rel: 'noopener noreferrer' },
    }),
    img: (tagName, attribs) => ({
      tagName,
      attribs: { ...attribs, loading: 'lazy' },
    }),
  },
}

/** Markdown 原文 → 消毒后的 HTML 片段。 */
export function renderMarkdown(body: string): string {
  return sanitizeHtml(md.render(body), SANITIZE_OPTIONS)
}
