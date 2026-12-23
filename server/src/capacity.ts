import { resourceLimits } from './config.ts';

export class CapacityExceeded extends Error {
  constructor() {
    super('service busy; try again shortly');
  }
}

interface QueuedWaiter {
  max: number;
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Concurrency guard with optional bounded FIFO queueing.
 *
 * `acquire`/`run` refuse excess work immediately (used where a queue would retain
 * request payloads or stall outbound pools). `acquireQueued`/`runQueued` allow a
 * short bounded wait with a deadline so transient bursts (such as password login
 * spikes) smooth out instead of failing immediately with 503.
 */
export class Capacity {
  private active = 0;
  private queue: QueuedWaiter[] = [];

  private makeRelease(): () => void {
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      while (this.queue.length > 0) {
        const next = this.queue[0];
        if (this.active > next.max) break;
        this.queue.shift();
        clearTimeout(next.timer);
        // Transfer the active slot directly so no new caller can barge ahead.
        next.resolve(this.makeRelease());
        return;
      }
      this.active--;
    };
  }

  acquire(max: number): () => void {
    if (this.active >= max) throw new CapacityExceeded();
    this.active++;
    return this.makeRelease();
  }

  acquireQueued(max: number, maxQueue: number, timeoutMs: number): Promise<() => void> {
    if (this.active < max) {
      this.active++;
      return Promise.resolve(this.makeRelease());
    }
    if (maxQueue <= 0 || this.queue.length >= maxQueue) {
      return Promise.reject(new CapacityExceeded());
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: QueuedWaiter = {
        max,
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = this.queue.indexOf(waiter);
          if (index !== -1) this.queue.splice(index, 1);
          reject(new CapacityExceeded());
        }, timeoutMs),
      };
      this.queue.push(waiter);
    });
  }

  async run<T>(max: number, work: () => Promise<T>): Promise<T> {
    const release = this.acquire(max);
    try {
      return await work();
    } finally {
      release();
    }
  }

  async runQueued<T>(max: number, maxQueue: number, timeoutMs: number, work: () => Promise<T>): Promise<T> {
    const release = await this.acquireQueued(max, maxQueue, timeoutMs);
    try {
      return await work();
    } finally {
      release();
    }
  }
}

// Both scrypt and the password wrapper's PBKDF2 use the process worker pool.
// Hold the slot until computation settles even when the client disconnects.
const passwordWork = new Capacity();

export function runPasswordWork<T>(work: () => Promise<T>): Promise<T> {
  const { passwordConcurrency, passwordQueueMax, passwordQueueTimeoutMs } = resourceLimits();
  return passwordWork.runQueued(passwordConcurrency, passwordQueueMax, passwordQueueTimeoutMs, work);
}
