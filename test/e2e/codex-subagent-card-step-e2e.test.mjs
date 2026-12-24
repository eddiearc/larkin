import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "bun:test";
import { createNativeRuntimeAdapter } from "../../dist/runtime/runtime-adapters.mjs";
import { createRuntimeHost } from "../../dist/runtime/runtime-host.mjs";
import { ContextPromptBuilder } from "../../dist/agent/context-prompt.mjs";
import { StreamReplyCoordinator } from "../../dist/feishu/stream-reply.mjs";
import { createTelemetryRuntime } from "../../dist/platform/telemetry-tracing.mjs";
import { TelemetrySpool } from "../../dist/platform/telemetry-spool.mjs";

function findElement(node, elementId) {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const item of node) { const found = findElement(item, elementId); if (found) return found; }
    return null;
  }
  if (node.element_id === elementId) return node;
  for (const value of Object.values(node)) { const found = findElement(value, elementId); if (found) return found; }
  return null;
}

/** The CardKit and IM reply calls the stream card makes, keeping each card's live JSON. */
function fakeCardClient() {
  const cards = [];
  const byId = (cardId) => cards.find((card) => card.cardId === cardId);
  return { cards, rawClient: {
    cardkit: { v1: {
      card: {
        async create(request) {
          cards.push({ cardId: `card_${cards.length + 1}`, json: JSON.parse(request.data.data) });
          return { code: 0, data: { card_id: `card_${cards.length}` } };
        },
        async update(request) { byId(request.path.card_id).json = JSON.parse(request.data.card.data); return { code: 0 }; },
        async settings() { return { code: 0 }; },
      },
      cardElement: {
        async content(request) {
          findElement(byId(request.path.card_id).json, request.path.element_id).content = request.data.content;
          return { code: 0 };
        },
      },
    } },
    im: { v1: { message: {
      async reply(request) {
        const card = byId(JSON.parse(request.data.content).data.card_id);
        card.replyTo = request.path.message_id;
        return { code: 0, data: { message_id: "om_card", create_time: "1000" } };
      },
    } } },
  } };
}

