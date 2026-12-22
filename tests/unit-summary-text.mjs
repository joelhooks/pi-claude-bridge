/** Joining a summary that Claude Code split at the output limit (fleet issue #390). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SummaryText } from "../src/summary-text.js";

const message = (id, ...texts) => ({ id, content: texts.map((text) => ({ type: "text", text })) });

describe("SummaryText", () => {
	it("joins every continuation, not just the last", () => {
		const answer = new SummaryText();
		answer.assistant(message("a", "one "));
		answer.user();
		answer.assistant(message("b", "two "));
		answer.user();
		answer.assistant(message("c", "three"));
		assert.equal(answer.text("three"), "one two three");
		assert.equal(answer.text(), "one two three", "also when the result carries no text");
		assert.equal(answer.parts, 3);
	});

	it("keeps one message that arrives as several records", () => {
		const answer = new SummaryText();
		answer.assistant({ id: "a", content: [{ type: "thinking" }] });
		answer.assistant(message("a", "one "));
		answer.assistant(message("a", "two"));
		assert.equal(answer.text(), "one two");
		assert.equal(answer.parts, 1);
	});

	it("does not save an answer twice when it is sent again without a continuation", () => {
		const answer = new SummaryText();
		answer.assistant(message("a", "the whole"));
		answer.assistant(message("b", "the whole answer"));
		assert.equal(answer.text("the whole answer"), "the whole answer");
		assert.equal(answer.text(), "the whole answer");
	});
});
