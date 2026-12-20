import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { test } from "bun:test";
import { fileURLToPath } from "node:url";
import {
  createActiveUptimeClock,
  DEFAULT_DAEMON_RESTART_POLICY,
  evaluateDaemonRestart,
} from "../../../dist/app/run.mjs";
import { readProcessState } from "../../../dist/platform/process-state.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function writePrivate(file, value) {
  fs.writeFileSync(file, `${typeof value === "string" ? value : JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

async function waitUntil(predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = predicate();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return null;
}

test("evaluateDaemonRestart uses meaningful exponential backoff across 5 restarts and stops on exhaustion", () => {
  assert.deepEqual(DEFAULT_DAEMON_RESTART_POLICY, {
    maxRestarts: 5,
    windowMs: 300_000,
    baseDelayMs: 1_000,
    maxDelayMs: 30_000,
    healthyUptimeMs: 60_000,
  });

  const crashes = [];
  let now = 1_000_000;
  const delays = [];
  for (let i = 1; i <= 5; i += 1) {
    const decision = evaluateDaemonRestart(crashes, now, now - 100);
    assert.equal(decision.restart, true);
    assert.equal(decision.attempt, i);
    assert.equal(decision.maxRestarts, 5);
    delays.push(decision.delayMs);
    now += decision.delayMs + 100;
  }
  assert.deepEqual(delays, [1_000, 2_000, 4_000, 8_000, 16_000]);
  assert.ok(delays.reduce((sum, ms) => sum + ms, 0) >= 30_000, "backoff must span >30s instead of burning budget in <2s");

  const exhausted = evaluateDaemonRestart(crashes, now, now - 100);
  assert.deepEqual(exhausted, {
    restart: false,
    crashesInWindow: 6,
    maxRestarts: 5,
    windowMs: 300_000,
  });
});

test("evaluateDaemonRestart resets crash history after healthy uptime or sliding window expiry and honors maxDelayMs", () => {
  const crashes = [];
  let now = 2_000_000;
  for (let i = 0; i < 4; i += 1) {
    const d = evaluateDaemonRestart(crashes, now, now - 500);
    assert.equal(d.restart, true);
    now += 2_000;
  }
  assert.equal(crashes.length, 4);

  // Daemon runs stably for 65 seconds (>= healthyUptimeMs) -> crash history resets to attempt 1.
  const launchedAt = now;
  now += 65_000;
  const afterHealthy = evaluateDaemonRestart(crashes, now, launchedAt);
  assert.deepEqual(afterHealthy, { restart: true, attempt: 1, maxRestarts: 5, delayMs: 1_000 });

  // Sliding window expiry drops stale crashes even if launchedAt was recent.
  const stale = [10_000, 20_000, 30_000, 40_000, 50_000];
  const afterWindow = evaluateDaemonRestart(stale, 400_000, 399_000);
  assert.deepEqual(afterWindow, { restart: true, attempt: 1, maxRestarts: 5, delayMs: 1_000 });

  // High-attempt delay caps at maxDelayMs.
  const capped = evaluateDaemonRestart([1, 2, 3, 4, 5, 6, 7], 100, 90, {
    maxRestarts: 10,
    windowMs: 300_000,
    baseDelayMs: 1_000,
    maxDelayMs: 30_000,
    healthyUptimeMs: 60_000,
  });
  assert.deepEqual(capped, { restart: true, attempt: 8, maxRestarts: 10, delayMs: 30_000 });
});

test("createActiveUptimeClock excludes simulated macOS sleep/clock jumps so crash budget is not falsely cleared", async () => {
  let virtualNow = 10_000;
  const clock = createActiveUptimeClock({
    nowMs: () => virtualNow,
    tickIntervalMs: 1_000,
    maxTickDeltaMs: 5_000,
    autoStart: false,
  });
  const crashes = [];

  // Record 4 quick crashes before sleep.
  for (let i = 1; i <= 4; i += 1) {
    const launchedAt = clock.now();
    virtualNow += 500;
    const decision = evaluateDaemonRestart(crashes, clock.now(), launchedAt);
    assert.equal(decision.restart, true);
    assert.equal(decision.attempt, i);
  }
  assert.equal(crashes.length, 4);

  // 5th daemon runs 3s actively, then macOS sleeps 2 minutes (> 60s healthyUptimeMs) and daemon crashes on wake.
  const launchedBeforeShortSleep = clock.now();
  for (let s = 0; s < 3; s += 1) {
    virtualNow += 1_000;
    clock.tick();
  }
  virtualNow += 120_000; // simulated system sleep jump
  const afterShortSleep = evaluateDaemonRestart(crashes, clock.now(), launchedBeforeShortSleep);
  assert.deepEqual(afterShortSleep, {
    restart: true,
    attempt: 5,
    maxRestarts: 5,
    delayMs: 16_000,
  });

  // 6th daemon runs 1s actively, then macOS sleeps 10 minutes (> 300s windowMs) and daemon crashes on wake.
  // Neither healthyUptimeMs nor the 5-minute crash window may be fooled by the sleep jump.
  const launchedBeforeLongSleep = clock.now();
  virtualNow += 1_000;
  clock.tick();
  virtualNow += 600_000; // simulated 10-minute sleep jump
  const afterLongSleep = evaluateDaemonRestart(crashes, clock.now(), launchedBeforeLongSleep);
  assert.deepEqual(afterLongSleep, {
    restart: false,
    crashesInWindow: 6,
    maxRestarts: 5,
    windowMs: 300_000,
  });

  // Backward clock jump (NTP step) never reduces or corrupts active uptime.
  const beforeBackward = clock.now();
  virtualNow -= 60_000;
  assert.equal(clock.now(), beforeBackward);

  // Genuine active awake uptime >= 60s (even starting at launchedAt = 0) DOES reset crash history.
  let awakeNow = 50_000;
  const awakeClock = createActiveUptimeClock({
    nowMs: () => awakeNow,
    tickIntervalMs: 1_000,
    maxTickDeltaMs: 5_000,
    autoStart: false,
  });
  const resetCrashes = [0, 0, 0, 0];
  const launchedAtZero = awakeClock.now();
  assert.equal(launchedAtZero, 0);
  for (let s = 0; s < 65; s += 1) {
    awakeNow += 1_000;
    awakeClock.tick();
  }
  const afterAwakeRun = evaluateDaemonRestart(resetCrashes, awakeClock.now(), launchedAtZero);
  assert.deepEqual(afterAwakeRun, { restart: true, attempt: 1, maxRestarts: 5, delayMs: 1_000 });

  // Smoke-check live heartbeat timer advances and cleans up on stop().
  const liveClock = createActiveUptimeClock({ tickIntervalMs: 15, maxTickDeltaMs: 500 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 45));
    assert.ok(liveClock.now() >= 20, "live active uptime clock should accumulate awake time");
  } finally {
    liveClock.stop();
  }
});

function setupSupervisorFixture(prefix, agentId, daemonScriptBody) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(root, 0o700);
  const binDir = path.join(root, "bin");
  const cliPackage = path.join(binDir, "node_modules", "@larksuite", "cli");
  fs.mkdirSync(path.join(cliPackage, "scripts"), { recursive: true, mode: 0o700 });
  writePrivate(path.join(cliPackage, "package.json"), {
    name: "@larksuite/cli", version: "1.0.80", bin: { "lark-cli": "scripts/run.mjs" },
  });
  const cliScript = path.join(cliPackage, "scripts", "run.mjs");
  fs.writeFileSync(cliScript, `#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("1.0.80"); process.exit(0); }
if (args[0] === "config" && args[1] === "bind" && args[2] === "--help") { console.log("--source lark-channel --identity bot-only"); process.exit(0); }
if (args[0] === "config" && args[1] === "bind") {
  const source = JSON.parse(fs.readFileSync(process.env.LARK_CHANNEL_CONFIG, "utf8"));
  const appId = source.accounts.app.id;
  const directory = path.join(process.env.LARKSUITE_CLI_CONFIG_DIR, "lark-channel");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(directory, "config.json"), JSON.stringify({ apps: [{ appId, name: appId, appSecret: { source: "keychain", id: \`appsecret:\${appId}\` }, defaultAs: "bot", strictMode: "bot", users: [] }] }) + "\\n", { mode: 0o600 });
  process.exit(0);
}
process.exit(0);
`, { mode: 0o700 });
  fs.symlinkSync(cliScript, path.join(binDir, "lark-cli"));
  writePrivate(path.join(root, "config.json"), {
    version: 3, serverId: "00000000-0000-0000-0000-000000000199", activeAgent: agentId,
    agents: { [agentId]: { runtime: "codex", model: "gpt-5.5" } },
  });
  fs.mkdirSync(path.join(root, "bots"), { mode: 0o700 });
  writePrivate(path.join(root, "bots", `${agentId}.json`), { appId: agentId, appSecret: "fixture-secret", tenant: "feishu" });
  const daemonScript = path.join(root, "test-daemon.mjs");
  fs.writeFileSync(daemonScript, daemonScriptBody, { mode: 0o700 });
  return { root, binDir, daemonScript };
}

test("supervisor restarts daemon with escalating backoff and exits cleanly once bounded budget is exhausted", { timeout: 30_000 }, async () => {
  const agentId = "cli_supBackoffA1";
  const { root, binDir, daemonScript } = setupSupervisorFixture(
    "larkin-sup-backoff-",
    agentId,
    `import fs from "node:fs";
const counterFile = process.env.CRASH_COUNTER_FILE;
const count = (fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, "utf8")) : 0) + 1;
fs.writeFileSync(counterFile, String(count));
process.exit(1);
`,
  );
  const counterFile = path.join(root, "crashes.txt");
  const supervisor = spawn(process.execPath, [path.join(ROOT, "dist/app/run.mjs"), "--dry-run"], {
    cwd: ROOT,
    env: {
      ...process.env,
      LARKIN_CONFIG_DIR: root,
      LARKIN_INTERNAL_DISPATCH: "0",
      LARKIN_FEISHU_DRYRUN: "1",
      CRASH_COUNTER_FILE: counterFile,
      LARKIN_TEST_DAEMON_SCRIPT: daemonScript,
      LARKIN_TEST_DASHBOARD_SCRIPT: path.join(ROOT, "test/support/dashboard-stable.mjs"),
      LARKIN_TEST_DAEMON_RESTART_BASE_MS: "20",
      LARKIN_TEST_DAEMON_RESTART_MAX_MS: "160",
      LARKIN_TEST_DAEMON_RESTART_WINDOW_MS: "60000",
      PATH: `${binDir}${path.delimiter}${process.env.PATH || ""}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  supervisor.stdout.on("data", (chunk) => { output += chunk; });
  supervisor.stderr.on("data", (chunk) => { output += chunk; });
  try {
    await waitUntil(() => supervisor.exitCode !== null || supervisor.signalCode !== null, 10_000);
    assert.equal(supervisor.exitCode, 1, `supervisor must exit with daemon error code after exhausting budget\n${output}`);
    assert.equal(Number(fs.readFileSync(counterFile, "utf8")), 6, `initial launch + 5 restarts = 6 launches\n${output}`);
    assert.match(output, /20ms 后重启（1\/5）/);
    assert.match(output, /40ms 后重启（2\/5）/);
    assert.match(output, /80ms 后重启（3\/5）/);
    assert.match(output, /160ms 后重启（4\/5）/);
    assert.match(output, /160ms 后重启（5\/5）/);
    assert.match(output, /连续退出超过 5 次；统一 supervisor 退出/);
    assert.notEqual(readProcessState(root).supervisor.state, "owned");
  } finally {
    if (supervisor.exitCode === null && supervisor.signalCode === null) supervisor.kill("SIGKILL");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("supervisor survives transient daemon crashes and stays alive once daemon stabilizes", { timeout: 30_000 }, async () => {
  const agentId = "cli_supRecoverA1";
  const { root, binDir, daemonScript } = setupSupervisorFixture(
    "larkin-sup-recover-",
    agentId,
    `import fs from "node:fs";
const counterFile = process.env.CRASH_COUNTER_FILE;
const readyFile = process.env.STABLE_READY_FILE;
const count = (fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, "utf8")) : 0) + 1;
fs.writeFileSync(counterFile, String(count));
if (count <= 3) process.exit(1);
fs.writeFileSync(readyFile, String(process.pid));
setInterval(() => {}, 1000);
`,
  );
  const counterFile = path.join(root, "crashes.txt");
  const readyFile = path.join(root, "ready.txt");
  const supervisor = spawn(process.execPath, [path.join(ROOT, "dist/app/run.mjs"), "--dry-run"], {
    cwd: ROOT,
    env: {
      ...process.env,
      LARKIN_CONFIG_DIR: root,
      LARKIN_INTERNAL_DISPATCH: "0",
      LARKIN_FEISHU_DRYRUN: "1",
      CRASH_COUNTER_FILE: counterFile,
      STABLE_READY_FILE: readyFile,
      LARKIN_TEST_DAEMON_SCRIPT: daemonScript,
      LARKIN_TEST_DASHBOARD_SCRIPT: path.join(ROOT, "test/support/dashboard-stable.mjs"),
      LARKIN_TEST_DAEMON_RESTART_BASE_MS: "25",
      LARKIN_TEST_DAEMON_RESTART_MAX_MS: "100",
      PATH: `${binDir}${path.delimiter}${process.env.PATH || ""}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  supervisor.stdout.on("data", (chunk) => { output += chunk; });
  supervisor.stderr.on("data", (chunk) => { output += chunk; });
  try {
    const stable = await waitUntil(() => fs.existsSync(readyFile), 10_000);
    assert.ok(stable, `daemon did not recover after 3 transient crashes\n${output}`);
    assert.equal(supervisor.exitCode, null, `supervisor must stay alive\n${output}`);
    assert.equal(Number(fs.readFileSync(counterFile, "utf8")), 4);
    assert.equal(readProcessState(root).supervisor.state, "owned");
    supervisor.kill("SIGTERM");
    await waitUntil(() => supervisor.exitCode !== null || supervisor.signalCode !== null, 5_000);
    assert.equal(supervisor.exitCode, 143, output);
  } finally {
    if (supervisor.exitCode === null && supervisor.signalCode === null) supervisor.kill("SIGKILL");
    fs.rmSync(root, { recursive: true, force: true });
  }
});
