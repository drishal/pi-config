/**
 * tools — what each tool call did, in one row of words.
 *
 * A row is described by a registry entry, not by an if-chain: a verb (`Read`,
 * `Search`, `Bash`…), a category that feeds the turn summary, the subject (a
 * path, a command, a query), and the facts worth keeping (line counts, exit
 * codes, result counts). `summarize` is the only thing that knows
 * tool-specific argument shapes; the row renderer just lays the words out.
 */

import { plainText } from "./sanitize.ts";
import { type ToolRow, countLines, num, plural, sameKey, shortPath, str } from "./style.ts";

/** What a call did, at the coarsest useful level. Feeds the turn summary. */
export type Category = "read" | "run" | "search" | "fetch" | "edit" | "other";

/** Minimal snapshot of a background task, as returned by `bg_task` results. */
type BackgroundTaskStatus = "running" | "completed" | "failed" | "stopped" | "timed_out";
type BackgroundTaskSnapshot = {
	id: string;
	title: string;
	command: string;
	cwd: string;
	pid: number;
	logFile: string;
	status: BackgroundTaskStatus;
	exitCode: number | null;
	terminationReason?: string;
};

function bgTaskDisplayName(task: BackgroundTaskSnapshot): string {
	return (task.title || task.command).replace(/\s+/g, " ").trim();
}

function bgTaskStatusFact(task: BackgroundTaskSnapshot): string {
	const base = task.status;
	if (base === "running") return base;
	const code = task.exitCode ?? "?";
	let text = `${base} (exit ${code})`;
	if (task.terminationReason && task.terminationReason !== "self-exit") {
		text += ` · ${task.terminationReason}`;
	}
	return text;
}

/** A tool row reduced to verb + subject + trailing facts. */
export type Summary = {
	/** The verb: Read, Search, Bash. Always one word unless a tool is unknown. */
	verb: string;
	category: Category;
	subject?: string;
	facts: string[];
	/** Extra lines under the facts line, already split. Diff rows for edits. */
	body?: string[];
	/** Render nothing at all — a batch member that is not the commit. */
	hidden?: boolean;
	/** The model's own remark about the call (a bash command's leading
	 *  `# comment` lines), shown dim on its own line instead of in the subject. */
	note?: string;
	/** highlight.js language for the subject, when the subject is code. */
	lang?: string;
};

/** Everything a registry entry may look at. */
type Ctx = {
	row: ToolRow;
	args: Record<string, unknown>;
	/** Text the tool printed. */
	text: string;
	lines: number;
	path?: string;
	details: Record<string, unknown>;
};

type Spec = {
	category: Category;
	verb: string | ((c: Ctx) => string);
	subject?(c: Ctx): string | undefined;
	lang?: string | ((c: Ctx) => string | undefined);
	facts?(c: Ctx): string[];
	body?(c: Ctx): string[] | undefined;
	note?(c: Ctx): string | undefined;
	hidden?(c: Ctx): boolean;
};

/**
 * Split a bash command's leading `# comment` lines off the command.
 *
 * Models often narrate inside the command itself ("# check how pi loads
 * extensions ⏎ rg -n …"), which collapses to `$ # check how pi loads…` and
 * pushes the real command off the row. Only the display changes: the tool
 * still runs the command verbatim. A shebang is not a comment, and a command
 * that is nothing but comments is left alone.
 */
