/** Wire format, including RTM events outside the public Events API. */
export interface SlackFrame {
  type: string;
  [key: string]: unknown;
}

export interface LiveEvent {
  accountId: string;
  selfUserId: string | null;
  event: SlackFrame;
}

const CONTROL_FRAMES = new Set(["hello", "ping", "pong", "reconnect_url", "goodbye"]);

export function isSlackEvent(value: unknown): value is SlackFrame {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { type } = value as Record<string, unknown>;
  return (
    typeof type === "string" &&
    type.length > 0 &&
    !CONTROL_FRAMES.has(type) &&
    !Object.hasOwn(value, "reply_to")
  );
}
