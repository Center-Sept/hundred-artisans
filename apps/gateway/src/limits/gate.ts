/**
 * 并发闸门：给「同时只能跑少量份」的重活（导出、审计链校验、供给检查、
 * 容器操作、登录口令校验）设上限。满员时立即拒绝，由调用方返回
 * 503 + Retry-After，而不是把请求堆在内存里拖垮进程。
 *
 * tryEnter 返回幂等的释放函数；路由必须放在 finally 里，异常路径也要释放。
 */
export interface GateHooks {
  onEnter?: (active: number) => void
  onExit?: (active: number) => void
  onReject?: () => void
}

export class ConcurrencyGate {
  readonly #name: string
  readonly #capacity: number
  readonly #hooks: GateHooks
  #active = 0
  #rejected = 0

  constructor(name: string, capacity: number, hooks: GateHooks = {}) {
    if (!Number.isFinite(capacity) || capacity < 1) {
      throw new Error(`gate ${name} capacity must be >= 1`)
    }
    this.#name = name
    this.#capacity = Math.floor(capacity)
    this.#hooks = hooks
  }

  get name(): string {
    return this.#name
  }

  get capacity(): number {
    return this.#capacity
  }

  get active(): number {
    return this.#active
  }

  /** 累计被拒次数；状态页与指标使用。 */
  get rejected(): number {
    return this.#rejected
  }

  /**
   * 尝试占用一个名额。满员返回 null；成功返回释放函数（重复调用无副作用）。
   */
  tryEnter(): (() => void) | null {
    if (this.#active >= this.#capacity) {
      this.#rejected += 1
      this.#hooks.onReject?.()
      return null
    }
    this.#active += 1
    this.#hooks.onEnter?.(this.#active)
    let released = false
    return () => {
      if (released) return
      released = true
      this.#active -= 1
      this.#hooks.onExit?.(this.#active)
    }
  }

  snapshot(): { name: string; capacity: number; active: number; rejected: number } {
    return {
      name: this.#name,
      capacity: this.#capacity,
      active: this.#active,
      rejected: this.#rejected,
    }
  }
}
