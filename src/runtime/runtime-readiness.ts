import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { MINIMUM_PI_VERSION, parsePiExecutableVersion } from "./pi-compaction-recovery.js";
import type { RuntimeId } from "./runtime-contracts.js";

export type RuntimeReadinessState = "missing" | "unauthenticated" | "unavailable" | "incompatible" | "ready";

export interface RuntimeReadiness {
  runtime: RuntimeId;
  state: RuntimeReadinessState;
  executable?: string;
  version?: string;
  reason?: string;
  nextAction?: string;
  /** Set only when a HostShell status projection records this observation. */
  observedAt?: string;
}

export function safeProviderId(value: unknown): string | null {
  const provider = typeof value === "string" ? value.trim() : "";
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(provider) ? provider : null;
}

function safeProviderLabel(value: unknown): string | null {
  return safeProviderId(value);
}

export type PersistedAuthFailureKind = "missing-provider" | "generic";

/** Current scoped auth-failure marker. Never stores secrets or ledger history. */
export interface PersistedAuthFailure {
  kind: PersistedAuthFailureKind;
  runtime: RuntimeReadiness["runtime"];
  provider?: string | null;
}

export interface AuthFailureScope {
  runtime: string;
  model?: string;
  adapterId?: string;
}

/** Model ids are `provider/model`; only the provider prefix is used for scope. */
export function configuredProviderId(model: unknown): string | null {
  const value = typeof model === "string" ? model.trim() : "";
  const slash = value.indexOf("/");
  return slash > 0 ? safeProviderId(value.slice(0, slash)) : null;
}

function persistedRuntime(value: unknown): RuntimeReadiness["runtime"] | null {
  return value === "pi" || value === "codex" || value === "claude" || value === "cursor" || value === "antigravity" || value === "orca" || value === "acp" ? value : null;
}

export function parsePersistedAuthFailure(state: unknown): PersistedAuthFailure | null {
  if (!state || typeof state !== "object" || Array.isArray(state)) return null;
  const record = state as Record<string, unknown>;
  if (record.authFailure && typeof record.authFailure === "object" && !Array.isArray(record.authFailure)) {
    const failure = record.authFailure as Record<string, unknown>;
    const kind = failure.kind === "missing-provider" || failure.kind === "generic" ? failure.kind : null;
    const runtime = persistedRuntime(failure.runtime);
    if (!kind || !runtime) return null;
    const provider = safeProviderId(failure.provider);
    if (kind === "missing-provider" && !provider) return null;
    return { kind, runtime, provider };
  }
  const legacy = safeProviderId(record.authFailureProvider);
  return legacy ? { kind: "missing-provider", runtime: "pi", provider: legacy } : null;
}

function currentAdapterId(current: AuthFailureScope): string {
  return current.adapterId ?? current.runtime;
}

export function authFailureAppliesTo(current: AuthFailureScope, failure: PersistedAuthFailure): boolean {
  if (failure.runtime !== currentAdapterId(current)) return false;
  if (!failure.provider) return true;
  const currentProvider = configuredProviderId(current.model);
  return currentProvider ? currentProvider === failure.provider : true;
}

export function readinessForPersistedAuthFailure(failure: PersistedAuthFailure): RuntimeReadiness {
  if (failure.kind === "missing-provider") {
    return missingProviderCredentialReadiness(failure.runtime, failure.provider);
  }
  return providerAuthenticationFailureReadiness(failure.runtime, failure.provider);
}

const MISSING_CREDENTIAL_REJECTION =
  /^(?:Pi RPC (?:prompt|steer) failed: )?(No API key found for|No login found for) ([A-Za-z0-9][A-Za-z0-9._-]{0,79})$/;

