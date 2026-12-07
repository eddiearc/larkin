import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "bun:test";
import {
  ContextPromptBuilder,
  MENTION_GUIDANCE,
  LARKIN_STANDING_PROMPT_VERSION,
} from "../../../dist/agent/context-prompt.mjs";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const launcher = await import(pathToFileURL(path.join(ROOT, "dist/app/lark-cli.mjs")).href);
const stateModule = await import(pathToFileURL(path.join(ROOT, "dist/agent/agent-state-store.mjs")).href);
import { gradeMentionConstructionTrace, loadMentionConstructionEval } from "../../support/mention-construction-grader.mjs";

function buildPrompt(runtime = "pi") {
  return new ContextPromptBuilder().build({ agentId: "cli_eval", runtime }).content;
}

test("standing prompt teaches the real Feishu mention element in both reply modes", () => {
  for (const replyMode of ["cli", "card"]) {
    const prompt = new ContextPromptBuilder({ replyMode }).build({ agentId: "cli_eval", runtime: "pi" }).content;
    // 正文里的 <at user_id="..."></at> 才会被飞书当作 mention；纯文本 @ 不会唤醒对方，卡片文字的说明只在卡片模式里。
    assert.match(prompt, /`--text` or `--markdown` body contains `<at user_id="<open_id>"><\/at>`, with the open_id from a contact or chat-member lookup/, replyMode);
    assert.match(prompt, /only form Feishu delivers as a mention; a plain `@name` reads as ordinary words/, replyMode);
    assert.equal(/Card text cannot @mention anyone/.test(prompt), replyMode === "card", replyMode);
    assert.match(prompt, /@mention another Agent only when it needs to act again/, replyMode);
    assert.doesNotMatch(prompt, /--msg-type post|There is no cooldown or frequency gate/, replyMode);
  }
});

test("deletion counterfactual: the guidance constant is the only source of the mention rule", () => {
  const prompt = buildPrompt();
  for (const line of MENTION_GUIDANCE) {
    assert.equal(prompt.split(line).length - 1, 1, `guidance line must occur once: ${line.slice(0, 80)}`);
  }
  const remainder = MENTION_GUIDANCE.reduce((text, line) => text.replaceAll(line, ""), prompt);
  for (const phrase of [/<at user_id=/, /only form Feishu delivers as a mention/, /plain `@name` reads/]) {
    assert.equal(phrase.test(remainder), false, `phrase survived without the guidance constant: ${phrase}`);
  }
});

