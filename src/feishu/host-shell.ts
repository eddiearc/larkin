import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import * as channelSdk from "@larksuite/channel";
import { SpanKind } from "@opentelemetry/api";
import { currentProcessMetadata } from "../platform/process-inspect.cjs";
import { reconcileAgentWorkspace } from "../platform/workspace-service.js";
import { createAgentStateStore, type AgentStateStore } from "../agent/agent-state-store.js";
import {
  HostEnvelopeProjector,
  HostStateProjection,
  SenderIdentityCache,
  projectActivityStatus,
  projectSessionStatus,
  safeConversationExcerpt,
  shouldPreventiveReconnect,
} from "./host-business-state.js";
import {
  ProcessingEyeOrchestrator,
  shouldShowProcessingEye,
} from "./host-processing-eye.js";
import { consumedDeliveryMessageIds, inboxRowIsUnconsumedWakingBacklog, projectInboxEnvelope, targetKeyOfInboxEnvelope } from "../agent/inbox-projection.js";
import { HostReminderOrchestrator } from "../agent/host-reminder-orchestrator.js";
import { boundedInboxAuditDiagnostic, InboxAuditHeartbeat, INBOX_AUDIT_CADENCE_MS } from "../agent/inbox-audit-heartbeat.js";
import { discardInboxAuditTargetRetry, enqueueInboxAuditTargetRetry, hasPendingInboxAuditTargets, inboxAuditRegistryFile, inboxAuditRetryFile, observeInboxAuditTarget, reconcileInboxAuditTargetRetries } from "../agent/missed-outbound-scan.js";
import { HostChannelBusiness } from "./host-channel-business.js";
import { HostInteractionOrchestrator } from "./interaction-orchestrator.js";
import { targetFor, type FeishuInboundEvent } from "./message-policy.js";
import type { PreviousSessionRef } from "../agent/context-prompt.js";
import type { RuntimeHost, RuntimeHostEvent, RuntimeSessionRecoveryResult } from "../runtime/runtime-host.js";
import {
  authFailureAppliesTo,
  parsePersistedAuthFailure,
  providerAuthenticationFailureReadiness,
  readinessForPersistedAuthFailure,
  RuntimePrerequisiteError,
  type PersistedAuthFailure,
  type RuntimeReadiness,
} from "../runtime/runtime-readiness.js";
import { providerFinishReason, safeProviderDiagnostic } from "../runtime/provider-error-classifier.js";
import { readDocumentCommentSubscription, verifyCallbackProbe, type EffectiveDocumentCommentSubscription } from "../platform/callback-capability.js";
import { loadConfig, resolveInboxAuditSchedule, resolveMentionPolicy } from "../platform/config.js";
import { processCommandToken } from "../app/internal-command.js";
import { managedOfficialLarkCli } from "../app/agent-lark-cli-workspace.js";
import { isChannelReconnecting, isRuntimeReadinessCurrent, isSessionCurrent } from "../app/agent-readiness.js";
import {
  documentCommentMessageId,
  documentCommentNoticeType,
  projectDocumentCommentEnvelope,
  resolveDocumentCommentContext,
} from "./document-comment.js";
import type { CommentEvent, CommentTarget, FetchedComment, LarkChannelOptions } from "@larksuite/channel";
import type { TelemetryRuntime } from "../platform/telemetry-tracing.js";
import { isOpenPlatformHost, requireOpenDomain } from "./platform-hosts.js";
import { replyModeFromEnv, STREAM_REPLY_INITIAL_TEXT, StreamReplyCoordinator, type ReplyMode, type StreamReplyChannel } from "./stream-reply.js";

interface ConfiguredAgent {
  agentId: string;
  name: string;
  runtime: string;
  model: string;
  effort?: string | null;
  sandbox?: string | null;
  fastMode?: boolean | null;
  displayName?: string | null;
  description?: string | null;
  feishuAppId: string;
  feishuAppSecret?: string;
  feishuProfile: string;
  larkConfigDir: string;
  feishuDomain?: string;
  workspaceDir: string;
  stateDir: string;
  noMentionChats?: string[];
  replyMode?: ReplyMode | null;
  botOpenId?: string | null;
  botName?: string | null;
}

interface AgentState {
  agentId?: string;
  sessions: Record<string, string>;
  previousSessions?: Record<string, PreviousSessionRef>;
  authFailureProvider?: string;
  authFailure?: PersistedAuthFailure;
}
interface PendingDocumentComment {
  messageId: string;
  fileToken: string;
  fileType: string;
  commentId: string;
  replyId?: string;
  operatorOpenId: string;
  timestamp: number;
  noticeType: string;
  subscriptionMode: "none" | "subscribed";
  subscriptionStatus: "safe-default" | "requested-unverified" | "platform-verified";
  subscriptionSource: "legacy-default" | "setup-default" | "setup-opt-in" | "platform-status";
  subscriptionDimension: "application" | null;
  mentionedBot: boolean;
  queuedAt: string;
}
interface PendingDocumentCommentState { version: 3; items: Record<string, PendingDocumentComment> }
const PENDING_DOCUMENT_COMMENT_LIMIT = 256;
interface AgentStateRecord { store: AgentStateStore; state: AgentState }
interface HostFrame {
  type?: string;
  agentId?: string;
  status?: string;
  activity?: string;
  sessionId?: string;
  launchId?: string;
  [key: string]: unknown;
}
interface LarkChannel {
  on(handlers: ReturnType<HostChannelBusiness["handlers"]>): void;
  dispatcher: { register(map: Record<string, (raw: unknown) => Promise<unknown> | unknown>): void };
  connect(): Promise<void>;
  disconnect?(): void | Promise<void>;
  updateCard(messageId: string, card: object): Promise<void>;
  rawClient?: { request(input: { url: string; method: string }): Promise<unknown> } | null;
  botIdentity?: { openId?: string; name?: string | null } | null;
  comments: {
    resolveTarget(fileToken: string, fileType: string): Promise<CommentTarget | null>;
    fetch(target: CommentTarget, commentId: string): Promise<FetchedComment | null>;
  };
}
interface ChannelPackage { createLarkChannel(options: LarkChannelOptions): LarkChannel }
type LarkChannelCache = NonNullable<LarkChannelOptions["cache"]>;

const ISOLATED_CHANNEL_CACHE_MAX_ENTRIES_PER_NAMESPACE = 10_000;

/**
 * Per-channel in-memory Cache implementation matching `@larksuite/channel`'s `LarkChannelOptions.cache`.
 * Prevents same-process bots from falling back to `@larksuiteoapi/node-sdk`'s process-wide singleton
 * `internalCache`, where `SeenCache` writes `channel:seen/<messageId>` without an appId/agentId prefix.
 */
export function createIsolatedChannelCache(
  maxEntriesPerNamespace = ISOLATED_CHANNEL_CACHE_MAX_ENTRIES_PER_NAMESPACE,
): LarkChannelCache {
  const namespaces = new Map<string, Map<string | Symbol, { value: unknown; expireAt?: number }>>();
  const isExpired = (expireAt: number | undefined, now: number): boolean =>
    typeof expireAt === "number" && expireAt > 0 && expireAt <= now;

  return {
    async get(key, options) {
      const ns = options?.namespace ?? "";
      const bucket = namespaces.get(ns);
      if (!bucket) return undefined;
      const entry = bucket.get(key);
      if (!entry) return undefined;
      if (isExpired(entry.expireAt, Date.now())) {
        bucket.delete(key);
        if (bucket.size === 0) namespaces.delete(ns);
        return undefined;
      }
      return entry.value;
    },
    async set(key, value, expire, options) {
      const ns = options?.namespace ?? "";
      let bucket = namespaces.get(ns);
      if (!bucket) {
        bucket = new Map();
        namespaces.set(ns, bucket);
      }
      bucket.delete(key);
      bucket.set(key, { value, expireAt: expire });
      if (bucket.size > maxEntriesPerNamespace) {
        const now = Date.now();
        for (const [candidateKey, candidate] of bucket) {
          if (isExpired(candidate.expireAt, now)) bucket.delete(candidateKey);
        }
        while (bucket.size > maxEntriesPerNamespace) {
          const oldest = bucket.keys().next().value;
          if (oldest === undefined) break;
          bucket.delete(oldest);
        }
      }
      return true;
    },
  };
}

export function buildLarkChannelOptions(
  agent: Pick<ConfiguredAgent, "feishuAppId" | "feishuAppSecret" | "feishuDomain">,
  keepalive?: { onUnrecoverable?: (error: unknown) => void },
): LarkChannelOptions {
  return {
    appId: agent.feishuAppId,
    appSecret: agent.feishuAppSecret ?? "",
    domain: requireOpenDomain(agent.feishuDomain),
    source: "larkin",
    // 每只 Agent 的飞书 channel 必须使用独立 cache 实例，避免回退到 node-sdk 的全局单例
    // internalCache 导致同进程多只 bot 共用 `channel:seen` 去重命名空间而静默丢群消息。
    cache: createIsolatedChannelCache(),
    policy: { dmMode: "open", requireMention: false, respondToMentionAll: true },
    // issue #88：关闭 SDK 的防抖批量合并（默认 600ms，按 chatId 合并），逐条投递，
    // 保证 messageId/threadId/发送者与内容、提及永远同源（见 #66）。
    safety: {
      batch: { text: { delayMs: 0 }, media: { delayMs: 0 } },
      chatQueue: { mergeWhileBusy: false },
    },
    handshakeTimeoutMs: 15_000,
    keepalive: {
      enabled: true,
      intervalMs: 15_000,
      ...(keepalive?.onUnrecoverable ? { onUnrecoverable: keepalive.onUnrecoverable } : {}),
    },
    includeRawEvent: true,
    outbound: { streamInitialText: STREAM_REPLY_INITIAL_TEXT },
  };
}

// Feishu OpenAPI permanent credential error codes:
// - 10002: invalid app_id
// - 10003: invalid app_secret / token auth param
// - 10014: app secret invalid
// - 20005: invalid app_id or app_secret
// Transient errors (DNS, proxy 401/403/5xx, WS handshake timeout, system_busy=1,
// exceed_conn_limit=1000040350, bot identity unavailable) must NOT be listed here.
const PERMANENT_FEISHU_CREDENTIAL_CODES = new Set([10002, 10003, 10014, 20005]);
const PERMANENT_CREDENTIAL_CODE_TEXT_RE = /(?:(?:\berr_?code|\bcode)\s*[:=\s]\s*|["']code["']\s*:\s*|\bfeishu\s+)["']?(?:10002|10003|10014|20005)\b/i;
const PERMANENT_TENANT_TOKEN_CODE_RE = /\bfailed\s+to\s+get\s+tenant_access_token,\s*code:\s*(?:10002|10003|10014|20005)\b/i;
const PERMANENT_WS_AUTH_FAILED_RE = /\bpullConnectConfig\s+failed:\s*code=514\b/i;
const PERMANENT_CREDENTIAL_MESSAGE_RE = /\b(?:(?:app[_ ]?secret|app[_ ]?id)\s+(?:is\s+)?(?:invalid|incorrect|wrong|mismatch|expired|revoked)|(?:invalid|incorrect|wrong)\s+(?:app[_ ]?secret|app[_ ]?id|client[_ ]?secret)|invalid_client|client_secret_invalid|app_secret_invalid)\b/i;

function numericFeishuCode(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

/**
 * Distinguish unmistakable permanent Feishu app credential errors (invalid
 * app_id/app_secret) from transient network, proxy, wake-up, or keepalive
 * failures. Walks `error.cause` because `@larksuite/channel` wraps underlying
 * SDK/HTTP errors in `LarkChannelError`.
 */
export function isPermanentFeishuCredentialError(error: unknown): boolean {
  const matchesText = (text: string): boolean =>
    PERMANENT_CREDENTIAL_CODE_TEXT_RE.test(text)
    || PERMANENT_TENANT_TOKEN_CODE_RE.test(text)
    || PERMANENT_WS_AUTH_FAILED_RE.test(text)
    || PERMANENT_CREDENTIAL_MESSAGE_RE.test(text);
  const visited = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== null && current !== undefined && !visited.has(current); depth += 1) {
    visited.add(current);
    if (typeof current === "string") {
      if (matchesText(current)) return true;
      break;
    }
    if (typeof current !== "object") break;
    const record = current as Record<string, unknown>;
    const response = isRecord(record.response) ? record.response : null;
    const responseData = isRecord(response?.data) ? response.data : null;
    const data = isRecord(record.data) ? record.data : null;
    const nestedError = isRecord(record.error) ? record.error : null;

    for (const candidateCode of [responseData?.code, data?.code, nestedError?.code, record.code]) {
      const parsed = numericFeishuCode(candidateCode);
      if (parsed !== null && PERMANENT_FEISHU_CREDENTIAL_CODES.has(parsed)) return true;
    }
    for (const candidateText of [responseData?.msg, data?.msg, nestedError?.msg, record.msg, record.message]) {
      if (typeof candidateText !== "string" || !candidateText) continue;
      if (matchesText(candidateText)) return true;
    }
    current = record.cause;
  }
  return false;
}

export interface ChannelReconnectBackoffOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
  random?: () => number;
}

/**
 * Compute capped exponential backoff with bounded negative jitter (default
 * 2s -> 4s -> 8s -> 16s -> 32s -> 60s cap, jittered within [80%, 100%]).
 */
export function computeChannelReconnectDelayMs(
  attempt: number,
  options: ChannelReconnectBackoffOptions = {},
): number {
  const baseDelayMs = Math.max(1, options.baseDelayMs ?? 2_000);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 60_000);
  const jitterRatio = Math.min(0.5, Math.max(0, options.jitterRatio ?? 0.2));
  const random = options.random ?? Math.random;
  const exponent = Math.min(Math.max(0, Math.floor(attempt) - 1), 16);
  const expDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** exponent);
  const sample = Math.min(1, Math.max(0, random()));
  return Math.max(1, Math.round(expDelay * (1 - jitterRatio + jitterRatio * sample)));
}

