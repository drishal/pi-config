import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const piRoot = new URL("../../", import.meta.url);
const version = readFileSync(new URL("install/current-version", piRoot), "utf8").trim();
const runtime = new URL(`install/releases/${version}/node_modules/`, piRoot);
const { createJiti } = await import(new URL("jiti/lib/jiti.mjs", runtime));

const jiti = createJiti(import.meta.url, { alias: { "@earendil-works/pi-coding-agent": new URL("@earendil-works/pi-coding-agent/dist/index.js", runtime).pathname } });
const { delegateTask, t3ToolName, taskStatus, markInterrupted } = jiti("./t3-activity.ts");
const { install, sessionsFromFile, sessionsToFile } = jiti("./index.ts");

const taskId = "node:delegated-task:command%3Amcp%3Auuid%3Adelegate-task%3Aone";
function packet(value) { return { content: [{ type: "text", text: JSON.stringify(value) }] }; }
function harness(readStatus, seams = {}) {
  const listeners = new Map();
  const bus = new Map();
  const entries = [];

  let notify = () => {};
  const pi = {
    on(name, callback) { listeners.set(name, callback); return () => {}; },
    events: {
      on(name, callback) { bus.set(name, callback); return () => {}; },
      emit(name, data) { if (name === "pi-better-goal:register-provider") { bus.set("provider", data); data.onActivityChanged(() => { notify(); }); return; } bus.get(name)?.(data); },
    },
    appendEntry(type, data) { entries.push({ type: "custom", customType: type, data }); },
  };
  install(pi, { intervalMs: 3_600_000, scope: "session.test", stateFile: seams.stateFile ?? `${process.env.TMPDIR ?? "/tmp"}/t3-goal-activity-test-${process.pid}.json`, readStatus, ...seams });
  return {
    pi, entries, provider: () => bus.get("provider"),
    async wait() { return new Promise(resolve => { notify = () => { notify = () => {}; resolve(); }; }); },
    async start() { await listeners.get("session_start")({}, { cwd: "/repo", sessionManager: { getBranch: () => entries, getEntries: () => entries, getSessionFile: () => "/session.jsonl" }, isIdle: () => true }); },
    async end(name, event, sessionFile = "/session.jsonl") { await listeners.get(name)(event, { cwd: "/repo", sessionManager: { getBranch: () => entries, getEntries: () => entries, getSessionFile: () => sessionFile }, isIdle: () => true }); },
    async shutdown() { await listeners.get("session_shutdown")({}, {}); },
    activity() { return bus.get("provider").getActivity(); },
  };
}

const launch = () => packet({ taskId, status: "running", workState: "working" });
const running = () => packet({ taskId, status: "running", workState: "working", hasPendingChildRuns: true });
const completed = () => packet({ taskId, status: "completed", workState: "result_available", hasPendingChildRuns: false });

test("real MCP naming and text payload shape are understood", () => {
  assert.equal(t3ToolName("mcp__t3-code__delegate_task"), "delegate");
  assert.equal(t3ToolName("mcp__t3_code__delegate-task"), "delegate");
  assert.equal(delegateTask(launch(), "/repo").taskId, taskId);
  assert.equal(taskStatus(taskId, completed()).active, false);
});

test("active delegate becomes verified active then terminal, without storing result text", async () => {
  let now = 100;
  const h = harness(async () => { await new Promise(resolve => setTimeout(resolve, 5)); return running(); }, { now: () => now });
  await h.start();
  await h.end("tool_execution_end", { toolName: "mcp__t3-code__delegate_task", args: {}, result: launch() });
  await h.end("agent_settled", {});
  for (let attempt = 0; attempt < 100 && h.activity().coverage !== "verified"; attempt++) {
    const { setTimeout: yieldTick } = await import("node:timers/promises");
    await yieldTick(1);
  }
  assert.equal(h.activity().coverage, "verified");
  assert.equal(h.activity().items[0].active, true);
  assert.equal(typeof h.activity().nextDeadline, "number");
  h.pi.events.onActivityChanged = () => {};
  await h.end("tool_execution_end", { toolName: "mcp__t3-code__task_status", args: { taskId }, result: completed() });
  now += 100;
  assert.equal(h.activity().items[0].status, "completed");
  assert.equal(h.activity().items[0].active, false);
  assert.equal(h.activity().items[0].terminal, true);
  assert.equal(h.entries.some(row => JSON.stringify(row.data).includes("worker result")), false);
  const { collectActivitySnapshot, planBackgroundDrainWake } = jiti("../../npm/node_modules/pi-better-goal/src/activity.ts");
  const provider = h.provider();
  const activeProvider = { ...provider, getActivity: () => ({ ...provider.getActivity(), coverage: "verified", items: [{ id: taskId, status: "running", active: true }] }) };
  const collected = await collectActivitySnapshot({}, [activeProvider], false);
  const active = planBackgroundDrainWake(null, { goalId: "goal", status: "active" }, collected);
  assert.ok(active.nextTracker);
  assert.equal(active.wakeSignature, null);
  const finalSnapshot = await collectActivitySnapshot({}, [provider], false);
  const drained = planBackgroundDrainWake(active.nextTracker, { goalId: "goal", status: "active" }, finalSnapshot);
  assert.ok(drained.wakeSignature);
  assert.equal(provider.getActivity({}, { cachedOnly: false }).nextDeadline, null, "terminal work has no polling deadline");
  await h.shutdown();
});

