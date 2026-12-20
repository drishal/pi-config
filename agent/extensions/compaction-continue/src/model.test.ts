import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assistantStallRecoveryEnabled } from "./model.ts";
import { shouldRecoverStalledAssistantTurn } from "./analysis.ts";

describe("assistant stall policy", () => {
	it("is quiet by default and explicitly opt-in", () => {
		const original = process.env.PI_CONTINUE_ASSISTANT_STALL;
		try {
			delete process.env.PI_CONTINUE_ASSISTANT_STALL;
			assert.equal(assistantStallRecoveryEnabled(), false);
			process.env.PI_CONTINUE_ASSISTANT_STALL = "1";
			assert.equal(assistantStallRecoveryEnabled(), true);
			process.env.PI_CONTINUE_ASSISTANT_STALL = "true";
			assert.equal(assistantStallRecoveryEnabled(), false);
			assert.equal(shouldRecoverStalledAssistantTurn({ role: "assistant", stopReason: "length" }, { hadToolResultSincePreviousUser: true }), true, "truncated output stays eligible even when generic recovery is quiet");
		} finally {
			if (original === undefined) delete process.env.PI_CONTINUE_ASSISTANT_STALL;
			else process.env.PI_CONTINUE_ASSISTANT_STALL = original;
		}
	});
});