export interface HostShell {
  readonly agents: ConfiguredAgent[];
  readonly serverId: string;
  readonly log: (...parts: unknown[]) => void;
  resumeSession(agent: ConfiguredAgent, runtime: string): string | null;
  ingest(agentId: string, event: FeishuInboundEvent, options?: { wake?: boolean }): Promise<void>;
  upsertAgent(agent: ConfiguredAgent): Promise<"added" | "updated" | "unchanged">;
  resetSession(agentId: string, waitReadyMs?: number, options?: { force?: boolean }): Promise<{
    resetCommitted: boolean; generationChanged: boolean; sessionChanged: boolean; turns: number;
    runtimeReady: boolean; channelConnected: boolean; reconnecting: boolean; pendingCount: number;
    /** Forced reset only: waking deliveries re-armed for the fresh session. */
    rearmedCount: number;
    /** Forced reset only: the kept backlog was handed to the fresh session, so it is not a fresh scenario. */
    backlogReplayed: boolean;
    readyForFreshScenario: boolean; inboundObserved: false;
    code?: string; error?: string;
  }>;
  recoverSession(agentId: string, reason: "context-overflow", waitReadyMs?: number): Promise<{
    recoveryCommitted: boolean; generationChanged: boolean; sessionChanged: boolean; turns: number;
    runtimeReady: boolean; channelConnected: boolean; reconnecting: boolean; pendingCount: number;
    rearmedCount: number; replayStatus: "scheduled" | "pending" | "consumed" | "not_started";
    remainingPendingCount: number; readyForFreshScenario: boolean; inboundObserved: false;
    code?: string; error?: string;
  }>;
  start(): Promise<void>;
  shutdown(reason?: string): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function classifyDocumentCommentReadFailure(error: unknown): {
  category: "permission_missing" | "document_access_denied" | "read_failure_unknown";
  reason: string;
} {
  const root = isRecord(error) ? error : null;
  const response = isRecord(root?.response) ? root.response : null;
  const data = isRecord(response?.data) ? response.data : null;
  const nested = isRecord(root?.error) ? root.error : null;
  const code = data?.code ?? nested?.code ?? root?.code;
  const subtype = data?.subtype ?? nested?.subtype ?? root?.subtype;
  const missingScopes = data?.missing_scopes ?? nested?.missing_scopes ?? root?.missing_scopes;
  if (code === 99991672 || subtype === "app_scope_not_applied" || (Array.isArray(missingScopes) && missingScopes.length > 0)) {
    return { category: "permission_missing", reason: "required_scope_missing" };
  }
  if (code === "permission_denied" || response?.status === 403 || root?.status === 403) {
    return { category: "document_access_denied", reason: "bot_document_access_denied" };
  }
  return { category: "read_failure_unknown", reason: "provider_read_failed_unknown" };
}

function memberPayloadData(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  let data: Record<string, unknown> | null = null;
  if (value.ok === true && isRecord(value.data)) data = value.data;
  else if (value.code === 0 && isRecord(value.data)) data = value.data;
  if (data && isRecord(data.data)) data = data.data;
  return data;
}

/** Parse both raw OpenAPI and lark-cli wrapped member/bot response shapes. */
export function memberNamesFromPayloads(payloads: readonly unknown[]): Record<string, string> {
  const names: Record<string, string> = {};
  for (const payload of payloads) {
    const data = memberPayloadData(payload);
    if (!data) continue;
    const rows = ["items", "users", "bots", "bot_infos"].flatMap((key) =>
      Array.isArray(data[key]) ? data[key] as unknown[] : []);
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const name = String(row.name || row.bot_name || row.member_id || row.open_id || row.app_id || "");
      if (!name) continue;
      for (const key of ["member_id", "open_id", "app_id", "bot_id"] as const) {
        if (row[key]) names[String(row[key])] = name;
      }
    }
  }
  return names;
}

function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function safeRuntimeStatusDiagnostic(error: unknown): string {
  return safeProviderDiagnostic(error, "Runtime entered an error state", 500);
}
function agentConfigSignature(agent: ConfiguredAgent): string {
  return JSON.stringify({
    agentId: agent.agentId, runtime: agent.runtime, model: agent.model, effort: agent.effort ?? null,
    feishuAppId: agent.feishuAppId, feishuProfile: agent.feishuProfile,
    larkConfigDir: agent.larkConfigDir, feishuDomain: agent.feishuDomain,
    feishuAppSecret: agent.feishuAppSecret, workspaceDir: agent.workspaceDir, stateDir: agent.stateDir,
    noMentionChats: agent.noMentionChats || [],
    // Only present once configured, so upgrading does not restart unchanged Agents.
    ...(agent.replyMode ? { replyMode: agent.replyMode } : {}),
    ...(agent.sandbox ? { sandbox: agent.sandbox } : {}),
    ...(agent.fastMode ? { fastMode: true } : {}),
  });
}

function loadAgents(
  env: NodeJS.ProcessEnv,
  testEventSource: boolean,
  larkinHome: string,
  reconcileAgentWorkspaceImpl: typeof reconcileAgentWorkspace,
): ConfiguredAgent[] {
  if (!env.LARKIN_AGENTS_CONFIG) throw new Error("LARKIN_AGENTS_CONFIG 缺少，必须提供非空 Agent 数组");
  let parsed: unknown;
  try { parsed = JSON.parse(env.LARKIN_AGENTS_CONFIG); }
  catch (error) { throw new Error(`LARKIN_AGENTS_CONFIG JSON 解析失败: ${errorMessage(error)}`); }
  if (!Array.isArray(parsed) || parsed.length === 0) throw new Error("LARKIN_AGENTS_CONFIG 必须是非空 Agent 数组");
  const trustedWorkspaceRoot = path.join(larkinHome, "agents");
  return parsed.map((candidate) => {
    if (!isRecord(candidate)) throw new Error("LARKIN_AGENTS_CONFIG Agent 必须是对象");
    const id = candidate.agentId;
    if (typeof id !== "string" || !/^cli_[A-Za-z0-9]+$/.test(id)
      || candidate.name !== id || candidate.feishuAppId !== id || candidate.feishuProfile !== id) {
      throw new Error("LARKIN_AGENTS_CONFIG Agent identity 必须全部等于合法 App ID");
    }
    for (const field of ["runtime", "model"] as const) {
      if (typeof candidate[field] !== "string" || !candidate[field]) {
        throw new Error(`LARKIN_AGENTS_CONFIG Agent ${id}.${field} 必须是非空字符串`);
      }
    }
    if (!testEventSource && (typeof candidate.feishuAppSecret !== "string" || !candidate.feishuAppSecret.trim()
      || !isOpenPlatformHost(candidate.feishuDomain))) {
      throw new Error(`LARKIN_AGENTS_CONFIG Agent ${id} 缺少有效 channel 凭证/domain`);
    }
    const expectedWorkspace = path.join(larkinHome, "agents", id);
    const expectedState = path.join(larkinHome, "state", "agents", id);
    if (path.resolve(String(candidate.workspaceDir || "")) !== expectedWorkspace
      || path.resolve(String(candidate.stateDir || "")) !== expectedState) {
      throw new Error(`LARKIN_AGENTS_CONFIG Agent ${id} workspaceDir/stateDir 不是 canonical single-root 路径`);
    }
    reconcileAgentWorkspaceImpl({ workspaceDir: expectedWorkspace, trustedWorkspaceRoot, lockDir: expectedState, agentId: id });
    return candidate as unknown as ConfiguredAgent;
  });
}

