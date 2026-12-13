export class SlackRateLimitError extends Error {
  readonly code = "RATE_LIMITED";
  constructor(
    public readonly retryAfterSec: number,
    message = `Slack rate limited; retry after ${retryAfterSec}s`,
  ) {
    super(message);
    this.name = "SlackRateLimitError";
  }
}

export function isSlackRateLimitError(
  err: unknown,
): err is Error & { code: "RATE_LIMITED"; retryAfterSec: number } {
  return (
    err instanceof SlackRateLimitError ||
    (err instanceof Error &&
      (err as { code?: unknown }).code === "RATE_LIMITED" &&
      typeof (err as { retryAfterSec?: unknown }).retryAfterSec === "number")
  );
}

export class BlockedExecutionError extends Error {
  readonly code = "BLOCKED";
  constructor(message: string) {
    super(message.startsWith("[BLOCKED]") ? message : `[BLOCKED] ${message}`);
    this.name = "BlockedExecutionError";
  }
}

export function isBlockedExecutionError(err: unknown): err is BlockedExecutionError {
  return (
    err instanceof BlockedExecutionError ||
    (err instanceof Error && (err as { code?: unknown }).code === "BLOCKED")
  );
}

export class SlackAuthError extends Error {
  constructor(
    public readonly code: string,
    message = `Slack auth invalid: ${code}`,
  ) {
    super(message);
    this.name = "SlackAuthError";
  }
}
