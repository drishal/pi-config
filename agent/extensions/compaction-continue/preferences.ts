import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface PreferenceSource {
	getSettings(): object;
	settingsPath?: string;
}

/** Read the persisted automatic-recovery preference. Off is the safe default. */
export function watchdogEnabled(pi: PreferenceSource): boolean {
	return (pi.getSettings() as { watchdog?: unknown }).watchdog === true;
}

/**
 * Set only /watchdog, preserving the complete private settings document.
 * The settings manager will see the value after a /reload or next session.
 * Preferences never include any other setting in the write.
 */
export function writeWatchdogPreference(ctx: { settingsPath?: string }, enabled: boolean): void {
	const path = ctx.settingsPath;
	if (!path) throw new Error("No settings file is available for /watchdog");
	const values = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown> : {};
	values.watchdog = enabled;
	const pending = `${path}.${process.pid}.tmp`;
	writeFileSync(pending, `${JSON.stringify(values, null, 2)}\n`);
	renameSync(pending, path);
}

export function defaultSettingsPath(): string {
	return join(process.env.PI_CODING_AGENT_DIR ?? join(process.env.HOME ?? "", ".pi", "agent"), "settings.json");
}
