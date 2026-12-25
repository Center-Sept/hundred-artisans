#!/usr/bin/env node
/**
 * enterprise-gitlab — read-only GitLab MCP server (stdio, newline-delimited JSON-RPC 2.0).
 *
 * Zero dependencies. Spoken to by dsh's `@deepseek-ai/dsh-mcp-client`, which starts it as
 *
 *   node /opt/hundred-artisans/mcp/enterprise-gitlab.mjs
 *
 * Configuration (all optional except the token):
 *   GITLAB_BASE_URL   default https://git.example.com
 *   GITLAB_TOKEN      personal access token. When absent the token is read from
 *                     $HOME/.git-credentials (the 0600 file the gateway writes) by exact
 *                     host match on `https://user:token@host` lines.
 *   GITLAB_CA_FILE    PEM CA bundle for the internal self-signed GitLab. TLS verification
 *                     is always on; there is deliberately no switch to disable it.
 *
 * Safety:
 * - The token is never written to stdout/stderr, error text or tool results.
 * - Every tool is read-only (GET). No request body, no write endpoint.
 * - stdout carries JSON-RPC frames only; diagnostics go to stderr.
 */

import { existsSync, readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

export const DEFAULT_BASE_URL = 'https://git.example.com'
export const PROTOCOL_VERSION = '2024-11-05'
export const SERVER_NAME = 'enterprise-gitlab'
export const SERVER_VERSION = '0.1.0'
export const MAX_RAW_FILE_BYTES = 100 * 1024

/** Credentials-file parsing failure or an unusable configuration. */
export class ConfigError extends Error {}

/** A non-2xx GitLab HTTP response, reduced to status + GitLab `message`. */
export class GitlabHttpError extends Error {
  constructor(status, message) {
    super(`GitLab HTTP ${status}${message ? `: ${message}` : ''}`)
    this.status = status
  }
}

/**
 * Return the password/token of the first `https://user:token@host` (or http) line whose
 * hostname equals `wantedHost` exactly. Subdomains and suffix matches are rejected.
 * Throws ConfigError without echoing any credential material.
 */
export function parseGitCredentials(text, wantedHost) {
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    let url
    try {
      url = new URL(line)
    } catch {
      continue
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') continue
    if (url.hostname !== wantedHost) continue
    if (!url.username) continue
    let token
    try {
      token = decodeURIComponent(url.password ?? '')
    } catch {
      continue
    }
    if (token) return token
  }
  throw new ConfigError(
    `no git credentials entry for host ${wantedHost}` +
      '（请在 hundred-artisans 管理页「我的凭据 → GitLab」保存 PAT，或在宿主机运行 enterprise-ops setup 写入 ~/.git-credentials）',
  )
}

/** Resolve the token from GITLAB_TOKEN, else $HOME/.git-credentials (exact host match). */
export function resolveGitlabToken(env = process.env) {
  const explicit = (env.GITLAB_TOKEN ?? '').trim()
  if (explicit) return explicit

  const base = parseBaseUrl(env.GITLAB_BASE_URL)
  const home = env.HOME || homedir()
  const file = join(home, '.git-credentials')
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    // Never include file contents; the path is not secret but the token would be.
    throw new ConfigError('GitLab token is not configured (GITLAB_TOKEN unset and ~/.git-credentials unreadable)')
  }
  try {
    return parseGitCredentials(text, base.hostname)
  } catch (err) {
    if (err instanceof ConfigError) throw new ConfigError(err.message)
    throw new ConfigError('GitLab token is not configured')
  }
}

function parseBaseUrl(value) {
  const raw = (value ?? DEFAULT_BASE_URL).trim() || DEFAULT_BASE_URL
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new ConfigError('GITLAB_BASE_URL is not a valid URL')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ConfigError('GITLAB_BASE_URL must be http(s)')
  }
  return url
}

/** Load the optional CA bundle once; a missing/unreadable file is a hard error. */
export function loadCa(env = process.env) {
  const file = (env.GITLAB_CA_FILE ?? '').trim()
  if (!file) return undefined
  try {
    return readFileSync(file, 'utf8')
  } catch {
    throw new ConfigError('GITLAB_CA_FILE could not be read')
  }
}

function clampLimit(value, fallback, max) {
  const n = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(Math.floor(n), max)
}

function requireString(args, name) {
  const value = args?.[name]
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`missing required argument: ${name}`)
  }
  return value
}

