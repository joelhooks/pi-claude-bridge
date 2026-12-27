// Exercise Pi's actual turn_end flush and next-request conversion. Only the
// Claude Code query is fake, including the parked MCP handler it waits on.
import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import activate, { __test } from "../src/index.js";
import { ctx } from "../src/query-state.js";

const model = { id: "claude-sonnet-4-6", name: "Test", api: "claude-bridge", provider: "claude-bridge", baseUrl: "claude-bridge", reasoning: false, input: ["text"], contextWindow: 200000, maxTokens: 8192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const fallback = "claude-haiku-4-5";
const notice = { type: "system", subtype: "model_refusal_fallback", uuid: "switch", session_id: "00000000-0000-4000-8000-000000000001", original_model: model.id, fallback_model: fallback, scope: "session", direction: "retry" };
const line = `Claude Code requested ${model.id}; ${fallback} now answers for this Claude Code session.`;
const assistant = (id, block) => ({ type: "assistant", parent_tool_use_id: null, message: { id, model: fallback, content: [block], stop_reason: block.type === "tool_use" ? "tool_use" : "end_turn" } });

async function setup(t, withTool) {
	const cwd = mkdtempSync(join(tmpdir(), "switch-loop-"));
	const agentDir = process.env.PI_CODING_AGENT_DIR;
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
	const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: [activate] });
	await resourceLoader.reload();
	const { session } = await createAgentSession({ cwd, agentDir, resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(cwd), model, tools: ["probe"],
		customTools: [{ name: "probe", label: "Probe", description: "Probe", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [{ type: "text", text: "tool done" }] }) }] });
	t.after(async () => {
		await session.extensionRunner.emit({ type: "session_shutdown" });
		session.dispose();
		__test.setQuery(null);
		__test.resetSharedSession();
	});
	await session.bindExtensions({ onError: error => { throw new Error(error.error); } });
	assert.ok(session.getActiveToolNames().includes("probe"));
	const queries = [];
	__test.setQuery(({ prompt }) => {
		const inputs = [];
		const first = queries.length === 0;
		queries.push(inputs);
		return {
			close() {},
			async interrupt() {},
			async *[Symbol.asyncIterator]() {
				const pump = (async () => { for await (const input of prompt) inputs.push(input.message.content.map(b => b.text).join("\n")); })();
				if (first && !withTool) yield notice;
				if (first && withTool) {
					const result = new Promise(resolve => ctx().pendingToolCalls.set("call", { toolName: "probe", resolve }));
					yield assistant("tool", { type: "tool_use", id: "call", name: "mcp__custom-tools__probe", input: {} });
					// Even a notice arriving just after the tool call closed Pi's
					// stream must reach the same query at the result boundary.
					yield notice;
					inputs.push((await result).content[0].text);
				}
				const text = first ? "real answer" : "later answer";
				yield assistant("answer", { type: "text", text });
				yield { type: "result", subtype: "success", result: text, is_error: false };
				await pump;
			},
		};
	});
	return { session, queries };
}

it("delivers a switch to the live query before releasing the tool result", { timeout: 10000 }, async t => {
	const { session, queries } = await setup(t, true);
	await session.prompt("first");
	assert.deepEqual(queries, [["first", line, "tool done"]]);
	assert.equal(session.messages.at(-1).content[0].text, "real answer");
});

it("keeps a one-shot answer final and carries the switch on the next user prompt", { timeout: 10000 }, async t => {
	const { session, queries } = await setup(t, false);
	await session.prompt("first");
	assert.deepEqual(queries, [["first"]]);
	assert.deepEqual(session.messages.filter(m => m.role === "assistant").map(m => m.content[0].text), ["real answer"]);
	await session.prompt("second");
	assert.deepEqual(queries, [["first"], [`${line}\nsecond`]]);
});
