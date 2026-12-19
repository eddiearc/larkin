import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { createLarkChannel as createRealLarkChannel } from "@larksuite/channel";
import {
  buildLarkChannelOptions,
  createHostShell,
  createIsolatedChannelCache,
} from "../../../dist/feishu/host-shell.mjs";
import { createAgentStateStore } from "../../../dist/agent/agent-state-store.mjs";

const BOT_A = { agentId: "cli_multiBotA", openId: "ou_bot_multi_a", name: "BotA" };
const BOT_B = { agentId: "cli_multiBotB", openId: "ou_bot_multi_b", name: "BotB" };

function createMultiBotChannelHarness(botsByAppId) {
  const captured = [];
  const channelPackage = {
    createLarkChannel(options) {
      const bot = botsByAppId.get(options.appId);
      assert.ok(bot, `unexpected appId ${options.appId}`);
      // Keep HostShell's exact options (including cache and safety); only swap transport
      // to webhook so connect() registers the real EventDispatcher + SafetyPipeline.
      const channel = createRealLarkChannel({ ...options, transport: "webhook" });
      channel.rawClient.request = async ({ url }) => {
        if (url === "/open-apis/bot/v3/info") {
          return { bot: { open_id: bot.openId, app_name: bot.name } };
        }
        return {};
      };
      captured.push({ appId: options.appId, options, channel });
      return channel;
    },
  };
  return { channelPackage, captured };
}

