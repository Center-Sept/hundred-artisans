/**
 * enterprise-gitlab MCP server tests. Run with:
 *   node --test apps/runtime/mcp/enterprise-gitlab.test.mjs
 *
 * Uses a local node:http fake GitLab so no CA/network fixtures are needed. TLS
 * verification is never disabled by the server; the http path is only for explicitly
 * configured non-TLS bases (tests/dev).
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { ConfigError, parseGitCredentials } from './enterprise-gitlab.mjs'

const SERVER = join(dirname(fileURLToPath(import.meta.url)), 'enterprise-gitlab.mjs')
const TOKEN = 'test-token-123'

function tempHome() {
  return mkdtempSync(join(tmpdir(), 'enterprise-gitlab-test-'))
}

function startFakeGitlab(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port })
    })
  })
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve))
}

/** Start the MCP child and return a request helper plus captured stderr. */
function startMcp({ baseUrl, env = {} }) {
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      GITLAB_BASE_URL: baseUrl,
      ...env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  let stdoutBuffer = ''
  let stderr = ''
  let nextId = 0
  const waiters = new Map()

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    stdoutBuffer += chunk
    let newline
    while ((newline = stdoutBuffer.indexOf('\n')) >= 0) {
      const line = stdoutBuffer.slice(0, newline)
      stdoutBuffer = stdoutBuffer.slice(newline + 1)
      if (!line.trim()) continue
      const message = JSON.parse(line)
      if (message.id !== undefined && waiters.has(message.id)) {
        const { resolve, reject, timer } = waiters.get(message.id)
        waiters.delete(message.id)
        clearTimeout(timer)
        if (message.error) reject(Object.assign(new Error(message.error.message), { rpc: message.error }))
        else resolve(message.result)
      }
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })

  function send(message) {
    child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  function request(method, params) {
    const id = ++nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id)
        reject(new Error(`timeout waiting for ${method}`))
      }, 5000)
      waiters.set(id, { resolve, reject, timer })
      send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
    })
  }

  function notify(method, params) {
    send({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })
  }

  return {
    child,
    request,
    notify,
    getStderr: () => stderr,
    async stop() {
      child.stdin.end()
      child.kill()
    },
  }
}

describe('credentials parsing', () => {
  test('matches the host exactly and rejects suffix matches', () => {
    const text = [
      'https://user:DUMMY_PASSWORD_3@git.example.com0',
      'https://someone:DUMMY_PASSWORD_6@git.example.com',
      'https://other:DUMMY_PASSWORD_4@gitlab.example.com',
    ].join('\n')
    assert.equal(parseGitCredentials(text, 'git.example.com'), 'DUMMY_PASSWORD_6')
    assert.equal(parseGitCredentials(text, 'git.example.com0'), 'DUMMY_PASSWORD_3')
    assert.throws(() => parseGitCredentials(text, 'git.example.com.example.com'), ConfigError)
  })

  test('missing host entry throws without echoing any token', () => {
    const text = 'https://user:DUMMY_PASSWORD_2@gitlab.example.com\n'
    try {
      parseGitCredentials(text, 'git.example.com')
      assert.fail('expected a ConfigError')
    } catch (err) {
      assert.ok(err instanceof ConfigError)
      assert.ok(!err.message.includes('DUMMY_PASSWORD_2'))
      assert.ok(!err.message.includes('secret'))
      assert.match(err.message, /git\.example\.com/)
      // 运维提示：告诉用户去哪里补凭据，而不是只报“没有条目”。
      assert.match(err.message, /我的凭据/)
      assert.match(err.message, /enterprise-ops setup/)
    }
  })

  test('decodes a URL-encoded password and ignores non-http lines', () => {
    const text = 'ssh://x:DUMMY_PASSWORD_5@git.example.com\nhttps://u:p%2Fass@git.example.com\n'
    assert.equal(parseGitCredentials(text, 'git.example.com'), 'p/ass')
  })
})

