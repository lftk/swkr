import { expect, test } from "bun:test";
import { SlackHub, type LiveEvent } from "../src/slack/index.ts";
import { openDatabase } from "../src/storage/db.ts";
import { SlackWorkersRepository } from "../src/storage/repository.ts";
import { localSlack, until } from "./local-slack.ts";

async function start(local: ReturnType<typeof localSlack>) {
  const repo = new SlackWorkersRepository(openDatabase(":memory:"));
  const received: LiveEvent[] = [];
  const hub = new SlackHub(repo, {
    onEvent: (input) => received.push(input),
    writeMinIntervalMs: 0,
  });
  hub.registerAccount(local.client);
  await hub.startAll();
  return {
    hub,
    received,
    async close() {
      await hub.stopAll();
      await local.stop();
      repo.db.close();
    },
  };
}

test("Web API and WebSocket handshake both send the Chrome for macOS User-Agent", async () => {
  const local = localSlack();
  const { close } = await start(local);
  try {
    const expected =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36";
    expect(local.userAgents).toEqual([expected, expected]);
  } finally {
    await close();
  }
});

test("real WS forwards intact native frames, including private events, reconnecting without history", async () => {
  const local = localSlack();
  const { received, close } = await start(local);
  try {
    const original = { type: "message", channel: "D", ts: "1.000002", user: "U", text: "manual" };
    const events = [
      original,
      {
        type: "message",
        subtype: "message_changed",
        channel: "D",
        previous_message: original,
        message: { ...original, text: "edited" },
        event_ts: "2.000001",
        hidden: true,
      },
      { type: "presence_change", users: ["U1", "U2"], presence: "away" },
      { type: "presence_change", user: "U3", presence: "active" },
      {
        type: "reaction_added",
        item: { type: "message", channel: "D", ts: original.ts },
        reaction: "eyes",
      },
      { type: "channel_marked", channel: "D" },
      { type: "user_typing", channel: "D", user: "U" },
      { type: "private_unknown", x: { deep: [1, 2] } },
    ];
    for (const type of ["hello", "ping", "pong", "reconnect_url"]) local.send({ type });
    local.send({ reply_to: 10, ok: true });
    local.send({ type: "ack", reply_to: 0, ok: true });
    for (const event of events) local.send(event);
    local.send({ type: "goodbye" });
    await until(() => local.requests.length >= 2 && local.client.isConnected());
    expect(received).toEqual(
      events.map((event) => ({ accountId: "work", selfUserId: "U", event })),
    );
    expect(local.requests.map((r) => r.method)).toEqual(["rtm.connect", "rtm.connect"]);
  } finally {
    await close();
  }
});

test("presence updates only affect open dev sessions and cannot revive a closed session", async () => {
  const local = localSlack();
  const { hub, close } = await start(local);
  try {
    await until(() => local.frames.length === 1);
    await hub.setDevPresenceUsers("one", "work", ["early"]);
    hub.openDevPresenceSession("one");
    await hub.setDevPresenceUsers("one", "work", ["active"]);
    await hub.clearDevPresenceSession("one");
    await hub.setDevPresenceUsers("one", "work", ["late"]);
    hub.openDevPresenceSession("two");
    await hub.setDevPresenceUsers("two", "work", ["peer"]);
    await until(() => local.frames.length >= 4);
    expect(local.frames).toEqual(
      [[], ["active"], [], ["peer"]].map((ids) => ({ type: "presence_sub", ids })),
    );
  } finally {
    await close();
  }
});

test("Singleflight shares concurrent reads, later requests stay fresh, invalid methods are blocked, and *.mark writes succeed", async () => {
  let reads = 0;
  const local = localSlack(async ({ method }) => {
    if (method === "users.info") {
      await Bun.sleep(20);
      return Response.json({ ok: true, rev: ++reads });
    }
  });
  const { hub, close } = await start(local);
  try {
    const read = () => hub.callApi("work", "users.info", { user: "U", include_locale: true });
    expect(
      await Promise.all([
        read(),
        hub.callApi("work", "users.info", { include_locale: true, user: "U" }),
      ]),
    ).toEqual([
      { ok: true, rev: 1 },
      { ok: true, rev: 1 },
    ]);
    expect(await read()).toEqual({ ok: true, rev: 2 });
    for (const method of ["", "../evil", "bad..method"]) {
      await expect(hub.callApi("work", method)).rejects.toThrow("Invalid Slack method");
    }
    expect(
      await hub.callApi("work", "conversations.mark", { channel: "C1", ts: "1.0" }),
    ).toMatchObject({ ok: true });
    expect(local.requests).toHaveLength(4);
    expect(local.requests[3]?.method).toBe("conversations.mark");
  } finally {
    await close();
  }
});

