import http from 'node:http'
import net from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { isAllowed } from '../src/allowlist'
import { createProxyServer, type ProxyConfig } from '../src/server'
import { validateArchivePath } from '../src/validation'

const TOKEN = 'test-token-value'

function search(path: string): URLSearchParams {
  return new URLSearchParams(`path=${encodeURIComponent(path)}`)
}

describe('archive 路由白名单', () => {
  test('只放行租户容器的 GET/PUT archive', () => {
    expect(isAllowed('PUT', '/containers/hundred-artisans-u-alice/archive')).toBe(true)
    expect(isAllowed('GET', '/containers/hundred-artisans-u-alice/archive')).toBe(true)
    expect(isAllowed('PUT', '/containers/hundred-artisans-u-alice.bob/archive')).toBe(true)
    expect(isAllowed('PUT', '/containers/other/archive')).toBe(false)
    expect(isAllowed('DELETE', '/containers/hundred-artisans-u-alice/archive')).toBe(false)
    expect(isAllowed('POST', '/containers/hundred-artisans-u-alice/archive')).toBe(false)
    expect(isAllowed('GET', '/containers/hundred-artisans-u-alice/archive/extra')).toBe(false)
    expect(isAllowed('GET', '/containers/hundred-artisans-u-alice/archive/../json')).toBe(false)
  })
})

describe('validateArchivePath', () => {
  test('PUT 允许 /home/artisan 及其子路径', () => {
    expect(validateArchivePath('PUT', search('/home/artisan'), 1024)).toEqual({ ok: true, path: '/home/artisan' })
    expect(validateArchivePath('PUT', search('/home/artisan/.config/app/settings.json'), 1024).ok).toBe(true)
  })

  test('PUT 拒绝 /home/artisan 之外、穿越与空路径', () => {
    expect(validateArchivePath('PUT', search('/etc'), 1024).ok).toBe(false)
    expect(validateArchivePath('PUT', search('/home/artisan/../etc'), 1024).ok).toBe(false)
    expect(validateArchivePath('PUT', search('/home/artisan//etc'), 1024).ok).toBe(false)
    expect(validateArchivePath('PUT', search('/home/artisanetc'), 1024).ok).toBe(false)
    expect(validateArchivePath('PUT', search('/home/artisan\u0000/etc'), 1024).ok).toBe(false)
    expect(validateArchivePath('PUT', search(''), 1024).ok).toBe(false)
    expect(validateArchivePath('PUT', new URLSearchParams(), 1024).ok).toBe(false)
  })

  test('GET 只允许四个托管凭据文件', () => {
    for (const path of [
      '/home/artisan/.gitconfig',
      '/home/artisan/.git-credentials',
      '/home/artisan/.ssh/config',
      '/home/artisan/.ssh/known_hosts',
    ]) {
      expect(validateArchivePath('GET', search(path), 1), path).toEqual({ ok: true, path })
    }
    for (const path of [
      '/home/artisan/.ssh/config2',
      '/home/artisan/.git-credentials.bak',
      '/home/artisan/.ssh/hundred-artisans',
      '/home/artisan/.oag-token',
      '/home/artisan/.ssh/config/',
    ]) {
      expect(validateArchivePath('GET', search(path), 1).ok, path).toBe(false)
    }
  })

  test('PUT 必须携带不超过 1 MiB 的 content-length', () => {
    expect(validateArchivePath('PUT', search('/home/artisan'), 1024 * 1024).ok).toBe(true)
    expect(validateArchivePath('PUT', search('/home/artisan'), 2 * 1024 * 1024).ok).toBe(false)
    expect(validateArchivePath('PUT', search('/home/artisan'), null).ok).toBe(false)
    expect(validateArchivePath('PUT', search('/home/artisan'), Number.NaN).ok).toBe(false)
  })

  test('未知方法与重复/额外查询参数一律拒绝', () => {
    expect(validateArchivePath('POST', search('/home/artisan'), 1024).ok).toBe(false)
    expect(validateArchivePath('DELETE', search('/home/artisan'), null).ok).toBe(false)
    expect(
      validateArchivePath('PUT', new URLSearchParams('path=/home/artisan&path=/etc'), 1024).ok,
    ).toBe(false)
    expect(validateArchivePath('PUT', new URLSearchParams('path=/home/artisan&x=1'), 1024).ok).toBe(false)
  })
})

interface ArchiveUpstream {
  readonly calls: Array<{
    method?: string
    url?: string
    contentType?: string
    contentEncoding?: string
    contentLanguage?: string
    body: Buffer
  }>
  close(): Promise<void>
}

async function startArchiveUpstream(socketPath: string): Promise<ArchiveUpstream> {
  const calls: ArchiveUpstream['calls'] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
    })
    req.on('end', () => {
      calls.push({
        method: req.method,
        url: req.url,
        contentType: req.headers['content-type'],
        contentEncoding: req.headers['content-encoding'] as string | undefined,
        contentLanguage: req.headers['content-language'] as string | undefined,
        body: Buffer.concat(chunks),
      })
      res.writeHead(200, { 'content-type': 'application/x-tar' })
      res.end(Buffer.from('tar-bytes'))
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => resolve())
  })
  return {
    calls,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections()
        server.close((err) => (err ? reject(err) : resolve()))
      }),
  }
}

