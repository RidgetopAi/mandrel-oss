/**
 * Counting semaphore with a limit read at each acquire, so config changes (and tests) take
 * effect without rebuilding the gate. Waiters are released FIFO.
 */
export class Semaphore {
  private inFlight = 0;
  private waiters: Array<() => void> = [];

  constructor(private readonly limit: () => number) {}

  /** Run `task` once a slot is free; the slot is always released, success or failure. */
  async run<T>(task: () => Promise<T>): Promise<T> {
    while (this.inFlight >= Math.max(1, this.limit())) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.inFlight++;
    try {
      return await task();
    } finally {
      this.inFlight--;
      this.waiters.shift()?.();
    }
  }
}
