export const RUNTIME_OPTIONS = ["codex", "claude", "pi", "cursor", "antigravity", "orca", "acp"] as const;
export type RuntimeOption = (typeof RUNTIME_OPTIONS)[number];

export const USER_RUNTIMES = RUNTIME_OPTIONS;
export type UserRuntime = RuntimeOption;

export const ADAPTER_RUNTIMES = ["pi", "codex", "claude", "cursor", "antigravity", "orca", "acp"] as const;
export type AdapterRuntime = (typeof ADAPTER_RUNTIMES)[number];

export function isUserRuntime(value: string): value is RuntimeOption {
  return (RUNTIME_OPTIONS as readonly string[]).includes(value);
}

export function isAdapterRuntime(value: string): value is AdapterRuntime {
  return (ADAPTER_RUNTIMES as readonly string[]).includes(value);
}

/** Identity mapping with validation. */
export function runtimeOptionOf(input: { runtime: string }): RuntimeOption | string {
  return input.runtime;
}

export function toUserRuntime(runtime: string): string {
  return runtimeOptionOf({ runtime });
}

/** Persist a user-facing runtime as the stored adapter id. */
export function runtimeOptionTarget(option: string): { runtime: AdapterRuntime } {
  if (!isUserRuntime(option)) throw new Error(`未知 runtime：${option}`);
  return { runtime: option };
}

export function fromUserRuntime(userRuntime: string): { runtime: AdapterRuntime } {
  return runtimeOptionTarget(userRuntime);
}