export function splitLeadingComments(cmd: string, marker = "#"): { note?: string; command: string } {
	const lines = cmd.split("\n");
	const notes: string[] = [];
	let i = 0;
	for (; i < lines.length; i++) {
		const t = lines[i].trim();
		if (t === "" && notes.length > 0) continue;
		if (!t.startsWith(marker) || t.startsWith("#!")) break;
		const text = t.slice(marker.length).replace(/^[#/\s]*/, "");
		if (text) notes.push(text);
	}
	const command = lines.slice(i).join("\n").trim();
	if (!command || notes.length === 0) return { command: cmd };
	return { note: notes.join(" "), command };
}

/** Diff rows shown inline under an edit before the rest is elided. */
export const DIFF_PREVIEW_LINES = 8;

/**
 * hashline emits ` anchor│text`, `-anchor│text`, `+anchor│text`. Strip the
 * anchor — it is addressing, not content — and keep the +/-/space marker so
 * the row reads as a diff.
 */
export function diffPreview(diff: string): string[] {
	const rows = diff
		.split("\n")
		// A combined batch diff opens with a `batch N:` caption; the row count
		// is already on the stat line above.
		.filter((l) => l.length > 0 && !/^batch \d+:$/.test(l.trim()));
	const out: string[] = [];
	for (const row of rows.slice(0, DIFF_PREVIEW_LINES)) {
		const marker = row[0] === "+" || row[0] === "-" ? row[0] : " ";
		const bar = row.indexOf("│");
		out.push(`${marker} ${bar >= 0 ? row.slice(bar + 1) : row.slice(1)}`);
	}
	if (rows.length > out.length) out.push(`… ${rows.length - out.length} more`);
	return out;
}

/** Git-style diffstat: "+35 -2" — the +/- sign carries the meaning, colour is redundant. */
export function diffStat(added?: number, removed?: number): string[] | undefined {
	const out: string[] = [];
	if (added) out.push(`+${added}`);
	if (removed) out.push(`-${removed}`);
	if (out.length === 0) return undefined;
	return out;
}

/** Count included/excluded lines from a diff body when the tool doesn't send metrics. */
export function diffCountsFromBody(diff: string): { added?: number; removed?: number } {
	let added = 0;
	let removed = 0;
	for (const row of diff.split("\n")) {
		if (row[0] === "+") added++;
		else if (row[0] === "-") removed++;
	}
	return { added: added || undefined, removed: removed || undefined };
}

/** Drop the scheme and any trailing slash so a URL fits a row. */
const shortUrl = (u: string) => u.replace(/^https?:\/\//, "").replace(/\/+$/, "");

/**
 * A url/query may arrive singular or as a list; show the first and say how
 * many more, so a parallel fan-out is still one readable row.
 */
function pickSubject(single: unknown, many: unknown): string | undefined {
	const one = str(single);
	if (one) return one;
	if (Array.isArray(many)) return str(many[0]);
	return undefined;
}

function withMore(single: unknown, many: unknown): string | undefined {
	const one = pickSubject(single, many);
	if (!one) return undefined;
	if (Array.isArray(many) && many.length > 1) return `${one} +${many.length - 1} more`;
	return one;
}

/** The file a mutate tool touched: `path` when given, else hashline's snapshot. */
function mutatePath(c: Ctx): string | undefined {
	// hashline's replace/insert identify the file by anchor, so `path` is
	// usually absent from the args. Its snapshotId is
	// `v2|<path>|<ino>|<mtime>|<ctime>|<size>`, which carries the real one.
	const snap = str(c.details.snapshotId);
	if (!snap) return c.path;
	const parts = snap.split("|");
	return c.path ?? (parts.length > 2 ? parts[1] : undefined);
}

const lineFacts = (c: Ctx) => (c.lines ? [`${c.lines}`] : []);

/** Bodiless failure marker, shared by every tool that reports `isError`. */
function failedFact(c: Ctx): string[] {
	return !c.row.isPartial && c.row.result?.isError ? ["failed"] : [];
}

/**
 * Acronyms and short words that must not be title-cased by `humanise`
 * (`lsp_diagnostics` → `LSP diagnostics`, not `Lsp diagnostics`).
 */
const UPPER = new Set([
	"lsp", "api", "mcp", "cli", "ui", "url", "http", "json", "pdf", "sql", "id",
	"bg", "pr", "ast", "llm", "tui", "fs", "css", "html",
]);

/** `lsp_diagnostics` → `LSP diagnostics`. The fallback for tools with no entry. */
export function humanise(name: string): string {
	const words = name.split(/[_\-.]+/).filter(Boolean);
	if (words.length === 0) return name;
	return words
		.map((w, i) => (UPPER.has(w.toLowerCase()) ? w.toUpperCase() : i === 0 ? w[0].toUpperCase() + w.slice(1) : w))
		.join(" ");
}

/**
 * `mcp__context7__resolve-library-id` split into service and action. `humanise`
 * alone reads the whole name as three words: "Mcp Context7 Resolve Library Id".
 */
function mcpLabel(name: string): { server: string; tool: string } | undefined {
	const parts = name.split("__");
	if (parts[0] !== "mcp" || parts.length < 3) return undefined;
	return { server: parts[1]!, tool: parts.slice(2).join("__") };
}

/**
 * Every search-shaped tool reads the same: a pattern (or query, regex, name)
 * and, when one was given, the place it was searched.
 */
const SEARCH: Record<string, Spec> = {
	grep: {
		category: "search",
		verb: "Search",
		subject: (c) => {
			const q = str(c.args.pattern) ?? str(c.args.query) ?? str(c.args.regex) ?? str(c.args.name) ?? "";
			const scope = c.path ? ` in ${shortPath(c.path)}` : "";
			return `${q}${scope}`;
		},
		facts: (c) => (c.lines ? [`${c.lines}`] : []),
	},
};

for (const name of ["anchor_grep", "ast_grep_search", "symbol_search", "find", "glob"]) {
	SEARCH[name] = SEARCH.grep;
}

/**
 * The registry: one entry per tool family. An entry only says what makes the
 * row readable — a missing `subject` or `facts` just leaves that part blank.
 */
const BG_TASK_SPEC: Spec = {
	category: "run",
	verb: "Bg",
	subject: (c) => {
		const task = c.details?.task as BackgroundTaskSnapshot | undefined;
		if (task) return `${task.id} · ${bgTaskDisplayName(task)}`;
		const target = str(c.args.id) ?? str(c.args.pid);
		return target ? `bg-${target}` : "tasks";
	},
	facts: (c) => {
		const a = str(c.args.action) ?? "status";
		if (a === "clear") return [`removed ${num(c.details.removed) ?? 0}`];
		if (a === "list") return [];
		const task = c.details?.task as BackgroundTaskSnapshot | undefined;
		if (!task) return [];
		const facts = [bgTaskStatusFact(task)];
		if (a === "log" && c.lines) facts.push(`${c.lines}`);
		return facts;
	},
	hidden: (c) => {
		const a = str(c.args.action) ?? "status";
		return a === "list" && !c.row.isPartial && !c.row.result?.isError;
	},
};
/**
 * codemode's script reports the sub-calls it made in `details.calls`, and
 * opens its result with a three-line script report. Neither reaches a row on
 * its own: pi never emits the sub-calls as tool rows (they stay inside the
 * script), and the report would otherwise count as output lines.
 */
const SCRIPT_REPORT = /^Script (?:completed|failed)\nWall time [\d.]+ seconds\nOutput:\n/;

/** The script's own output, with the report above it removed. */
function codemodeOutput(c: Ctx): string {
	return c.text.replace(SCRIPT_REPORT, "").replace(/\n+$/, "");
}

/** One inner call, summarized by the same registry as a top-level row. Pi 1.10
 *  records its args as a JSON string; a stored result may carry `arguments`. */
type InnerCall = ToolRow & { durationMs?: number; summary: Summary; failed: boolean; status: string; detail: string };
const SCRIPT_ROWS = new WeakMap<object, InnerCall[]>();
export function scriptRows(parent: ToolRow): InnerCall[] {
	if (parent.toolName !== "codemode") return [];
	const calls = parent.result?.details?.calls;
	if (!Array.isArray(calls)) return [];
	const cached = SCRIPT_ROWS.get(calls);
	if (cached && !parent.isPartial) return cached;
	const rows = calls.flatMap((raw) => {
		if (!raw || typeof raw !== "object") return [];
		const call = raw as Record<string, unknown>;
		let args: Record<string, unknown> = {};
		const given = call.arguments ?? call.args;
		if (given && typeof given === "object") args = given as Record<string, unknown>;
		else if (typeof given === "string") {
			try {
				const parsed = JSON.parse(given);
				if (parsed && typeof parsed === "object") args = parsed as Record<string, unknown>;
			} catch {}
		}
		const status = str(call.status) ?? "unknown";
		const failed = ["error", "failed", "cancelled"].includes(status);
		const name = str(call.name) ?? "tool";
		const row = { toolName: name, args, isPartial: status === "running", result: { isError: failed } };
		const summary = summarize(row);
		// Pi truncates long argument previews, sometimes inside a JSON string.
		if (!Object.keys(args).length && typeof given === "string") {
			const match = /"(?:command|path|pattern|query|description)"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(given);
			if (match?.[1]) summary.subject = match[1];
		}
		if (name === "Agent") summary.subject = [args.agent, args.description].filter(Boolean).join(" · ");
		const ms = num(call.durationMs);
		const detail = [failed && str(call.error)?.split("\n")[0], ms !== undefined && ms >= 1000 && (ms / 1000).toFixed(1) + "s"].filter(Boolean).join(" · ");
		if (failed) {
			summary.facts = [status === "cancelled" ? "cancelled" : "failed"];
			const reason = str(call.error)?.split("\n")[0];
			if (reason) summary.body = ["✗ " + plainText(reason)];
		}
		return [Object.assign(row, { summary, failed, status, detail, durationMs: ms })];
	});
	if (!parent.isPartial) SCRIPT_ROWS.set(calls, rows);
	return rows;
}

/** One inner call as a row's words: its verb and the first line of its subject. */
function callText(s: Summary): string {
	const subject = s.subject?.split("\n").find((l) => l.trim())?.trim();
	return plainText(subject && subject !== "$" ? `${s.verb} ${subject}` : s.verb).replace(/\s+/g, " ");
}

/** Each family's past-tense verb and noun, as the awui web UI counts a script's calls. */
const CALL_WORDS: Record<Category, [string, string]> = {
	read: ["read", "file"],
	search: ["searched for", "pattern"],
	run: ["ran", "command"],
	edit: ["edited", "file"],
	fetch: ["fetched", "page"],
	other: ["called", "tool"],
};

/** "Read setup.sh" for one call; "Read 1 file, searched for 1 pattern, ran 1 command" for several. */
function callsSentence(calls: InnerCall[]): string {
	const active = calls.filter(k => k.status === "running");
	if (active.length) return callText(active[0]!.summary) + (active.length > 1 ? ` +${active.length - 1} active` : "");
	if (calls.length === 1) return callText(calls[0]!.summary);
	const counts = new Map<Category, number>();
	for (const k of calls) counts.set(k.summary.category, (counts.get(k.summary.category) ?? 0) + 1);
	const text = [...counts].map(([cat, n]) => `${CALL_WORDS[cat][0]} ${plural(n, CALL_WORDS[cat][1])}`).join(", ");
	return text.charAt(0).toUpperCase() + text.slice(1);
}

/** What a script is for before its calls are known: a leading `// comment`,
 *  else its first line that says something (not a bare `{` or `(async () => {`). */
function scriptPurpose(code: string): { text: string; code: boolean } | undefined {
	const wrapper = (l: string) => /^[\s{}()[\];,]*$/.test(l) || /^\(?\s*async\s*\(\s*\)\s*=>\s*\{?$/.test(l);
	const rows = code.split("\n").map((l) => l.trim()).filter((l) => l && !wrapper(l));
	const comment = rows[0]?.match(/^\/\/+\s*(.*)$/)?.[1];
	if (comment && /[a-z]{3}/i.test(comment)) return { text: comment, code: false };
	const line = rows.find((l) => !/^(\/\/|\/\*|\*)/.test(l));
	return line ? { text: line, code: true } : undefined;
}

/** Inner calls listed under the row before the rest is counted. */
const SCRIPT_CALL_ROWS = 6;


const REGISTRY: Record<string, Spec> = {
	...SEARCH,

	read: {
		category: "read",
		verb: "Read",
		subject: (c) => {
			let where = c.path ? shortPath(c.path) : (str(c.args.symbol) ?? "");
			const from = num(c.args.offset) ?? num(c.args.start_line) ?? num(c.args.startLine);
			const limit = num(c.args.limit);
			const to = num(c.args.end_line) ?? num(c.args.endLine) ??
				(from !== undefined && limit !== undefined ? from + limit - 1 : undefined);
			if (from !== undefined) where += to !== undefined ? `:${from}-${to}` : `:${from}`;
			return where;
		},
		facts: lineFacts,
	},
	read_symbol: { category: "read", verb: "Read", subject: (c) => str(c.args.symbol) ?? c.path, facts: lineFacts },
	read_enclosing: { category: "read", verb: "Read", subject: (c) => c.path, facts: lineFacts },

	bash: {
		category: "run",
		// `Bash` names the shell the command runs in; the `$ ` subject already
		// says it is a command line, so the verb stays the tool's own name.
		verb: "Bash",
		lang: "bash",
		note: (c) => splitLeadingComments(str(c.args.command) ?? str(c.args.cmd) ?? "").note,
		subject: (c) => `$ ${splitLeadingComments(str(c.args.command) ?? str(c.args.cmd) ?? "").command}`,
		facts: (c) => {
			const code = num(c.details.exitCode) ?? num(c.details.exit_code);
			const facts: string[] = [];
			// Success is the expected case and the bullet already colours for
			// it, so `exit 0` on every call is a word that never varies. Only a
			// non-zero code — or a failure with no code to report — says anything.
			if (code !== undefined) {
				if (code !== 0) facts.push(`exit ${code}`);
			} else facts.push(...failedFact(c));
			return [...facts, ...lineFacts(c)];
		},
	},

	eval: {
		category: "run",
		// The eval extension: a Python/JavaScript cell. Label by language and
		// show the first line of code, as for bash.
		verb: (c) => {
			const lang = str(c.args.language);
			return lang === "js" ? "JavaScript" : lang === "py" ? "Python" : "Eval";
		},
		lang: (c) => {
			const lang = str(c.args.language);
			return lang === "js" ? "javascript" : lang === "py" ? "python" : undefined;
		},
		note: (c) =>
			splitLeadingComments(
				str(c.args.code) ?? "",
				str(c.args.language) === "js" ? "//" : "#",
			).note,
		subject: (c) => {
			const lang = str(c.args.language);
			const code = splitLeadingComments(str(c.args.code) ?? "", lang === "js" ? "//" : "#").command;
			const rows = code.split("\n").filter((l) => l.trim());
			return rows.length > 1 ? `${rows[0]} …` : rows[0];
		},
		facts: (c) => {
			const facts = failedFact(c);
			if (c.lines) facts.push(`${c.lines}`);
			const ms = num(c.details.durationMs);
			if (ms !== undefined && ms >= 1000) facts.push(`${(ms / 1000).toFixed(1)}s`);
			return facts;
		},
	},

	...SEARCH,

	memory: {
		category: "other",
		verb: "Memory",
		subject: (c) => [str(c.args.action), str(c.args.query) ?? c.path ?? str(c.args.chapter)].filter(Boolean).join(" "),
		facts: lineFacts,
	},

	web_search: {
		category: "search",
		verb: "Search",
		subject: (c) => pickSubject(c.args.query ?? c.args.q, c.args.queries),
		facts: lineFacts,
	},
	source_check: {
		category: "search",
		verb: "Search",
		subject: (c) => pickSubject(c.args.claim, c.args.queries),
		facts: lineFacts,
	},
	fetch_content: {
		category: "fetch",
		verb: "Fetch",
		subject: (c) => {
			const url = withMore(c.args.url, c.args.urls);
			return url ? shortUrl(url) : withMore(c.args.query, c.args.queries);
		},
		facts: (c) => {
			// `mode` is a modifier, so it belongs with the outcome.
			const mode = str(c.args.mode);
			const facts = mode && mode !== "readable" ? [mode] : [];
			return [...facts, ...lineFacts(c)];
		},
	},
	web_fetch: {
		category: "fetch",
		verb: "Fetch",
		subject: (c) => {
			const url = withMore(c.args.url, c.args.urls);
			return url ? shortUrl(url) : withMore(c.args.query, c.args.queries);
		},
		facts: lineFacts,
	},
	get_search_content: {
		category: "fetch",
		verb: "Fetch",
		subject: (c) => {
			const url = str(c.args.url);
			if (url) return shortUrl(url);
			const find = str(c.args.findText);
			const id = str(c.args.responseId) ?? "content";
			const at = num(c.args.urlIndex) ?? num(c.args.queryIndex);
			const where = at !== undefined ? `${id} #${at}` : id;
			return find ? `"${find}" in ${where}` : where;
		},
		facts: lineFacts,
	},


codemode: {
	category: "run",
	// The model writes JavaScript that calls other tools. Once the script has
	// reported its calls, the row says what it ran, like a command row; until
	// then it shows the script's purpose or first real line as code.
	verb: "Code Mode",
	lang: (c) => (scriptRows(c.row).length > 0 || scriptPurpose(str(c.args.code) ?? "")?.code === false ? undefined : "javascript"),
	subject: (c) => {
		const calls = scriptRows(c.row);
		if (calls.length > 0) return callsSentence(calls);
		return scriptPurpose(str(c.args.code) ?? "")?.text;
	},
	facts: (c) => {
		const facts = failedFact(c);
		const calls = scriptRows(c.row);
		if (calls.length > 0) facts.push(plural(calls.length, "call"));
		const failed = calls.filter((k) => k.failed).length;
		if (failed > 0 && facts[0] !== "failed") facts.push(`${failed} failed`);
		const lines = countLines(codemodeOutput(c));
		if (lines > 0) facts.push(`${lines}`);
		return facts;
	},
	// The header only counts, so each inner call gets its own line under it.
	body: (c) => {
		const calls = scriptRows(c.row);
		if (!calls.length || (calls.length === 1 && !calls[0]?.failed)) return undefined;
		const priority = (k: InnerCall) => k.failed ? 0 : k.status === "running" ? 1 : 2;
		const rows = calls.slice().sort((a,b) => priority(a) - priority(b)).slice(0, SCRIPT_CALL_ROWS).map(k => {
			const mark = k.failed ? "✗" : k.status === "running" ? "◐" : k.status === "ok" ? "✓" : "·";
			const label = k.status === "cancelled" ? "cancelled · " : "";
			return plainText(`${mark} ${label}${callText(k.summary)}${k.detail ? " · " + k.detail : ""}`).replace(/\s+/g, " ");
		});
		if (calls.length > SCRIPT_CALL_ROWS) rows.push(`… ${calls.length - SCRIPT_CALL_ROWS} more`);
		return rows;
	},
},

	bg_task: BG_TASK_SPEC,
	bg_status: BG_TASK_SPEC,

	write: {
		category: "edit",
		verb: "Write",
		subject: (c) => {
			const where = mutatePath(c);
			return where ? shortPath(where) : undefined;
		},
		facts: (c) => {
			if (c.row.result?.isError) return ["failed"];
			const metrics = (c.details.metrics ?? {}) as { added_lines?: unknown };
			return diffStat(num(metrics.added_lines), undefined) ?? [];
		},
		body: (c) => {
			const diff = str(c.details.diff);
			return diff && !c.row.result?.isError ? diffPreview(diff) : undefined;
		},
	},
};

/**
 * Every edit-shaped tool shares one entry: hashline groups same-file edits from
 * one assistant message into a batch that validates every member but commits
 * once, on the last call. Earlier members reply "In batch N" with no diff, so
 * rendering all of them turns a single logical edit into a column of
 * near-identical rows — only the commit is shown.
 */
const EDIT: Spec = {
	category: "edit",
	verb: "Edit",
	hidden: (c) => {
		const batch = c.details.batch as { last?: unknown } | undefined;
		return batch !== undefined && batch.last === false && !c.row.isPartial;
	},
	subject: (c) => {
		const where = mutatePath(c);
		return where ? shortPath(where) : undefined;
	},
	facts: (c) => {
		if (c.row.result?.isError) return ["failed"];
		if (str(c.details.classification) === "noop") return ["no change"];
		const metrics = (c.details.metrics ?? {}) as { added_lines?: unknown; removed_lines?: unknown };
		let added = num(metrics.added_lines);
		let removed = num(metrics.removed_lines);
		if (added === undefined && removed === undefined) {
			// Native edit doesn't send metrics; count +/- rows from the diff body.
			const diff = str(c.details.diff);
			if (diff) ({ added, removed } = diffCountsFromBody(diff));
		}
		const stats = diffStat(added, removed);
		if (stats) return stats;
		return added !== undefined || removed !== undefined ? ["no change"] : [];
	},
	body: (c) => {
		const diff = str(c.details.diff);
		return diff && !c.row.result?.isError ? diffPreview(diff) : undefined;
	},
};

for (const name of [
	"edit", "replace", "replace_match", "insert", "apply_patch", "ast_grep_replace",
	"undo_last_change",
]) {
	REGISTRY[name] = EDIT;
}

/** Everything a row shows, from one row object. */
function summarizeUncached(row: ToolRow): Summary {
	const args = (row.args ?? {}) as Record<string, unknown>;
	const text = resultText(row);
	const ctx: Ctx = {
		row,
		args,
		text,
		lines: countLines(text),
		path: str(args.path) ?? str(args.file_path) ?? str(args.filePath) ?? str(args.file) ?? str(args.target),
		details: (row.result?.details ?? {}) as Record<string, unknown>,
	};

	const name = row.toolName ?? "tool";
	const spec = REGISTRY[name];
	if (!spec) {
		// Unknown tool: its own name as the verb, and the first meaningful
		// scalar argument as the subject. An MCP tool is named
		// `mcp__<server>__<tool>`, so it reads better as server + tool.
		const firstArg = Object.values(args).map(str).find(Boolean);
		const mcp = mcpLabel(name);
		if (mcp) {
			return {
				verb: humanise(mcp.server),
				category: "other",
				subject: firstArg ? `${mcp.tool} ${firstArg}` : mcp.tool,
				facts: lineFacts(ctx),
			};
		}
		return {
			verb: humanise(name),
			category: "other",
			subject: firstArg,
			facts: lineFacts(ctx),
		};
	}

	return {
		verb: typeof spec.verb === "function" ? spec.verb(ctx) : spec.verb,
		category: spec.category,
		subject: spec.subject?.(ctx),
		lang: typeof spec.lang === "function" ? spec.lang(ctx) : spec.lang,
		facts: spec.facts?.(ctx) ?? [],
		body: spec.body?.(ctx),
		hidden: spec.hidden?.(ctx) ?? false,
		note: spec.note?.(ctx),
	};
}

/**
 * A summary depends on the row's name, args and result, all of which pi
 * replaces rather than mutates. Every draw asks for it twice — once for the
 * hidden filter, once for the row — so it is memoized on those identities.
 * The session's tool results run to megabytes, and counting their lines is the
 * expensive part.
 */
type SummaryCacheEntry = { key: readonly unknown[]; summary: Summary };
const SUMMARY_CACHE = new WeakMap<object, SummaryCacheEntry>();

export function summarize(row: ToolRow): Summary {
	const key = [row.toolName, row.args, row.result, row.isPartial === true] as const;
	const hit = SUMMARY_CACHE.get(row as object);
	if (hit && sameKey(hit.key, key)) return hit.summary;
	const summary = summarizeUncached(row);
	SUMMARY_CACHE.set(row as object, { key, summary });
	return summary;
}

export function resultText(row: ToolRow): string {
	const parts = row.result?.content;
	if (!Array.isArray(parts)) return "";
	return plainText(
		parts
			.filter((p) => p?.type === "text" && typeof p.text === "string")
			.map((p) => p.text as string)
			.join("\n"),
	);
}
