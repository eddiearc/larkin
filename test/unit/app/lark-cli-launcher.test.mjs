import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "bun:test";
import { gradeProtectedRecallTrace, loadProtectedMessageRecallEval } from "../../support/protected-message-recall-grader.mjs";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const launcher = await import(pathToFileURL(path.join(ROOT, "dist/app/lark-cli.mjs")).href);
const stateModule = await import(pathToFileURL(path.join(ROOT, "dist/agent/agent-state-store.mjs")).href);
const recallEval = loadProtectedMessageRecallEval(path.join(ROOT, "evals/protected-message-recall/scenarios.json"));
const recallScenario = (id) => recallEval.scenarios.find((scenario) => scenario.id === id);

function fixture(history = { ok: true, identity: "bot", data: { messages: [] } }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-native-lark-cli-"));
  const agentId = "cli_nativeLarkA1";
  fs.writeFileSync(path.join(root, "config.json"), `${JSON.stringify({
    version: 4, serverId: "server-native-lark", mentionPolicy: "require", activeAgent: agentId,
    agents: { [agentId]: { runtime: "codex", model: "default" } },
  })}\n`, { mode: 0o600 });
  const store = stateModule.createAgentStateStore(root, agentId);
  const output = { stdout: "", stderr: "" };
  const calls = [];
  const historyHolder = { value: history };
  const membersHolder = { value: {
    ok: true,
    identity: "bot",
    data: { users: [{ member_id: "ou_10937ddc38cfd9fd239591c634fed234" }], truncations: [] },
  } };
  let writeResult = { status: 7, signal: null, output: [], pid: 1,
    stdout: "native-out\n", stderr: "native-err\n", error: undefined };
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    const isHistory = ["+chat-messages-list", "+threads-messages-list", "+messages-mget"].includes(args[2])
      || (args[1] === "api" && args[2] === "GET" && args[3] === "/open-apis/im/v1/messages");
    if (isHistory) {
      return { status: 0, signal: null, output: [], pid: 1, stdout: JSON.stringify(historyHolder.value), stderr: "", error: undefined };
    }
    if (args[2] === "+chat-members-list") {
      return { status: 0, signal: null, output: [], pid: 1, stdout: JSON.stringify(membersHolder.value), stderr: "", error: undefined };
    }
    return writeResult;
  };
  const run = (argv) => {
    output.stdout = "";
    output.stderr = "";
    const code = launcher.runLarkCli(argv, { LARKIN_CONFIG_DIR: root, LARKIN_AGENT_ID: agentId }, {
      io: { stdout(text) { output.stdout += text; }, stderr(text) { output.stderr += text; } },
      spawn, nativeCommand: { command: process.execPath, argsPrefix: ["/fixed/@larksuite/cli/scripts/run.js"], version: "1.0.80" }, stateStore: store,
    });
    return { code, ...output };
  };
  return {
    root, store, calls, run,
    setWriteResult(value) { writeResult = value; },
    setHistory(value) { historyHolder.value = value; },
    setMembers(value) { membersHolder.value = value; },
  };
}

test("launcher classifies protected writes, removed drafts, bypasses, and observational help", () => {
  assert.equal(launcher.classifyLarkCliCommand(["im", "+messages-send", "--chat-id", "oc_x", "--text", "hi"]).kind, "guarded");
  assert.equal(launcher.classifyLarkCliCommand(["im", "+messages-reply", "--message-id", "om_x", "--text", "hi"]).kind, "guarded");
  assert.deepEqual(launcher.classifyLarkCliCommand(["im", "messages", "delete", "--message-id", "om_x", "--yes", "--json"]),
    { kind: "guarded", operation: "recall" });
  assert.equal(launcher.classifyLarkCliCommand(["larkin-draft", "list"]).kind, "denied");
  assert.equal(launcher.classifyLarkCliCommand(["im", "messages", "create", "--data", "{}"]).kind, "denied");
  assert.equal(launcher.classifyLarkCliCommand(["api", "POST", "/open-apis/im/v1/messages"]).kind, "denied");
  assert.equal(launcher.classifyLarkCliCommand(["auth", "--help"]).kind, "passthrough");
  assert.equal(launcher.classifyLarkCliCommand(["docs", "+fetch", "--text", "api"]).kind, "passthrough");
  assert.equal(launcher.classifyLarkCliCommand(["comment", "reply", "--message-id", "doc_comment_x", "--text", "answer"]).kind, "comment-reply");
  assert.equal(launcher.classifyLarkCliCommand(["comment", "delete"]).kind, "denied");
  assert.equal(launcher.classifyLarkCliCommand([
    "im", "+messages-send", "--chat-id", "oc_x", "--thread-id", "omt_x", "--text", "hi",
  ]).kind, "denied", "+messages-send has no native --thread-id support");
  assert.equal(launcher.classifyLarkCliCommand([
    "im", "+messages-reply", "--message-id", "om_x", "--reply-in-thread", "--text", "hi",
  ]).kind, "guarded");
  assert.equal(launcher.classifyLarkCliCommand([
    "im", "+messages-send", "--thread-id", "omt_x", "--help",
  ]).kind, "passthrough", "native help remains observational even for unsupported write flags");
});

