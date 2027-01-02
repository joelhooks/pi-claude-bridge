/**
 * Text in a prompt can name local files, and Claude Code attaches a named file
 * by itself, with no tool call. Prompts quote text from elsewhere, so the bridge
 * turns that off for every child. It also marks each opening prompt as composed
 * by the client, so Claude Code adds no note and runs no shortcut for its text,
 * and each steer that Claude Code would take for a slash command.
 * Most of these tests run the real Claude Code against a local recorder, with a
 * dummy key; nothing reaches the API.
 */
import { after, afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";

const SWITCH = "CLAUDE_CODE_DISABLE_FILE_MENTIONS";
const root = mkdtempSync(join(tmpdir(), "file-mentions-"));
const cwd = join(root, "project");
mkdirSync(join(cwd, ".pi"), { recursive: true });
mkdirSync(join(root, "claude"));

const sse = (events) => events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
// Answers every message "OK", so a session can go on to a later turn.
const OK = sse([
	{ type: "message_start", message: { id: "msg_recorded", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
	{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
	{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } },
	{ type: "content_block_stop", index: 0 },
	{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
	{ type: "message_stop" },
]);
const CALL_READ = sse([
	{ type: "message_start", message: { id: "msg_call", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
	{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_recorded", name: "mcp__custom-tools__read", input: {} } },
	{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } },
	{ type: "content_block_stop", index: 0 },
	{ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } },
	{ type: "message_stop" },
]);
/** Answers to give before falling back to "OK": a body, or a function returning one. */
const answers = [];
const requests = [];
const server = createServer(async (req, res) => {
	let body = "";
	for await (const chunk of req) body += chunk;
	requests.push(body);
	if (req.url.split("?")[0] === "/v1/messages") {
		const answer = answers.shift() ?? OK;
		res.writeHead(200, { "Content-Type": "text/event-stream" }).end(typeof answer === "function" ? await answer() : answer);
	} else res.writeHead(404).end();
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

/** Sends what the bridge sends, without the mark on opening prompts. */
const unmark = () => bridge.setQuery(({ prompt, options }) => {
	async function* unmarked() {
		for await (const { client_composed: _mark, ...message } of prompt) yield message;
	}
	return query({ prompt: typeof prompt === "string" ? prompt : unmarked(), options: { ...options, verbatimPrompts: false } });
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
	]) it(`stays on, and only string prompts are verbatim, for a turn, a fork, AskClaude and a one-shot summary ${name}`, async () => {
		if (inherited !== undefined) process.env[SWITCH] = inherited;
		if (header) process.env.CLAUDE_BRIDGE_PARENT_SESSION_HEADER = header;
		configure({ env });
		// AskClaude takes its directory from the process.
		const previous = process.cwd();
		process.chdir(cwd);
		const calls = [], prompts = [];
		bridge.setQuery(({ prompt, options }) => {
			calls.push(options);
			prompts.push(typeof prompt);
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
		// Streamed messages carry their own mark; the option would mark every steer too.
		assert.deepEqual(prompts, ["object", "object", "string", "string"]);
		assert.deepEqual(calls.map((options) => options.verbatimPrompts), [undefined, undefined, true, true]);
		assert.deepEqual(calls.map((options) => options.env[SWITCH]), ["1", "1", "1", "1"]);
		assert.deepEqual(calls.map((options) => options.settings.env[SWITCH]), ["1", "1", "1", "1"]);
		assert.equal(Boolean(calls[1].env.ANTHROPIC_CUSTOM_HEADERS?.startsWith(`${header}: `)), Boolean(header));
		assert.deepEqual(calls.map((options) => options.env.PROBE), Array(4).fill(env?.PROBE));
	});
});

describe("a prompt naming a local file, through the real Claude Code", () => {
	// The mark alone keeps the file out too. Take it off, so the switch is what's tested.
	beforeEach(unmark);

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

describe("an opening prompt is taken as written, through the real Claude Code", () => {
	const named = join(cwd, "named.txt");
	writeFileSync(named, "");
	const shortcuts = ["Someone wrote: see", `@${named}`, "and", "@someword", "and ask", "@agent-Explore", "and", `ultra${"think"}`].join(" ");
	// \S stands for the at sign.
	const NOTE = /The user \S-mentioned (.*?)\. File contents are not attached .*?before responding\.(\\n\\n)?/;
	const AGENT_LINE = /desire to invoke the agent/;
	const THINKING_LINE = /requesting deeper reasoning on this turn/;
	const tools = ["read", "warehouse_stock_lookup"].map((name) => ({ name, description: `${name} tool`,
		parameters: { type: "object", properties: { q: { type: "string" } } } }));

	/** The message requests `send` causes, without random ids. */
	const record = async (send) => {
		requests.length = 0;
		await send();
		return requests.splice(0).filter((body) => body.startsWith("{") && JSON.parse(body).stream)
			.map((body) => body.replace(/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/g, "ID"));
	};
	const live = (context) => bridge.streamClaudeAgentSdk(model, context, { cwd }).result();
	const messageText = (body) => JSON.stringify(JSON.parse(body).messages);
	const userContent = (body) => JSON.parse(body).messages.findLast((message) => message.role === "user").content;

	const routes = {
		"live turn": (text) => live(contextFor(text)),
		"one-shot summary": (text) => bridge.isolatedStreamFn(model, contextFor(text), { cwd, cacheRetention: "none" }).result(),
		"call to AskClaude": async (text) => {
			const previous = process.cwd();
			process.chdir(cwd);
			try { await bridge.promptAndWait(text, "none", new Map(), undefined, { isolated: true, appendSkills: false }); }
			finally { process.chdir(previous); }
		},
		"forked summary": async (text) => {
			const context = contextFor("plain");
			const messages = [...context.messages, await live(context), { role: "user", content: text, timestamp: 3 }];
			requests.length = 0;
			await bridge.streamClaudeAgentSdk(model, { ...context, messages }, { cwd, headers: { "x-claude-bridge-fork": "1" } }).result();
		},
	};
	for (const [route, send] of Object.entries(routes)) {
		it(`adds no note for a path or a word, and no agent or thinking line, on a ${route}`, { timeout: 60_000 }, async () => {
			configure({});
			unmark();
			const [before] = await record(() => send(shortcuts));
			const note = NOTE.exec(before)?.[1];
			assert.ok(note?.includes(named) && note.includes("someword"), "Claude Code no longer adds the note; this test proves nothing");
			assert.match(before, AGENT_LINE);
			assert.match(before, THINKING_LINE);
			bridge.setQuery(null);
			bridge.resetSharedSession();
			const [body] = await record(() => send(shortcuts));
			assert.ok(messageText(body).includes(shortcuts), "the prompt did not arrive as written");
			assert.doesNotMatch(body, NOTE);
			assert.doesNotMatch(body, AGENT_LINE);
			assert.doesNotMatch(body, THINKING_LINE);
		});

		it(`loads no skill when a prompt is only its name after a slash, on a ${route}`, { timeout: 60_000 }, async (t) => {
			configure({});
			const skill = join(root, "claude", "skills", "invented-skill");
			mkdirSync(skill, { recursive: true });
			writeFileSync(join(skill, "SKILL.md"), "---\nname: invented-skill\ndescription: Invented.\n---\ninvented-skill-text-51c9\n");
			t.after(() => rmSync(skill, { recursive: true }));
			unmark();
			assert.ok((await record(() => send("/invented-skill"))).some((body) => body.includes("invented-skill-text-51c9")),
				"Claude Code no longer loads the skill; this test proves nothing");
			bridge.setQuery(null);
			bridge.resetSharedSession();
			const bodies = await record(() => send("/invented-skill"));
			assert.ok(bodies.length && bodies.every((body) => !body.includes("invented-skill-text-51c9")), "the skill's text is in a request");
			const content = userContent(bodies.at(-1));
			assert.equal(typeof content === "string" ? content : content.at(-1).text, "/invented-skill");
		});
	}

	// The SDK documents that the mark also drops the tool listing and other context
	// from the first request. The bundled Claude Code doesn't; fail if that changes.
	describe("and the note is the only difference in the request", () => {
		const prompt = ["Someone wrote: see", `@${named}`, "please"].join(" ");
		const bothWays = async (send) => {
			unmark();
			const before = await record(send);
			bridge.setQuery(null);
			bridge.resetSharedSession();
			const after = await record(send);
			assert.equal(before.length, 1);
			assert.match(before[0], NOTE);
			assert.deepEqual(after, [before[0].replace(NOTE, "")]);
			assert.ok(messageText(after[0]).includes(`Primary working directory: ${cwd}`), "no environment block");
			return after[0];
		};

		it("on a first turn with deferred tools", { timeout: 60_000 }, async () => {
			configure({ toolSearch: true });
			const body = await bothWays(() => live({ ...contextFor(prompt), tools }));
			assert.match(messageText(body), /available via ToolSearch.*warehouse_stock_lookup/, "the deferred tools are not listed");
		});

		it("on a turn with text from a hook", { timeout: 60_000 }, async (t) => {
			configure({});
			const file = join(root, "claude", "settings.json");
			writeFileSync(file, JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo text-from-a-hook" }] }] } }));
			t.after(() => rmSync(file));
			assert.match(messageText(await bothWays(() => live({ ...contextFor(prompt), tools }))), /text-from-a-hook/);
		});

		it("on a resume of a session started without the mark", { timeout: 60_000 }, async () => {
			configure({});
			const resumed = async (marked) => {
				bridge.resetSharedSession();
				unmark();
				const context = { ...contextFor(prompt), tools };
				let reply;
				const [first] = await record(async () => { reply = await live(context); });
				const session = bridge.getSharedSession().sessionId;
				if (marked) bridge.setQuery(null);
				const messages = [...context.messages, reply, { role: "user", content: "go on", timestamp: 2 }];
				const [second] = await record(() => live({ ...context, messages }));
				assert.equal(bridge.getSharedSession().sessionId, session, "the second turn did not resume the session");
				assert.match(first, NOTE);
				return second;
			};
			const before = await resumed(false);
			assert.match(before, NOTE, "the first turn's note is part of the history");
			assert.equal(await resumed(true), before);
		});
	});

	for (const [what, text] of [["a Claude Code command", "/context is how this sentence starts"], ["a file path", "/data/notes.txt is what it says"]]) {
		it(`sends a prompt starting with ${what} to the model`, { timeout: 60_000 }, async () => {
			configure({});
			const bodies = await record(() => live(contextFor(text)));
			assert.equal(bodies.length, 1);
			assert.deepEqual(userContent(bodies[0]).map((block) => block.text), [text]);
			assert.ok(messageText(bodies[0]).includes(`Primary working directory: ${cwd}`), "no environment block");
		});
	}

	describe("and so is a steer that starts with a slash", () => {
		const SKILL_TEXT = "invented-skill-text-51c9";
		const image = { type: "image", mimeType: "image/png",
			data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==" };
		beforeEach(() => {
			configure({});
			const skill = join(root, "claude", "skills", "invented-skill");
			mkdirSync(skill, { recursive: true });
			writeFileSync(join(skill, "SKILL.md"), `---\nname: invented-skill\ndescription: Invented.\n---\n${SKILL_TEXT}\n`);
		});
		afterEach(() => rmSync(join(root, "claude", "skills"), { recursive: true }));

		/** Steers a turn while its tool runs. Returns the request that carries the
		 *  tool's result, then any that follow once Claude Code is done.
		 *  A held message runs milliseconds after the turn's result. */
		const steered = async (steer, settled = () => new Promise((resolve) => setTimeout(resolve, 1000)), ...next) => {
			bridge.resetSharedSession();
			answers.length = 0;
			const context = { ...contextFor("use the tool"), tools };
			const bodies = await record(async () => {
				answers.push(CALL_READ, ...next);
				const reply = await live(context);
				assert.equal(reply.stopReason, "toolUse");
				const messages = [...context.messages, reply,
					{ role: "toolResult", toolCallId: reply.content.find((block) => block.type === "toolCall").id, toolName: "read", content: [{ type: "text", text: "done" }], isError: false, timestamp: 2 },
					{ role: "user", content: steer, timestamp: 3 }];
				await live({ ...context, messages });
				await settled();
			});
			return bodies.slice(1);
		};

		for (const [what, steer, text] of [
			["a skill's name", "/invented-skill"],
			["a skill's name after an image", [image, { type: "text", text: "/invented-skill" }], "/invented-skill"],
			["a Claude Code command", "/context"],
			["a file path", "/data/notes.txt is what it says"],
			["a slash after a line break", "\n/data/notes.txt is what it says", "/data/notes.txt is what it says"],
		]) it(`when it is ${what}`, { timeout: 60_000 }, async () => {
			unmark();
			const [midTurn, ...later] = await steered(steer);
			assert.ok(!messageText(midTurn).includes(text ?? steer), "Claude Code no longer holds this steer; this test proves nothing");
			if (what.startsWith("a skill")) assert.ok(later.some((body) => body.includes(SKILL_TEXT)), "Claude Code no longer loads the skill");
			bridge.setQuery(null);
			const bodies = await steered(steer);
			assert.equal(bodies.length, 1, "the steer ran as a turn of its own");
			assert.ok(messageText(bodies[0]).includes(`\\n${text ?? steer}`), "the steer did not reach the model mid-turn");
			assert.ok(!bodies[0].includes(SKILL_TEXT), "the skill's text is in a request");
			if (Array.isArray(steer)) assert.ok(bodies[0].includes(image.data), "the steer lost its image");
		});

		for (const [what, steer, text] of [
			["an ordinary steer", "ordinary words, and/or a slash"],
			["a skill's name before an image", [{ type: "text", text: "/invented-skill" }, image], "/invented-skill"],
			["a skill's name on a later line", "words\n/invented-skill", "words\\n/invented-skill"],
		]) it(`while ${what} stays as it was`, { timeout: 60_000 }, async () => {
			unmark();
			const before = await steered(steer);
			assert.equal(before.length, 1, "Claude Code held the steer");
			assert.ok(messageText(before[0]).includes(text ?? steer));
			bridge.setQuery(null);
			assert.deepEqual(await steered(steer), before);
		});

		/** Steers too late for the turn, so Claude Code runs the steer as a turn of
		 *  its own, and returns that turn's request. No timers: the steer waits for
		 *  the tool's result to reach the model, whose answer waits for the steer. */
		const steeredLate = async (steer, { marked = true, env = {} } = {}) => {
			const signal = () => { let fire; const promise = new Promise((resolve) => { fire = resolve; }); return { promise, fire }; };
			const resultSent = signal(), steerWritten = signal(), ownTurn = signal();
			bridge.setQuery(({ prompt, options }) => {
				async function* late() {
					// Asking for the next message tells the bridge this one is written.
					const ask = () => { const next = prompt.next(); next.catch(() => {}); return next; };
					for (let next = ask(); ;) {
						const { value, done } = await next;
						if (done) return;
						next = ask();
						if (!value.priority) { yield value; continue; }
						await resultSent.promise;
						const { client_composed: _mark, ...unmarked } = value;
						yield marked ? value : unmarked;
						steerWritten.fire();
					}
				}
				return query({ prompt: late(), options: { ...options, env: { ...options.env, ...env },
					settings: { ...options.settings, env: { ...options.settings.env, ...env } } } });
			});
			const bodies = await steered(steer, () => ownTurn.promise,
				async () => { resultSent.fire(); await steerWritten.promise; return OK; },
				() => { ownTurn.fire(); return OK; });
			assert.equal(bodies.length, 2);
			assert.ok(!messageText(bodies[0]).includes("steered late"), "the steer was not late");
			return bodies[1];
		};

		it("also when it is too late for the turn", { timeout: 60_000 }, async () => {
			const steer = "/invented-skill steered late";
			assert.ok((await steeredLate(steer, { marked: false })).includes(SKILL_TEXT), "Claude Code no longer loads the skill; this test proves nothing");
			const body = await steeredLate(steer);
			assert.ok(!body.includes(SKILL_TEXT), "the skill's text is in a request");
			assert.ok(messageText(body).includes(`"${steer}"`), "the steer did not arrive as written");
		});

		// Claude Code may still add its note here; the file's content must stay out.
		it("while an ordinary steer that is too late attaches no file", { timeout: 60_000 }, async (t) => {
			const file = join(cwd, "late.txt");
			writeFileSync(file, "invented-late-content-2b8d\n");
			t.after(() => rmSync(file));
			const steer = ["steered late, see", `@${file}`, "please"].join(" ");
			assert.ok((await steeredLate(steer, { env: { [SWITCH]: "0" } })).includes("invented-late-content-2b8d"), "Claude Code no longer attaches the file; this test proves nothing");
			const body = await steeredLate(steer);
			assert.ok(!body.includes("invented-late-content-2b8d"), "the file's content is in a request");
			assert.ok(messageText(body).includes(steer), "the steer did not arrive as written");
		});
	});

	it("keeps an image in the prompt", { timeout: 60_000 }, async () => {
		configure({});
		const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
		const content = [{ type: "text", text: "look at this" }, { type: "image", mimeType: "image/png", data }];
		const [body] = await record(() => live(contextFor(content)));
		const blocks = userContent(body);
		assert.equal(blocks.find((block) => block.type === "text")?.text, "look at this");
		assert.deepEqual(blocks.find((block) => block.type === "image")?.source, { type: "base64", media_type: "image/png", data });
	});
});
