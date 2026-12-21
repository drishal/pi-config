/**
 * row — one tool call, drawn.
 *
 * A finished call is the call plus its outcome; a group of calls fired
 * together hangs off the tree connectors in turn.ts; Ctrl+O opens one call as
 * an omp-style frame. Nothing here decides *whether* a row is shown — that is
 * the turn's job.
 */

import { ToolExecutionComponent, highlightCode } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
	type Patchable,
	type RenderFn,
	type ThemeLike,
	type ToolRow,
	factText,
	failText,
	fit,
	glyph,
	isHovered,
	liveText,
	noteText,
	oneLine,
	paint as paintRole,
	role,
	sameKey,
	state,
	str,
	subjectText,
	sudoActive,
	verbText,
} from "./style.ts";
import { summarize } from "./tools.ts";
import {
	DURATION_AFTER_MS,
	RUN_ENDS,
	RUN_STARTS,
	TIMER_AFTER_MS,
	blinkOn,
	durationLabel,
	elapsedLabel,
	tookMs,
	watch,
} from "./clock.ts";

/** Max continuation lines a running command's detail may wrap onto. */
export const WRAP_LINES = 3;

/** Lines a row puts above its call line (the `# remark`), per row. */
export const LEAD_LINES = new WeakMap<ToolRow, number>();
/** Rows the turn renderer is currently drawing as a tree child. */
export const GROUPED = new WeakSet<object>();

/**
 * Highlighted subjects, per row. A subject never changes once the call is
 * issued, but rows render on every frame — without this, every frame would
 * re-run highlight.js on every visible row. Entries are short strings; the
 * cap is only against width changes piling up (one key per width).
 */
const HL_CACHE = new WeakMap<ToolRow, Map<string, string>>();

/**
 * A budgeted subject line, syntax-highlighted when the registry says the
 * subject is code. `text` must already fit its budget: highlighting adds no
 * visible width but does add colour codes, so truncating *after* would risk
 * cutting one open. Without a language this is today's plain subject.
 */
export function codeSubject(row: ToolRow, text: string, theme: ThemeLike, lang: string | undefined): string {
	if (!lang) return subjectText(theme, text);
	let cached = HL_CACHE.get(row);
	if (!cached) {
		cached = new Map();
		HL_CACHE.set(row, cached);
	}
	const key = `${lang}│${text}`;
	const hit = cached.get(key);
	if (hit !== undefined) return hit;
	let line: string;
	try {
		line = highlightCode(text, lang)[0] ?? subjectText(theme, text);
	} catch {
		line = subjectText(theme, text);
	}
	if (cached.size > 8) cached.clear();
	cached.set(key, line);
	return line;
}


/**
 * Word-wrap to `width`, hard-splitting any single token longer than a line
 * (paths and one-liner pipelines routinely are). Stops after `max` lines and
 * marks the cut, so a giant command cannot push the transcript off-screen.
 */
function wrapTo(text: string, width: number, max: number): string[] {
	const flat = text.replace(/\s+/g, " ").trim();
	if (width < 4) return [flat.slice(0, Math.max(1, width))];
	const out: string[] = [];
	let rest = flat;
	while (rest.length > 0 && out.length < max) {
		if (rest.length <= width) {
			out.push(rest);
			rest = "";
			break;
		}
		// Break at the last space that fits; fall back to a hard cut.
		let cut = rest.lastIndexOf(" ", width);
		if (cut <= 0) cut = width;
		out.push(rest.slice(0, cut));
		rest = rest.slice(cut).trimStart();
	}
	if (rest.length > 0 && out.length > 0) {
		const last = out[out.length - 1];
		out[out.length - 1] = `${last.slice(0, Math.max(0, width - 1))}${glyph.cut}`;
	}
	return out;
}

export type RowOpts = {
	/** When the call started running, for the elapsed timer. */
	start?: number;
	/** How long the call took, when both ends were seen. */
	took?: number;
	/** Draw as a tree child: facts stay on the call line. */
	tree?: boolean;
	/** Column facts should end at, when there is room. */
	align?: number;
};

