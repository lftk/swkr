type SlackMethodKind = "blocked" | "read" | "write";

const READ_ONLY_EXACT_METHODS = new Set([
  "auth.test",
  "api.test",
  "team.info",
  "team.profile.get",
  "users.conversations",
  "users.identity",
  "users.lookupByEmail",
  "conversations.members",
  "chat.getPermalink",
  "subscriptions.thread.getView",
]);

const READ_ONLY_SUFFIXES = [
  ".info",
  ".list",
  ".history",
  ".replies",
  ".counts",
  ".getPresence",
  ".get",
  ".lookup",
];

export function getBlockedMethodReason(method: string): string | null {
  if (!/^[a-zA-Z][\w]*(?:\.[\w]+)*$/.test(method)) return "Invalid Slack method";
  return null;
}

export function classifySlackMethod(method: string): SlackMethodKind {
  if (getBlockedMethodReason(method)) {
    return "blocked";
  }
  if (
    READ_ONLY_EXACT_METHODS.has(method) ||
    method.startsWith("search.") ||
    READ_ONLY_SUFFIXES.some((suffix) => method.endsWith(suffix))
  ) {
    return "read";
  }
  return "write";
}
