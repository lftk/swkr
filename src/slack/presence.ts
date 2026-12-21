import type { PresenceWatch } from "../sdk/index.ts";

// Each Worker instance owns a distinct map, even while two instances share a name.
export type PresenceWatches = Map<string, Set<string>>;

export class PresenceSubscriptions {
  private readonly active = new Set<PresenceWatches>();
  private readonly pending = new Map<string, Promise<void>>();

  constructor(private send?: (accountId: string, users: string[]) => Promise<void>) {}

  // Dev Workers can finish init before their daemon event stream opens.
  async connect(send: (accountId: string, users: string[]) => Promise<void>): Promise<void> {
    this.send = send;
    const accounts = new Set<string>();
    for (const watches of this.active) {
      for (const id of watches.keys()) accounts.add(id);
    }
    await Promise.all([...accounts].map((id) => this.sync(id)));
  }

  disconnect(): void {
    this.send = undefined;
  }

  list(watches: PresenceWatches, accountId?: string): PresenceWatch[] {
    const accounts = accountId === undefined ? [...watches.keys()].sort() : [accountId];
    return accounts.flatMap((id) =>
      [...(watches.get(id) ?? [])].sort().map((user) => ({ accountId: id, user })),
    );
  }

  private enqueue(accountId: string, fn: () => Promise<void> | void): Promise<void> {
    const last = this.pending.get(accountId) ?? Promise.resolve();
    const next = last.then(fn, fn);
    this.pending.set(accountId, next);
    return next.finally(() => {
      if (this.pending.get(accountId) === next) this.pending.delete(accountId);
    });
  }

  private sendCurrent(accountId: string): Promise<void> | void {
    if (!this.send) return;
    const users = new Set<string>();
    for (const watches of this.active) {
      for (const user of watches.get(accountId) ?? []) users.add(user);
    }
    return this.send(accountId, [...users].sort());
  }

  async update(
    watches: PresenceWatches,
    accountId: string,
    user: string,
    watch: boolean,
  ): Promise<void> {
    // During init changes are visible to this instance only. Retired instances stay detached.
    if (!this.active.has(watches)) {
      const users = watches.get(accountId) ?? new Set<string>();
      if (users.has(user) === watch) return;
      if (watch) users.add(user);
      else users.delete(user);
      if (users.size) watches.set(accountId, users);
      else watches.delete(accountId);
      return;
    }

    await this.enqueue(accountId, async () => {
      if (!this.active.has(watches)) return;
      const users = watches.get(accountId) ?? new Set<string>();
      if (users.has(user) === watch) return;

      if (watch) users.add(user);
      else users.delete(user);
      if (users.size) watches.set(accountId, users);
      else watches.delete(accountId);

      try {
        await this.sendCurrent(accountId);
      } catch (err) {
        const current = watches.get(accountId) ?? new Set<string>();
        if (watch) current.delete(user);
        else current.add(user);
        if (current.size) watches.set(accountId, current);
        else watches.delete(accountId);
        throw err;
      }
    });
  }

  async replace(previous?: PresenceWatches, next?: PresenceWatches): Promise<void> {
    const accounts = new Set<string>();
    if (previous && this.active.delete(previous)) {
      for (const id of previous.keys()) accounts.add(id);
    }
    if (next) {
      this.active.add(next);
      for (const id of next.keys()) accounts.add(id);
    }
    // Dev sessions can publish a new snapshot for just one account.
    await Promise.all(
      [...accounts].filter((id) => previous?.get(id) !== next?.get(id)).map((id) => this.sync(id)),
    );
  }

  // Serialize IPC sends per account so a delayed update cannot overwrite a newer snapshot.
  async sync(accountId: string): Promise<void> {
    if (!this.send) return;
    await this.enqueue(accountId, () => this.sendCurrent(accountId));
  }
}