/** Narrow match for an explicit Pi absent-key / absent-login diagnostic. */
export function classifyPiMissingCredentialRejection(message: unknown): { provider: string; diagnostic: string } | null {
  const text = typeof message === "string"
    ? message.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim()
    : "";
  const match = MISSING_CREDENTIAL_REJECTION.exec(text);
  const provider = match ? safeProviderLabel(match[2]) : null;
  return provider && match ? { provider, diagnostic: `${match[1]} ${provider}` } : null;
}

export function runtimeInstallNextAction(runtime: RuntimeReadiness["runtime"]): string {
  if (runtime === "pi") return "Install Pi and ensure `pi` is on PATH, or set LARKIN_PI_COMMAND.";
  if (runtime === "codex") return "Install Codex and ensure `codex` is on PATH, or set LARKIN_CODEX_COMMAND.";
  if (runtime === "cursor") return "Install the Cursor CLI and ensure `cursor-agent` is on PATH, or set LARKIN_CURSOR_COMMAND.";
  if (runtime === "antigravity") return "Install Antigravity CLI and ensure `agy` is on PATH, or set LARKIN_ANTIGRAVITY_COMMAND.";
  if (runtime === "orca") return "Install Orca and ensure `orca` is on PATH, or set LARKIN_ORCA_COMMAND.";
  if (runtime === "acp") return "Run `larkin config acp set <command> [args...] --agent <App ID>` (or set LARKIN_ACP_COMMAND) to configure an ACP agent command.";
  return "Install Claude Code and ensure `claude` is on PATH, or set LARKIN_CLAUDE_COMMAND.";
}

export function runtimeLoginNextAction(runtime: RuntimeReadiness["runtime"]): string {
  if (runtime === "pi") return "Log in with the external `pi` CLI, then retry.";
  if (runtime === "codex") return "Run `codex login`, then retry.";
  if (runtime === "cursor") return "Run `cursor-agent login`, then retry.";
  if (runtime === "antigravity") return "Run `agy` (or `agy acp --login`) to sign in, then retry.";
  if (runtime === "orca") return "Open Orca (`orca open`) so its runtime is reachable, then retry.";
  if (runtime === "acp") return "Complete authentication for your configured ACP agent command, then retry.";
  return "Run `claude login`, then retry.";
}

export function providerAuthenticationFailureReadiness(
  runtime: RuntimeReadiness["runtime"],
  provider?: unknown,
): RuntimeReadiness {
  const label = safeProviderLabel(provider);
  return {
    runtime,
    state: "unauthenticated",
    reason: label
      ? `Provider ${label} API-key authentication failed during a Runtime turn.`
      : "Configured provider API-key authentication failed during a Runtime turn.",
    nextAction: runtimeLoginNextAction(runtime),
  };
}

export function missingProviderCredentialReadiness(
  runtime: RuntimeReadiness["runtime"],
  provider?: unknown,
): RuntimeReadiness {
  const label = safeProviderLabel(provider);
  return {
    runtime,
    state: "unauthenticated",
    reason: label
      ? `Provider ${label} is not authenticated for this runtime.`
      : "The configured provider is not authenticated for this runtime.",
    nextAction: runtime === "pi" && label
      ? `Log in with the external \`pi\` CLI for provider ${label}, then retry.`
      : runtimeLoginNextAction(runtime),
  };
}

export class RuntimePrerequisiteError extends Error {
  constructor(readonly readiness: RuntimeReadiness) {
    super(readiness.reason || `${readiness.runtime} runtime is ${readiness.state}`);
    this.name = "RuntimePrerequisiteError";
  }
}

export function resolveRuntimeExecutable(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const value = command.trim();
  if (!value || /[\r\n\0]/.test(value)) return null;
  const candidates = value.includes(path.sep)
    ? [path.resolve(value)]
    : String(env.PATH || "").split(path.delimiter).filter(Boolean).map((directory) => path.join(directory, value));
  return candidates.find((candidate) => {
    try { fs.accessSync(candidate, fs.constants.X_OK); return fs.statSync(candidate).isFile(); }
    catch { return false; }
  }) ?? null;
}

