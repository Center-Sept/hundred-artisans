/**
 * 模型自动路由策略（纯函数，零依赖，便于单测）。
 *
 * 输入是 OpenAI Chat Completions 的请求体，输出是具体模型 id 与决策原因。
 * 规则刻意保持可解释：先看有没有工具（= agent 循环），再看最后一条用户消息
 * 的意图关键词，最后看上下文规模。真正的模型强弱仍以实测为准，规则改这里即可。
 */

/** 可选模型。取网关实际原样服务的模型名（见 docs §5.1 的重定向说明）： */
export const AUTO_MODEL = 'auto'
export const LIGHT_MODEL = 'deepseek-v4.1-flash'
export const CODE_MODEL = 'qwen3.6-35b-fp8'
export const WRITE_MODEL = 'glm-5.3-flash'

/** 中文优先的关键词分组；命中即认为是「写作/文档」类任务。 */
const WRITING_RE = /文档|汇报|总结|方案|文案|邮件|写作|润色|翻译|PPT|演示|纪要|说明书|README|公告/i
/** 代码/排障类任务：通常会伴随工具调用，但纯问答也识别一下。 */
const CODE_RE = /代码|编译|报错|异常|堆栈|重构|接口|SQL|脚本|部署|排障|架构|设计模式|单元测试|bug|debug/i

/** 把一条 message 的 content 拍平成文本（兼容数组分片）。 */
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      if (typeof part === 'string') return part
      if (part && typeof part === 'object') {
        if (typeof part.text === 'string') return part.text
        if (typeof part.input_text === 'string') return part.input_text
      }
      return ''
    })
    .join(' ')
}

/** 粗略估算输入 token：CJK 按 1 字 1 token，其余按 4 字符 1 token。 */
export function estimateInputTokens(messages) {
  if (!Array.isArray(messages)) return 0
  let cjk = 0
  let other = 0
  for (const message of messages) {
    const text = textOf(message?.content)
    for (const ch of text) {
      // 基本 CJK 区段 + 全角标点；够用即可，不追求精确 tokenizer。
      if (ch.codePointAt(0) >= 0x2e80) cjk += 1
      else other += 1
    }
  }
  return Math.ceil(cjk + other / 4)
}

function hasImage(messages) {
  if (!Array.isArray(messages)) return false
  return messages.some(
    (message) =>
      Array.isArray(message?.content) &&
      message.content.some(
        (part) =>
          part &&
          typeof part === 'object' &&
          (part.type === 'image_url' || part.type === 'input_image' || part.image_url !== undefined),
      ),
  )
}

/**
 * 选择具体模型。
 * @param {object} body OpenAI 请求体
 * @param {{ longContextTokens?: number, codeTokens?: number }} [options]
 * @returns {{ model: string, reason: string, inputTokens: number, tools: number }}
 */
export function chooseModel(body, options = {}) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const tools = Array.isArray(body?.tools) ? body.tools : []
  const longContextTokens = options.longContextTokens ?? 60_000
  const codeTokens = options.codeTokens ?? 24_000

  const inputTokens = estimateInputTokens(messages)
  const lastUser = [...messages].reverse().find((message) => message?.role === 'user')
  const lastText = textOf(lastUser?.content)
  const toolMessages = messages.filter((message) => message?.role === 'tool').length

  // 图片请求：统一走默认轻模型（deepseek-v4.1-flash，读图实测通过）；其余模型
  // 2026-12-14 实测也能读图，reason 保留 image-unverified 作为历史标签。
  if (hasImage(messages)) {
    return { model: LIGHT_MODEL, reason: 'image-unverified', inputTokens, tools: tools.length }
  }

  // 多轮工具循环或带工具的大任务：交给更擅长 agentic coding 的模型。
  if (tools.length > 0 && (toolMessages >= 4 || messages.length >= 10 || inputTokens >= codeTokens)) {
    return { model: CODE_MODEL, reason: 'agent-loop', inputTokens, tools: tools.length }
  }

  // 超长上下文：优先用长上下文表现更稳的模型（当前均为 131k，规则保留可调）。
  if (inputTokens >= longContextTokens) {
    return { model: CODE_MODEL, reason: 'long-context', inputTokens, tools: tools.length }
  }

  // 写作/文档类：中文写作交给 glm。
  if (WRITING_RE.test(lastText) && !CODE_RE.test(lastText)) {
    return { model: WRITE_MODEL, reason: 'writing', inputTokens, tools: tools.length }
  }

  // 明确的代码/排障问句（即使没有工具调用）。
  if (CODE_RE.test(lastText)) {
    return { model: CODE_MODEL, reason: 'code-question', inputTokens, tools: tools.length }
  }

  // 简单的多轮工具任务：先用默认模型，控制成本。
  return { model: LIGHT_MODEL, reason: 'default', inputTokens, tools: tools.length }
}
