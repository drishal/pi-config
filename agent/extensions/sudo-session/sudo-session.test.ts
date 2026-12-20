import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { execSudoCommand } from "./operations.ts";

// Fake sudo validates non-interactive arguments and forwards the command.
// It does not elevate or read a password.
test("sudo command has closed stdin and no password", async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sudo-test-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const spy = path.join(dir, "argv");
	fs.writeFileSync(path.join(dir, "sudo"), `#!/usr/bin/env bash
printf '%s\\n' "$@" >${spy}
if [[ "$1" != "-n" || "$2" != "bash" || "$3" != "-lc" ]]; then exit 64; fi
cd /
shift 3
exec bash -c "$1"
`, { mode: 0o700 });
	const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
	let output = "";

	const result = await execSudoCommand("wc -c < /proc/self/fd/0", dir, {
		env,
		onData: (data: Buffer) => { output += data.toString(); },
	});
	assert.deepEqual(result, { exitCode: 0 });
	assert.equal(output.trim(), "0");
	assert.deepEqual(fs.readFileSync(spy, "utf8").trim().split("\n").slice(0, 3), ["-n", "bash", "-lc"]);
	assert.ok(!output.includes("FIXTURE-NOT-A-REAL-PASSWORD"));
});