export function createHostShell({
  env = process.env,
  runtimeHost,
  channelPackage,
  eventSourceStartDelayMs = 2_000,
  channelDisconnectTimeoutMs = 2_000,
  channelReconnectBaseDelayMs = 2_000,
  channelReconnectMaxDelayMs = 60_000,
  channelReconnectJitterRatio = 0.2,
  channelClockJumpThresholdMs = 30_000,
  nowMs = () => Date.now(),
  redeliveryDelayMs = 5_000,
  execFileImpl = execFile,
  managedCliForAgent = (agent: ConfiguredAgent) => managedOfficialLarkCli(agent, env),
  reconcileAgentWorkspaceImpl = reconcileAgentWorkspace,
  stateStoreForImpl = createAgentStateStore,
  logImpl = (...parts: unknown[]): void => { process.stderr.write(`[host] ${parts.join(" ")}\n`); },
  onOrderedShutdownComplete,
  telemetry,
}: {
  env?: NodeJS.ProcessEnv;
  runtimeHost: RuntimeHost;
  channelPackage?: ChannelPackage;
  eventSourceStartDelayMs?: number;
  channelDisconnectTimeoutMs?: number;
  channelReconnectBaseDelayMs?: number;
  channelReconnectMaxDelayMs?: number;
  channelReconnectJitterRatio?: number;
  channelClockJumpThresholdMs?: number;
  nowMs?: () => number;
  redeliveryDelayMs?: number;
  execFileImpl?: typeof execFile;
  managedCliForAgent?: (agent: ConfiguredAgent) => ReturnType<typeof managedOfficialLarkCli>;
  reconcileAgentWorkspaceImpl?: typeof reconcileAgentWorkspace;
  stateStoreForImpl?: typeof createAgentStateStore;
  logImpl?: (...parts: unknown[]) => void;
  onOrderedShutdownComplete?: (exitCode: number) => void;
  telemetry?: TelemetryRuntime;
}): HostShell {
  const eventCommand = env.LARKIN_FEISHU_EVENT_CMD || "";
  const eventFile = env.LARKIN_FEISHU_EVENT_FILE || "";
  const testEventSource = Boolean(eventCommand || eventFile);
  if (testEventSource && env.LARKIN_FEISHU_DRYRUN !== "1") {
    throw new Error("LARKIN_FEISHU_EVENT_CMD/FILE 是测试注入，仅允许在 LARKIN_FEISHU_DRYRUN=1 时使用");
  }
  const larkinHome = env.LARKIN_HOME;
  const configDir = env.LARKIN_CONFIG_DIR;
  const serverId = env.LARKIN_SERVER_ID;
  if (!larkinHome || !configDir) throw new Error("LARKIN_HOME 和 LARKIN_CONFIG_DIR 是必需的 root 配置");
  if (path.resolve(larkinHome) !== path.resolve(configDir)) throw new Error("LARKIN_HOME 与 LARKIN_CONFIG_DIR 必须是同一个 root");
  if (!serverId) throw new Error("LARKIN_SERVER_ID 是必需的 strict server identity");
  const daemonStartedAt = new Date().toISOString();
  const agents = loadAgents(env, testEventSource, larkinHome, reconcileAgentWorkspaceImpl);
  const log = (...parts: unknown[]): void => { logImpl(...parts); };
  const stores = new Map<string, AgentStateStore>();
  const stateStore = (subject: { agentId: string }): AgentStateStore => {
    const agent = agents.find((candidate) => candidate.agentId === subject.agentId)
      ?? ("stateDir" in subject ? subject as ConfiguredAgent : null);
    if (!agent) throw new Error(`未知 Agent state store: ${subject.agentId}`);
    let store = stores.get(agent.agentId);
    if (!store) {
      store = stateStoreForImpl(larkinHome, agent.agentId);
      if (path.resolve(store.paths.root) !== path.resolve(agent.stateDir)) throw new Error(`Agent ${agent.agentId} state store 路径不一致`);
      stores.set(agent.agentId, store);
    }
    return store;
  };
  const hostState = new HostStateProjection(stateStore, log);
  const markRuntimeTransition = (agent: ConfiguredAgent, reason: string): void => {
    hostState.updateStatus(agent, {
      runtimeReadiness: { runtime: agent.runtime, state: "unavailable", reason, nextAction: "Wait for the current daemon epoch to publish Runtime readiness.", observedAt: new Date().toISOString() },
    });
  };
  const unresolvedCurrentAuth = (agent: ConfiguredAgent): PersistedAuthFailure | null => {
    try {
      const persisted = parsePersistedAuthFailure(stateStore(agent).readJson<Partial<AgentState>>("agentState", {}));
      if (!persisted) return null;
      // 只使用当前 agentState 作用域标记，不扫描历史 delivery 的 authProvider。
      return authFailureAppliesTo({
        runtime: agent.runtime,
        model: agent.model,
      }, persisted) ? persisted : null;
    } catch {
      return null;
    }
  };
  const projectReadyUnlessUnresolvedAuth = (agent: ConfiguredAgent, observedAt: string): void => {
    const failure = unresolvedCurrentAuth(agent);
    if (failure) {
      hostState.updateStatus(agent, {
        runtimeReadiness: { ...readinessForPersistedAuthFailure(failure), observedAt },
      });
      return;
    }
    hostState.updateStatus(agent, { runtimeReadiness: { runtime: agent.runtime, state: "ready", observedAt } });
  };
  const projectFallbackRuntimeReadiness = (
    agent: ConfiguredAgent,
    observedAt: string,
    fallback: { state: "missing" | "unavailable"; reason: string; nextAction?: string },
    preserveCurrentUnavailableDiagnostic = false,
  ): void => {
    const failure = unresolvedCurrentAuth(agent);
    if (failure) {
      hostState.updateStatus(agent, {
        runtimeReadiness: { ...readinessForPersistedAuthFailure(failure), observedAt },
      });
      return;
    }
    const currentReadiness = hostState.readStatus(agent).runtimeReadiness as {
      runtime?: string; state?: string; observedAt?: string; reason?: unknown; nextAction?: unknown;
    } | undefined;
    const observedMs = Date.parse(String(currentReadiness?.observedAt || ""));
    const daemonStartedMs = Date.parse(daemonStartedAt);
    const currentEpoch = currentReadiness?.runtime === agent.runtime
      && Number.isFinite(observedMs) && Number.isFinite(daemonStartedMs) && observedMs >= daemonStartedMs;
    if (currentEpoch && (currentReadiness?.state === "missing" || currentReadiness?.state === "unauthenticated" || currentReadiness?.state === "incompatible")) return;
    if (currentEpoch && preserveCurrentUnavailableDiagnostic && currentReadiness?.state === "unavailable"
      && typeof currentReadiness.reason === "string" && currentReadiness.reason.trim()) {
      hostState.updateStatus(agent, {
        runtimeReadiness: { ...currentReadiness, runtime: agent.runtime, state: "unavailable", observedAt },
      });
      return;
    }
    hostState.updateStatus(agent, {
      runtimeReadiness: { runtime: agent.runtime, ...fallback, observedAt },
    });
  };
  const inboundFailureReason = "Inbound Runtime delivery failed non-retryably; durable Inbox/ledger state is retained for recovery.";
  const inboundFailureNextAction = "Inspect the delivery/status error, correct the Runtime or canonical Inbox state, then restart to replay safely.";
  const failedDeliveryMessageIds = (health: unknown): string[] => isRecord(health) && Array.isArray(health.messageIds)
    ? health.messageIds.filter((id): id is string => typeof id === "string" && Boolean(id)) : [];
  const recordInboundDeliveryFailure = (
    agent: ConfiguredAgent,
    code: "non_retryable_receipt" | "runtime_delivery_exception" | "runtime_delivery_event",
    messageId?: string,
  ): void => {
    const at = new Date().toISOString();
    const reason = inboundFailureReason;
    const nextAction = inboundFailureNextAction;
    // Every failed message keeps owing a proven consumption: a later failure may
    // add one, but it must not drop an earlier requirement.
    const messageIds = [...new Set([...failedDeliveryMessageIds(hostState.readStatus(agent).inboundDeliveryHealth),
      ...(typeof messageId === "string" && messageId ? [messageId] : [])])];
    hostState.updateStatus(agent, {
      inboundDeliveryHealth: { state: "error", code, at, reason, nextAction, ...(messageIds.length ? { messageIds } : {}) },
    });
    projectFallbackRuntimeReadiness(agent, at, { state: "unavailable", reason, nextAction }, true);
    hostState.recordStatusError(agent, `${reason} ${nextAction} code=${code}`);
  };
  /**
   * The inbound failure diagnostic is durable evidence, not a latch: once the
   * canonical Inbox/ledger snapshot proves these exact messages were consumed,
   * health returns to healthy without a restart and without a new turn. Only the
   * readiness written by this failure is restored; an independent prerequisite,
   * authentication or Runtime diagnostic is left untouched.
   */
  const clearProvenInboundDeliveryHealth = (agent: ConfiguredAgent): void => {
    const status = hostState.readStatus(agent);
    const health = status.inboundDeliveryHealth;
    if (!isRecord(health) || health.state !== "error") return;
    const messageIds = failedDeliveryMessageIds(health);
    if (!messageIds.length) return;
    let proven = false;
    try { proven = stateStore(agent).provenConsumedInboundDeliveries(messageIds); }
    catch (error) { log(`投递健康校验失败 agent=${agent.name}: ${errorMessage(error)}`); return; }
    if (!proven) return;
    const at = new Date().toISOString();
    hostState.updateStatus(agent, { inboundDeliveryHealth: { state: "healthy", at } });
    const readiness = status.runtimeReadiness;
    if (isRecord(readiness) && readiness.state === "unavailable" && readiness.reason === inboundFailureReason) {
      projectReadyUnlessUnresolvedAuth(agent, at);
    }
    log(`投递健康已恢复 agent=${agent.name} messages=${messageIds.join(",")}`);
  };
  const agentStates = new Map<string, AgentStateRecord>();
  const mergePersistedAgentState = (record: AgentStateRecord): void => {
    const latest = record.store.readJson<Partial<AgentState>>("agentState", {});
    if (isRecord(latest.previousSessions)) {
      record.state.previousSessions = {
        ...latest.previousSessions,
        ...(record.state.previousSessions ?? {}),
      };
    }
    const persisted = parsePersistedAuthFailure(latest);
    if (persisted) {
      record.state.authFailure = persisted;
      if (persisted.kind === "missing-provider" && persisted.provider) {
        record.state.authFailureProvider = persisted.provider;
      } else {
        delete record.state.authFailureProvider;
      }
    } else {
      delete record.state.authFailure;
      delete record.state.authFailureProvider;
    }
  };
  const saveAgentState = (record: AgentStateRecord): void => {
    try {
      mergePersistedAgentState(record);
      record.store.writeJson("agentState", record.state);
    }
    catch (error) { log(`agent-state 写失败: ${errorMessage(error)}`); }
  };
  const initializeAgentState = (agent: ConfiguredAgent): AgentStateRecord => {
    const existing = agentStates.get(agent.agentId);
    if (existing) return existing;
    const store = stateStore(agent);
    let state: AgentState;
    try {
      const loaded = store.readJson<Partial<AgentState>>("agentState", {});
      state = {
        ...loaded,
        sessions: isRecord(loaded.sessions) ? loaded.sessions as Record<string, string> : {},
        ...(isRecord(loaded.previousSessions) ? { previousSessions: loaded.previousSessions as AgentState["previousSessions"] } : {}),
      };
    } catch { state = { sessions: {} }; }
    state.agentId = agent.agentId;
    const record = { store, state };
    agentStates.set(agent.agentId, record);
    saveAgentState(record);
    log(`agent 身份: name=${agent.name} agentId=${agent.agentId} sessions=${JSON.stringify(state.sessions)}`);
    return record;
  };
  for (const agent of agents) initializeAgentState(agent);

  const processingEyes = new ProcessingEyeOrchestrator({
    execFile: execFileImpl,
    log,
    recordStatusError: (agent, text) => hostState.recordStatusError(agent, text),
    readPending: (agent) => stateStore(agent as ConfiguredAgent).readJson<{ items?: Array<{ msgId: string; reactionId: string }> }>("pendingReact", {}).items || [],
    writePending: (agent, items) => stateStore(agent as ConfiguredAgent).writeJson("pendingReact", { items }),
    cliForAgent: (agent) => {
      const managed = managedCliForAgent(agent as ConfiguredAgent);
      return { command: managed.command.command, argsPrefix: managed.command.argsPrefix, env: managed.env };
    },
  });
  const larkApi = (
    agent: ConfiguredAgent,
    method: string,
    apiPath: string,
    data: unknown,
    params?: Record<string, string | number | boolean | null | undefined> | null,
  ): Promise<Record<string, unknown> | null> =>
    new Promise((resolve) => processingEyes.larkApi(agent, method, apiPath, data, params ?? null, (_error, result) => resolve(result)));
  const fetchMemberPayload = (agent: ConfiguredAgent, args: string[]): Promise<unknown> => new Promise((resolve) => {
    const managed = managedCliForAgent(agent);
    execFileImpl(managed.command.command, [...managed.command.argsPrefix, "im", ...args, "--json"], {
      encoding: "utf8",
      timeout: 10_000,
      env: managed.env,
    }, (error, stdout) => {
      if (error) log(`成员表子查询失败 agent=${agent.name}: ${errorMessage(error).slice(0, 100)}`);
      try { resolve(JSON.parse(String(stdout))); }
      catch { resolve(null); }
    });
  });
  const fetchChatNames = async (agent: ConfiguredAgent, chatId: string): Promise<Record<string, string> | null> => {
    const payloads = await Promise.all([
      fetchMemberPayload(agent, ["chat.members", "get", "--chat-id", chatId, "--member-id-type", "open_id", "--page-all"]),
      fetchMemberPayload(agent, ["chat.members", "bots", "--chat-id", chatId]),
    ]);
    const names = memberNamesFromPayloads(payloads);
    if (!Object.keys(names).length) {
      log(`成员表拉取失败 agent=${agent.name} chat=${chatId}`);
      return null;
    }
    return names;
  };
  const signatureTtl = 6 * 60 * 60 * 1000;
  const signatureFailTtl = 10 * 60 * 1000;
  const signatureNotFoundTtl = 7 * 24 * 60 * 60 * 1000;
  const fetchSenderSignature = async (agent: ConfiguredAgent, openId: string) => {
    const response = await larkApi(agent, "GET", `/open-apis/contact/v3/users/${openId}`, null, { user_id_type: "open_id" });
    const data = response && isRecord(response.data) ? response.data : null;
    const user = data && isRecord(data.user) ? data.user : null;
    if (!user) return { desc: null, name: null, ok: false, ttl: response ? signatureNotFoundTtl : signatureFailTtl };
    return {
      desc: String(user.description || "").trim() || null,
      name: user.name ? String(user.name) : null,
      ok: true,
      ttl: signatureTtl,
    };
  };
  const senderIdentity = new SenderIdentityCache({
    state: hostState,
    fetchChatNames,
    fetchSenderSignature,
    signatureFailureTtlMs: signatureFailTtl,
  });
  const envelopeProjector = new HostEnvelopeProjector(
    hostState,
    (agent, chatId, senderId) => senderIdentity.noteUnknownSender(agent, chatId, senderId),
    undefined,
    undefined,
    "larkin",
  );
  const hydrateBotIdentity = (agent: ConfiguredAgent): void => {
    if (!agent.botOpenId) {
      try {
        const cached = stateStore(agent).readJson<{ open_id?: string; name?: string | null }>("botIdentity", {});
        if (cached.open_id) { agent.botOpenId = cached.open_id; agent.botName = cached.name || null; }
      } catch { /* first run */ }
    }
    agent.displayName = agent.botName || agent.displayName || null;
  };
  const prepareAgentState = (agent: ConfiguredAgent): void => {
    fs.mkdirSync(agent.stateDir, { recursive: true });
    hydrateBotIdentity(agent);
    processingEyes.restoreAndClear(agent);
    try {
      const known = new Set(Object.values(hostState.loadMap(agent)).filter((value) => /^oc_/.test(String(value))));
      for (const chatId of known) void senderIdentity.ensureChatNames(agent, chatId, 0);
    } catch { /* no map */ }
    senderIdentity.warmSenderProfiles(agent);
  };
  for (const agent of agents) prepareAgentState(agent);
  const reminder = new HostReminderOrchestrator({ agents, stateStore, envelopeProjector, deliveryTarget: runtimeHost, log });
  const auditRegistry = inboxAuditRegistryFile(larkinHome);
  const auditRetryJournal = inboxAuditRetryFile(larkinHome);
  let auditRetryTimer: NodeJS.Timeout | null = null;
  let auditRetryAttempt = 0;
  const reconcileAuditRetries = (): number => {
    try { return reconcileInboxAuditTargetRetries(auditRegistry, auditRetryJournal).remaining; }
    catch (error) { log(`inbox audit retry 读取失败: ${boundedInboxAuditDiagnostic(error)}`); return 1; }
  };
  const scheduleAuditRetry = (): void => {
    if (auditRetryTimer || auditRetryAttempt >= 5) return;
    const delay = [100, 250, 1_000, 3_000, 10_000][auditRetryAttempt++]!;
    auditRetryTimer = setTimeout(() => {
      auditRetryTimer = null;
      if (reconcileAuditRetries() > 0) scheduleAuditRetry();
      else auditRetryAttempt = 0;
    }, delay);
    auditRetryTimer.unref?.();
  };
  const inboxAudit = new InboxAuditHeartbeat({
    agents,
    stateStore,
    runtimeHost,
    log,
    configFile: path.join(larkinHome, "config.json"),
    schedule(agent) {
      try { return resolveInboxAuditSchedule(loadConfig(env).config, agent.agentId); }
      catch (error) {
        log(`inbox audit schedule 读取失败 agent=${agent.agentId}: ${errorMessage(error)}`);
        return { enabled: false, intervalMs: INBOX_AUDIT_CADENCE_MS };
      }
    },
    shouldDispatch(agent) {
      try { return hasPendingInboxAuditTargets(auditRegistry, agent.agentId); }
      catch (error) {
        log(`inbox audit pending 读取失败 agent=${agent.agentId}: ${errorMessage(error)}`);
        return false;
      }
    },
  });
  const seenEventIds = new Set<string>();
  const inFlightEventIds = new Set<string>();
  const onFeishuMessage = async (agent: ConfiguredAgent, event: FeishuInboundEvent, options?: { wake?: boolean }): Promise<void> => {
    const wake = options?.wake !== false;
    const eventKey = `${agent.agentId}:${event.event_id || event.message_id || ""}`;
    if (event.event_id && (seenEventIds.has(eventKey) || inFlightEventIds.has(eventKey))) return;
    if (agent.botOpenId && event.sender_id === agent.botOpenId) { log(`agent=${agent.name} 跳过自己发的消息`); return; }
    const telemetryMessageId = String(event.message_id || event.event_id || eventKey);
    let canonicalInboxDurable = false;
    let canonicalMessageId = "";
    if (wake) telemetry?.beginMessage(agent.agentId, telemetryMessageId);
    if (event.event_id) inFlightEventIds.add(eventKey);
    try {
      const receive = async (): Promise<Record<string, unknown> | null> => {
        const [names, signature] = await Promise.all([
          senderIdentity.ensureChatNames(agent, event.chat_id, 3_000),
          event._sender_is_bot ? Promise.resolve(null) : senderIdentity.ensureSenderSignature(agent, event.sender_id, 3_000),
        ]);
        const projected = envelopeProjector.projectInbound(agent, event, { anchorReply: wake, names, signature }) as unknown as Record<string, unknown>;
        projected.target = targetKeyOfInboxEnvelope({ ...projected, chat_id: event.chat_id, thread_id: event.thread_id });
        if (wake) projected.wake = true;
        const candidate = projectInboxEnvelope(projected, {
          chat_id: event.chat_id,
          thread_id: event.thread_id,
          ...(event.create_time !== undefined ? { create_time: String(event.create_time) } : {}),
          sender_id: event.sender_id,
          content: String(projected.content ?? event.content ?? ""),
        });
        let append: ReturnType<AgentStateStore["appendCanonicalInboxOnce"]>;
        try { append = stateStore(agent).appendCanonicalInboxOnce(candidate); }
        catch (error) { throw new Error(`inbox 写失败: ${errorMessage(error)}`); }
        canonicalInboxDurable = true;
        if (typeof candidate.message_id === "string") canonicalMessageId = candidate.message_id;
        // An event becomes permanently transport-seen only after the canonical
        // append/dedupe decision is durable. Agent model-seen state is untouched.
        if (event.event_id) seenEventIds.add(eventKey);
        if (append.status === "duplicate_consumed") return null;
        const auditSourceSeq = Number((append.envelope as { target_seq?: unknown }).target_seq);
        try {
          observeInboxAuditTarget(auditRegistry, agent.agentId, { ...event, wake, source_seq: auditSourceSeq });
          discardInboxAuditTargetRetry(auditRetryJournal, agent.agentId, { ...event, source_seq: auditSourceSeq });
        } catch (error) {
          try {
            enqueueInboxAuditTargetRetry(auditRetryJournal, agent.agentId, { ...event, wake, source_seq: auditSourceSeq });
            scheduleAuditRetry();
            log(`inbox audit target 延后重试: ${boundedInboxAuditDiagnostic(error)}`);
          } catch (retryError) { log(`inbox audit target 未持久化: ${boundedInboxAuditDiagnostic(retryError)}`); }
        }
        const inboxEnvelope = append.envelope;
        if (append.status === "appended") hostState.appendConversation(agent, {
          direction: "in", from: inboxEnvelope.sender_name, senderType: inboxEnvelope.sender_type,
          target: String(inboxEnvelope.target || targetFor(event).target), wake, text: event.content, messageId: inboxEnvelope.message_id,
          at: inboxEnvelope.timestamp || new Date().toISOString(),
        });
        return inboxEnvelope as Record<string, unknown>;
      };
      const inboxEnvelope = wake && telemetry
        ? await telemetry.phase(telemetryMessageId, "feishu.receive", SpanKind.CONSUMER, receive)
        : await receive();
      if (!wake || !inboxEnvelope) return;
      const receipt = await runtimeHost.deliver(agent.agentId, inboxEnvelope);
      if (receipt.status === "error") {
        recordInboundDeliveryFailure(agent, "non_retryable_receipt", String(inboxEnvelope.message_id || ""));
        hostState.appendStatusLog(agent, "deliverLog", {
          at: new Date().toISOString(), status: "error",
          reason: "non-retryable Runtime delivery error; durable recovery state retained",
        }, 80);
        return;
      }
      hostState.appendStatusLog(agent, "deliverLog", {
        from: inboxEnvelope.sender_name,
        target: String(inboxEnvelope.target || targetFor(event).target),
        excerpt: safeConversationExcerpt(event.content, 180),
        at: new Date().toISOString(),
      }, 30);
      if (inboxEnvelope.sender_type === "human" || inboxEnvelope.sender_type === "agent") {
        // 只有私聊或入站 @bot 才点 OnIt。
        if (shouldShowProcessingEye({
          chatType: event.chat_type,
          channelType: typeof inboxEnvelope.channel_type === "string" ? inboxEnvelope.channel_type : undefined,
          parentChannelType: typeof inboxEnvelope.parent_channel_type === "string" ? inboxEnvelope.parent_channel_type : undefined,
          mentionedBot: event._mentioned_bot === true,
        })) {
          processingEyes.add(agent, String(inboxEnvelope.message_id || ""));
        } else {
          log(`👀 跳过群未@消息 agent=${agent.name} chat=${event.chat_id}`);
        }
      }
      if (receipt.status === "deferred") log(`Runtime 暂缓投递，消息保留在 inbox seq=${inboxEnvelope.seq}: ${receipt.reason}`);
    } catch (error) {
      if (wake) telemetry?.delivery(agent.agentId, telemetryMessageId, "error");
      if (canonicalInboxDurable) {
        log(`onFeishuMessage Runtime delivery failed agent=${agent.name}; canonical Inbox retained`);
        recordInboundDeliveryFailure(agent, "runtime_delivery_exception", canonicalMessageId);
      } else {
        log(`onFeishuMessage 异常 agent=${agent.name}: ${error instanceof Error ? error.stack || error.message : String(error)}`);
        hostState.recordStatusError(agent, `onFeishuMessage: ${errorMessage(error)}`);
      }
    } finally {
      if (event.event_id) inFlightEventIds.delete(eventKey);
    }
  };
  const interactionChannels = new Map<string, LarkChannel>();
  // Card reply mode: the Host streams each polled message's reply into a Feishu card.
  const cardReplyAgent = (agentId: string): boolean =>
    (agents.find((agent) => agent.agentId === agentId)?.replyMode ?? replyModeFromEnv(env)) === "card";
  const streamReplies = new StreamReplyCoordinator({
    channelFor: (agentId) => interactionChannels.get(agentId) as unknown as StreamReplyChannel | undefined,
    resolveSource: (agentId) => stateStore({ agentId }).resolveCurrentInboxSource(),
    log,
  });
  const interaction = new HostInteractionOrchestrator({
    agents,
    stateStore,
    deliveryTarget: runtimeHost,
    channelFor: (agent) => interactionChannels.get(agent.agentId),
    log,
    markProcessing: (agent, cardMessageId) => processingEyes.add(agent as ConfiguredAgent, cardMessageId),
  });
  const emptyPendingDocumentComments = (): PendingDocumentCommentState => ({ version: 3, items: {} });
  const validPendingDocumentComment = (value: unknown): value is PendingDocumentComment => {
    if (!isRecord(value)) return false;
    const validSubscription = (value.subscriptionMode === "subscribed"
      && value.subscriptionStatus === "platform-verified"
      && value.subscriptionSource === "platform-status"
      && value.subscriptionDimension === "application")
      || (value.subscriptionMode === "none" && value.subscriptionStatus === "safe-default"
        && (value.subscriptionSource === "legacy-default" || value.subscriptionSource === "setup-default")
        && value.subscriptionDimension === null)
      || (value.subscriptionMode === "none" && value.subscriptionStatus === "requested-unverified"
        && value.subscriptionSource === "setup-opt-in"
        && value.subscriptionDimension === "application");
    return typeof value.messageId === "string" && /^doc_comment_[0-9a-f]{32}$/.test(value.messageId)
      && typeof value.fileToken === "string" && /^[A-Za-z0-9_-]+$/.test(value.fileToken)
      && typeof value.fileType === "string" && ["doc", "docx", "sheet", "file"].includes(value.fileType)
      && typeof value.commentId === "string" && /^[A-Za-z0-9_-]+$/.test(value.commentId)
      && (value.replyId === undefined || (typeof value.replyId === "string" && /^[A-Za-z0-9_-]+$/.test(value.replyId)))
      && typeof value.operatorOpenId === "string" && !!value.operatorOpenId
      && Number.isSafeInteger(value.timestamp) && Number(value.timestamp) > 0
      && typeof value.noticeType === "string" && !!value.noticeType
      && validSubscription
      && typeof value.mentionedBot === "boolean"
      && (value.subscriptionMode !== "none" || value.mentionedBot === true)
      && typeof value.queuedAt === "string" && Number.isFinite(Date.parse(value.queuedAt));
  };
  const normalizePendingDocumentComments = (value: unknown): PendingDocumentCommentState => {
    const normalized = emptyPendingDocumentComments();
    const raw = isRecord(value) && isRecord(value.items) ? value.items : null;
    if (!raw) return normalized;
    for (const [messageId, candidate] of Object.entries(raw)) {
      if (Object.keys(normalized.items).length >= PENDING_DOCUMENT_COMMENT_LIMIT) break;
      if (validPendingDocumentComment(candidate) && candidate.messageId === messageId) normalized.items[messageId] = candidate;
      // Older rows whose acceptance depended on an IM mention policy cannot
      // prove the new subscription boundary. Drop them during the bounded v3 upgrade
      // of guessing authorization or allowing stale rows to consume capacity.
    }
    return normalized;
  };
  const withPendingDocumentComments = <R>(
    agent: ConfiguredAgent,
    operation: (state: PendingDocumentCommentState) => R,
  ): R => stateStore(agent).mutateJson<Record<string, unknown>, R>(
    "documentComments",
    emptyPendingDocumentComments() as unknown as Record<string, unknown>,
    (raw) => {
      const normalized = normalizePendingDocumentComments(raw);
      for (const key of Object.keys(raw)) delete raw[key];
      Object.assign(raw, normalized);
      return operation(raw as unknown as PendingDocumentCommentState);
    },
  );
  const pendingRecord = (
    agent: ConfiguredAgent,
    event: CommentEvent,
    subscription: EffectiveDocumentCommentSubscription,
  ): PendingDocumentComment => ({
    messageId: documentCommentMessageId(agent.agentId, event),
    fileToken: event.fileToken,
    fileType: event.fileType,
    commentId: event.commentId,
    ...(event.replyId ? { replyId: event.replyId } : {}),
    operatorOpenId: event.operator.openId,
    timestamp: event.timestamp,
    noticeType: documentCommentNoticeType(event),
    subscriptionMode: subscription.mode,
    subscriptionStatus: subscription.status,
    subscriptionSource: subscription.source,
    subscriptionDimension: subscription.dimension,
    mentionedBot: event.mentionedBot,
    queuedAt: new Date().toISOString(),
  });
  const pendingEvent = (record: PendingDocumentComment): CommentEvent => ({
    fileToken: record.fileToken,
    fileType: record.fileType,
    commentId: record.commentId,
    ...(record.replyId ? { replyId: record.replyId } : {}),
    operator: { openId: record.operatorOpenId },
    mentionedBot: record.mentionedBot,
    timestamp: record.timestamp,
    raw: { notice_type: record.noticeType },
  });
  const pendingDocumentComment = (agent: ConfiguredAgent, messageId: string): PendingDocumentComment | null =>
    withPendingDocumentComments(agent, (state) => state.items[messageId] ?? null);
  const persistPendingDocumentComment = (agent: ConfiguredAgent, record: PendingDocumentComment): PendingDocumentComment =>
    withPendingDocumentComments(agent, (state) => {
      const existing = state.items[record.messageId];
      if (existing) return existing;
      if (Object.keys(state.items).length >= PENDING_DOCUMENT_COMMENT_LIMIT) {
        throw Object.assign(new Error("document comment pending capacity exhausted"), { code: "PENDING_DOCUMENT_COMMENT_CAPACITY" });
      }
      state.items[record.messageId] = record;
      return record;
    });
  const removePendingDocumentComment = (agent: ConfiguredAgent, messageId: string): void => {
    withPendingDocumentComments(agent, (state) => {
      delete state.items[messageId];
    });
  };
  const readPendingDocumentComments = (agent: ConfiguredAgent): PendingDocumentComment[] =>
    withPendingDocumentComments(agent, (state) => Object.values(state.items));
  const recordDocumentCommentFailure = (agent: ConfiguredAgent, category: string, reason: string): void => {
    hostState.updateStatus(agent, {
      documentCommentLastErrorAt: new Date().toISOString(),
      documentCommentLastError: reason,
      documentCommentLastErrorCategory: category,
    });
  };
  const processPendingDocumentCommentOnce = async (
    agent: ConfiguredAgent, record: PendingDocumentComment, channel: LarkChannel,
  ): Promise<void> => {
    const event = pendingEvent(record);
    let context;
    try {
      const resolve = () => resolveDocumentCommentContext(channel.comments, event);
      context = await (telemetry?.phase(record.messageId, "document.comment.resolve", SpanKind.CLIENT, resolve) ?? resolve());
    } catch (error) {
      const diagnostic = classifyDocumentCommentReadFailure(error);
      recordDocumentCommentFailure(agent, diagnostic.category, diagnostic.reason);
      throw new Error("评论正文读取失败（检查 scope、发布状态与 Bot 文档访问权）");
    }
    if (!context) {
      removePendingDocumentComment(agent, record.messageId);
      recordDocumentCommentFailure(agent, "comment_unavailable_or_empty", "comment_unavailable_or_empty");
      log(`document comment 已终止处理 agent=${agent.name} reason=comment_unavailable_or_empty`);
      return;
    }
    const envelope = projectDocumentCommentEnvelope({
      agentId: agent.agentId,
      event,
      context,
      subscription: {
        mode: record.subscriptionMode,
        status: record.subscriptionStatus,
        source: record.subscriptionSource,
        dimension: record.subscriptionDimension,
        mentionedBot: record.mentionedBot,
      },
    });
    let preparation;
    try {
      const persistInbox = async () => stateStore(agent).prepareInboxDelivery(envelope);
      preparation = await (telemetry?.phase(record.messageId, "document.comment.inbox", SpanKind.PRODUCER, persistInbox) ?? persistInbox());
    }
    catch {
      recordDocumentCommentFailure(agent, "inbox_write_failure", "canonical_inbox_write_failed");
      throw new Error("document comment canonical Inbox 写入失败");
    }
    if (!["appended", "present"].includes(preparation)) {
      removePendingDocumentComment(agent, record.messageId);
      telemetry?.filterMessage(record.messageId, "duplicate");
      log(`document comment 重复已去重 agent=${agent.name} state=${preparation}`);
      return;
    }
    // Canonical Inbox/delivery state is now the recovery authority.
    removePendingDocumentComment(agent, record.messageId);
    const receipt = await runtimeHost.deliver(agent.agentId, envelope);
    if (receipt.status === "error") throw new Error("document comment Runtime 投递失败（canonical Inbox 已保留）");
    hostState.updateStatus(agent, {
      documentCommentLastAcceptedAt: new Date().toISOString(),
      documentCommentLastError: null,
      documentCommentLastErrorAt: null,
      documentCommentLastErrorCategory: null,
    });
    log(`document comment ${preparation === "appended" ? "已入箱" : "补投"} agent=${agent.name} mode=${context.isWhole ? "top-level" : "in-thread"} delivery=${receipt.status}`);
  };
  const processingDocumentComments = new Map<string, Promise<void>>();
  const processPendingDocumentComment = (
    agent: ConfiguredAgent, record: PendingDocumentComment, channel: LarkChannel,
  ): Promise<void> => {
    const key = `${agent.agentId}:${record.messageId}`;
    const active = processingDocumentComments.get(key);
    if (active) return active;
    const processing = processPendingDocumentCommentOnce(agent, record, channel)
      .finally(() => processingDocumentComments.delete(key));
    processingDocumentComments.set(key, processing);
    return processing;
  };
  const replayingDocumentComments = new Map<string, Promise<void>>();
  const replayPendingDocumentComments = (agent: ConfiguredAgent, channel: LarkChannel): Promise<void> => {
    const active = replayingDocumentComments.get(agent.agentId);
    if (active) return active;
    const replay = (async () => {
      for (const record of readPendingDocumentComments(agent)) {
        try {
          telemetry?.beginMessage(agent.agentId, record.messageId, "document_comment");
          const replayOne = () => processPendingDocumentComment(agent, record, channel);
          await (telemetry?.phase(record.messageId, "document.comment.replay", SpanKind.CONSUMER, replayOne) ?? replayOne());
        }
        catch { log(`document comment 待处理记录仍需恢复 agent=${agent.name} reason=processing_failed`); }
      }
    })().finally(() => replayingDocumentComments.delete(agent.agentId));
    replayingDocumentComments.set(agent.agentId, replay);
    return replay;
  };
  const onDocumentComment = async (agent: ConfiguredAgent, event: CommentEvent, channel: LarkChannel): Promise<void> => {
    const messageId = documentCommentMessageId(agent.agentId, event);
    telemetry?.beginMessage(agent.agentId, messageId, "document_comment");
    const receive = async () => undefined;
    await (telemetry?.phase(messageId, "document.comment.receive", SpanKind.CONSUMER, receive) ?? receive());
    const existing = pendingDocumentComment(agent, messageId);
    if (existing) {
      const replayOne = () => processPendingDocumentComment(agent, existing, channel);
      await (telemetry?.phase(messageId, "document.comment.replay", SpanKind.CONSUMER, replayOne) ?? replayOne());
      return;
    }
    const gate = async (): Promise<{ subscription: EffectiveDocumentCommentSubscription; rejected?: "subscription_unverified" | "self_or_missing_operator" | "unsupported_file_type" }> => {
      let subscription: EffectiveDocumentCommentSubscription;
      try { subscription = readDocumentCommentSubscription(larkinHome, agent.feishuProfile); }
      catch {
        subscription = { mode: "none", status: "safe-default", source: "legacy-default", dimension: null };
        log(`document comment subscription 状态不可读，使用安全默认 agent=${agent.name}`);
      }
      if (subscription.mode !== "subscribed" && !event.mentionedBot) return { subscription, rejected: "subscription_unverified" };
      if (!event.operator.openId || event.operator.openId === agent.botOpenId || event.operator.openId === channel.botIdentity?.openId) {
        return { subscription, rejected: "self_or_missing_operator" };
      }
      if (!["doc", "docx", "sheet", "file"].includes(event.fileType)) return { subscription, rejected: "unsupported_file_type" };
      return { subscription };
    };
    const gated = await (telemetry?.phase(messageId, "document.comment.gate", SpanKind.INTERNAL, gate) ?? gate());
    const subscription = gated.subscription;
    if (gated.rejected === "subscription_unverified") {
      telemetry?.filterMessage(messageId, gated.rejected);
      log(`document comment 未 @Bot 且无已验证订阅，忽略 agent=${agent.name} status=${subscription.status} source=${subscription.source}`);
      return;
    }
    if (gated.rejected === "self_or_missing_operator") {
      telemetry?.filterMessage(messageId, gated.rejected);
      log(`document comment 自身或缺少操作者，忽略 agent=${agent.name}`);
      return;
    }
    if (gated.rejected === "unsupported_file_type") {
      telemetry?.filterMessage(messageId, gated.rejected);
      recordDocumentCommentFailure(agent, "comment_unavailable_or_empty", "unsupported_file_type");
      log(`document comment 文件类型不支持，忽略 agent=${agent.name}`);
      return;
    }
    const record = pendingRecord(agent, event, subscription);
    let durableRecord: PendingDocumentComment;
    try {
      const persistPending = async () => persistPendingDocumentComment(agent, record);
      durableRecord = await (telemetry?.phase(messageId, "document.comment.pending", SpanKind.PRODUCER, persistPending) ?? persistPending());
    } catch (error) {
      if ((error as { code?: unknown }).code === "PENDING_DOCUMENT_COMMENT_CAPACITY") {
        recordDocumentCommentFailure(agent, "pending_capacity_exhausted", "pending_capacity_exhausted");
        throw new Error("document comment pending capacity exhausted；现有待处理记录已原样保留");
      }
      recordDocumentCommentFailure(agent, "pending_state_failure", "pending_record_write_failed");
      throw new Error("document comment pending recovery record 写入失败");
    }
    await processPendingDocumentComment(agent, durableRecord, channel);
  };
  const channelBusiness = new HostChannelBusiness({
    state: hostState,
    stateStore,
    onMessage: onFeishuMessage,
    onComment: (agent, event, channel) => onDocumentComment(agent as ConfiguredAgent, event, channel as LarkChannel),
    onReconnected: (agent, channel) => replayPendingDocumentComments(agent as ConfiguredAgent, channel as LarkChannel),
    mentionPolicy: (agentId, chatId) => {
      try { return resolveMentionPolicy(loadConfig(env).config, agentId, chatId).effective; }
      catch (error) {
        const startupAgent = agents.find((candidate) => candidate.agentId === agentId);
        const fallback = startupAgent?.noMentionChats?.includes(chatId) ? "free" : "require";
        log(`mention policy 刷新失败，使用已验证启动快照 agent=${agentId}: ${errorMessage(error)}`);
        return fallback;
      }
    },
    onCardAction: (agent, event) => {
      const value = isRecord(event.action.value) ? event.action.value : null;
      const nonce = typeof value?.larkin_callback_probe === "string" ? value.larkin_callback_probe : null;
      if (nonce) {
        const raw = isRecord(event.raw) ? event.raw : null;
        const header = raw && isRecord(raw.header) ? raw.header : null;
        const eventId = String(raw?.event_id || header?.event_id || "");
        let verified = false;
        try { verified = verifyCallbackProbe(larkinHome, agent.agentId, nonce, eventId); }
        catch (error) { log(`callback probe 验证失败 agent=${agent.name}: ${errorMessage(error)}`); }
        return { toast: { type: verified ? "success" : "error", content: verified
          ? "回调已真实送达，card.action.trigger 状态已验证生效。"
          : "验证卡已失效或不匹配，请重新生成 callback-probe。" } };
      }
      return interaction.handleCardAction(agent as ConfiguredAgent, event);
    },
    log,
  });

  let eventSourceStop: () => void | Promise<void> = () => {};
  let eventSourceStartTimer: NodeJS.Timeout | null = null;
  let requestOrderedShutdown: (reason: string, exitCode?: number) => Promise<void> = async () => {};
  let hotUpsert: ((agent: ConfiguredAgent) => Promise<"added" | "updated" | "unchanged">) | null = null;
  // An Agent being hot-attached joins `agents` only after its Runtime and channel are up.
  // Its Runtime already emits session and status events while starting; they resolve here.
  const attachingAgents = new Map<string, ConfiguredAgent>();
  const startEventSource = (): void => {
    let shuttingDown = false;
    const startChild = (agent: ConfiguredAgent, command: string, args: string[], childEnv: NodeJS.ProcessEnv = process.env): void => {
      log(`自定义事件源: agent=${agent.name} command=${command}`);
      const child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"], env: childEnv });
      eventSourceStop = () => { try { child.kill("SIGTERM"); } catch { /* already exited */ } };
      if (child.stdout) readline.createInterface({ input: child.stdout }).on("line", (raw) => {
        const line = raw.trim();
        if (!line) return;
        try {
          const parsed = JSON.parse(line) as unknown;
          const record = isRecord(parsed) ? parsed : {};
          const data = isRecord(record.data) ? record.data : null;
          const event = data && isRecord(data.event) ? data.event : isRecord(record.event) ? record.event : data || record;
          void onFeishuMessage(agent, event as unknown as FeishuInboundEvent);
        } catch { /* not an event */ }
      });
      child.on("exit", (code) => log(`事件源退出 agent=${agent.name} code=${code}`));
    };
    if (eventCommand) {
      const parts = eventCommand.split(" ");
      startChild(agents[0], parts[0], parts.slice(1));
      return;
    }
    if (eventFile) {
      log("文件事件源(测试):", eventFile);
      let offset = 0;
      fs.writeFileSync(eventFile, fs.existsSync(eventFile) ? fs.readFileSync(eventFile) : "");
      const fileTimer = setInterval(() => {
        try {
          const content = fs.readFileSync(eventFile, "utf8");
          if (content.length <= offset) return;
          const fresh = content.slice(offset);
          offset = content.length;
          for (const line of fresh.split("\n").filter(Boolean)) {
            try { void onFeishuMessage(agents[0], JSON.parse(line) as FeishuInboundEvent); } catch { /* partial line */ }
          }
        } catch { /* retry */ }
      }, 500);
      eventSourceStop = () => clearInterval(fileTimer);
      return;
    }
    const profileAgents = agents.filter((agent) => agent.feishuProfile);
    if (!profileAgents.length) { log("未配置 channel 事件源，入站不启动"); return; }
    interface AgentChannelController {
      agent: ConfiguredAgent;
      channel: LarkChannel | null;
      generation: number;
      attempt: number;
      lastAttemptAtMs: number;
      reconnectTimer: NodeJS.Timeout | null;
      reconnecting: boolean;
    }
    const channels: LarkChannel[] = [];
    const channelOwners = new Map<LarkChannel, ConfiguredAgent>();
    const activeChannels = new Map<string, LarkChannel>();
    const controllers = new Map<string, AgentChannelController>();
    const retryTimers = new Set<NodeJS.Timeout>();
    let droughtTimer: NodeJS.Timeout | null = null;
    const droughtMaintenance = new Map<string, {
      baselineInboundAt: number | null;
      failures: number;
      inFlight: boolean;
      retryScheduled: boolean;
      closed: boolean;
      failureRecorded: boolean;
    }>();
    const eventSourceStartedMs = nowMs();
    let fataling = false;
    const disconnectSafely = (channel: LarkChannel): Promise<void> => {
      try { return Promise.resolve(channel.disconnect?.()); }
      catch (error) { return Promise.reject(error); }
    };
    const disconnectWithinBound = (channel: LarkChannel): Promise<void> => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("channel disconnect timeout")), channelDisconnectTimeoutMs);
      disconnectSafely(channel).then(() => { clearTimeout(timer); resolve(); }, (error) => { clearTimeout(timer); reject(error); });
    });
    const ensureController = (agent: ConfiguredAgent): AgentChannelController => {
      let ctrl = controllers.get(agent.agentId);
      if (!ctrl) {
        ctrl = {
          agent,
          channel: null,
          generation: 0,
          attempt: 0,
          lastAttemptAtMs: 0,
          reconnectTimer: null,
          reconnecting: false,
        };
        controllers.set(agent.agentId, ctrl);
      } else {
        ctrl.agent = agent;
      }
      return ctrl;
    };
    const cancelPendingReconnect = (ctrl: AgentChannelController): void => {
      if (!ctrl.reconnectTimer) return;
      clearTimeout(ctrl.reconnectTimer);
      retryTimers.delete(ctrl.reconnectTimer);
      ctrl.reconnectTimer = null;
    };
    const detachChannel = (ctrl: AgentChannelController, channel: LarkChannel): void => {
      const index = channels.indexOf(channel);
      if (index >= 0) channels.splice(index, 1);
      channelOwners.delete(channel);
      if (activeChannels.get(ctrl.agent.agentId) === channel) activeChannels.delete(ctrl.agent.agentId);
      if (interactionChannels.get(ctrl.agent.agentId) === channel) interactionChannels.delete(ctrl.agent.agentId);
      if (ctrl.channel === channel) ctrl.channel = null;
    };
    const markReconnectingStatus = (agent: ConfiguredAgent): void => {
      const status = hostState.readStatus(agent);
      const latestConnected = Math.max(
        Date.parse(String(status.connectedAt || "")) || 0,
        Date.parse(String(status.reconnectedAt || "")) || 0,
      );
      hostState.updateStatus(agent, {
        reconnectingAt: new Date(Math.max(nowMs(), latestConnected + 1)).toISOString(),
      });
    };
    const formatDelayLabel = (delayMs: number): string =>
      delayMs >= 1_000 ? `${Math.round(delayMs / 1_000)}s` : `${delayMs}ms`;
    const failEventSource = (agent: ConfiguredAgent, error: unknown): void => {
      if (fataling || shuttingDown) return;
      fataling = true;
      for (const timer of retryTimers) clearTimeout(timer);
      retryTimers.clear();
      for (const ctrl of controllers.values()) {
        ctrl.reconnectTimer = null;
        ctrl.reconnecting = false;
      }
      const permanentAuth = isPermanentFeishuCredentialError(error);
      const message = `channel 入站不可用 agent=${agent.name}: ${permanentAuth ? "认证失败" : "初始化失败"}`;
      hostState.recordStatusError(agent, message);
      log(`${message}；整进程退出，请修复凭证/配置后重启`);
      requestOrderedShutdown(message, 1);
    };
    let connectAgent!: (ctrl: AgentChannelController) => void;
    const scheduleReconnect = (
      ctrl: AgentChannelController,
      failedChannel: LarkChannel | null,
      reason: string,
      error: unknown,
    ): void => {
      if (shuttingDown || fataling) return;
      if (isPermanentFeishuCredentialError(error)) {
        failEventSource(ctrl.agent, error);
        return;
      }
      if (failedChannel && ctrl.channel !== failedChannel) return;
      if (ctrl.reconnecting) return;
      ctrl.reconnecting = true;
      cancelPendingReconnect(ctrl);
      const gen = ++ctrl.generation;
      markReconnectingStatus(ctrl.agent);
      const cleanup = failedChannel
        ? disconnectWithinBound(failedChannel).catch((disconnectError) => {
            const outcome = /timeout/i.test(errorMessage(disconnectError)) ? "超时" : "失败";
            log(`重连清理旧 channel disconnect ${outcome}（继续重连） agent=${ctrl.agent.name}`);
          })
        : Promise.resolve();
      void cleanup.finally(() => {
        if (failedChannel) detachChannel(ctrl, failedChannel);
        if (ctrl.generation !== gen) return;
        if (shuttingDown || fataling) {
          ctrl.reconnecting = false;
          return;
        }
        const now = nowMs();
        if (ctrl.attempt > 0 && ctrl.lastAttemptAtMs > 0
          && now - ctrl.lastAttemptAtMs >= channelClockJumpThresholdMs + 20_000) {
          log(`检测到时钟跳跃，重置重连退避 agent=${ctrl.agent.name}`);
          ctrl.attempt = 0;
        }
        ctrl.attempt += 1;
        const delayMs = computeChannelReconnectDelayMs(ctrl.attempt, {
          baseDelayMs: channelReconnectBaseDelayMs,
          maxDelayMs: channelReconnectMaxDelayMs,
          jitterRatio: channelReconnectJitterRatio,
        });
        const delayLabel = formatDelayLabel(delayMs);
        hostState.recordStatusError(ctrl.agent, `${reason}，${delayLabel} 后重连（第 ${ctrl.attempt} 次）`);
        log(`${reason}，${delayLabel} 后重连 agent=${ctrl.agent.name}（第 ${ctrl.attempt} 次）`);
        const scheduledAt = nowMs();
        const timer = setTimeout(() => {
          retryTimers.delete(timer);
          if (ctrl.reconnectTimer === timer) ctrl.reconnectTimer = null;
          if (ctrl.generation !== gen) return;
          if (shuttingDown || fataling) {
            ctrl.reconnecting = false;
            return;
          }
          const overshootMs = nowMs() - scheduledAt - delayMs;
          if (overshootMs >= channelClockJumpThresholdMs) {
            log(`检测到时钟跳跃(${Math.round(overshootMs / 1_000)}s)，重置重连退避 agent=${ctrl.agent.name}`);
            ctrl.attempt = 0;
          }
          ctrl.reconnecting = false;
          connectAgent(ctrl);
        }, delayMs);
        ctrl.reconnectTimer = timer;
        retryTimers.add(timer);
      });
    };
    connectAgent = (ctrl: AgentChannelController): void => {
      if (shuttingDown || fataling) return;
      cancelPendingReconnect(ctrl);
      ctrl.reconnecting = false;
      const agent = ctrl.agent;
      const gen = ++ctrl.generation;
      ctrl.lastAttemptAtMs = nowMs();
      let channel: LarkChannel;
      try {
        const { createLarkChannel } = channelPackage ?? channelSdk as unknown as ChannelPackage;
        log(`入站(createLarkChannel): agent=${agent.name} app=${agent.feishuAppId} (群需@)`);
        log(`回复方式 agent=${agent.name} mode=${cardReplyAgent(agent.agentId) ? "card(流式卡片)" : "cli(命令行回复)"}`);
        channel = createLarkChannel(buildLarkChannelOptions(agent, {
          onUnrecoverable: (error: unknown) => {
            if (shuttingDown || fataling || ctrl.generation !== gen) return;
            log(`keepalive 无法恢复事件连接，触发进程内重连 agent=${agent.name}`);
            scheduleReconnect(ctrl, channel, "keepalive 无法恢复事件连接", error);
          },
        }));
      } catch (error) {
        failEventSource(agent, error);
        return;
      }
      ctrl.channel = channel;
      channels.push(channel);
      channelOwners.set(channel, agent);
      activeChannels.set(agent.agentId, channel);
      interactionChannels.set(agent.agentId, channel);
      channel.on(channelBusiness.handlers(agent, channel));
      channelBusiness.registerReadReceipts(agent, channel.dispatcher);
      channel.connect()
        .then(async () => {
          if (shuttingDown || fataling || ctrl.generation !== gen) return;
          channelBusiness.registerCardActions(agent, channel.dispatcher);
          await channelBusiness.connected(agent, channel);
          if (shuttingDown || fataling || ctrl.generation !== gen) return;
          ctrl.attempt = 0;
          await replayPendingDocumentComments(agent, channel).catch((error) => {
            log(`document comment 恢复重放失败 agent=${agent.name}: ${errorMessage(error)}`);
          });
        })
        .catch((error: unknown) => {
          if (shuttingDown || fataling || ctrl.generation !== gen) return;
          const reason = errorMessage(error) === "bot identity unavailable"
            ? "bot identity 暂不可用"
            : "channel.connect 失败";
          log(`${reason} agent=${agent.name}`);
          scheduleReconnect(ctrl, channel, reason, error);
        });
    };
    const connectCandidate = async (agent: ConfiguredAgent): Promise<{
      channel: LarkChannel; activate(): void; discard(): void;
    }> => {
      const { createLarkChannel } = channelPackage ?? channelSdk as unknown as ChannelPackage;
      let channel!: LarkChannel;
      let preActivationUnrecoverable: { error: unknown } | null = null;
      let activated = false;
      let discarded = false;
      let rejectPreConnect: ((error: unknown) => void) | null = null;
      channel = createLarkChannel(buildLarkChannelOptions(agent, {
        onUnrecoverable: (error: unknown) => {
          if (discarded || shuttingDown || fataling) return;
          if (!activated) {
            if (!preActivationUnrecoverable
              || (!isPermanentFeishuCredentialError(preActivationUnrecoverable.error) && isPermanentFeishuCredentialError(error))) {
              preActivationUnrecoverable = { error };
            }
            if (rejectPreConnect) {
              const reject = rejectPreConnect;
              rejectPreConnect = null;
              reject(error ?? new Error("keepalive unrecoverable before candidate activation"));
            }
            return;
          }
          const ctrl = controllers.get(agent.agentId);
          if (!ctrl || ctrl.channel !== channel) return;
          log(`keepalive 无法恢复事件连接，触发进程内重连 agent=${ctrl.agent.name}`);
          scheduleReconnect(ctrl, channel, "keepalive 无法恢复事件连接", error);
        },
      }));
      const handlers = channelBusiness.handlers(agent, channel);
      let active = false;
      const queuedMessages: Parameters<typeof handlers.message>[0][] = [];
      const queuedComments: Parameters<typeof handlers.comment>[0][] = [];
      channel.on({ ...handlers,
        message: (message) => { if (active) handlers.message(message); else queuedMessages.push(message); },
        comment: async (comment) => { if (active) await handlers.comment(comment); else queuedComments.push(comment); },
        cardAction: (event) => active ? handlers.cardAction(event)
          : Promise.resolve({ toast: { type: "info", content: "Agent 配置切换中，请稍后重试。" } }),
      });
      channelBusiness.registerReadReceipts(agent, channel.dispatcher);
      const throwIfPreActivationUnrecoverable = (): void => {
        if (!preActivationUnrecoverable) return;
        throw preActivationUnrecoverable.error ?? new Error("keepalive unrecoverable before candidate activation");
      };
      try {
        const connectPromise = channel.connect();
        // Prevent unhandled rejection if onUnrecoverable wins the race while connect() rejects later.
        connectPromise.catch(() => {});
        await new Promise<void>((resolve, reject) => {
          if (preActivationUnrecoverable) {
            reject(preActivationUnrecoverable.error ?? new Error("keepalive unrecoverable before candidate activation"));
            return;
          }
          rejectPreConnect = reject;
          connectPromise.then(
            () => { rejectPreConnect = null; resolve(); },
            (error) => { rejectPreConnect = null; reject(error); },
          );
        });
        throwIfPreActivationUnrecoverable();
        if (!channel.botIdentity?.openId) throw new Error(`Agent ${agent.agentId} channel 已连接但 bot identity 不可用`);
        await channelBusiness.connected(agent, channel);
        throwIfPreActivationUnrecoverable();
        await replayPendingDocumentComments(agent, channel);
        throwIfPreActivationUnrecoverable();
        const activate = (): void => {
          if (activated || discarded) return;
          activated = true;
          active = true;
          channelBusiness.registerCardActions(agent, channel.dispatcher);
          for (const message of queuedMessages.splice(0)) handlers.message(message);
          for (const comment of queuedComments.splice(0)) void handlers.comment(comment);
          if (preActivationUnrecoverable) {
            const pending = preActivationUnrecoverable;
            preActivationUnrecoverable = null;
            const ctrl = controllers.get(agent.agentId);
            if (ctrl && ctrl.channel === channel && !shuttingDown && !fataling) {
              log(`keepalive 在候选 channel 激活前报告不可恢复，触发进程内重连 agent=${ctrl.agent.name}`);
              scheduleReconnect(ctrl, channel, "keepalive 无法恢复事件连接", pending.error);
            }
          }
        };
        const discard = (): void => {
          discarded = true;
          rejectPreConnect = null;
          preActivationUnrecoverable = null;
        };
        return { channel, activate, discard };
      } catch (error) {
        discarded = true;
        rejectPreConnect = null;
        await disconnectWithinBound(channel).catch(() => {});
        throw error;
      }
    };
    let channelStopPromise: Promise<void> | null = null;
    eventSourceStop = () => {
      if (channelStopPromise) return channelStopPromise;
      shuttingDown = true;
      if (droughtTimer) clearInterval(droughtTimer);
      for (const timer of retryTimers) clearTimeout(timer);
      retryTimers.clear();
      for (const ctrl of controllers.values()) {
        ctrl.reconnectTimer = null;
        ctrl.reconnecting = false;
        ctrl.generation += 1;
      }
      log(`disconnect ${channels.length} 条事件连接…`);
      const closingChannels = [...channels];
      channelStopPromise = Promise.allSettled(closingChannels.map(disconnectWithinBound)).then((results) => {
        let failures = 0;
        for (let index = 0; index < results.length; index += 1) {
          const result = results[index];
          if (result.status === "fulfilled") continue;
          failures += 1;
          const agent = channelOwners.get(closingChannels[index]);
          const outcome = /timeout/i.test(errorMessage(result.reason)) ? "超时" : "失败";
          const message = `channel disconnect ${outcome}${agent ? ` agent=${agent.name}` : ""}`;
          if (agent) hostState.recordStatusError(agent, message);
          log(message);
        }
        if (failures === 0) log("已断开事件连接");
        else log(`事件连接关闭完成：成功 ${results.length - failures}，失败 ${failures}`);
      });
      return channelStopPromise;
    };
    for (const agent of profileAgents) {
      connectAgent(ensureController(agent));
      if (fataling) break;
    }
    const hotUpsertUnregistered = async (candidate: ConfiguredAgent): Promise<"added" | "updated" | "unchanged"> => {
      if (shuttingDown || fataling) throw new Error("HostShell 正在关闭或 channel 不可用");
      const index = agents.findIndex((agent) => agent.agentId === candidate.agentId);
      const previous = index >= 0 ? agents[index] : null;
      const unchanged = previous && agentConfigSignature(previous) === agentConfigSignature(candidate);
      if (unchanged && activeChannels.has(candidate.agentId)) return "unchanged";
      const settingsOnly = previous && activeChannels.has(candidate.agentId) && agentConfigSignature(
        { ...previous, model: candidate.model, effort: candidate.effort, fastMode: candidate.fastMode }) === agentConfigSignature(candidate);
      if (settingsOnly && runtimeHost.updateSettings?.(candidate)) {
        Object.assign(previous, { model: candidate.model, effort: candidate.effort, fastMode: candidate.fastMode });
        log(`Runtime 设置下一轮生效 agent=${candidate.name} model=${candidate.model} effort=${candidate.effort ?? "default"} fast=${candidate.fastMode === true}`);
        return "updated";
      }

      // Runtime replacement is target-only. The old channel remains connected until the
      // candidate Runtime and channel are both ready, so unrelated Agents are untouched.
      hydrateBotIdentity(candidate);
      const runtimeCandidate = { ...candidate,
        sessionId: agentStates.get(candidate.agentId)?.state.sessions[candidate.runtime] || null };
      const staged = previous && runtimeHost.stage ? await runtimeHost.stage(runtimeCandidate) : null;
      const candidateReadiness = staged?.readiness ?? (runtimeHost.probe ? await runtimeHost.probe(runtimeCandidate)
        : { runtime: candidate.runtime as RuntimeReadiness["runtime"], state: "ready" as const });
      if (candidateReadiness.state !== "ready") throw new RuntimePrerequisiteError(candidateReadiness);
      initializeAgentState(candidate);
      prepareAgentState(candidate);
      if (!staged) {
        if (previous) await runtimeHost.stop(previous.agentId, "target agent hot update");
        try { await runtimeHost.start([runtimeCandidate]); }
        catch (error) {
          if (previous) await runtimeHost.start([{ ...previous,
            sessionId: agentStates.get(previous.agentId)?.state.sessions[previous.runtime] || null }]).catch(() => {});
          throw error;
        }
      }
      let nextConnection: Awaited<ReturnType<typeof connectCandidate>>;
      try { nextConnection = await connectCandidate(candidate); }
      catch (error) {
        if (staged) await staged.rollback("hot attach channel rollback");
        else await runtimeHost.stop(candidate.agentId, "hot attach channel rollback");
        if (previous && !staged) await runtimeHost.start([{
          ...previous,
          sessionId: agentStates.get(previous.agentId)?.state.sessions[previous.runtime] || null,
        }]).catch(() => {});
        throw error;
      }
      const nextChannel = nextConnection.channel;
      const oldChannel = activeChannels.get(candidate.agentId);
      if (oldChannel) {
        try { await disconnectWithinBound(oldChannel); }
        catch (error) {
          nextConnection.discard();
          await disconnectWithinBound(nextChannel).catch(() => {});
          if (staged) await staged.rollback("hot update old channel rollback");
          else await runtimeHost.stop(candidate.agentId, "hot update old channel rollback");
          if (previous && !staged) await runtimeHost.start([{
            ...previous,
            sessionId: agentStates.get(previous.agentId)?.state.sessions[previous.runtime] || null,
          }]).catch(() => {});
          throw new Error(`旧 Agent channel 无法安全断开：${errorMessage(error)}`);
        }
        const oldIndex = channels.indexOf(oldChannel);
        if (oldIndex >= 0) channels.splice(oldIndex, 1);
        channelOwners.delete(oldChannel);
      }
      if (staged) {
        try { await staged.commit(); }
        catch (error) {
          nextConnection.discard();
          await disconnectWithinBound(nextChannel).catch(() => {});
          throw error;
        }
      }
      if (index >= 0) agents[index] = candidate;
      else agents.push(candidate);
      if (!profileAgents.some((agent) => agent.agentId === candidate.agentId)) profileAgents.push(candidate);
      else {
        const profileIndex = profileAgents.findIndex((agent) => agent.agentId === candidate.agentId);
        profileAgents[profileIndex] = candidate;
      }
      const ctrl = ensureController(candidate);
      cancelPendingReconnect(ctrl);
      ctrl.agent = candidate;
      ctrl.channel = nextChannel;
      ctrl.generation += 1;
      ctrl.attempt = 0;
      ctrl.lastAttemptAtMs = nowMs();
      ctrl.reconnecting = false;
      channels.push(nextChannel);
      channelOwners.set(nextChannel, candidate);
      activeChannels.set(candidate.agentId, nextChannel);
      interactionChannels.set(candidate.agentId, nextChannel);
      nextConnection.activate();
      interaction.syncAgent(candidate);
      await interaction.flushPending(candidate);
      reminder.pushSnapshot(candidate, "hot attach", true);
      await reminder.redeliverUnread(candidate);
      try {
        fs.writeFileSync(path.join(larkinHome, "daemon-status.json"), JSON.stringify({
          ...currentProcessMetadata(processCommandToken("daemon", "app/runtime-process.mjs")), pid: process.pid, startedAt: daemonStartedAt,
          agents: agents.map((agent) => agent.agentId),
        }, null, 2), { mode: 0o600 });
      } catch (error) { log(`daemon ownership 更新失败: ${errorMessage(error)}`); }
      return previous ? "updated" : "added";
    };
    hotUpsert = async (candidate) => {
      attachingAgents.set(candidate.agentId, candidate);
      try { return await hotUpsertUnregistered(candidate); }
      finally { if (attachingAgents.get(candidate.agentId) === candidate) attachingAgents.delete(candidate.agentId); }
    };

    // 预防性重连 watchdog：连接自称健康但长期零入站事件 → 疑似僵尸连接（ws 活着、飞书事件路由死了，
    // 2026-07-17 实测；传输层 keepalive 探不出来）。主动断开重建无害——飞书会补投窗口内事件。
    // 默认 10 分钟；LARKIN_INBOUND_DROUGHT_SEC 可调（集成测试用小值），设 0 关闭。
    const droughtSecRaw = env.LARKIN_INBOUND_DROUGHT_SEC;
    const droughtSec = droughtSecRaw === undefined || droughtSecRaw === "" ? 600 : Math.max(0, Number(droughtSecRaw) || 0);
    if (droughtSec > 0) {
      const attemptDroughtMaintenance = (
        agent: ConfiguredAgent,
        channel: LarkChannel,
        maintenance: {
          baselineInboundAt: number | null;
          failures: number;
          inFlight: boolean;
          retryScheduled: boolean;
          closed: boolean;
          failureRecorded: boolean;
        },
      ): void => {
        if (shuttingDown || fataling || maintenance.inFlight || maintenance.closed) return;
        const ctrl = controllers.get(agent.agentId);
        if (!ctrl || ctrl.channel !== channel || ctrl.reconnecting) return;
        if (activeChannels.get(agent.agentId) !== channel) return;
        const latestInboundAt = Date.parse(String(hostState.readStatus(agent).inboundVerifiedAt || ""));
        if (Number.isFinite(latestInboundAt) && (maintenance.baselineInboundAt === null || latestInboundAt > maintenance.baselineInboundAt)) {
          droughtMaintenance.delete(agent.agentId);
          return;
        }
        maintenance.inFlight = true;
        log(`入站静默 ≥${droughtSec}s（连接在线但零事件），本静默周期执行一次预防性重连 agent=${agent.name}`);
        disconnectWithinBound(channel).then(() => {
          maintenance.inFlight = false;
          maintenance.closed = true;
          if (shuttingDown || fataling) return;
          if (activeChannels.get(agent.agentId) !== channel || ctrl.channel !== channel) return;
          detachChannel(ctrl, channel);
          const droughtReconnectAt = new Date().toISOString();
          // 成功维护是中性活动；只有 disconnect 真失败才记录 recentErrors。
          hostState.appendStatusLog(agent, "activityLog", {
            at: droughtReconnectAt,
            state: "online",
            detail: `入站静默 ≥${droughtSec}s，本静默周期已完成一次预防性重连`,
          }, 80);
          hostState.updateStatus(agent, { droughtReconnectAt, droughtReconnectAbandonedAt: null });
          connectAgent(ctrl);
          void runtimeHost.scanPendingInboxUpdates?.(agent.agentId)?.catch((error) => {
            log(`drought reconnect inbox scan failed agent=${agent.name}: ${errorMessage(error)}`);
          });
        }).catch((error) => {
          maintenance.inFlight = false;
          if (shuttingDown || fataling) return;
          maintenance.failures += 1;
          const timeout = /timeout/i.test(errorMessage(error));
          const reason = timeout ? "超时" : "被 SDK 拒绝";
          if (!maintenance.failureRecorded) {
            maintenance.failureRecorded = true;
            hostState.recordStatusError(agent, `预防性重连未执行：旧 channel 断开失败（${reason}），将有限重试一次`);
          }
          if (maintenance.failures >= 2) {
            maintenance.closed = true;
            const droughtReconnectAbandonedAt = new Date().toISOString();
            hostState.updateStatus(agent, { droughtReconnectAbandonedAt });
            log(`预防性重连停止：旧 channel 连续 2 次断开失败（${reason}），保留原 channel 等待真实入站后开启新周期 agent=${agent.name}`);
            return;
          }
          maintenance.retryScheduled = true;
          const retryDelayMs = Math.min(60_000, Math.max(1_000, droughtSec * 1_000));
          const timer = setTimeout(() => {
            retryTimers.delete(timer);
            maintenance.retryScheduled = false;
            attemptDroughtMaintenance(agent, channel, maintenance);
          }, retryDelayMs);
          retryTimers.add(timer);
          log(`预防性重连未执行：旧 channel 断开失败（${reason}），保留原 channel 并有限重试一次 agent=${agent.name}`);
        });
      };
      droughtTimer = setInterval(() => {
        if (shuttingDown || fataling) return;
        for (const agent of profileAgents) {
          const channel = activeChannels.get(agent.agentId);
          if (!channel) continue;
          const now = new Date();
          const status = hostState.readStatus(agent);
          const inboundAt = Date.parse(String(status.inboundVerifiedAt || ""));
          let maintenance = droughtMaintenance.get(agent.agentId);
          if (maintenance && Number.isFinite(inboundAt) && (maintenance.baselineInboundAt === null || inboundAt > maintenance.baselineInboundAt)) {
            droughtMaintenance.delete(agent.agentId);
            maintenance = undefined;
          }
          if (maintenance?.inFlight || maintenance?.retryScheduled || maintenance?.closed) continue;
          if (!shouldPreventiveReconnect(status, now, droughtSec * 1_000, eventSourceStartedMs)) continue;
          if (!maintenance) {
            maintenance = {
              baselineInboundAt: Number.isFinite(inboundAt) ? inboundAt : null,
              failures: 0,
              inFlight: false,
              retryScheduled: false,
              closed: false,
              failureRecorded: false,
            };
            droughtMaintenance.set(agent.agentId, maintenance);
          }
          attemptDroughtMaintenance(agent, channel, maintenance);
        }
      }, Math.max(1_000, Math.min(60_000, droughtSec * 500)));
      droughtTimer.unref?.();
    }
  };

  const onRuntimeEvent = (message: RuntimeHostEvent): void => {
    const agent = agents.find((candidate) => candidate.agentId === message.agentId) ?? attachingAgents.get(message.agentId);
    if (!agent) return;
    if (message.type === "runtime") {
      try { if (cardReplyAgent(message.agentId)) streamReplies.observe(message.agentId, message.event); }
      catch (error) { log(`流式卡片回复异常 agent=${agent.name}: ${errorMessage(error)}`); }
    }
    if (message.type === "agent-status") {
      log("agent:status", message.agentId, message.status);
      const observedAt = new Date().toISOString();
      clearProvenInboundDeliveryHealth(agent);
      if (message.status === "error" || message.status === "inactive") {
        if (message.readiness?.state && message.readiness.state !== "ready") {
          hostState.updateStatus(agent, { runtimeReadiness: { ...message.readiness, observedAt } });
        } else {
          projectFallbackRuntimeReadiness(agent, observedAt, message.status === "error" ? {
            state: "unavailable",
            reason: safeRuntimeStatusDiagnostic(message.error),
            nextAction: "Inspect the Runtime status error, correct the Runtime availability issue, then retry.",
          } : {
            state: "missing",
            reason: "Runtime is inactive",
          });
        }
      }
      else if (message.readiness) {
        if (message.readiness.state === "ready" && unresolvedCurrentAuth(agent)) {
          projectReadyUnlessUnresolvedAuth(agent, observedAt);
        } else {
          hostState.updateStatus(agent, { runtimeReadiness: { ...message.readiness, observedAt } });
        }
      }
      else if (message.status === "active") projectReadyUnlessUnresolvedAuth(agent, observedAt);
      if (message.status === "active") {
        const redeliveryTimer = setTimeout(() => {
          void reminder.redeliverUnread(agent).catch((error) => log("启动补投失败", errorMessage(error)));
        }, redeliveryDelayMs);
        redeliveryTimer.unref?.();
      }
      if (message.status === "error" && message.error) hostState.recordStatusError(agent, safeRuntimeStatusDiagnostic(message.error));
      if (message.status === "error" || message.status === "inactive") {
        processingEyes.clear(agent, `agent-status:${message.status}`);
      }
      return;
    }
    if (message.type === "activity") {
      if (message.isHeartbeat) return;
      const frame: HostFrame = { agentId: message.agentId, activity: message.activity,
        activityKind: message.activityKind, detailKind: message.detailKind, isHeartbeat: message.isHeartbeat };
      const patch = projectActivityStatus(hostState.readStatus(agent), frame, agent.runtime,
        agentStates.get(agent.agentId)?.state.sessions[agent.runtime] || null);
      if (patch) hostState.updateStatus(agent, patch);
      processingEyes.observeActivity(agent, message.activity);
      return;
    }
    if (message.type === "delivery") {
      if (message.status === "error") recordInboundDeliveryFailure(agent, "runtime_delivery_event", message.messageId);
      else if (message.status === "consumed") clearProvenInboundDeliveryHealth(agent);
      hostState.appendStatusLog(agent, "deliverLog", {
        at: new Date().toISOString(), deliveryId: message.deliveryId, messageId: message.messageId,
        status: message.status,
        ...(message.status === "error"
          ? { reason: "non-retryable Runtime delivery error; durable recovery state retained" }
          : (message.reason ? { reason: safeConversationExcerpt(message.reason, 120) } : {})),
      }, 80);
      return;
    }
    if (message.type === "session") {
      const record = agentStates.get(agent.agentId);
      if (record) {
        const sessionChanged = record.state.sessions[message.runtime] !== message.sessionId;
        if (sessionChanged) {
          if (message.sessionId) record.state.sessions[message.runtime] = message.sessionId;
          else delete record.state.sessions[message.runtime];
        }
        if (message.previousSession) {
          record.state.previousSessions = { ...(record.state.previousSessions ?? {}), [message.runtime]: message.previousSession };
        }
        if (sessionChanged || message.previousSession) {
          saveAgentState(record);
          log(`持久化 agent=${agent.name} runtime=${message.runtime} sessionId=${message.sessionId}`);
        }
      }
      hostState.updateStatus(agent, projectSessionStatus(hostState.readStatus(agent), message.runtime, message.sessionId, message.launchId, new Date(), {
        ...(message.model ? { model: message.model } : {}),
        ...(message.reasoningEffort ? { reasoningEffort: message.reasoningEffort } : {}),
      }));
      return;
    }
    if (message.type === "runtime" && message.event.type === "input-error") {
      if (message.event.errorCategory === "auth") {
        const readiness = providerAuthenticationFailureReadiness(agent.runtime as RuntimeReadiness["runtime"], message.event.upstream?.provider);
        hostState.recordStatusError(agent, `auth: ${readiness.reason}; ${readiness.nextAction}`);
      } else {
        const category = message.event.errorCategory || "provider";
        // Surface the provider's finish reason when the Runtime text names one we
        // recognize (allow-listed token only; raw Runtime text never reaches status).
        const finishReason = providerFinishReason(message.event.message);
        const detail = finishReason ? ` (provider finish_reason=${finishReason})` : "";
        hostState.recordStatusError(agent, `${category}: Runtime input failed ${message.event.retryable ? "retryably" : "non-retryably"}${detail}; inspect delivery health and Runtime/provider configuration`);
      }
    }
  };

  let shutdownPromise: Promise<void> | null = null;
  let orderedExitDispatched = false;
  const dispatchOrderedExit = (exitCode: number): void => {
    if (orderedExitDispatched || !onOrderedShutdownComplete) return;
    orderedExitDispatched = true;
    onOrderedShutdownComplete(exitCode);
  };
  const shutdown = (reason = "shutdown"): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      if (eventSourceStartTimer) clearTimeout(eventSourceStartTimer);
      eventSourceStartTimer = null;
      await Promise.resolve(eventSourceStop());
      reminder.stopSync();
      if (auditRetryTimer) clearTimeout(auditRetryTimer);
      auditRetryTimer = null;
      inboxAudit.stop();
      interaction.stopSync();
      await runtimeHost.shutdown(reason);
    })();
    return shutdownPromise;
  };
  requestOrderedShutdown = (reason, exitCode) => {
    if (exitCode !== undefined) process.exitCode = exitCode;
    const currentExitCode = typeof process.exitCode === "number" ? process.exitCode : Number(process.exitCode) || 0;
    const requestedExitCode = exitCode ?? currentExitCode;
    return shutdown(reason).then(() => dispatchOrderedExit(requestedExitCode)).catch((error) => {
      process.exitCode = 1;
      log(`shutdown 失败: ${errorMessage(error)}`);
      dispatchOrderedExit(1);
    });
  };

  return {
    agents,
    serverId,
    log,
    resumeSession(agent, runtime): string | null { return agentStates.get(agent.agentId)?.state.sessions[runtime] || null; },
    async ingest(agentId, event, options): Promise<void> {
      const agent = agents.find((candidate) => candidate.agentId === agentId);
      if (!agent) throw Object.assign(new Error(`未知 Agent: ${agentId}`), { code: "unknown_agent" });
      await onFeishuMessage(agent, event, options);
    },
    async upsertAgent(candidate): Promise<"added" | "updated" | "unchanged"> {
      const validated = loadAgents({ ...env, LARKIN_AGENTS_CONFIG: JSON.stringify([candidate]) }, false, larkinHome, reconcileAgentWorkspaceImpl)[0];
      if (!hotUpsert) throw new Error("Agent control plane 尚未就绪");
      if (runtimeHost.isBusy?.(validated.agentId)) throw new Error(`Agent ${validated.agentId} 正在执行 turn，拒绝中断；请在 idle 后重试`);
      return hotUpsert(validated);
    },
    async resetSession(agentId, waitReadyMs = 30_000, options = {}): Promise<{
      resetCommitted: boolean; generationChanged: boolean; sessionChanged: boolean; turns: number;
      runtimeReady: boolean; channelConnected: boolean; reconnecting: boolean; pendingCount: number;
      rearmedCount: number; backlogReplayed: boolean;
      readyForFreshScenario: boolean; inboundObserved: false;
      code?: string; error?: string;
    }> {
      const agent = agents.find((candidate) => candidate.agentId === agentId);
      if (!agent) throw Object.assign(new Error(`未知 Agent: ${agentId}`), { code: "unknown_agent" });
      if (!runtimeHost.resetSession) throw Object.assign(new Error("Runtime session reset 尚未就绪"), { code: "runtime_unavailable" });
      const connectionState = (status = hostState.readStatus(agent)): { channelConnected: boolean; reconnecting: boolean } => {
        const connectedAt = Date.parse(String(status.connectedAt || ""));
        const channelConnected = Number.isFinite(connectedAt) && connectedAt >= Date.parse(daemonStartedAt) - 1000;
        return { channelConnected, reconnecting: isChannelReconnecting(status) };
      };
      const readinessProjection = (): { turns: number; runtimeReady: boolean; channelConnected: boolean; reconnecting: boolean; pendingCount: number } => {
        const status = hostState.readStatus(agent);
        const turns = status.session && typeof status.session === "object"
          ? Math.max(0, Number((status.session as { turns?: unknown }).turns) || 0) : 0;
        const sessionCurrent = isSessionCurrent(
          status.session && typeof status.session === "object"
            ? status.session as { startedAt?: unknown; lastSeenAt?: unknown }
            : null,
          daemonStartedAt,
        );
        const runtimeReady = sessionCurrent && isRuntimeReadinessCurrent(
          status.runtimeReadiness as { state?: "missing" | "unauthenticated" | "incompatible" | "ready" | "unavailable"; observedAt?: string } | undefined,
          daemonStartedAt,
        );
        const store = stateStore(agent);
        const pendingCount = store.withInboxTransaction(() => {
          const ledger = store.readJson<{ records?: Array<{ messageId?: unknown; status?: unknown }> }>("runtimeDeliveries", { records: [] });
          const consumed = consumedDeliveryMessageIds(Array.isArray(ledger.records) ? ledger.records : []);
          return store.readNdjson<Record<string, unknown>>("inbox")
            .filter((row) => inboxRowIsUnconsumedWakingBacklog(row, consumed)).length;
        });
        return { turns, runtimeReady, ...connectionState(status), pendingCount };
      };
      const initialProjection = readinessProjection();
      if (!initialProjection.channelConnected) throw Object.assign(
        new Error(`Agent ${agentId} channel is not connected`), { code: "channel_unavailable", ...initialProjection });
      if (initialProjection.reconnecting) throw Object.assign(
        new Error(`Agent ${agentId} channel is reconnecting`), { code: "channel_reconnecting", ...initialProjection });
      const readinessBeforeReset = hostState.readStatus(agent).runtimeReadiness;
      markRuntimeTransition(agent, "Runtime session reset in progress");
      let reset;
      try { reset = await runtimeHost.resetSession(agentId, { force: options.force === true }); }
      catch (error) {
        // A refused reset changed nothing, so the status keeps the readiness it had before.
        if (readinessBeforeReset !== undefined) hostState.updateStatus(agent, { runtimeReadiness: readinessBeforeReset });
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), readinessProjection());
      }
      const forced = { rearmedCount: reset.rearmedCount ?? 0, backlogReplayed: (reset.pendingCount ?? 0) > 0 };
      const record = agentStates.get(agentId);
      try {
        if (record) {
          if (reset.sessionId) record.state.sessions[agent.runtime] = reset.sessionId;
          else delete record.state.sessions[agent.runtime];
          mergePersistedAgentState(record);
          record.store.writeJson("agentState", record.state);
        }
        if (!reset.sessionId) {
          const observedAt = new Date().toISOString();
          hostState.updateStatus(agent, {
            session: { runtime: agent.runtime, id: null, launchId: null, startedAt: observedAt,
              lastSeenAt: null, lastTurnAt: null, turns: 0 },
          });
          projectReadyUnlessUnresolvedAuth(agent, observedAt);
        } else if (reset.runtimeReady) {
          projectReadyUnlessUnresolvedAuth(agent, new Date().toISOString());
        }
      } catch (error) {
        const projection = readinessProjection();
        return { resetCommitted: true, generationChanged: reset.generationChanged, sessionChanged: reset.sessionChanged,
          ...projection, ...forced,
          readyForFreshScenario: false, inboundObserved: false, code: "state_persistence_failed",
          error: error instanceof Error ? error.message : String(error) };
      }
      const deadline = Date.now() + Math.max(0, waitReadyMs);
      let projection = readinessProjection();
      do {
        projection = readinessProjection();
        const reachable = projection.runtimeReady && projection.channelConnected && !projection.reconnecting;
        // A forced reset handed the kept backlog to the fresh session; it succeeds once that session is reachable.
        if (forced.backlogReplayed && reachable) {
          return { resetCommitted: true, generationChanged: reset.generationChanged, sessionChanged: reset.sessionChanged,
            ...projection, ...forced, readyForFreshScenario: false, inboundObserved: false };
        }
        if (projection.turns === 0 && reachable && projection.pendingCount === 0) {
          return { resetCommitted: true, generationChanged: reset.generationChanged, sessionChanged: reset.sessionChanged,
            ...projection, ...forced, readyForFreshScenario: true, inboundObserved: false };
        }
        if (Date.now() >= deadline) break;
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(25, Math.max(1, deadline - Date.now()))));
      } while (true);
      const unavailable = !projection.runtimeReady || !projection.channelConnected;
      const contaminated = !forced.backlogReplayed && (projection.turns > 0 || projection.pendingCount > 0);
      return { resetCommitted: true, generationChanged: reset.generationChanged, sessionChanged: reset.sessionChanged,
        ...projection, ...forced, readyForFreshScenario: false, inboundObserved: false,
        code: contaminated ? "fresh_scenario_contaminated" : unavailable ? "runtime_unavailable" : "reset_timeout",
        error: contaminated ? "reset committed but the fresh scenario was contaminated by a turn or Inbox arrival"
          : unavailable ? "reset committed but Runtime/channel readiness is unavailable"
            : "reset committed but readiness did not converge before timeout" };
    },
    async recoverSession(agentId, reason, waitReadyMs = 30_000): Promise<{
      recoveryCommitted: boolean; generationChanged: boolean; sessionChanged: boolean; turns: number;
      runtimeReady: boolean; channelConnected: boolean; reconnecting: boolean; pendingCount: number;
      rearmedCount: number; replayStatus: "scheduled" | "pending" | "consumed" | "not_started";
      remainingPendingCount: number; readyForFreshScenario: boolean; inboundObserved: false;
      code?: string; error?: string;
    }> {
      const agent = agents.find((candidate) => candidate.agentId === agentId);
      if (!agent) throw Object.assign(new Error(`未知 Agent: ${agentId}`), { code: "unknown_agent" });
      if (reason !== "context-overflow") throw Object.assign(new Error("unsupported recovery reason"), { code: "recovery_refused" });
      if (!runtimeHost.recoverSession) throw Object.assign(new Error("Runtime session recovery 尚未就绪"), { code: "recovery_unavailable" });
      const connectionState = (status = hostState.readStatus(agent)): { channelConnected: boolean; reconnecting: boolean } => {
        const connectedAt = Date.parse(String(status.connectedAt || ""));
        const channelConnected = Number.isFinite(connectedAt) && connectedAt >= Date.parse(daemonStartedAt) - 1000;
        return { channelConnected, reconnecting: isChannelReconnecting(status) };
      };
      const readinessProjection = (): { turns: number; runtimeReady: boolean; channelConnected: boolean; reconnecting: boolean; pendingCount: number } => {
        const status = hostState.readStatus(agent);
        const turns = status.session && typeof status.session === "object"
          ? Math.max(0, Number((status.session as { turns?: unknown }).turns) || 0) : 0;
        const sessionCurrent = isSessionCurrent(
          status.session && typeof status.session === "object"
            ? status.session as { startedAt?: unknown; lastSeenAt?: unknown }
            : null,
          daemonStartedAt,
        );
        const runtimeReady = sessionCurrent && isRuntimeReadinessCurrent(
          status.runtimeReadiness as { state?: "missing" | "unauthenticated" | "incompatible" | "ready" | "unavailable"; observedAt?: string } | undefined,
          daemonStartedAt,
        );
        const pendingCount = stateStore(agent).withInboxTransaction(() => stateStore(agent).readNdjson("inbox").length);
        return { turns, runtimeReady, ...connectionState(status), pendingCount };
      };
      const initialProjection = readinessProjection();
      if (!initialProjection.channelConnected) throw Object.assign(new Error(`Agent ${agentId} channel is not connected`), { code: "channel_unavailable", ...initialProjection });
      if (initialProjection.reconnecting) throw Object.assign(new Error(`Agent ${agentId} channel is reconnecting`), { code: "channel_reconnecting", ...initialProjection });
      let recovery: RuntimeSessionRecoveryResult;
      try { recovery = await runtimeHost.recoverSession(agentId, reason); }
      catch (error) {
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), readinessProjection());
      }
      if (recovery.runtimeReady) {
        projectReadyUnlessUnresolvedAuth(agent, new Date().toISOString());
      }
      const record = agentStates.get(agentId);
      try {
        if (record) {
          if (recovery.sessionId) record.state.sessions[agent.runtime] = recovery.sessionId;
          else delete record.state.sessions[agent.runtime];
          mergePersistedAgentState(record);
          record.store.writeJson("agentState", record.state);
        }
      } catch (error) {
        const projection = readinessProjection();
        return { recoveryCommitted: true, generationChanged: recovery.generationChanged, sessionChanged: recovery.sessionChanged,
          ...projection, rearmedCount: recovery.rearmedCount, replayStatus: "pending", remainingPendingCount: projection.pendingCount,
          readyForFreshScenario: false, inboundObserved: false, code: "state_persistence_failed",
          error: "recovery committed but Agent session state persistence failed" };
      }
      const deadline = Date.now() + Math.max(0, waitReadyMs);
      let projection = readinessProjection();
      do {
        projection = readinessProjection();
        if (projection.turns === 0 && projection.runtimeReady && projection.channelConnected && !projection.reconnecting) break;
        if (Date.now() >= deadline) break;
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(25, Math.max(1, deadline - Date.now()))));
      } while (true);
      const replayStatus = projection.pendingCount === 0 ? "consumed" : "pending";
      const ready = projection.turns === 0 && projection.runtimeReady && projection.channelConnected && !projection.reconnecting;
      return { recoveryCommitted: true, generationChanged: recovery.generationChanged, sessionChanged: recovery.sessionChanged,
        ...projection, rearmedCount: recovery.rearmedCount, replayStatus, remainingPendingCount: projection.pendingCount,
        readyForFreshScenario: ready, inboundObserved: false,
        ...(!ready ? { code: "recovery_timeout", error: "recovery committed but Runtime/channel readiness did not converge before timeout" } : {}) };
    },
    async start(): Promise<void> {
      try {
        fs.mkdirSync(larkinHome, { recursive: true });
        for (const agent of agents) markRuntimeTransition(agent, "Current daemon epoch starting");
        fs.writeFileSync(path.join(larkinHome, "daemon-status.json"), JSON.stringify({
          ...currentProcessMetadata(processCommandToken("daemon", "app/runtime-process.mjs")), pid: process.pid, startedAt: daemonStartedAt,
          agents: agents.map((agent) => agent.agentId),
        }, null, 2), { mode: 0o600 });
      } catch (error) { log(`daemon-status 写失败: ${errorMessage(error)}`); }
      runtimeHost.subscribe(onRuntimeEvent);
      process.once("SIGINT", () => requestOrderedShutdown("SIGINT", 130));
      process.once("SIGTERM", () => requestOrderedShutdown("SIGTERM", 143));
      try {
        await runtimeHost.start(agents.map((agent) => ({
          ...agent,
          sessionId: agentStates.get(agent.agentId)?.state.sessions[agent.runtime] || null,
          previousSession: agentStates.get(agent.agentId)?.state.previousSessions?.[agent.runtime] ?? null,
        })));
        reminder.startSync();
        if (reconcileAuditRetries() > 0) scheduleAuditRetry();
        inboxAudit.start();
        interaction.startSync();
        eventSourceStartTimer = setTimeout(() => { eventSourceStartTimer = null; startEventSource(); }, eventSourceStartDelayMs);
      } catch (error) {
        log(`Runtime Host 启动失败: ${errorMessage(error)}`);
        await requestOrderedShutdown("Runtime Host 启动失败", 1);
        throw error;
      }
    },
    shutdown,
  };
}
