import { SlackRateLimitError } from "./errors.ts";

const MAX_WRITE_RETRIES = 3;

interface RateLimitScheduleOptions {
  signal?: AbortSignal;
  /** Maximum wait for Slack rate limits, in milliseconds. */
  maxWaitMs?: number;
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal?.aborted);
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Per-account serialized rate-limit queue with automatic 429 Retry-After backoff.
 */
export class RateLimitQueue {
  private chain: Promise<void> = Promise.resolve();
  private blockedUntilMs = 0;
  // Only Slack 429s count toward the wait budget. Normal pacing also sets blockedUntilMs.
  private rateLimitUntilMs = 0;
  private readonly pendingWaiters = new Set<() => void>();

  constructor(private readonly minIntervalMs = 250) {}

  private notifyWaiters(): void {
    for (const check of [...this.pendingWaiters]) {
      check();
    }
  }

  schedule<T>(fn: () => Promise<T>, opts?: RateLimitScheduleOptions): Promise<T> {
    if (opts?.signal?.aborted) {
      return Promise.reject(opts.signal.reason ?? new Error("Aborted"));
    }
    if (opts?.maxWaitMs !== undefined) {
      const preRateLimitMs = this.rateLimitUntilMs - Date.now();
      if (preRateLimitMs > opts.maxWaitMs) {
        return Promise.reject(new SlackRateLimitError(Math.ceil(preRateLimitMs / 1000)));
      }
    }

    let resolveOut!: (value: T) => void;
    let rejectOut!: (reason: unknown) => void;
    let settled = false;
    let executing = false;
    let budgetTimer: ReturnType<typeof setTimeout> | null = null;

    const queuedAt = Date.now();

    const checkRateLimitBudget = () => {
      if (settled || executing || opts?.maxWaitMs === undefined) return;
      const remainingRateLimitMs = this.rateLimitUntilMs - Date.now();
      if (remainingRateLimitMs <= 0) return;
      const remainingBudget = opts.maxWaitMs - (Date.now() - queuedAt);
      if (remainingRateLimitMs > remainingBudget) {
        finishReject(new SlackRateLimitError(Math.ceil(remainingRateLimitMs / 1000)));
      }
    };

    const cleanupGuards = () => {
      if (budgetTimer) {
        clearTimeout(budgetTimer);
        budgetTimer = null;
      }
      this.pendingWaiters.delete(checkRateLimitBudget);
      opts?.signal?.removeEventListener("abort", onSignalAbort);
    };

    const finishResolve = (value: T) => {
      if (settled) return;
      settled = true;
      cleanupGuards();
      resolveOut(value);
    };

    const finishReject = (reason: unknown) => {
      if (settled) return;
      settled = true;
      cleanupGuards();
      rejectOut(reason);
    };

    const onSignalAbort = () => {
      if (!executing) {
        finishReject(opts?.signal?.reason ?? new Error("Aborted"));
      }
    };

    const resultPromise = new Promise<T>((resolve, reject) => {
      resolveOut = resolve;
      rejectOut = reject;
    });

    if (opts?.signal) {
      opts.signal.addEventListener("abort", onSignalAbort, { once: true });
    }
    if (opts?.maxWaitMs !== undefined) {
      // Recheck when another request receives a 429, even after the budget timer fires.
      this.pendingWaiters.add(checkRateLimitBudget);
      budgetTimer = setTimeout(checkRateLimitBudget, Math.max(0, opts.maxWaitMs));
    }

    this.chain = this.chain.then(async () => {
      let attempt = 0;
      while (!settled) {
        if (opts?.signal?.aborted) {
          finishReject(opts.signal.reason ?? new Error("Aborted"));
          return;
        }
        const waitMs = this.blockedUntilMs - Date.now();
        if (waitMs > 0) {
          const remainingRateLimitMs = this.rateLimitUntilMs - Date.now();
          if (opts?.maxWaitMs !== undefined && remainingRateLimitMs > 0) {
            const remainingBudget = opts.maxWaitMs - (Date.now() - queuedAt);
            if (remainingRateLimitMs > remainingBudget) {
              finishReject(new SlackRateLimitError(Math.ceil(remainingRateLimitMs / 1000)));
              return;
            }
          }
          const completed = await sleepAbortable(waitMs, opts?.signal);
          if (settled) return;
          if (!completed) {
            finishReject(opts?.signal?.reason ?? new Error("Aborted"));
            return;
          }
        }
        if (settled) return;

        executing = true;
        this.pendingWaiters.delete(checkRateLimitBudget);
        if (budgetTimer) {
          clearTimeout(budgetTimer);
          budgetTimer = null;
        }
        try {
          const result = await fn();
          this.blockedUntilMs = Math.max(this.blockedUntilMs, Date.now() + this.minIntervalMs);
          finishResolve(result);
          return;
        } catch (err) {
          executing = false;
          if (err instanceof SlackRateLimitError) {
            const retryMs = Math.max(1000, err.retryAfterSec * 1000);
            const until = Date.now() + retryMs;
            this.rateLimitUntilMs = Math.max(this.rateLimitUntilMs, until);
            this.blockedUntilMs = Math.max(this.blockedUntilMs, until);
            this.notifyWaiters();
            const remainingBudget =
              opts?.maxWaitMs !== undefined ? opts.maxWaitMs - (Date.now() - queuedAt) : undefined;
            const withinBudget = remainingBudget === undefined || retryMs <= remainingBudget;
            if (attempt < MAX_WRITE_RETRIES && withinBudget && !opts?.signal?.aborted && !settled) {
              attempt += 1;
              continue;
            }
          }
          finishReject(err);
          return;
        }
      }
    });

    return resultPromise;
  }
}
