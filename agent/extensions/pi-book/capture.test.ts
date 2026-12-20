/**
 * Capture's journal-only mode: an acknowledgement run ("go ahead") still did
 * work when it used tools, so its digest is rewritten — but never into notes.
 *
 *   node --test agent/extensions/pi-book/capture.test.ts
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { DEFAULTS, Memory } from "./memory.ts";

const PROJECT = "github-com-drishal-pi-config";

/** A Memory on a scratch book with vectors off, so nothing touches the network. */
function tempMemory(t: TestContext): Memory {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-book-test-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const m = new Memory({ ...DEFAULTS, dir, embed: { url: "", model: "" } }, { inPi: false, agentDir: dir });
	m.book.ensure();
	return m;
}

test("capture with notes:false rewrites the digest and writes no notes", async (t) => {
	const m = tempMemory(t);
	const prompts: string[] = [];
	m.llm = async (_system, prompt) => {
		prompts.push(prompt);
		return {
			text: JSON.stringify({
				ops: [{ op: "add", scope: "user", chapter: "preferences", section: "Workflow", text: "Likes tabs", quote: "tabs over spaces" }],
				journal: ["Done: shipped the ack-run fix"],
			}),
			model: "stub",
		};
	};

	const r = await m.capture("User: go ahead\nAssistant: done", PROJECT, { session: { id: "s1", title: "go ahead" }, notes: false });

	assert.equal(r.applied.length, 0);
	assert.deepEqual(r.journal, ["Done: shipped the ack-run fix"]);
	assert.match(prompts[0], /Do not write notes/);
	assert.equal(m.book.readText("user/preferences.md"), undefined);
	const journal = m.book.journal(PROJECT);
	assert.equal(journal.length, 1);
	assert.deepEqual(
		journal[0].bullets.map((b) => b.replace(/^- \d{4}-\d{2}-\d{2} · /, "")),
		["Done: shipped the ack-run fix"],
	);

	// The same reply with notes on does add the note.
	const full = await m.capture("User: I prefer tabs over spaces in this repo.", PROJECT, { session: { id: "s2", title: "preferences" } });
	assert.equal(full.applied.filter((a) => a.ok).length, 1);
	assert.equal(m.book.bullets([PROJECT]).filter((b) => b.rel === "user/preferences.md").length, 1);
});

test("facts survive crowded navigation and journals within the full character cap", async t => {
	const m = tempMemory(t);
	m.cfg.recall = { ...m.cfg.recall, maxChars: 720 };
	m.book.batch(() => {
		for (let i = 0; i < 16; i++)
			m.book.add("project", "chapter-" + i, "Other topic " + i, "A background fact " + i, { project: PROJECT });
		m.book.add("project", "deploy", "Deployment", "Use the cobalt runner", { project: PROJECT });
		m.book.setJournal(PROJECT, "abc", "2026-01-01", "Recent", ["Next: " + "x".repeat(220), "Done: shipped"]);
	});
	const r = await m.recall("cobalt", PROJECT);
	assert.match(r.text, /cobalt runner/);
	assert.ok(r.text.length <= 720 && r.text.endsWith("</memory>"));
	const followup = await m.recall("cobalt", PROJECT, { followup: true });
	assert.equal(followup.sessions, 0);
	assert.match(followup.text, /cobalt runner/);
	m.cfg.recall.maxChars = 10;
	assert.equal((await m.recall("cobalt", PROJECT)).text, "");
});

test("journal expiry requires valid promotion and an unchanged snapshot", async t => {
	const m = tempMemory(t);
	const save = (text: string) => m.book.setJournal(PROJECT, "abc", "2000-01-01", "old", [text]);
	save("Next: verify");
	for (const response of ["offline", "bad json", "{}", '{"ops":[{"op":"delete"}]}']) {
		m.llm = async () => {
			if (response === "offline") throw new Error(response);
			return { text: response, model: "stub" };
		};
		await assert.rejects(m.expire(PROJECT));
		assert.equal(m.book.journal(PROJECT).length, 1);
	}
	m.llm = async () => {
		save("Next: recheck");
		return { text: '{"ops":[]}', model: "stub" };
	};
	await assert.rejects(m.expire(PROJECT), /journal changed/);
	assert.equal(m.book.journal(PROJECT).length, 1);
	m.llm = async () => ({ text: '{"ops":[]}', model: "stub" });
	assert.equal((await m.expire(PROJECT)).expired, 1);
});

test("credential-shaped queries, titles, appendix bodies and note metadata stay private", async t => {
	const m = tempMemory(t);
	const secret = "Bearer " + "x".repeat(24);
	m.book.add("project", "foo", "Bar", "Example", { project: PROJECT });
	m.index.embedder.cfg.url = "http://127.0.0.1:1";
	assert.equal((await m.recall(secret, PROJECT)).text, "");
	assert.equal((await m.search(secret, PROJECT, 4)).error, "sensitive query skipped");
	await assert.rejects(m.index.embedder.embed([secret], "query"), /embedding blocked/);
	m.index.embedder.cfg.url = "";
	assert.equal(m.apply([{ op: "add", scope: "project", chapter: "foo", section: secret, text: "Safe" }], PROJECT)[0].ok, false);
	assert.ok(m.saveAppendix({ scope: "project", title: "Report", summary: "test", body: secret }, PROJECT).ok);
	assert.ok(!m.book.appendices([PROJECT])[0].body.includes(secret));
	m.llm = async () => ({ text: '{"journal":["Done: tests"]}', model: "stub" });
	await m.capture("User: check tests", PROJECT, { notes: false, session: { id: "abc", title: secret } });
	assert.ok(!m.book.journal(PROJECT)[0].heading.includes(secret));
});

test("default EmbeddingGemma fallback requires a clear lead without keyword matches", async t => {
	const m = tempMemory(t);
	m.cfg.embed.model = "embeddinggemma";
	m.book.add("project", "first", "A", "First answer", { project: PROJECT });
	m.book.add("project", "second", "B", "Second answer", { project: PROJECT });
	for (const [best, second, expected] of [[0.27, 0.12, 1], [0.27, 0.26, 0], [0.1, 0.01, 0]]) {
		m.index.search = async chunks => ({
			mode: "vector", hits: [best, second].map((cos, i) => ({ chunk: chunks[i], cos, score: 1 / (i + 1) })),
		});
		assert.equal((await m.recall("paraphrase", PROJECT)).noteCount, expected);
	}
});
