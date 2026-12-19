import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { createLarkChannel as createRealLarkChannel } from "@larksuite/channel";
import { createHostShell } from "../../../dist/feishu/host-shell.mjs";
import { createAgentStateStore } from "../../../dist/agent/agent-state-store.mjs";
import { projectInboxCheck } from "../../../dist/agent/inbox-projection.mjs";

const BOT_OPEN_ID = "ou_bot_fixture";
const BOT_NAME = "FixtureBot";

function createRealChannelHarness() {
  const captured = [];
  const channelPackage = {
    createLarkChannel(options) {
      // Preserve HostShell's exact safety/policy/outbound options; only swap transport
      // to webhook so connect() skips network WebSocket handshake while registering
      // the real EventDispatcher + SafetyPipeline + ChatPipelineManager.
      const channel = createRealLarkChannel({ ...options, transport: "webhook" });
      channel.rawClient.request = async ({ url }) => {
        if (url === "/open-apis/bot/v3/info") {
          return { bot: { open_id: BOT_OPEN_ID, app_name: BOT_NAME } };
        }
        return {};
      };
      captured.push({ options, channel });
      return channel;
    },
  };
  return { channelPackage, captured };
}

function feishuGroupMessageEvent({
  appId,
  chatId,
  messageId,
  senderId,
  senderType = "user",
  text,
  threadId,
  parentId,
  rootId,
  mentions = [],
  createTimeMs = Date.now(),
}) {
  return {
    schema: "2.0",
    header: {
      event_id: `ev_${messageId}`,
      event_type: "im.message.receive_v1",
      create_time: String(createTimeMs),
      token: "",
      app_id: appId,
      tenant_key: "tenant_test",
    },
    event: {
      sender: {
        sender_id: { open_id: senderId },
        sender_type: senderType,
        tenant_key: "tenant_test",
      },
      message: {
        message_id: messageId,
        ...(rootId ? { root_id: rootId } : {}),
        ...(parentId ? { parent_id: parentId } : {}),
        ...(threadId ? { thread_id: threadId } : {}),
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

function botMention(key = "@_user_1") {
  return { key, id: { open_id: BOT_OPEN_ID }, name: BOT_NAME };
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out after ${timeoutMs}ms waiting for condition`);
}

function createHostFixture(prefix, agentId) {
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
      return { status: "accepted", deliveryId: `delivery-${envelope.message_id}` };
    },
    async stop() {},
    async shutdown() {},
  };
  const agent = {
    agentId,
    name: agentId,
    runtime: "codex",
    model: "gpt",
    feishuAppId: agentId,
    feishuAppSecret: "fixture-secret",
    feishuProfile: agentId,
    feishuDomain: "https://open.feishu.cn",
    larkConfigDir: path.join(root, "lark-cli-config"),
    workspaceDir: path.join(root, "agents", agentId),
    stateDir: path.join(root, "state", "agents", agentId),
  };
  const env = {
    LARKIN_HOME: root,
    LARKIN_CONFIG_DIR: root,
    LARKIN_SERVER_ID: `server-${agentId}`,
    LARKIN_AGENTS_CONFIG: JSON.stringify([agent]),
    LARKIN_INBOUND_DROUGHT_SEC: "0",
  };
  const { channelPackage, captured } = createRealChannelHarness();
  const host = createHostShell({
    env,
    runtimeHost,
    channelPackage,
    eventSourceStartDelayMs: 0,
    managedCliForAgent: () => ({ command: { command: "lark-cli", argsPrefix: [] }, env: {} }),
    execFileImpl: (_file, args, _opts, cb) => {
      const data = args.includes("bots")
        ? { items: [{ open_id: BOT_OPEN_ID, name: BOT_NAME }, { open_id: "ou_other_bot", name: "HelperBot" }] }
        : {
            items: [
              { member_id: "ou_sender_a", name: "SenderA" },
              { member_id: "ou_sender_b", name: "SenderB" },
              { member_id: "ou_alice", name: "Alice" },
              { member_id: "ou_bob", name: "Bob" },
            ],
          };
      cb(null, JSON.stringify({ ok: true, data }), "");
    },
  });
  const store = createAgentStateStore(root, agentId);
  return { root, agent, env, host, store, deliveries, captured };
}

test("real @larksuite/channel isolates cross-sender thread vs main-chat messages arriving together", async () => {
  const agentId = "cli_nomergeRealA1";
  const fixture = createHostFixture("larkin-real-nomerge-repro-", agentId);
  const chatId = "oc_group_repro_a1";
  const threadId = "omt_thread_repro_a1";
  try {
    await fixture.host.start();
    await waitFor(() => fixture.captured.length === 1 && fixture.captured[0].channel.connected);
    const { options, channel } = fixture.captured[0];
    assert.equal(options.batch, undefined);
    assert.deepEqual(options.safety, {
      batch: { text: { delayMs: 0 }, media: { delayMs: 0 } },
      chatQueue: { mergeWhileBusy: false },
    });

    const now = Date.now();
    // Thread @mention from sender A followed immediately by an unmentioned
    // main-chat message from sender B within the SDK's 600ms debounce window.
    await Promise.all([
      channel.dispatcher.invoke(feishuGroupMessageEvent({
        appId: agentId,
        chatId,
        messageId: "om_msg_sender_a_thread",
        senderId: "ou_sender_a",
        threadId,
        rootId: "om_topic_root",
        text: "@_user_1 reassign this thread to Carol",
        mentions: [botMention("@_user_1")],
        createTimeMs: now,
      }), { needCheck: false }),
      channel.dispatcher.invoke(feishuGroupMessageEvent({
        appId: agentId,
        chatId,
        messageId: "om_msg_sender_b_main",
        senderId: "ou_sender_b",
        text: "New bug report in the main group chat",
        createTimeMs: now + 10,
      }), { needCheck: false }),
    ]);

    await waitFor(() => fixture.store.readNdjson("inbox").length === 2);

    const check = projectInboxCheck(fixture.store.readNdjson("inbox"));
    assert.deepEqual(
      check.targets.map((entry) => ({ target: entry.target, pending_count: entry.pending_count })),
      [
        { target: `chat:${chatId}`, pending_count: 1 },
        { target: `thread:${chatId}:${threadId}`, pending_count: 1 },
      ],
    );

    const threadPoll = fixture.store.pollInbox({ target: `thread:${chatId}:${threadId}`, limit: 1 });
    assert.equal(threadPoll.envelopes.length, 1);
    assert.equal(threadPoll.envelopes[0].message_id, "om_msg_sender_a_thread");
    assert.equal(threadPoll.envelopes[0].sender_id, "ou_sender_a");
    assert.equal(threadPoll.envelopes[0].sender_name, "SenderA");
    assert.equal(threadPoll.envelopes[0].sender_type, "human");
    assert.equal(threadPoll.envelopes[0].thread_id, threadId);
    assert.equal(threadPoll.envelopes[0].root_id, "om_topic_root");
    assert.equal(threadPoll.envelopes[0].mentions_you, true);
    assert.equal(threadPoll.envelopes[0].wake, true);
    assert.equal(threadPoll.envelopes[0].content, "reassign this thread to Carol");

    const mainPoll = fixture.store.pollInbox({ target: `chat:${chatId}`, limit: 1 });
    assert.equal(mainPoll.envelopes.length, 1);
    assert.equal(mainPoll.envelopes[0].message_id, "om_msg_sender_b_main");
    assert.equal(mainPoll.envelopes[0].sender_id, "ou_sender_b");
    assert.equal(mainPoll.envelopes[0].sender_name, "SenderB");
    assert.equal(mainPoll.envelopes[0].sender_type, "human");
    assert.equal(mainPoll.envelopes[0].thread_id, null);
    assert.equal(mainPoll.envelopes[0].mentions_you, false);
    assert.equal(mainPoll.envelopes[0].wake, undefined);
    assert.equal(mainPoll.envelopes[0].content, "New bug report in the main group chat");

    // Only the @mentioned thread message should have woken RuntimeHost.
    assert.deepEqual(
      fixture.deliveries.map((entry) => entry.envelope.message_id),
      ["om_msg_sender_a_thread"],
    );
  } finally {
    await fixture.host.shutdown("repro test complete");
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("real @larksuite/channel keeps cross-sender, thread-vs-main, cross-thread, and rapid same-sender messages unmerged", async () => {
  const agentId = "cli_nomergeRealB2";
  const fixture = createHostFixture("larkin-real-nomerge-matrix-", agentId);
  try {
    await fixture.host.start();
    await waitFor(() => fixture.captured.length === 1 && fixture.captured[0].channel.connected);
    const { channel } = fixture.captured[0];
    const now = Date.now();

    // 1. Same chat, different senders (human + human + other bot) in main chat.
    const chatDiffSenders = "oc_diff_senders";
    await Promise.all([
      channel.dispatcher.invoke(feishuGroupMessageEvent({
        appId: agentId,
        chatId: chatDiffSenders,
        messageId: "om_alice_main",
        senderId: "ou_alice",
        text: "@_user_1 Alice question",
        mentions: [botMention()],
        createTimeMs: now,
      }), { needCheck: false }),
      channel.dispatcher.invoke(feishuGroupMessageEvent({
        appId: agentId,
        chatId: chatDiffSenders,
        messageId: "om_bob_main",
        senderId: "ou_bob",
        text: "@_user_1 Bob question",
        mentions: [botMention()],
        createTimeMs: now + 5,
      }), { needCheck: false }),
      channel.dispatcher.invoke(feishuGroupMessageEvent({
        appId: agentId,
        chatId: chatDiffSenders,
        messageId: "om_other_bot_main",
        senderId: "ou_other_bot",
        senderType: "bot",
        text: "@_user_1 HelperBot ping",
        mentions: [botMention()],
        createTimeMs: now + 7,
      }), { needCheck: false }),
    ]);

    // 2. Same chat, same sender across thread vs main chat.
    const chatSameSenderSplit = "oc_same_sender_split";
    await Promise.all([
      channel.dispatcher.invoke(feishuGroupMessageEvent({
        appId: agentId,
        chatId: chatSameSenderSplit,
        messageId: "om_same_thread",
        senderId: "ou_alice",
        threadId: "omt_split_1",
        text: "@_user_1 in thread",
        mentions: [botMention()],
        createTimeMs: now + 10,
      }), { needCheck: false }),
      channel.dispatcher.invoke(feishuGroupMessageEvent({
        appId: agentId,
        chatId: chatSameSenderSplit,
        messageId: "om_same_main",
        senderId: "ou_alice",
        text: "@_user_1 in main chat",
        mentions: [botMention()],
        createTimeMs: now + 15,
      }), { needCheck: false }),
    ]);

    // 3. Same chat, two different threads (same sender and different sender).
    const chatTwoThreads = "oc_two_threads";
    await Promise.all([
      channel.dispatcher.invoke(feishuGroupMessageEvent({
        appId: agentId,
        chatId: chatTwoThreads,
        messageId: "om_thread_a",
        senderId: "ou_alice",
        threadId: "omt_alpha",
        text: "@_user_1 alpha topic",
        mentions: [botMention()],
        createTimeMs: now + 20,
      }), { needCheck: false }),
      channel.dispatcher.invoke(feishuGroupMessageEvent({
        appId: agentId,
        chatId: chatTwoThreads,
        messageId: "om_thread_b",
        senderId: "ou_alice",
        threadId: "omt_beta",
        text: "@_user_1 beta topic",
        mentions: [botMention()],
        createTimeMs: now + 25,
      }), { needCheck: false }),
    ]);

    // 4. Same chat, same target, same sender rapid consecutive messages with
    // distinct quoted parents and mention state: stay 1-to-1 in Inbox and batch on poll.
    const chatRapidSame = "oc_rapid_same";
    await Promise.all([
      channel.dispatcher.invoke(feishuGroupMessageEvent({
        appId: agentId,
        chatId: chatRapidSame,
        messageId: "om_rapid_1",
        senderId: "ou_alice",
        parentId: "om_quote_1",
        text: "@_user_1 first part",
        mentions: [botMention()],
        createTimeMs: now + 30,
      }), { needCheck: false }),
      channel.dispatcher.invoke(feishuGroupMessageEvent({
        appId: agentId,
        chatId: chatRapidSame,
        messageId: "om_rapid_2",
        senderId: "ou_alice",
        parentId: "om_quote_2",
        text: "second part without mention",
        createTimeMs: now + 35,
      }), { needCheck: false }),
    ]);

    await waitFor(() => fixture.store.readNdjson("inbox").length === 9);

    const diffSenders = fixture.store.pollInbox({ target: `chat:${chatDiffSenders}` }).envelopes;
    assert.deepEqual(
      diffSenders.map((row) => ({ id: row.message_id, sender: row.sender_id, sender_type: row.sender_type, content: row.content })),
      [
        { id: "om_alice_main", sender: "ou_alice", sender_type: "human", content: "Alice question" },
        { id: "om_bob_main", sender: "ou_bob", sender_type: "human", content: "Bob question" },
        { id: "om_other_bot_main", sender: "ou_other_bot", sender_type: "agent", content: "HelperBot ping" },
      ],
    );

    const splitThread = fixture.store.pollInbox({ target: `thread:${chatSameSenderSplit}:omt_split_1` }).envelopes;
    const splitMain = fixture.store.pollInbox({ target: `chat:${chatSameSenderSplit}` }).envelopes;
    assert.deepEqual(splitThread.map((row) => [row.message_id, row.content]), [["om_same_thread", "in thread"]]);
    assert.deepEqual(splitMain.map((row) => [row.message_id, row.content]), [["om_same_main", "in main chat"]]);

    const threadA = fixture.store.pollInbox({ target: `thread:${chatTwoThreads}:omt_alpha` }).envelopes;
    const threadB = fixture.store.pollInbox({ target: `thread:${chatTwoThreads}:omt_beta` }).envelopes;
    assert.deepEqual(threadA.map((row) => [row.message_id, row.content]), [["om_thread_a", "alpha topic"]]);
    assert.deepEqual(threadB.map((row) => [row.message_id, row.content]), [["om_thread_b", "beta topic"]]);

    const rapidBatch = fixture.store.pollInbox({ target: `chat:${chatRapidSame}` }).envelopes;
    assert.deepEqual(
      rapidBatch.map((row) => ({
        id: row.message_id,
        sender: row.sender_id,
        parent: row.parent_id,
        mentions_you: row.mentions_you,
        wake: row.wake ?? false,
        content: row.content,
      })),
      [
        { id: "om_rapid_1", sender: "ou_alice", parent: "om_quote_1", mentions_you: true, wake: true, content: "first part" },
        { id: "om_rapid_2", sender: "ou_alice", parent: "om_quote_2", mentions_you: false, wake: false, content: "second part without mention" },
      ],
    );
  } finally {
    await fixture.host.shutdown("matrix test complete");
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("hot-attached candidate channel uses the same safety options and never merges rapid events", async () => {
  const existingId = "cli_nomergeBaseC1";
  const addedId = "cli_nomergeHotC2";
  const fixture = createHostFixture("larkin-real-nomerge-hot-", existingId);
  try {
    await fixture.host.start();
    await waitFor(() => fixture.captured.length === 1 && fixture.captured[0].channel.connected);

    const addedAgent = {
      agentId: addedId,
      name: addedId,
      runtime: "codex",
      model: "gpt",
      feishuAppId: addedId,
      feishuAppSecret: "fixture-secret-2",
      feishuProfile: addedId,
      feishuDomain: "https://open.feishu.cn",
      larkConfigDir: path.join(fixture.root, "lark-cli-config"),
      workspaceDir: path.join(fixture.root, "agents", addedId),
      stateDir: path.join(fixture.root, "state", "agents", addedId),
    };
    const outcome = await fixture.host.upsertAgent(addedAgent);
    assert.equal(outcome, "added");
    assert.equal(fixture.captured.length, 2);

    const { options, channel } = fixture.captured[1];
    assert.equal(options.batch, undefined);
    assert.deepEqual(options.safety, {
      batch: { text: { delayMs: 0 }, media: { delayMs: 0 } },
      chatQueue: { mergeWhileBusy: false },
    });

    const now = Date.now();
    const chatId = "oc_hot_chat";
    await Promise.all([
      channel.dispatcher.invoke(feishuGroupMessageEvent({
        appId: addedId,
        chatId,
        messageId: "om_hot_thread",
        senderId: "ou_sender_1",
        threadId: "omt_hot_1",
        text: "@_user_1 hot thread msg",
        mentions: [botMention()],
        createTimeMs: now,
      }), { needCheck: false }),
      channel.dispatcher.invoke(feishuGroupMessageEvent({
        appId: addedId,
        chatId,
        messageId: "om_hot_main",
        senderId: "ou_sender_2",
        text: "hot main msg",
        createTimeMs: now + 5,
      }), { needCheck: false }),
    ]);

    const hotStore = createAgentStateStore(fixture.root, addedId);
    await waitFor(() => hotStore.readNdjson("inbox").length === 2);

    const rows = hotStore.readNdjson("inbox");
    assert.deepEqual(
      rows.map((row) => ({ id: row.message_id, target: row.target, sender: row.sender_id, content: row.content })),
      [
        { id: "om_hot_thread", target: `thread:${chatId}:omt_hot_1`, sender: "ou_sender_1", content: "hot thread msg" },
        { id: "om_hot_main", target: `chat:${chatId}`, sender: "ou_sender_2", content: "hot main msg" },
      ],
    );
  } finally {
    await fixture.host.shutdown("hot attach test complete");
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});