describe('archive 路由转发', () => {
  let dir: string
  let upstream: ArchiveUpstream
  let proxyUrl: string
  let proxyPort: number
  let closeProxy: () => Promise<void>

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tdp-archive-'))
    const socketPath = join(dir, 'docker.sock')
    upstream = await startArchiveUpstream(socketPath)
    const config: ProxyConfig = {
      socketPath,
      token: TOKEN,
      port: 0,
      host: '127.0.0.1',
    }
    const server = createProxyServer(config)
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const address = server.address() as { port: number }
    proxyUrl = `http://127.0.0.1:${address.port}`
    proxyPort = address.port
    closeProxy = () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections()
        server.close((err) => (err ? reject(err) : resolve()))
      })
  })

  afterAll(async () => {
    await closeProxy()
    await upstream.close()
    await rm(dir, { recursive: true, force: true })
  })

  test('PUT 原样转发 tar 字节，content-type 为 application/x-tar', async () => {
    const payload = Buffer.from([0x74, 0x61, 0x72, 0x00, 0xff])
    const res = await fetch(`${proxyUrl}/containers/hundred-artisans-u-alice/archive?path=/home/artisan`, {
      method: 'PUT',
      headers: {
        'x-docker-proxy-token': TOKEN,
        'content-type': 'application/octet-stream',
        'content-encoding': 'gzip',
        'content-language': 'en',
      },
      body: payload,
    })
    expect(res.status).toBe(200)
    const call = upstream.calls.at(-1)
    expect(call?.method).toBe('PUT')
    // 转发的是校验通过的值（重新编码），不是客户端原始查询串。
    expect(call?.url).toBe('/containers/hundred-artisans-u-alice/archive?path=%2Fhome%2Fartisan')
    expect(call?.contentType).toBe('application/x-tar')
    // 字节原样转发，编码/语言声明不再成立，必须剥离。
    expect(call?.contentEncoding).toBeUndefined()
    expect(call?.contentLanguage).toBeUndefined()
    expect(call?.body.equals(payload)).toBe(true)
  })

  test('GET 允许的路径原样回传响应', async () => {
    const res = await fetch(
      `${proxyUrl}/containers/hundred-artisans-u-alice/archive?path=/home/artisan/.ssh/config`,
      { headers: { 'x-docker-proxy-token': TOKEN } },
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/x-tar')
    expect(await res.text()).toBe('tar-bytes')
    expect(upstream.calls.at(-1)?.url).toBe(
      '/containers/hundred-artisans-u-alice/archive?path=%2Fhome%2Fartisan%2F.ssh%2Fconfig',
    )
  })

  test.each([
    ['PUT 路径越界', 'PUT', '/home/artisan/../etc', Buffer.from('x')],
    ['PUT 绝对路径之外', 'PUT', '/etc/passwd', Buffer.from('x')],
    ['GET 非白名单文件', 'GET', '/home/artisan/.oag-token', undefined],
  ] as const)('拒绝 %s，且不触达上游', async (_label, method, path, body) => {
    const before = upstream.calls.length
    const headers: Record<string, string> = { 'x-docker-proxy-token': TOKEN }
    if (method === 'PUT' && body !== undefined) headers['content-type'] = 'application/x-tar'
    const res = await fetch(`${proxyUrl}/containers/hundred-artisans-u-alice/archive?path=${path}`, {
      method,
      headers,
      body,
    })
    expect(res.status).toBe(403)
    expect(upstream.calls.length).toBe(before)
  })

  test('PUT 没有 content-length 的流式上传拒绝且不触达上游', async () => {
    const before = upstream.calls.length
    const raw = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(proxyPort, '127.0.0.1')
      let data = ''
      socket.setEncoding('utf8')
      socket.on('connect', () => {
        // 不带 content-length、也不带 transfer-encoding：代理必须拒绝而不是当成空 body。
        socket.write(
          `PUT /containers/hundred-artisans-u-alice/archive?path=/home/artisan HTTP/1.1\r\n` +
            `Host: proxy\r\nx-docker-proxy-token: ${TOKEN}\r\ncontent-type: application/x-tar\r\nConnection: close\r\n\r\n`,
        )
      })
      socket.on('data', (chunk: string) => {
        data += chunk
      })
      socket.on('end', () => resolve(data))
      socket.on('close', () => resolve(data))
      socket.on('error', reject)
      socket.setTimeout(5000, () => {
        socket.destroy()
        reject(new Error('raw request timeout'))
      })
    })
    expect(raw.startsWith('HTTP/1.1 403')).toBe(true)
    expect(upstream.calls.length).toBe(before)
  })

  test('超过 1 MiB 的 PUT 拒绝且不触达上游', async () => {
    const before = upstream.calls.length
    const res = await fetch(`${proxyUrl}/containers/hundred-artisans-u-alice/archive?path=/home/artisan`, {
      method: 'PUT',
      headers: { 'x-docker-proxy-token': TOKEN, 'content-type': 'application/x-tar' },
      body: Buffer.alloc(2 * 1024 * 1024),
    })
    expect(res.status).toBe(403)
    expect(upstream.calls.length).toBe(before)
  })
})
