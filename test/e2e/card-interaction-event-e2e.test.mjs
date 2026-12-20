import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { createHostShell } from "../../dist/feishu/host-shell.mjs";
import { createAgentStateStore } from "../../dist/agent/agent-state-store.mjs";
import { InteractionStateMachine } from "../../dist/agent/interaction-state-machine.mjs";
import { runAgentCli } from "../../dist/app/agent-cli.mjs";
import { runLarkCli } from "../../dist/app/lark-cli.mjs";
import { PROCESSING_REACTIONS } from "../../dist/feishu/host-processing-eye.mjs";

// A Feishu card.action.trigger on a card the Agent drew itself travels the real handler the Host
// registers on the channel dispatcher, lands in the canonical Inbox, wakes the Runtime, is read by
// the Agent CLI poll, and the card is then patched through the guarded lark-cli path. A card from
// `interaction create` on the same channel still runs its managed state machine.

const AGENT_ID = "cli_cardEventE2eA1";
const CHAT = "oc_cardEventRoom";
const CARD = "om_agentDrawnCard";

const managedDefinition = {
  schema_version: 1, initial_state: "pending", expires_in_seconds: 3600,
  audience: { open_ids: ["ou_clicker"] },
  states: {
    pending: { title: "Action", markdown: "Ready." },
    processing: { title: "Processing", markdown: "Working." },
    done: { title: "Done", markdown: "Done.", terminal: true },
    failed: { title: "Failed", markdown: "Failed.", terminal: true },
  },
  actions: { act: { from: ["pending"], label: "Run", success_state: "done", failure_state: "failed", processing_state: "processing",
    agent: { instruction: "Finish." }, reflex: { toast: "Accepted." }, result_schema: { properties: {}, required: [], additional_properties: false } } },
};

const trigger = (eventId, value, { messageId = CARD, operator = "ou_tester" } = {}) => ({
  event_id: eventId,
  token: `c-${eventId}`,
  host: "im_message",
  context: { open_message_id: messageId, open_chat_id: CHAT },
  operator: { open_id: operator },
  action: { tag: "button", value },
});