export function classifyRuntimePrerequisite(runtime: RuntimeReadiness["runtime"], error: unknown,
  executable?: string): RuntimeReadiness {
  const reason = (error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/g, " ").slice(0, 500);
  if (/ENOENT|not found|no such file|spawn .* failed/i.test(reason)) {
    // A resolved executable that still exists on disk is not a missing install:
    // the spawn failure comes from the launch environment (working directory,
    // interpreter, permissions). Keep the raw reason instead of sending the
    // user to reinstall the runtime.
    if (executable && fs.existsSync(executable)) return {
      runtime, state: "unavailable", executable, reason,
      nextAction: `Verify the ${runtime} launch environment (working directory, interpreter, permissions), then retry.`,
    };
    return {
      runtime, state: "missing", ...(executable ? { executable } : {}),
      reason: `${runtime} is not installed`,
      nextAction: runtimeInstallNextAction(runtime),
    };
  }
  if (/no authenticated available models|login|credential|unauthenticated|unauthorized|oauth/i.test(reason)) return {
    runtime, state: "unauthenticated", ...(executable ? { executable } : {}), reason,
    nextAction: runtimeLoginNextAction(runtime),
  };
  if (/older than the minimum|not a supported version(?: line)?|version output must contain exactly one/i.test(reason)) {
    return {
      runtime, state: "incompatible", ...(executable ? { executable } : {}), reason,
      nextAction: runtime === "pi"
        ? `Upgrade pi to ${MINIMUM_PI_VERSION} or newer`
        : `Upgrade ${runtime}, then retry.`,
    };
  }
  if (/protocol (?:version )?(?:mismatch|unsupported|incompatible)|协议版本不兼容|unsupported (?:rpc|protocol|schema)|schema (?:mismatch|incompatible)|requires (?:a )?newer version/i.test(reason)) {
    return {
      runtime, state: "incompatible", ...(executable ? { executable } : {}), reason,
      nextAction: runtime === "pi"
        ? "Upgrade local Pi to a version that supports the documented RPC protocol."
        : `Upgrade ${runtime}, then retry.`,
    };
  }
  if (/timeout|timed out|unexpected EOF|\bEOF\b|TLS|ECONNRESET|socket hang up|network|temporar(?:y|ily)|unavailable/i.test(reason)) {
    return {
      runtime, state: "unavailable", ...(executable ? { executable } : {}), reason,
      nextAction: `Retry ${runtime}; Larkin will use its bounded Runtime recreate/backoff policy.`,
    };
  }
  return {
    runtime, state: "unavailable", ...(executable ? { executable } : {}), reason,
    nextAction: `Retry ${runtime}; the failure is not proven to be a protocol incompatibility.`,
  };
}

export interface ProbeNativeRuntimeReadinessOptions {
  runtime: RuntimeReadiness["runtime"];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  command?: string;
  commandArgs?: readonly string[];
  agentId?: string;
}

const RUNTIME_COMMANDS: Record<RuntimeId, { variable: string; fallback: string }> = {
  pi: { variable: "LARKIN_PI_COMMAND", fallback: "pi" },
  codex: { variable: "LARKIN_CODEX_COMMAND", fallback: "codex" },
  claude: { variable: "LARKIN_CLAUDE_COMMAND", fallback: "claude" },
  cursor: { variable: "LARKIN_CURSOR_COMMAND", fallback: "cursor-agent" },
  antigravity: { variable: "LARKIN_ANTIGRAVITY_COMMAND", fallback: "agy" },
  orca: { variable: "LARKIN_ORCA_COMMAND", fallback: "orca" },
  // Generic ACP never executes an implicit default binary; users must configure it explicitly.
  acp: { variable: "LARKIN_ACP_COMMAND", fallback: "" },
};

export function runtimeCommandFor(runtime: RuntimeId, env: NodeJS.ProcessEnv = process.env): string {
  const { variable, fallback } = RUNTIME_COMMANDS[runtime];
  return env[variable] || process.env[variable] || fallback;
}

