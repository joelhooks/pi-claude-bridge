/**
 * `claude-bridge:cache` reports the TTL the Claude Code child actually received
 * and what decided it: config, the pid-bound override, an inherited
 * CLAUDE_CODE_PROMPT_CACHE_TTL, or provider.env. A bound override is what the
 * child gets, even over an inherited value. An ignored pair is logged once.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const agentDir = mkdtempSync(join(tmpdir(), "cache-ttl-event-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "cache-ttl-event-claude-"));
const debugLog = join(agentDir, "bridge-debug.log");
process.env.CLAUDE_BRIDGE_DEBUG = "1";
process.env.CLAUDE_BRIDGE_DEBUG_PATH = debugLog;
for (const key of ["CLAUDE_CODE_PROMPT_CACHE_TTL", "CLAUDE_BRIDGE_CACHE_TTL", "CLAUDE_BRIDGE_CACHE_TTL_PID"]) delete process.env[key];
const record = join(agentDir, "env.json");
const fakeClaude = join(agentDir, "fake-claude");
const script = join(agentDir, "fake.mjs");
writeFileSync(script, `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(${JSON.stringify(record)}, JSON.stringify({ ttl: process.env.CLAUDE_CODE_PROMPT_CACHE_TTL ?? null,
	leaked: Object.keys(process.env).filter((k) => k.startsWith("CLAUDE_BRIDGE_CACHE_TTL")) }));
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const session_id = "00000000-0000-4000-8000-000000000004";
let answered = false;
for await (const line of createInterface({ input: process.stdin })) {
	let m; try { m = JSON.parse(line); } catch { continue; }
	if (m.type === "control_request") { send({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } }); continue; }
	if (m.type !== "user" || answered) continue;
	answered = true;
	send({ type: "system", subtype: "init", session_id, model: "fake", tools: [], mcp_servers: [], cwd: process.cwd(), permissionMode: "default", apiKeySource: "none", slash_commands: [], output_style: "default" });
	send({ type: "assistant", session_id, parent_tool_use_id: null, message: { id: "msg_" + Date.now() + Math.random(), type: "message", role: "assistant", model: "fake", content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } } });
	send({ type: "result", subtype: "success", is_error: false, session_id, result: "OK", num_turns: 1, duration_ms: 1, duration_api_ms: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, modelUsage: {}, permission_denials: [] });
	break;
}
process.exit(0);
`);
writeFileSync(fakeClaude, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
chmodSync(fakeClaude, 0o755);

const { default: activate, __test } = await import("../src/index.js");
const emitted = [];
activate({ on: () => {}, registerProvider: () => {}, events: { on: () => () => {}, emit: (channel, data) => emitted.push({ channel, data }) } });
__test.setProviderSettings({ pathToClaudeCodeExecutable: fakeClaude });
__test.promptCaptures.record("You are a coding agent.", { contextFiles: [], skills: [] });

const cwd = mkdtempSync(join(tmpdir(), "cache-ttl-event-cwd-"));
const model = { api: "claude-bridge", provider: "claude-bridge", id: "claude-haiku-5-5", baseUrl: "claude-bridge",
	contextWindow: 1000000, maxTokens: 64000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const context = { systemPrompt: "You are a coding agent.", tools: [], messages: [{ role: "user", content: "hello", timestamp: 1 }] };
const projectConfig = join(cwd, ".pi", "claude-bridge.json");
mkdirSync(join(cwd, ".pi"), { recursive: true });
const writeProvider = (provider) => writeFileSync(projectConfig, JSON.stringify({ provider }));

/** One live turn: what the child received and what the bridge announced. */
async function turn() {
	rmSync(record, { force: true });
	emitted.length = 0;
	for await (const event of __test.streamClaudeAgentSdk(model, context, { cwd })) if (event.type === "error") throw new Error(event.error.errorMessage);
	const child = JSON.parse(readFileSync(record, "utf8"));
	assert.deepEqual(child.leaked, [], "the override pair never reaches Claude Code");
	const events = emitted.filter((e) => e.channel === "claude-bridge:cache").map((e) => e.data);
	assert.equal(events.length, 1, "one announcement per API response");
	const { ttl, source, sessionId, model: eventModel, at } = events[0];
	assert.equal(typeof sessionId, "string");
	assert.equal(eventModel, "fake");
	assert.equal(typeof at, "number");
	return { child: child.ttl, event: { ttl, source } };
}
const bind = (ttl, pid) => {
	process.env.CLAUDE_BRIDGE_CACHE_TTL = ttl;
	process.env.CLAUDE_BRIDGE_CACHE_TTL_PID = String(pid);
};

beforeEach(() => {
	__test.resetSharedSession();
	writeProvider({});
	for (const key of ["CLAUDE_CODE_PROMPT_CACHE_TTL", "CLAUDE_BRIDGE_CACHE_TTL", "CLAUDE_BRIDGE_CACHE_TTL_PID"]) delete process.env[key];
});

describe("claude-bridge:cache payload", () => {
	it("reports 5m from config by default", async () => {
		assert.deepEqual(await turn(), { child: null, event: { ttl: "5m", source: "config" } });
	});

	it("reports 1h from config", async () => {
		writeProvider({ cacheTtl: "1h" });
		assert.deepEqual(await turn(), { child: "1h", event: { ttl: "1h", source: "config" } });
	});

	it("reports a bound 1h override", async () => {
		bind("1h", process.pid);
		assert.deepEqual(await turn(), { child: "1h", event: { ttl: "1h", source: "override" } });
	});

	it("gives the child 5m for a bound 5m override, even under an inherited 1h", async () => {
		process.env.CLAUDE_CODE_PROMPT_CACHE_TTL = "1h";
		bind("5m", process.pid);
		assert.deepEqual(await turn(), { child: null, event: { ttl: "5m", source: "override" } });
	});

	it("gives the child 5m for a bound 5m override over a provider.env 1h", async () => {
		writeProvider({ env: { CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" } });
		bind("5m", process.pid);
		assert.deepEqual(await turn(), { child: null, event: { ttl: "5m", source: "override" } });
	});

	it("reports an inherited 1h as inherited, and passes it through as before", async () => {
		process.env.CLAUDE_CODE_PROMPT_CACHE_TTL = "1h";
		assert.deepEqual(await turn(), { child: "1h", event: { ttl: "1h", source: "inherited" } });
	});

	it("reports a provider.env 1h as provider.env", async () => {
		writeProvider({ env: { CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" } });
		assert.deepEqual(await turn(), { child: "1h", event: { ttl: "1h", source: "provider.env" } });
	});

	it("logs an ignored pair once, however many queries see it", async () => {
		bind("1h", process.pid + 1);
		assert.deepEqual(await turn(), { child: null, event: { ttl: "5m", source: "config" } });
		__test.resetSharedSession();
		assert.deepEqual(await turn(), { child: null, event: { ttl: "5m", source: "config" } });
		const lines = readFileSync(debugLog, "utf8").split("\n").filter((l) => l.includes("ignoring the CLAUDE_BRIDGE_CACHE_TTL override"));
		assert.equal(lines.length, 1, lines.join("\n"));
		assert.match(lines[0], new RegExp(`bound to pid ${process.pid + 1}, not this process \\(${process.pid}\\)`));
	});
});