/**
 * Render one tool row.
 *
 * Claude Code shows a finished call as the call plus its outcome on an
 * indented `└` continuation:
 *
 *   ● Read ~/.pi/agent/AGENTS.md:1-12
 *     └ 12
 *
 * A *running* call instead puts the whole command on `└ $`, wrapped rather
 * than truncated, so you can actually read what is executing:
 *
 *   ● Bash · running… · 4s
 *     └ $ cd ~/.pi && cat .gitignore && echo "═══ SIZES ═══"
 *       && find . -type f -newer agent/settings.json | head -5 …
 *
 * Inside the turn tree a finished call keeps its outcome on the call line
 * instead — the tree connectors already give the rows their structure, and a
 * `└` outcome would collide with the tree's own `└`.
 */
function rowLinesUncached(row: ToolRow, theme: ThemeLike, width: number, opts: RowOpts = {}): string[] {
	const { start, took, tree, align } = opts;
	const summary = summarize(row);
	const { subject, body: extra, hidden, note, lang } = summary;
	// Summaries are memoized, so their facts array is shared: copy it before
	// appending the measured duration, or a redraw would stack another one.
	const facts = [...summary.facts];
	if (hidden) return [];

	const live = (text: string) => liveText(theme, text);
	// Elapsed time on a call that has been running for a while.
	const timerText =
		row.isPartial && start !== undefined && Date.now() - start >= TIMER_AFTER_MS
			? elapsedLabel(start)
			: "";
	// How long a finished call took, unless the tool already reported it.
	if (took !== undefined && took >= DURATION_AFTER_MS && !facts.some((f) => /^\d[\dm.]*s$/.test(f))) {
		facts.push(durationLabel(took));
	}

	const sep = factText(theme, " · ");
	const join = " ";
	const running = row.isPartial === true;

	// The model's remark reads first, like a comment above a shell command.
	// It sits in the bullet column (see the turn renderer), so it heads the
	// call below it instead of trailing the previous row's result.
	const remark = note ? noteText(theme, `# ${oneLine(note, Math.max(8, width))}`) : "";
	const noteLine = remark ? [fit(theme.italic ? theme.italic(remark) : remark, width)] : [];
	LEAD_LINES.set(row, noteLine.length);

	const verb = verbText(theme, summary.verb);

	// Running: the command moves to its own wrapped `└ $` block, so the
	// header carries only the verb and the status. Inside a tree the row is
	// already hanging off a connector, so the command stays on the call line.
	if (running && subject && !tree && !extra?.length) {
		const status = live("running…") + (timerText ? `${sep}${factText(theme, timerText)}` : "");
		const header = fit(`${verb}${sep}${status}`, width);
		const lead = factText(theme, "└ ");
		const lines = wrapTo(subject, Math.max(8, width - 2), WRAP_LINES);
		return [
			...noteLine,
			header,
			...lines.map((l, i) => fit((i === 0 ? lead : "  ") + codeSubject(row, l, theme, lang), width)),
		];
	}

	// Whatever still lands on the call line has to be budgeted for before the
	// subject is truncated, or the ellipsis eats the status instead of the path.
	const factsWidth = facts.reduce((n, f) => n + visibleWidth(sep) + visibleWidth(f), 0);
	const reserve = running
		? visibleWidth(sep) + visibleWidth("running…") + (timerText ? visibleWidth(sep) + visibleWidth(timerText) : 0)
		: tree
			// Reserve the facts' real width, so a line that could align does not
			// truncate its subject to make room the alignment would have used.
			? factsWidth + 2
			: 0;

	let head = verb;
	if (subject) {
		const used = visibleWidth(head) + visibleWidth(join);
		const budgeted = oneLine(subject, Math.max(8, width - used - reserve));
		head += `${join}${codeSubject(row, budgeted, theme, lang)}`;
	}


	// Failures are red and diffstats use their diff colours; a line count stays quiet.
	const paint = (fact: string) => {
		if (/^(failed|exit [1-9])/.test(fact)) return failText(theme, fact);
		if (/^\+\d+$/.test(fact)) return paintRole(theme, "diffAdded", fact);
		if (/^-\d+$/.test(fact)) return paintRole(theme, "diffRemoved", fact);
		return factText(theme, fact);
	};
	if (running) {
		let line = `${head}${sep}${live("running…")}`;
		if (timerText) line += `${sep}${factText(theme, timerText)}`;
		noteLine.push(fit(line, width));
	} else if (tree) {
		// Facts close the call line. Right-align them when the row is wide
		// enough that the gap reads as a column; otherwise keep them adjacent.
		const factsText = facts.map(paint).join(sep);
		const left = visibleWidth(head);
		const right = visibleWidth(factsText);
		const end = align ?? width;
		if (facts.length === 0) {
			noteLine.push(fit(head, width));
		} else if (left + 2 + right <= end) {
			noteLine.push(fit(head + " ".repeat(end - right - left) + factsText, width));
		} else {
			noteLine.push(fit(`${head}${sep}${factsText}`, width));
		}
	} else {
		noteLine.push(fit(head, width));
		if (facts.length > 0) noteLine.push(fit(factText(theme, "└ ") + facts.map(paint).join(sep), width));
	}
	// Diff rows sit under the stat line, indented past the `└ ` and coloured
	// by their marker so an edit reads as a diff rather than a paragraph.
	for (const line of extra ?? []) {
		// A script's failed inner call (tools.ts codemode) reads as a failure, not a diff line.
		if (line.startsWith("◐")) {
			noteLine.push(fit("  " + live(line), width));
			continue;
		}
		if (line.startsWith("✗")) {
			noteLine.push(fit(`  ${failText(theme, line)}`, width));
			continue;
		}
		const slot = line.startsWith("+") ? "diffAdded" : line.startsWith("-") ? "diffRemoved" : "diffContext";
		noteLine.push(fit(`  ${paintRole(theme, slot, line)}`, width));
	}
	return noteLine;
}

