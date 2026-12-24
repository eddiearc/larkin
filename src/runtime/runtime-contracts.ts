export type RuntimeId = "codex" | "claude" | "pi" | "cursor" | "antigravity" | "orca" | "acp";

export type RuntimeInputKind =
  | "initial"
  | "wake"
  | "resume"
  | "inbox-update"
  | "inbox_update"
  | "reminder"
  | "user";

export interface RuntimeInput {
  inputId: string;
  kind: RuntimeInputKind;
  text: string;
  deliveryId?: string;
  attempt: number;
}

export type RuntimeInputResult =
  | { status: "accepted"; inputId: string }
  | { status: "deferred"; inputId: string; reason: string }
  | { status: "rejected"; inputId: string; retryable: boolean; reason: string };

export interface RuntimeCapabilities {
  standingPrompt: "append";
  sessionResume: boolean;
  busyInput: "direct" | "boundary" | "gated";
  cancel: boolean;
}

export interface UpstreamProviderError {
  provider?: string;
  code?: string | number;
  status?: number;
  message: string;
}

export type NormalizedRuntimeEvent =
  | { type: "session-init"; sessionId: string; model?: string; reasoningEffort?: string }
  | { type: "runtime-observation"; runtime: "pi"; distribution: "builtin" | "external";
      phase: "rpc_submit" | "rpc_accepted" | "compaction_start" | "compaction_end" | "retry_progress"
        | "rpc_timeout" | "rpc_error" | "turn_start" | "first_output" | "tool_call" | "tool_result" | "agent_end" | "completed" | "settled";
      reason?: "manual" | "threshold" | "overflow"; willRetry?: boolean; success?: boolean; inputId?: string; sessionId?: string }
  | { type: "turn-start"; turnId?: string }
  /** For `tool`: `name` is the display name, `text` its raw input (strings as-is, otherwise JSON), `toolId` pairs it with its `tool-result`. */
  | { type: "activity"; activity: "thinking" | "text" | "tool" | "internal"; text?: string; name?: string; toolId?: string }
  /** A tool call finished; `toolId` (or the latest running call named `name`) identifies which. */
  | { type: "tool-result"; toolId?: string; name?: string; ok: boolean }
  /**
   * Incremental user-facing assistant text, in output order. `newBlock` marks the
   * first delta of a new assistant text block so a renderer can separate paragraphs.
   * Feeds the streaming card reply; never contains thinking or tool payloads.
   */
  | { type: "text-delta"; text: string; newBlock?: boolean }
  /**
   * Token usage a subagent (a child thread the runtime spawned) spent since the last report, as
   * non-negative deltas. Feeds telemetry only; the root thread's own usage is not reported here.
   */
  | { type: "subagent-usage"; inputTokens: number; cachedInputTokens: number; outputTokens: number; reasoningOutputTokens: number }
  | { type: "turn-end"; sessionId?: string; turnId?: string }
  | { type: "input-error"; inputId?: string; retryable: boolean; willRetry?: boolean; message: string;
      errorCategory?: "billing" | "quota" | "rate_limit" | "auth" | "context_window" | "provider"; nextAction?: string;
      upstream?: UpstreamProviderError }
  | { type: "configuration-error"; message: string }
  | { type: "error"; message: string }
  | { type: "closed"; code: number | null; signal: string | null };

export interface StandingPrompt {
  version: string;
  content: string;
  hash: string;
}

export interface RuntimeSessionCreate {
  agentId: string;
  workspaceDir: string;
  stateDir?: string;
  standingPrompt: StandingPrompt;
  model?: string;
  reasoningEffort?: string | null;
  /** Codex sandbox mode; null/absent keeps danger-full-access. */
  sandbox?: string | null;
  /** Codex Fast service tier; false/absent leaves the tier to the user's Codex config. */
  fastMode?: boolean;
  resumeSessionId?: string | null;
  env?: NodeJS.ProcessEnv;
}

export type RuntimeTurnSettings = Pick<RuntimeSessionCreate, "model" | "reasoningEffort" | "fastMode">;

export interface RuntimeLivenessProbeContext {
  readonly waitingForTool: boolean;
  readonly silentMs: number;
  readonly turnIdleTimeoutMs: number;
  readonly toolIdleTimeoutMs: number;
}

export interface RuntimeLivenessProbe {
  readonly status: "alive" | "stalled" | "unknown";
  readonly detail?: string;
}

export interface RuntimeSession {
  readonly sessionId: string | null;
  /** On-disk archive of this session when the Runtime exposes one (Pi jsonl). */
  readonly sessionFile?: string | null;
  readonly effectiveModel?: string | null;
  readonly effectiveReasoningEffort?: string | null;
  prompt(input: RuntimeInput): Promise<RuntimeInputResult>;
  busyInput(input: RuntimeInput): Promise<RuntimeInputResult>;
  cancel(reason: string): Promise<void>;
  probeLiveness?(context: RuntimeLivenessProbeContext): Promise<RuntimeLivenessProbe>;
  compact?(customInstructions?: string): Promise<unknown>;
  getContextUsage?(): Promise<{ tokens: number; contextWindow: number } | null>;
  updateSettings?(settings: RuntimeTurnSettings): boolean;
  close(reason: string): Promise<void>;
  subscribe(listener: (event: NormalizedRuntimeEvent) => void): () => void;
}

export interface RuntimeAdapter {
  readonly id: RuntimeId;
  readonly capabilities: RuntimeCapabilities;
  probe?(input: Pick<RuntimeSessionCreate, "agentId" | "workspaceDir" | "stateDir" | "env">): Promise<import("./runtime-readiness.js").RuntimeReadiness>;
  createSession(input: RuntimeSessionCreate): Promise<RuntimeSession>;
  recoverConfigurationError?(message: string): Promise<{ recovered: boolean; reason: string }>;
}

export type AgentCliCommand =
  | { command: "inbox check" | "inbox poll"; purpose: string }
  | { command: `reminder ${"schedule" | "list" | "snooze" | "update" | "cancel" | "log"}`; purpose: string }
  | { command: `interaction ${"callback-status" | "callback-probe" | "create" | "get" | "resolve"}`; purpose: string }
  | { command: "profile show"; purpose: string }
  | { command: `config ${"show" | "runtime" | "model" | "effort" | "mention" | "inbox-audit" | "apply"}`; purpose: string };

export interface AgentCliCapabilities {
  executable: string;
  commands: readonly AgentCliCommand[];
}
