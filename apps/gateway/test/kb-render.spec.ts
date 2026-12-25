import { expect, test } from 'vitest'
import { renderMarkdown } from '../src/kb/render'

test('markdown renders common blocks and keeps tables/code', () => {
  const html = renderMarkdown(
    ['# 标题', '', '- 一', '- 二', '', '```js', 'const x = 1', '```', '', '| a | b |', '| - | - |', '| 1 | 2 |'].join(
      '\n',
    ),
  )
  expect(html).toContain('<h1>标题</h1>')
  expect(html).toContain('<ul>')
  expect(html).toContain('<pre><code class="language-js">')
  expect(html).toContain('<table>')
})

test('raw HTML and XSS payloads are neutralised', () => {
  const html = renderMarkdown(
    [
      '<script>alert(1)</script>',
      '<img src="x" onerror="alert(1)">',
      '<iframe src="https://evil.example"></iframe>',
      '<svg onload="alert(1)"></svg>',
      '<a href="data:text/html;base64,PHNjcmlwdD4=">点我</a>',
      '[坏链接](javascript:alert(1))',
      '![坏图](javascript:alert(2))',
      '![数据图](data:image/png;base64,AAAA)',
    ].join('\n'),
  )
  expect(html).not.toContain('<script')
  expect(html).not.toContain('<iframe')
  expect(html).not.toContain('<svg')
  // 危险 scheme 只允许以转义文本出现，绝不能进入真实标签的 href/src。
  expect(html).not.toMatch(/<a\b[^>]*href="javascript:/)
  expect(html).not.toMatch(/<a\b[^>]*href="data:/)
  expect(html).not.toMatch(/<img\b[^>]*src="javascript:/)
  expect(html).not.toMatch(/<img\b[^>]*src="data:/)
  // 原始标签被当普通文本转义，而不是执行。
  expect(html).toContain('&lt;script&gt;')
})

test('external links get rel=noopener and https images get lazy loading', () => {
  const html = renderMarkdown(
    ['[外链](https://example.com)', '', '![图](https://example.com/a.png)', '', '![相对图](./a.png)'].join(
      '\n',
    ),
  )
  expect(html).toContain('href="https://example.com"')
  expect(html).toContain('rel="noopener noreferrer"')
  expect(html).toContain('src="https://example.com/a.png"')
  expect(html).toContain('loading="lazy"')
  expect(html).toContain('src="./a.png"')
})