/* ── memo ──────────────────────────────────────────────────────────────── */

/**
 * Rendered rows are memoized. pi repaints the whole transcript for every
 * frame, and a large session holds hundreds of finished calls whose row costs
 * a summary plus several width scans to draw; recomputing them on every
 * keystroke and streaming token is what made the transcript lag. A running row
 * is never cached — its timer changes every tick.
 */
type RowCacheEntry = { key: readonly unknown[]; lines: string[] };
const ROW_CACHE = new WeakMap<object, RowCacheEntry>();

export function rowLines(row: ToolRow, theme: ThemeLike, width: number, opts: RowOpts = {}): string[] {
	if (row.isPartial) return rowLinesUncached(row, theme, width, opts);
	const key = [
		theme,
		width,
		opts.tree === true,
		opts.align,
		opts.took,
		row.expanded === true,
		row.toolName,
		row.args,
		row.result,
	] as const;
	const hit = ROW_CACHE.get(row as object);
	if (hit && sameKey(hit.key, key)) return hit.lines;
	const lines = rowLinesUncached(row, theme, width, opts);
	ROW_CACHE.set(row as object, { key, lines });
	return lines;
}

/* ── images ────────────────────────────────────────────────────────────── */

const IMAGE_CACHE = new WeakMap<object, { key: readonly unknown[]; lines: string[] }>();

/**
 * The images a call's result carries, laid out at `width`.
 *
 * pi keeps them as Image children of the tool component and draws them only
 * in its own expanded view. The compact row shows the same components under
 * the call line, so reading a screenshot leaves a screenshot in the
 * transcript, not just a path. Rendered lines are cached — encoding an image
 * is not something to redo on every repaint.
 */