test("failed remote reading keeps active work unverified rather than claiming a drain", async () => {
  const h = harness(async () => { throw new Error("offline"); });
  await h.start();
  await h.end("tool_execution_end", { toolName: "mcp__t3-code__delegate_task", args: {}, result: launch() });
  await h.end("agent_settled", {});
  assert.equal(h.activity().coverage, "unverified");
  assert.equal(h.activity().items[0].active, true);
  await h.shutdown();
});

test("an unread restored process is neither completed nor falsely idle", async () => {
  const h = harness(async () => completed(), { seed: [{ taskId, status: "exited", active: false, attention: true, workspaceRoot: "/repo" }] });
  await h.start();
  await h.end("agent_settled", {});
  assert.equal(h.activity().coverage, "unverified");
  await h.shutdown();
});

test("activity v1 wakes on notifications and exposes each polling deadline", async () => {
  let now = 100;
  const notifications = [];
  const h = harness(async () => running(), { now: () => now });
  let emitted;
  h.pi.events.on("t3-goal-activity:loaded", event => { emitted = event; return () => {}; });
  await h.start();
  await h.end("tool_execution_end", { toolName: "mcp__t3-code__delegate_task", result: launch() });
  const provider = h.provider();
  provider.onActivityChanged(() => { notifications.push(now); }, {});
  const deadline = provider.getActivity({}, { cachedOnly: false }).nextDeadline;
  assert.ok(deadline > now && deadline <= now + 3_600_000);
  now += 1;
  await h.end("tool_execution_end", { toolName: "mcp__t3-code__task_status", args: { taskId }, result: completed() });
  assert.ok(notifications.length > 0, "terminal status notifies without an additional read");
  assert.equal(provider.getActivity({}, { cachedOnly: false }).nextDeadline, null);
  assert.equal(emitted.intervalMs, 3_600_000);
  await h.shutdown();
});

test("state recovery uses a private atomic file and shutdown marks stale work", async () => {
  const file = `${process.env.TMPDIR ?? "/tmp"}/t3-goal-activity-persistence-${process.pid}.json`;
  await sessionsToFile(file, [{ taskId, status: "running", active: true, attention: true, workspaceRoot: "/repo" }]);
  assert.equal((await sessionsFromFile(file))[0].taskId, taskId);
  await sessionsToFile(file, markInterrupted([{ taskId, status: "running", active: true, attention: true, workspaceRoot: "/repo" }]));
  assert.equal((await sessionsFromFile(file))[0].status, "exited");
  const { unlink } = await import("node:fs/promises");
  await unlink(file);
});

for (const status of ["running", "exited"]) {
  test(`restored ${status} task verifies after a fresh status read without a scope override`, async t => {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const dir = await mkdtemp(`${process.env.TMPDIR ?? "/tmp"}/t3-restore-`);
    const stateFile = `${dir}/tasks.json`;
    await sessionsToFile(stateFile, [{ taskId, status, active: status === "running", workspaceRoot: "/repo" }]);
    const h = harness(async () => completed(), { scope: undefined, stateFile });
    t.after(async () => { await h.shutdown(); await rm(dir, { recursive: true }); });
    await h.start();
    assert.equal(h.activity().coverage, "unverified");
    for (let i = 0; i < 100 && h.activity().coverage !== "verified"; i++)
      await new Promise(resolve => setTimeout(resolve, 2));
    assert.equal(h.activity().coverage, "verified");
    assert.equal(h.activity().items[0].status, "completed");
  });
}

test("production scope accepts only launches from the current session", async t => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const dir = await mkdtemp(`${process.env.TMPDIR ?? "/tmp"}/t3-scope-`);
  const h = harness(async () => running(), { scope: undefined, stateFile: `${dir}/tasks.json` });
  t.after(async () => { await h.shutdown(); await rm(dir, { recursive: true }); });
  await h.start();
  const event = { toolName: "mcp__t3-code__delegate_task", result: launch() };
  await h.end("tool_execution_end", event, "/other.jsonl");
  assert.equal(h.activity().items.length, 0);
  await h.end("tool_execution_end", event);
  await h.end("agent_settled", {});
  for (let i = 0; i < 100 && h.activity().coverage !== "verified"; i++)
    await new Promise(resolve => setTimeout(resolve, 2));
  assert.equal(h.activity().coverage, "verified");
  assert.equal(h.activity().items.length, 1);
});
