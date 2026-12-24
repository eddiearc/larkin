import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { createAgentStateStore } from "../../../dist/agent/agent-state-store.mjs";
import { ContextPromptBuilder } from "../../../dist/agent/context-prompt.mjs";
import { createRuntimeHost } from "../../../dist/runtime/runtime-host.mjs";
import { createOrcaRuntimeAdapter } from "../../../dist/runtime/orca-runtime.mjs";

// Real RuntimeHost + real Agent state store + the Orca adapter. Only `orca` itself is
// faked (agent send/wait/list and the bot folder); the Inbox poll that consumes a
// delivery is the same store call `larkin inbox poll` makes in production.
const CHAT = "00000000-1111-4222-8333-444444444444";

async function waitFor(predicate, label, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${label}`);
}

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-orca-host-"));
  const agentId = "cli_orcaHostA1";
  const store = createAgentStateStore(root, agentId, {
    inspectProcess: (pid) => ({ ok: true, dead: false, startToken: `test-${pid}` }),
  });
  const botDir = path.join(root, "orca-bots", "helperbot");
  fs.mkdirSync(botDir, { recursive: true });
  fs.writeFileSync(path.join(botDir, "bot.json"), JSON.stringify({ id: "bot-1", name: "HelperBot" }));
  fs.writeFileSync(path.join(botDir, "SOUL.md"), "# HelperBot\n\nOwner text.\n");
  const sends = [];
  const waits = [];
  const events = [];
  let seq = 0;
  const reply = (result) => ({ status: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "" });
  const adapter = createOrcaRuntimeAdapter({
    botsRoot: path.join(root, "orca-bots"),
    loadBinding: () => ({ bot: "HelperBot", chat: CHAT }),
    runOrca: async (command, args) => {
      if (args[1] === "send") {
        seq += 1;
        sends.push({ requestId: `r${seq}`, now: args.includes("--now"), text: args[args.indexOf("--text") + 1] });
        return reply({ status: "accepted", receipt: { requestId: `r${seq}` } });
      }
      if (args[1] === "wait") {
        const requestId = args[args.indexOf("--request-id") + 1];
        return new Promise((resolve) => waits.push({ requestId, settle: (result) => resolve(reply({ requestId, ...result })) }));
      }
      return reply({ agents: [{ orcaSessionId: CHAT, kind: "chat", state: "working", updatedAt: Date.now() }] });
    },
    retryDelayMs: 5,
  });
  const host = createRuntimeHost({
    adapterFor: () => adapter,
    promptBuilder: new ContextPromptBuilder(),
    stateStoreFor: () => store,
    turnEndRetryPolicy: { baseDelayMs: 20, maxDelayMs: 20, maxAttempts: 3 },
    notificationCoalesce: { delayMs: 0 },
  });
  host.subscribe((event) => events.push(event));
  const nextWait = async (requestId) => {
    await waitFor(() => waits.some((wait) => wait.requestId === requestId), `agent wait on ${requestId}`);
    return waits.splice(waits.findIndex((wait) => wait.requestId === requestId), 1)[0];
  };
  return { root, agentId, store, botDir, sends, events, host, nextWait,
    config: { agentId, name: agentId, runtime: "orca", model: "default", workspaceDir: root, stateDir: store.paths.root },
    turns: () => events.filter((event) => event.type === "runtime" && event.event.type.startsWith("turn")).map((event) => event.event.type) };
}

test("a wake opens one turn, busy input steers it with --now, and the turn ends on the newest request's wait", { timeout: 30_000 }, async () => {
  const h = setup();
  try {
    await h.host.start([h.config]);
    const first = { message_id: "om_orca_1", chat_id: "oc_orca", content: "PRIVATE first message" };
    h.store.appendNdjson("inbox", first);
    assert.equal((await h.host.deliver(h.agentId, first)).status, "accepted");
    assert.equal(h.sends.length, 1);
    assert.equal(h.sends[0].now, false);
    assert.match(h.sends[0].text, /^The Larkin Inbox changed for chat:oc_orca\b/, "the Host's own notice text is sent unchanged");
    assert.equal(h.host.isBusy(h.agentId), true);

    const second = { message_id: "om_orca_2", chat_id: "oc_orca_2", content: "PRIVATE second message" };
    h.store.appendNdjson("inbox", second);
    assert.equal((await h.host.deliver(h.agentId, second)).status, "accepted");
    assert.equal(h.sends.length, 2);
    assert.equal(h.sends[1].now, true, "a message for a working bot steers its running turn");
    assert.match(h.sends[1].text, /Inbox changed for chat:oc_orca_2/);

    // The bot polls (both rows drain), Orca reports the first request shared, then the turn's end.
    assert.deepEqual(h.store.pollInbox().envelopes.map((row) => row.message_id), ["om_orca_1", "om_orca_2"]);
    (await h.nextWait("r1")).settle({ status: "done", turn: "shared", outcome: "success" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(h.host.isBusy(h.agentId), true, "shared on the older request leaves the turn open");
    (await h.nextWait("r2")).settle({ status: "done", turn: "own", outcome: "success" });
    await waitFor(() => !h.host.isBusy(h.agentId), "turn-end");
    assert.deepEqual(h.turns(), ["turn-start", "turn-end"]);

    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(h.sends.length, 2, "consumed deliveries are never sent again");
    assert.deepEqual(h.store.readJson("runtimeDeliveries", { records: [] }).records.map((record) => record.status), ["consumed", "consumed"]);
    assert.doesNotMatch(JSON.stringify(h.sends), /PRIVATE/, "Feishu message text never goes to Orca");
    const soul = fs.readFileSync(path.join(h.botDir, "SOUL.md"), "utf8");
    assert.ok(soul.startsWith("# HelperBot\n\nOwner text.\n\n<!-- larkin:begin "));
    assert.match(soul, /run every `larkin` command below as `LARKIN_AGENT_ID=cli_orcaHostA1 larkin …`/);
    const standing = new ContextPromptBuilder().build({ agentId: h.agentId, name: h.agentId, runtime: "orca" }).content.trim();
    assert.ok(soul.includes(`${standing}\n<!-- larkin:end -->`), "the Host's standing prompt is written verbatim");
  } finally {
    await h.host.shutdown("orca host test complete");
    fs.rmSync(h.root, { recursive: true, force: true });
  }
});

test("a turn that ends without polling the Inbox is redelivered with the same delivery id", { timeout: 30_000 }, async () => {
  const h = setup();
  try {
    await h.host.start([h.config]);
    const envelope = { message_id: "om_orca_unpolled", chat_id: "oc_orca", content: "hello" };
    h.store.appendNdjson("inbox", envelope);
    assert.equal((await h.host.deliver(h.agentId, envelope)).status, "accepted");
    (await h.nextWait("r1")).settle({ status: "done", turn: "own", outcome: "success" });

    await waitFor(() => h.sends.length >= 2, "redelivery after an unpolled turn");
    const [record] = h.store.readJson("runtimeDeliveries", { records: [] }).records;
    assert.equal(h.store.readJson("runtimeDeliveries", { records: [] }).records.length, 1, "same delivery identity, not a new wake");
    assert.equal(record.input.attempt, 1);
    assert.equal(h.sends[1].now, false, "the redelivery opens a fresh turn");
    assert.ok(h.events.some((event) => event.type === "delivery" && event.status === "deferred"
      && /turn ended before Inbox consumption/.test(event.reason)));

    h.store.pollInbox();
    (await h.nextWait("r2")).settle({ status: "done", turn: "own", outcome: "success" });
    await waitFor(() => !h.host.isBusy(h.agentId), "turn-end after the poll");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(h.sends.length, 2, "no further wakes once consumed");
    assert.equal(h.store.readJson("runtimeDeliveries", { records: [] }).records[0].status, "consumed");
  } finally {
    await h.host.shutdown("orca redelivery test complete");
    fs.rmSync(h.root, { recursive: true, force: true });
  }
});
