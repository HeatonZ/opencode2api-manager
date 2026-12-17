/**
 * 固定间隔的后台循环，保证单飞、-error 不杀死循环、stop 可清理。
 * 与具体探测逻辑无关，便于独立测试。
 */
export interface CooldownLoopOptions {
  intervalMs: number
  runOnce: () => Promise<unknown>
  onError: (err: unknown) => void
  /** 测试用：立即跑首轮的时间。生产为 0（启动即探测一次），随后按固定间隔。 */
  initialDelayMs?: number
  /** 生产为 true，避免阻止进程退出；测试需设 false 以保证事件循环保活。 */
  unref?: boolean
}

export interface CooldownLoop {
  readonly running: boolean
  stop(): Promise<void>
  /** 测试辅助：等待下一轮 tick 完成（含首轮）。 */
  waitForTick(): Promise<void>
}

export function startCooldownLoop(opts: CooldownLoopOptions): CooldownLoop {
  const intervalMs = Math.max(10, Math.floor(opts.intervalMs))
  let stopped = false
  let inFlight: Promise<void> | null = null
  let completedTicks = 0
  const waiters: Array<{ target: number; done: () => void }> = []

  const run = async (): Promise<void> => {
    try {
      await opts.runOnce()
    } catch (err) {
      opts.onError(err)
    }
  }

  const tick = (): void => {
    if (stopped || inFlight) return
    inFlight = run().finally(() => {
      inFlight = null
      completedTicks++
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (completedTicks >= waiters[i].target) {
          const done = waiters.splice(i, 1)[0].done
          done()
        }
      }
    })
  }

  const initial = setTimeout(tick, Math.max(0, opts.initialDelayMs ?? 0))
  const timer = setInterval(tick, intervalMs)
  if (opts.unref !== false) {
    timer.unref()
    initial.unref()
  }

  return {
    get running() { return !stopped },
    async stop(): Promise<void> {
      if (stopped) return
      stopped = true
      clearTimeout(initial)
      clearInterval(timer)
      if (inFlight) await inFlight
      for (const { done } of waiters.splice(0)) done()
    },
    waitForTick(): Promise<void> {
      const target = completedTicks + 1
      return new Promise<void>((resolve) => {
        if (stopped || completedTicks >= target) { resolve(); return }
        waiters.push({ target, done: resolve })
      })
    },
  }
}