test("a Codex subagent shows in the streamed card as its spawn and wait steps, and its tokens land on the turn span", async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true;
  const notify = (method, params) => child.stdout.write(`${JSON.stringify({ method, params })}\n`);
  child.stdin = { write(line, cb) {
    const req = JSON.parse(line); cb?.();
    if (req.id) queueMicrotask(() => {
      const result = ["thread/start", "thread/resume"].includes(req.method) ? { thread: { id: "root-thread" } }
        : req.method === "turn/start" ? { turn: { id: "root-turn" } } : {};
      child.stdout.write(`${JSON.stringify({ id: req.id, result })}\n`);
      if (req.method === "turn/start") notify("turn/started", { threadId: "root-thread", turn: { id: "root-turn" } });
    });
    return true;
  } };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-subagent-card-"));
  const telemetryConfig = { spoolDir: path.join(root, "spool"), headers: {}, maxBytes: 1024 * 1024, maxFiles: 100,
    maxAgeMs: 60_000, uploadIntervalMs: 60_000, requestTimeoutMs: 2_000 };
  const telemetry = createTelemetryRuntime(telemetryConfig, { stateDirFor: () => path.join(root, "state") });
  const native = createNativeRuntimeAdapter("codex", { spawn: () => child });
  const adapter = { ...native, async probe() { return { runtime: "codex", state: "ready" }; } };
  const host = createRuntimeHost({ adapterFor: () => adapter, promptBuilder: new ContextPromptBuilder(),
    assertOfficialCliReady: () => {}, telemetry, notificationCoalesce: { delayMs: 0 } });
  const client = fakeCardClient();
  const source = { value: null };
  const cardReplies = new StreamReplyCoordinator({ channelFor: () => ({ rawClient: client.rawClient }),
    resolveSource: () => source.value, log: () => {}, throttleMs: 0, resolveIntervalMs: 0, now: () => 0, openDelayMs: 60_000 });
  host.subscribe((event) => { if (event.type === "runtime") cardReplies.observe(event.agentId, event.event); });
  const agentId = "cli_subagentCard";
  const flush = () => new Promise((resolve) => setTimeout(resolve, 5));
  const collab = (id, tool, status, extra = {}) => ({ type: "collabAgentToolCall", id, tool, status, senderThreadId: "root-thread",
    receiverThreadIds: ["child-thread"], prompt: null, model: null, reasoningEffort: null, agentsStates: {}, ...extra });
  try {
    await host.start([{ agentId, name: "ruzai", runtime: "codex", model: "model", workspaceDir: root }]);
    await flush();
    telemetry.beginMessage(agentId, "om_report");
    assert.equal((await host.deliver(agentId, { message_id: "om_report", chat_id: "oc_room", content: "iOS 聊天页闪退" })).status, "accepted");
    await flush();

    // The poll returns the message this turn answers; the card replies to it.
    notify("item/started", { threadId: "root-thread", item: { type: "commandExecution", id: "poll", command: "larkin inbox poll --target chat:oc_room" } });
    source.value = { deliveryTarget: "chat:oc_room", deliveryAnchor: "om_report" };
    notify("item/completed", { threadId: "root-thread", item: { type: "commandExecution", id: "poll", exitCode: 0 } });
    notify("item/started", { threadId: "root-thread", item: { type: "agentMessage", id: "m1" } });
    notify("item/agentMessage/delta", { threadId: "root-thread", delta: "先查一下有没有报过。" });
    await flush();

    notify("item/started", { threadId: "root-thread", item: collab("spawn-1", "spawnAgent", "inProgress",
      { receiverThreadIds: [], prompt: "查重：iOS 打开聊天页闪退\ntoken 和 sheet_id 见下" }) });
    notify("thread/started", { thread: { id: "child-thread" } });
    notify("item/completed", { threadId: "root-thread", item: collab("spawn-1", "spawnAgent", "completed", { prompt: "查重：iOS 打开聊天页闪退" }) });
    notify("item/started", { threadId: "root-thread", item: collab("wait-1", "wait", "inProgress") });
    notify("item/started", { threadId: "child-thread", item: { type: "commandExecution", id: "child-search", command: "larkin sheets +cells-search --find 闪退" } });
    notify("item/completed", { threadId: "child-thread", item: { type: "commandExecution", id: "child-search", exitCode: 0 } });
    notify("item/agentMessage/delta", { threadId: "child-thread", delta: "读表：完整\n无候选" });
    const usage = (input, cached, output, reasoning) => notify("thread/tokenUsage/updated", { threadId: "child-thread", turnId: "child-turn",
      tokenUsage: { total: { totalTokens: input + output, inputTokens: input, cachedInputTokens: cached, cacheWriteInputTokens: 0,
        outputTokens: output, reasoningOutputTokens: reasoning }, last: null, modelContextWindow: null } });
    usage(12_000, 0, 200, 50);
    usage(25_000, 11_500, 450, 80);
    notify("thread/tokenUsage/updated", { threadId: "root-thread", turnId: "root-turn",
      tokenUsage: { total: { inputTokens: 90_000, cachedInputTokens: 80_000, outputTokens: 900, reasoningOutputTokens: 40 }, last: null } });
    notify("turn/completed", { threadId: "child-thread", turn: { id: "child-turn", status: "completed" } });
    notify("item/completed", { threadId: "root-thread", item: collab("wait-1", "wait", "completed") });
    notify("item/started", { threadId: "root-thread", item: { type: "agentMessage", id: "m2" } });
    notify("item/agentMessage/delta", { threadId: "root-thread", delta: "没有找到重复的单。" });
    notify("turn/completed", { threadId: "root-thread", turn: { id: "root-turn", status: "completed" } });
    await flush();
    await cardReplies.idle();

    assert.equal(client.cards.length, 1);
    const [card] = client.cards;
    assert.equal(card.replyTo, "om_report");
    assert.equal(findElement(card.json, "answer")?.content, "先查一下有没有报过。\n\n没有找到重复的单。");
    const steps = findElement(card.json, "replayc")?.content ?? "";
    assert.match(steps, /`spawn_agent: 查重：iOS 打开聊天页闪退`/);
    assert.match(steps, /^- wait_agent$/m);
    assert.equal(steps.includes("cells-search"), false, "the subagent's own commands stay out of the card");
    assert.equal(steps.includes("token 和 sheet_id"), false, "only the task's first line labels the spawn step");
    assert.equal(host.isBusy(agentId), false);

    await host.shutdown("done");
    await telemetry.shutdown();
    const spans = new TelemetrySpool(telemetryConfig).list().flatMap(({ payload }) => payload.resourceSpans)
      .flatMap((resource) => resource.scopeSpans).flatMap((scope) => scope.spans);
    const turn = spans.find((span) => span.name === "agent.turn");
    assert.ok(turn, "the delivered message has a turn span");
    const value = (key) => turn.attributes.find((attribute) => attribute.key === key)?.value?.intValue;
    assert.deepEqual([value("larkin.subagent.input_tokens"), value("larkin.subagent.cached_input_tokens"),
      value("larkin.subagent.output_tokens"), value("larkin.subagent.reasoning_output_tokens")], ["25000", "11500", "450", "80"],
    "child usage is counted once per token and the root thread's usage is not counted as a subagent's");
  } finally {
    await host.shutdown("done").catch(() => {});
    child.stdout.destroy(); child.stderr.destroy();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
