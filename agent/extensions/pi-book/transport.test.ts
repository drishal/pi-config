import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { DEFAULTS, Memory } from "./memory.ts";

test("capture refuses credential-shaped text before any provider call", async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-book-transport-test-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const m = new Memory({ ...DEFAULTS, dir, embed: { url: "", model: "" } }, { inPi: false, agentDir: dir });
	m.book.ensure();

	const requests: string[] = [];
	m.llm = async (_system, prompt) => {
		requests.push(prompt);
		return { text: '{"ops":[],"journal":[]}', model: "stub" };
	};
	m.search = async () => {
		throw new Error("credential-bearing capture must not reach embeddings");
	};
	const synthetic = "api_key=" + "x".repeat(24);
	await assert.rejects(m.capture(`User: handle this marker ${synthetic}`, "test-project", { session: { id: "s1", title: "debug" } }), /capture blocked/);
	assert.equal(requests.length, 0, "credential-bearing capture must not call the model");
});