function optionalString(args, name) {
  const value = args?.[name]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** `group/repo` or a numeric id, both encoded as one path segment. */
function encodeProject(project) {
  return encodeURIComponent(project)
}

function describeGitlabMessage(body) {
  if (!body) return ''
  let parsed
  try {
    parsed = JSON.parse(body)
  } catch {
    return ''
  }
  const message = parsed?.message ?? parsed?.error
  if (typeof message === 'string') return message.slice(0, 300)
  if (Array.isArray(message)) return message.map((m) => String(m)).join(', ').slice(0, 300)
  return ''
}

/**
 * Build a GitLab client bound to one base URL + token. Uses node:https directly so TLS
 * verification is always enabled (optionally with GITLAB_CA_FILE as the trust bundle).
 */
export function createGitlabClient({ baseUrl = DEFAULT_BASE_URL, token, ca, timeoutMs = 30000 }) {
  const base = parseBaseUrl(baseUrl)

  function endpoint(pathnameAndQuery) {
    const url = new URL(base.origin)
    const prefix = base.pathname.replace(/\/+$/, '')
    url.pathname = `${prefix}${pathnameAndQuery.split('?')[0]}`
    const query = pathnameAndQuery.includes('?') ? pathnameAndQuery.slice(pathnameAndQuery.indexOf('?')) : ''
    url.search = query
    return url
  }

  function request(pathnameAndQuery) {
    return new Promise((resolve, reject) => {
      const url = endpoint(pathnameAndQuery)
      const isHttps = url.protocol === 'https:'
      const options = {
        method: 'GET',
        hostname: url.hostname,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        headers: {
          'PRIVATE-TOKEN': token,
          Accept: 'application/json',
          'User-Agent': 'hundred-artisans-enterprise-gitlab/0.1.0',
        },
        timeout: timeoutMs,
        // TLS verification stays on. `ca` only replaces the trust bundle with the
        // configured internal CA; rejectUnauthorized is never set to false.
        ...(isHttps && ca !== undefined ? { ca } : {}),
      }
      const send = isHttps ? httpsRequest : httpRequest
      const req = send(options, (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          const body = Buffer.concat(chunks)
          const status = res.statusCode ?? 0
          if (status < 200 || status >= 300) {
            reject(new GitlabHttpError(status, describeGitlabMessage(body.toString('utf8'))))
            return
          }
          resolve(body)
        })
        res.on('error', reject)
      })
      req.on('timeout', () => req.destroy(new Error('GitLab request timed out')))
      req.on('error', (err) => {
        // Node's error text never contains headers; keep it status-free and token-free.
        reject(new Error(`GitLab request failed: ${err.message}`))
      })
      req.end()
    })
  }

  async function getJson(pathnameAndQuery) {
    const body = await request(pathnameAndQuery)
    try {
      return JSON.parse(body.toString('utf8'))
    } catch {
      throw new Error('GitLab returned a non-JSON response')
    }
  }

  return {
    async listProjects(args = {}) {
      const limit = clampLimit(args.limit, 20, 50)
      const params = new URLSearchParams({
        per_page: String(limit),
        order_by: 'last_activity_at',
        sort: 'desc',
      })
      const search = optionalString(args, 'search')
      if (search) params.set('search', search)
      const data = await getJson(`/api/v4/projects?${params.toString()}`)
      return (Array.isArray(data) ? data : []).slice(0, limit).map((p) => ({
        id: p.id,
        path_with_namespace: p.path_with_namespace,
        name: p.name,
        default_branch: p.default_branch,
        web_url: p.web_url,
        last_activity_at: p.last_activity_at,
      }))
    },

    async listBranches(args = {}) {
      const project = requireString(args, 'project')
      const limit = clampLimit(args.limit, 20, 100)
      const params = new URLSearchParams({ per_page: String(limit) })
      const search = optionalString(args, 'search')
      if (search) params.set('search', search)
      const data = await getJson(
        `/api/v4/projects/${encodeProject(project)}/repository/branches?${params.toString()}`,
      )
      return (Array.isArray(data) ? data : []).slice(0, limit).map((b) => ({
        name: b.name,
        merged: b.merged,
        protected: b.protected,
        default: b.default,
        commit: b.commit
          ? { id: b.commit.id, short_id: b.commit.short_id, title: b.commit.title }
          : undefined,
      }))
    },

    async readFile(args = {}) {
      const project = requireString(args, 'project')
      const filePath = requireString(args, 'path')
      const params = new URLSearchParams()
      const ref = optionalString(args, 'ref')
      if (ref) params.set('ref', ref)
      const query = params.toString()
      const body = await request(
        `/api/v4/projects/${encodeProject(project)}/repository/files/${encodeURIComponent(filePath)}/raw${query ? `?${query}` : ''}`,
      )
      if (body.length <= MAX_RAW_FILE_BYTES) return body.toString('utf8')
      const truncated = body.subarray(0, MAX_RAW_FILE_BYTES).toString('utf8')
      return `${truncated}\n\n[truncated: file is ${body.length} bytes; showing first ${MAX_RAW_FILE_BYTES} bytes]\n`
    },

    async listCommits(args = {}) {
      const project = requireString(args, 'project')
      const limit = clampLimit(args.limit, 20, 100)
      const params = new URLSearchParams({ per_page: String(limit) })
      const refName = optionalString(args, 'ref_name')
      if (refName) params.set('ref_name', refName)
      const data = await getJson(
        `/api/v4/projects/${encodeProject(project)}/repository/commits?${params.toString()}`,
      )
      return (Array.isArray(data) ? data : []).slice(0, limit).map((c) => ({
        id: c.id,
        short_id: c.short_id,
        title: c.title,
        author_name: c.author_name,
        created_at: c.created_at,
      }))
    },
  }
}

