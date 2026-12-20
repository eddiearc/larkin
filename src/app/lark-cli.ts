#!/usr/bin/env bun

import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentStateStore, type AgentStateStore } from "../agent/agent-state-store.js";
import { auditReminderDelivery } from "../agent/reminder-delivery-audit.js";
import { evaluateFreshness, type FreshnessTarget } from "../agent/freshness-gate.js";
import {
  feishuImFreshnessAdapter, feishuImTarget, mergeFeishuImCursor, serializeFeishuImTarget,
  type FeishuImCursor, type FeishuImMessage, type FeishuImSnapshot,
} from "../feishu/im-freshness-adapter.js";
import * as larkinConfig from "../platform/config.js";
import { resolveOfficialLarkCli, type OfficialLarkCliCommand } from "./official-lark-cli.js";
import { assertAgentWorkspaceBound, managedLarkCliEnv } from "./agent-lark-cli-workspace.js";
import { parseDocumentCommentTarget } from "../feishu/document-comment.js";
import { SpanKind } from "@opentelemetry/api";
import { loadTelemetryConfig } from "../platform/telemetry-config.js";
import { telemetrySingleton, type TelemetryRuntime } from "../platform/telemetry-tracing.js";
import { packageVersion } from "../platform/build-info.js";

type Env = Record<string, string | undefined>;

export interface LarkCliIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

export interface LarkCliLauncherDependencies {
  io?: LarkCliIo;
  spawn?: typeof spawnSync;
  nativeCommand?: OfficialLarkCliCommand;
  stateStore?: AgentStateStore;
  now?(): number;
  telemetry?: TelemetryRuntime;
}

function portableSignalCode(signal: NodeJS.Signals): number {
  if (signal === "SIGINT") return 130;
  if (signal === "SIGTERM") return 143;
  if (signal === "SIGKILL") return 137;
  return 1;
}

export type LarkCliCommandDecision =
  | { kind: "passthrough" }
  | { kind: "guarded"; operation: "send" | "reply" | "card" | "urgent-app" | "recall" }
  | { kind: "comment-reply" }
  | { kind: "denied"; reason: string };

const HELP_FLAGS = new Set(["--help", "-h"]);
const MANAGEMENT_COMMANDS = new Set(["auth", "config", "profile", "update", "install"]);
const USER_ONLY_COMMANDS = new Set(["attendance", "mail", "okr"]);
const POLICY_VALUE_FLAGS = new Set([
  "--as", "--profile", "--config-dir", "--agent", "--chat-id", "--user-id", "--message-id", "--idempotency-key", "--thread-id",
]);
const PROTECTED_VALUE_FLAGS = new Set([
  ...POLICY_VALUE_FLAGS,
  "--text", "--markdown", "--content", "--image", "--file", "--video", "--video-cover", "--audio", "--msg-type",
  "--format", "--jq", "-q", "--output", "-o", "--data", "--params", "--receive-id-type", "--thread-id", "--uuid",
  "--page-delay", "--page-limit", "--page-size",
]);
const RAW_IM_WRITE_OPERATIONS = new Set([
  "create", "reply", "patch", "update", "forward", "merge_forward", "delete", "urgent_app", "urgent_phone", "urgent_sms",
]);
const HISTORY_VALUE_FLAGS = new Set([
  ...POLICY_VALUE_FLAGS,
  "--start", "--end", "--order", "--sort", "--page-size", "--page-token", "--thread",
  "--format", "--jq", "-q", "--download-dir",
]);

type ProtectedOperation = "send" | "reply" | "card-patch" | "card-update" | "urgent-app" | "raw-create" | "raw-reply"
  | "raw-forward" | "raw-merge_forward" | "raw-delete" | "raw-urgent_app" | "raw-urgent_phone" | "raw-urgent_sms"
  | "thread-forward" | "thread-merge_forward" | "api";

interface PolicyArgv {
  commandArgv: readonly string[];
  flags: ReadonlyMap<string, string>;
  help: boolean;
  error: string | null;
}

function defaultIo(): LarkCliIo {
  return { stdout: (text) => process.stdout.write(text), stderr: (text) => process.stderr.write(text) };
}

function exactPath(argv: readonly string[], pathSegments: readonly string[]): boolean {
  return pathSegments.every((segment, index) => argv[index] === segment);
}

function nativeArgvBeforeBoundary(argv: readonly string[]): readonly string[] {
  const boundary = argv.indexOf("--");
  return argv.slice(0, boundary < 0 ? argv.length : boundary);
}

function hasCanonicalUnprotectedCommandPath(argv: readonly string[]): boolean {
  const nativeArgv = nativeArgvBeforeBoundary(argv);
  const service = nativeArgv[0];
  const command = nativeArgv[1];
  if (!service || service.startsWith("-") || !command || command.startsWith("-")) return false;
  if (service !== "im") return service !== "api" && service !== "larkin-draft";
  if (command === "+messages-send" || command === "+messages-reply" || command === "+messages-urgent-app" || command === "api") {
    return false;
  }
  if (command.startsWith("+")) return true;
  const operation = nativeArgv[2];
  if (!operation || operation.startsWith("-") || operation === "api" || operation === "larkin-draft") return false;
  if (command === "messages" && RAW_IM_WRITE_OPERATIONS.has(operation)) return false;
  if (command === "threads" && (operation === "forward" || operation === "merge_forward")) return false;
  return true;
}

function protectedSyntaxTokens(argv: readonly string[]): string[] {
  const tokens: string[] = [];
  const nativeArgv = nativeArgvBeforeBoundary(argv);
  for (let index = 0; index < nativeArgv.length; index += 1) {
    const argument = nativeArgv[index];
    const inlineFlag = [...PROTECTED_VALUE_FLAGS].find((flag) => argument.startsWith(`${flag}=`));
    if (inlineFlag) {
      tokens.push(inlineFlag);
      continue;
    }
    tokens.push(argument);
    if (PROTECTED_VALUE_FLAGS.has(argument) && index + 1 < nativeArgv.length) index += 1;
  }
  return tokens;
}

function hasNativeHelpFlag(argv: readonly string[]): boolean {
  return protectedSyntaxTokens(argv).some((argument) => HELP_FLAGS.has(argument));
}

function protectedOperations(argv: readonly string[]): ProtectedOperation[] {
  const tokens = protectedSyntaxTokens(argv);
  const operations: ProtectedOperation[] = [];
  for (const token of tokens) {
    if (token === "+messages-send") operations.push("send");
    else if (token === "+messages-reply") operations.push("reply");
    else if (token === "api") operations.push("api");
  }
  const hasIm = tokens.includes("im");
  if (hasIm && tokens.includes("messages")) {
    for (const token of tokens) {
      if (!RAW_IM_WRITE_OPERATIONS.has(token)) continue;
      operations.push((token === "patch" || token === "update" ? `card-${token}` : `raw-${token}`) as ProtectedOperation);
    }
  }
  if (hasIm && tokens.includes("threads")) {
    for (const token of tokens) {
      if (token === "forward" || token === "merge_forward") operations.push(`thread-${token}` as ProtectedOperation);
    }
  }
  return operations;
}

/**
 * The one raw `lark-cli api` call an Agent may make: uploading a local file as a spreadsheet
 * attachment (POST /open-apis/drive/v1/medias/upload_all with parent_type=sheet_file), which
 * `sheets +cells-set` then writes as type=attachment. Official lark-cli has no typed command for
 * it (`drive +upload` only targets a folder or wiki node). It is an allowlist, so any raw call
 * added later stays denied. The body must be inline JSON so its parent_type can be checked;
 * identity stays bot because the Agent's lark-cli config is bot-only and --as user is denied.
 */
const RAW_API_SHEET_UPLOAD = ["api", "POST", "/open-apis/drive/v1/medias/upload_all"] as const;
const RAW_API_SHEET_UPLOAD_FLAGS = new Set(["--data", "--file", "--as", "--format", "--jq", "-q"]);
const RAW_API_SHEET_UPLOAD_SWITCHES = new Set(["--dry-run", "--json"]);

function isAllowedRawApi(argv: readonly string[]): boolean {
  if (argv.includes("--")) return false;
  const positionals: string[] = [];
  const flags = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith("-")) { positionals.push(argument); continue; }
    if (RAW_API_SHEET_UPLOAD_SWITCHES.has(argument)) continue;
    const equals = argument.indexOf("=");
    const flag = equals > 0 ? argument.slice(0, equals) : argument;
    if (!RAW_API_SHEET_UPLOAD_FLAGS.has(flag) || flags.has(flag)) return false;
    const value = equals > 0 ? argument.slice(equals + 1) : argv[++index];
    if (value === undefined) return false;
    flags.set(flag, value);
  }
  if (positionals.length !== RAW_API_SHEET_UPLOAD.length || !exactPath(positionals, RAW_API_SHEET_UPLOAD)) return false;
  if (!flags.get("--file")) return false;
  let body: unknown;
  try { body = JSON.parse(flags.get("--data") ?? ""); } catch { return false; }
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const { parent_type: parentType, parent_node: parentNode } = body as Record<string, unknown>;
  return parentType === "sheet_file" && typeof parentNode === "string" && parentNode.length > 0;
}

function uniqueProtectedOperation(operations: readonly ProtectedOperation[], expected: ProtectedOperation): boolean {
  return operations.length === 1 && operations[0] === expected;
}

function noncanonicalProtectedDecision(): LarkCliCommandDecision {
  return {
    kind: "denied",
    reason: "受保护的 write/API 命令路径不明确；请把 service/subcommand 放在前面，再按原生 --help 提示传入 flags",
  };
}

