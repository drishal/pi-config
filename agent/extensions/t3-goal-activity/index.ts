/**
 * Bridge this T3 thread's delegates into pi-better-goal's activity registry.
 * A sparse local MCP read is observation, not an agent turn; the goal owns every
 * continuation. Only ids and statuses are retained, never prompts or results.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { delegateTask, markInterrupted, taskStatus, t3ToolName, type GoalActivity, type TaskState } from "./t3-activity.ts";

type StatusReader = (taskId: string) => Promise<unknown>;
type ToolEnd = { toolName: string; result: unknown; args?: { taskId?: unknown }; input?: { taskId?: unknown }; parentToolCallId?: string };
export type T3Seams = {
  readStatus?: StatusReader;
  now?: () => number;
  intervalMs?: number;
  stateFile?: string;
  seed?: readonly TaskState[];
  scope?: string;
  authorized?: boolean;
};
type Provider = {
  id: string; label: string; activityVersion: 1;
  getActivity: () => GoalActivity;
  onActivityChanged: (notify: () => void) => () => void;
};

const ENTRY = "t3-goal-activity";
const REGISTER = "pi-better-goal:register-provider";
const READY = "pi-better-goal:ready";
const PROTOCOL = "2025-06-18";
const MAX_TASKS = 64;
const POLL_MS = 30_000;
const TIMEOUT_MS = 5_000;

/** Small JSON-RPC client used only after a real tracked task asks for a fresh read. */
class McpStatusReader {
  private session?: string;
  private serial = 0;
  constructor(private readonly url: string, private readonly token: string) {}

  private async send(method: string, params: unknown, id = ++this.serial): Promise<any> {
    const response = await fetch(this.url, {
      method: "POST", signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { accept: "application/json, text/event-stream", "content-type": "application/json", authorization: this.token.startsWith("Bearer ") ? this.token : `Bearer ${this.token}`, "mcp-protocol-version": PROTOCOL, ...(this.session ? { "mcp-session-id": this.session } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", ...(id ? { id } : {}), method, params }),
    });
    const next = response.headers.get("mcp-session-id");
    if (next) this.session = next;
    const text = await response.text();
    if (!response.ok) throw new Error(`T3 status connection failed (${response.status})`);
    if (!text) return undefined;
    const values = response.headers.get("content-type")?.includes("text/event-stream")
      ? text.split("\n").flatMap(line => line.startsWith("data:") ? [JSON.parse(line.slice(5))] : []).filter(row => row.id !== undefined)
      : [JSON.parse(text)];
    const reply = values.at(-1);
    if (reply?.error) throw new Error(reply.error.message ?? "T3 status read failed");
    return reply?.result;
  }

  async read(taskId: string): Promise<unknown> {
    if (!this.session) {
      await this.send("initialize", { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "pi-t3-goal-activity", version: "1.0.0" } });
      this.serial = -1;
      await this.send("notifications/initialized", {}, 0);
    }
    return this.send("tools/call", { name: "task_status", arguments: { taskId } });
  }
}

function taskFile(cwd: string, sessionFile: string | undefined): string {
  const key = createHash("sha256").update(`${cwd}\0${sessionFile ?? ""}`).digest("hex").slice(0, 24);
  return join(homedir(), ".pi", "agent", "t3-activity", `${key}.json`);
}

export async function sessionsFromFile(file: string): Promise<TaskState[]> {
  try {
    const value = JSON.parse(await readFile(file, "utf8"));
    if (value.version !== 1 || !Array.isArray(value.tasks)) return [];
    return value.tasks.filter((row: TaskState) => typeof row?.taskId === "string" && typeof row.workspaceRoot === "string" && typeof row.status === "string" && !row.taskId.includes("\0")).slice(-MAX_TASKS);
  } catch { return []; }
}

export async function sessionsToFile(file: string, tasks: readonly TaskState[]): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify({ version: 1, tasks: tasks.slice(-MAX_TASKS) }, null, 2), { mode: 0o600 });
  await rename(temporary, file);
}