async function waitFor(predicate, label) {
  for (let index = 0; index < 200; index += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${label}`);
}

test("a card.action.trigger on an Agent-drawn card reaches its Inbox as the lark-cli event and the card is patched in place", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-card-event-e2e-"));
  fs.chmodSync(root, 0o700);
  const config = {
    agentId: AGENT_ID, name: AGENT_ID, runtime: "codex", model: "gpt-5.6", feishuAppId: AGENT_ID,
    feishuAppSecret: "secret", feishuProfile: AGENT_ID, feishuDomain: "https://open.feishu.cn",
    larkConfigDir: path.join(root, "lark-cli-config"), workspaceDir: path.join(root, "agents", AGENT_ID),
    stateDir: path.join(root, "state", "agents", AGENT_ID),
  };
  fs.writeFileSync(path.join(root, "config.json"), `${JSON.stringify({
    version: 4, serverId: "server-card-event-e2e", mentionPolicy: "require", activeAgent: AGENT_ID,
    agents: { [AGENT_ID]: { runtime: "codex", model: "gpt-5.6" } },
  })}\n`, { mode: 0o600 });
  const deliveries = [];
  const subscribers = [];
  const runtimeHost = {
    async start(configs) { for (const item of configs) for (const listener of subscribers) listener({ type: "agent-status", agentId: item.agentId, status: "active" }); },
    async stop() {}, async shutdown() {},
    async deliver(agentId, envelope) { deliveries.push({ agentId, envelope }); return { status: "accepted", deliveryId: `delivery-${envelope.message_id}` }; },
    subscribe(listener) { subscribers.push(listener); return () => {}; },
  };
  const drawnCard = JSON.stringify({ schema: "2.0", header: { title: { tag: "plain_text", content: "这可能是同一个问题" } }, body: { elements: [] } });
  let channel;
  const channelPackage = { createLarkChannel(options) {
    channel = {
      options, handlers: null, registrations: {}, cardUpdates: [],
      botIdentity: { openId: "ou_agentBot", name: "agent" },
      rawClient: { async request(input) {
        if (input.url.startsWith(`/open-apis/im/v1/messages/${CARD}`)) return { code: 0, data: { items: [{ body: { content: drawnCard } }] } };
        return { bot: { open_id: "ou_agentBot", app_name: "agent" } };
      } },
      dispatcher: { register(map) { Object.assign(channel.registrations, map); } },
      on(handlers) { channel.handlers = handlers; },
      async connect() {}, async disconnect() {},
      async updateCard(messageId, card) { channel.cardUpdates.push({ messageId, card }); },
    };
    return channel;
  } };
  // Every official lark-cli call the Host makes; reaction adds can be made to fail.
  const larkCalls = [];
  let reactionIds = 0;
  let failReactions = false;
  const execFileImpl = (_command, args, _options, callback) => {
    larkCalls.push(args);
    if (args.includes("POST") && args.some((arg) => String(arg).endsWith("/reactions"))) {
      if (failReactions) callback(Object.assign(new Error("exit 1"), { code: 1 }), JSON.stringify({ ok: false, error: { code: 231003, message: "no permission" } }), "");
      else callback(null, JSON.stringify({ ok: true, data: { reaction_id: `react_${++reactionIds}` } }), "");
    } else callback(null, JSON.stringify({ ok: true, data: {} }), "");
    return {};
  };
  const reactionCalls = (method) => larkCalls.filter((args) => args.includes(method) && args.some((arg) => String(arg).includes("/reactions")));
  const shell = createHostShell({
    env: { ...process.env, LARKIN_HOME: root, LARKIN_CONFIG_DIR: root, LARKIN_SERVER_ID: "server-card-event-e2e",
      LARKIN_AGENTS_CONFIG: JSON.stringify([config]), LARKIN_INBOUND_DROUGHT_SEC: "0" },
    runtimeHost, channelPackage, eventSourceStartDelayMs: 0, execFileImpl,
    managedCliForAgent: () => ({ command: { command: "/test/official-lark-cli", argsPrefix: [], version: "1.0.100" }, env: {} }),
  });
  const store = createAgentStateStore(root, AGENT_ID);
  const agentEnv = { LARKIN_CONFIG_DIR: root, LARKIN_AGENT_ID: AGENT_ID };
  const capture = () => {
    const output = { stdout: "", stderr: "" };
    return { output, io: { stdout(text) { output.stdout += text; }, stderr(text) { output.stderr += text; } } };
  };
  try {
    await shell.start();
    await waitFor(() => typeof channel?.registrations["card.action.trigger"] === "function", "card callback registration");
    const callback = channel.registrations["card.action.trigger"];

    // 1. Ack: a fixed toast, no card, so nothing is redrawn; the Runtime is woken.
    const value = { action: "claim", issue: "42" };
    assert.deepEqual(await callback(trigger("evt_claim_1", value)), { toast: { type: "info", content: "收到，处理中" } });
    await waitFor(() => deliveries.length === 1, "Runtime wake");
    assert.equal(deliveries[0].agentId, AGENT_ID);
    assert.equal(deliveries[0].envelope.kind, "interaction");
    assert.equal(channel.cardUpdates.length, 0, "the Host must not touch the Agent's card");

    // 1b. The card itself shows it is being handled: one OnIt reaction on that card message.
    await waitFor(() => reactionCalls("POST").length === 1, "processing reaction");
    const [post] = reactionCalls("POST");
    assert.ok(post.includes(`/open-apis/im/v1/messages/${CARD}/reactions`));
    assert.ok(PROCESSING_REACTIONS.includes(JSON.parse(post[post.indexOf("--data") + 1]).reaction_type.emoji_type),
      "the card gets one of the processing reactions messages use");

    // 2. A Feishu redelivery of the same event_id is recognised, and so is a second press of the
    //    same card while the first is being handled: neither stacks another reaction.
    await callback(trigger("evt_claim_1", value));
    assert.deepEqual(await callback(trigger("evt_claim_again", value)), { toast: { type: "info", content: "收到，处理中" } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(reactionCalls("POST").length, 1, "one card carries at most one processing reaction");
    assert.equal(deliveries.filter(({ envelope }) => envelope.message_id === "interaction_evt_claim_again").length, 1,
      "the second press is still a new event for the Agent");

    // 3. A card from `interaction create` on the same channel keeps its managed run.
    const machine = new InteractionStateMachine({ stateStore: store, agentId: AGENT_ID });
    const created = machine.create({ definition: managedDefinition, expected_chat_id: CHAT });
    const managedValue = created.card.body.elements.find((item) => item.tag === "button")
      .behaviors.find((behavior) => behavior.type === "callback").value;
    const managedAck = await callback(trigger("evt_managed", managedValue, { messageId: "om_managedCard", operator: "ou_clicker" }));
    assert.match(JSON.stringify(managedAck), /Agent 正在处理/);
    assert.ok(managedAck.card, "interaction create cards still project their processing state");
    await waitFor(() => deliveries.some(({ envelope }) => envelope.interaction_run_id), "managed run wake");
    assert.equal(deliveries.filter(({ envelope }) => !envelope.interaction_run_id).length, 2);
    assert.equal(reactionCalls("POST").some((args) => args.some((arg) => String(arg).includes("om_managedCard"))), false,
      "an interaction create card shows its processing state on the card, not as a reaction");

    // 4. The Agent polls and reads the Feishu event in lark-cli field names.
    const poll = capture();
    assert.equal(runAgentCli(["inbox", "poll", "--target", `chat:${CHAT}`, "--limit", "1"], agentEnv, { io: poll.io, stateStore: store }), 0, poll.output.stderr);
    const row = JSON.parse(poll.output.stdout).events[0];
    assert.equal(row.kind, "interaction");
    assert.equal(row.interaction_run_id, undefined);
    assert.deepEqual(row.event, {
      type: "card.action.trigger", event_id: "evt_claim_1", timestamp: row.event.timestamp, operator_id: "ou_tester",
      message_id: CARD, chat_id: CHAT, host: "im_message", token: "c-evt_claim_1",
      action_tag: "button", action_value: JSON.stringify(value), card_content: drawnCard,
    });

    // 5. The press bound the card to its chat, so when the Agent updates it in place through the
    //    guarded official command, that chat is then checked for newer messages.
    assert.equal(store.resolveInboxMessageTarget(CARD), `chat:${CHAT}`);
    const calls = [];
    const spawn = (_command, args) => {
      calls.push(args);
      return { status: 0, signal: null, output: [], pid: 1, error: undefined, stderr: "",
        stdout: `${JSON.stringify({ ok: true, identity: "bot", data: { messages: [] } })}\n` };
    };
    const patch = capture();
    const data = JSON.stringify({ content: JSON.stringify({ schema: "2.0", body: { elements: [] } }) });
    assert.equal(runLarkCli(["im", "messages", "patch", "--message-id", CARD, "--data", data], agentEnv, {
      io: patch.io, spawn, stateStore: store,
      nativeCommand: { command: process.execPath, argsPrefix: ["/fixed/@larksuite/cli/scripts/run.js"], version: "1.0.100" },
    }), 0, patch.output.stderr);
    assert.equal(calls.length, 2);
    const [native, probe] = calls;
    assert.deepEqual(native.slice(1), ["im", "messages", "patch", "--message-id", CARD, "--data", data, "--as", "bot"]);
    assert.deepEqual(probe.slice(1, 4), ["api", "GET", "/open-apis/im/v1/messages"]);
    assert.ok(probe.some((arg) => String(arg).includes(CHAT)), "the freshness probe reads the card's own chat");

    // 6. When the turn that handled the press ends, the reaction is removed, as for a message.
    for (const listener of subscribers) listener({ type: "activity", agentId: AGENT_ID, activity: "working" });
    for (const listener of subscribers) listener({ type: "activity", agentId: AGENT_ID, activity: "idle" });
    await waitFor(() => reactionCalls("DELETE").length === 1, "processing reaction removal");
    assert.ok(reactionCalls("DELETE")[0].includes(`/open-apis/im/v1/messages/${CARD}/reactions/react_1`));

    // 7. A reaction Feishu refuses (no permission, message too old) only logs: the toast and the
    //    Inbox delivery are unchanged.
    failReactions = true;
    const refusedAck = await callback(trigger("evt_old_card", value, { messageId: "om_oldCard" }));
    assert.deepEqual(refusedAck, { toast: { type: "info", content: "收到，处理中" } });
    await waitFor(() => deliveries.some(({ envelope }) => envelope.message_id === "interaction_evt_old_card"), "delivery despite reaction failure");
    assert.equal(reactionCalls("POST").length, 2, "the reaction was attempted and refused");
  } finally {
    await shell.shutdown("test");
    fs.rmSync(root, { recursive: true, force: true });
  }
});
