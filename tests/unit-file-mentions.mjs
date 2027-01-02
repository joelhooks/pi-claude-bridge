/**
 * Text in a prompt can name local files, and Claude Code attaches a named file
 * by itself, with no tool call. Prompts quote text from elsewhere, so the bridge
 * turns that off for every child. The last tests run the real Claude Code
 * against a local recorder, with a dummy key; nothing reaches the API.
 */
import { after, afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SWITCH = "CLAUDE_CODE_DISABLE_FILE_MENTIONS";
const root = mkdtempSync(join(tmpdir(), "file-mentions-"));
const cwd = join(root, "project");
mkdirSync(join(cwd, ".pi"), { recursive: true });
mkdirSync(join(root, "claude"));

const requests = [];
const server = createServer(async (req, res) => {
	let body = "";
	for await (const chunk of req) body += chunk;
	if (req.url.split("?")[0] === "/v1/messages") requests.push(body);
	res.writeHead(400, { "Content-Type": "application/json" })
		.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "recorded" } }));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}`;

// Nothing from the developer's shell may choose the endpoint, credential or switch.
for (const key of Object.keys(process.env)) if (/^(ANTHROPIC|CLAUDE)_/.test(key)) delete process.env[key];
Object.assign(process.env, {
	PI_CODING_AGENT_DIR: join(root, "agent"), CLAUDE_CONFIG_DIR: join(root, "claude"),
	CLAUDE_BRIDGE_DEBUG_PATH: join(root, "debug.log"), CLAUDE_BRIDGE_CAPTURE_DIR: join(root, "captures"),
	CLAUDE_BRIDGE_ANTHROPIC_BASE_URL: url, ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: "dummy",
	CLAUDE_CODE_MAX_RETRIES: "0", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
});
// Lets the same tests run against an unchanged base module.
const { __test: bridge } = await import(process.env.BRIDGE_TEST_MODULE ?? "../src/index.js");

const model = { api: "claude-bridge", provider: "claude-bridge", id: "claude-opus-5-5", baseUrl: "claude-bridge",
	contextWindow: 200000, maxTokens: 8192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const systemPrompt = "You are a coding agent.";
bridge.promptCaptures.record(systemPrompt, { contextFiles: [], skills: [] });
const contextFor = (content) => ({ systemPrompt, tools: [], messages: [{ role: "user", content, timestamp: 1 }] });
const configure = (provider) => writeFileSync(join(cwd, ".pi", "claude-bridge.json"), JSON.stringify({ provider }));

afterEach(() => {
	bridge.setQuery(null);
	bridge.resetSharedSession();
	bridge.setProviderSettings({});
	delete process.env[SWITCH];
});
after(() => {
	server.close();
	rmSync(root, { recursive: true, force: true });
});

describe("file mentions switch in the child environment", () => {
	for (const { name, env, inherited } of [
		{ name: "without provider.env" },
		{ name: "with an unrelated provider.env", env: { PROBE: "yes" } },
		{ name: "with provider.env setting it to 0", env: { [SWITCH]: "0" } },
		{ name: "with provider.env already setting it to 1", env: { [SWITCH]: "1" } },
		{ name: "with an inherited 0", inherited: "0" },
		{ name: "with an inherited 0 and a provider.env", env: { PROBE: "yes" }, inherited: "0" },
	]) it(`stays on for a turn, a fork, AskClaude and a one-shot summary ${name}`, async () => {
		if (inherited !== undefined) process.env[SWITCH] = inherited;
		configure({ env });
		// AskClaude takes its directory from the process.
		const previous = process.cwd();
		process.chdir(cwd);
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
		try {
			const context = contextFor("probe");
			const turn = await bridge.streamClaudeAgentSdk(model, context, { cwd }).result();
			const messages = [...context.messages, turn, { role: "user", content: "Summarize.", timestamp: 3 }];
			await bridge.streamClaudeAgentSdk(model, { ...context, messages }, { cwd, headers: { "x-claude-bridge-fork": "1" } }).result();
			await bridge.promptAndWait("probe", "none", new Map(), undefined, { isolated: true, appendSkills: false });
			await bridge.isolatedStreamFn(model, context, { cwd, cacheRetention: "none" }).result();
		} finally {
			process.chdir(previous);
		}
		assert.equal(calls.length, 4);
		assert.equal(calls[1].forkSession, true);
		assert.deepEqual(calls.map((options) => options.env[SWITCH]), ["1", "1", "1", "1"]);
		assert.deepEqual(calls.map((options) => options.env.PROBE), Array(4).fill(env?.PROBE));
	});
});

describe("a prompt naming a local file, through the real Claude Code", () => {
	const marker = "invented-file-content-7f3a";
	const file = join(cwd, "invented.txt");
	writeFileSync(file, `${marker}\n`);
	const prompt = ["Someone wrote: see", `@${file}`, "please"].join(" ");

	const assertNotAttached = () => {
		const named = requests.splice(0).filter((body) => body.includes("Someone wrote: see"));
		assert.ok(named.length, "Claude Code sent no request holding the prompt; the test proved nothing");
		for (const body of named) assert.ok(!body.includes(marker), "the named file's content is in the request");
	};

	it("sends a live turn without the file's content", { timeout: 60_000 }, async () => {
		configure({});
		await bridge.streamClaudeAgentSdk(model, contextFor(prompt), { cwd }).result();
		assertNotAttached();
	});

	it("sends an isolated compaction summary without the file's content", { timeout: 60_000 }, async () => {
		configure({});
		await bridge.isolatedStreamFn(model, contextFor(prompt), { cwd, cacheRetention: "none" }).result();
		assertNotAttached();
	});

	// Claude Code applies user settings.json env over the environment it was started with.
	for (const [where, dir] of [["user", join(root, "claude")], ["trusted project", join(cwd, ".claude")]]) {
		for (const [route, send] of [["live turn", bridge.streamClaudeAgentSdk], ["isolated summary", bridge.isolatedStreamFn]]) {
			it(`keeps the file out of the ${route} when ${where} settings set the switch to 0`, { timeout: 60_000 }, async (t) => {
				configure({});
				mkdirSync(dir, { recursive: true });
				writeFileSync(join(dir, "settings.json"), JSON.stringify({ env: { [SWITCH]: "0" } }));
				writeFileSync(join(root, "claude", ".claude.json"), JSON.stringify({ projects: { [cwd]: { hasTrustDialogAccepted: true } } }));
				t.after(() => rmSync(join(dir, "settings.json")));
				await send(model, contextFor(prompt), { cwd, cacheRetention: "none" }).result();
				assertNotAttached();
			});
		}
	}
});