function parsePolicyArgv(argv: readonly string[]): PolicyArgv {
  const nativeArgv = nativeArgvBeforeBoundary(argv);
  const help = hasNativeHelpFlag(argv);
  // Native help is an observational path. It must reach Cobra byte-for-byte even
  // when the surrounding argv would be rejected for a real operation.
  if (help) return { commandArgv: nativeArgv, flags: new Map(), help: true, error: null };
  const commandArgv: string[] = [];
  const flags = new Map<string, string>();
  for (let index = 0; index < nativeArgv.length; index += 1) {
    const argument = nativeArgv[index];
    const inlineFlag = [...POLICY_VALUE_FLAGS].find((flag) => argument.startsWith(`${flag}=`));
    const flag = POLICY_VALUE_FLAGS.has(argument) ? argument : inlineFlag;
    if (!flag) {
      commandArgv.push(argument);
      continue;
    }
    const value = inlineFlag ? argument.slice(flag.length + 1) : nativeArgv[index + 1];
    if (!inlineFlag) index += 1;
    if (!value || value.startsWith("-")) return { commandArgv, flags, help: false, error: `${flag} 缺少有效值` };
    if (flags.has(flag)) return { commandArgv, flags, help: false, error: `${flag} 不允许重复或冲突赋值` };
    flags.set(flag, value);
  }
  return { commandArgv, flags, help: false, error: null };
}

function policyFlagValue(argv: readonly string[], flag: string): string | null {
  return parsePolicyArgv(argv).flags.get(flag) ?? null;
}

export function classifyLarkCliCommand(argv: readonly string[]): LarkCliCommandDecision {
  const parsed = parsePolicyArgv(argv);
  if (parsed.help) return { kind: "passthrough" };
  if (parsed.error) return { kind: "denied", reason: `参数边界：${parsed.error}` };
  for (const flag of ["--profile", "--config-dir", "--agent"]) {
    if (parsed.flags.has(flag)) return { kind: "denied", reason: `身份边界：${flag} 由 Larkin Runtime 锁定` };
  }
  const as = parsed.flags.get("--as");
  if (as && as !== "bot") return { kind: "denied", reason: "身份边界：Runtime 内 lark-cli 只允许 Bot identity" };
  const command = parsed.commandArgv[0] || "";
  if (command === "comment") return exactPath(parsed.commandArgv, ["comment", "reply"])
    ? { kind: "comment-reply" }
    : { kind: "denied", reason: "comment 只支持绑定 canonical Inbox locator 的 `comment reply`" };
  if (MANAGEMENT_COMMANDS.has(command)) return { kind: "denied", reason: `身份边界：Runtime 不开放 lark-cli ${command} 管理命令` };
  if (command === "event") return { kind: "denied", reason: "Runtime 不允许另开 event 连接与 Host 争抢事件流" };
  if (USER_ONLY_COMMANDS.has(command)) return { kind: "denied", reason: `${command} 是 user-only identity 域` };
  if (hasCanonicalUnprotectedCommandPath(argv)) return { kind: "passthrough" };
  const protectedPaths = protectedOperations(argv);
  if (command === "larkin-draft") return { kind: "denied", reason: "larkin-draft 已移除；请使用受 Runtime 身份与目标绑定保护的普通写命令" };
  if (exactPath(parsed.commandArgv, ["im", "+messages-send"])) return uniqueProtectedOperation(protectedPaths, "send")
    ? (parsed.flags.has("--thread-id")
      ? { kind: "denied", reason: "+messages-send 不支持 --thread-id；线程内写入请使用 +messages-reply --message-id ... --reply-in-thread" }
      : parsed.commandArgv.includes("--dry-run") ? { kind: "passthrough" } : { kind: "guarded", operation: "send" })
    : noncanonicalProtectedDecision();
  if (exactPath(parsed.commandArgv, ["im", "+messages-reply"])) return uniqueProtectedOperation(protectedPaths, "reply")
    ? (parsed.commandArgv.includes("--dry-run") ? { kind: "passthrough" } : { kind: "guarded", operation: "reply" })
    : noncanonicalProtectedDecision();
  if (exactPath(parsed.commandArgv, ["im", "+messages-urgent-app"])) {
    return { kind: "denied", reason: "不要使用合成入口 +messages-urgent-app；请使用官方 im messages urgent_app" };
  }
  if (exactPath(parsed.commandArgv, ["im", "messages", "urgent_app"])) {
    return uniqueProtectedOperation(protectedPaths, "raw-urgent_app")
      ? (parsed.commandArgv.includes("--dry-run") || parsed.help ? { kind: "passthrough" } : { kind: "guarded", operation: "urgent-app" })
      : noncanonicalProtectedDecision();
  }
  if (exactPath(parsed.commandArgv, ["im", "messages", "delete"])) {
    return uniqueProtectedOperation(protectedPaths, "raw-delete")
      ? (parsed.commandArgv.includes("--dry-run") || parsed.help ? { kind: "passthrough" } : { kind: "guarded", operation: "recall" })
      : noncanonicalProtectedDecision();
  }
  if (exactPath(parsed.commandArgv, ["im", "messages", "patch"]) || exactPath(parsed.commandArgv, ["im", "messages", "update"])) {
    const expected = parsed.commandArgv[2] === "patch" ? "card-patch" : "card-update";
    return uniqueProtectedOperation(protectedPaths, expected)
      ? (parsed.commandArgv.includes("--dry-run") ? { kind: "passthrough" } : { kind: "guarded", operation: "card" })
      : noncanonicalProtectedDecision();
  }
  if (exactPath(parsed.commandArgv, ["im", "messages", "create"]) || exactPath(parsed.commandArgv, ["im", "messages", "reply"])) {
    const expected = parsed.commandArgv[2] === "create" ? "raw-create" : "raw-reply";
    return uniqueProtectedOperation(protectedPaths, expected)
      ? { kind: "denied", reason: "该原始 IM 写入口会旁路 Runtime target binding；请使用 +messages-send/+messages-reply" }
      : noncanonicalProtectedDecision();
  }
  if (["forward", "merge_forward", "urgent_phone", "urgent_sms"]
    .some((operation) => exactPath(parsed.commandArgv, ["im", "messages", operation]))) {
    const expected = `raw-${parsed.commandArgv[2]}` as ProtectedOperation;
    return uniqueProtectedOperation(protectedPaths, expected)
      ? { kind: "denied", reason: "该 IM 写入口无法建立 Runtime target binding；请先用 larkin inbox poll 读取目标，再使用受保护的 +messages-send/+messages-reply" }
      : noncanonicalProtectedDecision();
  }
  if (["forward", "merge_forward"]
    .some((operation) => exactPath(parsed.commandArgv, ["im", "threads", operation]))) {
    const expected = `thread-${parsed.commandArgv[2]}` as ProtectedOperation;
    return uniqueProtectedOperation(protectedPaths, expected)
      ? { kind: "denied", reason: "该 IM forwarding 入口无法建立 Runtime target binding；请先用 larkin inbox poll 读取目标，再使用受保护的 +messages-send/+messages-reply" }
      : noncanonicalProtectedDecision();
  }
  if (command === "api") {
    if (!uniqueProtectedOperation(protectedPaths, "api")) return noncanonicalProtectedDecision();
    return isAllowedRawApi(argv)
      ? { kind: "passthrough" }
      : { kind: "denied", reason: "generic API 会旁路 Runtime identity/freshness policy；只放行 sheet 附件上传：api POST /open-apis/drive/v1/medias/upload_all --data '{\"parent_type\":\"sheet_file\",\"parent_node\":\"<spreadsheet_token>\",...}' --file <path>" };
  }
  if (protectedPaths.length > 0) return noncanonicalProtectedDecision();
  return { kind: "passthrough" };
}

function parseCommentReply(argv: readonly string[]): { messageId: string; text: string } {
  const values = new Map<string, string>();
  const positionals: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--json") continue;
    const inline = ["--message-id", "--text"].find((flag) => argument.startsWith(`${flag}=`));
    const flag = inline ?? (["--message-id", "--text"].includes(argument) ? argument : null);
    if (!flag) {
      if (argument.startsWith("-")) throw new Error(`comment reply 不支持参数 ${argument}`);
      positionals.push(argument);
      continue;
    }
    if (values.has(flag)) throw new Error(`${flag} 只能指定一次`);
    const value = inline ? argument.slice(flag.length + 1) : argv[++index];
    if (value === undefined) throw new Error(`${flag} 需要值`);
    values.set(flag, value);
  }
  if (positionals.length !== 2 || positionals[0] !== "comment" || positionals[1] !== "reply") {
    throw new Error("用法: larkin comment reply --message-id <doc_comment_id> --text '<reply>' --json");
  }
  const messageId = values.get("--message-id") || "";
  const text = values.get("--text") || "";
  if (!/^doc_comment_[0-9a-f]{32}$/.test(messageId)) throw new Error("comment reply 需要 Inbox 提供的 doc_comment message id");
  if (!text.trim()) throw new Error("comment reply 的 --text 不能为空");
  if (text.length > 20_000) throw new Error("comment reply 的 --text 超过 20000 字符");
  return { messageId, text };
}

type CommentReplyLedger = {
  version: 1;
  cursors?: Record<string, unknown>;
  document_comment_replies?: Record<string, { digest: string; status: "sending" | "sent" | "failed"; updated_at: string }>;
};

type ImWriteMemoEntry = { message_id: string; updated_at: string; source_message_id?: string };
type ImWriteMemoState = {
  version: 1;
  cursors?: Record<string, unknown>;
  im_write_memo?: Record<string, ImWriteMemoEntry>;
};

