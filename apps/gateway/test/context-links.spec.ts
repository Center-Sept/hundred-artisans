import { describe, expect, test } from 'vitest'
import {
  buildGraph,
  extractLinkTargets,
  extractLinks,
  rewriteLinks,
} from '../src/context/links.js'

describe('extractLinkTargets', () => {
  test('reads full ids, aliases and deduplicates', () => {
    const body = [
      '先看 [[system/workspace]] 和 [[system/tool-contracts|工具契约]]。',
      '再看一次 [[system/workspace]]。',
    ].join('\n')
    const result = extractLinkTargets(body)
    expect(result.valid).toEqual(['system/workspace', 'system/tool-contracts'])
    expect(result.invalid).toEqual([])
  })

  test('shorthand and malformed ids are invalid (no cross-scope ambiguity)', () => {
    const result = extractLinkTargets(
      '[[workspace]] [[system/Bad_Slug]] [[role/0/x]] [[user/1/x|别名]] [[role/7/x]]',
    )
    expect(result.valid).toEqual(['user/1/x', 'role/7/x'])
    expect(result.invalid).toEqual(['workspace', 'system/Bad_Slug', 'role/0/x'])
  })

  test('extractLinks keeps the legacy valid-only shape', () => {
    expect(extractLinks('[[system/a]] [[nope]]')).toEqual(['system/a'])
  })
})

describe('rewriteLinks', () => {
  const context = {
    isVisible: (id: string) => id === 'system/workspace',
    titleOf: (id: string) => (id === 'system/hidden' ? '隐藏笔记' : undefined),
  }

  test('keeps links to visible notes verbatim, including the alias', () => {
    const body = '见 [[system/workspace]] 与 [[system/workspace|工作区]]。'
    expect(rewriteLinks(body, context)).toBe(body)
  })

  test('downgrades invisible targets to alias, then title, then the raw id', () => {
    expect(rewriteLinks('[[user/2/secret|别人的笔记]]', context)).toBe('别人的笔记')
    expect(rewriteLinks('[[system/hidden]]', context)).toBe('隐藏笔记')
    expect(rewriteLinks('[[user/2/secret]]', context)).toBe('user/2/secret')
  })

  test('illegal ids never survive as links', () => {
    expect(rewriteLinks('[[workspace]]', context)).toBe('workspace')
    expect(rewriteLinks('[[workspace|工作区]]', context)).toBe('工作区')
  })
})

describe('buildGraph', () => {
  test('records links and backlinks, creating forward entries for unknown targets', () => {
    const graph = buildGraph([
      { id: 'system/a', body: '到 [[system/b]] 和 [[system/missing]]' },
      { id: 'system/b', body: '回到 [[system/a]]，再 [[system/a]]' },
    ])
    expect(graph.links).toEqual({
      'system/a': ['system/b', 'system/missing'],
      'system/b': ['system/a'],
    })
    expect(graph.backlinks['system/a']).toEqual(['system/b'])
    expect(graph.backlinks['system/b']).toEqual(['system/a'])
    expect(graph.backlinks['system/missing']).toEqual(['system/a'])
  })
})