export function rowImages(row: ToolRow, width: number): string[] {
	const c = row as unknown as ToolInternals;
	const images = c.imageComponents ?? [];
	if (images.length === 0) return [];
	const cacheable = !row.isPartial;
	const key = [width, row.result] as const;
	if (cacheable) {
		const hit = IMAGE_CACHE.get(row as object);
		if (hit && sameKey(hit.key, key)) return hit.lines;
	}
	const lines: string[] = [];
	images.forEach((img, i) => {
		const spacer = c.imageSpacers?.[i];
		if (spacer) lines.push(...spacer.render(width));
		lines.push(...img.render(width));
	});
	if (cacheable) IMAGE_CACHE.set(row as object, { key, lines });
	return lines;
}

/* ── the bullet ────────────────────────────────────────────────────────── */

/**
 * A call's bullet: dim when done, red on failure, live while running. Success
 * is the default and needs no colour of its own.
 */
export function bullet(row: ToolRow, theme: ThemeLike): string {
	if (row.isPartial) {
		// Running: alternate filled and hollow, in phase with the thinking
		// marker, so a waiting call is visibly alive.
		return blinkOn()
			? paintRole(theme, "live", glyph.bullet)
			: paintRole(theme, "mark", glyph.bulletOpen);
	}
	if (row.result?.isError) return paintRole(theme, "fail", glyph.bullet);
	return paintRole(theme, isHovered(row as object) ? "verb" : "mark", glyph.bullet);
}

/* ── expanded rows: framed, omp-style ──────────────────────────────────── */

export type Renderable = { render(width: number): string[] };
/** The parts of pi's ToolExecutionComponent the frame is built from. */
export type ToolInternals = {
	contentBox?: { children?: Renderable[] };
	imageComponents?: Renderable[];
	imageSpacers?: Renderable[];
	hasRendererDefinition?(): boolean;
	getRenderShell?(): string;
	formatToolExecution?(): string;
};

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
/** Zero-width characters some models emit as a placeholder text block. */
const ZERO_WIDTH_RE = /[\u200B-\u200D\u2060\uFEFF]/g;
export const isBlank = (line: string) =>
	line.replace(ANSI_RE, "").replace(ZERO_WIDTH_RE, "").trim() === "";

/** Drop the blank padding lines renderers put above and below their text. */
export function trimBlank(lines: string[]): string[] {
	let a = 0;
	let b = lines.length;
	while (a < b && isBlank(lines[a])) a++;
	while (b > a && isBlank(lines[b - 1])) b--;
	return lines.slice(a, b);
}

/**
 * Make each highlighted line carry its own colour.
 *
 * highlightCode colours a token once and splits into lines afterwards, so a
 * token spanning lines — a quoted `node -e '…'` script, a heredoc — opens its
 * colour on the first line and closes it on the last, leaving the lines in
 * between uncoloured once each is drawn on its own. Re-open the colour at the
 * start of each continued line and close it at the end, so every framed line
 * is self-contained (and the border after it keeps its own colour).
 */
