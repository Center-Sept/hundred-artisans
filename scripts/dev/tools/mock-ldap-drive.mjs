#!/usr/bin/env node
/**
 * mock-ldap-drive.mjs — 在网关容器内驱动 mock LDAP 目录的小工具。
 *
 * 网关运行时镜像没有 curl；mock 只监听容器内 127.0.0.1。E2E 用
 * `docker exec ... node 本文件` 从容器内部调用控制口：
 *
 *   health   探活；退出码 0=ok（无输出）
 *   stats    输出 GET /_health 的 JSON（不含任何 secret/密码）
 *   config   把 stdin 的 JSON POST 到 /_config
 *   reset    清零计数器
 *   kill     扫描 /proc 结束所有 mock-ldap-server.mjs 进程，输出结束数量
 *
 * MOCK_LDAP_CONTROL_BASE 指定控制口基址（默认 http://127.0.0.1:9391）。
 */
const BASE = (process.env.MOCK_LDAP_CONTROL_BASE ?? 'http://127.0.0.1:9391').replace(/\/+$/, '')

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
  if (cmd === 'stats') {
    const res = await fetch(`${BASE}/_health`, { signal: AbortSignal.timeout(3000) })
    const body = await res.text()
    process.stdout.write(body)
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
  if (cmd === 'reset') {
    const res = await fetch(`${BASE}/_reset`, {
      method: 'POST',
      signal: AbortSignal.timeout(3000),
    })
    process.exit(res.ok ? 0 : 1)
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
      if (!cmdline.includes('mock-ldap-server.mjs')) continue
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
  process.stderr.write('usage: mock-ldap-drive.mjs health|stats|config|reset|kill\n')
  process.exit(64)
}

main().catch(() => process.exit(1))
