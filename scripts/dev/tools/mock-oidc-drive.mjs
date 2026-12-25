#!/usr/bin/env node
/**
 * mock-oidc-drive.mjs — 在网关容器内驱动 mock OIDC IdP 的小工具。
 *
 * 网关运行时镜像（node:24-bookworm-slim）没有 curl；mock 只监听容器内的
 * 127.0.0.1:<port>，宿主访问不到。E2E 因此用 `docker exec ... node 本文件`
 * 从容器内部调用 mock 的端点：
 *
 *   health     探活；退出码 0=ok
 *   config     把 stdin 的 JSON POST 到 /_config（设置下一个登录身份/deny）
 *   authorize  把 stdin 的授权 URL GET 一次（redirect: manual），输出 Location
 *              （含一次性 code 与 state；调用方只捕获不打印）
 *   kill       扫描 /proc 结束所有 mock-oidc-server.mjs 进程，输出结束数量
 *
 * 全部输出只走 stdout 的退出码/必要值；不打印 URL 之外的任何凭据。
 * MOCK_OIDC_BASE 指定 mock 基址（默认 http://127.0.0.1:9097）。
 */
const BASE = (process.env.MOCK_OIDC_BASE ?? 'http://127.0.0.1:9097').replace(/\/+$/, '')

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = []
    process.stdin.on('data', (chunk) => chunks.push(chunk))
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    process.stdin.on('error', reject)
  })
}

async function main() {
  const cmd = process.argv[2]
  if (cmd === 'health') {
    const res = await fetch(`${BASE}/_health`, { signal: AbortSignal.timeout(3000) })
    process.exit(res.ok ? 0 : 1)
  }
  if (cmd === 'config') {
    const body = await readStdin()
    const res = await fetch(`${BASE}/_config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      signal: AbortSignal.timeout(5000),
    })
    process.stdout.write(String(res.status))
    process.exit(res.ok ? 0 : 1)
  }
  if (cmd === 'authorize') {
    const url = (await readStdin()).trim()
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) })
    const location = res.headers.get('location')
    if (location === null) process.exit(2)
    process.stdout.write(location)
    process.exit(0)
  }
  if (cmd === 'kill') {
    const { readdirSync, readFileSync } = await import('node:fs')
    let killed = 0
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue
      let cmdline = ''
      try {
        cmdline = readFileSync(`/proc/${entry}/cmdline`, 'utf8')
      } catch {
        continue
      }
      if (!cmdline.includes('mock-oidc-server.mjs')) continue
      try {
        process.kill(Number(entry), 'SIGTERM')
        killed += 1
      } catch {
        // 进程可能已退出；忽略。
      }
    }
    process.stdout.write(String(killed))
    process.exit(0)
  }
  process.stderr.write('usage: mock-oidc-drive.mjs health|config|authorize|kill\n')
  process.exit(64)
}

main().catch(() => process.exit(1))