export function carryColour(lines: string[]): string[] {
	let open = "";
	return lines.map((line) => {
		const full = open + line;
		open = "";
		for (const m of full.matchAll(/\x1b\[([0-9;]*)m/g)) {
			const code = m[1];
			if (code === "" || code === "0" || code === "39") open = "";
			else if (/^(38;|3[0-7]$|9[0-7]$)/.test(code)) open = m[0];
		}
		return open ? `${full}\x1b[39m` : full;
	});
}

/**
 * A bash command for the expanded frame: `$ ` then the command syntax-
 * highlighted as bash with pi's own highlighter (the theme's syntax* colours,
 * the same as Markdown code blocks). Continuation lines — heredoc bodies,
 * `\`-continued lines, wrapped long lines — indent under the command.
 * pi's bash renderCall draws the whole command in one colour.
 */
export function highlightedCommand(cmd: string, theme: ThemeLike, width: number): string[] {
	let lines: string[];
	try {
		lines = carryColour(highlightCode(cmd, "bash"));
	} catch {
		lines = cmd.split("\n");
	}
	const room = Math.max(8, width - 2);
	const out: string[] = [];
	const marker = sudoActive() ? "# " : "$ ";
	lines.forEach((line, i) => {
		wrapTextWithAnsi(line, room).forEach((part, j) => {
			out.push((i === 0 && j === 0 ? factText(theme, marker) : "  ") + part);
		});
	});
	return out;
}

/**
 * Ctrl+O view of one tool call, framed the way omp draws it:
 *
 *   ╭──────────────────────────────────────────────╮
 *   │ $ strings -n 4 ~/.local/bin/omp | sed -n '…' │
 *   ├─── Output ───────────────────────────────────┤
 *   │   type: "input_text",                        │
 *   ╰─── 40 ─────────────────────────────────╯
 *
 * Border colours follow omp's output-block states: dim when done, accent
 * while running, error on failure.
 *
 * pi's own expanded view puts the same content in a tinted box padded by a
 * blank line on every side, and the row bullet landed on that blank line,
 * alone. Here the call and result come straight from the children of pi's
 * content box — the tool's own renderCall/renderResult output, so diffs and
 * syntax colours survive — minus the tint. Images are drawn after the frame
 * rather than inside it, so terminal graphics are not clipped by borders.
 *
 * Returns undefined when the tool draws its own framing (render shell
 * "self"), leaving that one to pi.
 */
export function framedLines(comp: unknown, row: ToolRow, theme: ThemeLike, width: number): string[] | undefined {
	const c = comp as ToolInternals;
	const inner = width - 4; // "│ " + text + " │"
	if (inner < 12) return undefined;

	let call: string[];
	let output: string[];
	if (c.hasRendererDefinition?.()) {
		if (c.getRenderShell?.() === "self") return undefined;
		const kids = c.contentBox?.children ?? [];
		if (kids.length === 0) return undefined;
		const [first, ...rest] = kids;
		const cmd = row.toolName === "bash" ? (str(row.args?.command) ?? str(row.args?.cmd)) : undefined;
		call = cmd ? highlightedCommand(cmd, theme, inner) : trimBlank(first.render(inner));
		output = trimBlank(rest.flatMap((k) => k.render(inner)));
	} else {
		// No renderer at all: pi formats the whole call as one text block.
		const text = c.formatToolExecution?.();
		if (!text) return undefined;
		call = [];
		output = trimBlank(text.split("\n"));
	}

	const borderSlot = row.isPartial ? "live" : row.result?.isError ? "fail" : "rule";
	const g = (s: string) => paintRole(theme, borderSlot, s);
	const boxed = (line: string) => {
		const t = visibleWidth(line) > inner ? truncateToWidth(line, inner) : line;
		return `${g(glyph.bar)} ${t}${" ".repeat(Math.max(0, inner - visibleWidth(t)))} ${g(glyph.bar)}`;
	};
	/** A border with a label set into it after a 3-dash cap, as omp draws it:
	 *  `├─── Output ───┤`. Fill = width - (corner + cap) - label - corner. */
	const labelled = (left: string, label: string, right: string, slot: keyof typeof role) => {
		const l = truncateToWidth(` ${label} `, Math.max(0, width - 5));
		return g(`${left}───`) + paintRole(theme, slot, l) + g("─".repeat(Math.max(0, width - 5 - visibleWidth(l)))) + g(right);
	};

	const out = ["", g(`╭${"─".repeat(width - 2)}╮`)];
	out.push(...call.map(boxed));
	if (output.length > 0) {
		if (call.length > 0) out.push(labelled("├", "Output", "┤", "frame"));
		out.push(...output.map(boxed));
	}
	const { facts } = summarize(row);
	const start = comp && typeof comp === "object" ? RUN_STARTS.get(comp as object) : undefined;
	const status = row.isPartial
		? start !== undefined && Date.now() - start >= TIMER_AFTER_MS
			? ["running…", elapsedLabel(start)]
			: ["running…"]
		: facts;
	if (status.length === 0) {
		out.push(g(`╰${"─".repeat(width - 2)}╯`));
	} else {
		// Bottom border keeps per-fact colours, so the diffstat reads green/red here too.
		const paintStatus = (fact: string) => {
			if (/^(failed|exit [1-9])/.test(fact)) return paintRole(theme, "fail", fact);
			if (/^\+\d+$/.test(fact)) return paintRole(theme, "diffAdded", fact);
			if (/^-\d+$/.test(fact)) return paintRole(theme, "diffRemoved", fact);
			return paintRole(theme, borderSlot === "rule" ? "fact" : "fail", fact);
		};
		const painted = ` ${status.map(paintStatus).join(factText(theme, " · "))} `;
		const l = truncateToWidth(painted, Math.max(0, width - 5));
		out.push(g("╰───") + l + g("─".repeat(Math.max(0, width - 5 - visibleWidth(l)))) + g("╯"));
	}

	// Images keep pi's own layout, below the frame.
	out.push(...rowImages(row, width));
	return out;
}

/* ── patch: compact tool rows ──────────────────────────────────────────── */

export const ROW_PATCH = Symbol.for("dr.pi.neatRender.row.v1");
/** The invalidate wrapper, which clears the memo when pi repaints from scratch. */
export const ROW_INVALIDATE_PATCH = Symbol.for("dr.pi.neatRender.row.invalidate.v1");

export function trackRow(row: ToolRow) {
	// Stamp the call while it is in flight; the clock keeps it repainting.
	let start: number | undefined;
	if (row.isPartial) {
		start = RUN_STARTS.get(row) ?? Date.now();
		RUN_STARTS.set(row, start);
		// Keep the row repainting while it runs; the clock drops it once it stops.
		watch(row as object);
	} else if (RUN_STARTS.has(row) && !RUN_ENDS.has(row)) {
		// First finished render of a call we saw running: its end time.
		RUN_ENDS.set(row, Date.now());
	}
	return start;
}

export function installRows(): Patchable | undefined {
	const proto = ToolExecutionComponent?.prototype as unknown as Patchable | undefined;
	if (!proto || typeof proto.render !== "function" || proto[ROW_PATCH]) return undefined;
	const original = proto.render;
	const originalInvalidate = proto.invalidate;

	proto.render = function (width: number): string[] {
		const theme = state.theme;
		const row = this as unknown as ToolRow;
		// pi's screen is the only handle that can ask for a frame when a timer,
		// a click or the clock ticks; it lives on the component.
		const ui = (this as unknown as { ui?: { requestRender?(): void } }).ui;
		if (ui && state.renderer !== ui) state.renderer = ui;
		if (!theme) return original.call(this, width);
		if (row.expanded) {
			try {
				const framed = framedLines(this, row, theme, width);
				if (framed) return framed;
			} catch {
				// fall through to pi's own expanded view
			}
			return original.call(this, width);
		}
		const start = trackRow(row);
		try {
			return rowLines(row, theme, width, {
				start,
				took: tookMs(this as object),
				tree: GROUPED.has(row as object),
				align: width,
			});
		} catch {
			return original.call(this, width);
		}
	} as RenderFn;
	// A full repaint (theme switch, grammar load) clears every component's own
	// cache; the memo has to drop with them or old colours would stick.
	if (typeof originalInvalidate === "function") {
		proto.invalidate = function (): void {
			ROW_CACHE.delete(this as object);
			IMAGE_CACHE.delete(this as object);
			HL_CACHE.delete(this as unknown as ToolRow);
			originalInvalidate.call(this);
		};
		proto[ROW_INVALIDATE_PATCH] = originalInvalidate;
	}

	proto[ROW_PATCH] = original;
	return proto;
}

export function uninstallRows(proto: Patchable | undefined): void {
	if (!proto) return;
	const original = proto[ROW_PATCH];
	if (typeof original === "function") proto.render = original as RenderFn;
	delete proto[ROW_PATCH];
	const originalInvalidate = proto[ROW_INVALIDATE_PATCH];
	if (typeof originalInvalidate === "function") proto.invalidate = originalInvalidate as () => void;
	delete proto[ROW_INVALIDATE_PATCH];
}