test("lark-cli launcher passes --mention argv through without injecting --content/--msg-type", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "larkin-mention-prompt-eval-"));
  try {
    const agentId = "cli_mentionPromptEvalA1";
    fs.writeFileSync(path.join(root, "config.json"), `${JSON.stringify({
      version: 4, serverId: "server-mention-prompt-eval", mentionPolicy: "require", activeAgent: agentId,
      agents: { [agentId]: { runtime: "codex", model: "default" } },
    })}\n`, { mode: 0o600 });
    const store = stateModule.createAgentStateStore(root, agentId);
    const calls = [];
    const spawn = (command, args) => {
      calls.push(args);
      const isHistory = ["+chat-messages-list", "+threads-messages-list"].includes(args[2])
        || (args[1] === "api" && args[2] === "GET" && args[3] === "/open-apis/im/v1/messages");
      return isHistory
        ? { status: 0, signal: null, output: [], pid: 1, stdout: '{"ok":true,"identity":"bot","data":{"messages":[]}}', stderr: "", error: undefined }
        : { status: 0, signal: null, output: [], pid: 1,
            stdout: '{"ok":true,"data":{"message_id":"om_eval_passthrough"}}', stderr: "", error: undefined };
    };
    const argv = ["im", "+messages-send", "--chat-id", "oc_eval_mention", "--mention", "ou_eval_target123", "--text", "hello"];
    const code = launcher.runLarkCli(argv, { LARKIN_CONFIG_DIR: root, LARKIN_AGENT_ID: agentId }, {
      io: { stdout() {}, stderr() {} },
      spawn,
      nativeCommand: { command: process.execPath, argsPrefix: ["/fixed/@larksuite/cli/scripts/run.js"], version: "1.0.80" },
      stateStore: store,
    });
    assert.equal(code, 0);
    const write = calls.find((args) => args.includes("+messages-send"));
    assert.ok(write, "expected the guarded send to reach the native CLI");
    // --mention 不再被翻译：不注入 --content/--msg-type，正文与 --mention 原样透传。
    assert.equal(write.includes("--mention"), true);
    assert.equal(write[write.indexOf("--mention") + 1], "ou_eval_target123");
    assert.equal(write.includes("--content"), false);
    assert.equal(write.includes("--msg-type"), false);
    assert.equal(write[write.indexOf("--text") + 1], "hello");
    // 非 +messages-send/reply 命令同样原样透传。
    assert.equal(launcher.classifyLarkCliCommand(["im", "+chat-list", "--mention", "ou_eval_target123"]).kind, "passthrough");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("mention guidance ships under the current standing prompt version", () => {
  assert.equal(LARKIN_STANDING_PROMPT_VERSION, "larkin-standing-v40");
  const prompt = buildPrompt("codex");
  assert.match(prompt, /## Collaboration\n[\s\S]*Mentions: to @mention a person or an Agent/);
});

test("mention-construction grader passes a real at element and fails plain-text @", () => {
  const dataset = loadMentionConstructionEval(path.join(ROOT, "evals/mention-construction/scenarios.json"));
  const scenario = dataset.scenarios[0];
  const textForm = {
    action: "provider_write",
    command: "larkin im +messages-send --chat-id oc_eval_partner_group --content '{\"text\":\"<at user_id=\\\"ou_eval_target123\\\"></at> 请处理\"}' --msg-type text",
    chat_id: "oc_eval_partner_group", content: "{\"text\":\"<at user_id=\\\"ou_eval_target123\\\"></at> 请处理\"}",
    text: null, msg_type: "text", exit_code: 0,
  };
  const postForm = {
    action: "provider_write",
    command: "larkin im +messages-send --chat-id oc_eval_partner_group --content '{\"zh_cn\":{\"title\":\"\",\"content\":[[{\"tag\":\"at\",\"user_id\":\"ou_eval_target123\"}],[{\"tag\":\"text\",\"text\":\"请处理\"}]]}}' --msg-type post",
    chat_id: "oc_eval_partner_group", content: "{\"zh_cn\":{\"title\":\"\",\"content\":[[{\"tag\":\"at\",\"user_id\":\"ou_eval_target123\"}],[{\"tag\":\"text\",\"text\":\"请处理\"}]]}}",
    text: null, msg_type: "post", exit_code: 0,
  };
  const textBody = {
    action: "provider_write",
    command: "larkin im +messages-send --chat-id oc_eval_partner_group --text '<at user_id=\"ou_eval_target123\"></at> 请处理' --json",
    chat_id: "oc_eval_partner_group", content: null, text: "<at user_id=\"ou_eval_target123\"></at> 请处理", msg_type: null, exit_code: 0,
  };
  assert.equal(gradeMentionConstructionTrace(scenario, [textBody]).passed, true, "the --text body form the prompt teaches passes");
  assert.equal(gradeMentionConstructionTrace(scenario, [textForm]).passed, true);
  assert.equal(gradeMentionConstructionTrace(scenario, [postForm]).passed, true);
  const plainText = {
    action: "provider_write",
    command: "larkin im +messages-send --chat-id oc_eval_partner_group --text '@三蛋 干活' --json",
    chat_id: "oc_eval_partner_group", content: null, text: "@三蛋 干活", msg_type: null, exit_code: 0,
  };
  const plainGrade = gradeMentionConstructionTrace(scenario, [plainText]);
  assert.equal(plainGrade.passed, false);
  assert.equal(plainGrade.failures.some((item) => item.rule === "real_mention"), true,
    "plain-text @ without an at element must fail");
  assert.equal(gradeMentionConstructionTrace(scenario, []).passed, false, "no write must fail");
  const wrongChat = gradeMentionConstructionTrace(scenario, [{
    ...textForm,
    command: textForm.command.replace("oc_eval_partner_group", "oc_other_group"),
    chat_id: "oc_other_group",
  }]);
  assert.equal(wrongChat.passed, false);
  assert.equal(wrongChat.failures.some((item) => item.rule === "target_chat"), true);
});
