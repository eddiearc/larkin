export interface FeedItem {
  at?: string;
  kind?: "deliver" | "activity" | "error";
  from?: string;
  target?: string;
  state?: string;
  detail?: string;
  tool?: string | null;
  text?: string;
}

export interface ConversationItem {
  direction: "in" | "out";
  from?: string;
  senderType?: string;
  target?: string;
  wake: boolean;
  text?: string;
  messageId?: string;
  at?: string;
}

export interface ReminderItem {
  title?: string;
  status?: string;
  fireAt?: string;
  repeat?: unknown;
}

export interface DashboardAgent {
  agentId: string;
  name: string;
  displayName: string;
  runtime: string;
  model: string;
  effort: string | null;
  runtimeReadiness: RuntimeReadinessView | null;
  running: boolean;
  issue: boolean;
  credentialReady: boolean;
  bot: { name?: string; openId?: string; hasAvatar?: boolean } | null;
  connection: { state: string; reason: string };
  inbound: { state: string; reason: string };
  lastActivity: { state?: string; detail?: string; at?: string; ageSec?: number } | null;
  lastDeliver: { from?: string; target?: string; at?: string; ageSec?: number } | null;
  eyeIndicator: { pendingCount: number; oldestAgeSec: number | null; stuck: boolean };
  activeReminders: number;
  remindersList: ReminderItem[];
  session: {
    id: string;
    runtime: string;
    ageSec: number | null;
    lastTurnAt: string | null;
    turns: number;
    usage: {
      available?: boolean;
      cumulativeTokens?: number;
      latestTokens?: number;
      contextWindow?: number | null;
      contextPercent?: number | null;
      reason?: string;
    };
    compaction: {
      active?: boolean;
      count?: number;
      countSource?: "runtime" | "status";
      lastFinishedAt?: string | null;
    };
  } | null;
  conversation: ConversationItem[];
  feed: FeedItem[];
  recentErrors: Array<{ at?: string; text?: string; message?: string }>;
  knownChats: number;
}

export interface RuntimeReadinessView {
  runtime?: "codex" | "claude" | "pi" | "cursor" | "antigravity" | "orca" | "acp";
  state: "missing" | "unauthenticated" | "unavailable" | "incompatible" | "ready";
  executable?: string;
  version?: string;
  reason?: string;
  nextAction?: string;
}

export interface StatusResponse {
  version: string;
  packageVersion: string;
  buildFingerprint: string;
  generatedAt: string;
  daemon: { running: boolean; state: string; reason: string | null; uptimeSec: number | null; agents: string[] };
  agents: DashboardAgent[];
}

export interface KnownChat {
  chatId: string;
  displayName: string | null;
  kind: "group" | "direct";
  override: "inherit" | "require" | "free";
  effective: "require" | "free";
  source: "global" | "agent" | "chat";
}

export interface ConfigAgent {
  agentId: string;
  runtime: string;
  runtimeOption: "codex" | "claude" | "pi" | "cursor" | "antigravity" | "orca" | "acp";
  model: string;
  effort: string | null;
  /** Codex sandbox; other Runtimes ignore it. */
  sandbox?: "workspace-write" | "danger-full-access";
  fastMode?: boolean;
  /** Effective reply mode (own or global); null means the Runtime default (LARKIN_REPLY_MODE, else cli). */
  replyMode?: "card" | "cli" | null;
  /** Bound local Orca bot and chat when using the orca runtime. */
  orca?: { bot: string; chat: string } | null;
  /** Explicit executable and argv array when using the generic acp runtime. */
  acp?: { command: string; args: string[] } | null;
  mention: { override: "inherit" | "require" | "free"; effective: "require" | "free"; source: "global" | "agent" };
  inboxAudit: {
    override: { enabled: "inherit" | "on" | "off"; intervalMs: "inherit" | number };
    effective: { enabled: boolean; intervalMs: number };
    source: { enabled: "default" | "global" | "agent"; intervalMs: "default" | "global" | "agent" };
  };
  /** Absent when requested with chats=0. */
  knownChats?: KnownChat[];
  apply: { applyState?: "unknown" | "pending" | "applied" };
}

export interface RuntimeModel {
  id: string;
  label?: string;
  isDefault?: boolean;
  supportedReasoningEfforts?: string[];
  defaultReasoningEffort?: string;
  /** Codex only: the model offers the Fast speed tier. */
  supportsFast?: boolean;
}

export interface OrcaBotChatSummary {
  id: string;
  title: string;
  home: boolean;
  closed: boolean;
}

export interface OrcaBotSummary {
  id: string;
  name: string;
  agent: string;
  model: string | null;
  effort: string | null;
  settingsKnown?: boolean;
  paused: boolean;
  hasHomeChat: boolean;
  chatCount: number;
  chats: OrcaBotChatSummary[];
}

export interface OrcaInstalledAgent {
  id: string;
  name: string;
  isDefault: boolean;
}

export interface OrcaBotsResponse {
  available: boolean;
  reason?: "missing" | "unreachable";
  message?: string;
  bots: OrcaBotSummary[];
  agents: OrcaInstalledAgent[];
}

export interface OrcaModelsResponse {
  available: boolean;
  agent: string;
  origin?: string | null;
  reason?: "missing" | "unavailable";
  message?: string;
  models: RuntimeModel[];
}

export interface ConfigResponse {
  version: 4;
  mentionPolicy: "require" | "free";
  inboxAudit: { enabled: boolean; intervalMs: number };
  /** null: not configured; the Runtime falls back to LARKIN_REPLY_MODE, else card. */
  replyMode: "card" | "cli" | null;
  persistedRevision: string;
  agents: ConfigAgent[];
  runtimeModels: Record<string, RuntimeModel[]>;
  runtimeOptions: Array<"codex" | "claude" | "pi" | "cursor" | "antigravity" | "orca" | "acp">;
}

export type WorkspaceProjection = {
  kind: "directory";
  path: string;
  parent: string | null;
  entries: Array<{ name: string; path: string; kind: "directory" | "file"; size: number | null; modifiedAt: string }>;
} | {
  kind: "file";
  path: string;
  name: string;
  size: number;
  modifiedAt: string;
  binary: boolean;
  truncated: boolean;
  content: string | null;
  /** Present only for fully previewed text files; required to save an edit. */
  sha256?: string | null;
};

declare global {
  interface Window {
    __LARKIN_DASHBOARD__: {
      packageVersion: string;
      dashboardVersion: string;
      buildFingerprint: string;
      csrfCapability: string;
    };
  }
}

export interface InstructionFilesResponse {
  files: Array<{
    name: "AGENTS.md" | "CLAUDE.md";
    linkedTo: string | null;
    file: Extract<WorkspaceProjection, { kind: "file" }> | null;
    error: string | null;
  }>;
}

export interface StandingPromptResponse {
  runtime: string;
  replyMode: "card" | "cli";
  version: string;
  /** Exactly what a new session receives: `blocks.common`, a blank line, then the current mode's block. */
  content: string;
  blocks: { common: string; cli: string; card: string };
  versions: { cli: string; card: string };
}

export type CapabilityKind = "skill" | "subagent" | "plugin" | "mcp";

export interface CapabilitiesResponse {
  runtime: string;
  items: Array<{
    kind: CapabilityKind;
    source: "workspace" | "global" | "plugin" | "builtin";
    name: string;
    description: string | null;
    location: string;
    status: "ok" | "disabled" | "invalid" | "shadowed";
    detail: string | null;
  }>;
  unsupported: CapabilityKind[];
}
