import { execFile } from "node:child_process";
import { basename } from "node:path";
import { CustomEditor, VERSION, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	HStack,
	backgroundAnsi,
	foregroundAnsi,
	isAppleTerminalSession,
	rgbColor,
	wrapTextWithAnsi,
	truncateToWidth,
	matchesKey,
	type TUI,
	type Component,
} from "@earendil-works/pi-tui";
import { plainText } from "./sanitize.ts";
import { summarize } from "./tools.ts";

const clean = (s: string) => plainText(s).replace(/\s+/g, " ");
const fit = (s: string, width: number) => truncateToWidth(s, Math.max(1, width), "…");

export function studio(pi: ExtensionAPI) {
	let mode = "default";
	let pinned = false;
	let tui: TUI | undefined;
	let unmount = () => {};
	let git: string[] = [];
	let generation = 0;
	const active = new Map<string, string>();
	const recent: string[] = [];
	let tasks: string[] = [];
	function updateTasks(data: unknown) {
		const list = (data as { tasks?: unknown })?.tasks;
		if (!Array.isArray(list)) return;
		tasks = list
			.filter((task) => typeof task?.subject === "string" && task.status !== "deleted")
			.map(
				(task) =>
					(task.status === "completed" ? "✓ " : task.status === "in_progress" ? "◐ " : "○ ") +
					clean(task.subject),
			);
	}
	function refresh(ctx: ExtensionContext) {
		const id = ++generation;
		execFile(
			"git",
			["--no-optional-locks", "status", "--short", "--branch", "-unormal"],
			{ cwd: ctx.cwd, timeout: 2500, maxBuffer: 512 * 1024 },
			(err, stdout) => {
				if (generation !== id) return;
				git = err ? [] : stdout.trimEnd().split("\n").map(clean);
				tui?.requestRender();
			},
		);
	}
	function panel(ctx: ExtensionContext, w: number) {
		const t = ctx.ui.theme;
		const label = (s: string) => t.bold(t.fg("accent", s));
		const dim = (s: string) => t.fg("muted", s);
		const pct = Math.min(100, Math.max(0, ctx.getContextUsage()?.percent ?? 0));
		const filled = Math.round(pct / 5);
		const rows = [
			"",
			label("π  " + clean(basename(ctx.cwd))),
			dim(git[0]?.replace(/^## /, "⎇ ") ?? "Workspace"),
			"",
			label("CONTEXT"),
			t.fg(pct >= 85 ? "warning" : "accent", "━".repeat(filled)) +
				dim("─".repeat(20 - filled) + "  " + Math.round(pct) + "%"),
			"",
			label("ACTIVITY  " + active.size),
			...[...active.values()].slice(-5).map((s) => t.fg("warning", "◐ ") + s),
			...recent.slice(0, 3).map(dim),
		];
		if (!active.size && !recent.length) rows.push(dim("Ready"));
		if (tasks.length) {
			rows.push(
				"",
				label("TASKS"),
				...tasks
					.filter((s) => !s.startsWith("✓"))
					.concat(tasks.filter((s) => s.startsWith("✓")))
					.slice(0, 5),
			);
			if (tasks.length > 5) rows.push(dim(`+ ${tasks.length - 5} more`));
		}
		if (git.length) {
			rows.push("", label("CHANGES  " + (git.length - 1)));
			if (git.length === 1) rows.push(dim("Clean working tree"));
			for (const file of git.slice(1, 10))
				rows.push(
					t.fg(file.startsWith("D") ? "error" : "success", file.split(" ")[0]!) +
						"  " +
						file.slice(file.indexOf(" ") + 1),
				);
			if (git.length > 10) rows.push(dim("+ " + (git.length - 10) + " more"));
		}
		rows.push("", dim("/agents    /todos"), dim("Alt+P  Commands"));
		return rows.map((s) => fit(dim("│  ") + s, w));
	}
	function mount(ui: TUI, ctx: ExtensionContext) {
		unmount();
		tui = ui;
		if (!pinned) return;
		// Pi 1.10 exposes the setter, but only fullscreen has a mounted layout.
		const host = ui as unknown as { layoutRoot?: Component; setLayoutRoot?(root: Component): void };
		const root = host.layoutRoot;
		if (!root || !host.setLayoutRoot) return;
		const side = { invalidate() {}, render: (w: number) => panel(ctx, w) };
		const split = new HStack([
			{ component: root, basis: 0, grow: 1 },
			{
				component: side,
				basis: 34,
				shrink: 0,
				visible: (v) => mode === "default" && v.width >= 150 && v.height >= 23,
			},
		]);
		host.setLayoutRoot(split);
		unmount = () => {
			if (host.layoutRoot === split) host.setLayoutRoot?.(root);
		};
	}
	function dashboard(ctx: ExtensionContext) {
		let expanded = false;
		const skills = pi.getCommands()
			.filter((c) => c.source === "skill")
			.map((c) => clean(c.name.replace(/^skill:/, "")));
		return {
			invalidate() {},
			setExpanded(value: boolean) { expanded = value; },
			render(width: number) {
				if (mode === "zen" || width < 1) return [];
				const t = ctx.ui.theme;
				const accent = (s: string) => t.bold(t.fg("accent", s));
				const muted = (s: string) => t.fg("muted", s);
				const gap = muted("  ·  ");
				const folder = clean(basename(ctx.cwd) || ctx.cwd);
				const branch = git[0]?.replace(/^## /, "").split("...")[0];
				const title = accent("Pi") + muted(" v" + VERSION) + gap + t.bold(folder);
				if (width < 38) return [fit(title, width)];
				const tools = pi.getActiveTools().map(clean);
				const changes = git.length > 1 ? t.fg("warning", (git.length - 1) + " changed") : muted("clean");
				const status = branch
					? t.fg("success", "⎇ " + branch) + gap + changes
					: muted(clean(ctx.cwd));
				// Match Pi's built-in two-line mark using the public TUI color API.
				const colorMode = t.getColorMode();
				const coral = foregroundAnsi(rgbColor(228, 138, 122), colorMode);
				const blue = rgbColor(79, 142, 179);
				const yellow = foregroundAnsi(rgbColor(234, 182, 93), colorMode);
				const reset = "\x1b[0m";
				const logo = isAppleTerminalSession() ? ["", "", ""] : [
					coral + backgroundAnsi(blue, colorMode) + "▀" + reset + coral + "▀█" + reset + "   ",
					foregroundAnsi(blue, colorMode) + "█▀" + reset + " " + yellow + "█" + reset + "  ",
					"      ",
				];
				const rows = [
					title,
					status,
					muted(tools.length + " tools") + gap + muted(skills.length + " skills") +
						(width >= 54 ? gap + accent("Ctrl+O") + muted(expanded ? " less" : " details") : ""),
				];
				const lines = rows.map((row, i) => "  " + logo[i] + row);
				if (expanded) {
					for (const [label, names] of [["Skills", skills], ["Tools", tools]] as const) {
						if (!names.length) continue;
						lines.push("", "  " + accent(label));
						for (const line of wrapTextWithAnsi(names.join("   "), width - 4))
							lines.push("  " + muted(line));
					}
				}
				return ["", ...lines.map((line) => fit(line, width)), ""];
			},
		};
	}
	function apply(ctx: ExtensionContext) {
		unmount();
		if (mode === "zen") {
			ctx.ui.setEditorComponent(undefined);
			return;
		}
		ctx.ui.setEditorComponent((ui, theme, keys) => {
			mount(ui, ctx);
			return new CustomEditor(ui, theme, keys, { paddingX: 2, embedWorkingStatus: true });
		});
	}
	function toggleSidebar(ctx: ExtensionContext) {
		pinned = !pinned;
		if (pinned) {
			mode = "default";
			refresh(ctx);
		}
		apply(ctx);
		if (pinned && (!tui || tui.terminal.columns < 150 || tui.terminal.rows < 23))
			ctx.ui.notify("Pinned sidebar needs a 150 × 23 fullscreen terminal. Alt+W opens Workspace.", "info");
	}
	async function workspace(ctx: ExtensionContext) {
		refresh(ctx);
		await ctx.ui.custom<void>(
			(_, theme, keys, done) => ({
				invalidate() {},
				render: (w) => [...panel(ctx, w), theme.fg("muted", "   Esc  Close")],
				handleInput: (data) => {
					if (matchesKey(data, "escape") || matchesKey(data, "enter")) done();
				},
			}),
			{ overlay: true, overlayOptions: { width: 46, maxHeight: "90%" } },
		);
	}
	async function changes(ctx: ExtensionContext) {
		await ctx.ui.custom<void>(
			(ui, t, _, done) => {
				let lines = ["Loading working tree…"],
					top = 0;
				const child = execFile(
					"git",
					["diff", "--no-ext-diff", "--no-textconv", "--no-color", "HEAD", "--"],
					{ cwd: ctx.cwd, timeout: 4000, maxBuffer: 2 * 1024 * 1024 },
					(err, out) => {
						lines = err
							? [clean(err.message)]
							: out
								? plainText(out).replace(/\t/g, "    ").split("\n")
								: ["No tracked changes"];
						ui.requestRender();
					},
				);
				return {
					invalidate() {},
					dispose() {
						if (child.exitCode === null) child.kill();
					},
					render(w) {
						const rows = lines.slice(top, top + Math.max(1, Math.floor(ui.terminal.rows * 0.75) - 2));
						return [
							t.bold(
								t.fg("accent", `  Changes · HEAD     ${top + 1}/${lines.length}    ↑↓ scroll   Esc close`),
							),
							...rows.map((line) =>
								t.fg(
									line.startsWith("+")
										? "toolDiffAdded"
										: line.startsWith("-")
											? "toolDiffRemoved"
											: line.startsWith("@@")
												? "accent"
												: "text",
									line,
								),
							),
						].map((s) => fit(s, w));
					},
					handleInput(data) {
						if (matchesKey(data, "escape") || data === "q") return done();
						const step = matchesKey(data, "down")
							? 1
							: matchesKey(data, "up")
								? -1
								: matchesKey(data, "pageDown")
									? 10
									: matchesKey(data, "pageUp")
										? -10
										: 0;
						top = Math.max(0, Math.min(lines.length - 1, top + step));
						ui.requestRender();
					},
				};
			},
			{ overlay: true, overlayOptions: { width: "90%", maxHeight: "85%" } },
		);
	}
	async function palette(ctx: ExtensionContext) {
		const options = [
			"Workspace",
			"Toggle sidebar",
			"Changes",
			"Default",
			"Zen",
			...new Set(["/agents", "/todos", "/model", ...pi.getCommands().map((c) => "/" + c.name)]),
		];
		const item = await ctx.ui.custom<string | undefined>(
			(ui, t, _, done) => {
				let query = "",
					index = 0;
				const list = () =>
					options.filter((name) => {
						let pos = 0;
						for (const ch of name.toLowerCase()) if (ch === query[pos]) pos++;
						return pos === query.length;
					});
				return {
					invalidate() {},
					render(w) {
						const items = list(),
							start = Math.max(0, index - 6);
						return [
							t.bold(t.fg("accent", "  π  Commands   › " + query + "▏")),
							"",
							...items
								.slice(start, start + 8)
								.map((name, i) => (i + start === index ? t.fg("accent", "  › " + name) : "    " + name)),
							t.fg("muted", items.length ? "  ↑↓ select    Enter choose    Esc close" : "  No matches"),
						].map((s) => fit(s, w));
					},
					handleInput(data) {
						if (matchesKey(data, "escape")) return done(undefined);
						if (matchesKey(data, "enter")) return done(list()[index]);
						if (matchesKey(data, "up")) index = Math.max(0, index - 1);
						else if (matchesKey(data, "down")) index = Math.max(0, Math.min(list().length - 1, index + 1));
						else if (matchesKey(data, "backspace")) {
							query = query.slice(0, -1);
							index = 0;
						} else if (/^[ -~]$/.test(data)) {
							query += data.toLowerCase();
							index = 0;
						}
						ui.requestRender();
					},
				};
			},
			{ overlay: true, overlayOptions: { width: 62, maxHeight: "85%" } },
		);
		if (!item) return;
		if (item === "Toggle sidebar") return toggleSidebar(ctx);
		if (item === "Changes") return changes(ctx);
		if (item === "Workspace") return workspace(ctx);
		if (item.startsWith("/")) {
			if (ctx.ui.getEditorText()) return ctx.ui.notify("Clear the draft before inserting a command", "info");
			ctx.ui.setEditorText(item + " ");
		} else {
			mode = item.toLowerCase();
			apply(ctx);
		}
	}
	pi.registerShortcut("alt+p", { description: "Command palette", handler: palette });
	pi.registerShortcut("alt+w", { description: "Workspace", handler: workspace });
	pi.registerCommand("appearance", {
		description: "Command palette, sidebar, workspace, changes or zen",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) return;
			if (args === "sidebar") return toggleSidebar(ctx);
			if (args === "changes") return changes(ctx);
			if (args === "workspace") return workspace(ctx);
			if (args === "zen" || args === "default") {
				mode = args;
				apply(ctx);
				return;
			}
			await palette(ctx);
		},
	});
	pi.on("session_start", (_, ctx) => {
		if (!ctx.hasUI) return;
		pinned = false;
		git = [];
		active.clear();
		recent.length = 0;
		tasks = [];
		ctx.ui.setHeader(() => dashboard(ctx));
		refresh(ctx);
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === "rpiv-todo-state") updateTasks(entry.data);
			if (
				entry.type === "message" &&
				entry.message.role === "toolResult" &&
				entry.message.toolName === "todo"
			)
				updateTasks(entry.message.details);
		}
		apply(ctx);
	});
	pi.on("tool_execution_start", (e) => {
		if (!tui) return;
		const s = summarize({ toolName: e.toolName, args: e.args });
		active.set(
			e.toolCallId,
			clean(
				e.toolName === "Agent"
					? "Agent · " + (e.args.agent ?? e.args.description ?? "worker")
					: s.verb + " " + (s.subject ?? ""),
			),
		);
		tui?.requestRender();
	});
	pi.on("tool_execution_update", (e) => {
		if (e.toolName !== "codemode") return;
		const s = summarize({ toolName: e.toolName, args: e.args, result: e.partialResult, isPartial: true });
		active.set(e.toolCallId, clean(s.verb + " · " + (s.subject ?? "")));
		tui?.requestRender();
	});
	pi.on("tool_execution_end", (e) => {
		if (e.toolName === "todo") updateTasks(e.result?.details);
		const name = active.get(e.toolCallId);
		if (name) {
			recent.unshift((e.isError ? "✗ " : "✓ ") + name);
			recent.length = Math.min(3, recent.length);
		}
		active.delete(e.toolCallId);
		tui?.requestRender();
	});
	pi.on("agent_end", (_, ctx) => {
		if (pinned && ctx.hasUI) refresh(ctx);
	});
	pi.on("session_shutdown", () => {
		generation++;
		unmount();
		tui = undefined;
	});
}