export function install(pi: ExtensionAPI, seams: T3Seams = {}): void {
  const now = seams.now ?? Date.now;
  const interval = Math.max(100, seams.intervalMs ?? POLL_MS);
  const tasks = new Map<string, TaskState>();
  const seenAt = new Map<string, number>();
  // Only observations in this session count. Restored rows start unseen,
  // even when shutdown marked them inactive.
  let verified = false;
  let changed = () => {};
  let deadline: number | undefined;
  const notify = () => {
    if (stopped) return;
    armDeadline();
    changed();
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let refreshPromise: Promise<void> | undefined;
  let file: string | undefined;
  let scope: string | undefined;
  const sessionScope = (ctx: ExtensionContext) =>
    seams.scope ?? taskFile(ctx.cwd, ctx.sessionManager.getSessionFile?.() ?? ctx.sessionManager.getSessionId?.());
  let generation = 0;
  let stopped = false;
  let readyRestore: Promise<void> = Promise.resolve();
  let client: McpStatusReader | undefined;
  let writes = Promise.resolve();

  const readers = (): StatusReader | undefined => {
    if (seams.readStatus) return seams.readStatus;
    const url = process.env.T3_GOAL_ACTIVITY_URL ?? process.env.T3_MCP_URL;
    const token = process.env.T3_MCP_BEARER_TOKEN;
    if (!url || !token) return undefined;
    client ??= new McpStatusReader(url, token);
    return task => client!.read(task);
  };

  function save(): void {
    const rows = [...tasks.values()].slice(-MAX_TASKS);
    const target = file;
    if (target) writes = writes.then(() => sessionsToFile(target, rows)).catch(() => {});
    pi.appendEntry(ENTRY, { version: 1, tasks: rows });
    notify();
  }

  function updateStatus(id: string, value: unknown, at: number): boolean {
    const task = tasks.get(id);
    const result = taskStatus(id, value);
    if (!result || !task) return false;
    tasks.set(id, { ...task, status: result.status, active: result.active, attention: result.attention });
    seenAt.set(id, at);
    notify();
    return true;
  }

  async function refreshOne(id: string, read: StatusReader, generationAtStart: number): Promise<void> {
    armDeadline();
    try {
      const result = await read(id);
      if (stopped || generationAtStart !== generation) return;
      if (!updateStatus(id, result, now())) seenAt.delete(id);
    } catch {
      // An authenticated connection that failed is not an observation of terminal state.
      seenAt.delete(id);
    }
  }

  async function flush(): Promise<void> {
    if (refreshPromise || stopped || !tasks.size) return;
    armDeadline();
    const read = readers();
    if (!read) { verified = false; notify(); return; }
    const started = generation;
    const activeFlush = (async () => {
      for (const [id, task] of [...tasks]) {
        verified = ![...tasks.keys()].some(id => !seenAt.has(id));
        if (stopped || started !== generation) break;
        if (!task.active && seenAt.has(id)) continue;
        await refreshOne(id, read, started);
      }
      verified = ![...tasks.keys()].some(id => !seenAt.has(id));
    })();
    refreshPromise = activeFlush;
    await activeFlush;
    if (refreshPromise === activeFlush) refreshPromise = undefined;
    notify();
  }

  const needsRefresh = () => [...tasks.values()].some(task => task.active || !seenAt.has(task.taskId));

  function arm(delay = interval): void {
    if (timer || stopped || !needsRefresh()) return;
    deadline = now() + delay;
    changed();
    timer = setTimeout(() => {
      timer = undefined;
      deadline = undefined;
      changed();
      void flush().then(() => { if (!stopped) changed(); arm(); });
    }, delay);
    timer.unref();
  }

  function armDeadline(): void {
    if (!timer && ![...tasks.values()].some(task => task.active)) deadline = undefined;
  }

  const provider: Provider = {
    id: "t3-tasks", label: "T3 delegates", activityVersion: 1,
    getActivity: () => {
      const items = [...tasks.values()].map(task => ({
        id: task.taskId, status: task.status, active: task.active,
        ...(task.label ? { label: task.label } : {}),
        ...(task.attention ? { attention: true } : {}), ...(!task.active ? { terminal: true } : {}),
      }));
      // A blocked or disconnected refresh never silently produces an empty result.
      const valid = Boolean(seams.readStatus || client) && !!file && [...tasks.values()].every(task => seenAt.has(task.taskId) && !refreshPromise);
      return {
        providerId: "t3-tasks", label: "T3 delegates",
        coverage: tasks.size > 0 && valid && verified ? "verified" : "unverified",
        items,
        nextDeadline: needsRefresh() ? deadline ?? now() + interval : null,
      };
    },
    onActivityChanged: fn => {
      changed = fn;
      return () => { if (changed === fn) changed = () => {}; };
    },
  };
  const register = () => { pi.events.emit(REGISTER, provider); };

  async function restore(current: ExtensionContext): Promise<void> {
    scope = sessionScope(current);
    file = seams.stateFile ?? scope;
    tasks.clear();
    seenAt.clear();
    verified = false;
    let rows = seams.seed ?? (seams.scope ? [] : await sessionsFromFile(file));
    if (!rows.length && !seams.seed && !seams.scope) {
      // Recover the latest snapshot if the session survived but the sidecar did not.
      const entries = current.sessionManager.getBranch();
      for (const entry of entries) {
        if (entry.type !== "custom" || entry.customType !== ENTRY) continue;
        const snapshot = (entry.data as { tasks?: TaskState[] } | undefined)?.tasks;
        if (Array.isArray(snapshot)) rows = snapshot.filter(task => typeof task?.taskId === "string").slice(-MAX_TASKS);
      }
    }
    for (const task of rows) tasks.set(task.taskId, { ...task });
    if (!tasks.size) return;
    register();
    arm(0);
  }

  const readySubscription = pi.events.on(READY, register);
  register();
  pi.on("session_start", async (_event, current) => {
    stopped = false;
    readyRestore = restore(current);
    await readyRestore;
    pi.events.emit("t3-goal-activity:loaded", { version: 1, intervalMs: interval });
  });

  pi.on("tool_execution_end", async (event, current) => {
    await readyRestore;
    if (stopped || scope !== sessionScope(current)) return;
    const end = event as ToolEnd;
    const kind = t3ToolName(end.toolName);
    if (!kind || end.parentToolCallId) return;
    if (kind === "delegate") {
      const task = delegateTask(end.result, seams.scope ?? current.cwd);
      if (task) {
        tasks.set(task.taskId, { ...task, active: true });
        seenAt.delete(task.taskId);
        if (tasks.size > MAX_TASKS) {
          const first = [...tasks.entries()].find(([, t]) => !t.active) ?? tasks.entries().next().value;
          if (first) tasks.delete(first[0]);
        }
        save();
        arm();
      }
    } else {
      const id = end.args?.taskId ?? end.input?.taskId;
      if (typeof id === "string" && tasks.has(id)) {
        if (updateStatus(id, end.result, now())) {
          verified = ![...tasks.keys()].some(id => !seenAt.has(id));
          save();
        }
      }
    }
  });

  pi.on("agent_settled", () => { changed(); void flush().then(() => arm()); });
  pi.on("session_shutdown", async () => {
    stopped = true;
    generation += 1;
    if (timer) clearTimeout(timer);
    timer = undefined;
    deadline = undefined;
    readySubscription?.();
    await writes;
    if (file) await sessionsToFile(file, markInterrupted([...tasks.values()])).catch(() => {});
    await refreshPromise;
  });
}

export default function t3GoalActivity(pi: ExtensionAPI): void { install(pi); }