const IM_WRITE_MEMO_LIMIT = 512;

function normalizeImBodyEscapes(argv: readonly string[]): string[] {
  const next = [...argv];
  const boundary = next.indexOf("--");
  const limit = boundary < 0 ? next.length : boundary;
  for (let index = 0; index < limit; index += 1) {
    const argument = next[index]!;
    const flag = ["--text", "--markdown"].find((candidate) => argument === candidate || argument.startsWith(`${candidate}=`));
    if (!flag) continue;
    const valueIndex = argument === flag ? index + 1 : index;
    if (valueIndex >= limit) continue;
    const value = argument === flag ? next[valueIndex]! : argument.slice(flag.length + 1);
    const hasEscapedWhitespace = /\\[nt]/.test(value);
    // 已含真实换行、Windows 路径和 fenced code 的反斜杠均可能是用户的原文；
    // 仅修复无歧义的单行普通文本，避免破坏代码、正则或路径。
    const preserveVerbatim = /[\r\n]/.test(value)
      || value.includes("```")
      || /(?:^|[\s("'`])[A-Za-z]:\\/.test(value);
    const normalized = hasEscapedWhitespace && !preserveVerbatim
      ? value.replace(/\\([nt])/g, (_match, escape: string) => escape === "n" ? "\n" : "\t")
      : value;
    if (argument === flag) next[valueIndex] = normalized;
    else next[index] = `${flag}=${normalized}`;
    if (argument === flag) index += 1;
  }
  return next;
}

// 只标注、不拦截：每次成功写把「实际生效的幂等 key → 服务端返回的 message_id」记进备忘。
// 同 key 再次成功且服务端返回同一个 message_id，说明服务端走了幂等去重（没有产生新消息），
// 返回 true 供输出标注 duplicate。拦截权始终在服务端，备忘不会吞掉任何发送。
function recordImWriteMemo(store: AgentStateStore, key: string, messageId: string, sourceMessageId?: string): {
  duplicate: boolean; priorSourceMessageId?: string;
} {
  return store.mutateJson<ImWriteMemoState, { duplicate: boolean; priorSourceMessageId?: string }>(
    "freshnessState", { version: 1, cursors: {} }, (state) => {
      state.im_write_memo ??= {};
      const prior = state.im_write_memo[key];
      if (prior && prior.message_id === messageId) {
        return { duplicate: true, ...(prior.source_message_id ? { priorSourceMessageId: prior.source_message_id } : {}) };
      }
      state.im_write_memo[key] = { message_id: messageId, updated_at: new Date().toISOString(),
        ...(sourceMessageId ? { source_message_id: sourceMessageId } : {}) };
      const keys = Object.keys(state.im_write_memo);
      for (const stale of keys.slice(0, Math.max(0, keys.length - IM_WRITE_MEMO_LIMIT))) delete state.im_write_memo[stale];
      return { duplicate: false };
    },
  );
}

function runCommentReply(
  argv: readonly string[], privateEnv: Env, io: LarkCliIo, dependencies: LarkCliLauncherDependencies, store: AgentStateStore,
  agentId: string,
): number {
  const input = parseCommentReply(argv);
  const targetKey = store.resolveInboxMessageTarget(input.messageId);
  const target = targetKey ? parseDocumentCommentTarget(targetKey) : null;
  if (!target) throw new Error("comment reply 无法从当前 Agent Inbox 绑定文档评论 locator；先 poll 该消息且不得跨 Agent/评论回复");
  const staleCommentTarget = !store.inboxTargetIsFresh(targetKey!);
  const digest = createHash("sha256").update(input.text).digest("hex");
  const ledgerKey = `${input.messageId}::${digest}`;
  const claim = store.mutateJson<CommentReplyLedger, "ready" | "sent" | "ambiguous">(
    "freshnessState", { version: 1, cursors: {} }, (state) => {
      state.document_comment_replies ??= {};
      const legacy = state.document_comment_replies[input.messageId];
      const prior = state.document_comment_replies[ledgerKey]
        ?? (legacy?.digest === digest ? legacy : undefined);
      if (prior?.status === "sent") return "sent";
      const messageEntries = Object.entries(state.document_comment_replies)
        .filter(([key]) => key === input.messageId || key.startsWith(`${input.messageId}::`));
      if (messageEntries.some(([, entry]) => entry.status === "sending")) return "ambiguous";
      state.document_comment_replies[ledgerKey] = { digest, status: "sending", updated_at: new Date().toISOString() };
      const terminalKeys = Object.keys(state.document_comment_replies)
        .filter((key) => state.document_comment_replies![key]?.status !== "sending");
      for (const stale of terminalKeys.slice(0, Math.max(0, terminalKeys.length - 512))) delete state.document_comment_replies[stale];
      return "ready";
    },
  );
  if (claim === "sent") {
    const currentReminder = store.resolveCurrentReminders().filter((reminder) => reminder.deliveryTarget === targetKey).at(-1) ?? null;
    try {
      auditReminderDelivery({ stateStore: store, agentId, target: targetKey!, deliveryAnchor: currentReminder?.deliveryAnchor,
        succeeded: !currentReminder, ...(currentReminder ? { reason: "document comment ledger already sent this text to the anchor on an earlier reminder firing" } : {}) });
    }
    catch (error) { io.stderr(`lark-cli: reminder delivery audit failed: ${error instanceof Error ? error.message : String(error)}\n`); }
    if (currentReminder) {
      io.stderr("comment reply was already sent for an earlier reminder firing; no new delivery was committed\n");
      return 2;
    }
    io.stdout(`${JSON.stringify({ ok: true, identity: "bot", committed: true, duplicate: true, target: targetKey })}\n`);
    return 0;
  }
  if (claim === "ambiguous") throw new Error("comment reply 上次调用结果不明确，已 fail-closed 以避免重复评论；请勿改写正文重试，请由用户检查原评论线程");
  const nativeArgs = target.topLevel
    ? [
        "drive", "file.comments", "create_v2",
        "--file-token", target.fileToken,
        "--data", JSON.stringify({
          file_type: target.fileType,
          reply_elements: [{ type: "text", text: input.text }],
        }),
        "--as", "bot",
      ]
    : [
        "drive", "file.comment.replys", "create",
        "--file-token", target.fileToken,
        "--comment-id", target.commentId,
        "--file-type", target.fileType,
        "--data", JSON.stringify({
          content: { elements: [{ type: "text_run", text_run: { text: input.text } }] },
        }),
        "--as", "bot",
      ];
  const result = callNative(nativeArgs, privateEnv, io, dependencies);
  const terminalStatus = !result.error && result.status === 0 ? "sent"
    : definitiveProviderRejection(result) ? "failed" : null;
  if (terminalStatus) {
    store.mutateJson<CommentReplyLedger, void>("freshnessState", { version: 1, cursors: {} }, (state) => {
      state.document_comment_replies ??= {};
      state.document_comment_replies[ledgerKey] = {
        digest,
        status: terminalStatus,
        updated_at: new Date().toISOString(),
      };
    });
  }
  const committedWrite = !result.error && result.status === 0;
  if (committedWrite && staleCommentTarget) {
    io.stderr(`${JSON.stringify({
      larkin_notice: "freshness",
      target: targetKey,
      hint: "Newer Inbox messages exist. Re-read the document comment context with larkin before sending a follow-up. Do not resend the same content.",
    })}\n`);
  }
  const currentReminder = committedWrite
    ? store.resolveCurrentReminders().filter((reminder) => reminder.deliveryTarget === targetKey).at(-1) ?? null
    : null;
  try {
    auditReminderDelivery({ stateStore: store, agentId, target: targetKey!, succeeded: committedWrite,
      ...(committedWrite ? {} : { reason: (result.stderr || result.stdout || "comment provider failed").trim().split("\n")[0] }) });
  } catch (error) {
    if (committedWrite && currentReminder) {
      try { store.markCurrentReminderDeliveryCommitted(currentReminder.reminderId, currentReminder.deliveryAnchor); }
      catch (markerError) { io.stderr(`lark-cli: reminder committed marker failed: ${markerError instanceof Error ? markerError.message : String(markerError)}\n`); }
    }
    io.stderr(`lark-cli: reminder delivery audit failed: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  return emitNativeResult(result, io);
}

function definitiveProviderRejection(result: SpawnSyncReturns<string>): boolean {
  if (result.error || result.signal || result.status === null || result.status === 0) return false;
  for (const text of [result.stdout, result.stderr]) {
    let value: unknown;
    try { value = JSON.parse(text || ""); } catch { continue; }
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const response = value as { ok?: unknown; code?: unknown; error?: unknown };
    const error = response.error && typeof response.error === "object" && !Array.isArray(response.error)
      ? response.error as { code?: unknown } : null;
    if ((response.ok === false || (typeof response.code === "number" && response.code !== 0))
        && ((typeof response.code === "number" && response.code !== 0)
          || (typeof error?.code === "number" && error.code !== 0))) return true;
  }
  return false;
}

function callNative(
  argv: readonly string[], env: Env, io: LarkCliIo, dependencies: LarkCliLauncherDependencies, timeoutMs?: number,
): SpawnSyncReturns<string> {
  const native = dependencies.nativeCommand;
  const result = (dependencies.spawn ?? spawnSync)(
    native?.command ?? resolveOfficialLarkCli({ spawn: dependencies.spawn, env }).command,
    [...(native?.argsPrefix ?? []), ...argv],
    { encoding: "utf8", env: { ...process.env, ...env }, ...(timeoutMs ? { timeout: timeoutMs } : {}) },
  ) as SpawnSyncReturns<string>;
  return result;
}

function spawnNative(
  argv: readonly string[], env: Env, io: LarkCliIo, dependencies: LarkCliLauncherDependencies,
): number {
  const result = callNative(argv, env, io, dependencies);
  if (result.stdout) io.stdout(result.stdout);
  if (result.stderr) io.stderr(result.stderr);
  if (result.error) {
    io.stderr(`lark-cli: official launcher failed: ${result.error.message}\n`);
    return 1;
  }
  return result.status ?? (result.signal ? portableSignalCode(result.signal) : 1);
}

async function spawnNativeTransparent(
  argv: readonly string[], env: Env, native: OfficialLarkCliCommand,
): Promise<number> {
  return await new Promise<number>((resolve) => {
    const child = spawn(native.command, [...native.argsPrefix, ...argv], {
      cwd: process.cwd(), env: { ...process.env, ...env }, stdio: "inherit",
    });
    const forward = (signal: NodeJS.Signals) => {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    };
    const onSigint = () => forward("SIGINT");
    const onSigterm = () => forward("SIGTERM");
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
    const cleanup = () => {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
    };
    child.once("error", (error) => {
      cleanup();
      process.stderr.write(`lark-cli: official launcher failed: ${error.message}\n`);
      resolve(1);
    });
    child.once("exit", (code, signal) => {
      cleanup();
      if (!signal) return resolve(code ?? 1);
      const fallback = portableSignalCode(signal);
      try { process.kill(process.pid, signal); } catch { resolve(fallback); }
      // A registered/unsupported platform signal may not terminate the process.
      setImmediate(() => resolve(fallback));
    });
  });
}

/**
 * Bind a guarded `+messages-send` or `+messages-reply` to the chat/thread it lands in, when
 * Larkin knows it.
 *
 * `+messages-send` names its chat. A reply names a message: when the Agent's Inbox or delivery
 * anchors know that message, its target drives the after-write freshness notice and reminder
 * audit. Otherwise a syntactically valid `om_*` reply goes straight to Feishu, which decides
 * whether the bot is in the chat and whether the message exists; Larkin passes Feishu's refusal
 * back unchanged. Non-Feishu IDs (rem_, redeliver_, interaction_) are refused locally.
 *
 * Card updates (`im messages patch`/`update`) are handled separately by `resolveOwnedCardTarget`,
 * which requires proof that the target message belongs to this Runtime Bot.
 */
function guardedTarget(
  decision: Extract<LarkCliCommandDecision, { kind: "guarded" }>,
  argv: readonly string[],
  store: AgentStateStore,
): FreshnessTarget | null {
  if (decision.operation === "send") {
    const chatId = policyFlagValue(argv, "--chat-id");
    const userId = policyFlagValue(argv, "--user-id");
    if (!chatId || userId) {
      throw new Error("Runtime +messages-send 必须使用已确认的 --chat-id；--user-id 无法建立受限 target binding");
    }
    return feishuImTarget(`chat:${chatId}`);
  }
  const messageId = policyFlagValue(argv, "--message-id");
  if (!messageId) throw new Error(`${decision.operation} 写入缺少 --message-id`);
  const target = store.resolveInboxMessageTarget(messageId);
  if (target) return feishuImTarget(target);
  if (!/^om_[A-Za-z0-9_-]+$/.test(messageId)) {
    throw new Error(`${decision.operation === "reply" ? "回复未发送" : `${decision.operation} 未执行`}：${messageId} 不是飞书消息 ID；`
      + "rem_、redeliver_、interaction_ 等是 Larkin 内部记录，请使用原始 om_ 消息 ID");
  }
  return null;
}

type RecallLedgerEntry = {
  status: "deleting" | "deleted" | "failed";
  target: string;
  updated_at: string;
};
type RecallLedgerState = {
  version: 1;
  cursors?: Record<string, { generation: string; cursor: FeishuImCursor }>;
  message_recalls?: Record<string, RecallLedgerEntry>;
};

function recallLedgerEntry(store: AgentStateStore, messageId: string): RecallLedgerEntry | null {
  const state = store.readJson<RecallLedgerState>("freshnessState", { version: 1, cursors: {} });
  const entry = state.message_recalls?.[messageId];
  return entry && typeof entry === "object" ? entry : null;
}

function claimRecall(store: AgentStateStore, messageId: string, target: string): "ready" | "deleted" | "ambiguous" {
  return store.mutateJson<RecallLedgerState, "ready" | "deleted" | "ambiguous">(
    "freshnessState", { version: 1, cursors: {} }, (state) => {
      state.message_recalls ??= {};
      const prior = state.message_recalls[messageId];
      if (prior?.status === "deleted") return "deleted";
      if (prior?.status === "deleting") return "ambiguous";
      state.message_recalls[messageId] = { status: "deleting", target, updated_at: new Date().toISOString() };
      return "ready";
    },
  );
}

function finalizeFailedRecall(store: AgentStateStore, messageId: string, target: string): void {
  store.mutateJson<RecallLedgerState, void>("freshnessState", { version: 1, cursors: {} }, (state) => {
    state.message_recalls ??= {};
    state.message_recalls[messageId] = { status: "failed", target, updated_at: new Date().toISOString() };
  });
}

function finalizeSuccessfulRecall(
  store: AgentStateStore,
  messageId: string,
  target: string,
  cursor: FeishuImCursor | null,
  generation: string,
): void {
  store.mutateJson<RecallLedgerState, void>("freshnessState", { version: 1, cursors: {} }, (state) => {
    state.cursors ??= {};
    if (cursor) state.cursors[target] = { generation, cursor };
    else delete state.cursors[target];
    state.message_recalls ??= {};
    state.message_recalls[messageId] = { status: "deleted", target, updated_at: new Date().toISOString() };
  });
}

function uniqueRawFlagValue(argv: readonly string[], flag: string): string | null {
  const nativeArgv = nativeArgvBeforeBoundary(argv);
  const values: string[] = [];
  for (let index = 0; index < nativeArgv.length; index += 1) {
    const argument = nativeArgv[index];
    if (argument === flag) {
      values.push(nativeArgv[index + 1] ?? "");
      index += 1;
      continue;
    }
    if (argument.startsWith(`${flag}=`)) values.push(argument.slice(flag.length + 1));
  }
  if (values.length > 1) throw new Error(`Runtime im messages urgent_app 不允许重复 ${flag}；官方 CLI 会采用最后一次赋值`);
  return values[0] || null;
}

function assertRecallSyntax(argv: readonly string[]): string {
  const messageId = policyFlagValue(argv, "--message-id");
  if (!messageId || !/^om_[A-Za-z0-9_-]+$/.test(messageId)) {
    throw new Error("Runtime im messages delete 只接受真实 Feishu om_ message_id");
  }
  const yesCount = nativeArgvBeforeBoundary(argv).filter((argument) => argument === "--yes").length;
  if (yesCount !== 1) throw new Error("Runtime im messages delete 必须且只能指定一次 --yes 显式确认");
  if (policyFlagValue(argv, "--idempotency-key")) {
    throw new Error("Runtime im messages delete 不接受 provider idempotency key；Runtime 使用本地 recall ledger 防止重复提交");
  }
  return messageId;
}

function lookupOwnedBotMessage(
  messageId: string,
  feishuAppId: string,
  options: { label: string; ownershipLabel: string; refuseMessage: string },
  env: Env,
  io: LarkCliIo,
  dependencies: LarkCliLauncherDependencies,
): { target: FreshnessTarget; inboxTarget: string; message: FeishuImMessage } {
  const result = callNative([
    "im", "+messages-mget", "--message-ids", messageId, "--no-reactions", "--json", "--as", "bot",
  ], env, io, dependencies);
  if (result.error) throw new Error(`${options.label} message lookup failed: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${options.label} message lookup exited ${result.status ?? "without status"}: ${result.stderr || "no details"}`);
  let value: unknown;
  try { value = JSON.parse(result.stdout || ""); } catch { throw new Error(`${options.label} message lookup returned non-JSON output`); }
  const root = value as { ok?: unknown; identity?: unknown; data?: { messages?: unknown } } | null;
  if (!root || root.ok !== true || !root.data) throw new Error(`${options.label} message lookup returned an unsuccessful payload`);
  if (root.identity !== "bot") throw new Error(`${options.label} message lookup did not confirm Bot identity`);
  if (!Array.isArray(root.data.messages)) throw new Error(`${options.label} message lookup omitted messages`);
  const matches = root.data.messages.filter((row) => row && typeof row === "object" && !Array.isArray(row)
    && (row as { message_id?: unknown }).message_id === messageId) as FeishuImMessage[];
  if (matches.length !== 1) throw new Error(`无法唯一确认 ${messageId} 的原始消息；禁止旁路 ${options.ownershipLabel} ownership`);
  const message = matches[0]!;
  if (typeof message.chat_id !== "string" || !message.chat_id) {
    throw new Error(`无法从官方 +messages-mget 确认 ${messageId} 的 chat；禁止旁路 ${options.ownershipLabel} freshness`);
  }
  if (!isOwnBotMessage(message, feishuAppId)) {
    throw new Error(options.refuseMessage);
  }
  const inboxTarget = typeof message.thread_id === "string" && message.thread_id
    ? `thread:${message.chat_id}:${message.thread_id}`
    : `chat:${message.chat_id}`;
  return { target: feishuImTarget(inboxTarget), inboxTarget, message };
}

function resolveOwnedRecallTarget(
  messageId: string,
  feishuAppId: string,
  env: Env,
  io: LarkCliIo,
  dependencies: LarkCliLauncherDependencies,
): { target: FreshnessTarget; message: FeishuImMessage } {
  return lookupOwnedBotMessage(messageId, feishuAppId, {
    label: "recall",
    ownershipLabel: "recall",
    refuseMessage: "Runtime im messages delete 只能撤回当前 Runtime Bot 自己发出的消息；拒绝跨 Agent 或第三方消息",
  }, env, io, dependencies);
}

/**
 * Verify that a card patch/update targets a message owned by this Runtime Bot before sending
 * `im messages patch`/`update` to Feishu. Hits local Bot-owned outbound anchors first to avoid
 * an extra lookup; otherwise verifies ownership via Feishu `+messages-mget` using the same
 * `isOwnBotMessage` check as `recall`.
 */
function resolveOwnedCardTarget(
  argv: readonly string[],
  feishuAppId: string,
  store: AgentStateStore,
  env: Env,
  io: LarkCliIo,
  dependencies: LarkCliLauncherDependencies,
): { target: FreshnessTarget; inboxTarget: string } {
  const messageId = policyFlagValue(argv, "--message-id");
  if (!messageId) throw new Error("card 写入缺少 --message-id");
  if (!/^om_[A-Za-z0-9_-]+$/.test(messageId)) {
    throw new Error(`card 未执行：${messageId} 不是飞书消息 ID；`
      + "rem_、redeliver_、interaction_ 等是 Larkin 内部记录，请使用原始 om_ 消息 ID");
  }
  const localOwned = store.resolveOwnedMessageTarget(messageId);
  if (localOwned) return { target: feishuImTarget(localOwned), inboxTarget: localOwned };
  const verified = lookupOwnedBotMessage(messageId, feishuAppId, {
    label: "card patch",
    ownershipLabel: "card patch",
    refuseMessage: "Runtime im messages patch/update 只能修改当前 Runtime Bot 自己发出的消息；拒绝跨 Agent 或第三方消息",
  }, env, io, dependencies);
  return { target: verified.target, inboxTarget: verified.inboxTarget };
}

function resolveUrgentAppTarget(
  argv: readonly string[],
  env: Env,
  io: LarkCliIo,
  dependencies: LarkCliLauncherDependencies,
): { target: FreshnessTarget; message: FeishuImMessage } {
  const messageId = policyFlagValue(argv, "--message-id");
  if (!messageId || !/^om_/.test(messageId)) {
    throw new Error("Runtime im messages urgent_app 只接受真实 Feishu om_ message_id");
  }
  const result = callNative([
    "im", "+messages-mget",
    "--message-ids", messageId,
    "--no-reactions",
    "--json",
    "--as", "bot",
  ], env, io, dependencies);
  if (result.error) throw new Error(`urgent_app message lookup failed: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`urgent_app message lookup exited ${result.status ?? "without status"}: ${result.stderr || "no details"}`);
  let value: unknown;
  try { value = JSON.parse(result.stdout || ""); } catch { throw new Error("urgent_app message lookup returned non-JSON output"); }
  const root = value as { ok?: unknown; identity?: unknown; data?: { messages?: unknown } } | null;
  if (!root || root.ok !== true || !root.data) throw new Error("urgent_app message lookup returned an unsuccessful payload");
  if (root.identity !== "bot") throw new Error("urgent_app message lookup did not confirm Bot identity");
  const rows = root.data.messages;
  if (!Array.isArray(rows)) throw new Error("urgent_app message lookup omitted messages");
  const message = rows.find((row) => row && typeof row === "object" && !Array.isArray(row)
    && (row as { message_id?: unknown }).message_id === messageId) as FeishuImMessage | undefined;
  if (!message || typeof message.chat_id !== "string" || !message.chat_id) {
    throw new Error(`无法从官方 +messages-mget 确认 ${messageId} 的 chat；禁止旁路加急`);
  }
  return { target: feishuImTarget(`chat:${message.chat_id}`), message };
}

function botArgv(argv: readonly string[], intentId: string, decision?: Extract<LarkCliCommandDecision, { kind: "guarded" }>): string[] {
  const next = [...argv];
  const parsed = parsePolicyArgv(next);
  const boundary = next.indexOf("--");
  const insertion = boundary < 0 ? next.length : boundary;
  const injected: string[] = [];
  if (!parsed.flags.has("--as")) injected.push("--as", "bot");
  // Only +messages-send/+messages-reply define --idempotency-key; urgent_app, delete and
  // messages patch reject it as an unknown flag.
  const supportsProviderIdempotency = decision?.operation === "send" || decision?.operation === "reply";
  if (supportsProviderIdempotency && !parsed.flags.has("--idempotency-key")) injected.push("--idempotency-key", intentId);
  next.splice(insertion, 0, ...injected);
  if (supportsProviderIdempotency) return next;
  const rewritten: string[] = [];
  for (let index = 0; index < next.length; index += 1) {
    const argument = next[index];
    if (argument === "--idempotency-key") {
      index += 1;
      continue;
    }
    if (argument.startsWith("--idempotency-key=")) continue;
    rewritten.push(argument);
  }
  return rewritten;
}

function parseJsonObject(value: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw new Error(`${label} 必须是 JSON 对象`); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${label} 必须是 JSON 对象`);
  return parsed as Record<string, unknown>;
}

function senderRecord(message: FeishuImMessage): Record<string, unknown> | null {
  const sender = message.sender;
  return sender && typeof sender === "object" && !Array.isArray(sender) ? sender as Record<string, unknown> : null;
}

function isOwnBotMessage(message: FeishuImMessage, feishuAppId: string): boolean {
  const sender = senderRecord(message);
  if (!sender) return false;
  const senderType = sender.sender_type;
  const senderId = sender.id ?? sender.sender_id;
  return senderType === "app" && senderId === feishuAppId;
}

function assertUrgentAppPreconditions(
  argv: readonly string[],
  message: FeishuImMessage,
  target: FreshnessTarget,
  feishuAppId: string,
): string[] {
  const messageId = policyFlagValue(argv, "--message-id");
  if (!messageId || !/^om_/.test(messageId) || message.message_id !== messageId) {
    throw new Error("Runtime im messages urgent_app 只接受真实 Feishu om_ message_id");
  }
  const userIdType = uniqueRawFlagValue(argv, "--user-id-type");
  if (userIdType !== "open_id") throw new Error("Runtime im messages urgent_app 必须使用 --user-id-type open_id");
  const data = uniqueRawFlagValue(argv, "--data");
  if (!data) throw new Error("Runtime im messages urgent_app 缺少 --data");
  const body = parseJsonObject(data, "--data");
  const userIds = body.user_id_list;
  if (!Array.isArray(userIds) || userIds.length === 0 || userIds.some((value) => typeof value !== "string" || !value.startsWith("ou_"))) {
    throw new Error("Runtime im messages urgent_app 的 user_id_list 必须是非空 open_id 列表");
  }
  if (target.resourceKind === "chat" && message.chat_id && message.chat_id !== target.resourceId) {
    throw new Error("加急目标消息不属于当前 chat freshness target");
  }
  if (!isOwnBotMessage(message, feishuAppId)) throw new Error("Runtime im messages urgent_app 只能加急当前 Bot 自己发出的消息");
  return userIds.filter((value): value is string => typeof value === "string");
}

function parseChatMemberOpenIds(result: SpawnSyncReturns<string>): string[] {
  if (result.error) throw new Error(`urgent-app member probe failed: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`urgent-app member probe exited ${result.status ?? "without status"}: ${result.stderr || "no details"}`);
  let value: unknown;
  try { value = JSON.parse(result.stdout || ""); } catch { throw new Error("urgent-app member probe returned non-JSON output"); }
  const root = value as { ok?: unknown; identity?: unknown; data?: { users?: unknown; truncations?: unknown; has_more?: unknown } } | null;
  if (!root || root.ok !== true || !root.data) throw new Error("urgent-app member probe returned an unsuccessful payload");
  if (root.identity !== "bot") throw new Error("urgent-app member probe did not confirm Bot identity");
  if (root.data.has_more === true) {
    throw new Error("urgent-app member probe is incomplete; refusing to guess chat membership");
  }
  if (Array.isArray(root.data.truncations) && root.data.truncations.length > 0) {
    throw new Error("urgent-app member probe was truncated; refusing to guess chat membership");
  }
  const users = root.data.users;
  if (!Array.isArray(users)) throw new Error("urgent-app member probe omitted users");
  const ids: string[] = [];
  for (const user of users) {
    if (!user || typeof user !== "object" || Array.isArray(user)) continue;
    const memberId = (user as { member_id?: unknown }).member_id;
    if (typeof memberId === "string" && memberId.startsWith("ou_")) ids.push(memberId);
  }
  return ids;
}

function assertUrgentAppMembers(
  argv: readonly string[],
  target: FreshnessTarget,
  userIds: readonly string[],
  env: Env,
  io: LarkCliIo,
  dependencies: LarkCliLauncherDependencies,
): void {
  if (target.resourceKind !== "chat" || !target.resourceId) {
    throw new Error("Runtime im messages urgent_app 只能对照已确认的 chat freshness target 校验成员");
  }
  const members = new Set(parseChatMemberOpenIds(callNative([
    "im", "+chat-members-list",
    "--chat-id", target.resourceId,
    "--member-id-type", "open_id",
    "--member-types", "user",
    "--page-all",
    "--page-limit", "0",
    "--json",
    "--as", "bot",
  ], env, io, dependencies)));
  const unknown = userIds.filter((userId) => !members.has(userId));
  if (unknown.length > 0) {
    throw new Error(`Runtime im messages urgent_app 拒绝非本会话成员: ${unknown.join(",")}`);
  }
}

function assertUrgentAppNativeAccepted(result: SpawnSyncReturns<string>): void {
  if (result.error || result.status !== 0) return;
  let value: unknown;
  try { value = JSON.parse(result.stdout || ""); } catch { return; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const data = (value as { data?: unknown }).data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return;
  const invalid = (data as { invalid_user_id_list?: unknown }).invalid_user_id_list;
  if (!Array.isArray(invalid) || invalid.length === 0) return;
  throw new Error(`Runtime im messages urgent_app 收到 invalid_user_id_list，已 fail-closed: ${invalid.join(",")}`);
}

function probeArgv(target: FreshnessTarget): string[] {
  if (target.provider !== "feishu.im") throw new Error(`unsupported freshness provider: ${target.provider}`);
  if (target.resourceKind === "chat") {
    return ["api", "GET", "/open-apis/im/v1/messages", "--params", JSON.stringify({
      container_id_type: "chat", container_id: target.resourceId, sort_type: "ByCreateTimeDesc", page_size: 20,
    }), "--as", "bot"];
  }
  if (target.resourceKind === "thread") {
    const slash = target.resourceId.indexOf("/");
    const threadId = slash >= 0 ? target.resourceId.slice(slash + 1) : "";
    if (!threadId) throw new Error("thread freshness target is malformed");
    return ["api", "GET", "/open-apis/im/v1/messages", "--params", JSON.stringify({
      container_id_type: "thread", container_id: threadId, sort_type: "ByCreateTimeDesc", page_size: 20,
    }), "--as", "bot"];
  }
  throw new Error(`unsupported freshness resource: ${target.resourceKind}`);
}

function parseHistory(result: SpawnSyncReturns<string>, target: FreshnessTarget, requireBotIdentity = false): FeishuImSnapshot {
  if (result.error) throw new Error(`authoritative history probe failed: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`authoritative history probe exited ${result.status ?? "without status"}: ${result.stderr || "no details"}`);
  let value: unknown;
  try { value = JSON.parse(result.stdout || ""); } catch { throw new Error("authoritative history probe returned non-JSON output"); }
  const root = value as { ok?: unknown; identity?: unknown; data?: { messages?: unknown; items?: unknown } } | null;
  if (!root || root.ok !== true || !root.data) throw new Error("authoritative history probe returned an unsuccessful payload");
  if (requireBotIdentity && root.identity !== "bot") throw new Error("authoritative history probe did not confirm Bot identity");
  const rows = root.data.messages ?? root.data.items;
  if (!Array.isArray(rows)) throw new Error("authoritative history probe omitted messages");
  const messages = rows as FeishuImMessage[];
  for (const message of messages) {
    if (!message || typeof message !== "object" || typeof message.message_id !== "string" || !message.message_id) {
      throw new Error("authoritative history payload contained a message without message_id");
    }
    if (target.resourceKind === "chat" && message.chat_id !== target.resourceId) {
      throw new Error("authoritative history payload crossed chat target boundary");
    }
    if (target.resourceKind === "thread") {
      const [chatId, threadId] = target.resourceId.split("/", 2);
      if (message.chat_id !== chatId || message.thread_id !== threadId) {
        throw new Error("authoritative history payload crossed thread target boundary");
      }
    }
  }
  return { messages };
}

// 防重编号只由 target + argv 决定：同一逻辑命令的重试永远得到同一个 key，
// 服务端幂等去重才能生效。cursor（freshness 水位）会随每次观察读/冲突合并推进，
// 掺入会让「已送达但回执丢失」的重试漂移成新 key，从而发出第二条消息。
function intentId(target: string, argv: readonly string[]): string {
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([target, argv])).digest("hex");
  return `larkin-${fingerprint.slice(0, 32)}`;
}

function emitFreshnessNotice(io: LarkCliIo, input: {
  target: string;
  messages: FeishuImMessage[];
}): void {
  io.stderr(`${JSON.stringify({
    larkin_notice: "freshness",
    target: input.target,
    newer_messages: input.messages.length,
    latest_message_ids: input.messages.map((message) => message.message_id),
    hint: "Newer messages exist. Re-read this target with larkin and send a short follow-up only if they change your answer. Do not resend the same content.",
  })}\n`);
}

function freshnessGeneration(env: Env): string {
  return typeof env.LARKIN_RUNTIME_OBSERVATION_GENERATION === "string" && env.LARKIN_RUNTIME_OBSERVATION_GENERATION
    ? env.LARKIN_RUNTIME_OBSERVATION_GENERATION : "external";
}

// The post-write observation is advisory: cap it tightly so success is not
// held hostage by a slow provider history response.
const FRESHNESS_PROBE_TIMEOUT_MS = 500;

function emitSoftFreshnessNotice(
  target: FreshnessTarget,
  targetKey: string,
  seen: FeishuImCursor | null,
  ownMessageId: string | undefined,
  env: Env,
  io: LarkCliIo,
  dependencies: LarkCliLauncherDependencies,
  store: AgentStateStore,
): void {
  let timedOut = false;
  try {
    const gated = evaluateFreshness({
      seen,
      adapter: feishuImFreshnessAdapter,
      probe: () => {
        const result = callNative(probeArgv(target), env, io, dependencies, FRESHNESS_PROBE_TIMEOUT_MS);
        const error = result.error as NodeJS.ErrnoException | undefined;
        timedOut = error?.code === "ETIMEDOUT"
          || error?.message.includes("ETIMEDOUT") === true
          || (result.status === null && result.signal === "SIGTERM");
        return parseHistory(result, target, true);
      },
    });
    if (gated.status === "unavailable") {
      if (timedOut) io.stderr(`lark-cli: freshness observation timed out after ${FRESHNESS_PROBE_TIMEOUT_MS}ms; no read position was recorded\n`);
      return;
    }
    if (!seen && gated.status === "fresh" && gated.current) {
      // A first authoritative observation establishes a quiet baseline from
      // the provider's latest 20-message window, including messages that
      // arrived while this write was in flight. This does not claim the Agent
      // read those messages; it only enables change detection on later writes.
      store.mergeFreshnessCursor(targetKey, gated.current, mergeFeishuImCursor, freshnessGeneration(env));
    }
    if (gated.status !== "conflict") return;
    store.mergeFreshnessCursor(targetKey, gated.current, mergeFeishuImCursor, freshnessGeneration(env));
    const newer = gated.context.filter((message) => message.message_id !== ownMessageId);
    if (newer.length) emitFreshnessNotice(io, { target: targetKey, messages: newer });
  } catch {
    // freshness 仅作提示：观察失败绝不能改变已完成写入的结果。
    if (timedOut) io.stderr(`lark-cli: freshness observation timed out after ${FRESHNESS_PROBE_TIMEOUT_MS}ms; no read position was recorded\n`);
  }
}

function rawFlagValue(argv: readonly string[], flag: string): string | null {
  const nativeArgv = nativeArgvBeforeBoundary(argv);
  const direct = nativeArgv.indexOf(flag);
  if (direct >= 0) return nativeArgv[direct + 1] ?? null;
  const inline = nativeArgv.find((argument) => argument.startsWith(`${flag}=`));
  return inline ? inline.slice(flag.length + 1) : null;
}

function historyShortcut(argv: readonly string[]): "+chat-messages-list" | "+threads-messages-list" | null {
  const positional: string[] = [];
  const nativeArgv = nativeArgvBeforeBoundary(argv);
  for (let index = 0; index < nativeArgv.length; index += 1) {
    const argument = nativeArgv[index];
    const inlineFlag = [...HISTORY_VALUE_FLAGS].find((flag) => argument.startsWith(`${flag}=`));
    if (inlineFlag) continue;
    if (HISTORY_VALUE_FLAGS.has(argument)) {
      index += 1;
      continue;
    }
    if (argument.startsWith("-")) continue;
    positional.push(argument);
  }
  if (positional.length !== 2 || positional[0] !== "im") return null;
  return positional[1] === "+chat-messages-list" || positional[1] === "+threads-messages-list"
    ? positional[1] : null;
}

function boundedHistoryArgv(argv: readonly string[]): string[] {
  if (!historyShortcut(argv)) return [...argv];
  const boundary = argv.indexOf("--");
  const commandArgv = boundary < 0 ? argv : argv.slice(0, boundary);
  if (commandArgv.includes("--page-size")
      || commandArgv.some((argument) => argument.startsWith("--page-size="))) return [...argv];
  const next = [...argv];
  next.splice(boundary < 0 ? next.length : boundary, 0, "--page-size", "20");
  return next;
}

function conditionalHeadReadTarget(argv: readonly string[]): FreshnessTarget | null {
  if (["--page-token", "--start", "--end", "--jq", "-q"].some((flag) => argv.includes(flag)
      || argv.some((argument) => argument.startsWith(`${flag}=`)))) return null;
  const format = rawFlagValue(argv, "--format");
  if (format && format !== "json") return null;
  if (historyShortcut(argv) === "+chat-messages-list") {
    const chatId = rawFlagValue(argv, "--chat-id");
    const order = rawFlagValue(argv, "--order") ?? "desc";
    return chatId && order === "desc" ? feishuImTarget(`chat:${chatId}`) : null;
  }
  return null;
}

function eligibleThreadHeadRead(argv: readonly string[]): string | null {
  if (historyShortcut(argv) !== "+threads-messages-list") return null;
  if (["--page-token", "--jq", "-q"].some((flag) => argv.includes(flag)
      || argv.some((argument) => argument.startsWith(`${flag}=`)))) return null;
  const format = rawFlagValue(argv, "--format");
  const order = rawFlagValue(argv, "--order") ?? "asc";
  return (!format || format === "json") && order === "desc" ? rawFlagValue(argv, "--thread") : null;
}

function displayedHeadIds(result: SpawnSyncReturns<string>, target: FreshnessTarget): string[] {
  if (result.error || result.status !== 0) throw new Error("displayed history read failed");
  const value = JSON.parse(result.stdout || "") as { ok?: unknown; data?: { messages?: unknown; items?: unknown } };
  const rows = value?.ok === true && value.data ? (value.data.messages ?? value.data.items) : null;
  if (!Array.isArray(rows)) throw new Error("displayed history omitted messages");
  const ids: string[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") throw new Error("displayed history contained a malformed message");
    const message = row as { message_id?: unknown; chat_id?: unknown; thread_id?: unknown };
    if (typeof message.message_id !== "string" || !message.message_id) throw new Error("displayed history omitted message_id");
    if (target.resourceKind === "chat" && message.chat_id !== target.resourceId) throw new Error("displayed history crossed chat target boundary");
    if (target.resourceKind === "thread") {
      const [chatId, threadId] = target.resourceId.split("/", 2);
      if (message.chat_id !== chatId || message.thread_id !== threadId) throw new Error("displayed history crossed thread target boundary");
    }
    ids.push(message.message_id);
  }
  return ids;
}

function passthroughWithObservation(
  argv: readonly string[], env: Env, io: LarkCliIo, dependencies: LarkCliLauncherDependencies, store: AgentStateStore,
): number {
  const effectiveArgv = boundedHistoryArgv(argv);
  const result = callNative(effectiveArgv, env, io, dependencies);
  let target = conditionalHeadReadTarget(effectiveArgv);
  const threadLocator = eligibleThreadHeadRead(effectiveArgv);
  if (!target && threadLocator && !result.error && result.status === 0) {
    try {
      const value = JSON.parse(result.stdout || "") as { ok?: unknown; data?: { messages?: unknown; items?: unknown } };
      const rows = value?.ok === true && value.data ? (value.data.messages ?? value.data.items) : null;
      if (Array.isArray(rows) && rows.length > 0) {
        const locators = new Set(rows.map((row) => {
          if (!row || typeof row !== "object") return "";
          const message = row as { chat_id?: unknown; thread_id?: unknown };
          return typeof message.chat_id === "string" && typeof message.thread_id === "string"
            ? `${message.chat_id}:${message.thread_id}` : "";
        }));
        if (locators.size === 1 && !locators.has("")) {
          const [chatId, threadId] = [...locators][0].split(":", 2);
          if (threadId === threadLocator || threadLocator.startsWith("om_")) target = feishuImTarget(`thread:${chatId}:${threadId}`);
        }
      }
    } catch { /* non-JSON successful output cannot establish a head cursor */ }
  }
  if (target && !result.error && result.status === 0) {
    try {
      const displayedIds = displayedHeadIds(result, target);
      const rawSnapshot = parseHistory(callNative(probeArgv(target), env, io, dependencies), target, true);
      const rawIds = rawSnapshot.messages.map((message) => message.message_id);
      if (displayedIds.length !== rawIds.length
          || new Set(displayedIds).size !== displayedIds.length
          || new Set(rawIds).size !== rawIds.length
          || displayedIds.some((id) => !rawIds.includes(id))) {
        throw new Error("displayed and raw history heads did not reconcile");
      }
      const cursor = feishuImFreshnessAdapter.cursor(rawSnapshot);
      if (cursor) store.mergeFreshnessCursor(serializeFeishuImTarget(target), cursor, mergeFeishuImCursor, freshnessGeneration(env));
    } catch { /* successful displayed bytes remain authoritative; failed raw reconciliation never advances seen */ }
  }
  if (result.stdout) io.stdout(result.stdout);
  if (result.stderr) io.stderr(result.stderr);
  if (result.error) {
    io.stderr(`lark-cli: official launcher failed: ${result.error.message}\n`);
    return 1;
  }
  return result.status ?? (result.signal ? portableSignalCode(result.signal) : 1);
}

function requiresCapturedPassthrough(argv: readonly string[]): boolean {
  const effectiveArgv = boundedHistoryArgv(argv);
  return conditionalHeadReadTarget(effectiveArgv) !== null || eligibleThreadHeadRead(effectiveArgv) !== null;
}

function writeResponseMessage(result: SpawnSyncReturns<string>): FeishuImMessage | null {
  try {
    const value = JSON.parse(result.stdout || "") as { ok?: unknown; data?: unknown };
    if (value?.ok !== true || !value.data || typeof value.data !== "object" || Array.isArray(value.data)) return null;
    const data = value.data as Record<string, unknown>;
    const candidate = data.message && typeof data.message === "object" && !Array.isArray(data.message)
      ? data.message as FeishuImMessage : data as FeishuImMessage;
    return typeof candidate.message_id === "string" && candidate.message_id ? candidate : null;
  } catch { return null; }
}

function emitNativeResult(result: SpawnSyncReturns<string>, io: LarkCliIo): number {
  if (result.stdout) io.stdout(result.stdout);
  if (result.stderr) io.stderr(result.stderr);
  if (result.error) {
    io.stderr(`lark-cli: official launcher failed: ${result.error.message}\n`);
    return 1;
  }
  return result.status ?? (result.signal ? portableSignalCode(result.signal) : 1);
}

function emitDuplicatedWrite(
  result: SpawnSyncReturns<string>,
  io: LarkCliIo,
  input: { target: string },
): number {
  let providerResponse: unknown;
  try { providerResponse = JSON.parse(result.stdout || ""); }
  catch { providerResponse = { raw_stdout: result.stdout || "" }; }
  const providerDocument = providerResponse && typeof providerResponse === "object" && !Array.isArray(providerResponse)
    ? providerResponse as Record<string, unknown>
    : { provider_response: providerResponse };
  io.stdout(`${JSON.stringify({
    ...providerDocument,
    ok: true,
    duplicate: true,
    target: input.target,
    ...(result.stderr ? { provider_stderr_present: true } : {}),
  })}\n`);
  return 0;
}

function emitDuplicatedRecall(io: LarkCliIo, messageId: string, target: string): number {
  io.stdout(`${JSON.stringify({
    ok: true,
    identity: "bot",
    committed: true,
    duplicate: true,
    message_id: messageId,
    target,
  })}\n`);
  return 0;
}

export function runLarkCli(
  argv: readonly string[], env: Env = process.env, dependencies: LarkCliLauncherDependencies = {},
): number {
  const io = dependencies.io ?? defaultIo();
  let effectiveArgv = argv;
  const runtimeAgentId = larkinConfig.resolveRuntimeAuthority(env);
  if (!runtimeAgentId) {
    try {
      const nativeDependencies = dependencies.nativeCommand ? dependencies
        : { ...dependencies, nativeCommand: resolveOfficialLarkCli({ spawn: dependencies.spawn, env }) };
      return spawnNative(effectiveArgv, env, io, nativeDependencies);
    } catch (error) {
      io.stderr(`lark-cli: ${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  }
  let config: larkinConfig.HydratedConfig;
  let agent: larkinConfig.HydratedAgent;
  try {
    ({ config } = larkinConfig.loadConfig(env));
    agent = larkinConfig.selectAgent(config, { ...env, LARKIN_AGENT_ID: runtimeAgentId });
  } catch (error) {
    io.stderr(`lark-cli: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  const decision = classifyLarkCliCommand(effectiveArgv);
  if (decision.kind === "denied") {
    io.stderr(`lark-cli: ${decision.reason}\n`);
    return 2;
  }
  const privateEnv = managedLarkCliEnv(agent, { ...env, LARKIN_AGENT_ID: agent.agentId });
  let nativeDependencies: LarkCliLauncherDependencies;
  try {
    nativeDependencies = dependencies.nativeCommand ? dependencies
      : { ...dependencies, nativeCommand: resolveOfficialLarkCli({ spawn: dependencies.spawn, env: privateEnv }) };
  } catch (error) {
    io.stderr(`lark-cli: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  const store = dependencies.stateStore ?? createAgentStateStore(config.larkinHome, agent.agentId);
  if (decision.kind === "comment-reply") {
    try {
      let telemetry = dependencies.telemetry ?? telemetrySingleton();
      if (!dependencies.telemetry) {
        try {
          const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
          telemetry = telemetrySingleton(loadTelemetryConfig(env), { serviceVersion: packageVersion(sourceRoot) });
        } catch { /* telemetry is failure-isolated */ }
      }
      return telemetry.externalPhase(agent.agentId, store.paths.root, "document.comment.reply", SpanKind.CLIENT,
        () => runCommentReply(argv, privateEnv, io, nativeDependencies, store, agent.agentId), "comment_cli") as number;
    }
    catch (error) {
      io.stderr(`lark-cli: ${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
  }
  if (decision.kind === "passthrough") return passthroughWithObservation(effectiveArgv, privateEnv, io, nativeDependencies, store);
  if (decision.kind === "guarded" && (decision.operation === "send" || decision.operation === "reply")) {
    effectiveArgv = normalizeImBodyEscapes(effectiveArgv);
  }
  try {
    const recallMessageId = decision.operation === "recall" ? assertRecallSyntax(effectiveArgv) : null;
    const priorRecall = recallMessageId ? recallLedgerEntry(store, recallMessageId) : null;
    if (priorRecall?.status === "deleted") return emitDuplicatedRecall(io, recallMessageId!, priorRecall.target);
    if (priorRecall?.status === "deleting") {
      throw new Error("message recall 上次 provider 结果不明确，已 fail-closed 以避免重复撤回；请由用户检查原会话");
    }
    const recall = recallMessageId
      ? resolveOwnedRecallTarget(recallMessageId, agent.feishuAppId, privateEnv, io, nativeDependencies)
      : null;
    const urgent = decision.operation === "urgent-app"
      ? resolveUrgentAppTarget(effectiveArgv, privateEnv, io, nativeDependencies)
      : null;
    const cardTarget = decision.operation === "card"
      ? resolveOwnedCardTarget(effectiveArgv, agent.feishuAppId, store, privateEnv, io, nativeDependencies)
      : null;
    const boundTarget = recall?.target ?? urgent?.target ?? cardTarget?.target ?? guardedTarget(decision, effectiveArgv, store);
    const generation = freshnessGeneration(privateEnv);
    if (!boundTarget) {
      return runUnboundReply(decision, effectiveArgv, privateEnv, io, nativeDependencies);
    }
    const target = boundTarget;
    const targetKey = serializeFeishuImTarget(target);
    const seen = store.readFreshnessCursor<FeishuImCursor>(targetKey, generation);
    if (decision.operation === "recall") {
      const claim = claimRecall(store, recallMessageId!, targetKey);
      if (claim === "deleted") return emitDuplicatedRecall(io, recallMessageId!, targetKey);
      if (claim === "ambiguous") {
        throw new Error("message recall 上次 provider 结果不明确，已 fail-closed 以避免重复撤回；请由用户检查原会话");
      }
      const recallWrite = callNative(botArgv(effectiveArgv, "", decision), privateEnv, io, nativeDependencies);
      if (!recallWrite.error && recallWrite.status === 0) {
        finalizeSuccessfulRecall(store, recallMessageId!, targetKey, null, generation);
      } else if (definitiveProviderRejection(recallWrite)) {
        finalizeFailedRecall(store, recallMessageId!, targetKey);
      }
      const code = emitNativeResult(recallWrite, io);
      if (code === 0) emitSoftFreshnessNotice(target, targetKey, seen, undefined, privateEnv, io, nativeDependencies, store);
      return code;
    }
    if (decision.operation === "urgent-app") {
      const userIds = assertUrgentAppPreconditions(effectiveArgv, urgent!.message, target, agent.feishuAppId);
      assertUrgentAppMembers(effectiveArgv, target, userIds, privateEnv, io, nativeDependencies);
    }
    const intentKey = policyFlagValue(effectiveArgv, "--idempotency-key") ?? intentId(targetKey, effectiveArgv);
    const write = callNative(botArgv(effectiveArgv, intentKey, decision), privateEnv, io, nativeDependencies);
    if (decision.operation === "urgent-app") {
      try { assertUrgentAppNativeAccepted(write); }
      catch (error) {
        io.stderr(`${JSON.stringify({
          ok: false,
          identity: "bot",
          committed: true,
          error: { type: "validation", message: error instanceof Error ? error.message : String(error) },
        })}\n`);
        return 2;
      }
      const code = emitNativeResult(write, io);
      if (code === 0) emitSoftFreshnessNotice(target, targetKey, seen, writeResponseMessage(write)?.message_id, privateEnv, io, nativeDependencies, store);
      return code;
    }
    const writeMessage = writeResponseMessage(write);
    const deliveryTarget = decision.operation === "send"
      ? `chat:${policyFlagValue(effectiveArgv, "--chat-id")}`
      : store.resolveInboxMessageTarget(policyFlagValue(effectiveArgv, "--message-id") || "") || targetKey;
    const matchingReminderContexts = store.resolveCurrentReminders().filter((reminder) => reminder.deliveryTarget === deliveryTarget);
    // When recurring firings overlap, attach this write to one occurrence rather
    // than dropping audit state merely because reminder_id is shared. Reuse this
    // exact anchor for both the memo and audit so they cannot select different
    // occurrences.
    const currentReminder = matchingReminderContexts.at(-1) ?? null;
    const deliveryAnchor = currentReminder?.deliveryAnchor;
    const memo = !write.error && write.status === 0 && writeMessage
      ? recordImWriteMemo(store, intentKey, writeMessage.message_id, deliveryAnchor) : { duplicate: false };
    const duplicateOfEarlierReminder = memo.duplicate && Boolean(currentReminder)
      && memo.priorSourceMessageId !== currentReminder?.deliveryAnchor;
    const committedWrite = !write.error && write.status === 0 && !duplicateOfEarlierReminder;
    try {
      auditReminderDelivery({ stateStore: store, agentId: agent.agentId, target: deliveryTarget, deliveryAnchor,
        succeeded: committedWrite,
        ...(!committedWrite ? {
          reason: duplicateOfEarlierReminder
            ? "provider deduplicated this write to an earlier reminder firing"
            : (write.stderr || write.stdout || "provider write failed").trim().split("\n")[0],
        } : {}),
        ...(writeMessage?.message_id ? { messageId: writeMessage.message_id } : {}) });
    } catch (error) {
      if (committedWrite && currentReminder) {
        try { store.markCurrentReminderDeliveryCommitted(currentReminder.reminderId, currentReminder.deliveryAnchor, writeMessage?.message_id); }
        catch (markerError) { io.stderr(`lark-cli: reminder committed marker failed: ${markerError instanceof Error ? markerError.message : String(markerError)}\n`); }
      }
      io.stderr(`lark-cli: reminder delivery audit failed: ${error instanceof Error ? error.message : String(error)}\n`);
    }
    // Record the target and Bot ownership of messages this Agent sent (or verified-owned cards it
    // patched) so subsequent `im messages patch` calls skip redundant ownership lookups and keep
    // their freshness notice and reminder anchors.
    if (committedWrite && writeMessage && (decision.operation === "send" || decision.operation === "reply")) {
      try { store.bindInboxDeliveryAnchor(writeMessage.message_id, deliveryTarget, { owned: true }); }
      catch (error) { io.stderr(`lark-cli: sent message anchor failed: ${error instanceof Error ? error.message : String(error)}\n`); }
    } else if (committedWrite && decision.operation === "card" && cardTarget) {
      const cardMessageId = policyFlagValue(effectiveArgv, "--message-id");
      if (cardMessageId && !store.resolveOwnedMessageTarget(cardMessageId)) {
        try { store.bindInboxDeliveryAnchor(cardMessageId, cardTarget.inboxTarget, { owned: true }); }
        catch (error) { io.stderr(`lark-cli: patched card anchor failed: ${error instanceof Error ? error.message : String(error)}\n`); }
      }
    }
    const duplicate = memo.duplicate;
    const code = duplicate ? emitDuplicatedWrite(write, io, { target: targetKey }) : emitNativeResult(write, io);
    if (code === 0) emitSoftFreshnessNotice(target, targetKey, seen, writeMessage?.message_id, privateEnv, io, nativeDependencies, store);
    return code;
  } catch (error) {
    io.stderr(`lark-cli: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

/**
 * A reply to an om_ message Larkin has no target for: run the official command as the bot and
 * return Feishu's result unchanged. With no known chat/thread there is no freshness cursor to
 * compare, no reminder target to audit, and no anchor to record, so those steps are skipped.
 * Replies keep a provider idempotency key derived from the message and the command, so a retry
 * is deduplicated by Feishu.
 */
function runUnboundReply(
  decision: Extract<LarkCliCommandDecision, { kind: "guarded" }>,
  argv: readonly string[],
  env: Env,
  io: LarkCliIo,
  dependencies: LarkCliLauncherDependencies,
): number {
  const messageId = policyFlagValue(argv, "--message-id")!;
  const intentKey = policyFlagValue(argv, "--idempotency-key") ?? intentId(`feishu.im/message/${messageId}`, argv);
  return emitNativeResult(callNative(botArgv(argv, intentKey, decision), env, io, dependencies), io);
}

export async function runLarkCliProcess(argv: readonly string[], env: Env = process.env): Promise<number> {
  const effectiveArgv = argv;
  const runtimeAgentId = larkinConfig.resolveRuntimeAuthority(env);
  if (!runtimeAgentId) {
    try {
      return await spawnNativeTransparent(effectiveArgv, env, resolveOfficialLarkCli({ env }));
    } catch (error) {
      process.stderr.write(`lark-cli: ${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  }
  try {
    const { config } = larkinConfig.loadConfig(env);
    const agent = larkinConfig.selectAgent(config, { ...env, LARKIN_AGENT_ID: runtimeAgentId });
    assertAgentWorkspaceBound(agent);
    const decision = classifyLarkCliCommand(effectiveArgv);
    if (decision.kind === "passthrough" && !requiresCapturedPassthrough(effectiveArgv)) {
      const privateEnv = managedLarkCliEnv(agent, { ...env, LARKIN_AGENT_ID: agent.agentId });
      return await spawnNativeTransparent(effectiveArgv, privateEnv, resolveOfficialLarkCli({ env: privateEnv }));
    }
  } catch (error) {
    process.stderr.write(`lark-cli: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  return runLarkCli(effectiveArgv, env);
}

export async function main(argv = process.argv.slice(2), env: Env = process.env): Promise<never> {
  process.exit(await runLarkCliProcess(argv, env));
}

const entry = process.argv[1];
if (entry && path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url))) void main();
