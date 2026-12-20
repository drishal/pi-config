import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
const version = fs.readFileSync(path.join(os.homedir(), ".pi/agent/install/current-version"), "utf8").trim();
const root = path.join(os.homedir(), ".pi/agent/install/releases", version, "node_modules");
const { createJiti } = await import(path.join(root, "@earendil-works/pi-coding-agent/dist/core/extensions/jiti-loader.js"));
const aliases = {
	"@earendil-works/pi-coding-agent": path.join(root, "@earendil-works/pi-coding-agent/dist/index.js"),
	typebox: path.join(root, "typebox/build/index.mjs"),
	"typebox/compile": path.join(root, "typebox/build/compile/index.mjs"),
	"typebox/value": path.join(root, "typebox/build/value/index.mjs"),
};
const load = createJiti(import.meta.url, { alias: aliases }).import(path.join(root, "@earendil-works/pi-coding-agent/dist/core/tools/bash.js"));
const { createBashToolDefinition } = load;
async function loadModule(file) {
	return createJiti(import.meta.url, { alias: aliases }).import(file, { default: true });
}
const sudoSession = await loadModule(path.join(os.homedir(), ".pi/agent/extensions/sudo-session.ts"));
assert.equal(typeof sudoSession, "function");

function harness() {
	const tools = new Map();
	const calls = [];
	const events = new Map();
	const pi = {
		on(name, fn) { events.set(name, fn); },
		exec(name, args) { calls.push([name, args]); return Promise.resolve({ code: 0, stdout: "", stderr: "" }); },
		registerTool(tool) { tools.set(tool.name, tool); },
		registerCommand(name, spec) { calls.push([name, spec]); },
	};
	sudoSession(pi);
	return { tools, calls, events };
}

test("cached sudo credentials still consume a one-shot grant", async () => {
	const { tools, calls } = harness();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wrapper-test-"));
	const commands = path.join(dir, "commands");
	fs.writeFileSync(path.join(dir, "sudo"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >>${commands}
exec bash -c "$4"
`, { mode: 0o700 });
	process.env.PATH = `${dir}:${process.env.PATH}`;
	const ctx = {
		cwd: "/tmp",
		sessionManager: { getSessionId: () => "test", getSessionFile: () => "/tmp/pi-wrapper-test-session.jsonl" },
		hasUI: true,
		ui: {
			select: async () => "Run one command as root (this turn only)",
			setStatus() {},
			notify() {},
		},
	};
	const grant = await tools.get("request_sudo").execute("g", { reason: "test cached" }, undefined, undefined, ctx);
	assert.equal(grant.details.oneShot, true);
	assert.notEqual(grant.isError, true);
	const bash = tools.get("bash");
	const output = await bash.execute("c", { command: "pwd" }, undefined, undefined, ctx);
	assert.equal(output.structuredContent.exit_code, 0, JSON.stringify(output));
	assert.equal(fs.readFileSync(commands, "utf8").split("\n").filter(Boolean).length, 1);
	assert.ok(fs.readFileSync(commands, "utf8").startsWith("-n bash -lc cd '/tmp'"));
	await bash.execute("c2", { command: "pwd" }, undefined, undefined, ctx);
	assert.equal(fs.readFileSync(commands, "utf8").split("\n").filter(Boolean).length, 1, "second call must not inherit one-shot privilege");
	fs.rmSync(dir, { recursive: true, force: true });
});

for (const end of ["agent_end", "session_shutdown", "revoke_sudo"]) {
	test(`unused one-shot expires on ${end}`, async () => {
		const { tools, calls, events } = harness();
		const ctx = { hasUI: true, ui: { select: async (_label, choices) => choices[0], notify() {}, setStatus() {} } };
		const grant = await tools.get("request_sudo").execute("grant", { reason: "test" }, undefined, undefined, ctx);
		assert.equal(grant.details.oneShot, true);
		if (end === "revoke_sudo") {
			const result = await tools.get(end).execute("off", {}, undefined, undefined, ctx);
			assert.equal(result.details.revoked, true);
		} else await events.get(end)?.({}, ctx);
		await events.get("session_shutdown")({}, ctx);
		assert.equal(calls.filter(([name,args]) => name === "sudo" && args[0] === "-k").length, 1);
	});
}
