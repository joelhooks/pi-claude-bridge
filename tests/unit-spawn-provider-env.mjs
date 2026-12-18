/**
 * A host routed through a proxy has no Claude Code login of its own; the
 * provider env block or ~/.claude/settings.json (apiKeyHelper, env) is its only
 * credential. 2026-10-07: a worker's compaction failed with "Not logged in" on a
 * host whose bridge ignored provider.env. 2026-12-17 (fleet-issue #174): the
 * shitrats-mac-mini's did too, because the summary loaded no settings sources
 * and that host keeps its credential in user settings.
 */
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// No global config from the developer's machine: its env could lease real secrets.
const agentDir = mkdtempSync(join(tmpdir(), "spawn-env-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const { __test } = await import("../src/index.js");

const cwd = mkdtempSync(join(tmpdir(), "spawn-env-project-"));
const envDump = join(cwd, "child-env.txt");
const argvDump = join(cwd, "child-argv.txt");
const fakeClaude = join(cwd, "fake-claude");

before(() => {
	writeFileSync(fakeClaude, `#!/bin/sh\nenv > ${JSON.stringify(envDump)}\nprintf '%s\\n' "$@" > ${JSON.stringify(argvDump)}\nexit 1\n`);
	chmodSync(fakeClaude, 0o755);
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "claude-bridge.json"), JSON.stringify({
		provider: {
			pathToClaudeCodeExecutable: fakeClaude,
			env: { ANTHROPIC_BASE_URL: "https://proxy.invalid", ANTHROPIC_AUTH_TOKEN: "probe-token" },
		},
	}));
});

const model = { api: "claude-bridge", provider: "claude-bridge", id: "claude-opus-5-5", baseUrl: "claude-bridge",
	contextWindow: 200000, maxTokens: 8192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };

describe("provider env on every Claude Code spawn", () => {
	it("passes the provider env to the compaction summary child", async () => {
		const stream = __test.isolatedStreamFn(model,
			{ systemPrompt: "Summarize.", tools: [], messages: [{ role: "user", content: "conversation to summarize", timestamp: 0 }] },
			{ cwd, cacheRetention: "none" });
		for await (const _event of stream) { /* drain until the fake child fails */ }
		assert.ok(existsSync(envDump), "the fake Claude Code was never spawned");
		const env = Object.fromEntries(readFileSync(envDump, "utf8").split("\n").filter(Boolean)
			.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
		assert.equal(env.ANTHROPIC_BASE_URL, "https://proxy.invalid", "compaction child bypassed the proxy");
		assert.equal(env.ANTHROPIC_AUTH_TOKEN, "probe-token", "compaction child had no proxy credential");
	});
	// Fleet-issue #174: a host whose only credential is apiKeyHelper in ~/.claude/settings.json.
	it("loads user and project settings in the summary child, with CLAUDE.md excluded", () => {
		const argv = readFileSync(argvDump, "utf8").split("\n");
		const flag = argv.find((arg) => arg.startsWith("--setting-sources"));
		const sources = flag?.includes("=") ? flag.slice(flag.indexOf("=") + 1) : argv[argv.indexOf("--setting-sources") + 1];
		assert.equal(sources, "user,project", `summary child setting sources: ${JSON.stringify(sources)}`);
		const settings = argv[argv.indexOf("--settings") + 1] ?? "";
		assert.match(settings, /claudeMdExcludes/, "summary child would load CLAUDE.md");
	});
});