describe('MCP protocol', () => {
  let fake
  let seen = []
  let home
  let mcp

  before(async () => {
    home = tempHome()
    fake = await startFakeGitlab((req, res) => {
      seen.push({ url: req.url, token: req.headers['private-token'] })
      if (req.url.startsWith('/api/v4/projects?')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([
          {
            id: 42,
            path_with_namespace: 'enterprise/hundred-artisans',
            name: 'hundred-artisans',
            default_branch: 'main',
            web_url: 'https://git.example.com/enterprise/hundred-artisans',
            last_activity_at: '2026-12-01T00:00:00Z',
          },
        ]))
        return
      }
      if (req.url.includes('/not-found')) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ message: '404 Project Not Found' }))
        return
      }
      if (req.url.includes('/repository/files/')) {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('hello from gitlab\n')
        return
      }
      if (req.url.includes('/repository/branches')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([{ name: 'main', default: true, protected: true, merged: false }]))
        return
      }
      if (req.url.includes('/repository/commits')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([{ id: 'abc', short_id: 'abc', title: 't', author_name: 'a', created_at: 'x' }]))
        return
      }
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ message: 'boom' }))
    })
    mcp = startMcp({
      baseUrl: `http://127.0.0.1:${fake.port}`,
      env: { HOME: home, GITLAB_TOKEN: TOKEN },
    })
  })

  after(async () => {
    await mcp?.stop()
    await closeServer(fake.server)
    rmSync(home, { recursive: true, force: true })
  })

  test('initialize returns the negotiated protocol version and server info', async () => {
    const result = await mcp.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    })
    assert.equal(result.protocolVersion, '2024-11-05')
    assert.equal(result.serverInfo.name, 'enterprise-gitlab')
    assert.deepEqual(result.capabilities, { tools: {} })
    mcp.notify('notifications/initialized')
  })

  test('tools/list exposes the four read-only tools', async () => {
    const { tools } = await mcp.request('tools/list', {})
    assert.deepEqual(tools.map((tool) => tool.name), [
      'list_projects',
      'list_branches',
      'read_file',
      'list_commits',
    ])
    for (const tool of tools) {
      assert.equal(tool.inputSchema.type, 'object')
    }
    const projects = tools.find((tool) => tool.name === 'list_projects')
    assert.equal(projects.inputSchema.properties.limit.maximum, 50)
    const branches = tools.find((tool) => tool.name === 'list_branches')
    assert.equal(branches.inputSchema.properties.limit.maximum, 100)
  })

  test('list_projects sends the token and returns compact project rows', async () => {
    const result = await mcp.request('tools/call', {
      name: 'list_projects',
      arguments: { search: 'team', limit: 10 },
    })
    assert.equal(result.isError, undefined)
    const rows = JSON.parse(result.content[0].text)
    assert.equal(rows[0].path_with_namespace, 'enterprise/hundred-artisans')
    assert.equal(rows[0].id, 42)
    const call = seen.find((entry) => entry.url.startsWith('/api/v4/projects?'))
    assert.ok(call)
    assert.equal(call.token, TOKEN)
    assert.match(call.url, /search=team/)
    assert.match(call.url, /per_page=10/)
  })

  test('read_file returns raw text', async () => {
    const result = await mcp.request('tools/call', {
      name: 'read_file',
      arguments: { project: 'enterprise/hundred-artisans', path: 'README.md', ref: 'main' },
    })
    assert.equal(result.content[0].text, 'hello from gitlab\n')
    const call = seen.find((entry) => entry.url.includes('/repository/files/'))
    assert.ok(call.url.includes('/projects/enterprise%2Fhundred-artisans/repository/files/README.md/raw'))
    assert.match(call.url, /ref=main/)
  })

  test('list_branches and list_commits shape results', async () => {
    const branches = await mcp.request('tools/call', {
      name: 'list_branches',
      arguments: { project: '42' },
    })
    assert.equal(JSON.parse(branches.content[0].text)[0].name, 'main')

    const commits = await mcp.request('tools/call', {
      name: 'list_commits',
      arguments: { project: '42', ref_name: 'main', limit: 5 },
    })
    assert.equal(JSON.parse(commits.content[0].text)[0].short_id, 'abc')
  })

  test('HTTP errors surface status + GitLab message and never the token', async () => {
    const result = await mcp.request('tools/call', {
      name: 'read_file',
      arguments: { project: 'not-found', path: 'x.txt' },
    })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /HTTP 404/)
    assert.match(result.content[0].text, /404 Project Not Found/)
    assert.ok(!result.content[0].text.includes(TOKEN))
    assert.ok(!mcp.getStderr().includes(TOKEN))
  })

  test('unknown method returns -32601 and unknown tools -32602', async () => {
    await assert.rejects(mcp.request('does/not/exist', {}), (err) => err.rpc.code === -32601)
    await assert.rejects(
      mcp.request('tools/call', { name: 'write_file', arguments: {} }),
      (err) => err.rpc.code === -32602,
    )
  })
})

describe('token fallback', () => {
  test('falls back to ~/.git-credentials when GITLAB_TOKEN is unset', async () => {
    const home = tempHome()
    writeFileSync(join(home, '.git-credentials'), `https://u:${TOKEN}@127.0.0.1\n`, { mode: 0o600 })
    const fake = await startFakeGitlab((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify([{ id: 1, path_with_namespace: 'a/b', name: 'b' }]))
    })
    const mcp = startMcp({
      baseUrl: `http://127.0.0.1:${fake.port}`,
      env: { HOME: home, GITLAB_TOKEN: '' },
    })
    try {
      await mcp.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } })
      const result = await mcp.request('tools/call', { name: 'list_projects', arguments: {} })
      assert.equal(result.isError, undefined)
      assert.ok(!mcp.getStderr().includes(TOKEN))
    } finally {
      await mcp.stop()
      await closeServer(fake.server)
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('missing credentials fail closed with an error that does not leak a token', async () => {
    const home = tempHome()
    writeFileSync(join(home, '.git-credentials'), 'https://u:some-other-token@other.example.com\n', {
      mode: 0o600,
    })
    const fake = await startFakeGitlab((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('[]')
    })
    const mcp = startMcp({
      baseUrl: `http://127.0.0.1:${fake.port}`,
      env: { HOME: home, GITLAB_TOKEN: '' },
    })
    try {
      await mcp.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } })
      const result = await mcp.request('tools/call', { name: 'list_projects', arguments: {} })
      assert.equal(result.isError, true)
      assert.match(result.content[0].text, /not configured|no git credentials entry/)
      assert.ok(!result.content[0].text.includes('some-other-token'))
      assert.ok(!mcp.getStderr().includes('some-other-token'))
    } finally {
      await mcp.stop()
      await closeServer(fake.server)
      rmSync(home, { recursive: true, force: true })
    }
  })
})