export const TOOLS = [
  {
    name: 'list_projects',
    description:
      'List GitLab projects visible to the configured token (read-only). Numeric id or group/repo can be used with the other tools.',
    inputSchema: {
      type: 'object',
      properties: {
        search: { type: 'string', description: 'Search by project name or path.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Max projects (default 20).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_branches',
    description: 'List branches of a project (read-only).',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project numeric id or group/repo.' },
        search: { type: 'string', description: 'Filter branch names.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Max branches (default 20).' },
      },
      required: ['project'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_file',
    description:
      'Read a raw repository file at a ref (default branch when ref is omitted). Truncated at 100 KB.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project numeric id or group/repo.' },
        path: { type: 'string', description: 'Repository-relative file path.' },
        ref: { type: 'string', description: 'Branch, tag or commit SHA.' },
      },
      required: ['project', 'path'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_commits',
    description: 'List commits of a project/ref (read-only).',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project numeric id or group/repo.' },
        ref_name: { type: 'string', description: 'Branch, tag or commit SHA.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Max commits (default 20).' },
      },
      required: ['project'],
      additionalProperties: false,
    },
  },
]

function textResult(text) {
  return { content: [{ type: 'text', text }] }
}

function errorResult(err) {
  const message = err instanceof Error ? err.message : 'unexpected error'
  return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true }
}

/**
 * Start the stdio server. Exported for tests; the CLI entry below invokes it when this
 * file is executed directly.
 */
export function startServer({
  input = process.stdin,
  output = process.stdout,
  env = process.env,
} = {}) {
  const baseUrl = (env.GITLAB_BASE_URL ?? '').trim() || DEFAULT_BASE_URL
  let ca
  let client

  function getClient() {
    if (client) return client
    const token = resolveGitlabToken(env)
    ca ??= loadCa(env)
    client = createGitlabClient({ baseUrl, token, ca })
    return client
  }

  async function callTool(name, args) {
    if (!TOOLS.some((tool) => tool.name === name)) {
      const err = new Error(`unknown tool: ${name}`)
      err.code = -32602
      throw err
    }
    try {
      const gitlab = getClient()
      switch (name) {
        case 'list_projects':
          return textResult(JSON.stringify(await gitlab.listProjects(args), null, 2))
        case 'list_branches':
          return textResult(JSON.stringify(await gitlab.listBranches(args), null, 2))
        case 'read_file':
          return textResult(await gitlab.readFile(args))
        case 'list_commits':
          return textResult(JSON.stringify(await gitlab.listCommits(args), null, 2))
        default:
          throw new Error(`unknown tool: ${name}`)
      }
    } catch (err) {
      if (err instanceof Error && err.code === -32602) throw err
      // Errors are already sanitized: status + GitLab message, never the token.
      return errorResult(err)
    }
  }

  async function handle(message) {
    const id = message.id
    const isNotification = id === undefined || id === null
    const method = message.method

    if (typeof method !== 'string') {
      if (!isNotification) {
        send({ jsonrpc: '2.0', id, error: { code: -32600, message: 'invalid request' } })
      }
      return
    }

    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return
    }

    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        },
      })
      return
    }

    if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} })
      return
    }

    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
      return
    }

    if (method === 'tools/call') {
      const params = message.params ?? {}
      const name = params.name
      try {
        const result = await callTool(name, params.arguments ?? {})
        send({ jsonrpc: '2.0', id, result })
      } catch (err) {
        if (err instanceof Error && err.code === -32602) {
          send({ jsonrpc: '2.0', id, error: { code: -32602, message: err.message } })
        } else {
          send({ jsonrpc: '2.0', id, result: errorResult(err) })
        }
      }
      return
    }

    if (!isNotification) {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } })
    }
  }

  function send(message) {
    output.write(`${JSON.stringify(message)}\n`)
  }

  let chain = Promise.resolve()
  const rl = createInterface({ input, crlfDelay: Infinity })
  rl.on('line', (line) => {
    if (!line.trim()) return
    chain = chain.then(async () => {
      let message
      try {
        message = JSON.parse(line)
      } catch {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
        return
      }
      try {
        await handle(message)
      } catch {
        if (message && typeof message === 'object' && message.id !== undefined) {
          send({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32603, message: 'internal error' },
          })
        }
      }
    })
  })

  return { close: () => rl.close() }
}

const invokedDirectly =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]
if (invokedDirectly && existsSync(process.argv[1])) {
  startServer()
}
