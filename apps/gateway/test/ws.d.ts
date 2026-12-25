/**
 * 最小 `ws` 类型声明。
 *
 * `ws` 只作为 devDependency 供测试启动假上游/客户端；仓库未固定 `@types/ws`，
 * 这里只声明测试实际用到的 API，避免为类型引入额外依赖。
 */
declare module 'ws' {
  import { EventEmitter } from 'node:events'
  import type { Server, IncomingMessage } from 'node:http'
  import type { Socket } from 'node:net'

  export interface ClientOptions {
    headers?: Record<string, string>
    origin?: string
    protocols?: string | string[]
  }

  export class WebSocket extends EventEmitter {
    constructor(address: string | URL, protocols?: string | string[], options?: ClientOptions)
    constructor(address: string | URL, options?: ClientOptions)
    readonly readyState: number
    send(data: string | Buffer | Uint8Array): void
    close(code?: number, reason?: string): void
    terminate(): void
    on(event: 'message', listener: (data: Buffer, isBinary: boolean) => void): this
    on(event: 'open', listener: () => void): this
    on(event: 'close', listener: (code: number, reason: Buffer) => void): this
    on(event: 'error', listener: (err: Error) => void): this
    on(
      event: 'unexpected-response',
      listener: (req: unknown, res: IncomingMessage) => void,
    ): this
    once(event: 'open', listener: () => void): this
    once(event: 'close', listener: (code: number, reason: Buffer) => void): this
    once(event: 'error', listener: (err: Error) => void): this
    once(event: string, listener: (...args: any[]) => void): this
    on(event: string, listener: (...args: any[]) => void): this
  }

  export interface ServerOptions {
    server?: Server
    port?: number
    host?: string
    path?: string
    noServer?: boolean
  }

  export class WebSocketServer extends EventEmitter {
    constructor(options: ServerOptions, callback?: () => void)
    readonly clients: Set<WebSocket>
    address(): { port: number } | string | null
    close(callback?: (err?: Error) => void): void
    handleUpgrade(
      request: IncomingMessage,
      socket: Socket,
      head: Buffer,
      callback: (client: WebSocket, request: IncomingMessage) => void,
    ): void
    on(
      event: 'connection',
      listener: (socket: WebSocket, request: IncomingMessage) => void,
    ): this
    on(event: 'error', listener: (err: Error) => void): this
    on(event: string, listener: (...args: any[]) => void): this
  }
}
