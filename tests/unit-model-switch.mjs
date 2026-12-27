import { it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModels } from "@earendil-works/pi-ai/compat";
import { QueryContext } from "../src/query-state.js";

const dir = mkdtempSync(join(tmpdir(), "switch-"));
process.env.PI_CODING_AGENT_DIR = dir;
const { default: activate, __test } = await import("../src/index.js");
const warnings = [], sent = [];
activate({ on() {}, registerProvider() {}, registerTool() {}, sendMessage: (message, options) => sent.push({ message, options }) });
__test.setPiUI({ notify: line => warnings.push(line) });
const path = join(dir, "claude-bridge", "refusals.jsonl");
const logs = () => existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
let offset;
beforeEach(() => { warnings.length = sent.length = 0; offset = logs().length; });
const model = { api: "claude-bridge", provider: "claude-bridge", baseUrl: "claude-bridge", id: "claude-opus-5-5",
	contextWindow: 200000, maxTokens: 8192, cost: { input: 1000000, output: 0, cacheRead: 0, cacheWrite: 0 } };
const fallback = "claude-sonnet-4-6";
const notice = { type: "system", subtype: "model_refusal_fallback", uuid: "notice", session_id: "session",
	original_model: model.id, fallback_model: fallback, direction: "retry", api_refusal_category: "example",
	api_refusal_explanation: "private explanation", content: "private content", retracted_message_uuids: ["partial", "unknown"] };
const frame = event => ({ type: "stream_event", event, parent_tool_use_id: null });
function leg(id, name, text, stop_reason = "end_turn") {
	const message = { id, model: name, usage: { input_tokens: 1 } };
	return [frame({ type: "message_start", message }), frame({ type: "content_block_start", index: 0, content_block: { type: "text" } }),
		frame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }),
		{ type: "assistant", uuid: id, parent_tool_use_id: null, message: { ...message, content: [{ type: "text", text }] } },
		frame({ type: "content_block_stop", index: 0 }), frame({ type: "message_delta", delta: { stop_reason } }), frame({ type: "message_stop" })];
}
async function replay(messages) {
	const c = new QueryContext();
	c.resetTurnState(model);
	c.currentPiStream = { push() {}, end() {} };
	async function* query() { yield* messages; }
	await __test.consumeQuery(query(), new Map(), model, () => false, c);
	return c.turnOutput;
}
for (const scope of ["session", undefined]) it(`reports one switch (${scope ?? "legacy"}) and removes only the retracted partial`, async () => {
	const event = { ...notice, scope };
	const output = await replay([...leg("partial", model.id, "reply", "refusal"), ...leg("answer", fallback, "reply"), event, event]);
	assert.equal(output.model, model.id);
	assert.equal(output.responseModel, fallback);
	assert.deepEqual(output.content.map(b => b.text), ["reply"]);
	assert.equal(output.usage.cost.input, 1 + getModels("anthropic").find(m => m.id === fallback).cost.input / 1e6);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /claude-opus-5-5.*claude-sonnet-4-6.*session/);
	assert.deepEqual(sent, [{ message: { customType: "claude-bridge:model-switch", display: false, content: warnings[0] }, options: { deliverAs: "steer" } }]);
	assert.deepEqual(logs().slice(offset).map(({ t, ...row }) => row), [{ kind: "model_switch", session: "session", asked: model.id, answering: fallback, scope: "session", direction: "retry", category: "example" }]);
});
it("does not rewrite delivered content when the switch arrives after a tool boundary", async () => {
	const c = new QueryContext();
	c.resetTurnState(model);
	c.currentPiStream = { push() {}, end() {} };
	async function* query() {
		yield* leg("partial", model.id, "delivered");
		c.currentPiStream = null;
		yield notice;
	}
	await __test.consumeQuery(query(), new Map(), model, () => false, c);
	assert.equal(c.turnOutput.content[0].text, "delivered");
	assert.equal(c.turnOutput.responseModel, model.id);
	assert.equal(sent.length, 1);
});
it("uses the actual non-streaming replacement model without a switch banner", async () => {
	const output = await replay(leg("one", fallback, "answer").filter(m => m.type === "assistant"));
	assert.equal(output.responseModel, fallback);
	assert.equal(sent.length + warnings.length, 0);
});
it("keeps a side request out of the main response", async () => {
	const output = await replay([...leg("partial", model.id, "main"), ...leg("side", fallback, "side").map(m => ({ ...m, parent_tool_use_id: "child" })), { ...notice, scope: "local" }]);
	assert.equal(output.responseModel, model.id);
	assert.deepEqual(output.content.map(b => b.text), ["main"]);
	assert.match(sent[0].message.content, /session model is unchanged/);
	assert.equal(logs().at(-1).scope, "local");
});
it("reports distinct switches in one session, not every subsequent reply", async () => {
	const last = "claude-haiku-4-5";
	const output = await replay([notice, ...leg("one", fallback, "A"), ...leg("two", fallback, "B"),
		{ ...notice, uuid: "second", original_model: fallback, fallback_model: last }, ...leg("three", last, "C")]);
	assert.equal(output.responseModel, last);
	assert.equal(warnings.length, 2);
	assert.equal(sent.length, 2);
	assert.equal(logs().length - offset, 2);
});
it("keeps the error when no fallback is available and logs only the category", async () => {
	const output = await replay([{ ...notice, subtype: "model_refusal_no_fallback" }, ...leg("end", model.id, "partial", "refusal"),
		{ type: "result", subtype: "success", is_error: true, result: "refused" }]);
	assert.equal(output.stopReason, "error");
	assert.equal(output.errorMessage, "refused");
	assert.equal(sent.length, 0);
	assert.deepEqual(logs().slice(offset).map(({ t, ...row }) => row), [{ kind: "turn", session: "session", model: model.id, category: "example" }]);
});
it("sends the original prompt with no switch and attributes from message_start alone", async t => {
	const systemPrompt = "You are a coding agent.";
	__test.promptCaptures.record(systemPrompt, { contextFiles: [], skills: [] });
	let body;
	__test.setQuery(({ prompt }) => ({
		close() {},
		async *[Symbol.asyncIterator]() {
			body = (await prompt[Symbol.asyncIterator]().next()).value.message;
			yield* leg("answer", model.id, "OK").filter(m => m.type !== "assistant");
			yield { type: "result", subtype: "success", is_error: false, result: "OK" };
		},
	}));
	t.after(() => __test.setQuery(null));
	let done;
	for await (const event of __test.streamClaudeAgentSdk(model, { systemPrompt, tools: [], messages: [{ role: "user", content: "hello", timestamp: 1 }] }, { cwd: dir })) {
		if (event.type === "error") assert.fail(event.error.errorMessage);
		if (event.type === "done") done = event.message;
	}
	assert.deepEqual(body, { role: "user", content: [{ type: "text", text: "hello" }] });
	assert.equal(done.responseModel, model.id);
	assert.equal(sent.length + warnings.length + logs().length - offset, 0);
});
