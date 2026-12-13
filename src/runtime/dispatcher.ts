import { isBlockedExecutionError, isSlackRateLimitError } from "../slack/errors.ts";
import type { LiveEvent } from "../slack/event.ts";
import { sleepAbortable } from "../slack/rate-limit.ts";
import type { SlackWorkersRepository } from "../storage/repository.ts";
import type { WorkerInstance } from "./worker-host.ts";

interface Registration {
  worker: WorkerInstance;
  active: boolean;
  queues: Map<string, Promise<void>>;
  controller: AbortController;
}

// Inspect routing fields only. The original event is sent through structured clone.
function conversationKey({ accountId, event }: LiveEvent): string {
  const item = event.item as { channel?: string } | undefined;
  const message = (event.message ?? event.previous_message) as { thread_ts?: string } | undefined;
  const channel = event.channel ?? item?.channel;
  if (typeof channel === "string") {
    return JSON.stringify([accountId, "channel", channel, event.thread_ts ?? message?.thread_ts]);
  }
  return JSON.stringify([accountId, "event", event.type]);
}

export class EventDispatcher {
  private readonly workers = new Map<string, Registration>();

  constructor(private readonly repo: SlackWorkersRepository) {}

  registerWorker(worker: WorkerInstance, opts?: { deferStart?: boolean }): void {
    const { name, hasSlack } = worker.manifest;
    if (!hasSlack) return;
    this.workers.set(name, {
      worker,
      active: !opts?.deferStart && !this.repo.isPaused(name),
      queues: new Map(),
      controller: new AbortController(),
    });
  }

  startWorker(name: string): void {
    const state = this.workers.get(name);
    if (state) state.active = !this.repo.isPaused(name);
  }

  async unregisterWorker(name: string): Promise<void> {
    const state = this.workers.get(name);
    if (!state) return;
    this.workers.delete(name);
    state.controller.abort();
    state.worker.abortActiveCalls?.();
    await Promise.all(state.queues.values());
  }

  // The loader unregisters disabled Workers. Only terminal failures need SQLite here.
  dispatch(input: LiveEvent): void {
    const key = conversationKey(input);
    for (const [name, state] of this.workers) {
      if (!state.active) continue;
      const { queues } = state;
      const previous = queues.get(key) ?? Promise.resolve();
      const next = previous
        .then(() => this.execute(state, input))
        .catch((error) => console.error(`[dispatcher:${name}]`, error))
        .finally(() => {
          if (queues.get(key) === next) queues.delete(key);
        });
      queues.set(key, next);
    }
  }

  private async execute({ worker, controller }: Registration, input: LiveEvent): Promise<void> {
    const { name, retry } = worker.manifest;
    let retries = 0;
    let rateRetries = 0;
    while (!controller.signal.aborted) {
      try {
        await worker.dispatchEvent(input);
        return;
      } catch (error) {
        if (controller.signal.aborted && !isBlockedExecutionError(error)) {
          return;
        }
        let delay: number | undefined;
        if (isSlackRateLimitError(error)) {
          if (rateRetries < 3 && error.retryAfterSec <= 300) {
            rateRetries++;
            delay = Math.max(1, error.retryAfterSec) * 1000;
          }
        } else if (!isBlockedExecutionError(error) && retries < retry.maxRetries) {
          delay = Math.min(2_147_483_647, retry.backoffMs * 2 ** retries);
          retries++;
        }
        if (delay !== undefined) {
          await sleepAbortable(delay, controller.signal);
          continue;
        }
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[dispatcher:${name}] ${input.event.type} failed:`, message);
        this.repo.logs.append({
          workerName: name,
          level: "error",
          source: `slack:${input.event.type}`,
          message,
          data: { accountId: input.accountId, attempts: retries + rateRetries + 1 },
        });
        return;
      }
    }
  }
}
