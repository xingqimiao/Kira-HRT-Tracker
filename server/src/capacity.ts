import { resourceLimits } from './config.ts';

export class CapacityExceeded extends Error {
  constructor() {
    super('service busy; try again shortly');
  }
}

/** Refuse excess work immediately. A waiting queue would retain request data. */
export class Capacity {
  private active = 0;

  acquire(max: number): () => void {
    if (this.active >= max) throw new CapacityExceeded();
    this.active++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.active--;
    };
  }

  async run<T>(max: number, work: () => Promise<T>): Promise<T> {
    const release = this.acquire(max);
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
  return passwordWork.run(resourceLimits().passwordConcurrency, work);
}