test("write queue holds later requests during Retry-After", async () => {
  const calls: number[] = [];
  const local = localSlack(({ method }) => {
    if (method === "rtm.connect") return;
    calls.push(Date.now());
    if (calls.length === 1)
      return new Response(null, { status: 429, headers: { "Retry-After": "1" } });
  });
  const { hub, close } = await start(local);
  try {
    await Promise.all(
      ["chat.postMessage", "reactions.add"].map((method) => hub.callApi("work", method)),
    );
    expect(calls[1]! - calls[0]!).toBeGreaterThanOrEqual(990);
    expect(local.requests.slice(1).map((r) => r.method)).toEqual([
      "chat.postMessage",
      "chat.postMessage",
      "reactions.add",
    ]);
  } finally {
    await close();
  }
});

test("RTM forwards self messages before and after the postMessage response without buffering", async () => {
  const posted = { type: "message", channel: "C1", ts: "1.1", user: "U", text: "posted" };
  const manual = { ...posted, ts: "1.2", text: "manual" };
  const other = { ...posted, ts: "1.3", user: "U2", text: "hello" };
  const edit = { ...posted, subtype: "message_changed", message: { ...posted, text: "edited" } };
  const response = Promise.withResolvers<Response>();
  const local = localSlack(async ({ method }) => {
    if (method !== "chat.postMessage") return;
    local.send(posted);
    local.send(manual);
    local.send(other);
    return response.promise;
  });
  const { hub, received, close } = await start(local);
  const post = hub.callApi("work", "chat.postMessage", { channel: "#general", text: posted.text });
  try {
    // Keep HTTP blocked until the events have crossed the WebSocket and the hub.
    await until(() => received.length >= 3, 1500);
    expect(received.map(({ event }) => event)).toEqual([posted, manual, other]);
    const result = { ok: true, channel: posted.channel, ts: posted.ts };
    response.resolve(Response.json(result));
    expect(await post).toEqual(result);

    local.send(posted);
    local.send(edit);
    await until(() => received.some(({ event }) => event.subtype === "message_changed"));
    expect(received).toEqual(
      [posted, manual, other, posted, edit].map((event) => ({
        accountId: "work",
        selfUserId: "U",
        event,
      })),
    );
  } finally {
    response.resolve(Response.json({ ok: true }));
    await post.catch(() => {});
    await close();
  }
});

test("presence_sub waits for RTM hello on initial connect and reconnect, ignoring duplicate hello", async () => {
  const local = localSlack(undefined, { autoHello: false });
  const repo = new SlackWorkersRepository(openDatabase(":memory:"));
  const hub = new SlackHub(repo, { writeMinIntervalMs: 0 });
  hub.registerAccount(local.client);
  hub.openDevPresenceSession("dev");
  await hub.setDevPresenceUsers("dev", "work", ["U1"]);

  const started = hub.startAll();
  try {
    // WebSocket opens, but server has not sent `hello` yet.
    await until(() => local.sockets.size === 1);
    await hub.setDevPresenceUsers("dev", "work", ["U1", "U2"]);
    await local.client.subscribePresence(["U_LEAK"]);
    await Bun.sleep(50);
    expect(local.client.isConnected()).toBe(false);
    expect(local.frames).toEqual([]);

    // Once Slack sends `hello`, client becomes connected and syncs the latest watch list.
    local.send({ type: "hello" });
    await started;
    await until(() => local.frames.length === 1);
    expect(local.client.isConnected()).toBe(true);
    expect(local.frames).toEqual([{ type: "presence_sub", ids: ["U1", "U2"] }]);

    // A stray duplicate `hello` on the same socket does not trigger a duplicate sync.
    local.send({ type: "hello" });
    await Bun.sleep(50);
    expect(local.frames).toHaveLength(1);

    // Trigger a reconnect via `goodbye`: new WS opens without `hello` yet.
    const firstSocket = [...local.sockets][0]!;
    local.send({ type: "goodbye" });
    await until(() => local.requests.length >= 2 && local.sockets.size === 1 && !local.sockets.has(firstSocket));
    await Bun.sleep(50);
    expect(local.client.isConnected()).toBe(false);
    expect(local.frames).toHaveLength(1);

    // After the reconnected socket receives `hello`, presence_sub is re-sent once.
    local.send({ type: "hello" });
    await until(() => local.frames.length === 2);
    expect(local.client.isConnected()).toBe(true);
    expect(local.frames).toEqual([
      { type: "presence_sub", ids: ["U1", "U2"] },
      { type: "presence_sub", ids: ["U1", "U2"] },
    ]);
  } finally {
    await hub.stopAll();
    await started.catch(() => {});
    await local.stop();
    repo.db.close();
  }
});

test("connectWs times out if WebSocket opens without receiving RTM hello", async () => {
  const local = localSlack(undefined, {
    autoHello: false,
    clientOptions: { connectTimeoutMs: 120 },
  });
  try {
    await expect(
      local.client.start({
        onEvent() {},
        onConnected() {},
        onDisconnected() {},
        onAuthInvalid() {},
      }),
    ).rejects.toThrow("Timed out waiting for Slack RTM hello");
    expect(local.client.isConnected()).toBe(false);
    expect(local.frames).toEqual([]);
  } finally {
    await local.client.stop();
    await local.stop();
  }
});
