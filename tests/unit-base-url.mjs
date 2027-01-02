import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BASE_URL_VAR, connectionHint, parseBaseUrl, withBaseUrl } from "../src/base-url.js";

const url = "http://127.0.0.1:18743";
const remote = "https://proxy.example.com";

it("accepts only explicit loopback ports", () => {
	for (const value of [undefined, ""]) assert.equal(parseBaseUrl(value), undefined);
	for (const value of [url, "http://localhost:80", "http://[::1]:65535"]) assert.equal(parseBaseUrl(value), value);
	for (const value of [" ", "http://localhost", "http://localhost:0", "http://localhost:65536", "http://127.1:80",
		"http://127.0.0.1.example.com:80", "http://user@evil", "http://user:pass@localhost:80", "https://localhost:80",
		"http://0.0.0.0:80", "http://[::]:80", `${url}/path`, `${url}?`, `${url}#`, `${url}\n`, remote, `${remote}:443`]) {
		assert.throws(() => parseBaseUrl(value), /invalid CLAUDE_BRIDGE_ANTHROPIC_BASE_URL/);
	}
});

it("stops at startup without echoing rejected input", async () => {
	process.env[BASE_URL_VAR] = "http://private-marker@localhost:80";
	await assert.rejects(import("../src/index.js?invalid"), (e) => e.message.includes(BASE_URL_VAR)
		&& e.message.includes("http://localhost:PORT") && !e.message.includes("private-marker"));
});

it("merges settings.env without changing the input or displacing apiKeyHelper", () => {
	const settings = { apiKeyHelper: "helper", env: { KEEP: "yes", ANTHROPIC_BASE_URL: remote } };
	const result = withBaseUrl({ settings }, url);
	assert.deepEqual(result.settings, { apiKeyHelper: "helper", env: { KEEP: "yes", ANTHROPIC_BASE_URL: url } });
	assert.equal(settings.env.ANTHROPIC_BASE_URL, remote);
});

it("keeps the original failure and explains recovery only for a connection problem on the override", () => {
	const original = "connect ECONNREFUSED";
	assert.equal(connectionHint(original, undefined), original);
	assert.equal(connectionHint("quota exceeded", url), "quota exceeded");
	const hint = connectionHint(original, url);
	assert.ok(hint.startsWith(original) && hint.includes(url));
	assert.match(hint, /unset CLAUDE_BRIDGE_ANTHROPIC_BASE_URL and restart the desk/);
});

it("keeps the SDK behind one query boundary, including future spawn sites", () => {
	const src = new URL("../src/", import.meta.url);
	const code = readdirSync(src, { recursive: true }).filter(f => f.endsWith(".ts"))
		.map(f => readFileSync(new URL(f, src), "utf8")).join("\n");
	assert.equal(code.match(/import\s+(?!type\b)[^;]*?from\s+["']@anthropic-ai\/claude-agent-sdk["']/g)?.length, 1);
	assert.doesNotMatch(code, /\bagentQuery\s*\(/);
	assert.equal(code.match(/\bqueryImpl\s*\(/g)?.length, 1);
});

const cwd = mkdtempSync(join(tmpdir(), "bridge-url-"));
process.env.PI_CODING_AGENT_DIR = join(cwd, "agent");
process.env.CLAUDE_CONFIG_DIR = join(cwd, "claude");
process.env.CLAUDE_BRIDGE_DEBUG_PATH = join(cwd, "debug.log");
const model = { api: "claude-bridge", provider: "claude-bridge", id: "claude-haiku-4-5", contextWindow: 200000, maxTokens: 8192,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const context = { systemPrompt: "You are a coding agent.", tools: [], messages: [{ role: "user", content: "probe", timestamp: 1 }] };

for (const [name, value] of [["unset", undefined], ["empty", ""], ["override", url]]) {
	it(`${name}: SDK settings on a turn, fork, AskClaude and one-shot summary`, async () => {
		if (value === undefined) delete process.env[BASE_URL_VAR];
		else process.env[BASE_URL_VAR] = value;
		process.env.CLAUDE_BRIDGE_DEBUG = value ? "1" : "0";
		process.env.CLAUDE_BRIDGE_CACHE_TTL = "1h";
		process.env.CLAUDE_BRIDGE_CACHE_TTL_PID = String(process.pid);
		mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
		writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "claude-bridge.json"), JSON.stringify({ provider: { env: { PROBE: "yes" } } }));
		const { __test: bridge } = await import(`../src/index.js?${name}`);
		if (value) {
			const log = readFileSync(process.env.CLAUDE_BRIDGE_DEBUG_PATH, "utf8");
			assert.ok(log.includes(url) && log.includes(BASE_URL_VAR));
		}
		if (value) process.env[BASE_URL_VAR] = remote; // the route is fixed at startup
		bridge.promptCaptures.record(context.systemPrompt, { contextFiles: [], skills: [] });
		const calls = [];
		bridge.setQuery(({ options }) => {
			calls.push(options);
			const q = (async function* () {
				yield { type: "system", subtype: "init", session_id: "00000000-0000-4000-8000-000000000001" };
				yield { type: "result", subtype: "success", is_error: false, result: "OK" };
			})();
			q.close = () => {};
			return q;
		});
		const turn = await bridge.streamClaudeAgentSdk(model, context, { cwd }).result();
		const messages = [...context.messages, turn, { role: "user", content: "Summarize.", timestamp: 3 }];
		await bridge.streamClaudeAgentSdk(model, { ...context, messages }, { cwd, headers: { "x-claude-bridge-fork": "1" } }).result();
		await bridge.promptAndWait("probe", "none", new Map(), undefined, { isolated: true, appendSkills: false });
		await bridge.isolatedStreamFn(model, context, { cwd, cacheRetention: "none" }).result();
		assert.equal(calls.length, 4);
		assert.equal(calls[1].forkSession, true);
		for (const [i, options] of calls.entries()) {
			const expected = { autoMemoryEnabled: false, claudeMdExcludes: ["**/CLAUDE.md", "**/AGENTS.md", "**/.claude/rules/**"] };
			if (i < 2) expected.includeGitInstructions = false;
			expected.env = { CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1", ...(value ? { ANTHROPIC_BASE_URL: value } : {}) };
			assert.equal(JSON.stringify(options.settings), JSON.stringify(expected));
			assert.equal(options.env.PROBE, "yes");
			assert.equal(options.env.CLAUDE_CODE_PROMPT_CACHE_TTL, "1h");
			assert.equal(options.env[BASE_URL_VAR], value === "" ? "" : undefined);
		}
		const failure = bridge.resultErrorText({ subtype: "success", is_error: true, result: "Connection error" });
		assert.equal(failure.includes(BASE_URL_VAR), !!value);
	});
}