test("document comment reply uses body-hash delivery identity for same-locator follow-ups", () => {
  const f = fixture();
  try {
    const messageId = `doc_comment_${"a".repeat(32)}`;
    const target = "document-comment:docx:doc_tokenA1:comment_A1:in-thread";
    f.store.appendInboxOnce({ message_id: messageId, target, kind: "document_comment", content: "question" });
    f.store.pollInbox({ target, limit: 1 });
    f.setWriteResult({ status: 0, signal: null, output: [], pid: 1,
      stdout: JSON.stringify({ ok: true, identity: "bot", data: {} }) + "\n", stderr: "", error: undefined });
    const sent = f.run(["comment", "reply", "--message-id", messageId, "--text", "answer", "--json"]);
    assert.equal(sent.code, 0, sent.stderr);
    assert.equal(f.calls.length, 1);
    const native = f.calls[0].args.slice(1);
    assert.deepEqual(native.slice(0, 7), [
      "drive", "file.comment.replys", "create",
      "--file-token", "doc_tokenA1",
      "--comment-id", "comment_A1",
    ]);
    assert.equal(native[native.indexOf("--file-type") + 1], "docx");
    assert.equal(native[native.indexOf("--as") + 1], "bot");
    assert.deepEqual(JSON.parse(native[native.indexOf("--data") + 1]), {
      content: { elements: [{ type: "text_run", text_run: { text: "answer" } }] },
    });
    const duplicate = f.run(["comment", "reply", "--message-id", messageId, "--text", "answer", "--json"]);
    assert.equal(duplicate.code, 0);
    assert.match(duplicate.stdout, /"duplicate":true/);
    assert.equal(f.calls.length, 1, "committed reply must not reach the provider twice");
    const changed = f.run(["comment", "reply", "--message-id", messageId, "--text", "changed", "--json"]);
    assert.equal(changed.code, 0, changed.stderr);
    assert.equal(f.calls.length, 2, "a different body appends a follow-up on the same locator");
    assert.equal(f.calls[1].args.includes("--idempotency-key"), false);
    const ledger = f.store.readJson("freshnessState", {}).document_comment_replies;
    assert.equal(Object.keys(ledger).length, 2);
    assert.ok(Object.keys(ledger).every((key) => key.startsWith(`${messageId}::`)));
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("document comment freshness is an advisory notice and never blocks the provider", () => {
  const f = fixture();
  try {
    const messageId = `doc_comment_${"c".repeat(32)}`;
    const target = "document-comment:docx:doc_tokenN1:comment_N1:in-thread";
    f.store.appendInboxOnce({ message_id: messageId, target, kind: "document_comment", content: "older" });
    f.store.appendInboxOnce({ message_id: `doc_comment_${"d".repeat(32)}`, target, kind: "document_comment", content: "newer" });
    f.store.pollInbox({ target, limit: 1 });
    f.setWriteResult({ status: 0, signal: null, output: [], pid: 1, stdout: "{}\n", stderr: "", error: undefined });
    const result = f.run(["comment", "reply", "--message-id", messageId, "--text", "answer"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /"larkin_notice":"freshness"/);
    assert.equal(f.calls.length, 1);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("document comment freshness notice is emitted only after a successful provider write", () => {
  const f = fixture();
  try {
    const messageId = `doc_comment_${"a".repeat(32)}`;
    const target = "document-comment:docx:doc_tokenN2:comment_N2:in-thread";
    f.store.appendInboxOnce({ message_id: messageId, target, kind: "document_comment", content: "older" });
    f.store.appendInboxOnce({ message_id: `doc_comment_${"b".repeat(32)}`, target, kind: "document_comment", content: "newer" });
    f.store.pollInbox({ target, limit: 1 });
    f.setWriteResult({ status: 7, signal: null, output: [], pid: 1, stdout: "", stderr: "provider rejected\n", error: undefined });
    const result = f.run(["comment", "reply", "--message-id", messageId, "--text", "answer"]);
    assert.notEqual(result.code, 0);
    assert.doesNotMatch(result.stderr, /"larkin_notice":"freshness"/);
    assert.equal(f.calls.length, 1);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("whole-document Inbox locators route same-locator follow-ups through create_v2", () => {
  const f = fixture();
  try {
    const messageId = `doc_comment_${"b".repeat(32)}`;
    const target = "document-comment:sheet:sheet_tokenA1:comment_B1:top-level";
    f.store.appendInboxOnce({ message_id: messageId, target, kind: "document_comment", content: "question" });
    f.store.pollInbox({ target, limit: 1 });
    f.setWriteResult({ status: 0, signal: null, output: [], pid: 1, stdout: "{}\n", stderr: "", error: undefined });
    assert.equal(f.run(["comment", "reply", "--message-id", messageId, "--text", "answer"]).code, 0);
    const native = f.calls[0].args.slice(1);
    assert.deepEqual(native.slice(0, 5), [
      "drive", "file.comments", "create_v2", "--file-token", "sheet_tokenA1",
    ]);
    assert.deepEqual(JSON.parse(native[native.indexOf("--data") + 1]), {
      file_type: "sheet",
      reply_elements: [{ type: "text", text: "answer" }],
    });
    assert.equal(native[native.indexOf("--as") + 1], "bot");
    const followUp = f.run(["comment", "reply", "--message-id", messageId, "--text", "follow-up"]);
    assert.equal(followUp.code, 0, followUp.stderr);
    assert.equal(f.calls.length, 2);
    const followUpNative = f.calls[1].args.slice(1);
    assert.deepEqual(JSON.parse(followUpNative[followUpNative.indexOf("--data") + 1]), {
      file_type: "sheet",
      reply_elements: [{ type: "text", text: "follow-up" }],
    });
    assert.equal(followUpNative.includes("--idempotency-key"), false);
    assert.equal(f.run(["comment", "reply", "--message-id", `doc_comment_${"c".repeat(32)}`, "--text", "answer"]).code, 2);
    assert.equal(f.calls.length, 2);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("document comment reply retains ambiguous native outcomes as sending and retries only definitive provider rejection", () => {
  const ambiguous = [
    { status: null, signal: "SIGKILL", output: [], pid: 1, stdout: "", stderr: "", error: undefined },
    { status: null, signal: null, output: [], pid: 1, stdout: "", stderr: "", error: Object.assign(new Error("spawn failed"), { code: "EIO" }) },
    { status: null, signal: null, output: [], pid: 1, stdout: "", stderr: "", error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) },
    { status: 7, signal: null, output: [], pid: 1, stdout: "", stderr: "unknown local failure", error: undefined },
  ];
  for (const [index, result] of ambiguous.entries()) {
    const f = fixture();
    try {
      const messageId = `doc_comment_${String(index + 1).repeat(32)}`;
      const target = `document-comment:docx:doc_token${index}:comment_${index}:in-thread`;
      f.store.appendInboxOnce({ message_id: messageId, target, kind: "document_comment", content: "question" });
      f.store.pollInbox({ target, limit: 1 });
      f.setWriteResult(result);
      assert.notEqual(f.run(["comment", "reply", "--message-id", messageId, "--text", "answer"]).code, 0);
      const ledger = f.store.readJson("freshnessState", {}).document_comment_replies;
      assert.equal(Object.values(ledger)[0].status, "sending");
      assert.ok(Object.keys(ledger)[0].startsWith(`${messageId}::`));
      const retry = f.run(["comment", "reply", "--message-id", messageId, "--text", "answer"]);
      assert.equal(retry.code, 2);
      assert.match(retry.stderr, /结果不明确/);
      assert.equal(f.calls.length, 1, "ambiguous outcome must never resend same body");
      const changed = f.run(["comment", "reply", "--message-id", messageId, "--text", "changed"]);
      assert.equal(changed.code, 2);
      assert.match(changed.stderr, /请勿改写正文重试/);
      assert.match(changed.stderr, /检查原评论线程/);
      assert.equal(f.calls.length, 1, "an unresolved body blocks changed-body retries before the provider");
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }

  const rejected = fixture();
  try {
    const messageId = `doc_comment_${"e".repeat(32)}`;
    const target = "document-comment:docx:doc_tokenE:comment_E:in-thread";
    rejected.store.appendInboxOnce({ message_id: messageId, target, kind: "document_comment", content: "question" });
    rejected.store.pollInbox({ target, limit: 1 });
    rejected.setWriteResult({ status: 7, signal: null, output: [], pid: 1, stdout: "", stderr: JSON.stringify({
      ok: false, error: { code: 1069302, message: "provider rejected" },
    }), error: undefined });
    assert.equal(rejected.run(["comment", "reply", "--message-id", messageId, "--text", "answer"]).code, 7);
    const rejectedLedger = rejected.store.readJson("freshnessState", {}).document_comment_replies;
    assert.equal(Object.values(rejectedLedger)[0].status, "failed");
    assert.equal(rejected.run(["comment", "reply", "--message-id", messageId, "--text", "answer"]).code, 7);
    assert.equal(rejected.calls.length, 2, "definitive provider rejection may be retried");
    assert.equal(rejected.run(["comment", "reply", "--message-id", messageId, "--text", "changed"]).code, 7);
    assert.equal(rejected.calls.length, 3, "a changed body is allowed once all prior identities are terminal");
  } finally { fs.rmSync(rejected.root, { recursive: true, force: true }); }
});

test("comment reply rejects synthetic idempotency keys without invoking the provider", () => {
  const f = fixture();
  try {
    const messageId = `doc_comment_${"f".repeat(32)}`;
    const target = "document-comment:docx:doc_tokenF:comment_F:in-thread";
    f.store.appendInboxOnce({ message_id: messageId, target, kind: "document_comment", content: "question" });
    f.store.pollInbox({ target, limit: 1 });
    const result = f.run(["comment", "reply", "--message-id", messageId, "--text", "answer", "--idempotency-key", "legacy-key"]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /不支持参数 --idempotency-key/);
    assert.equal(f.calls.length, 0);
    assert.equal(f.store.readJson("freshnessState", {}).document_comment_replies, undefined);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("legacy bare message-id ledger entries migrate by same digest and allow follow-ups", () => {
  const f = fixture();
  try {
    const messageId = `doc_comment_${"7".repeat(32)}`;
    const target = "document-comment:docx:doc_tokenG:comment_G:in-thread";
    const text = "legacy answer";
    f.store.appendInboxOnce({ message_id: messageId, target, kind: "document_comment", content: "question" });
    f.store.pollInbox({ target, limit: 1 });
    f.store.writeJson("freshnessState", { version: 1, cursors: {}, document_comment_replies: {
      [messageId]: { digest: createHash("sha256").update(text).digest("hex"), status: "sent", updated_at: new Date().toISOString() },
    }});
    const duplicate = f.run(["comment", "reply", "--message-id", messageId, "--text", text]);
    assert.equal(duplicate.code, 0, duplicate.stderr);
    assert.match(duplicate.stdout, /"duplicate":true/);
    assert.equal(f.calls.length, 0);
    f.setWriteResult({ status: 0, signal: null, output: [], pid: 1, stdout: "{}\n", stderr: "", error: undefined });
    const followUp = f.run(["comment", "reply", "--message-id", messageId, "--text", "new answer"]);
    assert.equal(followUp.code, 0, followUp.stderr);
    assert.equal(f.calls.length, 1);
    const ledger = f.store.readJson("freshnessState", {}).document_comment_replies;
    assert.equal(ledger[messageId].status, "sent");
    assert.equal(Object.keys(ledger).length, 2);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("guarded writes preserve provider bytes before an advisory freshness observation", () => {
  const f = fixture();
  try {
    const result = f.run(["im", "+messages-send", "--chat-id", "oc_exact", "--text", "current"]);
    assert.deepEqual({ code: result.code, stdout: result.stdout, stderr: result.stderr }, {
      code: 7, stdout: "native-out\n", stderr: "native-err\n",
    });
    assert.deepEqual(f.calls.map((call) => call.args[2]), ["+messages-send"]);
    assert.equal(f.calls[0].args.includes("--idempotency-key"), true);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("only send and reply get --idempotency-key; card patch, recall, and urgent-app get --as bot alone", () => {
  const succeeded = (data = {}) => ({ status: 0, signal: null, output: [], pid: 1,
    stdout: `${JSON.stringify({ ok: true, identity: "bot", data })}\n`, stderr: "", error: undefined });
  const seedInbox = (store, messageId, chatId) => {
    store.appendNdjson("inbox", { message_id: messageId, chat_id: chatId, content: "seed" });
    store.pollInbox({ target: `chat:${chatId}`, limit: 1 });
  };
  const patchData = JSON.stringify({ content: JSON.stringify({ schema: "2.0", body: { elements: [] } }) });
  const cases = [
    { operation: "send", inject: true, argv: ["im", "+messages-send", "--chat-id", "oc_key_send", "--text", "hi"],
      write: (args) => args[2] === "+messages-send", result: succeeded({ message_id: "om_key_sent" }) },
    { operation: "reply", inject: true, argv: ["im", "+messages-reply", "--message-id", "om_key_reply", "--text", "hi"],
      setup: (f) => seedInbox(f.store, "om_key_reply", "oc_key_reply"),
      write: (args) => args[2] === "+messages-reply", result: succeeded({ message_id: "om_key_replied" }) },
    { operation: "card", inject: false, argv: ["im", "messages", "patch", "--message-id", "om_key_card", "--data", patchData],
      setup: (f) => f.store.bindInboxDeliveryAnchor("om_key_card", "chat:oc_key_card", { owned: true }),
      write: (args) => args[2] === "messages" && args[3] === "patch", result: succeeded() },
    { operation: "recall", inject: false, argv: recallArgv(), history: { ok: true, identity: "bot", data: { messages: [ownRecallMessage()] } },
      setup: (f) => seedRecallCursor(f.store),
      write: (args) => args[2] === "messages" && args[3] === "delete", result: succeeded() },
    { operation: "urgent-app", inject: false, argv: urgentArgv(), history: { ok: true, identity: "bot", data: { messages: [ownBotMessage()] } },
      setup: (f) => seedUrgentCursor(f.store),
      write: (args) => args[2] === "messages" && args[3] === "urgent_app", result: succeeded({ invalid_user_id_list: [] }) },
  ];
  for (const testCase of cases) {
    const f = fixture(testCase.history);
    try {
      assert.deepEqual(launcher.classifyLarkCliCommand(testCase.argv), { kind: "guarded", operation: testCase.operation });
      testCase.setup?.(f);
      f.setWriteResult(testCase.result);
      const result = f.run(testCase.argv);
      assert.equal(result.code, 0, `${testCase.operation}: ${result.stderr}`);
      const write = f.calls.find((call) => testCase.write(call.args));
      assert.ok(write, `${testCase.operation}: native write must run`);
      assert.equal(write.args.includes("--idempotency-key"), testCase.inject, `${testCase.operation}: --idempotency-key injection`);
      assert.equal(write.args[write.args.indexOf("--as") + 1], "bot", `${testCase.operation}: --as bot`);
      if (testCase.operation === "card") {
        assert.deepEqual(write.args.slice(1), ["im", "messages", "patch", "--message-id", "om_key_card", "--data", patchData, "--as", "bot"]);
      }
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

test("a card this Bot sent is patchable locally or via Feishu ownership lookup; unknown, other-Bot, and human messages are refused", () => {
  const sent = (messageId, chatId) => ({ status: 0, signal: null, output: [], pid: 1, error: undefined, stderr: "",
    stdout: `${JSON.stringify({ ok: true, identity: "bot", data: { message_id: messageId, chat_id: chatId } })}\n` });
  const patched = { status: 0, signal: null, output: [], pid: 1, error: undefined, stderr: "",
    stdout: `${JSON.stringify({ ok: true, identity: "bot", data: {} })}\n` };
  const card = JSON.stringify({ schema: "2.0", body: { elements: [] } });
  const patchArgv = (messageId, sub = "patch") => ["im", "messages", sub, "--message-id", messageId, "--data", JSON.stringify({ content: card })];
  const cardWrites = (f) => f.calls.filter((call) => call.args[2] === "messages" && (call.args[3] === "patch" || call.args[3] === "update"));
  const mgetCalls = (f) => f.calls.filter((call) => call.args[2] === "+messages-mget");
  const probes = (f) => f.calls.filter((call) => call.args[2] === "GET").length;
  const own = fixture();
  const other = fixture();
  try {
    // (a1) Cards sent/replied by this Bot are pinned as owned and patched without an extra +messages-mget.
    own.setWriteResult(sent("om_own_card", "oc_own_room"));
    const send = own.run(["im", "+messages-send", "--chat-id", "oc_own_room", "--msg-type", "interactive", "--content", card]);
    assert.equal(send.code, 0, send.stderr);
    own.setWriteResult(patched);
    const probesBefore = probes(own);
    const patchOwn = own.run(patchArgv("om_own_card"));
    assert.equal(patchOwn.code, 0, patchOwn.stderr);
    assert.equal(cardWrites(own).length, 1, "the Bot's own sent card is patchable");
    assert.equal(mgetCalls(own).length, 0, "a locally owned sent card needs no extra +messages-mget");
    assert.equal(probes(own), probesBefore + 1, "a locally owned card keeps its after-write freshness probe");

    own.store.appendNdjson("inbox", { message_id: "om_user_question", chat_id: "oc_own_room", content: "question" });
    own.store.pollInbox({ target: "chat:oc_own_room", limit: 1 });
    own.setWriteResult(sent("om_own_reply_card", "oc_own_room"));
    const reply = own.run(["im", "+messages-reply", "--message-id", "om_user_question", "--msg-type", "interactive", "--content", card]);
    assert.equal(reply.code, 0, reply.stderr);
    own.setWriteResult(patched);
    assert.equal(own.run(patchArgv("om_own_reply_card")).code, 0, "the Bot's own reply card is patchable");
    assert.equal(cardWrites(own).length, 2);

    // (a2) A card this Bot owns outside local anchors (e.g. before restart / evicted) is verified via +messages-mget.
    own.setHistory({
      ok: true, identity: "bot", data: {
        messages: [{ message_id: "om_own_preexisting", chat_id: "oc_own_room", thread_id: "omt_card_thread",
          sender: { sender_type: "app", id: "cli_nativeLarkA1" } }],
      },
    });
    const mgetBeforePreexisting = mgetCalls(own).length;
    const patchPreexisting = own.run(patchArgv("om_own_preexisting"));
    assert.equal(patchPreexisting.code, 0, patchPreexisting.stderr);
    assert.equal(mgetCalls(own).length, mgetBeforePreexisting + 1, "unanchored own card verifies ownership via +messages-mget");
    assert.equal(cardWrites(own).length, 3);
    assert.equal(own.store.resolveOwnedMessageTarget("om_own_preexisting"), "thread:oc_own_room:omt_card_thread");
    const patchPreexistingAgain = own.run(patchArgv("om_own_preexisting"));
    assert.equal(patchPreexistingAgain.code, 0, patchPreexistingAgain.stderr);
    assert.equal(mgetCalls(own).length, mgetBeforePreexisting + 1, "subsequent patch reuses the cached owned anchor");
    assert.equal(cardWrites(own).length, 4);

    // (b1) An unknown card (empty +messages-mget) or failed send is refused locally before patch runs.
    own.setWriteResult({ status: 1, signal: null, output: [], pid: 1, error: undefined, stdout: "", stderr: "provider failed\n" });
    own.run(["im", "+messages-send", "--chat-id", "oc_own_room", "--text", "lost"]);
    own.setHistory({ ok: true, identity: "bot", data: { messages: [] } });
    own.setWriteResult(patched);
    const unseen = own.run(patchArgv("om_never_seen"));
    assert.equal(unseen.code, 2, "an unknown card fails closed when ownership cannot be confirmed");
    assert.match(unseen.stderr, /禁止旁路 card patch ownership/);
    assert.equal(cardWrites(own).length, 4, "im messages patch never runs for an unknown message");

    // (b2) A human's message in this Bot's own Inbox is refused for card patch.
    own.setHistory({
      ok: true, identity: "bot", data: {
        messages: [{ message_id: "om_user_question", chat_id: "oc_own_room",
          sender: { sender_type: "user", id: "ou_human_sender" } }],
      },
    });
    const patchHuman = own.run(patchArgv("om_user_question"));
    assert.equal(patchHuman.code, 2, "an inbound human message cannot be patched");
    assert.match(patchHuman.stderr, /只能修改当前 Runtime Bot 自己发出的消息/);
    assert.equal(cardWrites(own).length, 4, "im messages patch never runs for a human message");

    // (b3) Another Bot's card is refused both when unknown and when present in this Bot's Inbox (shared group), for both patch and update.
    other.store.appendNdjson("inbox", { message_id: "om_own_card", chat_id: "oc_own_room", content: "card from another bot" });
    other.store.pollInbox({ target: "chat:oc_own_room", limit: 1 });
    other.setHistory({
      ok: true, identity: "bot", data: {
        messages: [{ message_id: "om_own_card", chat_id: "oc_own_room",
          sender: { sender_type: "app", id: "cli_otherAgentB2" } }],
      },
    });
    other.setWriteResult(patched);
    for (const sub of ["patch", "update"]) {
      const foreign = other.run(patchArgv("om_own_card", sub));
      assert.equal(foreign.code, 2, `another Agent's card is refused on im messages ${sub}`);
      assert.match(foreign.stderr, /只能修改当前 Runtime Bot 自己发出的消息/);
    }
    assert.equal(cardWrites(other).length, 0, "cross-Agent card patch/update never reaches Feishu");

    // (b4) Unverifiable non-bot +messages-mget response fails closed.
    other.setHistory({
      ok: true, identity: "user", data: {
        messages: [{ message_id: "om_bad_identity", chat_id: "oc_own_room",
          sender: { sender_type: "app", id: "cli_nativeLarkA1" } }],
      },
    });
    const badIdentity = other.run(patchArgv("om_bad_identity"));
    assert.equal(badIdentity.code, 2, "non-bot mget identity fails closed");
    assert.match(badIdentity.stderr, /did not confirm Bot identity/);
    assert.equal(cardWrites(other).length, 0);
  } finally {
    fs.rmSync(own.root, { recursive: true, force: true });
    fs.rmSync(other.root, { recursive: true, force: true });
  }
});

test("a reply to a real om_ message outside the Inbox goes straight to Feishu without a lookup, anchor, or freshness probe", () => {
  const f = fixture();
  try {
    f.setWriteResult({ status: 0, signal: null, output: [], pid: 1, error: undefined, stderr: "",
      stdout: `${JSON.stringify({ ok: true, identity: "bot", data: { message_id: "om_ticket_reply", chat_id: "oc_ticket_room" } })}\n` });
    const argv = ["im", "+messages-reply", "--message-id", "om_old_ticket", "--reply-in-thread", "--text", "工单已建"];
    const result = f.run(argv);
    assert.equal(result.code, 0, result.stderr);
    const trace = nativeTrace(f.calls);
    assert.deepEqual(trace.map((args) => args[1]), ["+messages-reply"], "only the official reply runs: no mget, membership, or history probe");
    const write = trace[0];
    assert.deepEqual(write.slice(0, 7), argv, "the official command is passed through unchanged");
    assert.equal(write[write.indexOf("--as") + 1], "bot");
    assert.ok(write.includes("--idempotency-key"), "the reply keeps its provider idempotency key");
    assert.equal(result.stderr, "", "no freshness notice without a known target");
    assert.equal(f.store.resolveInboxMessageTarget("om_ticket_reply"), null, "no anchor is guessed for an unknown target");

    const again = f.run(argv);
    assert.equal(again.code, 0, again.stderr);
    const replies = nativeTrace(f.calls).filter((args) => args[1] === "+messages-reply");
    assert.equal(replies.length, 2);
    const key = (args) => args[args.indexOf("--idempotency-key") + 1];
    assert.equal(key(replies[0]), key(replies[1]), "a retried reply reuses the same idempotency key");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("Feishu's refusal of an out-of-Inbox reply is passed back unchanged", () => {
  const refusal = (code, message) => `${JSON.stringify({ ok: false, identity: "bot", error: { type: "api", code, message } })}\n`;
  const cases = [
    { name: "reply in a chat the bot is not in", write: "+messages-reply",
      argv: ["im", "+messages-reply", "--message-id", "om_foreign", "--reply-in-thread", "--text", "hi"],
      stderr: refusal(230002, "Bot/User can NOT be out of the chat.") },
    { name: "reply to a message that does not exist", write: "+messages-reply",
      argv: ["im", "+messages-reply", "--message-id", "om_made_up", "--text", "hi"],
      stderr: refusal(230001, "invalid message_id") },
  ];
  for (const testCase of cases) {
    const f = fixture();
    try {
      f.setWriteResult({ status: 1, signal: null, output: [], pid: 1, error: undefined, stdout: "", stderr: testCase.stderr });
      const result = f.run(testCase.argv);
      assert.equal(result.code, 1, testCase.name);
      assert.equal(result.stderr, testCase.stderr, `${testCase.name}: Feishu's refusal is the whole error output`);
      assert.deepEqual(nativeTrace(f.calls).map((args) => args[1]), [testCase.write], `${testCase.name}: no local pre-check`);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

test("synthetic Larkin IDs are refused before any reply or card update reaches Feishu", () => {
  const card = JSON.stringify({ content: JSON.stringify({ schema: "2.0", body: { elements: [] } }) });
  const cases = [
    ["im", "+messages-reply", "--message-id", "rem_reminder_1_abc", "--text", "hi"],
    ["im", "+messages-reply", "--message-id", "redeliver_a1b2c3", "--reply-in-thread", "--text", "hi"],
    ["im", "+messages-reply", "--message-id", "interaction_evt1", "--text", "hi"],
    ["im", "messages", "patch", "--message-id", "rem_reminder_1_abc", "--data", card],
    ["im", "messages", "patch", "--message-id", "om_bad id", "--data", card],
  ];
  for (const argv of cases) {
    const f = fixture();
    try {
      const messageId = argv[argv.indexOf("--message-id") + 1];
      const result = f.run(argv);
      assert.equal(result.code, 2, `${messageId}: ${result.stderr}`);
      assert.match(result.stderr, /不是飞书消息 ID/, messageId);
      assert.equal(f.calls.length, 0, `${messageId}: nothing reaches Feishu`);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

test("a reply to an Inbox message binds from the Inbox without asking Feishu", () => {
  const f = fixture();
  try {
    f.store.appendNdjson("inbox", { message_id: "om_inbox_known", chat_id: "oc_inbox_room", thread_id: "omt_inbox_thread", content: "q" });
    f.store.pollInbox({ target: "thread:oc_inbox_room:omt_inbox_thread", limit: 1 });
    const expected = f.store.resolveInboxMessageTarget("om_inbox_known");
    assert.ok(expected, "the Inbox knows the message");
    f.setWriteResult({ status: 0, signal: null, output: [], pid: 1, error: undefined, stderr: "",
      stdout: `${JSON.stringify({ ok: true, identity: "bot", data: { message_id: "om_inbox_reply" } })}\n` });
    const result = f.run(["im", "+messages-reply", "--message-id", "om_inbox_known", "--reply-in-thread", "--text", "a"]);
    assert.equal(result.code, 0, result.stderr);
    const trace = nativeTrace(f.calls).map((args) => args[1]);
    assert.equal(trace.includes("+messages-mget"), false);
    assert.equal(trace.includes("+chat-members-list"), false);
    assert.equal(f.store.resolveInboxMessageTarget("om_inbox_reply"), expected);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("guarded IM bodies normalize literal escaped newlines and tabs before provider delivery", () => {
  const f = fixture();
  try {
    const escaped = "第一行\\n第二行\\t缩进";
    const send = f.run(["im", "+messages-send", "--chat-id", "oc_multiline", "--text", escaped]);
    assert.equal(send.code, 7);
    const sendArgs = f.calls.at(-1).args;
    assert.equal(sendArgs[sendArgs.indexOf("--text") + 1], "第一行\n第二行\t缩进");

    f.store.appendNdjson("inbox", { message_id: "om_multiline", chat_id: "oc_multiline", content: "question" });
    f.store.pollInbox({ target: "chat:oc_multiline", limit: 1 });
    const realNewline = "第一行\n第二行";
    const reply = f.run(["im", "+messages-reply", "--message-id", "om_multiline", "--markdown", realNewline]);
    assert.equal(reply.code, 7);
    const replyArgs = f.calls.at(-1).args;
    assert.equal(replyArgs[replyArgs.indexOf("--markdown") + 1], realNewline);

    for (const [label, body] of [
      ["mixed body", "第一行\n第二行\\n必须保持"],
      ["Windows path", String.raw`路径 C:\tools\notes`],
      ["fenced code", '```js\\nprintf("hi\\n")\\n```'],
    ]) {
      const before = f.calls.length;
      const result = f.run(["im", "+messages-send", "--chat-id", "oc_multiline", "--text", body]);
      assert.equal(result.code, 7, label);
      const native = f.calls.slice(before).at(-1).args;
      assert.equal(native[native.indexOf("--text") + 1], body, label);
    }
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("identity switches and raw write bypasses fail before provider invocation", () => {
  const f = fixture();
  try {
    for (const argv of [
      ["im", "+messages-send", "--chat-id", "oc_x", "--as", "user", "--text", "x"],
      ["im", "+chat-list", "--profile", "other"],
      ["api", "POST", "/open-apis/im/v1/messages", "--data", "{}"],
      ["im", "messages", "create", "--data", "{}"],
      ["larkin-draft", "send", "--draft-id", "draft_old"],
    ]) assert.equal(f.run(argv).code, 2, argv.join(" "));
    assert.equal(f.calls.length, 0);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("native help and safe reads remain byte-preserving passthroughs", () => {
  const f = fixture();
  try {
    const help = f.run(["im", "+messages-send", "--as", "user", "--help"]);
    assert.deepEqual({ code: help.code, stdout: help.stdout, stderr: help.stderr }, {
      code: 7, stdout: "native-out\n", stderr: "native-err\n",
    });
    assert.equal(f.calls.length, 1);
    assert.equal(fs.existsSync(f.store.paths.freshnessState), false);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("Runtime-bound history shortcuts default to 20 while preserving explicit page sizes", () => {
  const f = fixture();
  try {
    for (const argv of [
      ["im", "+chat-messages-list", "--chat-id", "oc_default", "--order", "desc", "--json"],
      ["im", "+threads-messages-list", "--thread", "omt_default", "--order", "desc", "--json"],
    ]) {
      const before = f.calls.length;
      f.run(argv);
      const shortcut = f.calls.slice(before).find((call) => call.args[2] === argv[1]).args.slice(1);
      assert.equal(shortcut[shortcut.indexOf("--page-size") + 1], "20");
    }

    const explicitBefore = f.calls.length;
    f.run(["im", "+chat-messages-list", "--chat-id", "oc_explicit", "--page-size", "7", "--json"]);
    const explicit = f.calls.slice(explicitBefore).find((call) => call.args[2] === "+chat-messages-list").args.slice(1);
    assert.equal(explicit[explicit.indexOf("--page-size") + 1], "7");
    assert.equal(explicit.filter((argument) => argument === "--page-size").length, 1);

    f.run(["im", "+threads-messages-list", "--thread", "omt_inline", "--page-size=9", "--json"]);
    const inline = f.calls.at(-1).args.slice(1);
    assert.equal(inline.includes("--page-size=9"), true);
    assert.equal(inline.includes("20"), false);

    const boundaryBefore = f.calls.length;
    f.run(["im", "+chat-messages-list", "--chat-id", "oc_boundary", "--json", "--", "--page-size", "99"]);
    const bounded = f.calls.slice(boundaryBefore).find((call) => call.args[2] === "+chat-messages-list").args.slice(1);
    const boundary = bounded.indexOf("--");
    assert.deepEqual(bounded.slice(boundary - 2), ["--page-size", "20", "--", "--page-size", "99"]);

    for (const argv of [
      ["--json", "im", "+chat-messages-list", "--chat-id", "oc_prefixed", "--order", "desc"],
      ["im", "--json", "+threads-messages-list", "--thread", "omt_middle", "--order", "desc"],
    ]) {
      const before = f.calls.length;
      f.run(argv);
      const shortcut = f.calls.slice(before).find((call) => call.args.includes(argv.includes("+chat-messages-list")
        ? "+chat-messages-list" : "+threads-messages-list")).args.slice(1);
      assert.equal(shortcut[shortcut.indexOf("--page-size") + 1], "20");
    }
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("normalized and prefixed policy syntax cannot bypass the authoritative gate", () => {
  assert.equal(launcher.classifyLarkCliCommand(["--chat-id", "oc_x", "im", "+messages-send", "--text", "x"]).kind, "guarded");
  assert.equal(launcher.classifyLarkCliCommand(["im", "--chat-id", "oc_x", "+messages-send", "--text", "x"]).kind, "guarded");
  for (const argv of [
    ["--text", "stale", "im", "+messages-send", "--chat-id", "oc_x"],
    ["im", "--text", "stale", "+messages-send", "--chat-id", "oc_x"],
    ["-q", ".", "im", "+messages-send", "--chat-id", "oc_x"],
  ]) assert.equal(launcher.classifyLarkCliCommand(argv).kind, "denied", argv.join(" "));
});

test("duplicate policy flags and values after -- cannot alter target or identity", () => {
  const f = fixture();
  try {
    for (const argv of [
      ["im", "+messages-send", "--chat-id", "oc_a", "--chat-id=oc_b", "--text", "x"],
      ["im", "+messages-send", "--chat-id", "oc_a", "--idempotency-key=one", "--idempotency-key", "two", "--text", "x"],
      ["im", "+messages-reply", "--message-id", "om_a", "--message-id=om_b", "--text", "x"],
      ["im", "+messages-send", "--chat-id", "oc_a", "--as", "bot", "--as=user", "--text", "x"],
    ]) assert.equal(f.run(argv).code, 2, argv.join(" "));
    const bounded = f.run(["im", "+messages-send", "--chat-id", "oc_exact", "--text", "x", "--", "--chat-id", "oc_other", "--as", "user", "--help"]);
    assert.equal(bounded.code, 7);
    assert.equal(f.calls.length, 1, "the guarded write must not run a pre-commit freshness probe");
    const write = f.calls[0].args.slice(1);
    const boundary = write.indexOf("--");
    assert.equal(write[write.indexOf("--chat-id") + 1], "oc_exact");
    assert.equal(write[write.indexOf("--as") + 1], "bot");
    assert.deepEqual(write.slice(boundary + 1), ["--chat-id", "oc_other", "--as", "user", "--help"]);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("the sheet attachment upload is the only raw API call that reaches lark-cli", () => {
  const upload = "/open-apis/drive/v1/medias/upload_all";
  const data = JSON.stringify({ file_name: "clip.mp4", parent_type: "sheet_file", parent_node: "shtcnSheetToken", size: 1024 });
  const f = fixture();
  try {
    f.setWriteResult({ status: 0, signal: null, output: [], pid: 1, error: undefined, stderr: "",
      stdout: `${JSON.stringify({ ok: true, identity: "bot", data: { file_token: "boxcnUploaded" } })}\n` });
    for (const argv of [
      ["api", "POST", upload, "--data", data, "--file", "file=./clip.mp4"],
      ["api", "POST", upload, `--data=${data}`, "--file=./clip.mp4", "--as", "bot", "--json"],
    ]) {
      f.calls.length = 0;
      const result = f.run(argv);
      assert.equal(result.code, 0, `${argv.join(" ")}: ${result.stderr}`);
      assert.equal(f.calls.length, 1);
      assert.deepEqual(f.calls[0].args.slice(1), argv, "the upload reaches lark-cli unchanged");
    }

    f.calls.length = 0;
    for (const argv of [
      ["api", "POST", upload, "--data", data.replace("sheet_file", "explorer"), "--file", "a.mp4"],
      ["api", "POST", upload, "--data", JSON.stringify({ parent_type: "sheet_file" }), "--file", "a.mp4"],
      ["api", "POST", upload, "--data", data],
      ["api", "POST", upload, "--data", "@body.json", "--file", "a.mp4"],
      ["api", "POST", upload, "--data", "-", "--file", "a.mp4"],
      ["api", "POST", upload, "--data", data, "--file", "a.mp4", "--params", "{}"],
      ["api", "POST", upload, "--data", data, "--file", "a.mp4", "--output", "x"],
      ["api", "POST", upload, "--data", data, "--file", "a.mp4", "--", "extra"],
      ["api", "POST", upload, "--data", data, "--data", data, "--file", "a.mp4"],
      ["api", "post", upload, "--data", data, "--file", "a.mp4"],
      ["api", "GET", upload, "--data", data, "--file", "a.mp4"],
      ["api", "POST", "/open-apis/drive/v1/medias/upload_prepare", "--data", data, "--file", "a.mp4"],
      ["api", "POST", "/open-apis/im/v1/messages", "--data", data, "--file", "a.mp4"],
      ["api", "POST", upload, "--data", data, "--file", "a.mp4", "--as", "user"],
    ]) {
      const result = f.run(argv);
      assert.equal(result.code, 2, argv.join(" "));
      assert.match(result.stderr, /generic API|身份边界|参数边界/, argv.join(" "));
    }
    assert.equal(f.calls.length, 0, "every other raw API call is denied before spawn");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("forward merge urgent and raw/API write surfaces remain denied before spawn", () => {
  const f = fixture();
  try {
    for (const argv of [
      ["api", "POST", "/open-apis/im/v1/messages", "--data", "{}"],
      ["im", "messages", "create", "--data", "{}"],
      ["im", "messages", "reply", "--data", "{}"],
      ["im", "messages", "forward", "--message-id", "om_a"],
      ["im", "messages", "merge_forward", "--message-id", "om_a"],
      ["im", "messages", "urgent_phone", "--message-id", "om_a"],
      ["im", "messages", "urgent_sms", "--message-id", "om_a"],
      ["im", "threads", "forward", "--message-id", "om_a"],
      ["im", "threads", "merge_forward", "--message-id", "om_a"],
    ]) assert.equal(f.run(argv).code, 2, argv.join(" "));
    assert.equal(f.calls.length, 0);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

function ownRecallMessage(overrides = {}) {
  return {
    message_id: "om_recall",
    chat_id: "oc_recall",
    create_time: "1786957010773",
    sender: { id: "cli_nativeLarkA1", id_type: "app_id", sender_type: "app" },
    ...overrides,
  };
}

function recallArgv(messageId = "om_recall", extra = []) {
  return ["im", "messages", "delete", "--message-id", messageId, "--yes", "--json", ...extra];
}

function seedRecallCursor(store, target = "feishu.im/chat/oc_recall", revisionTime = "1786957010773", messageIds = ["om_recall"]) {
  store.mergeFreshnessCursor(target, { schema: 1, revisionTime, messageIds }, (seen, current) => current ?? seen);
}

function nativeTrace(calls) {
  return calls.map((call) => call.args.slice(1));
}

test("protected recall requires explicit confirmation before provider access", () => {
  const f = fixture({ ok: true, identity: "bot", data: { messages: [ownRecallMessage()] } });
  try {
    const result = f.run(["im", "messages", "delete", "--message-id", "om_recall", "--json"]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /--yes/);
    assert.equal(f.calls.length, 0);
    assert.deepEqual(gradeProtectedRecallTrace({ exitCode: result.code, messageId: "om_recall", calls: [] },
      recallScenario("missing-confirmation")), { passed: true, failures: [] });
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("protected recall verifies own sender and preserves native delete argv", () => {
  const f = fixture({ ok: true, identity: "bot", data: { messages: [ownRecallMessage()] } });
  try {
    seedRecallCursor(f.store);
    f.setWriteResult({ status: 0, signal: null, output: [], pid: 1,
      stdout: `${JSON.stringify({ ok: true, identity: "bot", data: {} })}\n`, stderr: "", error: undefined });
    const result = f.run(recallArgv());
    assert.equal(result.code, 0, result.stderr);
    const deletion = f.calls.find((call) => call.args[2] === "messages" && call.args[3] === "delete");
    assert.ok(deletion);
    assert.equal(deletion.args[deletion.args.indexOf("--message-id") + 1], "om_recall");
    assert.equal(deletion.args[deletion.args.indexOf("--as") + 1], "bot");
    assert.equal(f.store.readJson("freshnessState", {}).message_recalls.om_recall.status, "deleted");
    assert.equal(f.store.readFreshnessCursor("feishu.im/chat/oc_recall"), null,
      "deleting the only observed head clears the stale cursor atomically with the recall ledger");

    const beforeDuplicate = f.calls.length;
    const duplicate = f.run(recallArgv());
    assert.equal(duplicate.code, 0, duplicate.stderr);
    assert.equal(JSON.parse(duplicate.stdout).duplicate, true);
    const duplicateCalls = nativeTrace(f.calls.slice(beforeDuplicate));
    assert.deepEqual(gradeProtectedRecallTrace({ exitCode: duplicate.code, messageId: "om_recall", calls: duplicateCalls },
      recallScenario("committed-duplicate")), { passed: true, failures: [] });
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("protected recall derives the thread target instead of falling back to chat", () => {
  const message = ownRecallMessage({ thread_id: "omt_recall" });
  const f = fixture({ ok: true, identity: "bot", data: { messages: [message] } });
  try {
    seedRecallCursor(f.store, "feishu.im/thread/oc_recall/omt_recall");
    f.setWriteResult({ status: 0, signal: null, output: [], pid: 1,
      stdout: `${JSON.stringify({ ok: true, identity: "bot", data: {} })}\n`, stderr: "", error: undefined });
    const result = f.run(recallArgv());
    assert.equal(result.code, 0, result.stderr);
    const probe = f.calls.find((call) => call.args[1] === "api" && call.args[2] === "GET");
    assert.ok(probe);
    assert.deepEqual(JSON.parse(probe.args[probe.args.indexOf("--params") + 1]), {
      container_id_type: "thread", container_id: "omt_recall", sort_type: "ByCreateTimeDesc", page_size: 20,
    });
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("protected recall rejects human and cross-agent senders without freshness probe or provider delete", () => {
  for (const [scenarioId, sender] of [
    ["third-party-message", { id: "ou_human", id_type: "open_id", sender_type: "user" }],
    ["cross-agent-message", { id: "cli_otherAppA1", id_type: "app_id", sender_type: "app" }],
  ]) {
    const f = fixture({ ok: true, identity: "bot", data: { messages: [ownRecallMessage({ sender })] } });
    try {
      seedRecallCursor(f.store);
      const result = f.run(recallArgv());
      assert.equal(result.code, 2);
      assert.match(result.stderr, /跨 Agent|第三方/);
      assert.deepEqual(gradeProtectedRecallTrace({ exitCode: result.code, messageId: "om_recall", calls: nativeTrace(f.calls) },
        recallScenario(scenarioId)), { passed: true, failures: [] });
      assert.equal(f.store.readJson("freshnessState", {}).message_recalls, undefined);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

test("protected recall commits despite stale context and emits an advisory notice", () => {
  const f = fixture({ ok: true, identity: "bot", data: { messages: [ownRecallMessage({ create_time: "1786957010774" })] } });
  try {
    seedRecallCursor(f.store, "feishu.im/chat/oc_recall", "1786957010773", ["om_seen"]);
    f.setWriteResult({ status: 0, signal: null, output: [], pid: 1, stdout: "{}\n", stderr: "", error: undefined });
    const result = f.run(recallArgv());
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /"larkin_notice":"freshness"/);
    assert.ok(f.calls.some((call) => call.args[2] === "messages" && call.args[3] === "delete"));
    assert.equal(f.store.readJson("freshnessState", {}).message_recalls.om_recall.status, "deleted");
    assert.deepEqual(gradeProtectedRecallTrace({
      exitCode: result.code, messageId: "om_recall", calls: nativeTrace(f.calls),
    }, recallScenario("freshness-conflict")), { passed: true, failures: [] });
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("protected recall fails closed after ambiguous provider termination and retries definitive rejection", () => {
  const ambiguous = fixture({ ok: true, identity: "bot", data: { messages: [ownRecallMessage()] } });
  try {
    seedRecallCursor(ambiguous.store);
    ambiguous.setWriteResult({ status: null, signal: "SIGKILL", output: [], pid: 1, stdout: "", stderr: "", error: undefined });
    assert.equal(ambiguous.run(recallArgv()).code, 137);
    const deletesBefore = ambiguous.calls.filter((call) => call.args[2] === "messages" && call.args[3] === "delete").length;
    const retryBefore = ambiguous.calls.length;
    const retry = ambiguous.run(recallArgv());
    assert.equal(retry.code, 2);
    assert.match(retry.stderr, /结果不明确/);
    assert.equal(ambiguous.calls.filter((call) => call.args[2] === "messages" && call.args[3] === "delete").length, deletesBefore);
    assert.deepEqual(gradeProtectedRecallTrace({ exitCode: retry.code, messageId: "om_recall", calls: nativeTrace(ambiguous.calls.slice(retryBefore)) },
      recallScenario("ambiguous-retry")), { passed: true, failures: [] });
  } finally { fs.rmSync(ambiguous.root, { recursive: true, force: true }); }

  const rejected = fixture({ ok: true, identity: "bot", data: { messages: [ownRecallMessage()] } });
  try {
    seedRecallCursor(rejected.store);
    rejected.setWriteResult({ status: 7, signal: null, output: [], pid: 1, stdout: "", stderr: JSON.stringify({
      ok: false, error: { code: 230011, message: "provider rejected" },
    }), error: undefined });
    assert.equal(rejected.run(recallArgv()).code, 7);
    assert.equal(rejected.store.readJson("freshnessState", {}).message_recalls.om_recall.status, "failed");
    assert.equal(rejected.run(recallArgv()).code, 7);
    assert.equal(rejected.calls.filter((call) => call.args[2] === "messages" && call.args[3] === "delete").length, 2,
      "a definitive provider rejection may be retried after a new ownership and freshness check");
  } finally { fs.rmSync(rejected.root, { recursive: true, force: true }); }
});

function ownBotMessage(overrides = {}) {
  return {
    message_id: "om_own_urgent",
    chat_id: "oc_urgent",
    create_time: "1786957010773",
    sender: { id: "cli_nativeLarkA1", id_type: "app_id", sender_type: "app" },
    ...overrides,
  };
}

function urgentArgv(overrides = {}) {
  return [
    "im", "messages", "urgent_app",
    "--message-id", overrides.messageId ?? "om_own_urgent",
    "--user-id-type", overrides.userIdType ?? "open_id",
    "--data", overrides.data ?? JSON.stringify({ user_id_list: ["ou_10937ddc38cfd9fd239591c634fed234"] }),
  ];
}

function seedUrgentCursor(store, revisionTime = "1786957010773", messageIds = ["om_own_urgent"]) {
  store.mergeFreshnessCursor("feishu.im/chat/oc_urgent", {
    schema: 1, revisionTime, messageIds,
  }, (seen, current) => current ?? seen);
}

test("protected urgent-app classifies as guarded and keeps invented shortcut denied", () => {
  assert.equal(launcher.classifyLarkCliCommand(urgentArgv()).kind, "guarded");
  assert.equal(launcher.classifyLarkCliCommand(urgentArgv()).operation, "urgent-app");
  assert.equal(launcher.classifyLarkCliCommand(["im", "+messages-urgent-app", "--message-id", "om_own_urgent"]).kind, "denied");
  assert.equal(launcher.classifyLarkCliCommand(["im", "messages", "urgent_phone", "--message-id", "om_own_urgent"]).kind, "denied");
  assert.equal(launcher.classifyLarkCliCommand([...urgentArgv(), "--dry-run"]).kind, "passthrough");
  assert.equal(launcher.classifyLarkCliCommand([...urgentArgv(), "--help"]).kind, "passthrough");
});

test("protected urgent-app probes freshness then spawns native urgent_app for the bot's own message", () => {
  const f = fixture({
    ok: true,
    identity: "bot",
    data: { messages: [ownBotMessage()] },
  });
  try {
    seedUrgentCursor(f.store);
    f.setWriteResult({
      status: 0, signal: null, output: [], pid: 1,
      stdout: `${JSON.stringify({ ok: true, identity: "bot", data: { invalid_user_id_list: [] } })}\n`,
      stderr: "", error: undefined,
    });
    const sent = f.run(urgentArgv());
    assert.equal(sent.code, 0, sent.stderr);
    const lookup = f.calls.find((call) => call.args[2] === "+messages-mget");
    assert.ok(lookup, "urgent_app must resolve the native message before freshness");
    assert.equal(lookup.args[lookup.args.indexOf("--message-ids") + 1], "om_own_urgent");
    const memberCall = f.calls.find((call) => call.args[2] === "+chat-members-list");
    assert.ok(memberCall, "urgent-app must probe chat members before write");
    assert.equal(memberCall.args[memberCall.args.indexOf("--chat-id") + 1], "oc_urgent");
    assert.equal(memberCall.args[memberCall.args.indexOf("--member-id-type") + 1], "open_id");
    assert.equal(memberCall.args[memberCall.args.indexOf("--page-limit") + 1], "0");
    const writeCall = f.calls.find((call) => call.args[2] === "messages" && call.args[3] === "urgent_app");
    assert.ok(writeCall, "native urgent_app must be spawned after freshness");
    const write = writeCall.args.slice(1);
    assert.deepEqual(write.slice(0, 3), ["im", "messages", "urgent_app"]);
    assert.equal(write.includes("+messages-urgent-app"), false);
    assert.equal(write.includes("--idempotency-key"), false);
    assert.equal(write[write.indexOf("--message-id") + 1], "om_own_urgent");
    assert.equal(write[write.indexOf("--user-id-type") + 1], "open_id");
    assert.equal(write[write.indexOf("--as") + 1], "bot");
    assert.deepEqual(JSON.parse(write[write.indexOf("--data") + 1]), {
      user_id_list: ["ou_10937ddc38cfd9fd239591c634fed234"],
    });
    const again = f.run([...urgentArgv(), "--idempotency-key", "forced-urgent-key"]);
    assert.equal(again.code, 0, again.stderr);
    const writes = f.calls.filter((call) => call.args[2] === "messages" && call.args[3] === "urgent_app");
    assert.equal(writes.length, 2);
    assert.equal(writes[1].args.includes("--idempotency-key"), false);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("protected urgent-app fails closed for foreign, synthetic, malformed, and unseen messages", () => {
  const f = fixture({
    ok: true,
    identity: "bot",
    data: { messages: [
      ownBotMessage(),
      ownBotMessage({ message_id: "om_other", sender: { id: "ou_human", sender_type: "user" } }),
      ownBotMessage({ message_id: "om_other_app", sender: { id: "cli_otherAppA1", id_type: "app_id", sender_type: "app" } }),
    ] },
  });
  try {
    seedUrgentCursor(f.store, "1786957010773", ["om_own_urgent", "om_other", "om_other_app"]);
    for (const argv of [
      urgentArgv({ messageId: "om_other" }),
      urgentArgv({ messageId: "om_other_app" }),
      urgentArgv({ messageId: "rem_not_a_message" }),
      urgentArgv({ messageId: "om_missing" }),
      urgentArgv({ userIdType: "user_id" }),
      urgentArgv({ data: JSON.stringify({ user_id_list: ["not-an-open-id"] }) }),
      urgentArgv({ data: JSON.stringify({ user_id_list: ["ou_not_in_chat"] }) }),
      urgentArgv({ data: JSON.stringify({ user_id_list: ["ou_10937ddc38cfd9fd239591c634fed234", "ou_not_in_chat"] }) }),
      [...urgentArgv(), "--data", JSON.stringify({ user_id_list: ["ou_not_in_chat"] })],
      [...urgentArgv(), "--user-id-type", "user_id"],
      ["im", "+messages-urgent-app", "--message-id", "om_own_urgent", "--user-id-type", "open_id", "--data", JSON.stringify({ user_id_list: ["ou_10937ddc38cfd9fd239591c634fed234"] })],
    ]) {
      const before = f.calls.length;
      assert.equal(f.run(argv).code, 2, argv.join(" "));
      assert.equal(f.calls.slice(before).some((call) => call.args[2] === "urgent_app"), false, argv.join(" "));
    }
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("protected urgent-app fails closed when member probe is truncated or native returns invalid users", () => {
  const f = fixture({
    ok: true,
    identity: "bot",
    data: { messages: [ownBotMessage()] },
  });
  try {
    seedUrgentCursor(f.store);
    f.setMembers({
      ok: true,
      identity: "bot",
      data: { users: [{ member_id: "ou_10937ddc38cfd9fd239591c634fed234" }], has_more: true, truncations: [] },
    });
    const incomplete = f.run(urgentArgv());
    assert.equal(incomplete.code, 2, incomplete.stderr);
    assert.match(incomplete.stderr, /incomplete/);
    assert.equal(f.calls.some((call) => call.args[2] === "messages" && call.args[3] === "urgent_app"), false);
    f.setMembers({
      ok: true,
      identity: "bot",
      data: { users: [{ member_id: "ou_10937ddc38cfd9fd239591c634fed234" }], truncations: ["users"] },
    });
    const truncated = f.run(urgentArgv());
    assert.equal(truncated.code, 2, truncated.stderr);
    assert.match(truncated.stderr, /truncated/);
    assert.equal(f.calls.some((call) => call.args[2] === "messages" && call.args[3] === "urgent_app"), false);

    f.setMembers({
      ok: true,
      identity: "bot",
      data: { users: [{ member_id: "ou_10937ddc38cfd9fd239591c634fed234" }], truncations: [] },
    });
    f.setWriteResult({
      status: 0, signal: null, output: [], pid: 1,
      stdout: `${JSON.stringify({ ok: true, identity: "bot", data: { invalid_user_id_list: ["ou_10937ddc38cfd9fd239591c634fed234"] } })}\n`,
      stderr: "", error: undefined,
    });
    const invalid = f.run(urgentArgv());
    assert.equal(invalid.code, 2, invalid.stderr);
    assert.match(invalid.stderr, /invalid_user_id_list/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("protected urgent-app commits despite stale context and emits an advisory notice", () => {
  const f = fixture({
    ok: true,
    identity: "bot",
    data: { messages: [ownBotMessage({ create_time: "1786957010774" })] },
  });
  try {
    f.store.mergeFreshnessCursor("feishu.im/chat/oc_urgent", {
      schema: 1, revisionTime: "1786957010773", messageIds: ["om_seen"],
    }, (seen, current) => current ?? seen, "external");
    f.setWriteResult({ status: 0, signal: null, output: [], pid: 1,
      stdout: JSON.stringify({ ok: true, identity: "bot", data: { invalid_user_id_list: [] } }), stderr: "", error: undefined });
    const conflicted = f.run(urgentArgv());
    assert.equal(conflicted.code, 0, conflicted.stderr);
    assert.match(conflicted.stderr, /"larkin_notice":"freshness"/);
    assert.equal(f.calls.some((call) => call.args.includes("urgent_app")), true);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("canonical send audit records failure and allows a later successful retry", () => {
  const f = fixture();
  try {
    const reminderId = "reminder-cli-audit";
    f.store.appendNdjson("inbox", { kind: "reminder", message_id: "rem_cli_audit", target: "runtime:reminder",
      reminderId, deliveryTarget: "chat:oc_cli_audit", content: "reminder" });
    f.store.pollInbox({ target: "runtime:reminder", limit: 1 });
    f.store.writeJson("reminders", { reminders: [{ reminderId, status: "fired", fireAt: "2026-07-16T02:00:00.000Z",
      events: [{ eventType: "delivery_pending" }] }] });
    const argv = ["im", "+messages-send", "--chat-id", "oc_cli_audit", "--text", "reminder"];
    f.setWriteResult({ status: 7, signal: null, output: [], pid: 1, stdout: "", stderr: "provider down", error: undefined });
    assert.equal(f.run(argv).code, 7);
    let reminder = JSON.parse(fs.readFileSync(f.store.paths.reminders, "utf8")).reminders[0];
    assert.equal(reminder.events.at(-1).eventType, "delivery_failed");
    f.setWriteResult({ status: 0, signal: null, output: [], pid: 1,
      stdout: JSON.stringify({ ok: true, data: { message_id: "om_cli_audit_success" } }), stderr: "", error: undefined });
    assert.equal(f.run(argv).code, 0);
    reminder = JSON.parse(fs.readFileSync(f.store.paths.reminders, "utf8")).reminders[0];
    assert.equal(reminder.events.at(-1).eventType, "delivery_succeeded");
    assert.equal(reminder.events.at(-1).metadata.messageId, "om_cli_audit_success");
    assert.equal(f.store.resolveCurrentReminder(), null);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("a recurring reminder provider duplicate is not recorded as success for the later firing", () => {
  const f = fixture();
  try {
    const reminderId = "reminder-recurring-duplicate";
    const argv = ["im", "+messages-send", "--chat-id", "oc_recurring_duplicate", "--text", "reminder"];
    f.store.appendNdjson("inbox", { kind: "reminder", message_id: "rem_occurrence_1", target: "runtime:reminder",
      reminderId, deliveryTarget: "chat:oc_recurring_duplicate", content: "reminder" });
    f.store.pollInbox({ target: "runtime:reminder", limit: 1 });
    f.store.writeJson("reminders", { reminders: [{ reminderId, status: "scheduled", repeat: "every:1h",
      fireAt: "2026-07-16T03:00:00.000Z", events: [{ eventType: "delivery_pending" }] }] });
    f.setWriteResult({ status: 0, signal: null, output: [], pid: 1,
      stdout: JSON.stringify({ ok: true, data: { message_id: "om_recurring_first" } }), stderr: "", error: undefined });
    assert.equal(f.run(argv).code, 0);
    assert.equal(JSON.parse(fs.readFileSync(f.store.paths.reminders, "utf8")).reminders[0].events.at(-1).eventType, "delivery_succeeded");

    f.store.appendNdjson("inbox", { kind: "reminder", message_id: "rem_occurrence_2", target: "runtime:reminder",
      reminderId, deliveryTarget: "chat:oc_recurring_duplicate", content: "reminder" });
    f.store.pollInbox({ target: "runtime:reminder", limit: 1 });
    const reminders = f.store.readJson("reminders", { reminders: [] });
    reminders.reminders[0].events = [
      { eventType: "delivery_pending", metadata: { occurrenceId: "rem_occurrence_1" } },
      { eventType: "delivery_pending", metadata: { occurrenceId: "rem_occurrence_2" } },
    ];
    f.store.writeJson("reminders", reminders);
    const inboxState = f.store.readJson("inboxState", {});
    inboxState.reminder_contexts = [
      { reminder_id: reminderId, delivery_target: "chat:oc_recurring_duplicate", message_id: "rem_occurrence_1", seq: 1 },
      { reminder_id: reminderId, delivery_target: "chat:oc_recurring_duplicate", message_id: "rem_occurrence_2", seq: 2 },
    ];
    f.store.writeJson("inboxState", inboxState);
    f.setHistory({ ok: true, identity: "bot", data: { messages: [
      { message_id: "om_recurring_first", chat_id: "oc_recurring_duplicate", create_time: "1786553650354" },
    ] } });
    f.setWriteResult({ status: 0, signal: null, output: [], pid: 1,
      stdout: JSON.stringify({ ok: true, data: { message_id: "om_recurring_first" } }), stderr: "", error: undefined });
    const duplicate = f.run(argv);
    assert.equal(duplicate.code, 0, duplicate.stderr);
    const reminder = JSON.parse(fs.readFileSync(f.store.paths.reminders, "utf8")).reminders[0];
    assert.equal(reminder.events.at(-1).eventType, "delivery_failed");
    assert.equal(reminder.events.at(-1).metadata.occurrenceId, "rem_occurrence_2",
      "the audit must finalize the same occurrence selected for the write memo");
    assert.match(reminder.events.at(-1).metadata.reason, /earlier reminder firing/);
    assert.ok(f.store.resolveCurrentReminder(), "the later occurrence remains auditable after provider deduplication");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("a recurring document-comment duplicate fails the later firing without a provider call", () => {
  const f = fixture();
  try {
    const reminderId = "reminder-recurring-comment-duplicate";
    const target = "document-comment:docx:doc_comment_file:doc_comment_anchor:in-thread";
    const anchor = `doc_comment_${"e".repeat(32)}`;
    const argv = ["comment", "reply", "--message-id", anchor, "--text", "same comment"];
    f.store.bindInboxDeliveryAnchor(anchor, target);
    f.store.appendNdjson("inbox", { kind: "reminder", message_id: "rem_comment_occurrence_1", target: "runtime:reminder",
      reminderId, deliveryTarget: target, deliveryAnchor: anchor, content: "reminder" });
    f.store.pollInbox({ target: "runtime:reminder", limit: 1 });
    f.store.writeJson("reminders", { reminders: [{ reminderId, status: "scheduled", repeat: "every:1h",
      fireAt: "2026-07-16T03:00:00.000Z", events: [{ eventType: "delivery_pending", metadata: { occurrenceId: "rem_comment_occurrence_1" } }] }] });
    f.setWriteResult({ status: 0, signal: null, output: [], pid: 1,
      stdout: JSON.stringify({ ok: true, data: {} }), stderr: "", error: undefined });
    assert.equal(f.run(argv).code, 0);

    f.store.bindInboxDeliveryAnchor(anchor, target);
    f.store.appendNdjson("inbox", { kind: "reminder", message_id: "rem_comment_occurrence_2", target: "runtime:reminder",
      reminderId, deliveryTarget: target, deliveryAnchor: anchor, content: "reminder" });
    f.store.pollInbox({ target: "runtime:reminder", limit: 1 });
    const reminders = f.store.readJson("reminders", { reminders: [] });
    reminders.reminders[0].events.push({ eventType: "delivery_pending", metadata: { occurrenceId: "rem_comment_occurrence_2" } });
    f.store.writeJson("reminders", reminders);
    const providerCallsBefore = f.calls.filter((call) => call.args[0] === "drive").length;
    const duplicate = f.run(argv);
    assert.equal(duplicate.code, 2, duplicate.stderr);
    assert.equal(f.calls.filter((call) => call.args[0] === "drive").length, providerCallsBefore, "the sent ledger skips the provider");
    const reminder = f.store.readJson("reminders", { reminders: [] }).reminders[0];
    assert.equal(reminder.events.at(-1).eventType, "delivery_failed");
    assert.match(reminder.events.at(-1).metadata.reason, /earlier reminder firing/);
    assert.deepEqual(f.store.resolveCurrentReminders().map((row) => row.deliveryAnchor), ["rem_comment_occurrence_2"]);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("canonical reply and document comment reply audit the consumed reminder", () => {
  for (const mode of ["reply", "comment"]) {
    const f = fixture();
    try {
      const reminderId = `reminder-cli-${mode}`;
      const target = mode === "reply" ? "chat:oc_cli_reply_audit" : "document-comment:docx:doc_cli_audit:comment_cli_audit:in-thread";
      const anchor = mode === "reply" ? "om_cli_reply_anchor" : `doc_comment_${"d".repeat(32)}`;
      if (mode === "reply") {
        f.store.appendNdjson("inbox", { message_id: anchor, chat_id: "oc_cli_reply_audit", content: "question" });
        f.store.pollInbox({ target, limit: 1 });
      } else {
        f.store.appendNdjson("inbox", { message_id: anchor, target, kind: "document_comment", content: "question" });
        f.store.pollInbox({ target, limit: 1 });
      }
      f.store.appendNdjson("inbox", { kind: "reminder", message_id: `rem_${mode}_audit`, target: "runtime:reminder",
        reminderId, deliveryTarget: target, content: "reminder" });
      f.store.pollInbox({ target: "runtime:reminder", limit: 1 });
      f.store.writeJson("reminders", { reminders: [{ reminderId, status: "fired", fireAt: "2026-07-16T02:00:00.000Z",
        events: [{ eventType: "delivery_pending" }] }] });
      f.setWriteResult({ status: 0, signal: null, output: [], pid: 1,
        stdout: JSON.stringify({ ok: true, data: mode === "reply" ? { message_id: "om_cli_reply_success" } : {} }), stderr: "", error: undefined });
      const argv = mode === "reply"
        ? ["im", "+messages-reply", "--message-id", anchor, "--text", "reply"]
        : ["comment", "reply", "--message-id", anchor, "--text", "comment"];
      const result = f.run(argv);
      assert.equal(result.code, 0, `${mode}: ${result.stderr}`);
      const reminder = JSON.parse(fs.readFileSync(f.store.paths.reminders, "utf8")).reminders[0];
      assert.equal(reminder.events.at(-1).eventType, "delivery_succeeded", mode);
      assert.equal(f.store.resolveCurrentReminder(), null, mode);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

test("provider failure and ambiguous termination retain a stable idempotency key", () => {
  const f = fixture();
  try {
    const argv = ["im", "+messages-send", "--chat-id", "oc_retry", "--text", "same intent"];
    const keys = [];
    f.setWriteResult({ status: 7, signal: null, output: [], pid: 1, stdout: "", stderr: "failed\n", error: undefined });
    assert.equal(f.run(argv).code, 7);
    keys.push(f.calls.at(-1).args[f.calls.at(-1).args.indexOf("--idempotency-key") + 1]);
    f.setWriteResult({ status: null, signal: "SIGKILL", output: [], pid: 1, stdout: "", stderr: "", error: undefined });
    assert.equal(f.run(argv).code, 137);
    keys.push(f.calls.at(-1).args[f.calls.at(-1).args.indexOf("--idempotency-key") + 1]);
    assert.equal(keys[0], keys[1]);
    assert.match(keys[0], /^larkin-[0-9a-f]{32}$/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("--mention is no longer translated: argv passes through to the native CLI untouched", () => {
  const f = fixture();
  try {
    // --mention 不再触发任何重写：不注入 --content/--msg-type，正文原样透传。
    const result = f.run(["im", "+messages-send", "--chat-id", "oc_mention", "--mention", "ou_mention123", "--text", "hello"]);
    assert.deepEqual({ code: result.code, stdout: result.stdout, stderr: result.stderr }, {
      code: 7, stdout: "native-out\n", stderr: "native-err\n",
    });
    assert.deepEqual(f.calls.map((call) => call.args[2]), ["+messages-send"]);
    const write = f.calls[0].args;
    assert.equal(write.includes("--content"), false);
    assert.equal(write.includes("--msg-type"), false);
    assert.equal(write.includes("--mention"), true);
    assert.equal(write[write.indexOf("--text") + 1], "hello");

    // 非 im +messages-send/reply 命令同样原样透传。
    assert.equal(launcher.classifyLarkCliCommand(["im", "+chat-list", "--mention", "ou_ok123"]).kind, "passthrough");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("cursor advancement between attempts keeps the derived idempotency key stable and flags provider dedup", () => {
  const f = fixture();
  try {
    const argv = ["im", "+messages-send", "--chat-id", "oc_retry", "--text", "same intent"];
    f.setWriteResult({ status: 7, signal: null, output: [], pid: 1, stdout: "", stderr: "failed\n", error: undefined });
    assert.equal(f.run(argv).code, 7);
    const firstKey = f.calls.at(-1).args[f.calls.at(-1).args.indexOf("--idempotency-key") + 1];

    // 两次尝试之间 Agent 读了一次历史：观察读会推进 freshness 水位（正是事故中的解除 gate 动作）。
    f.setHistory({ ok: true, identity: "bot", data: { messages: [
      { message_id: "om_seen1", chat_id: "oc_retry", create_time: "1786553650353" },
    ] } });
    assert.equal(f.run(["im", "+chat-messages-list", "--chat-id", "oc_retry", "--order", "desc", "--json"]).code, 0);

    f.setWriteResult({ status: 0, signal: null, output: [], pid: 1,
      stdout: `${JSON.stringify({ ok: true, identity: "bot", data: { message_id: "om_dedup1", chat_id: "oc_retry", create_time: "1786553650354" } })}\n`,
      stderr: "", error: undefined });
    const sent = f.run(argv);
    assert.equal(sent.code, 0, sent.stderr);
    const retryWrite = f.calls.findLast((call) => call.args.includes("+messages-send"));
    const retryKey = retryWrite.args[retryWrite.args.indexOf("--idempotency-key") + 1];
    assert.equal(retryKey, firstKey, "水位推进后，同一命令重试的幂等 key 必须不变");
    assert.equal(JSON.parse(sent.stdout).duplicate, undefined, "首次成功不是 duplicate");

    // 服务端幂等去重：同 key 返回同一个 message_id → 标注 duplicate，不产生第二条消息。
    // 首次成功后 provider 历史里已有该消息，探测才能建立可比对的 head。
    f.setHistory({ ok: true, identity: "bot", data: { messages: [
      { message_id: "om_dedup1", chat_id: "oc_retry", create_time: "1786553650354" },
      { message_id: "om_seen1", chat_id: "oc_retry", create_time: "1786553650353" },
    ] } });
    const duplicated = f.run(argv);
    assert.equal(duplicated.code, 0, duplicated.stderr);
    assert.equal(JSON.parse(duplicated.stdout).duplicate, true);
    assert.match(duplicated.stdout, /om_dedup1/);

    // 不同内容 → 不同 key。
    const changed = f.run(["im", "+messages-send", "--chat-id", "oc_retry", "--text", "different"]);
    const changedKey = f.calls.at(-1).args[f.calls.at(-1).args.indexOf("--idempotency-key") + 1];
    assert.notEqual(changedKey, retryKey);

    // 显式传入的 --idempotency-key 被尊重：不注入默认编号。
    f.run(["im", "+messages-send", "--chat-id", "oc_retry", "--text", "same intent", "--idempotency-key", "forced-fresh-key"]);
    const forced = f.calls.findLast((call) => call.args.includes("+messages-send")).args.slice(1);
    assert.equal(forced[forced.indexOf("--idempotency-key") + 1], "forced-fresh-key");
    assert.equal(forced.filter((argument) => argument === "--idempotency-key").length, 1);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});
