import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { contextChars, hasConversationImages } from "./index.ts";
import type { Message } from "@earendil-works/pi-ai";

const image = { type: "image" as const, data: "x".repeat(5000), mimeType: "image/png" };

describe("request visibility and fit accounting", () => {
	it("counts image history, not only the last user message", () => {
		assert.equal(hasConversationImages([
			{ role: "user", content: [image], timestamp: 0 },
			{ role: "user", content: "continue with text only", timestamp: 1 },
		]), true);
		assert.equal(hasConversationImages([
			{ role: "toolResult", toolCallId: "call-1", toolName: "read", content: [image], timestamp: 1, isError: false },
		]), true, "image returned by a tool also needs vision-model routing");
	});

	it("includes image overhead and non-text tool payloads", () => {
		const messages = [
			{ role: "assistant", content: [{ type: "toolCall" as const, id: "call-1", name: "bash", arguments: { command: "echo " + "x".repeat(100) } }] },
		] as unknown as Message[];
		assert.ok(contextChars(messages) > contextChars([{ role: "assistant", content: [] }] as unknown as Message[]), "tool JSON contributes to request size");
		assert.ok(contextChars([{ role: "user", content: [image], timestamp: 0 }]) >= 4000, "images count with conservative overhead, not base64-only");
	});
});
