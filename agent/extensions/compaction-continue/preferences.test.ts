import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { watchdogEnabled, writeWatchdogPreference } from "./preferences.ts";

test("watchdog is opt-in and only its preference changes", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-watchdog-preferences-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "settings.json");
	const ctx = { settingsPath: path, getSettings: () => ({}) };
	assert.equal(watchdogEnabled(ctx), false);
	writeWatchdogPreference(ctx, true);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { watchdog: true });
	assert.equal(watchdogEnabled({ getSettings: () => JSON.parse(readFileSync(path, "utf8")) }), true);
	writeWatchdogPreference(ctx, false);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { watchdog: false });
	assert.equal(watchdogEnabled({ getSettings: () => JSON.parse(readFileSync(path, "utf8")) }), false);
});
