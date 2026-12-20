import { spawn } from "node:child_process";

export interface SudoExecOptions {
	onData: (data: Buffer) => void;
	signal?: AbortSignal;
	timeout?: number;
	env?: NodeJS.ProcessEnv;
}

export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/** Run a command using the timestamp established by the user's sudo grant. */
export function execSudoCommand(
	command: string,
	cwd: string,
	options: SudoExecOptions,
): Promise<{ exitCode: number | null }> {
	return new Promise((resolve, reject) => {
		const child = spawn("sudo", ["-n", "bash", "-lc", `cd ${shellQuote(cwd)} && ${command}`], {
			cwd: "/",
			env: options.env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let timedOut = false;
		const timer = options.timeout && options.timeout > 0
			? setTimeout(() => { timedOut = true; child.kill("SIGTERM"); }, options.timeout * 1000)
			: undefined;
		const onAbort = () => child.kill("SIGTERM");
		if (options.signal?.aborted) onAbort();
		else options.signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout.on("data", options.onData);
		child.stderr.on("data", options.onData);
		child.on("error", reject);
		child.on("close", (code) => {
			if (timer) clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			if (options.signal?.aborted) reject(new Error("aborted"));
			else if (timedOut) reject(new Error(`timeout:${options.timeout}`));
			else resolve({ exitCode: code });
		});
	});
}
