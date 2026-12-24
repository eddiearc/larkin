import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "bun:test";
import { pathToFileURL, fileURLToPath } from "node:url";

process.env.LARKIN_BUN_TEST_RUNNER = "1";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const moduleUrl = pathToFileURL(path.join(ROOT, "dist/agent/agent-state-store.mjs")).href;
const processStateUrl = pathToFileURL(path.join(ROOT, "dist/platform/process-state.mjs")).href;
const reminderRoutesUrl = pathToFileURL(path.join(ROOT, "dist/agent/reminder-routes.mjs")).href;

test("Agent state layout owns every canonical persistence path", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-layout-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_state1");
    assert.deepEqual(Object.fromEntries(Object.entries(store.paths).map(([key, file]) => [key, path.relative(store.paths.root, file)])), {
      root: "",
      agentState: "agent-state.json",
      status: "status.json",
      map: "feishu-map.json",
      replyctx: "feishu-replyctx.json",
      botIdentity: "bot-identity.json",
      senderProfiles: "sender-profiles.json",
      readReceipts: "feishu-read.json",
      pendingReact: "feishu-pending-react.json",
      runtimeDeliveries: "runtime-deliveries.json",
      inboxState: "inbox-state.json",
      freshnessState: "freshness-state.json",
      documentComments: "document-comments.json",
      interactions: "interactions.json",
      conversation: "conversation.ndjson",
      inbox: "feishu-inbox.ndjson",
      reminders: "reminders.json",
    });
    assert.equal(fs.existsSync(store.paths.root), false, "layout planning must not touch disk");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("typed store atomically writes JSON and appends strict NDJSON with private modes", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-store-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_state2");
    assert.deepEqual(store.readJson("status", { fresh: true }), { fresh: true });
    assert.equal(fs.existsSync(store.paths.root), false, "missing-file reads must not create state directories");
    assert.throws(() => store.writeJson("status", undefined), /JSON serializable/);
    store.writeJson("status", { online: true });
    assert.deepEqual(store.readJson("status", {}), { online: true });
    assert.equal(fs.statSync(store.paths.status).mode & 0o777, 0o600);
    assert.equal(fs.statSync(store.paths.root).mode & 0o077, 0);
    assert.deepEqual(fs.readdirSync(store.paths.root).filter((name) => name.endsWith(".tmp")), []);

    store.appendNdjson("conversation", { seq: 1 });
    store.appendNdjson("conversation", { seq: 2 });
    assert.deepEqual(store.readNdjson("conversation"), [{ seq: 1 }, { seq: 2 }]);
    assert.equal(fs.statSync(store.paths.conversation).mode & 0o777, 0o600);
    fs.appendFileSync(store.paths.conversation, "not-json\n");
    assert.throws(() => store.readNdjson("conversation"), /invalid NDJSON.*:3/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("Inbox draft schema preserves legacy held drafts and safely downgrades incomplete sending records", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-draft-migration-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_draftMigrationA1");
    const base = {
      version: 2, targets: {}, messages: {}, intents: {}, drafts: {
        draft_legacy: {
          draft_id: "draft_legacy", target: "chat:oc_legacy", argv: ["im", "+messages-send", "--chat-id", "oc_legacy", "--text", "legacy"],
          status: "held", held_at_seq: 1, created_at: "2026-07-28T00:00:00.000Z", updated_at: "2026-07-28T00:00:00.000Z",
        },
        draft_interrupted_migration: {
          draft_id: "draft_interrupted_migration", target: "chat:oc_old", argv: ["im", "+messages-send", "--chat-id", "oc_old", "--text", "old"],
          status: "sending", held_at_seq: 2, created_at: "2026-07-28T00:00:00.000Z", updated_at: "2026-07-28T00:00:00.000Z",
        },
      },
    };
    store.writeJson("inboxState", base);
    assert.equal(store.readInboxDraft("draft_legacy").status, "held");
    assert.equal(store.readInboxDraft("draft_interrupted_migration").status, "held",
      "pre-migration sending without a durable intent boundary must fail safely to retryable held");
    assert.deepEqual(store.listInboxDrafts().map((draft) => draft.draft_id).sort(), ["draft_interrupted_migration", "draft_legacy"]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("typed store rejects symlinked Agent directories and files", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-symlink-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-outside-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_state3");
    fs.mkdirSync(path.dirname(store.paths.root), { recursive: true });
    fs.symlinkSync(outside, store.paths.root, "dir");
    assert.throws(() => store.writeJson("status", { escaped: true }), /symlink/);
    assert.equal(fs.readdirSync(outside).length, 0);

    fs.unlinkSync(store.paths.root);
    fs.mkdirSync(store.paths.root);
    const outsideFile = path.join(outside, "captured.json");
    fs.writeFileSync(outsideFile, "owner");
    fs.symlinkSync(outsideFile, store.paths.status);
    assert.throws(() => store.readJson("status", {}), /symlink|ELOOP/);
    assert.throws(() => store.writeJson("status", { escaped: true }), /symlink/);
    assert.equal(fs.readFileSync(outsideFile, "utf8"), "owner");

    fs.unlinkSync(store.paths.status);
    const lockTarget = path.join(outside, "lock-target");
    fs.mkdirSync(lockTarget);
    fs.symlinkSync(lockTarget, `${store.paths.inbox}.lock`, "dir");
    assert.throws(() => store.appendNdjson("inbox", { escaped: true }), /symlink/);
    assert.deepEqual(fs.readdirSync(lockTarget), [], "Inbox lock symlink must not be followed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("typed store rejects unsafe Agent IDs and unknown keys", async () => {
  const { createAgentStateStore } = await import(moduleUrl);
  for (const id of ["../escape", "cli_has-dash", "", "friendly"]) {
    assert.throws(() => createAgentStateStore(os.tmpdir(), id), /agent|id|App/i);
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-key-"));
  try {
    const store = createAgentStateStore(root, "cli_state4");
    assert.throws(() => store.readJson("inbox", {}), /unknown|key/i);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("Inbox delivery preparation treats consumed Runtime ownership as final across restart", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-delivery-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_stateDeliveryA1");
    const envelope = { message_id: "interaction_run_1", kind: "interaction", chat_id: "oc_interaction", wake: true };
    assert.equal(store.prepareInboxDelivery(envelope), "appended");
    assert.equal(store.prepareInboxDelivery(envelope), "present");
    store.writeJson("runtimeDeliveries", { version: 1, records: [{ deliveryId: "d1", messageId: envelope.message_id, status: "accepted" }] });
    assert.equal(store.prepareInboxDelivery(envelope), "active");
    store.writeJson("runtimeDeliveries", { version: 1, records: [{ deliveryId: "d1", messageId: envelope.message_id, status: "error" }] });
    assert.equal(store.prepareInboxDelivery(envelope), "terminal_error");
    store.drainInbox();
    assert.equal(store.prepareInboxDelivery(envelope), "consumed");
    assert.equal(store.readNdjson("inbox").length, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("canonical Inbox append returns the exact persisted shape and deduplicates coherently across consumption", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-canonical-append-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_stateCanonicalAppendA1");
    const candidate = { message_id: "om_canonical_once", chat_id: "oc_canonical", thread_id: "omt_canonical",
      target: "thread:oc_canonical:omt_canonical", content: "canonical" };
    const appended = store.appendCanonicalInboxOnce(candidate);
    assert.equal(appended.status, "appended");
    assert.deepEqual(store.readNdjson("inbox"), [appended.envelope]);
    assert.equal(appended.envelope.envelope_version, 2);
    assert.equal(appended.envelope.target_seq, 1);

    const pendingDuplicate = store.appendCanonicalInboxOnce(candidate);
    assert.equal(pendingDuplicate.status, "duplicate_pending");
    assert.deepEqual(pendingDuplicate.envelope, appended.envelope);
    assert.equal(store.readNdjson("inbox").length, 1);
    assert.throws(() => store.appendCanonicalInboxOnce({ ...candidate, chat_id: "oc_wrong",
      target: "thread:oc_wrong:omt_canonical" }), /duplicate message_id conflicts/);
    assert.equal(store.readNdjson("inbox").length, 1);

    store.pollInbox({ target: candidate.target, limit: 1 });
    assert.deepEqual(store.appendCanonicalInboxOnce(candidate), { status: "duplicate_consumed", envelope: null });
    assert.deepEqual(store.readNdjson("inbox"), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("an unscoped mixed-target poll clears the implicit source instead of choosing its last envelope", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-mixed-source-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_stateMixedSourceA1");
    store.appendNdjson("inbox", { message_id: "om_mixed_a", chat_id: "oc_mixed_a", content: "A" });
    store.appendNdjson("inbox", { message_id: "om_mixed_b", chat_id: "oc_mixed_b", content: "B" });
    assert.deepEqual(store.pollInbox().envelopes.map((row) => row.message_id), ["om_mixed_a", "om_mixed_b"]);
    assert.equal(store.resolveCurrentInboxSource(), null, "a mixed batch must not expose its last envelope as an implicit target");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("a polled batch replies by command only when no message in it addressed the Agent", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-reply-by-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_stateReplyByA1");
    const target = "chat:oc_reply_by";
    store.appendNdjson("inbox", { message_id: "om_free_1", target, content: "A", wake: true, mentions_you: false });
    store.pollInbox({ target });
    assert.deepEqual(store.resolveCurrentInboxSource(), { deliveryTarget: target, deliveryAnchor: "om_free_1", replyByCommand: true });

    store.appendNdjson("inbox", { message_id: "om_at", target, content: "@ me", wake: true });
    store.appendNdjson("inbox", { message_id: "om_free_2", target, content: "B", wake: true, mentions_you: false });
    store.pollInbox({ target });
    assert.deepEqual(store.resolveCurrentInboxSource(), { deliveryTarget: target, deliveryAnchor: "om_at" },
      "an @ in the same batch keeps the reply card anchored on the addressed message");

    // Trailing unwoken ambient message must not hijack the reply anchor from an earlier addressed message,
    // and multiple addressed messages anchor on the latest addressed one.
    store.appendNdjson("inbox", { message_id: "om_at_1", target, content: "first @", wake: true, mentions_you: true });
    store.appendNdjson("inbox", { message_id: "om_at_2", target, content: "second @", wake: true, mentions_you: true });
    store.appendNdjson("inbox", { message_id: "om_ambient", target, content: "ambient chatter" });
    store.pollInbox({ target });
    assert.deepEqual(store.resolveCurrentInboxSource(), { deliveryTarget: target, deliveryAnchor: "om_at_2" },
      "mixed batch anchors on the latest addressed message, ignoring trailing ambient rows");

    // An Inbox audit wakes the Agent with a reminder; it then polls a group message that never woke it.
    store.appendNdjson("inbox", { message_id: "rem_inbox_audit_1", kind: "reminder", target: "runtime:reminder", content: "audit", wake: true });
    // The Host stores an unwoken message without any `wake` field.
    store.appendNdjson("inbox", { message_id: "om_unwoken", target, content: "C" });
    store.pollInbox();
    assert.deepEqual(store.resolveCurrentInboxSource(), { deliveryTarget: target, deliveryAnchor: "om_unwoken", replyByCommand: true },
      "a message that never woke the Agent is answered by command, even next to the audit reminder");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("the polled source carries the Feishu create time of its message", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-created-at-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_stateCreatedAtA1");
    const target = "chat:oc_created_at";
    store.appendNdjson("inbox", { message_id: "om_timed", target, content: "A", wake: true, create_time: "1700000000123" });
    store.pollInbox({ target });
    assert.deepEqual(store.resolveCurrentInboxSource(), { deliveryTarget: target, deliveryAnchor: "om_timed", createdAt: 1700000000123 });
    assert.deepEqual(createAgentStateStore(root, "cli_stateCreatedAtA1").resolveCurrentInboxSource(),
      { deliveryTarget: target, deliveryAnchor: "om_timed", createdAt: 1700000000123 }, "a reloaded state keeps it");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("implicit reminder source stays bound to the active poll when an unpolled Inbox event races in", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-targeted-source-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_stateTargetedSourceA1");
    store.appendNdjson("inbox", { message_id: "om_source_a", target: "chat:oc_source_a", content: "A", wake: true });
    const polled = store.pollInbox({ target: "chat:oc_source_a", limit: 1 });
    assert.deepEqual(polled.envelopes.map((row) => row.message_id), ["om_source_a"]);
    assert.deepEqual(store.resolveCurrentInboxSource(), { deliveryTarget: "chat:oc_source_a", deliveryAnchor: "om_source_a" });

    // B is durably appended but has not been consumed by this Agent yet. It
    // must not replace A as the implicit target for a targetless schedule.
    store.appendNdjson("inbox", { message_id: "om_source_b", target: "chat:oc_source_b", content: "B", wake: true });
    assert.deepEqual(store.resolveCurrentInboxSource(), { deliveryTarget: "chat:oc_source_a", deliveryAnchor: "om_source_a" });
    const { createReminderRoutes } = await import(reminderRoutesUrl);
    const routes = createReminderRoutes({
      stateFile: store.paths.reminders,
      agentId: "cli_stateTargetedSourceA1",
      query: (requestPath, name) => new URL(requestPath, "http://local").searchParams.get(name),
      log: () => undefined,
      now: () => Date.parse("2026-07-16T00:00:00.000Z"),
      currentInboxSource: () => store.resolveCurrentInboxSource(),
      resolveMessageTarget: (messageId) => store.resolveInboxMessageTarget(messageId),
    });
    const scheduled = routes.handle({ path: "/reminders", pathNoQuery: "/reminders", method: "POST",
      body: { title: "bound to A", delaySeconds: 60 } });
    assert.equal(scheduled.ok, true);
    assert.equal(scheduled.data.reminder.deliveryTarget, "chat:oc_source_a");
    assert.equal(scheduled.data.reminder.deliveryAnchor, "om_source_a");

    // An interaction wake is user-targeted by chat locator but its synthetic
    // interaction_* id is not a reply anchor. Polling it must invalidate A so
    // a later targetless schedule fails closed instead of reusing A.
    store.appendNdjson("inbox", { message_id: "interaction_run_source", kind: "interaction", chat_id: "oc_interaction", content: "interaction wake" });
    assert.deepEqual(store.pollInbox({ target: "chat:oc_interaction", limit: 1 }).envelopes.map((row) => row.message_id), ["interaction_run_source"]);
    assert.equal(store.resolveCurrentInboxSource(), null);
    const failedClosedInteraction = routes.handle({ path: "/reminders", pathNoQuery: "/reminders", method: "POST",
      body: { title: "must fail closed after interaction", delaySeconds: 60 } });
    assert.equal(failedClosedInteraction.ok, false);
    assert.match(failedClosedInteraction.error, /必须显式指定 delivery target/);

    // A consumed runtime reminder is not a user source. It must keep the
    // invalidation fail-closed for a later targetless schedule too.
    store.appendNdjson("inbox", { message_id: "rem_source_runtime", kind: "reminder", target: "runtime:reminder", content: "runtime wake" });
    assert.deepEqual(store.pollInbox({ target: "runtime:reminder", limit: 1 }).envelopes.map((row) => row.message_id), ["rem_source_runtime"]);
    assert.equal(store.resolveCurrentInboxSource(), null);
    const failedClosed = routes.handle({ path: "/reminders", pathNoQuery: "/reminders", method: "POST",
      body: { title: "must fail closed", delaySeconds: 60 } });
    assert.equal(failedClosed.ok, false);
    assert.match(failedClosed.error, /必须显式指定 delivery target/);
    assert.deepEqual(store.readNdjson("inbox").map((row) => row.message_id), ["om_source_b"]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("context-overflow rearm preserves Inbox bytes and delivery identities while changing only matching terminal records", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-context-recovery-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_contextRecoveryA1");
    const messages = ["om_overflow_1", "om_overflow_2", "om_overflow_3", "om_overflow_4"];
    for (const messageId of messages) store.appendNdjson("inbox", { message_id: messageId, chat_id: "oc_overflow", content: "synthetic" });
    const records = messages.map((messageId, index) => ({ deliveryId: `delivery-overflow-${index}`, messageId,
      status: "error", retryable: false, reason: "Codex error: Your input exceeds the context window of this model. Please adjust your input and try again.", errorCategory: "context_window", input: { inputId: `input-${index}`, deliveryId: `delivery-overflow-${index}`, kind: "wake", text: "redacted", attempt: 0 }, updatedAt: "before" }));
    records.push({ deliveryId: "delivery-unrelated", messageId: "om_terminal_unrelated", status: "error", errorCategory: "provider",
      input: { inputId: "input-unrelated", deliveryId: "delivery-unrelated", kind: "wake", text: "redacted", attempt: 0 }, updatedAt: "before" });
    store.writeJson("runtimeDeliveries", { version: 1, records });
    const inboxBytes = fs.readFileSync(store.paths.inbox, "utf8");
    const result = store.rearmContextOverflow();
    assert.deepEqual(result, { rearmedCount: 4, remainingPendingCount: 4 });
    assert.equal(fs.readFileSync(store.paths.inbox, "utf8"), inboxBytes);
    const after = store.readJson("runtimeDeliveries", { records: [] });
    assert.deepEqual(after.records.map((record) => [record.deliveryId, record.messageId, record.status]), [
      ["delivery-overflow-0", "om_overflow_1", "pending"], ["delivery-overflow-1", "om_overflow_2", "pending"],
      ["delivery-overflow-2", "om_overflow_3", "pending"], ["delivery-overflow-3", "om_overflow_4", "pending"],
      ["delivery-unrelated", "om_terminal_unrelated", "error"],
    ]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("legacy context-overflow rearm covers eight Inbox rows across multiple targets and preserves stable identities", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-context-legacy-multi-target-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_contextLegacyMultiTargetA1");
    const rows = [
      { message_id: "om_legacy_chat_a", target: "chat:oc_legacy_a" },
      { message_id: "om_legacy_chat_b", target: "chat:oc_legacy_b" },
      { message_id: "om_legacy_thread_a", chat_id: "oc_legacy_a", thread_id: "omt_legacy_a" },
      { message_id: "om_legacy_thread_b", chat_id: "oc_legacy_b", thread_id: "omt_legacy_b" },
      { message_id: "om_legacy_doc_a", kind: "document_comment", target: "document-comment:docx_legacy_a:comment_a" },
      { message_id: "om_legacy_doc_b", kind: "document_comment", target: "document-comment:docx_legacy_b:comment_b" },
      { message_id: "rem_legacy_system", kind: "reminder", target: "runtime:reminder" },
      { message_id: "redeliver_legacy_system", kind: "redelivery", target: "runtime:redelivery" },
    ];
    for (const row of rows) store.appendNdjson("inbox", { ...row, content: "synthetic" });
    const records = rows.map((row, index) => ({ deliveryId: `legacy-delivery-${index}`, messageId: row.message_id,
      status: "error", retryable: false,
      reason: "Codex error: Your input exceeds the context window of this model. Please adjust your input and try again.",
      ...(index >= 6 ? { errorCategory: "context_window" } : {}),
      input: { inputId: `legacy-input-${index}`, deliveryId: `legacy-delivery-${index}`, kind: "wake", text: "redacted", attempt: 0 }, updatedAt: "before" }));
    store.writeJson("runtimeDeliveries", { version: 1, records });
    const inboxBytes = fs.readFileSync(store.paths.inbox, "utf8");
    assert.deepEqual(store.rearmContextOverflow(), { rearmedCount: 8, remainingPendingCount: 8 });
    assert.equal(fs.readFileSync(store.paths.inbox, "utf8"), inboxBytes);
    const after = store.readJson("runtimeDeliveries", { records: [] });
    assert.deepEqual(after.records.map((record) => [record.messageId, record.deliveryId, record.input.inputId, record.status]),
      rows.map((row, index) => [row.message_id, `legacy-delivery-${index}`, `legacy-input-${index}`, "pending"]));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("legacy context-overflow rearm accepts the exact Codex reason but refuses ambiguous wording, retryable rows, and conflicting categories without mutation", async () => {
  const cases = [
    ["ambiguous", { status: "error", retryable: false, reason: "The context policy token limit may apply", errorCategory: "context_window" }],
    ["projection-one-character", { status: "error", retryable: false, reason: "provider rejected the input because the context window was exceedeD", errorCategory: "context_window" }],
    ["projection-ambiguous", { status: "error", retryable: false, reason: "provider rejected the input because context overflow happened", errorCategory: "context_window" }],
    ["forged-category", { status: "error", retryable: false, reason: "provider reported a successful response", errorCategory: "context_window" }],
    ["retryable", { status: "error", retryable: true, reason: "Codex error: Your input exceeds the context window of this model. Please adjust your input and try again." }],
    ["conflicting-category", { status: "error", retryable: false, reason: "Codex error: Your input exceeds the context window of this model. Please adjust your input and try again.", errorCategory: "quota" }],
  ];
  for (const [name, record] of cases) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `larkin-state-context-legacy-${name}-`));
    try {
      const { createAgentStateStore } = await import(moduleUrl);
      const store = createAgentStateStore(root, `cli_contextLegacy${name.replace(/-/g, "")}A1`);
      const messageId = `om_legacy_${name}`;
      store.appendNdjson("inbox", { message_id: messageId, target: `chat:oc_legacy_${name}`, content: "synthetic" });
      const original = { version: 1, records: [{ deliveryId: `legacy-${name}-delivery`, messageId, input: {
        inputId: `legacy-${name}-input`, deliveryId: `legacy-${name}-delivery`, kind: "wake", text: "redacted", attempt: 0 }, updatedAt: "before", ...record }] };
      store.writeJson("runtimeDeliveries", original);
      const inboxBefore = fs.readFileSync(store.paths.inbox, "utf8");
      assert.throws(() => store.rearmContextOverflow(), (error) => error.code === (name === "retryable" ? "delivery_not_terminal" : "delivery_not_context_window"));
      assert.equal(fs.readFileSync(store.paths.inbox, "utf8"), inboxBefore);
      assert.deepEqual(store.readJson("runtimeDeliveries", {}), original);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
});

test("legacy context-overflow rearm refuses a missing retryable=false proof and leaves all state unchanged", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-context-legacy-missing-retryable-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_contextLegacyMissingRetryableA1");
    const messageId = "om_legacy_missing_retryable";
    store.appendNdjson("inbox", { message_id: messageId, target: "chat:oc_legacy_missing_retryable", content: "synthetic" });
    const original = { version: 1, records: [{ deliveryId: "legacy-missing-retryable-delivery", messageId, status: "error",
      reason: "Codex error: Your input exceeds the context window of this model. Please adjust your input and try again.", input: { inputId: "legacy-missing-retryable-input", deliveryId: "legacy-missing-retryable-delivery" }, updatedAt: "before" }] };
    store.writeJson("runtimeDeliveries", original);
    const inboxBefore = fs.readFileSync(store.paths.inbox, "utf8");
    assert.throws(() => store.rearmContextOverflow(), (error) => error.code === "delivery_not_context_window");
    assert.equal(fs.readFileSync(store.paths.inbox, "utf8"), inboxBefore);
    assert.deepEqual(store.readJson("runtimeDeliveries", {}), original);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("context-overflow rearm fails closed when reason is missing even with explicit category", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-context-missing-reason-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_contextMissingReasonA1");
    const messageId = "om_context_missing_reason";
    store.appendNdjson("inbox", { message_id: messageId, target: "chat:oc_context_missing_reason", content: "synthetic" });
    const original = { version: 1, records: [{ deliveryId: "d-context-missing-reason", messageId, status: "error",
      errorCategory: "context_window", input: { inputId: "i-context-missing-reason", deliveryId: "d-context-missing-reason" }, updatedAt: "before" }] };
    store.writeJson("runtimeDeliveries", original);
    assert.throws(() => store.rearmContextOverflow(), (error) => error.code === "delivery_not_context_window");
    assert.deepEqual(store.readJson("runtimeDeliveries", {}), original);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("context-overflow rearm refuses a mixed terminal backlog before mutating ledger or Inbox", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-context-refuse-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_contextRefusalA1");
    store.appendNdjson("inbox", { message_id: "om_context_only", chat_id: "oc_context", content: "synthetic" });
    store.appendNdjson("inbox", { message_id: "om_quota_error", chat_id: "oc_context", content: "synthetic" });
    store.writeJson("runtimeDeliveries", { version: 1, records: [
      { deliveryId: "d-context", messageId: "om_context_only", status: "error", errorCategory: "context_window", input: { inputId: "i-context", deliveryId: "d-context" }, updatedAt: "before" },
      { deliveryId: "d-quota", messageId: "om_quota_error", status: "error", errorCategory: "quota", input: { inputId: "i-quota", deliveryId: "d-quota" }, updatedAt: "before" },
    ] });
    const before = fs.readFileSync(store.paths.inbox, "utf8");
    assert.throws(() => store.rearmContextOverflow(), (error) => error.code === "delivery_not_context_window");
    assert.equal(fs.readFileSync(store.paths.inbox, "utf8"), before);
    assert.deepEqual(store.readJson("runtimeDeliveries", { records: [] }).records.map((record) => record.status), ["error", "error"]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("context-overflow rearm rolls back deleted and mutated matching rows while preserving unrelated concurrent rows", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-context-rollback-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_contextRollbackA1");
    const messages = ["om_context_rollback_a", "om_context_rollback_b"];
    for (const messageId of messages) store.appendNdjson("inbox", { message_id: messageId, chat_id: "oc_context_rollback", content: "synthetic" });
    const original = { version: 1, records: [
      { deliveryId: "d-rollback-a", messageId: messages[0], status: "error", retryable: false, reason: "Codex error: Your input exceeds the context window of this model. Please adjust your input and try again.", errorCategory: "context_window",
        input: { inputId: "i-rollback-a", deliveryId: "d-rollback-a", kind: "wake", text: "redacted", attempt: 0 }, updatedAt: "before-a" },
      { deliveryId: "d-rollback-b", messageId: messages[1], status: "error", retryable: false, reason: "Codex error: Your input exceeds the context window of this model. Please adjust your input and try again.", errorCategory: "context_window",
        input: { inputId: "i-rollback-b", deliveryId: "d-rollback-b", kind: "wake", text: "redacted", attempt: 0 }, updatedAt: "before-b" },
      { deliveryId: "d-unrelated", messageId: "om_unrelated", status: "error", errorCategory: "provider",
        input: { inputId: "i-unrelated", deliveryId: "d-unrelated", kind: "wake", text: "unrelated", attempt: 0 }, updatedAt: "before-unrelated" },
    ] };
    store.writeJson("runtimeDeliveries", original);
    assert.throws(() => store.rearmContextOverflow(() => {
      const current = store.readJson("runtimeDeliveries", {});
      current.records = current.records.filter((record) => record.deliveryId !== "d-rollback-a");
      current.records.find((record) => record.deliveryId === "d-rollback-b").status = "consumed";
      current.records.push({ deliveryId: "d-concurrent", messageId: "om_concurrent", status: "pending",
        input: { inputId: "i-concurrent", deliveryId: "d-concurrent" }, updatedAt: "concurrent" });
      store.writeJson("runtimeDeliveries", current);
      throw new Error("injected commit callback failure");
    }), /injected commit callback failure/);
    const after = store.readJson("runtimeDeliveries", {});
    assert.deepEqual(after.records, [...original.records.slice(0, 2), original.records[2], {
      deliveryId: "d-concurrent", messageId: "om_concurrent", status: "pending",
      input: { inputId: "i-concurrent", deliveryId: "d-concurrent" }, updatedAt: "concurrent",
    }], "rollback restores exact matching identities/state without losing an unrelated concurrent row");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("context-overflow rearm rejects a matching deliveryId collision with an unrelated ledger record", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-context-delivery-collision-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_contextDeliveryCollisionA1");
    store.appendNdjson("inbox", { message_id: "om_context_collision", chat_id: "oc_context_collision", content: "synthetic" });
    const before = { version: 1, records: [
      { deliveryId: "d-collision", messageId: "om_context_collision", status: "error", retryable: false, reason: "Codex error: Your input exceeds the context window of this model. Please adjust your input and try again.", errorCategory: "context_window", input: { inputId: "i-context-collision", deliveryId: "d-collision" }, updatedAt: "before" },
      { deliveryId: "d-collision", messageId: "om_unrelated_collision", status: "error", errorCategory: "provider", input: { inputId: "i-unrelated-collision", deliveryId: "d-collision" }, updatedAt: "unrelated" },
    ] };
    store.writeJson("runtimeDeliveries", before);
    assert.throws(() => store.rearmContextOverflow(), (error) => error.code === "delivery_duplicate");
    assert.deepEqual(store.readJson("runtimeDeliveries", {}), before);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("context-overflow rearm preserves existing Inbox freshness boundaries and is not repeatable after rearm", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-context-freshness-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_contextFreshnessA1");
    const messageId = "om_context_freshness";
    store.appendNdjson("inbox", { message_id: messageId, chat_id: "oc_context_freshness", content: "synthetic", target_seq: 8 });
    store.writeJson("inboxState", { version: 2, targets: { "chat:oc_context_freshness": { latest_received_seq: 8, model_seen_seq: 5 } }, messages: {
      [messageId]: { target: "chat:oc_context_freshness", seq: 8 },
    }, drafts: {}, intents: {} });
    const freshness = { version: 1, cursors: { "chat:oc_context_freshness": { generation: "external", cursor: { seq: 5 } } } };
    store.writeJson("freshnessState", freshness);
    store.writeJson("runtimeDeliveries", { version: 1, records: [{ deliveryId: "d-freshness", messageId, status: "error", retryable: false, reason: "Codex error: Your input exceeds the context window of this model. Please adjust your input and try again.", errorCategory: "context_window",
      input: { inputId: "i-freshness", deliveryId: "d-freshness" }, updatedAt: "before" }] });
    const inboxBefore = fs.readFileSync(store.paths.inbox, "utf8");
    const inboxStateBefore = store.readJson("inboxState", {});
    const freshnessBefore = store.readJson("freshnessState", {});
    store.rearmContextOverflow();
    assert.equal(fs.readFileSync(store.paths.inbox, "utf8"), inboxBefore);
    assert.deepEqual(store.readJson("inboxState", {}), inboxStateBefore);
    assert.deepEqual(store.readJson("freshnessState", {}), freshnessBefore);
    assert.throws(() => store.rearmContextOverflow(), (error) => error.code === "delivery_not_terminal");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("context-overflow rearm restores the original ledger after a post-write persistence failure", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-context-persist-failure-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_contextPersistFailureA1");
    store.appendNdjson("inbox", { message_id: "om_context_persist_failure", chat_id: "oc_context_persist", content: "synthetic" });
    const original = { version: 1, records: [{ deliveryId: "d-persist", messageId: "om_context_persist_failure", status: "error", retryable: false, reason: "Codex error: Your input exceeds the context window of this model. Please adjust your input and try again.", errorCategory: "context_window",
      input: { inputId: "i-persist", deliveryId: "d-persist", kind: "wake", text: "redacted", attempt: 0 }, updatedAt: "before" }] };
    store.writeJson("runtimeDeliveries", original);
    const writeJson = store.writeJson.bind(store);
    let failAfterWrite = true;
    store.writeJson = (key, value) => {
      writeJson(key, value);
      if (key === "runtimeDeliveries" && failAfterWrite) { failAfterWrite = false; throw new Error("injected post-write persistence failure"); }
    };
    assert.throws(() => store.rearmContextOverflow(), /post-write persistence failure/);
    assert.deepEqual(store.readJson("runtimeDeliveries", {}), original);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("context-overflow rearm refuses missing, mismatched, or duplicate stable identities without mutation", async () => {
  const cases = [
    ["missing-input", { deliveryId: "d-identity", messageId: "om_identity", status: "error", errorCategory: "context_window", input: { deliveryId: "d-identity" } }],
    ["mismatched-delivery", { deliveryId: "d-identity", messageId: "om_identity", status: "error", errorCategory: "context_window", input: { inputId: "i-identity", deliveryId: "other" } }],
    ["duplicate-input", { deliveryId: "d-identity", messageId: "om_identity", status: "error", errorCategory: "context_window", input: { inputId: "i-shared", deliveryId: "d-identity" } }],
  ];
  for (const [name, record] of cases) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `larkin-state-context-${name}-`));
    try {
      const { createAgentStateStore } = await import(moduleUrl);
      const store = createAgentStateStore(root, `cli_context${name.replace(/-/g, "")}A1`);
      store.appendNdjson("inbox", { message_id: "om_identity", chat_id: "oc_identity", content: "synthetic" });
      const records = name === "duplicate-input" ? [record, { ...record, deliveryId: "d-identity-2", messageId: "om_identity_2", input: { inputId: "i-shared", deliveryId: "d-identity-2" } }] : [record];
      if (name === "duplicate-input") store.appendNdjson("inbox", { message_id: "om_identity_2", chat_id: "oc_identity", content: "synthetic" });
      store.writeJson("runtimeDeliveries", { version: 1, records });
      const before = store.readJson("runtimeDeliveries", {});
      assert.throws(() => store.rearmContextOverflow(), /identity/);
      assert.deepEqual(store.readJson("runtimeDeliveries", {}), before);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
});

test("consumed reminder context is available to the outbound audit hook without becoming a user source", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-reminder-context-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_reminderContextA1");
    store.appendNdjson("inbox", { kind: "reminder", message_id: "rem_1234567890_1", reminderId: "reminder-full-id",
      target: "runtime:reminder", deliveryTarget: "chat:oc_reminder", content: "reminder" });
    store.pollInbox({ target: "runtime:reminder", limit: 1 });
    assert.deepEqual(store.resolveCurrentReminder(), {
      reminderId: "reminder-full-id", deliveryTarget: "chat:oc_reminder", deliveryAnchor: "rem_1234567890_1",
    });
    assert.equal(store.resolveCurrentInboxSource(), null);
    store.clearCurrentReminder("reminder-full-id");
    assert.equal(store.resolveCurrentReminder(), null);

    store.appendNdjson("inbox", { message_id: "om_turn_source", chat_id: "oc_turn_source", content: "source", wake: true });
    store.pollInbox({ target: "chat:oc_turn_source", limit: 1 });
    assert.deepEqual(store.resolveCurrentInboxSource(), { deliveryTarget: "chat:oc_turn_source", deliveryAnchor: "om_turn_source" });
    store.clearCurrentInboxSource();
    assert.equal(store.resolveCurrentInboxSource(), null, "the source capability expires at the Runtime turn boundary");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("polling a batch retains every reminder context until each is cleared", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-reminder-batch-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_reminderBatchA1");
    for (const [reminderId, messageId, target] of [
      ["reminder-batch-1", "rem_batch_1", "chat:oc_batch"],
      ["reminder-batch-2", "rem_batch_2", "chat:oc_batch"],
    ]) {
      store.appendNdjson("inbox", { kind: "reminder", message_id: messageId, target: "runtime:reminder",
        reminderId, deliveryTarget: target, content: reminderId });
    }
    store.appendNdjson("inbox", { message_id: "om_batch_other", chat_id: "oc_other", content: "other" });
    store.pollInbox({ limit: 100 });
    assert.deepEqual(store.resolveCurrentReminders().map((row) => row.reminderId), ["reminder-batch-1", "reminder-batch-2"]);
    store.clearCurrentReminder("reminder-batch-1");
    assert.deepEqual(store.resolveCurrentReminders().map((row) => row.reminderId), ["reminder-batch-2"]);
    store.clearCurrentReminders();
    assert.deepEqual(store.resolveCurrentReminders(), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("delivery anchors stay bounded and keep the anchors a reminder context still uses", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-anchor-bound-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_anchorBoundA1");
    store.bindInboxDeliveryAnchor("om_reminder_anchor", "chat:oc_anchor_room");
    store.appendNdjson("inbox", { kind: "reminder", message_id: "rem_anchor_bound", target: "runtime:reminder",
      reminderId: "reminder-anchor", deliveryTarget: "chat:oc_anchor_room", deliveryAnchor: "om_reminder_anchor", content: "fire" });
    store.pollInbox({ target: "runtime:reminder", limit: 1 });
    const state = JSON.parse(fs.readFileSync(store.paths.inboxState, "utf8"));
    for (let index = 0; index < 4_096; index += 1) state.delivery_anchors[`om_sent_${index}`] = { target: "chat:oc_anchor_room" };
    fs.writeFileSync(store.paths.inboxState, JSON.stringify(state));
    store.bindInboxDeliveryAnchor("om_sent_newest", "chat:oc_anchor_room");
    const anchors = JSON.parse(fs.readFileSync(store.paths.inboxState, "utf8")).delivery_anchors;
    assert.equal(Object.keys(anchors).length, 4_096);
    assert.equal(store.resolveInboxMessageTarget("om_reminder_anchor"), "chat:oc_anchor_room", "a reminder's anchor is never evicted");
    assert.equal(store.resolveInboxMessageTarget("om_sent_newest"), "chat:oc_anchor_room");
    assert.equal(anchors.om_sent_0, undefined, "the oldest unreferenced anchors are dropped first");
    assert.equal(anchors.om_sent_1, undefined);
    assert.ok(anchors.om_sent_2);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("clearing a reminder keeps the target of the message it was anchored to", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-reminder-message-anchor-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_reminderMessageA1");
    for (const [anchor, clear] of [
      ["om_sent_audited", () => store.clearCurrentReminder("reminder-om_sent_audited")],
      ["om_sent_turn_end", () => store.clearCurrentReminders()],
    ]) {
      store.bindInboxDeliveryAnchor(anchor, "chat:oc_sent_room");
      store.appendNdjson("inbox", { kind: "reminder", message_id: `rem_${anchor}`, target: "runtime:reminder",
        reminderId: `reminder-${anchor}`, deliveryTarget: "chat:oc_sent_room", deliveryAnchor: anchor, content: "fire" });
      store.pollInbox({ target: "runtime:reminder", limit: 1 });
      assert.equal(store.resolveCurrentReminders().length, 1);
      clear();
      assert.deepEqual(store.resolveCurrentReminders(), []);
      assert.equal(store.resolveInboxMessageTarget(anchor), "chat:oc_sent_room", anchor);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("recurring reminder contexts are keyed by occurrence and clear one occurrence at a time", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-recurring-reminder-context-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_recurringContextA1");
    store.bindInboxDeliveryAnchor("doc_comment_anchor", "document-comment:doc/comment");
    for (const messageId of ["rem_recurring_1", "rem_recurring_2"]) {
      store.appendNdjson("inbox", { kind: "reminder", message_id: messageId, target: "runtime:reminder",
        reminderId: "reminder-recurring", deliveryTarget: "document-comment:doc/comment", deliveryAnchor: "doc_comment_anchor", content: messageId });
    }
    store.pollInbox({ target: "runtime:reminder", limit: 2 });
    assert.deepEqual(store.resolveCurrentReminders().map((row) => row.deliveryAnchor), ["rem_recurring_1", "rem_recurring_2"]);
    store.clearCurrentReminder("reminder-recurring", "rem_recurring_1");
    assert.deepEqual(store.resolveCurrentReminders().map((row) => row.deliveryAnchor), ["rem_recurring_2"]);
    assert.equal(store.resolveInboxMessageTarget("doc_comment_anchor"), "document-comment:doc/comment");
    store.clearCurrentReminder("reminder-recurring", "rem_recurring_2");
    assert.deepEqual(store.resolveCurrentReminders(), []);
    assert.equal(store.resolveInboxMessageTarget("doc_comment_anchor"), null, "the final occurrence clears its temporary routing anchor");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("appendInboxOnce remembers a stable provider id after the Inbox row is consumed", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-stable-inbox-id-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_stateStableInboxA1");
    const envelope = { kind: "document_comment", message_id: "doc_comment_stable",
      target: "document-comment:docx:file:comment:in-thread" };
    assert.equal(store.appendInboxOnce(envelope), true);
    store.pollInbox({ target: envelope.target, limit: 1 });
    assert.equal(store.readNdjson("inbox").length, 0);
    assert.equal(store.appendInboxOnce(envelope), false, "consumption must not erase durable event dedup history");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("Inbox lock reclaims a verifiably dead owner record", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-dead-lock-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_stateDeadLockA1");
    store.writeJson("status", { prepared: true });
    const lockDir = `${store.paths.inbox}.lock`;
    fs.mkdirSync(lockDir, { mode: 0o700 });
    fs.writeFileSync(path.join(lockDir, "owner.json"), `${JSON.stringify({
      version: 1, pid: 2_147_483_647, processStartToken: "dead-process", nonce: "00000000-0000-4000-8000-000000000000",
    })}\n`, { mode: 0o600 });
    store.appendNdjson("inbox", { message_id: "om_after_dead_lock", chat_id: "oc_lock" });
    assert.deepEqual(store.readNdjson("inbox").map((row) => row.message_id), ["om_after_dead_lock"]);
    assert.equal(fs.existsSync(lockDir), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("Inbox contender retries when the owner releases its lock directory during state inspection", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-released-lock-race-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_stateReleasedLockRaceA1");
    store.writeJson("status", { prepared: true });
    const lockDir = `${store.paths.inbox}.lock`;
    fs.mkdirSync(lockDir, { mode: 0o700 });
    const readOwner = store.readInboxLockOwner.bind(store);
    let released = false;
    store.readInboxLockOwner = (candidate) => {
      const owner = readOwner(candidate);
      if (!released && candidate === lockDir && owner === null) {
        released = true;
        fs.rmdirSync(lockDir);
      }
      return owner;
    };

    store.appendNdjson("inbox", { message_id: "om_after_release_race", chat_id: "oc_lock" });

    assert.equal(released, true, "the lock owner must release between owner read and directory inspection");
    assert.deepEqual(store.readNdjson("inbox").map((row) => row.message_id), ["om_after_release_race"]);
    assert.equal(fs.existsSync(lockDir), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("Inbox contender retries when the lock directory disappears after guarded reclaim inspection", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-guarded-reclaim-race-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_stateGuardedReclaimRaceA1");
    store.writeJson("status", { prepared: true });
    const lockDir = `${store.paths.inbox}.lock`;
    const ownerFile = path.join(lockDir, "owner.json");
    fs.mkdirSync(lockDir, { mode: 0o700 });
    fs.writeFileSync(ownerFile, `${JSON.stringify({
      version: 1, pid: 2_147_483_647, processStartToken: "dead-process",
      nonce: "00000000-0000-4000-8000-000000000003",
    })}\n`, { mode: 0o600 });
    const inspectState = store.inboxLockState.bind(store);
    let stateChecks = 0;
    let released = false;
    store.inboxLockState = (candidate) => {
      const state = inspectState(candidate);
      if (candidate === lockDir && state === "reclaimable" && ++stateChecks === 2) {
        fs.unlinkSync(ownerFile);
        fs.rmdirSync(lockDir);
        released = true;
      }
      return state;
    };

    store.appendNdjson("inbox", { message_id: "om_after_guarded_reclaim_race", chat_id: "oc_lock" });

    assert.equal(released, true, "the owner must release after guarded state inspection and before directory read");
    assert.deepEqual(store.readNdjson("inbox").map((row) => row.message_id), ["om_after_guarded_reclaim_race"]);
    assert.equal(fs.existsSync(lockDir), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

const sandboxedInspect = () => ({ ok: false, reason: "ps denied by sandbox" });

test("an Agent that cannot run ps still takes the Inbox lock, recording no start token", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-sandbox-lock-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_stateSandboxLockA1", { inspectProcess: sandboxedInspect });
    store.writeJson("status", { prepared: true });
    let owner = null;
    store.withInboxTransaction(() => {
      owner = JSON.parse(fs.readFileSync(path.join(`${store.paths.inbox}.lock`, "owner.json"), "utf8"));
    });
    assert.deepEqual(Object.keys(owner).sort(), ["nonce", "pid", "version"]);
    assert.equal(owner.pid, process.pid);
    store.appendNdjson("inbox", { message_id: "om_sandbox", chat_id: "oc_lock" });
    assert.deepEqual(store.readNdjson("inbox").map((row) => row.message_id), ["om_sandbox"]);
    assert.equal(fs.existsSync(`${store.paths.inbox}.lock`), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("a paused live owner without a start token keeps the Inbox lock, so its write-back cannot drop a later append", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-paused-owner-"));
  const agentId = "cli_statePausedOwnerA1";
  const ready = path.join(root, "owner-paused");
  const resume = path.join(root, "owner-resume");
  const script = path.join(root, "paused-owner.mjs");
  fs.writeFileSync(script, `
    import fs from "node:fs";
    const { createAgentStateStore } = await import(${JSON.stringify(moduleUrl)});
    const store = createAgentStateStore(${JSON.stringify(root)}, ${JSON.stringify(agentId)}, {
      inspectProcess: () => ({ ok: false, reason: "ps denied by sandbox" }),
    });
    const result = store.pollInbox({ afterRead() {
      fs.writeFileSync(${JSON.stringify(ready)}, "");
      while (!fs.existsSync(${JSON.stringify(resume)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    } });
    process.stdout.write(JSON.stringify(result.envelopes.map((row) => row.message_id)));
  `);
  let child = null;
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, agentId);
    store.writeJson("status", { prepared: true });
    store.appendNdjson("inbox", { message_id: "om_before_pause", chat_id: "oc_lock" });
    child = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "inherit"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(ready)) {
      assert.ok(Date.now() < deadline, "the owner never paused inside its Inbox poll");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    // The owner has held the lock far longer than any Inbox operation takes, and is still alive.
    const lockDir = `${store.paths.inbox}.lock`;
    const old = new Date(Date.now() - 10 * 60_000);
    fs.utimesSync(lockDir, old, old);
    assert.throws(() => store.appendNdjson("inbox", { message_id: "om_during_pause", chat_id: "oc_lock" }), /锁等待超时/);
    assert.equal(fs.existsSync(lockDir), true, "a live owner whose identity cannot be confirmed must keep its lock");

    fs.writeFileSync(resume, "");
    const [code] = await once(child, "exit");
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(stdout), ["om_before_pause"]);
    store.appendNdjson("inbox", { message_id: "om_after_resume", chat_id: "oc_lock" });
    assert.deepEqual(store.readNdjson("inbox").map((row) => row.message_id), ["om_after_resume"]);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("EPERM inspection of a live Inbox owner fails closed without reclaim", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-eperm-lock-"));
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], { stdio: "ignore" });
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const processState = await import(processStateUrl);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const childIdentity = processState.inspectProcess(child.pid);
    assert.equal(childIdentity.ok, true, childIdentity.reason);
    const store = createAgentStateStore(root, "cli_stateEpermLockA1", {
      inspectProcess(pid) {
        if (pid === child.pid) return { ok: false, reason: "kill(0) EPERM" };
        return processState.inspectProcess(pid);
      },
    });
    store.writeJson("status", { prepared: true });
    const lockDir = `${store.paths.inbox}.lock`;
    fs.mkdirSync(lockDir, { mode: 0o700 });
    fs.writeFileSync(path.join(lockDir, "owner.json"), `${JSON.stringify({
      version: 1, pid: child.pid, processStartToken: childIdentity.startToken,
      nonce: "00000000-0000-4000-8000-000000000001",
    })}\n`, { mode: 0o600 });
    assert.throws(() => store.appendNdjson("inbox", { message_id: "om_eperm" }), /锁等待超时/);
    assert.equal(fs.existsSync(lockDir), true, "unknown live owner must not be reclaimed");
    assert.doesNotThrow(() => process.kill(child.pid, 0));
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an active Inbox reclaimer is exclusive and its crash orphan is recoverable", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-reclaim-owner-"));
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], { stdio: "ignore" });
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const processState = await import(processStateUrl);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const childIdentity = processState.inspectProcess(child.pid);
    assert.equal(childIdentity.ok, true, childIdentity.reason);
    const store = createAgentStateStore(root, "cli_stateReclaimOwnerA1");
    store.writeJson("status", { prepared: true });
    const lockDir = `${store.paths.inbox}.lock`;
    const reclaimFile = `${lockDir}.reclaim`;
    fs.mkdirSync(lockDir, { mode: 0o700 });
    fs.writeFileSync(path.join(lockDir, "owner.json"), `${JSON.stringify({
      version: 1, pid: 2_147_483_647, processStartToken: "dead-target", nonce: "00000000-0000-4000-8000-000000000002",
    })}\n`, { mode: 0o600 });
    fs.writeFileSync(reclaimFile, `${JSON.stringify({
      pid: child.pid, processStartToken: childIdentity.startToken, commandToken: "setInterval",
      nonce: "active-reclaimer", startedAt: new Date().toISOString(),
    })}\n`, { mode: 0o600 });
    assert.throws(() => store.appendNdjson("inbox", { message_id: "om_double_reclaim" }), /锁等待超时/);
    assert.equal(fs.existsSync(lockDir), true);
    assert.equal(fs.existsSync(reclaimFile), true, "a second contender must not delete the active reclaimer");

    child.kill("SIGKILL");
    await once(child, "exit");
    store.appendNdjson("inbox", { message_id: "om_after_reclaimer_crash", chat_id: "oc_reclaim" });
    assert.deepEqual(store.readNdjson("inbox").map((row) => row.message_id), ["om_after_reclaimer_crash"]);
    assert.equal(fs.existsSync(lockDir), false);
    assert.equal(fs.existsSync(reclaimFile), false, "dead reclaimer poison must be removed");
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an empty repeat poll names the messages this turn already polled without replaying their bodies", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-turn-polled-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_stateTurnPolledA1");
    const target = "chat:oc_turn_polled";
    store.appendNdjson("inbox", { message_id: "om_polled_1", target, content: "question", wake: true });
    const first = store.pollInbox({ target, limit: 1 });
    assert.deepEqual(first.envelopes.map((row) => row.message_id), ["om_polled_1"]);
    assert.equal(first.polledThisTurn, undefined);

    const again = store.pollInbox({ target, limit: 1 });
    assert.deepEqual(again.envelopes, [], "a poll never replays a direct-acked body");
    assert.deepEqual(again.polledThisTurn, ["om_polled_1"]);
    assert.equal(store.pollInbox({ target: "chat:oc_other_polled", limit: 1 }).polledThisTurn, undefined,
      "another target's scope does not see these ids");

    store.appendNdjson("inbox", { message_id: "om_polled_2", target, content: "follow-up", wake: true });
    assert.deepEqual(store.pollInbox({ target, limit: 1 }).envelopes.map((row) => row.message_id), ["om_polled_2"]);
    assert.deepEqual(store.pollInbox({ target }).polledThisTurn, ["om_polled_1", "om_polled_2"]);

    store.clearCurrentInboxSource();
    assert.equal(store.pollInbox({ target, limit: 1 }).polledThisTurn, undefined, "the list ends at the Runtime turn boundary");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("polled reminder envelopes are not listed", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-state-turn-polled-reminder-"));
  try {
    const { createAgentStateStore } = await import(moduleUrl);
    const store = createAgentStateStore(root, "cli_stateTurnPolledA2");
    store.appendNdjson("inbox", { kind: "reminder", message_id: "rem_polled_1", reminderId: "reminder-polled",
      target: "runtime:reminder", deliveryTarget: "chat:oc_polled_reminder", content: "reminder" });
    store.pollInbox({ target: "runtime:reminder", limit: 1 });
    assert.equal(store.pollInbox({ target: "runtime:reminder", limit: 1 }).polledThisTurn, undefined);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
