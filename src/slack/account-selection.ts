import { SlackAuthError } from "./errors.ts";
import type { LiveEvent } from "./event.ts";

export interface SelectableSlackAccount {
  accountId: string;
  selfUserId: string | null;
  auth?: "unknown" | "valid" | "invalid";
}

export interface ResolvedAccountContext {
  accountId: string;
  selfUserId: string;
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isValidLiveEvent(value: unknown): value is LiveEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (!isNonEmptyString(candidate.accountId) || !isNonEmptyString(candidate.selfUserId)) {
    return false;
  }
  const ev = candidate.event;
  if (!ev || typeof ev !== "object" || Array.isArray(ev)) return false;
  return isNonEmptyString((ev as Record<string, unknown>).type);
}

export function isSelectableAccount(
  account: SelectableSlackAccount,
): account is SelectableSlackAccount & ResolvedAccountContext {
  return (
    isNonEmptyString(account.accountId) &&
    isNonEmptyString(account.selfUserId) &&
    account.auth !== "invalid"
  );
}

function validateTargetAccount(
  accounts: readonly SelectableSlackAccount[],
  target: string,
): ResolvedAccountContext {
  if (!isNonEmptyString(target)) {
    throw new Error("Invalid Slack account ID: expected a non-empty string.");
  }
  const account = accounts.find((a) => a.accountId === target);
  if (!account) {
    throw new Error(`Slack account "${target}" is not registered`);
  }
  if (account.auth === "invalid") {
    throw new SlackAuthError("invalid_auth");
  }
  if (!isNonEmptyString(account.selfUserId)) {
    throw new Error(
      `Slack account "${target}" has no verified selfUserId. Remove the account with "swkr auth remove ${target}" and re-import via "swkr auth import", or import under a new alias.`,
    );
  }
  return { accountId: account.accountId, selfUserId: account.selfUserId };
}

export function selectExecutionAccount(
  accounts: readonly SelectableSlackAccount[],
  opts: { requested?: string; fallback?: string } = {},
): ResolvedAccountContext {
  if (opts.requested !== undefined) {
    return validateTargetAccount(accounts, opts.requested);
  }
  if (opts.fallback !== undefined) {
    return validateTargetAccount(accounts, opts.fallback);
  }
  const firstValid = accounts.find(isSelectableAccount);
  if (firstValid) {
    return { accountId: firstValid.accountId, selfUserId: firstValid.selfUserId };
  }
  if (accounts.length === 0) {
    throw new Error("No Slack accounts are registered");
  }
  throw new Error(
    'No valid Slack account is available (accounts are invalid or missing verified selfUserId). Remove invalid aliases with "swkr auth remove <account>" and re-import via "swkr auth import".',
  );
}