function feishuGroupMessageEvent({
  appId,
  eventId,
  chatId,
  messageId,
  senderId,
  text,
  mentions = [],
  createTimeMs = Date.now(),
}) {
  return {
    schema: "2.0",
    header: {
      event_id: eventId,
      event_type: "im.message.receive_v1",
      create_time: String(createTimeMs),
      token: "",
      app_id: appId,
      tenant_key: "tenant_test",
    },
    event: {
      sender: {
        sender_id: { open_id: senderId },
        sender_type: "user",
        tenant_key: "tenant_test",
      },
      message: {
        message_id: messageId,
        create_time: String(createTimeMs),
        chat_id: chatId,
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text }),
        ...(mentions.length ? { mentions } : {}),
      },
    },
  };
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out after ${timeoutMs}ms waiting for condition`);
}

function createTwoBotHostFixture(prefix, chatId) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(root, 0o700);
  const deliveries = [];
  const subscribers = [];
  const runtimeHost = {
    subscribe(listener) {
      subscribers.push(listener);
      return () => {};
    },
    async start(configs) {
      for (const config of configs) {
        for (const listener of subscribers) {
          listener({ type: "agent-status", agentId: config.agentId, status: "active" });
        }
      }
    },
    async deliver(deliveredAgentId, envelope) {
      deliveries.push({ agentId: deliveredAgentId, envelope });
      return { status: "accepted", deliveryId: `delivery-${deliveredAgentId}-${envelope.message_id}` };
    },
    async stop() {},
    async shutdown() {},
  };

  const makeAgent = (bot, extra = {}) => ({
    agentId: bot.agentId,
    name: bot.agentId,
    runtime: "codex",
    model: "gpt",
    feishuAppId: bot.agentId,
    feishuAppSecret: "fixture-secret",
    feishuProfile: bot.agentId,
    feishuDomain: "https://open.feishu.cn",
    larkConfigDir: path.join(root, "lark-cli-config", bot.agentId),
    workspaceDir: path.join(root, "agents", bot.agentId),
    stateDir: path.join(root, "state", "agents", bot.agentId),
    ...extra,
  });

  // Bot A receives all group messages without @ (noMentionChats); Bot B requires @.
  const agentA = makeAgent(BOT_A, { noMentionChats: [chatId] });
  const agentB = makeAgent(BOT_B);
  const botsByAppId = new Map([
    [BOT_A.agentId, BOT_A],
    [BOT_B.agentId, BOT_B],
  ]);

  const env = {
    LARKIN_HOME: root,
    LARKIN_CONFIG_DIR: root,
    LARKIN_SERVER_ID: "server-multi-bot-dedup",
    LARKIN_AGENTS_CONFIG: JSON.stringify([agentA, agentB]),
    LARKIN_INBOUND_DROUGHT_SEC: "0",
  };
  const { channelPackage, captured } = createMultiBotChannelHarness(botsByAppId);
  const host = createHostShell({
    env,
    runtimeHost,
    channelPackage,
    eventSourceStartDelayMs: 0,
    managedCliForAgent: () => ({ command: { command: "lark-cli", argsPrefix: [] }, env: {} }),
    execFileImpl: (_file, args, _opts, cb) => {
      const data = args.includes("bots")
        ? {
            items: [
              { open_id: BOT_A.openId, name: BOT_A.name },
              { open_id: BOT_B.openId, name: BOT_B.name },
            ],
          }
        : { items: [{ member_id: "ou_sender_alice", name: "Alice" }] };
      cb(null, JSON.stringify({ ok: true, data }), "");
    },
  });

  return {
    root,
    host,
    deliveries,
    captured,
    storeA: createAgentStateStore(root, BOT_A.agentId),
    storeB: createAgentStateStore(root, BOT_B.agentId),
  };
}

test("same-process Feishu channels for different bots do not share dedup cache for the same messageId", async () => {
  const chatId = "oc_group_multi_bot_iso";
  const fixture = createTwoBotHostFixture("larkin-multi-bot-dedup-", chatId);
  try {
    await fixture.host.start();
    await waitFor(
      () => fixture.captured.length === 2 && fixture.captured.every((entry) => entry.channel.connected),
    );

    const entryA = fixture.captured.find((entry) => entry.appId === BOT_A.agentId);
    const entryB = fixture.captured.find((entry) => entry.appId === BOT_B.agentId);
    assert.ok(entryA && entryB);

    const now = Date.now();
    const sharedMessageId1 = "om_group_shared_msg_1";
    const mentionsB = [{ key: "@_user_1", id: { open_id: BOT_B.openId }, name: BOT_B.name }];

    // Bot A receives the group message first; with delayMs=0 its SafetyPipeline
    // immediately finishes onMessage and commits `sharedMessageId1` into its SeenCache.
    await entryA.channel.dispatcher.invoke(
      feishuGroupMessageEvent({
        appId: BOT_A.agentId,
        eventId: "ev_shared_1_a",
        chatId,
        messageId: sharedMessageId1,
        senderId: "ou_sender_alice",
        text: "@_user_1 please inspect this bug",
        mentions: mentionsB,
        createTimeMs: now,
      }),
    );
    await waitFor(() => fixture.deliveries.some(
      (item) => item.agentId === BOT_A.agentId && item.envelope.message_id === sharedMessageId1,
    ));

    // Bot B receives the exact same group message afterwards and must NOT be dropped
    // by Bot A's `channel:seen` dedup entry.
    await entryB.channel.dispatcher.invoke(
      feishuGroupMessageEvent({
        appId: BOT_B.agentId,
        eventId: "ev_shared_1_b",
        chatId,
        messageId: sharedMessageId1,
        senderId: "ou_sender_alice",
        text: "@_user_1 please inspect this bug",
        mentions: mentionsB,
        createTimeMs: now,
      }),
    );
    await waitFor(() => fixture.deliveries.some(
      (item) => item.agentId === BOT_B.agentId && item.envelope.message_id === sharedMessageId1,
    ));

    // Also verify the reverse arrival order: Bot B commits first, then Bot A receives.
    const sharedMessageId2 = "om_group_shared_msg_2";
    await entryB.channel.dispatcher.invoke(
      feishuGroupMessageEvent({
        appId: BOT_B.agentId,
        eventId: "ev_shared_2_b",
        chatId,
        messageId: sharedMessageId2,
        senderId: "ou_sender_alice",
        text: "@_user_1 follow up",
        mentions: mentionsB,
        createTimeMs: now + 100,
      }),
    );
    await waitFor(() => fixture.deliveries.some(
      (item) => item.agentId === BOT_B.agentId && item.envelope.message_id === sharedMessageId2,
    ));

    await entryA.channel.dispatcher.invoke(
      feishuGroupMessageEvent({
        appId: BOT_A.agentId,
        eventId: "ev_shared_2_a",
        chatId,
        messageId: sharedMessageId2,
        senderId: "ou_sender_alice",
        text: "@_user_1 follow up",
        mentions: mentionsB,
        createTimeMs: now + 100,
      }),
    );
    await waitFor(() => fixture.deliveries.some(
      (item) => item.agentId === BOT_A.agentId && item.envelope.message_id === sharedMessageId2,
    ));

    assert.ok(entryA.options.cache, "Bot A channel must receive an explicit cache instance");
    assert.ok(entryB.options.cache, "Bot B channel must receive an explicit cache instance");
    assert.notEqual(
      entryA.options.cache,
      entryB.options.cache,
      "different bots in the same process must not share the same channel cache instance",
    );

    for (const messageId of [sharedMessageId1, sharedMessageId2]) {
      assert.equal(
        fixture.deliveries.filter((item) => item.agentId === BOT_A.agentId && item.envelope.message_id === messageId).length,
        1,
      );
      assert.equal(
        fixture.deliveries.filter((item) => item.agentId === BOT_B.agentId && item.envelope.message_id === messageId).length,
        1,
      );
      assert.equal(
        fixture.storeA.readNdjson("inbox").filter((row) => row.message_id === messageId).length,
        1,
      );
      assert.equal(
        fixture.storeB.readNdjson("inbox").filter((row) => row.message_id === messageId).length,
        1,
      );
    }
  } finally {
    await fixture.host.shutdown("multi-bot dedup isolation test complete");
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("a single Feishu channel still deduplicates repeated delivery of the same messageId", async () => {
  const channel = createRealLarkChannel({
    ...buildLarkChannelOptions({
      feishuAppId: "cli_singleBotDedup",
      feishuAppSecret: "fixture-secret",
      feishuDomain: "https://open.feishu.cn",
    }),
    transport: "webhook",
  });
  channel.rawClient.request = async ({ url }) => {
    if (url === "/open-apis/bot/v3/info") {
      return { bot: { open_id: "ou_bot_single", app_name: "SingleBot" } };
    }
    return {};
  };

  const received = [];
  channel.on({
    message(msg) {
      received.push(msg.messageId);
    },
  });

  try {
    await channel.connect();
    const now = Date.now();
    const duplicateMessageId = "om_same_bot_dup_1";

    await channel.dispatcher.invoke(
      feishuGroupMessageEvent({
        appId: "cli_singleBotDedup",
        eventId: "ev_single_dup_first",
        chatId: "oc_group_single_bot",
        messageId: duplicateMessageId,
        senderId: "ou_sender_alice",
        text: "first delivery",
        createTimeMs: now,
      }),
    );
    await waitFor(() => received.length === 1);

    // Redeliver the exact same messageId with a fresh event_id so only the SDK's
    // SeenCache (backed by the per-channel cache) is responsible for dropping it.
    await channel.dispatcher.invoke(
      feishuGroupMessageEvent({
        appId: "cli_singleBotDedup",
        eventId: "ev_single_dup_second",
        chatId: "oc_group_single_bot",
        messageId: duplicateMessageId,
        senderId: "ou_sender_alice",
        text: "duplicate delivery",
        createTimeMs: now,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 60));

    assert.deepEqual(received, [duplicateMessageId]);
  } finally {
    await channel.disconnect();
  }
});

test("createIsolatedChannelCache isolates instances, supports Symbol keys, expiry, and bounded eviction", async () => {
  const cacheA = createIsolatedChannelCache(2);
  const cacheB = createIsolatedChannelCache(2);
  const tokenKey = Symbol("tenant-access-token");

  await cacheA.set("om_1", "1", Date.now() + 60_000, { namespace: "channel:seen" });
  assert.equal(await cacheA.get("om_1", { namespace: "channel:seen" }), "1");
  assert.equal(await cacheB.get("om_1", { namespace: "channel:seen" }), undefined);

  await cacheA.set(tokenKey, "tok_a", Date.now() + 60_000, { namespace: "cli_appA" });
  assert.equal(await cacheA.get(tokenKey, { namespace: "cli_appA" }), "tok_a");
  assert.equal(await cacheA.get(tokenKey, { namespace: "cli_appB" }), undefined);

  await cacheA.set("om_expired", "1", Date.now() - 1, { namespace: "channel:seen" });
  assert.equal(await cacheA.get("om_expired", { namespace: "channel:seen" }), undefined);

  await cacheA.set("om_2", "1", Date.now() + 60_000, { namespace: "channel:seen" });
  await cacheA.set("om_3", "1", Date.now() + 60_000, { namespace: "channel:seen" });
  assert.equal(await cacheA.get("om_1", { namespace: "channel:seen" }), undefined, "oldest entry evicted over cap");
  assert.equal(await cacheA.get("om_2", { namespace: "channel:seen" }), "1");
  assert.equal(await cacheA.get("om_3", { namespace: "channel:seen" }), "1");

  await cacheA.set("om_forever", "ok", Infinity, { namespace: "no-expiry" });
  assert.equal(await cacheA.get("om_forever", { namespace: "no-expiry" }), "ok");
});
