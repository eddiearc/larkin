import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import {
  ContextPromptBuilder,
  LARKIN_CARD_STANDING_PROMPT_VERSION,
  LARKIN_STANDING_PROMPT_VERSION,
} from "../../../dist/agent/context-prompt.mjs";
import { createAgentStateStore } from "../../../dist/agent/agent-state-store.mjs";
import { createRuntimeHost } from "../../../dist/runtime/runtime-host.mjs";

class FakeSession {
  sessionId = "session-coalesce-1";
  listeners = new Set();
  prompts = [];
  steers = [];
  cancels = [];
  closes = [];
  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit(event) { for (const fn of this.listeners) fn(event); }
  async prompt(input) { this.prompts.push(input); return { status: "accepted", inputId: input.inputId }; }
  async busyInput(input) { this.steers.push(input); return { status: "accepted", inputId: input.inputId }; }
  async cancel(reason) { this.cancels.push(reason); }
  async close(reason) { this.closes.push(reason); }
}

class FakeScheduler {
  nowMs = Date.parse("2026-06-01T00:00:00.000Z");
  nextId = 1;
  timers = new Map();
  requestedDelays = [];
  cleared = [];

  now = () => this.nowMs;
  setTimeout = (callback, delayMs) => {
    const id = this.nextId++;
    this.requestedDelays.push(delayMs);
    this.timers.set(id, { callback, dueAt: this.nowMs + delayMs });
    return id;
  };
  clearTimeout = (id) => {
    if (this.timers.delete(id)) this.cleared.push(id);
  };
  pendingCount() { return this.timers.size; }
  async advance(delayMs) {
    this.nowMs += delayMs;
    for (;;) {
      const due = [...this.timers.entries()].filter(([, timer]) => timer.dueAt <= this.nowMs);
      if (!due.length) break;
      for (const [id, timer] of due) {
        this.timers.delete(id);
        timer.callback();
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function makeFixture(agentId, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `larkin-coalesce-${agentId}-`));
  const store = createAgentStateStore(root, agentId);
  const session = options.session ?? new FakeSession();
  const scheduler = options.scheduler ?? new FakeScheduler();
  const host = createRuntimeHost({
    adapterFor: () => ({ id: "codex", capabilities: {}, async createSession() { return session; } }),
    promptBuilder: new ContextPromptBuilder(),
    stateStoreFor: () => store,
    turnEndRetryScheduler: scheduler,
    ...(options.notificationCoalesce ? { notificationCoalesce: options.notificationCoalesce } : {}),
    ...(options.turnEndRetryPolicy ? { turnEndRetryPolicy: options.turnEndRetryPolicy } : {}),
  });
  const config = {
    agentId,
    name: agentId,
    runtime: "codex",
    model: "gpt",
    workspaceDir: path.join(root, "workspace"),
    stateDir: store.paths.root,
  };
  return { root, store, session, scheduler, host, config };
}

test("standing prompt instructs full-target inbox poll without --limit 1 in both cli and card modes", () => {
  const builder = new ContextPromptBuilder();
  for (const [replyMode, expectedVersion] of [
    ["cli", LARKIN_STANDING_PROMPT_VERSION],
    ["card", LARKIN_CARD_STANDING_PROMPT_VERSION],
  ]) {
    const built = builder.build({ agentId: "cli_promptBatchA1", name: "Bot", runtime: "codex", replyMode });
    assert.equal(built.version, expectedVersion);
    assert.ok(built.content.includes("`larkin inbox poll --target <event_target>`"), `${replyMode} must poll full target`);
    assert.ok(built.content.includes("`has_more`"), `${replyMode} must mention has_more follow-up`);
    assert.equal(built.content.includes("inbox poll --target <event_target> --limit 1"), false, `${replyMode} must drop --limit 1`);
  }
});

test("sliding debounce merges a text+images burst into 1 wake with live count and keeps 1:1 Inbox rows", async () => {
  const { root, store, session, scheduler, host, config } = makeFixture("cli_coalesceBurstA1");
  const target = "chat:oc_burst_1";
  try {
    await host.start([config]);
    const burst = [
      { message_id: "om_burst_1", target, content: "帮我看这两张图", wake: true },
      { message_id: "om_burst_2", target, content: "[image 1]", wake: true },
      { message_id: "om_burst_3", target, content: "[image 2]", wake: true },
    ];
    store.appendNdjson("inbox", burst[0]);
    const r1 = await host.deliver(config.agentId, burst[0]);
    assert.equal(r1.status, "deferred");
    assert.equal(session.prompts.length, 0);

    await scheduler.advance(300);
    store.appendNdjson("inbox", burst[1]);
    assert.equal((await host.deliver(config.agentId, burst[1])).status, "deferred");

    await scheduler.advance(300);
    store.appendNdjson("inbox", burst[2]);
    assert.equal((await host.deliver(config.agentId, burst[2])).status, "deferred");
    assert.equal(session.prompts.length, 0, "sliding debounce waits after the last message in the burst");

    // 999ms after burst[2]: still waiting; 1ms later (default 1000ms): flushes once.
    await scheduler.advance(999);
    assert.equal(session.prompts.length, 0);
    await scheduler.advance(1);
    assert.equal(session.prompts.length, 1);
    assert.equal(session.steers.length, 0);
    assert.match(session.prompts[0].text, /for chat:oc_burst_1 \(3 pending messages\)/);

    // Canonical Inbox preserves all 3 rows 1:1, and one full-target poll consumes all 3.
    const polled = store.pollInbox({ target });
    assert.deepEqual(polled.envelopes.map((row) => row.message_id), ["om_burst_1", "om_burst_2", "om_burst_3"]);
    session.emit({ type: "turn-start", turnId: "turn-burst" });
    session.emit({ type: "turn-end", turnId: "turn-burst" });
    await scheduler.advance(2_000);
    assert.equal(session.prompts.length, 1, "consumed burst produces no follow-up wake");
  } finally {
    await host.shutdown("burst test done");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("continuous arrivals are bounded by maxWaitMs and single message reports singular count", async () => {
  const { root, store, session, scheduler, host, config } = makeFixture("cli_coalesceMaxWaitA1");
  const target = "thread:oc_max:omt_1";
  try {
    await host.start([config]);
    // Single message on another target first: singular "(1 pending message)".
    const singleTarget = "chat:oc_single";
    store.appendNdjson("inbox", { message_id: "om_single", target: singleTarget, content: "hi", wake: true });
    await host.deliver(config.agentId, { message_id: "om_single", target: singleTarget, content: "hi", wake: true });
    await scheduler.advance(1_000);
    assert.equal(session.prompts.length, 1);
    assert.match(session.prompts[0].text, /for chat:oc_single \(1 pending message\)/);
    store.pollInbox({ target: singleTarget });
    session.emit({ type: "turn-start", turnId: "turn-single" });
    session.emit({ type: "turn-end", turnId: "turn-single" });

    // Continuous stream every 800ms with default delayMs=1000, maxWaitMs=5000 must flush at t=5000ms.
    for (let i = 0; i < 7; i += 1) {
      const msg = { message_id: `om_stream_${i}`, target, content: `part ${i}`, wake: true };
      store.appendNdjson("inbox", msg);
      await host.deliver(config.agentId, msg);
      if (i < 6) await scheduler.advance(800); // 6 * 800 = 4800ms
    }
    assert.equal(session.prompts.length, 1, "still before 5000ms hard ceiling");
    await scheduler.advance(200); // reaches 5000ms ceiling
    assert.equal(session.prompts.length, 2, "flushes at maxWaitMs even under continuous arrivals");
    assert.match(session.prompts[1].text, /for thread:oc_max:omt_1 \(7 pending messages\)/);
  } finally {
    await host.shutdown("maxWait test done");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("in-flight target coalescing suppresses duplicate wakes and re-wakes only leftover unconsumed messages", async () => {
  const { root, store, session, scheduler, host, config } = makeFixture("cli_coalesceInFlightA1");
  const target = "chat:oc_inflight";
  try {
    await host.start([config]);
    store.appendNdjson("inbox", { message_id: "om_if_1", target, content: "first", wake: true });
    await host.deliver(config.agentId, { message_id: "om_if_1", target, content: "first", wake: true });
    await scheduler.advance(1_000);
    assert.equal(session.prompts.length, 1);

    // While om_if_1 is accepted (not yet polled), om_if_2 and om_if_3 must NOT emit wake or busyInput.
    session.emit({ type: "turn-start", turnId: "turn-if-1" });
    store.appendNdjson("inbox", { message_id: "om_if_2", target, content: "second", wake: true });
    store.appendNdjson("inbox", { message_id: "om_if_3", target, content: "third", wake: true });
    assert.equal((await host.deliver(config.agentId, { message_id: "om_if_2", target, content: "second", wake: true })).status, "deferred");
    assert.equal((await host.deliver(config.agentId, { message_id: "om_if_3", target, content: "third", wake: true })).status, "deferred");
    await scheduler.advance(5_000);
    assert.equal(session.prompts.length, 1);
    assert.equal(session.steers.length, 0, "same-target messages during in-flight turn do not send duplicate inbox_update");

    // Simulate a partial poll that consumes only om_if_1; turn-end must wake once for remaining [om_if_2, om_if_3].
    store.pollInbox({ target, limit: 1 });
    session.emit({ type: "turn-end", turnId: "turn-if-1" });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(session.prompts.length, 2, "leftover unconsumed rows trigger one follow-up wake at turn-end");
    assert.match(session.prompts[1].text, /for chat:oc_inflight \(2 pending messages\)/);
  } finally {
    await host.shutdown("in-flight test done");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("card interactions, reminders, document comments, and redeliveries bypass debounce immediately", async () => {
  const { root, store, session, scheduler, host, config } = makeFixture("cli_coalesceBypassA1");
  const target = "chat:oc_bypass";
  try {
    await host.start([config]);
    // Start a debounce window on chat:oc_bypass.
    store.appendNdjson("inbox", { message_id: "om_debounced", target, content: "ordinary", wake: true });
    assert.equal((await host.deliver(config.agentId, { message_id: "om_debounced", target, content: "ordinary", wake: true })).status, "deferred");
    assert.equal(session.prompts.length, 0);

    // Card interaction on the SAME chat:* target delivers immediately without waiting for the debounce timer.
    const interaction = { kind: "interaction", message_id: "interaction_btn_1", chat_id: "oc_bypass", target, wake: true };
    store.appendNdjson("inbox", interaction);
    assert.equal((await host.deliver(config.agentId, interaction)).status, "accepted");
    assert.equal(session.prompts.length, 1);

    // Reminder, document comment, and redelivery also deliver immediately (busyInput while turn is active).
    session.emit({ type: "turn-start", turnId: "turn-bypass" });
    const reminder = { kind: "reminder", message_id: "rem_urgent_1", target: "runtime:reminder", wake: true };
    const docComment = { kind: "document_comment", message_id: "doc_comment_1", target: "document-comment:doc_1", wake: true };
    const redelivery = { kind: "redelivery", message_id: "redeliver_1", target: "runtime:redelivery", wake: true };
    for (const envelope of [reminder, docComment, redelivery]) {
      store.appendNdjson("inbox", envelope);
      assert.equal((await host.deliver(config.agentId, envelope)).status, "accepted");
    }
    assert.equal(session.steers.length, 3, "all synthetic/high-priority events bypass debounce and coalescing");

    // If the interaction turn polls chat:oc_bypass completely, om_debounced is consumed too;
    // when the debounce timer later expires, it must NOT emit a spurious notification.
    store.pollInbox({ target });
    store.pollInbox({ target: "runtime:reminder" });
    store.pollInbox({ target: "document-comment:doc_1" });
    store.pollInbox({ target: "runtime:redelivery" });
    session.emit({ type: "turn-end", turnId: "turn-bypass" });
    await scheduler.advance(2_000);
    assert.equal(session.prompts.length, 1, "expired debounce timer emits nothing when rows were already polled");
  } finally {
    await host.shutdown("bypass test done");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("delayMs=0 and env override disable debounce while keeping per-target in-flight coalescing", async () => {
  const previousDelay = process.env.LARKIN_NOTIFICATION_COALESCE_DELAY_MS;
  const previousMax = process.env.LARKIN_NOTIFICATION_COALESCE_MAX_WAIT_MS;
  process.env.LARKIN_NOTIFICATION_COALESCE_DELAY_MS = "0";
  process.env.LARKIN_NOTIFICATION_COALESCE_MAX_WAIT_MS = "0";
  const { root, store, session, scheduler, host, config } = makeFixture("cli_coalesceZeroA1");
  const targetA = "chat:oc_zero_a";
  const targetB = "chat:oc_zero_b";
  try {
    await host.start([config]);
    store.appendNdjson("inbox", { message_id: "om_z1", target: targetA, content: "1", wake: true });
    store.appendNdjson("inbox", { message_id: "om_z2", target: targetA, content: "2", wake: true });
    // Even concurrent deliveries for the same target submit only 1 notification.
    const [r1, r2] = await Promise.all([
      host.deliver(config.agentId, { message_id: "om_z1", target: targetA, content: "1", wake: true }),
      host.deliver(config.agentId, { message_id: "om_z2", target: targetA, content: "2", wake: true }),
    ]);
    assert.equal(r1.status, "accepted");
    assert.equal(r2.status, "deferred");
    assert.equal(session.prompts.length, 1);
    assert.equal(session.steers.length, 0);
    assert.equal(scheduler.pendingCount(), 0, "delayMs=0 schedules no debounce timer");
    assert.match(session.prompts[0].text, /for chat:oc_zero_a \(2 pending messages\)/);

    // Different target submits immediately as busyInput.
    store.appendNdjson("inbox", { message_id: "om_zb1", target: targetB, content: "other", wake: true });
    assert.equal((await host.deliver(config.agentId, { message_id: "om_zb1", target: targetB, content: "other", wake: true })).status, "accepted");
    assert.equal(session.steers.length, 1);
  } finally {
    if (previousDelay === undefined) delete process.env.LARKIN_NOTIFICATION_COALESCE_DELAY_MS;
    else process.env.LARKIN_NOTIFICATION_COALESCE_DELAY_MS = previousDelay;
    if (previousMax === undefined) delete process.env.LARKIN_NOTIFICATION_COALESCE_MAX_WAIT_MS;
    else process.env.LARKIN_NOTIFICATION_COALESCE_MAX_WAIT_MS = previousMax;
    await host.shutdown("delayMs=0 test done");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("unpolled coalesced burst respects turn-end backoff without bypassing retryNotBefore", async () => {
  const { root, store, session, scheduler, host, config } = makeFixture("cli_coalesceBackoffA1", {
    turnEndRetryPolicy: { baseDelayMs: 1_000, maxDelayMs: 4_000, maxAttempts: 2 },
  });
  const target = "chat:oc_backoff";
  try {
    await host.start([config]);
    store.appendNdjson("inbox", { message_id: "om_bo_1", target, content: "1", wake: true });
    store.appendNdjson("inbox", { message_id: "om_bo_2", target, content: "2", wake: true });
    await host.deliver(config.agentId, { message_id: "om_bo_1", target, content: "1", wake: true });
    await host.deliver(config.agentId, { message_id: "om_bo_2", target, content: "2", wake: true });
    await scheduler.advance(1_000);
    assert.equal(session.prompts.length, 1);

    // Turn ends without polling either message.
    session.emit({ type: "turn-start", turnId: "turn-bo-1" });
    session.emit({ type: "turn-end", turnId: "turn-bo-1" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(session.prompts.length, 1, "follower om_bo_2 must not bypass om_bo_1 turn-end backoff");

    await scheduler.advance(1_000);
    assert.equal(session.prompts.length, 2, "retry fires after backoff with live pending count");
    assert.match(session.prompts[1].text, /for chat:oc_backoff \(2 pending messages\)/);
  } finally {
    await host.shutdown("backoff test done");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("stop, resetSession, and stage().commit() clean up or transfer debounce timers without leaks", async () => {
  const scheduler = new FakeScheduler();
  const sessions = [new FakeSession(), new FakeSession(), new FakeSession()];
  let created = 0;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-coalesce-lifecycle-"));
  const agentId = "cli_coalesceLifeA1";
  const store = createAgentStateStore(root, agentId);
  const host = createRuntimeHost({
    adapterFor: () => ({ id: "codex", capabilities: {}, async createSession() { return sessions[created++]; } }),
    promptBuilder: new ContextPromptBuilder(),
    stateStoreFor: () => store,
    turnEndRetryScheduler: scheduler,
  });
  const config = { agentId, name: agentId, runtime: "codex", model: "gpt", workspaceDir: path.join(root, "ws"), stateDir: store.paths.root };
  const target = "chat:oc_life";
  try {
    await host.start([config]);
    store.appendNdjson("inbox", { message_id: "om_life_1", target, content: "before stage", wake: true });
    await host.deliver(agentId, { message_id: "om_life_1", target, content: "before stage", wake: true });
    assert.equal(scheduler.pendingCount(), 1);

    // Hot-switch via stage().commit() transfers unexpired window to the new candidate session.
    await scheduler.advance(400);
    const staged = await host.stage({ ...config, model: "gpt-2" });
    await staged.commit();
    assert.equal(scheduler.pendingCount(), 1, "exactly one transferred debounce timer remains active");
    await scheduler.advance(1_000);
    assert.equal(sessions[0].prompts.length, 0, "retired session receives no late flush");
    assert.equal(sessions[1].prompts.length, 1, "committed candidate flushes the transferred debounce window");

    // Consume and test forced resetSession clearing a fresh debounce timer.
    store.pollInbox({ target });
    sessions[1].emit({ type: "turn-start", turnId: "t1" });
    sessions[1].emit({ type: "turn-end", turnId: "t1" });
    store.appendNdjson("inbox", { message_id: "om_life_2", target, content: "before reset", wake: true });
    await host.deliver(agentId, { message_id: "om_life_2", target, content: "before reset", wake: true });
    assert.equal(scheduler.pendingCount(), 1);
    const reset = await host.resetSession(agentId, { force: true });
    assert.equal(reset.rearmedCount, 1);
    assert.equal(scheduler.pendingCount(), 0, "resetSession clears old debounce timers");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sessions[2].prompts.length, 1, "fresh session immediately wakes for rearmed backlog");

    // Shutdown clears any active debounce timer and produces no late flush.
    store.pollInbox({ target });
    sessions[2].emit({ type: "turn-start", turnId: "t2" });
    sessions[2].emit({ type: "turn-end", turnId: "t2" });
    store.appendNdjson("inbox", { message_id: "om_life_3", target, content: "before stop", wake: true });
    await host.deliver(agentId, { message_id: "om_life_3", target, content: "before stop", wake: true });
    assert.equal(scheduler.pendingCount(), 1);
    await host.shutdown("test shutdown");
    assert.equal(scheduler.pendingCount(), 0, "shutdown clears every debounce timer");
    await scheduler.advance(10_000);
    assert.equal(sessions[2].prompts.length, 1, "no notification fires after shutdown");
  } finally {
    await host.shutdown("cleanup").catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("in-flight prompt retryable rejection reschedules one wake for coalesced target messages without looping", async () => {
  const session = new FakeSession();
  let releaseFirst;
  let attempt = 0;
  session.prompt = async (input) => {
    session.prompts.push(input);
    attempt += 1;
    if (attempt === 1) {
      await new Promise((resolve) => { releaseFirst = resolve; });
      return { status: "rejected", inputId: input.inputId, retryable: true, reason: "fetch failed: provider overloaded" };
    }
    return { status: "accepted", inputId: input.inputId };
  };
  const { root, store, host, config } = makeFixture("cli_coalesceRetryRejectA1", {
    session,
    notificationCoalesce: { delayMs: 0 },
  });
  const target = "chat:oc_retry_reject";
  try {
    await host.start([config]);
    const msg1 = { message_id: "om_rr_1", target, content: "first", wake: true };
    const msg2 = { message_id: "om_rr_2", target, content: "second", wake: true };
    store.appendNdjson("inbox", msg1);
    const firstDelivery = host.deliver(config.agentId, msg1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(session.prompts.length, 1);

    // Second message arrives while first prompt is still in-flight -> coalesced.
    store.appendNdjson("inbox", msg2);
    const secondReceipt = await host.deliver(config.agentId, msg2);
    assert.equal(secondReceipt.status, "deferred");
    assert.equal(session.steers.length, 0);

    // First prompt fails with retryable rejection -> exactly one follow-up wake fires with both messages.
    releaseFirst();
    const firstReceipt = await firstDelivery;
    assert.equal(firstReceipt.status, "deferred");
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(session.prompts.length, 2, "coalesced follower must trigger a recovery wake after retryable rejection");
    assert.equal(session.steers.length, 0);
    assert.match(session.prompts[1].text, /for chat:oc_retry_reject \(2 pending messages\)/);

    const polled = store.pollInbox({ target });
    assert.deepEqual(polled.envelopes.map((row) => row.message_id), ["om_rr_1", "om_rr_2"]);
  } finally {
    await host.shutdown("retryable rejection test done");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("in-flight prompt throw reschedules one wake for coalesced target messages and stays bounded on repeated throws", async () => {
  const session = new FakeSession();
  let releaseFirst;
  let throwCount = 0;
  let alwaysThrow = false;
  session.prompt = async (input) => {
    session.prompts.push(input);
    if (session.prompts.length === 1) {
      await new Promise((resolve) => { releaseFirst = resolve; });
      throwCount += 1;
      throw new Error("transient rpc failure");
    }
    if (alwaysThrow) {
      throwCount += 1;
      throw new Error("persistent rpc failure");
    }
    return { status: "accepted", inputId: input.inputId };
  };
  const { root, store, scheduler, host, config } = makeFixture("cli_coalescePromptThrowA1", {
    session,
    notificationCoalesce: { delayMs: 1_000, maxWaitMs: 5_000 },
  });
  const target = "chat:oc_prompt_throw";
  try {
    await host.start([config]);
    const msg1 = { message_id: "om_pt_1", target, content: "first", wake: true };
    const msg2 = { message_id: "om_pt_2", target, content: "second", wake: true };
    store.appendNdjson("inbox", msg1);
    await host.deliver(config.agentId, msg1);
    await scheduler.advance(1_000);
    assert.equal(session.prompts.length, 1);

    // Second message arrives while first prompt is still in-flight -> coalesced.
    store.appendNdjson("inbox", msg2);
    const secondReceipt = await host.deliver(config.agentId, msg2);
    assert.equal(secondReceipt.status, "deferred");
    assert.equal(session.steers.length, 0);

    // First prompt throws -> schedules one debounced follow-up wake (not immediate spin).
    releaseFirst();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(session.prompts.length, 1, "debounce mode schedules retry via debounce window rather than spinning");
    assert.equal(scheduler.pendingCount(), 1);

    await scheduler.advance(1_000);
    assert.equal(session.prompts.length, 2, "debounced recovery wake fires with live pending count");
    assert.match(session.prompts[1].text, /for chat:oc_prompt_throw \(2 pending messages\)/);
    assert.equal(throwCount, 1);

    // Drain, then verify a repeated throw with a coalesced follower retries at most once (no infinite loop).
    store.pollInbox({ target });
    session.emit({ type: "turn-start", turnId: "turn-throw-ok" });
    session.emit({ type: "turn-end", turnId: "turn-throw-ok" });
    alwaysThrow = true;
    const msg3 = { message_id: "om_pt_3", target, content: "third", wake: true };
    const msg4 = { message_id: "om_pt_4", target, content: "fourth", wake: true };
    store.appendNdjson("inbox", msg3);
    store.appendNdjson("inbox", msg4);
    await host.deliver(config.agentId, msg3);
    await host.deliver(config.agentId, msg4);
    await scheduler.advance(1_000); // attempt 1 (throws) -> reschedules once
    await scheduler.advance(1_000); // attempt 2 (throws) -> stops cleanly
    await scheduler.advance(10_000);
    assert.equal(session.prompts.length, 4, "bounded single recovery attempt does not spin infinitely on persistent throws");
    assert.equal(scheduler.pendingCount(), 0);
  } finally {
    await host.shutdown("prompt throw test done");
    fs.rmSync(root, { recursive: true, force: true });
  }
});
