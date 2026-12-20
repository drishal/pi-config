// Pure boundary between T3's MCP records and pi-better-goal's activity model.
// No task text, results, credentials, or endpoint URLs belong in this state.
export type TaskState = {
  taskId: string;
  childThreadId?: string;
  parentThreadId?: string;
  workspaceRoot: string;
  label?: string;
  status: string;
  active: boolean;
  attention: boolean;
};

export type GoalActivity = {
  providerId: string;
  coverage: "verified" | "unverified";
  label: string;
  items: Array<{
    id: string;
    label?: string;
    status: string;
    active: boolean;
    unhealthy?: boolean;
    terminal?: boolean;
    attention?: boolean;
  }>;
  nextDeadline: number | null;
};

const ACTIVE_STATUS = new Set(["running", "waiting", "queued", "starting", "preparing"]);
const ATTENTION_STATUS = new Set(["interrupted", "failed", "cancelled", "rolled_back", "orphaned", "lost"]);

export function t3ToolName(toolName: string): "delegate" | "status" | null {
  const name = toolName.endsWith("__delegate_task") || toolName.endsWith("__delegate-task") ? "delegate"
    : toolName.endsWith("__task_status") || toolName.endsWith("__task-status") ? "status" : null;
  return name;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function textResult(value: unknown): Record<string, unknown> | undefined {
  let content = object(value)?.content;
  if (!Array.isArray(content)) return;
  const block = content.map(item => object(item)).find(item => item?.type === "text" && typeof item.text === "string");
  if (!block || typeof block.text !== "string" || block.text.length > 64_000) return;
  try { return object(JSON.parse(block.text)); } catch { return undefined; }
}

/** Delegate output proves scope; status output proves only an already known task. */
export function delegateTask(result: unknown, fallbackRoot: string): TaskState | undefined {
  const row = textResult(result);
  if (!row?.taskId || typeof row.taskId !== "string") return;
  const child = object(row.structuredContent);
  const source = child && typeof child.taskId === "string" ? child : row;
  if (typeof source.taskId !== "string") return;
  const root = typeof source.workspaceRoot === "string" && source.workspaceRoot
    ? source.workspaceRoot : typeof source.worktreePath === "string" && source.worktreePath
    ? source.worktreePath : fallbackRoot;
  const status = typeof source.status === "string" ? source.status : "running";
  const active = typeof source.active === "boolean" ? source.active : ACTIVE_STATUS.has(status);
  return {
    taskId: source.taskId, status, active, workspaceRoot: root,
    ...(typeof source.childThreadId === "string" ? { childThreadId: source.childThreadId } : {}),
    ...(typeof source.parentThreadId === "string" ? { parentThreadId: source.parentThreadId } : {}),
    ...(typeof source.label === "string" ? { label: source.label } : {}),
    attention: active || ATTENTION_STATUS.has(status),
  };
}

export function taskStatus(taskId: string, result: unknown): TaskState | undefined {
  const row = textResult(result);
  if (!row || row.taskId !== taskId) return;
  if (typeof row.status !== "string" || typeof row.workState !== "string") return;
  const active = row.workState === "working" || row.workState === "waiting_for_children";
  return {
    taskId, status: row.status, active, workspaceRoot: "",
    ...(typeof row.childThreadId === "string" ? { childThreadId: row.childThreadId } : {}),
    ...(typeof row.parentThreadId === "string" ? { parentThreadId: row.parentThreadId } : {}),
    ...(typeof row.title === "string" ? { label: row.title } : {}),
    attention: active || ATTENTION_STATUS.has(row.status),
  };
}

export function parseParentThread(link: unknown): string | undefined {
  if (typeof link !== "string") return;
  const parts = link.split("/");
  const last = parts.at(-1);
  if (!last || last.startsWith("node:") || last.startsWith("urn:")) return;
  return last.startsWith("thread:") ? last : `thread:${last}`;
}

export function sameScope(task: TaskState, thread: string | undefined, root: string): boolean {
  if (thread && task.parentThreadId !== thread) return false;
  if (task.workspaceRoot !== root) return false;
  return task.workspaceRoot.length > 0;
}

export function configureGoal(entries: unknown[]): "pause-or-on" | "on" | undefined {
  let value: "pause-or-on" | "on" | undefined;
  for (const entry of entries) {
    const data = object(object(entry)?.data);
    const goal = object(data?.goal);
    if (!goal || goal.version !== 1 || goal.status !== "active") continue;
    const objective = goal.objective;
    if (typeof objective !== "string" || !objective.includes("port")) continue;
    return objective.includes("subagents") || objective.includes("subagnets") ? "on" : "pause-or-on";
  }
  return value;
}

/** Only non-terminal work is active; terminal outcomes remain a single drain signal. */
export function activityAt(tasks: TaskState[], thread: string | undefined, root: string, verified: boolean): GoalActivity {
  const scoped = tasks.filter(task => sameScope(task, thread, root));
  return {
    providerId: "t3-tasks", label: "T3 delegates", coverage: verified ? "verified" : "unverified",
    nextDeadline: null,
    items: scoped.map(task => ({
      id: task.taskId, status: task.status, active: task.active,
      ...(task.label ? { label: task.label } : {}),
      ...(task.attention && !task.active ? { attention: true, terminal: true } : {}),
      ...(task.active && task.status === "interrupted" ? { unhealthy: true } : {}),
    })),
  };
}

export function markInterrupted(rows: Iterable<TaskState>): TaskState[] {
  return [...rows].map(task => task.active ? { ...task, status: "exited", active: false, attention: true } : task);
}