function selectedCommand(options: ProbeNativeRuntimeReadinessOptions): string {
  return options.command || runtimeCommandFor(options.runtime, options.env ?? {});
}

function executableVersion(executable: string, env: NodeJS.ProcessEnv, commandArgs: readonly string[] = []): string | undefined {
  const result = spawnSync(executable, [...commandArgs, "--version"], { env, encoding: "utf8", timeout: 5_000, maxBuffer: 64 * 1024 });
  if (result.status !== 0) return undefined;
  return String(result.stdout || result.stderr || "").replace(/[\r\n]+/g, " ").trim().slice(0, 120) || undefined;
}

/** Resolve and handshake through each runtime's structured native control protocol. */
export async function probeNativeRuntimeReadiness(options: ProbeNativeRuntimeReadinessOptions): Promise<RuntimeReadiness> {
  const env = { ...process.env, ...options.env };
  if (options.runtime === "acp") {
    const { probeAcpRuntime } = await import("./acp-runtime.js");
    return await probeAcpRuntime({
      agentId: options.agentId,
      cwd: options.cwd,
      env,
      ...(options.command ? { command: options.command } : {}),
      ...(options.commandArgs ? { args: options.commandArgs } : {}),
    });
  }
  if (options.runtime === "pi") delete env.PI_CODING_AGENT_DIR;
  const command = selectedCommand(options);
  const executable = resolveRuntimeExecutable(command, env);
  if (!executable) {
    return {
      runtime: options.runtime,
      state: "missing",
      reason: `${options.runtime} is not installed`,
      nextAction: runtimeInstallNextAction(options.runtime),
    };
  }
  let version = executableVersion(executable, env, options.commandArgs);
  if (options.runtime === "pi") {
    try {
      const probe = spawnSync(executable, [...options.commandArgs ?? [], "--version"], {
        env, encoding: "utf8", timeout: 5_000, maxBuffer: 64 * 1024,
      });
      version = parsePiExecutableVersion(String(probe.stdout || ""));
    } catch (error) {
      const classified = classifyRuntimePrerequisite("pi", error, executable);
      return { ...classified, executable, ...(version ? { version } : {}) };
    }
  }
  try {
    if (options.runtime === "pi") {
      const { discoverPiModelCatalog } = await import("./pi-model-catalog.js");
      await discoverPiModelCatalog({
        cwd: options.cwd,
        command: executable,
        commandArgs: options.commandArgs,
        env,
      });
    } else if (options.runtime === "codex") {
      const { discoverCodexModelCatalog } = await import("./codex-model-catalog.js");
      await discoverCodexModelCatalog({ cwd: options.cwd, command: executable, env });
    } else if (options.runtime === "cursor") {
      const { discoverCursorModelCatalog } = await import("./cursor-model-catalog.js");
      await discoverCursorModelCatalog({ cwd: options.cwd, command: executable, env });
    } else if (options.runtime === "antigravity") {
      const { discoverAntigravityModelCatalog } = await import("./antigravity-model-catalog.js");
      await discoverAntigravityModelCatalog({ cwd: options.cwd, command: executable, env });
    } else if (options.runtime === "orca") {
      const { probeOrcaRuntime } = await import("./orca-runtime.js");
      await probeOrcaRuntime({ command: executable, env });
    } else {
      const { discoverClaudeModelCatalog } = await import("./claude-model-catalog.js");
      await discoverClaudeModelCatalog({ cwd: options.cwd, command: executable, env });
    }
    return { runtime: options.runtime, state: "ready", executable, ...(version ? { version } : {}) };
  } catch (error) {
    const classified = error instanceof RuntimePrerequisiteError ? error.readiness
      : classifyRuntimePrerequisite(options.runtime, error, executable);
    return { ...classified, executable, ...(version ? { version } : {}) };
  }
}
