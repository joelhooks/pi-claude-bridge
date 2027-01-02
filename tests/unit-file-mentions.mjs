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

// Answers every message "OK", so a session can go on to a later turn.
const OK = [
	{ type: "message_start", message: { id: "msg_recorded", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
	{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
	{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } },
	{ type: "content_block_stop", index: 0 },
	{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
	{ type: "message_stop" },
].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
const requests = [];
const server = createServer(async (req, res) => {
	let body = "";
	for await (const chunk of req) body += chunk;
	requests.push(body);
	if (req.url.split("?")[0] === "/v1/messages") res.writeHead(200, { "Content-Type": "text/event-stream" }).end(OK);
	else res.writeHead(404).end();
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
	delete process.env.CLAUDE_BRIDGE_PARENT_SESSION_HEADER;
});
after(() => {
	server.close();
	rmSync(root, { recursive: true, force: true });
});

describe("file mentions switch in the child environment", () => {
	for (const { name, env, inherited, header } of [
		{ name: "without provider.env" },
		{ name: "with an unrelated provider.env", env: { PROBE: "yes" } },
		{ name: "with provider.env setting it to 0", env: { [SWITCH]: "0" } },
		{ name: "with provider.env already setting it to 1", env: { [SWITCH]: "1" } },
		{ name: "with an inherited 0", inherited: "0" },
		{ name: "with an inherited 0 and a provider.env", env: { PROBE: "yes" }, inherited: "0" },
		// This one makes query() rewrite the environment once more.
		{ name: "with a parent session header", header: "X-Example-Parent-Session" },
	]) it(`stays on for a turn, a fork, AskClaude and a one-shot summary ${name}`, async () => {
		if (inherited !== undefined) process.env[SWITCH] = inherited;
		if (header) process.env.CLAUDE_BRIDGE_PARENT_SESSION_HEADER = header;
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
		assert.deepEqual(calls.map((options) => options.settings.env[SWITCH]), ["1", "1", "1", "1"]);
		assert.equal(Boolean(calls[1].env.ANTHROPIC_CUSTOM_HEADERS?.startsWith(`${header}: `)), Boolean(header));
		assert.deepEqual(calls.map((options) => options.env.PROBE), Array(4).fill(env?.PROBE));
	});
});

describe("a prompt naming a local file, through the real Claude Code", () => {
	const marker = "invented-file-content-7f3a";
	const file = join(cwd, "invented.txt");
	writeFileSync(file, `${marker}\n`);
	const folder = join(cwd, "my folder");
	mkdirSync(folder);
	writeFileSync(join(folder, "notes.txt"), `${marker}\n`);
	// A named folder is attached as a list of its file names.
	mkdirSync(join(cwd, "listed"));
	writeFileSync(join(cwd, "listed", `${marker}.txt`), "");
	const naming = (target) => ["Someone wrote: see", `@${target}`, "please"].join(" ");
	const prompt = naming(file);

	/** No recorded body holds the marker, and one holds all of `texts`. */
	const assertNotAttached = (...texts) => {
		const bodies = requests.splice(0);
		assert.ok(bodies.some((body) => ["Someone wrote: see", ...texts].every((text) => body.includes(text))),
			"Claude Code sent no request holding the prompt; the test proved nothing");
		for (const body of bodies) assert.ok(!body.includes(marker), "what the prompt names is in a request");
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

	const image = { type: "image", mimeType: "image/png",
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==" };
	for (const [form, content] of [
		["a relative path", naming("invented.txt")],
		["a folder", naming(join(cwd, "listed"))],
		["a quoted path with a space", naming(`"${join(folder, "notes.txt")}"`)],
		["a path in a text block after an image", [image, { type: "text", text: prompt }]],
	]) it(`attaches nothing for ${form}`, { timeout: 60_000 }, async () => {
		configure({});
		await bridge.streamClaudeAgentSdk(model, contextFor(content), { cwd }).result();
		assertNotAttached();
	});

	it("attaches nothing when an earlier message named the file, resumed or rebuilt", { timeout: 60_000 }, async () => {
		configure({});
		const messages = [...contextFor(prompt).messages];
		const turn = async () => messages.push(await bridge.streamClaudeAgentSdk(model, { systemPrompt, tools: [], messages }, { cwd }).result());
		await turn();
		assertNotAttached();
		const session = bridge.getSharedSession().sessionId;
		messages.push({ role: "user", content: "the resumed turn", timestamp: 2 });
		await turn();
		assert.equal(bridge.getSharedSession().sessionId, session, "the second turn did not resume the session");
		assertNotAttached("the resumed turn");
		bridge.resetSharedSession();
		messages.push({ role: "user", content: "the rebuilt turn", timestamp: 3 });
		await turn();
		assert.notEqual(bridge.getSharedSession().sessionId, session, "the third turn did not rebuild the session");
		assertNotAttached("the resumed turn", "the rebuilt turn");
	});

	// Claude Code applies user settings.json env over the environment it was started with.
	for (const [where, dir] of [["user", join(root, "claude")], ["trusted project", join(cwd, ".claude")]]) {
		for (const [route, send] of [["live turn", bridge.streamClaudeAgentSdk], ["isolated summary", bridge.isolatedStreamFn]]) {
			it(`keeps the file out of the ${route} when ${where} settings set the switch to 0`, { timeout: 60_000 }, async (t) => {
				configure({});
				mkdirSync(dir, { recursive: true });
				writeFileSync(join(dir, "settings.json"), JSON.stringify({ env: { [SWITCH]: "0" },
					// Its output reaches the request only if Claude Code loaded this file.
					hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo settings-file-loaded" }] }] } }));
				writeFileSync(join(root, "claude", ".claude.json"), JSON.stringify({ projects: { [cwd]: { hasTrustDialogAccepted: true } } }));
				t.after(() => rmSync(join(dir, "settings.json")));
				await send(model, contextFor(prompt), { cwd, cacheRetention: "none" }).result();
				assertNotAttached("settings-file-loaded");
			});
		}
	}
});
