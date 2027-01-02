import { calculateCost, StringEnum, type AssistantMessage, type AssistantMessageEventStream, type Context, type ImageContent, type Model, type SimpleStreamOptions, type TextContent, type Tool, type UserMessage } from "@earendil-works/pi-ai";
import * as piAi from "@earendil-works/pi-ai";
import { getModels } from "@earendil-works/pi-ai/compat";
import { buildSessionContext, compact, convertToLlm, serializeConversation, generateBranchSummary, keyHint, type BranchSummaryResult, type BuildSystemPromptOptions, type CompactionEntry, type ExtensionAPI, type ExtensionContext, type SessionBeforeCompactEvent, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { BASE_URL_VAR, connectionHint, parseBaseUrl, withBaseUrl } from "./base-url.js";
import { query as agentQuery, type EffortLevel, type HookCallback, type Options, type SDKMessage, type SettingSource } from "@anthropic-ai/claude-agent-sdk";
import type { Base64ImageSource, ContentBlockParam } from "@anthropic-ai/sdk/resources";
import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import { createSession, deleteSession, getSessionPath, openSession, repairToolPairing } from "cc-session-io";
import { createHash } from "crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";
import { PROVIDER_ID, messageContentToText, convertPiMessages } from "./convert.js";
import { applyLongContext, buildModels, claudeCodeModelId, type LongContextSettings, resolveModel as _resolveModel, withSupplementalModels } from "./models.js";
import { MCP_SERVER_NAME, MCP_TOOL_PREFIX, renderSkillsBlock } from "./skills.js";
import { SummaryText } from "./summary-text.js";
import { verifyWrittenSession as _verifyWrittenSession } from "./session-verify.js";
import { extractAllToolResults as _extractAllToolResults, type McpResult } from "./extract-tool-results.js";
import { QueryContext, ctx } from "./query-state.js";
import { makePromptStream, userMessage, type PromptStream } from "./prompt-stream.js";
import { claudeCodeSettings, globalConfigPath, loadConfig, markStartupNoticeShown, type Config } from "./config.js";
import { applyCacheTtl, resolveCacheTtl, withoutCacheTtlOverride, type CacheTtlResolution } from "./cache-ttl.js";
import { TOOL_SEARCH_TOOL, toolSearchPlan, toolSearchQueryOptions, type ToolSearchPlan } from "./tool-search.js";
import { ProviderEnvResolver, type ProviderEnv } from "./provider-env.js";
import {
	collectPromptSkills,
	findBaseSystemPromptLengths,
	isExactPartPermutation,
	projectPromptCapture,
	PromptCaptures,
} from "./prompt-capture.js";
import {
	isPromptCaptureCarrier,
	loadPromptCaptures,
	prunePromptCaptures,
	savePromptCaptures,
	type PromptCaptureCarrier,
	type WakePrompt,
} from "./prompt-capture-store.js";
import { collectCarriedAttachments, placeCarriedAttachments, type CarriedAttachment } from "./attachments.js";
import { createToolServer, type McpToolDef } from "./mcp-server.js";
import { forgetSessionCwd, rememberSessionCwd, rememberSummarySession, sessionCwdFor, summarySessionFor } from "./session-cwd.js";
import { FORK_REQUEST_HEADER, carryFileOps, fileOperations, isForkRequest, keptStart, summaryInstruction } from "./fork-summary.js";
import { buildActionSummary, type ToolCallState } from "./askclaude-ui.js";
import { nonSystemMessages, toBridgeContext, transcriptPromptParts } from "./transcript.js";
import { prefixDigest } from "./history-digest.js";
import { rateLimitResponse } from "./rate-limit.js";
import { WAKE_RECOVERY_PROMPT, WakeRecoveryBoundary } from "./wake-dispatch.js";
export { WAKE_RECOVERY_PROMPT } from "./wake-dispatch.js";
const wakeRecoveryBoundary = new WakeRecoveryBoundary();

// Compat (#2): use factory if available (pi-ai ≥0.66), else fall back to constructor (gsd-pi etc.)
const _piAi = piAi as any;
const newAssistantMessageEventStream: () => AssistantMessageEventStream =
	typeof _piAi.createAssistantMessageEventStream === "function"
		? _piAi.createAssistantMessageEventStream
		: () => new _piAi.AssistantMessageEventStream();

// --- Debug logging ---
// CLAUDE_BRIDGE_DEBUG=1 enables debug logging to ~/.pi/agent/claude-bridge.log

const DEBUG = process.env.CLAUDE_BRIDGE_DEBUG === "1";
const DEBUG_LOG_PATH = process.env.CLAUDE_BRIDGE_DEBUG_PATH || join(homedir(), ".pi", "agent", "claude-bridge.log");
const DIAG_LOG_PATH = join(homedir(), ".pi", "agent", "claude-bridge-diag.log");

// CLAUDE_BRIDGE_RECORD_STREAM=<path> appends every SDK message consumeQuery sees,
// one JSON object per line. Used by tests/lib/record-sdk-streams.mjs to capture
// replay fixtures, so unit tests assert against message shapes Claude Code really
// emitted rather than ones we imagined.
const RECORD_STREAM_PATH = process.env.CLAUDE_BRIDGE_RECORD_STREAM;

// Applied to every Claude Code subprocess the bridge spawns — provider, AskClaude
// and the compact summary. One place, so a guard is added once rather than three
// times, and so a missing one is visible.
//
// - ENABLE_CLAUDEAI_MCP_SERVERS=0: keep the user's claude.ai-connected MCP servers
//   out of a pi session, which serves its own tools.
// - DISABLE_AUTO_COMPACT=1: pi owns compaction; CC compacting its own copy would
//   diverge from pi's history, which is the source of truth for every rebuild.
// - CLAUDE_CODE_DISABLE_FILE_MENTIONS=1: text in a prompt can name local files, and
//   CC attaches a named file by itself, with no tool call. Prompts quote text from
//   elsewhere, so that text could pull a local file into the conversation. Pi has
//   its own way to attach files. query() repeats this one in the inline settings.
const CC_CHILD_ENV = {
	ENABLE_CLAUDEAI_MCP_SERVERS: "0",
	DISABLE_AUTO_COMPACT: "1",
	CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
} as const;

/** Defaults precede provider.env; safety controls are applied separately. */
function inheritedChildEnv(): NodeJS.ProcessEnv {
	return {
		// The per-process TTL override is this Pi's alone; a child gets the TTL
		// only through cacheTtlEnv().
		...withoutCacheTtlOverride(process.env),
		CLAUDE_CODE_MAX_RETRIES: process.env.CLAUDE_CODE_MAX_RETRIES ?? "15",
	};
}

/** This process's cache TTL, from the config value and a pid-bound override.
 *  An override that doesn't apply is logged once with the reason. */
function resolveProcessCacheTtl(configValue: unknown): CacheTtlResolution {
	const resolution = resolveCacheTtl(configValue, process.env, process.pid);
	if (resolution.ignored) debugOnce(`provider: ignoring the CLAUDE_BRIDGE_CACHE_TTL override: ${resolution.ignored}`);
	return resolution;
}

/** For spawns that take no TTL from config (compact one-shot, AskClaude): an
 *  active override still decides the child's TTL; otherwise the env is unchanged. */
function withCacheTtlOverride(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return applyCacheTtl(env, resolveProcessCacheTtl(undefined), false).env;
}

// Sent as an ordinary prompt by a mid-turn continuation query (see
// midTurnContinuation). Resuming a transcript whose tail is a tool_result
// carrier, Claude Code materializes a synthetic "Continue from where you left
// off." / "No response requested." exchange and waits for a prompt on stdin
// (pinned in tests/int-cc-contracts.mjs); this prompt continues the work after it.
// Not CLAUDE_CODE_RESUME_INTERRUPTED_TURN: with that flag Claude Code runs the
// resumed turn before it reads the SDK's initialize request, which is what
// carries Pi's system prompt, so the turn ran on Claude Code's default prompt and
// the resumed session kept that prompt for every later turn. Pi's instructions
// were gone and the whole cached prefix was written again.
// A tool result no query of this process was parked on (a restart, a crash, a
// stall): the turn goes on from history that ends at the result. From upstream #174.
const CONTINUE_AFTER_RESUME_PROMPT =
	"[Your session was interrupted and resumed. What precedes this ends with the tool result "
	+ "you were waiting for. Continue the task from there.]";
const MID_TURN_RESUME_PROMPT = "Pi compacted this conversation's history to free context. Nothing new was asked: the tool results above are the latest state of the turn in progress. Continue that work from them now, taking the next step rather than describing it.";

// Pi owns context files on the provider path, so Claude Code must not load its
// own on top: otherwise project CLAUDE.md/AGENTS.md files arrive twice, and
// ~/.claude/CLAUDE.md — a user persona written for a harness that is not the
// one running — arrives at all, stamped "These instructions OVERRIDE any default
// behavior" and outranking Pi's own AGENTS.md.
//
// Excludes rather than settingSources: the source gate that suppresses CLAUDE.md
// is the same one that reads settings.json, where Bedrock/Vertex users keep
// `env` and `apiKeyHelper`. Patterns are matched with picomatch against absolute
// paths; the filename globs cover user, ancestor, project and .claude/ copies,
// while rules need their own. Managed/policy memory is not excludable by design.
const CLAUDE_MD_EXCLUDES = ["**/CLAUDE.md", "**/AGENTS.md", "**/.claude/rules/**"];

// Ensure log directories exist when debug is enabled
if (DEBUG) {
	try {
		mkdirSync(dirname(DEBUG_LOG_PATH), { recursive: true });
		mkdirSync(dirname(DIAG_LOG_PATH), { recursive: true });
	} catch {
		// If directory creation fails, debug functions will throw on first use
	}
}

// Unique per module evaluation — confirms whether subagents share module state
const moduleInstanceId = Math.random().toString(36).slice(2, 8);

function debug(...args: unknown[]) {
	if (!DEBUG) return;
	const ts = new Date().toISOString();
	const fmt = (a: unknown): string => {
		if (typeof a === "string") return a;
		if (a instanceof Error) return `${a.name}: ${a.message}${a.stack ? "\n" + a.stack : ""}`;
		return JSON.stringify(a);
	};
	const msg = args.map(fmt).join(" ");
	appendFileSync(DEBUG_LOG_PATH, `[${ts}] [${moduleInstanceId}] ${msg}\n`);
}

// For conditions that hold for the life of the process, logged once each.
const debuggedOnce = new Set<string>();
function debugOnce(line: string) {
	if (debuggedOnce.has(line)) return;
	debuggedOnce.add(line);
	debug(line);
}

const baseUrl = parseBaseUrl(process.env[BASE_URL_VAR]);
if (baseUrl) debug(`provider: using ${baseUrl} from ${BASE_URL_VAR}`);

// Per-query CLI debug capture. When CLAUDE_BRIDGE_DEBUG=1, ask the Claude Code
// CLI subprocess to write its own debug log to a file we choose, and also
// forward its stderr into our debug stream. Drops straight into the real SDK's
// Options — see @anthropic-ai/claude-agent-sdk sdk.d.ts:1245 (debug, debugFile,
// stderr). Without this, CC's internal view of the world is invisible to us
// and "No conversation found" / empty-error reports are unactionable.
let nextCliDebugSeq = 1;
function makeCliDebugOptions(tag: string, envConfigured = false): { debug?: boolean; debugFile?: string; stderr?: (data: string) => void } {
	// Subprocess debug/stderr can contain credentials. Never collect it in env mode.
	if (!DEBUG || envConfigured) return {};
	const seq = nextCliDebugSeq++;
	const ts = new Date().toISOString().replace(/[:.]/g, "-");
	const logDir = join(dirname(DEBUG_LOG_PATH), "cc-cli-logs");
	try { mkdirSync(logDir, { recursive: true }); } catch { /* ignore */ }
	const debugFile = join(logDir, `${ts}-${tag}-${seq}.log`);
	debug(`cli-debug: ${tag} #${seq} → ${debugFile}`);
	return {
		debug: true,
		debugFile,
		stderr: (data: string) => {
			for (const line of data.split(/\r?\n/)) {
				if (line) debug(`[cli-stderr ${tag}#${seq}] ${line}`);
			}
		},
	};
}

/** Unconditional diagnostic dump — for "should never happen" paths */
function diagDump(label: string, data: Record<string, unknown>) {
	const ts = new Date().toISOString();
	const entry = { ts, moduleInstanceId, label, ...data };
	appendFileSync(DIAG_LOG_PATH, JSON.stringify(entry) + "\n");
	debug(`DIAG: ${label} (see ${DIAG_LOG_PATH})`);
}

// --- Constants ---

// Global key to prevent re-registration of the provider across module reloads.
//
// Extensions like pi-subagents spawn a subagent and it loads this module
// On session_shutdown (including /reload), clearSession() resets this so a fresh
// registration can occur for the next session.
const ACTIVE_STREAM_SIMPLE_KEY = Symbol.for("claude-bridge:activeStreamSimple");
// pi.events channel for each live API response: { ttl, sessionId, model, at }.
// The live conversation's cache expires at `at` + ttl. A forked summary reads
// that cache but announces nothing, so it never moves the expiry.
const CACHE_CHANNEL = "claude-bridge:cache";
let emitPiEvent: ((channel: string, data: unknown) => void) | undefined;
// pi.events channel answering `claude-bridge:capabilities?` (see announceCapabilities).
const CAPABILITIES_CHANNEL = "claude-bridge:capabilities";

// Claude Code's own builtin tools, for the AskClaude path where CC really runs
// them. The provider path never sees these — it starts CC with `tools: []`.
const SDK_TO_PI_TOOL_NAME: Record<string, string> = {
	read: "read", write: "write", edit: "edit", bash: "bash",
};

// MODELS is buildModels(getModels("anthropic")) — projection kept in models.js.
const catalog = withSupplementalModels(getModels("anthropic"));
const MODELS = buildModels(catalog);
let providerSettings: NonNullable<Config["provider"]> = {};
const providerEnvResolver = new ProviderEnvResolver();
let longContextSettings: LongContextSettings = { plan: "pro", longContextExtraUsage: false };

function resolveModel(input: string) {
	return _resolveModel(MODELS, input);
}

// --- Error handling ---

function errorMessage(err: unknown): string {
	return connectionHint(rawErrorMessage(err), baseUrl);
}

function rawErrorMessage(err: unknown): string {
	if (err instanceof Error) return err.message;
	if (err && typeof err === "object") {
		const obj = err as Record<string, unknown>;
		if (typeof obj.message === "string") return obj.message;
		if (typeof obj.error === "string") return obj.error;
		try { return JSON.stringify(err); } catch {}
	}
	return String(err);
}

// AskClaude mode presets — controls which CC tools are blocked per mode.
// Only block tools that can't work (no pi TUI for user interaction).
// Other CC tools (Agent, SendMessage, RemoteTrigger, Tasks, etc.) are intentionally not blocked.
const ASKCLAUDE_ALWAYS_BLOCKED = [
	"AskUserQuestion", "EnterPlanMode", "ExitPlanMode",
	"ToolSearch", // probes for blocked tools, wastes tokens
	"ScheduleWakeup", // no harness to fire wakeup from inside a delegated subagent
];
const MODE_DISALLOWED_TOOLS: Record<string, string[]> = {
	full: [
		...ASKCLAUDE_ALWAYS_BLOCKED,
	],
	read: [
		...ASKCLAUDE_ALWAYS_BLOCKED,
		"Write", "Edit", "Bash", "NotebookEdit",
		"EnterWorktree", "ExitWorktree", "CronCreate", "CronDelete", "TeamCreate", "TeamDelete",
	],
	none: [
		...ASKCLAUDE_ALWAYS_BLOCKED,
		"Read", "Write", "Edit", "Glob", "Grep", "Bash", "Agent",
		"NotebookEdit", "EnterWorktree", "ExitWorktree",
		"CronCreate", "CronDelete", "TeamCreate", "TeamDelete",
		"WebFetch", "WebSearch",
	],
};

// --- Session persistence ---

interface SessionState {
	sessionId: string;
	cursor: number;
	cwd: string;
	// Force the next syncSharedSession call down the REBUILD path. Set when
	// pi has mutated its messages array out from under us (compact, tree
	// navigation) or after an abort left the JSONL in an indeterminate state.
	// REBUILD wipes and rewrites the file to match pi's current history.
	needsRebuild?: boolean;
	// Set ONLY after an abort. The killed CC subprocess may still be flushing
	// a late "[Request interrupted by user]" record to the session JSONL.
	// Reusing the same sessionId/path would race that orphan write into our
	// fresh file and break CC's parent-uuid chain on the next resume. When
	// this flag is set, REBUILD takes a fresh UUID and skips deleteSession
	// so the orphan writes land on a dead inode. Compact/tree do NOT set
	// this — there's no concurrent CC writer during those events, so
	// in-place rebuild (preserve UUID, deleteSession + createSession) is safe.
	forceRotate?: boolean;
	// Digest of the Pi history [0..cursor) this session was built or advanced
	// from (history-digest.ts). Absent when that history was not in hand, which
	// falls back to the count-only check.
	prefix?: string;
	// Saved history rewrites (context_edit and compaction entries) on Pi's branch
	// when this session was built or advanced; see persistedRewriteEpoch.
	epoch?: string;
	// uuid of the last assistant record Claude Code wrote to this transcript.
	tail?: string;
	// Another process's transcript, adopted at startup (see adoptPersistedSession).
	// Resumes fork it into a session of our own, and a rebuild never deletes it.
	fork?: boolean;
}

/**
 * Claude Code's `@file` expansions from the session about to be replaced.
 *
 * Must be called before `deleteSession`, which wipes the file they live in —
 * reading after it yields nothing, with no error to notice.
 */
function readCarriedAttachments(sessionId: string, cwd: string): CarriedAttachment[] {
	try {
		const previous = openSession({ sessionId, projectPath: cwd, claudeDir: process.env.CLAUDE_CONFIG_DIR });
		return collectCarriedAttachments(previous.records);
	} catch (error) {
		// A post-abort rebuild reads a file the killed CC subprocess may have been
		// midway through writing, and cc-session-io parses each line with a bare
		// JSON.parse, so a truncated last line throws. Throwing here would turn a
		// lost attachment into a failed turn; carrying none is exactly what happened
		// before this existed, so the failure mode is bounded by the status quo.
		debug(`WARNING: could not read attachments from session ${sessionId.slice(0, 8)}:`, error);
		return [];
	}
}

let sharedSession: SessionState | null = null;

/** What the top-level conversation's latest fresh query sent Claude Code, minus
 *  what is per-spawn (env, MCP server instance, hooks, resume). A forked summary
 *  re-sends exactly this, so it reads the live conversation's prompt cache:
 *  tools sit first in the cached prefix, and a change of thinking settings
 *  invalidates the cached messages. */
interface ForkShape {
	cwd: string;
	options: Omit<NonNullable<Parameters<typeof query>[0]["options"]>, "env" | "mcpServers" | "hooks" | "resume" | "forkSession" | "debug" | "debugFile" | "stderr">;
	envConfig: ProviderEnv | undefined;
	/** Variables the live query added over the resolved provider env (tool search). */
	envOverlay: Record<string, string>;
	/** The live query's cache TTL resolution, applied the same way to the fork. */
	cacheTtl: CacheTtlResolution;
	providerEnvSetsTtl: boolean;
	/** The tool list the live query's MCP server declared, without handlers. */
	toolDefs: ToolDef[];
}
let forkShape: ForkShape | null = null;

// Convert pi messages to Anthropic API format for session import.
// Lossy: only text, thinking and toolCall blocks survive, and thinking only when
// Claude Code itself minted the signature. An assistant message whose blocks all
// filter out keeps its slot with a placeholder, since dropping it can create a
// tool_result with no preceding tool_use. A turn aborted before anything streamed
// is dropped instead — it never had content, and inventing one diverges from the
// prefix Claude Code cached.
function convertAndImportMessages(
	session: ReturnType<typeof createSession>,
	messages: Context["messages"],
	customToolNameToSdk?: Map<string, string>,
	carried?: readonly CarriedAttachment[],
): void {
	const { anthropicMessages, sanitizedIds, dropped } = convertPiMessages(messages, customToolNameToSdk);

	debug(`convertAndImportMessages: ${messages.length} pi msgs → ${anthropicMessages.length} anthropic msgs`);
	debug(`convertAndImportMessages: imported roles:`, anthropicMessages.map((m, i) => {
		const c = m.content;
		if (typeof c === "string") return `[${i}]${m.role}:text`;
		if (Array.isArray(c)) return `[${i}]${m.role}:${(c).map((b) => b.type).join("+")}`;
		return `[${i}]${m.role}:?`;
	}).join(" "));
	// The roles line above shows only what survived, so a stripped block is
	// indistinguishable there from one that never existed. Name the losses.
	const droppedParts = [
		dropped.thinking ? `${dropped.thinking} thinking (${[...dropped.providers].sort().join(", ")})` : "",
		dropped.abortedTurns ? `${dropped.abortedTurns} aborted turn(s)` : "",
		...[...dropped.other].map(([type, n]) => `${n} ${type}`),
	].filter(Boolean);
	if (droppedParts.length > 0) {
		debug(`convertAndImportMessages: dropped ${droppedParts.join(", ")}`);
	}
	if (sanitizedIds.size > 0) {
		debug(`convertAndImportMessages: sanitized ${sanitizedIds.size} tool IDs:`,
			[...sanitizedIds.entries()].map(([orig, clean]) => orig === clean ? orig : `${orig}→${clean}`).join(", "));
	}
	// Pre-repair for debug logging; importMessages also repairs internally (idempotent).
	const repaired = repairToolPairing(anthropicMessages);
	if (repaired.length !== anthropicMessages.length) {
		debug(`convertAndImportMessages: repairToolPairing ${anthropicMessages.length} → ${repaired.length} msgs`);
	}
	// Placement runs against the repaired array because that is the index space
	// importMessages reads. Attachments are links in CC's uuid chain, so they have
	// to be written in order with the messages, not appended afterwards.
	const placed = carried?.length
		? placeCarriedAttachments(carried, repaired as unknown as { role: string; content: unknown }[])
		: undefined;
	if (placed?.skipped.length) {
		debug(`convertAndImportMessages: dropped ${placed.skipped.length} carried attachment(s): ${placed.skipped.join("; ")}`);
	}
	if (placed?.attachments.length) {
		debug(`convertAndImportMessages: carrying ${placed.attachments.length} attachment(s) across the rebuild`);
	}
	if (repaired.length) {
		session.importMessages(repaired, placed?.attachments.length ? { attachments: placed.attachments } : undefined);
	}
}

// Pi doesn't pass tool results directly — it appends them to the context and calls
// the provider again. Thin wrapper over extract-tool-results.js that adds per-turn
// debug logging at the extraction boundary.
function extractAllToolResults(context: Context): McpResult[] {
	const { results, stopIdx } = _extractAllToolResults(context.messages as unknown as Array<{ role: string; [key: string]: unknown }>);
	debug(`extractAllToolResults: ${results.length} results from ${context.messages.length} msgs, stopped at index ${stopIdx}`);
	debug(`extractAllToolResults: all msg roles:`, context.messages.map((m, i) => `[${i}]${m.role}`).join(" "));
	for (let r = 0; r < results.length; r++) {
		debug(`extractAllToolResults: result[${r}] id=${results[r].toolCallId}${results[r].isError ? " ERROR" : ""} preview:`, JSON.stringify(results[r].content).slice(0, 150));
	}
	return results;
}

/** Index of the first message of the current user turn — the trailing run of
 *  user messages that has not been written into the Claude Code session yet.
 *  Equals messages.length when the last message is not a user message.
 *
 *  Single source of truth for the history/prompt split: everything before this
 *  index is replayed as session history, everything from it onward becomes the
 *  prompt. Deriving both halves from one index is what keeps a message from
 *  landing in both — an extension appending a display-only user message after
 *  the real one (see issue #34) makes the turn longer than one message. */
function turnStart(messages: Context["messages"]): number {
	return wakeRecoveryBoundary.turnStart(messages);
}

/** Extract the current user turn as a prompt string. Returns null if the last message is not a user message. */
function extractUserPrompt(messages: Context["messages"]): string | null {
	const turn = messages.slice(turnStart(messages)) as UserMessage[];
	if (turn.length === 0) return null;
	// Drop empties before joining so an all-empty turn still yields "" and trips
	// the caller's empty-prompt guard rather than sending bare newlines.
	return turn
		.map((m) => (typeof m.content === "string" ? m.content : messageContentToText(m.content)))
		.filter((text) => text)
		.join("\n");
}

/** Extract the current user turn as ContentBlockParam[] (preserving images).
 *  Returns null if no images — caller should fall back to string prompt. */
function extractUserPromptBlocks(messages: Context["messages"]): ContentBlockParam[] | null {
	const turn = messages.slice(turnStart(messages)) as UserMessage[];
	if (turn.length === 0) return null;

	let hasImage = false;
	const blocks: ContentBlockParam[] = [];
	for (const message of turn) {
		const content: (TextContent | ImageContent)[] = typeof message.content === "string"
			? [{ type: "text", text: message.content }]
			: message.content;
		// Off-type content violates UserMessage's contract, so fail rather than
		// degrade — but name the shape, since the cause is almost always another
		// extension appending a malformed message, not this file.
		if (!Array.isArray(content)) {
			throw new Error(
				`extractUserPromptBlocks: user message content must be a string or block array, got ${typeof content} — likely a malformed message from another extension`,
			);
		}
		for (const block of content) {
			if (block.type === "text" && block.text) {
				blocks.push({ type: "text", text: block.text });
			} else if (block.type === "image") {
				// Guard before logging: data-less image blocks do occur, and reading
				// .length off the missing field in the debug template would throw
				// before this check ever runs (template args evaluate unconditionally).
				if (!block.data || !block.mimeType) {
					debug(`image block missing data or mimeType, skipping: keys=${Object.keys(block).join(",")}`);
					continue;
				}
				debug(`image block: mimeType=${block.mimeType}, data length=${block.data.length}`);
				hasImage = true;
				blocks.push({
					type: "image",
					source: {
						type: "base64",
						media_type: block.mimeType as Base64ImageSource["media_type"],
						data: block.data,
					},
				});
			}
		}
	}
	debug(`extractUserPromptBlocks: ${turn.length} msgs in turn, ${blocks.length} blocks, types=${blocks.map((b) => b.type).join(",")}`);
	return hasImage ? blocks : null;
}

function newAssistantOutput(model: Model<any>, text: string, stopReason: AssistantMessage["stopReason"], errorMessage?: string): AssistantMessage {
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason,
		...(errorMessage ? { errorMessage } : {}),
		timestamp: Date.now(),
	};
}

function extractIsolatedSummaryPrompt(messages: Context["messages"]): string {
	if (messages.length !== 1 || messages[0].role !== "user") {
		throw new Error(
			`isolatedStreamFn: expected exactly 1 user message, got ${messages.length} ` +
			`(${messages.map((m) => m.role).join(",")})`,
		);
	}
	const promptText = extractUserPrompt(messages);
	if (!promptText) throw new Error("isolatedStreamFn: summarization prompt is empty");
	return promptText;
}

/** Failure text for an SDK result, or undefined when it succeeded. CC reports API failures
 *  (429 capacity, overload, prompt-too-long) with `is_error` on an otherwise success-shaped
 *  result; the dedicated error subtypes carry `errors` instead. */
function resultErrorText(message: SDKMessage): string | undefined {
	const failure = rawResultErrorText(message);
	return failure && connectionHint(failure, baseUrl);
}

function rawResultErrorText(message: SDKMessage): string | undefined {
	const result = message as SDKMessage & { subtype?: string; is_error?: boolean; result?: string; errors?: unknown; error?: unknown };
	if (result.subtype === "success") return result.is_error ? result.result || "Claude Code reported an error" : undefined;
	if (Array.isArray(result.errors) && result.errors.length) return result.errors.map(String).join("\n");
	if (typeof result.error === "string") return result.error;
	return `Claude Code failed: ${result.subtype ?? "unknown result"}`;
}

/** Name a failure as a rate limit when a rejection preceded it.
 *
 *  pi has no typed rate-limit error — `stopReason` is only ever `"error"` and the sole carrier
 *  is `errorMessage` — so everything that reacts to a rate limit pattern-matches that string:
 *  pi-subagents gates `fallbackModels` on a 35-pattern list, and key-rotating extensions use
 *  their own. Claude Code words a subscription limit as "You're out of extra usage · resets
 *  6:30pm", which matches none of them, so an exhausted quota reads as a fatal error and the
 *  fallback chain never runs (issue #58).
 *
 *  Leading with "Claude quota exceeded — rate limit" rather than appending keeps both phrases
 *  in any truncated render, and avoids the `<tool> failed (exit N):` shape that pi-subagents
 *  treats as a tool failure and refuses to retry. "quota exceeded" is on pi-ai's non-retryable
 *  list, which wins over its retryable "rate limit" pattern, so pi hands the rejected window
 *  straight to fallback instead of retrying a limit that resets in hours (issue #183). */
function describeRateLimitFailure(rejection: { rateLimitType?: string; resetsAt?: number }, failure: string): string {
	const kind = rejection.rateLimitType ? ` (${rejection.rateLimitType})` : "";
	const resets = rejection.resetsAt ? ` — resets ${new Date(rejection.resetsAt * 1000).toLocaleTimeString()}` : ""; // resetsAt: Unix seconds (unit undocumented in the SDK; observed)
	return `Claude quota exceeded — rate limit${kind}${resets}: ${failure}`;
}

/** Claude Code is spawned in `cwd`. When that directory is gone (a worker clone
 *  removed under a running Pi), the spawn fails with ENOENT and the Agent SDK
 *  reports it as a native binary that "failed to launch", blaming musl versus
 *  glibc. Name the real cause before spawning. */
function missingWorkingDirectory(cwd: string): Error | undefined {
	return existsSync(cwd) ? undefined : new Error(`Claude bridge: the working directory ${cwd} no longer exists, so Claude Code cannot start. `
		+ "Restart this Pi in a directory that exists, or restore the directory.");
}

// Claude's safety classifiers can stop a response (stop_reason "refusal"). On a
// provider turn Claude Code notes it and retries once; a one-shot summary has no
// retry, and its history usually holds whatever tripped the classifier, so the
// same summary on Claude will be refused again. See refusedSummaryFallback.
const SUMMARY_REFUSED = "Claude refused the compaction summary (safety classifier)";
const REFUSAL_ERROR = /can.t help with this/i;

/** One line per refusal or summary fallback, so they can be counted. Metadata only. */
function recordRefusal(entry: Record<string, unknown>): void {
	try {
		const path = join(dirname(globalConfigPath()), "claude-bridge", "refusals.jsonl");
		mkdirSync(dirname(path), { recursive: true });
		appendFileSync(path, JSON.stringify({ t: new Date().toISOString(), ...entry }) + "\n");
	} catch (error) {
		debug("refusal log: write failed", error);
	}
}

// --- Forked summary (see fork-summary.ts) ---

// Narrowed with `in`: the repo builds without strictNullChecks, where a boolean discriminant does not narrow.
type ForkSource = { sessionId: string; shape: ForkShape } | { reason: string };

/** The live Claude Code conversation a summary can fork, or why there is none.
 *  Mid-run that is the running query's own session, which a clean start or a
 *  forked resume only names in its init message. Callers still check that Pi's
 *  history is the one the transcript holds. */
function forkSource(): ForkSource {
	if (!forkShape) return { reason: "no Claude Code query has run in this process yet" };
	if (sharedSession?.needsRebuild) return { reason: "the Claude Code transcript is waiting for a rebuild" };
	const live = ctx().activeQuery !== null ? ctx().liveSessionId : null;
	const sessionId = live ?? sharedSession?.sessionId;
	if (!sessionId) return { reason: "there is no Claude Code transcript yet" };
	return { sessionId, shape: forkShape };
}

interface ForkSummaryOutcome {
	text: string;
	usage?: Record<string, number | undefined>;
	refused: boolean;
	calledTool: boolean;
	aborted: boolean;
	error?: string;
}

const FORK_TOOL_REFUSAL = "Tools are unavailable while this conversation is summarized. Write the summary instead.";

/** One summary request on a copy of the live transcript. Nothing is persisted:
 *  the copy exists only inside this Claude Code process, and the live
 *  transcript is only read. */
async function runForkedSummary(prompt: string, source: { sessionId: string; shape: ForkShape }, signal?: AbortSignal): Promise<ForkSummaryOutcome> {
	const { shape } = source;
	const resolved = shape.envConfig === undefined ? { ...inheritedChildEnv(), ...CC_CHILD_ENV }
		: await providerEnvResolver.resolve(shape.envConfig, inheritedChildEnv(), CC_CHILD_ENV, signal);
	providerEnvResolver.assertFresh(resolved);
	// The same declarations as the live query; a call is refused, never run.
	const server = createToolServer(MCP_SERVER_NAME, shape.toolDefs.map((def) => ({
		...def,
		handler: async () => ({ content: [{ type: "text" as const, text: FORK_TOOL_REFUSAL }], isError: true }),
	})));
	let gated: ReturnType<typeof query> | undefined;
	const hooks = shape.toolDefs.length
		? { UserPromptSubmit: [{ hooks: [makeToolListingGate(server.listed, async () => {
			const statuses = gated ? await gated.mcpServerStatus() : [];
			return statuses.some((s) => s.name === MCP_SERVER_NAME && s.status === "connected");
		})] }] }
		: undefined;
	const promptStream = makePromptStream();
	void promptStream.push(userMessage([{ type: "text", text: prompt }])).catch(() => {});
	const outcome: ForkSummaryOutcome = { text: "", refused: false, calledTool: false, aborted: false };
	const sdkQuery = query({
		prompt: promptStream.stream,
		options: {
			...shape.options,
			env: applyCacheTtl({ ...resolved, ...shape.envOverlay }, shape.cacheTtl, shape.providerEnvSetsTtl).env,
			...(shape.toolDefs.length ? { mcpServers: { [MCP_SERVER_NAME]: server } } : {}),
			...(hooks ? { hooks } : {}),
			resume: source.sessionId,
			forkSession: true,
			persistSession: false,
			maxTurns: 1,
			...makeCliDebugOptions("fork-summary", shape.envConfig !== undefined),
		},
	}, source.sessionId);
	gated = sdkQuery;
	const onAbort = () => {
		outcome.aborted = true;
		void sdkQuery.interrupt().catch(() => {});
		try { sdkQuery.close(); } catch {}
	};
	if (signal?.aborted) onAbort();
	else signal?.addEventListener("abort", onAbort, { once: true });
	const answer = new SummaryText();
	try {
		for await (const message of sdkQuery) {
			if (outcome.aborted) break;
			if (message.type === "system" && (message as any).subtype === "init") {
				debug(`fork summary: forked ${source.sessionId.slice(0, 8)} into ${String((message as any).session_id).slice(0, 8)}`);
			} else if (message.type === "assistant") {
				const body = (message as any).message;
				if (body?.stop_reason === "refusal") outcome.refused = true;
				answer.assistant(body);
				if (body?.content?.some((block: { type: string }) => block.type === "tool_use")) outcome.calledTool = true;
			} else if (message.type === "user") {
				answer.user();
			} else if (message.type === "result") {
				outcome.error = resultErrorText(message);
				outcome.usage = (message as unknown as { usage?: Record<string, number | undefined> }).usage;
				if (!outcome.error && message.subtype === "success") outcome.text = answer.text((message as any).result);
				promptStream.end();
			}
		}
	} finally {
		signal?.removeEventListener("abort", onAbort);
		promptStream.end();
		try { sdkQuery.close(); } catch {}
	}
	outcome.text ||= answer.text();
	if (outcome.error && REFUSAL_ERROR.test(outcome.error)) outcome.refused = true;
	const u = outcome.usage ?? {};
	debug(`fork summary: done refused=${outcome.refused} calledTool=${outcome.calledTool} aborted=${outcome.aborted} error=${outcome.error ?? "none"} `
		+ `in=${u.input_tokens ?? 0} cacheRead=${u.cache_read_input_tokens ?? 0} cacheWrite=${u.cache_creation_input_tokens ?? 0} out=${u.output_tokens ?? 0} parts=${answer.parts} textLen=${outcome.text.length}`);
	return outcome;
}

/** Pi-shaped usage for a Claude Code result's usage. */
function usageMessage(model: Model<any>, text: string, usage: Record<string, number | undefined> | undefined, stopReason: AssistantMessage["stopReason"]): AssistantMessage {
	const output = newAssistantOutput(model, text, stopReason);
	if (usage) updateUsage(output, usage, model);
	return output;
}

// Pi's SUMMARIZATION_SYSTEM_PROMPT, for a one-shot that arrives without one.
const ONE_SHOT_SUMMARY_SYSTEM_PROMPT = "You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.\n\nDo NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.";

/** A summary extension's request (`x-claude-bridge-fork: 1`): Pi's history so far
 *  plus a final user instruction. It runs on a fork of the live conversation when
 *  the history is the one Claude Code holds; otherwise as a one-shot of the
 *  serialized history, as on a bridge without fork support. It never touches the
 *  live query or the shared session. */
function forkRequestStreamFn(model: Model<any>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream {
	const stream = newAssistantMessageEventStream();
	const fail = (reason: "error" | "aborted", message: string) => {
		stream.push({ type: "error", reason, error: newAssistantOutput(model, "", reason, message) });
		stream.end();
	};
	void (async () => {
		const history = context.messages.slice(0, -1);
		const last = context.messages[context.messages.length - 1];
		const instruction = last?.role === "user" ? extractUserPrompt([last]) : "";
		if (!instruction) return fail("error", "claude-bridge: a fork request must end with a user instruction");
		const source = forkSource();
		const reason = "reason" in source ? source.reason
			: sharedPrefixChanged(history) ? "the request does not continue the live Claude Code conversation"
			: undefined;
		if (reason || "reason" in source) {
			debug(`fork request: one-shot summary instead (${reason})`);
			const conversation = serializeConversation(convertToLlm(history as Parameters<typeof convertToLlm>[0]));
			const oneShot: Context = {
				systemPrompt: context.systemPrompt ?? ONE_SHOT_SUMMARY_SYSTEM_PROMPT,
				messages: [{ role: "user", content: `<conversation>\n${conversation}\n</conversation>\n\n${instruction}`, timestamp: Date.now() }],
			};
			return forwardStream(isolatedStreamFn(model, oneShot, { ...options, cacheRetention: "none" }), stream);
		}
		let outcome: ForkSummaryOutcome;
		try {
			outcome = await runForkedSummary(instruction, source, options?.signal);
		} catch (error) {
			return fail(options?.signal?.aborted ? "aborted" : "error", errorMessage(error));
		}
		if (outcome.aborted) return fail("aborted", "Operation aborted");
		if (outcome.refused) {
			recordRefusal({ kind: "summary", session: captureSessionId, model: model.id, fork: true });
			return fail("error", SUMMARY_REFUSED);
		}
		if (outcome.error) return fail("error", outcome.error);
		const message = usageMessage(model, outcome.text, outcome.usage, outcome.calledTool ? "toolUse" : "stop");
		stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
		stream.end();
	})().catch((error) => fail("error", errorMessage(error)));
	return stream;
}

function isOneOffSummary(context: Context, options?: SimpleStreamOptions): boolean {
	return options?.cacheRetention === "none"
		&& (context.tools?.length ?? 0) === 0
		&& context.messages.length === 1 && context.messages[0].role === "user";
}

/** Reports to the call that owns the open stream, before its next event, as pi's own
 *  providers do. A failing consumer must not end the turn it is observing. */
async function reportHeldRateLimit(c: QueryContext, model: Model<any>): Promise<void> {
	const info = c.heldRateLimit;
	if (!info || !c.currentPiStream || !c.currentOnResponse) return;
	c.heldRateLimit = undefined;
	try {
		await c.currentOnResponse(rateLimitResponse(info), model);
	} catch (error) {
		debug("rate limit: onResponse failed", error);
	}
}

function isolatedStreamFn(model: Model<any>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream {
	const stream = newAssistantMessageEventStream();
	void runIsolatedSummary(model, context, options, stream);
	return stream;
}

async function runIsolatedSummary(
	model: Model<any>,
	context: Context,
	options: SimpleStreamOptions | undefined,
	stream: AssistantMessageEventStream,
): Promise<void> {
	let sdkQuery: ReturnType<typeof query> | undefined;
	let wasAborted = false;
	const onAbort = () => {
		wasAborted = true;
		void sdkQuery?.interrupt().catch(() => {});
		try { sdkQuery?.close(); } catch {}
	};

	try {
		context = toBridgeContext(context);
		const promptText = extractIsolatedSummaryPrompt(context.messages);
		const requestedCwd = (options as { cwd?: string } | undefined)?.cwd ?? sessionCwdFor(summarySessionFor(options?.signal) ?? options?.sessionId);
		// A summary reads no files, so a removed working directory need not cost the
		// compaction: run it from home, with the user-level bridge config.
		const cwd = missingWorkingDirectory(requestedCwd) ? homedir() : requestedCwd;
		if (cwd !== requestedCwd) {
			console.error(`[claude-bridge] cwd ${requestedCwd} no longer exists; running the summary from ${cwd}`);
			debug(`compact summary: cwd ${requestedCwd} no longer exists, falling back to ${cwd}`);
		}
		const compactProviderSettings = loadConfig(cwd, true).provider;
		const claudeExecutable = compactProviderSettings?.pathToClaudeCodeExecutable;
		const cliModel = claudeCodeModelId(model, longContextSettings);
		const envConfig = compactProviderSettings?.env;
		const childEnv = envConfig === undefined ? { ...inheritedChildEnv(), ...CC_CHILD_ENV }
			: await providerEnvResolver.resolve(envConfig, inheritedChildEnv(), CC_CHILD_ENV, options?.signal);
		// Same mapping as a provider turn: Pi's compaction and branch summaries pass
		// the session's thinking level.
		const effort = effortForReasoning(model, options?.reasoning);
		debug(`compact summary: spawn model=${cliModel} registeredModel=${model.id} effort=${effort ?? "default"} promptLen=${promptText.length}`);

		providerEnvResolver.assertFresh(childEnv);
		// Pi asks for no retention on one-off summaries. Nothing reads that cache
		// entry back, and writing one costs 1.25x the input price instead of 1x.
		const ttlEnv = withCacheTtlOverride(childEnv);
		const summaryEnv = options?.cacheRetention === "none" ? { ...ttlEnv, DISABLE_PROMPT_CACHING: "1" } : ttlEnv;
		sdkQuery = query({
			prompt: promptText,
			options: {
				cwd,
				env: summaryEnv,
				// The user and project settings, as a live turn loads them: a host may keep its only credential
				// there (`apiKeyHelper` and `env` in ~/.claude/settings.json), and with no sources the summary child
				// started logged out while turns worked (fleet-issue #174, the shitrats-mac-mini person sessions).
				// The same excludes as a turn keep CLAUDE.md and AGENTS.md out.
				settings: { autoMemoryEnabled: false, claudeMdExcludes: CLAUDE_MD_EXCLUDES },
				tools: [],
				strictMcpConfig: true,
				settingSources: ["user", "project"] as SettingSource[],
				skills: [],
				persistSession: false,
				systemPrompt: context.systemPrompt,
				model: cliModel,
				maxTurns: 1,
				...(effort ? { effort } : {}),
				...(claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {}),
				...makeCliDebugOptions("compact-summary", envConfig !== undefined),
			},
		});

		if (options?.signal) {
			if (options.signal.aborted) onAbort();
			else options.signal.addEventListener("abort", onAbort, { once: true });
		}

		const answer = new SummaryText();
		let finalText = "";
		let errorText: string | undefined;
		let resultUsage: Record<string, number | undefined> | undefined;
		let firstEventLogged = false;
		let refused = false;

		for await (const message of sdkQuery) {
			if (!firstEventLogged) {
				debug(`compact summary: first event type=${message.type}`);
				firstEventLogged = true;
			}
			if (wasAborted) break;

			if (message.type === "assistant") {
				if ((message as any).message?.stop_reason === "refusal") refused = true;
				answer.assistant((message as any).message);
			} else if (message.type === "user") {
				answer.user();
			} else if (message.type === "result") {
				logServedContextWindow("compact summary", message, model);
				errorText = resultErrorText(message);
				resultUsage = (message as unknown as { usage?: Record<string, number | undefined> }).usage;
				if (!errorText && message.subtype === "success") finalText = answer.text(message.result);
			}
		}

		if (wasAborted) {
			const output = newAssistantOutput(model, "", "aborted", "Operation aborted");
			debug("compact summary: aborted");
			stream.push({ type: "error", reason: "aborted", error: output });
			stream.end();
			return;
		}

		const text = finalText || answer.text();
		if (refused || (errorText && REFUSAL_ERROR.test(errorText))) {
			const msg = `${SUMMARY_REFUSED}${errorText ? `: ${errorText}` : ""}`;
			debug(`compact summary: ${msg}`);
			stream.push({ type: "error", reason: "error", error: newAssistantOutput(model, "", "error", msg) });
			stream.end();
			return;
		}
		if (errorText || !text.trim()) {
			const msg = errorText ?? "Claude Code summary returned empty text";
			debug(`compact summary: error ${msg}`);
			stream.push({ type: "error", reason: "error", error: newAssistantOutput(model, "", "error", msg) });
			stream.end();
			return;
		}

		debug(`compact summary: done parts=${answer.parts} textLen=${text.length}`);
		const output = newAssistantOutput(model, text, "stop");
		// Pi adds this to its session totals; without it every summary counts 0 tokens.
		if (resultUsage) updateUsage(output, resultUsage, model);
		stream.push({ type: "done", reason: "stop", message: output });
		stream.end();
	} catch (err) {
		const msg = errorMessage(err);
		debug("runIsolatedSummary threw; pushing terminal error", err);
		stream.push({ type: "error", reason: "error", error: newAssistantOutput(model, "", "error", msg) });
		stream.end();
	} finally {
		options?.signal?.removeEventListener("abort", onAbort);
		try { sdkQuery?.close(); } catch {}
	}
}

function reinjectPriorCompactionFileOps(branchEntries: Array<{ type: string; details?: unknown }>, preparation: { fileOps: { read: Set<string>; written: Set<string>; edited: Set<string> } }): { omittedRead: number; omittedModified: number } {
	const prior = [...branchEntries]
		.reverse()
		.find((entry): entry is CompactionEntry => entry.type === "compaction");
	const details = prior?.details as { readFiles?: unknown; modifiedFiles?: unknown } | undefined;
	const omitted = carryFileOps(preparation.fileOps, details);
	debug(
		`compact takeover: carried file ops read=${preparation.fileOps.read.size} modified=${preparation.fileOps.edited.size} ` +
		`omitted read=${omitted.omittedRead} modified=${omitted.omittedModified}`,
	);
	return omitted;
}

// One top-level sync consumes the live id saved before teardown. A branch
// boundary (null) also rules out a parent inferred from a saved transcript.
let compactionParent: string | null | undefined;

interface SyncResult {
	sessionId: string | null;
	parentSessionId?: string;
	preserveSharedSession?: boolean;
	// The saved-rewrite epoch the synced history reflects.
	epoch?: string;
	// The transcript was just built (rebuild) or will be (clean start), so it has
	// no prompt snapshot yet: the query that follows pins its append prompt.
	fresh?: boolean;
	// Resume forked: the transcript belongs to another process (SessionState.fork).
	fork?: boolean;
}

/** The append prompt each Claude Code session is pinned to.
 *
 *  Claude Code writes a `prompt_snapshot` into a session's transcript on its first
 *  query and serves every later resume from it, ignoring the append prompt a
 *  resume passes (2.1.294: a session started with codeword ALPHA still answered
 *  ALPHA on a resume that passed BRAVO). That is why a wake recovery used to
 *  rebuild into a new session every time: it is the only way new policy reaches
 *  the wire. But a rebuild re-imports the whole history, which misses the prompt
 *  cache, and most recoveries carry the same policy the session already holds —
 *  one busy desk paid ~300K cache-write tokens for each of 56 such recoveries in
 *  one evening. Recorded only for transcripts this process built, so a session
 *  whose snapshot is unknown (after a restart, say) still rebuilds. */
const promptSnapshots = new Map<string, string>();
const appendDigest = (append: string | undefined): string => createHash("sha256").update(append ?? "").digest("hex");

function notePromptSnapshot(sessionId: string, append: string | undefined): void {
	promptSnapshots.set(sessionId, appendDigest(append));
}

/** Whether a recovered wake must rebuild so its verified policy reaches Claude Code. */
function recoveryNeedsRebuild(session: SessionState, append: string | undefined): boolean {
	return promptSnapshots.get(session.sessionId) !== appendDigest(append);
}

// The branch of the Pi session this process serves, set at session_start.
let sessionBranchSource: (() => ReadonlyArray<{ id: string; type: string; customType?: string; data?: unknown }>) | undefined;

// Identifies the saved history rewrites on Pi's branch: context_edit and
// compaction entries. Pi's context hook can also reshape messages for one
// request (pi-codex-goal relabels superseded continuations on every turn);
// those are never saved, and Claude Code's transcript is still the saved
// conversation, so they must not cost a rebuild. Undefined when the branch is
// not known (tests, other module instances): callers fall back to content.
function persistedRewriteEpoch(): string | undefined {
	const branch = sessionBranchSource?.();
	if (!branch) return undefined;
	return branch.filter((entry) => entry.type === "context_edit" || entry.type === "compaction")
		.map((entry) => entry.id).join(",");
}

// --- Warm restart ---
//
// A new Pi process (a restart, `pi --fork`, `--session-id`) starts with no
// shared session, and rebuilding one imports Pi's whole history into a fresh
// transcript. Those bytes are not the ones the previous process sent, so the
// first request misses the prompt cache past the system prompt: on a long
// session, a cache write of hundreds of thousands of tokens per restart.
//
// Instead, each process records which transcript holds Pi's history so far, as
// a non-context entry in Pi's own session. The next process resumes that
// transcript, forked so that two processes never write one file. The pointer
// lives on Pi's branch, so a fork or a tree navigation carries exactly the
// pointers that apply to the history it holds.

const SESSION_POINTER_TYPE = "claude-bridge-session";

interface SessionPointer {
	v: 1;
	sessionId: string;
	cursor: number;
	prefix: string;
	// Digest of the append prompt pinned in the transcript's prompt_snapshot.
	appendDigest: string;
	// Last assistant record of the turn the pointer covers; see adoptionRefusal.
	tail: string;
	epoch?: string;
}

// Pi's appendEntry for this session, set at session_start.
let appendSessionEntry: ((customType: string, data: SessionPointer) => void) | undefined;
// The pointer last written or read, so an unchanged session writes nothing.
let persistedPointerKey: string | undefined;

function isSessionPointer(data: unknown): data is SessionPointer {
	const p = data as Partial<SessionPointer> | undefined;
	return p?.v === 1 && typeof p.sessionId === "string" && typeof p.cursor === "number"
		&& typeof p.prefix === "string" && typeof p.appendDigest === "string" && typeof p.tail === "string"
		&& (p.epoch === undefined || typeof p.epoch === "string");
}

function latestSessionPointer(): SessionPointer | undefined {
	const branch = sessionBranchSource?.() ?? [];
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "custom" && entry.customType === SESSION_POINTER_TYPE && isSessionPointer(entry.data)) return entry.data;
	}
	return undefined;
}

/** Record the shared session in Pi's session, when it moved since last time.
 *  Only a session this process owns and whose prompt snapshot it knows: a
 *  pointer without the snapshot digest could never be adopted. */
function persistSharedSession(): void {
	const s = sharedSession;
	if (!s || !appendSessionEntry || s.needsRebuild || s.fork) return;
	const snapshot = promptSnapshots.get(s.sessionId);
	if (s.prefix === undefined || s.tail === undefined || snapshot === undefined) return;
	const pointer: SessionPointer = {
		v: 1, sessionId: s.sessionId, cursor: s.cursor, prefix: s.prefix, appendDigest: snapshot, tail: s.tail,
		...(s.epoch === undefined ? {} : { epoch: s.epoch }),
	};
	const key = JSON.stringify(pointer);
	if (key === persistedPointerKey) return;
	appendSessionEntry(SESSION_POINTER_TYPE, pointer);
	persistedPointerKey = key;
	debug(`warm restart: recorded session ${s.sessionId.slice(0, 8)} cursor=${s.cursor}`);
}

/** Why `pointer` cannot be resumed for this history, or undefined if it can. */
function adoptionRefusal(pointer: SessionPointer, priorMessages: Context["messages"], cwd: string, epoch: string | undefined, append: string | undefined): string | undefined {
	if (priorMessages.length < pointer.cursor) return `history is shorter than the pointer (${priorMessages.length} < ${pointer.cursor})`;
	if (prefixDigest(priorMessages, pointer.cursor) !== pointer.prefix) return "history no longer starts with what the transcript holds";
	if (pointer.epoch !== undefined && epoch !== pointer.epoch) return "a saved rewrite since the pointer";
	// A resume keeps the transcript's prompt snapshot and ignores the append it
	// passes, so different policy can only reach Claude Code through a rebuild.
	if (appendDigest(append) !== pointer.appendDigest) return "the append prompt changed";
	// The same allowance as REUSE: the final assistant message Pi appends after
	// the stream ends is already in the transcript. Anything more needs a rebuild.
	const missed = priorMessages.slice(pointer.cursor);
	if (missed.length > 1 || (missed.length === 1 && (missed[0] as { role?: string }).role !== "assistant")) {
		return `${missed.length} message(s) past the pointer`;
	}
	let text: string;
	try {
		text = readFileSync(getSessionPath(pointer.sessionId, cwd, process.env.CLAUDE_CONFIG_DIR), "utf8");
	} catch {
		return "transcript is gone";
	}
	// The pointer is written when a turn ends. A process that died later, mid-
	// turn, can have left a prompt or tool result after that turn's last assistant
	// record; a fork would carry it into a history Pi does not have.
	const lines = text.split("\n").filter(Boolean);
	let tailAt = -1;
	for (let i = 0; i < lines.length; i++) {
		let record: { type?: string; uuid?: string };
		try { record = JSON.parse(lines[i]); } catch { return "transcript has an unreadable record"; }
		if (record.uuid === pointer.tail) tailAt = i;
		else if (tailAt >= 0 && record.type === "user") return "transcript continued past the pointer";
	}
	if (tailAt < 0) return "transcript does not hold the pointer's last turn";
	return undefined;
}

/** Take over the transcript the previous process recorded, when it still holds
 *  exactly the start of Pi's history. Leaves sharedSession null otherwise, and
 *  the caller rebuilds as it always has. */
function adoptPersistedSession(priorMessages: Context["messages"], cwd: string, epoch: string | undefined, append: string | undefined): void {
	const pointer = latestSessionPointer();
	if (!pointer) return;
	persistedPointerKey = JSON.stringify(pointer);
	const refusal = adoptionRefusal(pointer, priorMessages, cwd, epoch, append);
	if (refusal) {
		debug(`warm restart: rebuilding instead of resuming ${pointer.sessionId.slice(0, 8)}: ${refusal}`);
		return;
	}
	sharedSession = {
		sessionId: pointer.sessionId, cursor: pointer.cursor, cwd, prefix: pointer.prefix, tail: pointer.tail, fork: true,
		...(pointer.epoch === undefined ? {} : { epoch: pointer.epoch }),
	};
	debug(`warm restart: adopting session ${pointer.sessionId.slice(0, 8)} cursor=${pointer.cursor}, resuming forked`);
}

/**
 * Ensure the shared session has all messages up to (but not including) the last user message.
 * Returns session ID to resume from, or null if no resume needed.
 */
// Read the session file we just wrote and sanity-check it. Warns instead of
// throwing — CC may be more tolerant than our checks, so a false positive
// shouldn't block the user. Pure logic is in session-verify.js; this wrapper
// fans each warning out to debug log + piUI notify + diagDump.
function verifyWrittenSession(
	jsonlPath: string,
	expectedSessionId: string,
	expectedRecordCount: number,
	cwd: string,
): void {
	const warnings = _verifyWrittenSession(jsonlPath, expectedSessionId, expectedRecordCount);
	for (const msg of warnings) {
		debug(`WARNING session verify: ${msg}`);
		piUI?.notify(
			`Session file issue: ${msg}\n` +
			`cwd=${cwd} realpath=${safeRealpath(cwd)} CLAUDE_CONFIG_DIR=${process.env.CLAUDE_CONFIG_DIR ?? "(unset)"}\n` +
			`Please copy and paste this message into a new issue at https://github.com/elidickinson/pi-claude-bridge/issues/new` +
			(DEBUG ? ` and attach ${DEBUG_LOG_PATH}` : ` (rerun with CLAUDE_BRIDGE_DEBUG=1 to capture a debug log)`),
			"warning",
		);
		diagDump("session_verify_fail", { msg, jsonlPath, cwd, realpath: safeRealpath(cwd), claudeConfigDir: process.env.CLAUDE_CONFIG_DIR ?? null });
	}
}

function safeRealpath(p: string): string {
	try { return realpathSync(p); } catch (e) { return `<failed: ${(e as Error).message}>`; }
}

// Diagnostic snapshot of where a session file was just written. Catches the
// class of bugs where pi writes to ~/.claude/projects/<X> but CC SDK reads
// from ~/.claude/projects/<Y> (symlinks, CLAUDE_CONFIG_DIR, hash mismatch).
function debugSessionPaths(label: string, cwd: string, jsonlPath: string): void {
	const realCwd = safeRealpath(cwd);
	let fileSize: number | null = null;
	let fileExists = false;
	try {
		const st = statSync(jsonlPath);
		fileExists = true;
		fileSize = st.size;
	} catch { /* file may not exist yet */ }
	debug(`${label}: cwd=${cwd}`);
	if (realCwd !== cwd) debug(`${label}: realpath(cwd)=${realCwd} (DIFFERS — symlink-resolved path is what CC SDK uses)`);
	debug(`${label}: jsonlPath=${jsonlPath}`);
	debug(`${label}: fileExists=${fileExists}${fileSize != null ? ` size=${fileSize}` : ""}`);
	debug(`${label}: env.CLAUDE_CONFIG_DIR=${process.env.CLAUDE_CONFIG_DIR ?? "(unset)"} HOME=${process.env.HOME ?? "(unset)"}`);
}

// Two semantic paths:
//   REUSE — pi's history is in sync with the existing sharedSession (or drifted
//     only by the trailing final-assistant message that pi appends after
//     streamSimple returns, which CC's own persisted session already has).
//     Returns the existing sessionId. Keeps CC's prompt cache warm.
//   REBUILD — no session yet, or pi's history has diverged (non-trailing
//     missed messages, e.g. another provider took a turn). Wipes the existing
//     session file (if any) and writes a fresh one containing all prior
//     messages, reusing the same sessionId across rebuilds so UUIDs stay
//     stable for the lifetime of pi's session.
//
// Why a full rebuild rather than patching:
//   Injecting deltas into an existing session creates a branch that CC's
//   --resume doesn't follow (documented attempt prior to this). A complete
//   overwrite at the same path is simpler and correct.
//
// Why reuse the sessionId across rebuilds:
//   CC re-reads the JSONL on every --resume call — no in-process UUID
//   caching. Validated in tests/exp-session-clear.mjs, including the case
//   where CC had appended its own tool_use/tool_result records between
//   rebuilds. Preserving the UUID means stable log correlation across
//   provider switches and no orphaned session files.
//
// Log strings still say "Case 1/2/3/4" so existing diagnostics (int-cache.sh,
// int-session-resume.mjs) keep grepping the same anchors.
function syncSharedSession(
	messages: Context["messages"],
	cwd: string,
	customToolNameToSdk?: Map<string, string>,
	modelId?: string,
	{ topLevel = false, adopt }: { topLevel?: boolean; adopt?: { append: string | undefined } } = {},
): SyncResult {
	const liveParent = topLevel ? compactionParent : null;
	if (topLevel) compactionParent = undefined;
	const history = nonSystemMessages(messages);
	const priorMessages = history.slice(0, turnStart(history)); // everything before the current user turn

	// Is Pi's history still the one the shared session was built from? A count
	// alone says yes to an in-place edit (Pi 1.x `context_edit`), so the content
	// of [0..cursor) has to match as well.
	//
	// Guard on priorMessages.length >= cursor: a shorter incoming context cannot
	// be a continuation of the cached session. This is the general invariant for
	// pi-side history rewrites such as /compact and session_tree: without it,
	// missed = [].slice(cursor) can falsely hit REUSE and resume an unrelated
	// longer CC session. See issue #25.
	//
	// The top-level conversation compares saved rewrites, not content: a request-
	// local context-hook rewrite would otherwise force a rebuild, and a rebuilt
	// transcript misses Claude Code's prompt cache. Nested queries keep the
	// content check; a mismatch there only buys a clean start.
	const epoch = persistedRewriteEpoch();
	// A process with no session of its own yet may resume the previous one's.
	if (topLevel && adopt && sharedSession === null) adoptPersistedSession(priorMessages, cwd, epoch, adopt.append);
	const byEpoch = topLevel && epoch !== undefined && sharedSession?.epoch !== undefined;
	const continues = sharedSession !== null && !sharedSession.needsRebuild
		&& priorMessages.length >= sharedSession.cursor
		&& (byEpoch ? epoch === sharedSession.epoch
			: sharedSession.prefix === undefined || prefixDigest(priorMessages, sharedSession.cursor) === sharedSession.prefix);

	// REUSE path
	if (sharedSession && continues) {
		const missed = priorMessages.slice(sharedSession.cursor);
		const trailingAssistantOnly =
			missed.length === 1 && (missed[0] as { role?: string }).role === "assistant";
		if (missed.length === 0 || trailingAssistantOnly) {
			if (trailingAssistantOnly) {
				sharedSession = { ...sharedSession, cursor: priorMessages.length, cwd, prefix: prefixDigest(priorMessages, priorMessages.length), ...(topLevel && epoch !== undefined ? { epoch } : {}) };
			}
			debug(`Case 3: ${trailingAssistantOnly ? "advanced cursor past trailing assistant, " : ""}resuming session ${sharedSession.sessionId.slice(0, 8)}, cursor=${sharedSession.cursor}`);
			debug(`syncResult: path=reuse sessionId=${sharedSession.sessionId} cursor=${sharedSession.cursor}`);
			return {
				sessionId: sharedSession.sessionId,
				...(sharedSession.fork ? { fork: true } : {}),
				...(sharedSession.fork && liveParent !== null ? { parentSessionId: sharedSession.sessionId } : {}),
				...(topLevel && epoch !== undefined ? { epoch } : {}),
			};
		}
	}
	// This is what keeps a reentrant subagent from taking over the parent's
	// session: a subagent starts with priors of its own, shorter than the parent's
	// cursor, so it lands here, gets a fresh session, and the ephemeral session it
	// captures is deleted once its query completes (see preserveSharedSession in
	// the completion handler). Remove this branch and a subagent resumes — then
	// overwrites — the parent's session. The non-isolated AskClaude path reaches it
	// the same way.
	//
	// It is NOT, despite an earlier comment here, the isolated compact-summary
	// path: runIsolatedSummary never calls syncSharedSession at all.
	//
	// Only for nested queries. The top-level conversation's own history can
	// shrink or change without any event the bridge sees (a compaction or edit
	// an extension appends at a Pi 1.x turn boundary), and it then has to be
	// rebuilt, not answered from no history at all.
	if (sharedSession && !sharedSession.needsRebuild && !continues && !topLevel) {
		debug(`Case 1 synthetic: clean start for a nested query whose context does not continue the shared session ${sharedSession.sessionId.slice(0, 8)}, cursor=${sharedSession.cursor}, priors=${priorMessages.length}`);
		debug(`syncResult: path=clean-start preserve-shared sessionId=${sharedSession.sessionId} cursor=${sharedSession.cursor}`);
		return { sessionId: null, preserveSharedSession: true };
	}
	if (sharedSession && !sharedSession.needsRebuild && !continues) {
		debug(`history rewritten under shared session ${sharedSession.sessionId.slice(0, 8)} (cursor=${sharedSession.cursor}, priors=${priorMessages.length}), rebuilding`);
	}

	// REBUILD path
	if (priorMessages.length === 0) {
		debug(`Case 1: clean start, ${messages.length} total messages`);
		debug(`syncResult: path=clean-start`);
		return { sessionId: null, fresh: true, ...(topLevel && epoch !== undefined ? { epoch } : {}) };
	}
	const previousSessionId = sharedSession?.sessionId;
	const previousCursor = sharedSession?.cursor ?? 0;
	// preserveId: rebuild in place (deleteSession + createSession with the
	// existing UUID), so prompt-cache UUIDs stay stable for log correlation
	// and for any tools that key off them. Skipped only when there's a
	// concurrent writer we shouldn't race — see forceRotate docs above.
	// Never for an adopted session: that transcript is another process's.
	const preserveId = previousSessionId !== undefined && !sharedSession?.forceRotate && !sharedSession?.fork;
	// Before deleteSession — it wipes the file these live in.
	const carried = previousSessionId !== undefined ? readCarriedAttachments(previousSessionId, cwd) : [];
	if (preserveId) {
		// Wipe prior jsonl + companion dir (no-op if nothing to wipe).
		deleteSession(previousSessionId!, cwd, process.env.CLAUDE_CONFIG_DIR);
		// Its prompt snapshot goes with it; the next query pins a new one.
		promptSnapshots.delete(previousSessionId!);
	}
	const session = createSession({
		projectPath: cwd,
		claudeDir: process.env.CLAUDE_CONFIG_DIR,
		...(preserveId ? { sessionId: previousSessionId } : {}),
		...(modelId ? { model: modelId } : {}),
	});
	convertAndImportMessages(session, priorMessages, customToolNameToSdk, carried);
	session.save();
	// records, not messages: `messages` filters out the attachment records that
	// carrying an `@file` expansion across a rebuild writes into the same file.
	verifyWrittenSession(session.jsonlPath, session.sessionId, session.records.length, cwd);
	sharedSession = { sessionId: session.sessionId, cursor: priorMessages.length, cwd, prefix: prefixDigest(priorMessages, priorMessages.length), ...(topLevel && epoch !== undefined ? { epoch } : {}) };
	if (previousSessionId === undefined) {
		debug(`Case 2: first turn with ${priorMessages.length} prior messages → session ${session.sessionId.slice(0, 8)}, ${session.records.length} records`);
	} else if (preserveId) {
		const missedCount = priorMessages.length - previousCursor;
		debug(`Case 4: ${missedCount} missed messages, ${priorMessages.length} total → rewrote session ${session.sessionId.slice(0, 8)} (same id), ${session.records.length} records`);
	} else {
		debug(`Case 4 post-abort: ${priorMessages.length} total → new session ${session.sessionId.slice(0, 8)} (was ${previousSessionId.slice(0, 8)}, rotated to avoid race with orphan writer), ${session.records.length} records`);
	}
	debugSessionPaths(`${session.sessionId.slice(0, 8)}`, cwd, session.jsonlPath);
	debug(`syncResult: path=rebuild sessionId=${session.sessionId} priors=${priorMessages.length} ${previousSessionId === undefined ? "first" : preserveId ? "preserved" : "rotated-post-abort"}`);
	const parent = liveParent === undefined ? previousSessionId : liveParent;
	return {
		sessionId: session.sessionId, fresh: true,
		...(!preserveId && parent && parent !== session.sessionId ? { parentSessionId: parent } : {}),
		...(topLevel && epoch !== undefined ? { epoch } : {}),
	};
}

// Record that Claude Code's transcript now covers Pi's history up to `cursor`.
// Keeps the digest when the cursor has not moved (a tool-result delivery already
// recorded it); otherwise digests the history in hand, or drops back to the
// count-only check when the cursor reaches past it.
function advanceSharedSession(sessionId: string, messages: Context["messages"], cursor: number, cwd: string, syncedEpoch?: string, tail?: string): void {
	const same = sharedSession?.sessionId === sessionId;
	const prefix = sharedSession?.sessionId === sessionId && sharedSession.cursor === cursor
		? sharedSession.prefix
		: prefixDigest(nonSystemMessages(messages), cursor);
	// The epoch the transcript reflects: what a tool-result delivery or the sync
	// recorded, never the branch now, which may hold a rewrite made mid-turn.
	const epoch = sharedSession?.sessionId === sessionId && sharedSession.epoch !== undefined
		? sharedSession.epoch
		: syncedEpoch ?? (sharedSession === null ? persistedRewriteEpoch() : undefined);
	// A query that wrote no assistant record leaves the last one as the tail.
	const lastAssistant = tail ?? (same ? sharedSession?.tail : undefined);
	// Still another process's transcript if the fork's own id never arrived.
	const fork = same && sharedSession?.fork;
	sharedSession = {
		sessionId, cursor, cwd, ...(prefix === undefined ? {} : { prefix }), ...(epoch === undefined ? {} : { epoch }),
		...(lastAssistant === undefined ? {} : { tail: lastAssistant }), ...(fork ? { fork } : {}),
	};
}

/** Whether Pi's history no longer starts with what the shared session holds:
 *  something rewrote or shortened it since the session was built or advanced. */
function sharedPrefixChanged(messages: Context["messages"]): boolean {
	if (!sharedSession) return false;
	const epoch = persistedRewriteEpoch();
	if (epoch !== undefined && sharedSession.epoch !== undefined) return epoch !== sharedSession.epoch;
	if (sharedSession.prefix === undefined) return false;
	return prefixDigest(nonSystemMessages(messages), sharedSession.cursor) !== sharedSession.prefix;
}

/** Whether a provider call comes from this Pi session's own agent, rather than a
 *  subagent session reusing this provider. Unknown ids count as our own. */
function isOwnPiSession(options?: SimpleStreamOptions): boolean {
	const sessionId = (options as { sessionId?: string } | undefined)?.sessionId;
	return !sessionId || !captureSessionId || sessionId === captureSessionId;
}

async function forwardStream(from: AssistantMessageEventStream, to: AssistantMessageEventStream): Promise<void> {
	for await (const event of from) to.push(event);
	to.end();
}

// @internal
// The SDK's query(), or a test double (see setQuery).
let queryImpl = agentQuery;

// One boundary for live turns, AskClaude and both kinds of summary.
function query(request: Parameters<typeof agentQuery>[0], parentSessionId?: string): ReturnType<typeof agentQuery> {
	// CC applies user settings.json env over its process env, so that file alone
	// could turn file mentions back on. Inline settings beat it.
	const settings = request.options?.settings as Exclude<Options["settings"], string>;
	let options: Options = { ...request.options, settings: { ...settings, env: {
		...settings?.env, CLAUDE_CODE_DISABLE_FILE_MENTIONS: CC_CHILD_ENV.CLAUDE_CODE_DISABLE_FILE_MENTIONS,
	} } };
	// A string prompt is taken as written, as userMessage() marks a streamed one.
	if (typeof request.prompt === "string") options.verbatimPrompts = true;
	if (baseUrl) options = withBaseUrl(options, baseUrl);
	// Another extension may opt in after this module loads.
	const name = process.env.CLAUDE_BRIDGE_PARENT_SESSION_HEADER;
	if (name && (!/^X-[A-Za-z0-9][A-Za-z0-9-]{0,62}$/i.test(name) || name.toLowerCase() === "x-api-key")) {
		debugOnce("provider: ignoring invalid or reserved CLAUDE_BRIDGE_PARENT_SESSION_HEADER");
	} else if (name && options?.env) {
		// Never inherit another query's parent, even on an isolated call.
		const headers = options.env.ANTHROPIC_CUSTOM_HEADERS;
		const lines = headers ? headers.split("\n").filter(line => {
			const colon = line.indexOf(":");
			return colon < 0 || line.slice(0, colon).trim().toLowerCase() !== name.toLowerCase();
		}) : [];
		if (parentSessionId && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(parentSessionId)) {
			lines.push(`${name}: ${parentSessionId}`);
		}
		if (headers !== undefined || lines.length) {
			options = { ...options, env: { ...options.env, ANTHROPIC_CUSTOM_HEADERS: lines.join("\n") } };
		}
	}
	return queryImpl({ ...request, options });
}

export const __test = {
	inheritedChildEnv,
	setQuery(fn: typeof query | null) {
		queryImpl = fn ?? agentQuery;
	},
	resetSharedSession() {
		compactionParent = undefined;
		sharedSession = null;
	},

	advanceSharedSession,
	sharedPrefixChanged,
	setSessionBranch(source: typeof sessionBranchSource) {
		sessionBranchSource = source;
	},
	consumeMidTurnContinuation() {
		const label = midTurnContinuation;
		midTurnContinuation = null;
		return label;
	},
	setSharedSession(state: SessionState | null) {
		sharedSession = state;
	},
	setProviderSettings(settings: NonNullable<Config["provider"]>) {
		providerSettings = settings;
	},
	getSharedSession() {
		return sharedSession;
	},
	setPiUI(ui: ExtensionUIContext | null) {
		piUI = ui;
	},
	effortForReasoning,
	syncSharedSession,
	tearDownLiveQueryForCompaction,
	notePromptSnapshot,
	persistSharedSession,
	setAppendSessionEntry(sink: typeof appendSessionEntry) {
		appendSessionEntry = sink;
		persistedPointerKey = undefined;
	},
	SESSION_POINTER_TYPE,
	recoveryNeedsRebuild,
	turnStart,
	extractUserPrompt,
	wakeRecoveryBoundary,
	toBridgeContext,
	resolveMcpTools,
	extractIsolatedSummaryPrompt,
	isOneOffSummary,
	resolveProviderCapture,
	get promptCaptures() { return promptCaptures; },
	extractUserPromptBlocks,
	consumeQuery,
	finalizeCurrentStream,
	resultErrorText,
	deliverToolResults,
	drainForAbort,
	CC_CHILD_ENV,
	buildMcpServers,
	branchSummaryOutcome,
	streamClaudeAgentSdk,
	isolatedStreamFn,
	promptAndWait,
};

// --- Provider helpers: tool name mapping ---

// AskClaude path: CC runs its own tools, so builtin names are real.
function mapToolName(name: string): string {
	const normalized = name.toLowerCase();
	const builtin = SDK_TO_PI_TOOL_NAME[normalized];
	if (builtin) return builtin;
	if (normalized.startsWith(MCP_TOOL_PREFIX)) return name.slice(MCP_TOOL_PREFIX.length);
	return name;
}

// Provider path: the query runs with `tools: []`, so the only tools CC can
// legitimately call are the pi tools we serve over MCP, plus CC's own
// `ToolSearch` when tool search is on (CC runs that itself, never pi). Any other name is the
// model hallucinating a builtin (`bash`, `Bash`, `Edit`, an MCP server we don't
// serve). CC answers those itself with "No such tool available" and retries
// inside the same query, never dispatching them to our MCP server — so a tool
// call under such a name must not reach pi. Forwarding one ran a tool CC never
// dispatched (real side effects) and, because the retry carries a fresh
// tool_use id, left the handler for the retry with no result to release it:
// pi's result arrived keyed to the dead id, and both sides deadlocked.
function piToolNameFor(name: string, customToolNameToPi: Map<string, string>): string | undefined {
	return customToolNameToPi.get(name) ?? customToolNameToPi.get(name.toLowerCase());
}

// Renames for Claude Code SDK param names that differ from pi's native names.
// Keys not listed here pass through unchanged, so new pi params work automatically.
const SDK_KEY_RENAMES: Record<string, Record<string, string>> = {
	read:  { file_path: "path" },
	write: { file_path: "path" },
	edit:  { file_path: "path", old_string: "oldText", new_string: "newText", old_text: "oldText", new_text: "newText" },
};

// Maps SDK tool args to pi tool args via key renaming + pass-through.
// Pi's own prepareArguments hooks handle any structural transforms (e.g. edit oldText/newText → edits[]).
function mapToolArgs(
	toolName: string, args: Record<string, unknown> | undefined,
): Record<string, unknown> {
	const input = args ?? {};
	const renames = SDK_KEY_RENAMES[toolName.toLowerCase()];
	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(input)) {
		const piKey = renames?.[key] ?? key;
		if (!(piKey in result)) result[piKey] = value; // first alias wins
	}
	// Pi bash has no default timeout; add a safety default
	if (toolName.toLowerCase() === "bash" && result.timeout == null) {
		result.timeout = 120;
	}
	return result;
}

// --- Query state ---
// QueryContext lives in query-state.js so tests can import it without
// activating the extension.

// Global (not query state):
let piUI: ExtensionUIContext | null = null;
let sendSwitchNotice: ((line: string) => void) | undefined;
let piMode: ExtensionContext["mode"] | null = null;
const activeQueryContexts = new Set<QueryContext>();

// Set by session_compact when pi compacted in the middle of a tool loop, so the
// next provider call — which arrives carrying that loop's latest tool results,
// not a user prompt — starts a fresh query instead of ending the turn as an
// orphaned result. Pi 0.85 compacts between a tool result and the next
// assistant response (AgentSession._compactBeforeNextAssistantResponse), which
// the pre-0.85 bridge never saw: compaction only ran at turn boundaries, where
// syncSharedSession's rebuild picks the new history up naturally. Mid-turn, the
// live Claude Code process still holds the pre-compaction transcript, and
// delivering the results into it keeps every later request at full size — so
// pi compacts again after each tool step, an isolated summary of the whole
// history each time, and the context never shrinks. Holds the reason for the
// log; consumed by the first provider call after it is set.
let midTurnContinuation: string | null = null;

// Defaults that silently cost the user something (no Opus 1M on Max, no
// AskClaude tool) are announced once. Deferred to the first bridge query rather
// than session_start: the notice persists a flag to the global config, and
// firing it on startup would write that file for every pi session that merely
// has this extension installed. One message, because consecutive info notifies
// overwrite each other in the TUI.
let pendingNotices: string[] = [];

function showStartupNoticeOnce(): void {
	// `hasUI` is true in RPC mode too — it means dialogs are possible, not that a
	// human is watching. Only a terminal user can act on this.
	if (pendingNotices.length === 0 || piMode !== "tui") return;
	const notices = pendingNotices;
	pendingNotices = [];
	const path = markStartupNoticeShown();
	// pi wraps the whole notify string in the theme's dim foreground; the inner reset
	// drops back to the terminal default rather than dim, which is fine here.
	const title = `\x1b[33mWelcome to pi-claude-bridge\x1b[39m — settings live in ${path}`;
	const bullets = [...notices, "This message only appears once. See README.md for more."].map((n) => `• ${n}`);
	piUI?.notify([title, ...bullets, "─".repeat(64)].join("\n"), "info");
}

// Captures of what pi assembled per agent; see src/prompt-capture.ts for why this
// is keyed rather than held in a single slot.
const PROMPT_CAPTURE_RELOAD_KEY = Symbol.for("@joelhooks/pi-claude-bridge/prompt-capture-reload-v1");
let wakePrompt: WakePrompt | undefined;
let lastResourceRefreshPrompt: string | undefined;
let expectedWakePrompt: string | undefined;
// Set when a wake could not resolve its prompt; agent_settled resubmits it once.
let wakeRecoveryPending = false;
// A normal turn can combine an opaque wrapper with later typed policy. Hook
// errors are swallowed by Pi, so retain this rejection at the provider boundary.
let promptCompositionError: Error | undefined;
const isPromptCaptureError = (error: unknown) => error instanceof Error && error.message.startsWith("prompt-capture:");
/** Pi session whose captures are persisted; see src/prompt-capture-store.ts. */
let captureSessionId: string | undefined;
const promptCaptureReloadGlobals = () => globalThis as typeof globalThis & Record<symbol, unknown>;
const promptCaptureCarrier = (): PromptCaptureCarrier => ({ version: 1, captures: promptCaptures.snapshot(), wakePrompt });

/** Persist after every settled turn so a restarted process can serve the next wake.
 *  A failed write costs only that recovery path, never the turn. */
function persistPromptCaptures(label: string): void {
	try {
		if (savePromptCaptures(captureSessionId, promptCaptureCarrier())) {
			debug(`${label}: persisted ${promptCaptures.size} prompt captures for ${captureSessionId?.slice(0, 8)}`);
		}
	} catch (error) {
		debug(`${label}: failed to persist prompt captures`, error);
	}
}

const promptCaptures = new PromptCaptures(256, (diagnostic) => {
	const first = diagnostic.matches[0];
	debug(
		`prompt-capture: no match for ${diagnostic.systemPrompt.length}-char system prompt. `
		+ (first
			? `closest known (${first.key.length}-char) shares its first ${first.firstDivergent} chars and diverges at offset ${first.firstDivergent}: `
			  + JSON.stringify(diagnostic.systemPrompt.slice(first.firstDivergent - 40, first.firstDivergent + 60))
			: "no known captures to compare against."
		) + ` known keys=${diagnostic.matches.length}`,
	);
});

/** Whatever a settled session left behind, named in one greppable line.
 *
 *  Every one of these should be empty once the last turn ends, and each is a leak
 *  that costs something real: a retained context routes a later orphaned tool result
 *  into the delivery path and returns a stream nobody ends; a pending tool call is an
 *  MCP handler Claude Code is still waiting on; a live prompt stream is an unresolved
 *  ack. The activeQueryContexts leak was present on every single happy-path run and
 *  no test noticed, because nothing asserted that anything ends clean — so assert it
 *  where the real sessions are, and let diag/audit-warnings.mjs scan for it. */
function resolveProviderCapture(requestPrompt?: string, promptParts?: readonly string[], resourceSections?: Record<string, string>) {
	const systemPrompt = withoutWakeMcpServers(requestPrompt);
	if (promptCompositionError) throw promptCompositionError;
	// An idle custom wake can replay the last run's known extension sections
	// before Pi refreshes its transcript, while getSystemPrompt() exposes the bare
	// base. This is not stale resource policy when that live base still matches
	// the recorded base and the request is exactly the recorded final capture.
	// Do not accept unknown wrappers or a base whose resource bytes changed.
	const retainedWakeCapture = expectedWakePrompt !== undefined && wakePrompt !== undefined
		&& isWakeBase(expectedWakePrompt, wakePrompt.basePrompt)
		&& ([wakePrompt.assembledPrompt, wakePrompt.nativePrompt].some((known) => known !== undefined
			&& (systemPrompt === known || Boolean(promptParts?.length
				&& promptParts.join("\n\n") === systemPrompt && isExactPartPermutation(known, promptParts)))));
	if (expectedWakePrompt !== undefined && systemPrompt !== expectedWakePrompt
		&& !retainedWakeCapture
		&& !(promptParts?.length && promptParts.join("\n\n") === systemPrompt && isExactPartPermutation(expectedWakePrompt, promptParts))) {
		const divergentOffset = (left: string | undefined, right: string | undefined): number => {
			if (left === undefined || right === undefined) return -1;
			let offset = 0;
			while (offset < Math.min(left.length, right.length) && left[offset] === right[offset]) offset++;
			return offset;
		};
		debug("prompt-capture: wake parity diagnostic", {
			requestLength: systemPrompt?.length, expectedLength: expectedWakePrompt.length,
			baseLength: wakePrompt?.basePrompt.length, captureLength: wakePrompt?.assembledPrompt.length,
			requestVsExpected: divergentOffset(systemPrompt, expectedWakePrompt),
			baseVsExpected: divergentOffset(wakePrompt?.basePrompt, expectedWakePrompt),
			captureVsRequest: divergentOffset(wakePrompt?.assembledPrompt, systemPrompt),
			sectionNames: resourceSections ? Object.keys(resourceSections) : [],
		});
		throw new Error("prompt-capture: Claude bridge blocked this delayed turn before contacting Claude. "
			+ "Its saved prompt does not match the current instructions. "
			+ "Send a normal message in this pane (for example, 'continue') to refresh the prompt, then check whether the pending work still needs action. "
			+ "Reloading alone may not refresh the prompt.");
	}
	// A wake skips before_agent_start and Pi restores the base prompt. Only the
	// recorded base for this session may reuse the finalized policy.
	const key = wakePrompt && systemPrompt !== undefined
		&& (isWakeBase(systemPrompt, wakePrompt.basePrompt) || systemPrompt === wakePrompt.nativePrompt
			|| Boolean(wakePrompt.nativePrompt && promptParts?.length && promptParts.join("\n\n") === systemPrompt
				&& isExactPartPermutation(wakePrompt.nativePrompt, promptParts)))
		? wakePrompt.assembledPrompt : systemPrompt;
	try {
		return promptCaptures.resolveOrDerive(key, promptParts);
	} catch (error) {
		if (systemPrompt && resourceSections) {
			const refreshed = promptCaptures.resolveResourceUpdate(systemPrompt, resourceSections, wakePrompt?.assembledPrompt);
			if (refreshed) {
				// Do not resume a Claude session that retains the old resource policy.
				// Rotate once for this refreshed prompt, not on every recurring wake.
				if (lastResourceRefreshPrompt !== systemPrompt && sharedSession) {
					sharedSession = { ...sharedSession, needsRebuild: true };
				}
				lastResourceRefreshPrompt = systemPrompt;
				return refreshed;
			}
		}
		throw error;
	}
}

/** One or more whole blocks exactly as Pi renders `systemPromptOptions.sections`. */
const TRAILING_SECTIONS = /^(?:\n\n<([A-Za-z0-9_-]+)>\n[\s\S]*?\n<\/\1>)+$/;
const MCP_SERVERS_BLOCK = /^\n\n<mcp_servers>\n[\s\S]*\n<\/mcp_servers>$/;

/**
 * Whether a wake's prompt is the recorded base. Extensions that run before the
 * bridge can add `systemPromptOptions.sections` in before_agent_start, so the
 * base the bridge records already carries them, while a wake (which skips that
 * hook) sends Pi's bare base without them. Accept exactly that difference: the
 * recorded base is the wake prompt plus only whole trailing section blocks.
 */
function isWakeBase(prompt: string, recordedBase: string): boolean {
	if (prompt === recordedBase) return true;
	return prompt.length < recordedBase.length
		&& recordedBase.startsWith(prompt)
		&& TRAILING_SECTIONS.test(recordedBase.slice(prompt.length));
}

/**
 * Pi's MCP extension keeps its `mcp_servers` section in the shared prompt
 * options once a server connects, so a later wake renders that block after a
 * base recorded without it. User turns reach the bridge without it, so drop
 * exactly that trailing block and resolve the wake as its user turn would.
 */
function withoutWakeMcpServers(prompt: string | undefined): string | undefined {
	if (prompt === undefined || expectedWakePrompt === undefined || expectedWakePrompt.includes("\n<mcp_servers>\n")) return prompt;
	return prompt.startsWith(expectedWakePrompt) && MCP_SERVERS_BLOCK.test(prompt.slice(expectedWakePrompt.length))
		? expectedWakePrompt : prompt;
}

function reportLeaks(label: string): void {
	const pendingCalls = [...activeQueryContexts].reduce((n, c) => n + c.pendingToolCalls.size, 0);
	const liveStreams = [...activeQueryContexts].filter((c) => c.promptStream !== null).length;
	if (activeQueryContexts.size === 0 && pendingCalls === 0 && liveStreams === 0) return;
	debug(
		`WARNING: ${label} left state behind — contexts=${activeQueryContexts.size} `
		+ `pendingToolCalls=${pendingCalls} promptStreams=${liveStreams}`,
	);
}

/** What pi's branch summary means for the navigation it was asked for.
 *
 *  Cancelling on failure matches pi's own path, which rethrows a summary error out
 *  of the navigation rather than moving without one. Separated from the event
 *  handler so this decision is testable without a Claude Code subprocess — driving
 *  `generateBranchSummary` itself would only be testing pi. */
function branchSummaryOutcome(result: BranchSummaryResult): { cancel: true } | { summary: { summary: string; details: unknown; usage?: BranchSummaryResult["usage"] } } {
	if (result.aborted) return { cancel: true };
	if (result.error) throw new Error(result.error);
	debug(`session_before_tree: takeover complete summaryLen=${result.summary?.length ?? 0}`);
	return {
		summary: {
			summary: result.summary ?? "",
			details: { readFiles: result.readFiles ?? [], modifiedFiles: result.modifiedFiles ?? [] },
			usage: result.usage,
		},
	};
}

function contextForToolResults(results: McpResult[]): QueryContext | undefined {
	for (const result of results) {
		const id = result.toolCallId;
		if (!id) continue;
		for (const queryCtx of activeQueryContexts) {
			if (queryCtx.pendingToolCalls.has(id) || queryCtx.pendingResults.has(id) || queryCtx.turnToolCallIds.includes(id)) {
				return queryCtx;
			}
		}
	}
	return undefined;
}

function resolveMcpTools(context: Context, excludeToolName?: string): {
	mcpTools: Tool[];
	customToolNameToSdk: Map<string, string>;
	customToolNameToPi: Map<string, string>;
} {
	const mcpTools: Tool[] = [];
	const customToolNameToSdk = new Map<string, string>();
	const customToolNameToPi = new Map<string, string>();

	if (!context.tools) return { mcpTools, customToolNameToSdk, customToolNameToPi };

	for (const tool of context.tools) {
		if (tool.name === excludeToolName) continue;
		const sdkName = `${MCP_TOOL_PREFIX}${tool.name}`;
		mcpTools.push(tool);
		customToolNameToSdk.set(tool.name, sdkName);
		customToolNameToSdk.set(tool.name.toLowerCase(), sdkName);
		customToolNameToPi.set(sdkName, tool.name);
		customToolNameToPi.set(sdkName.toLowerCase(), tool.name);
	}

	return { mcpTools, customToolNameToSdk, customToolNameToPi };
}

// Creates an MCP server that bridges pi tools to the SDK. Each tool handler
// blocks on a Promise until pi delivers the tool result via streamSimple.
// Handlers receive their toolCallId from Claude's tools/call _meta, so results
// are matched by ID end to end.
//
// The handler and pi's result can arrive in either order, hence the two maps:
// a result that lands first waits in `pendingResults` for the handler to claim
// it, and a handler that runs first parks its resolver in `pendingToolCalls`.
// Handlers close over the captured `queryCtx`, ensuring they operate on the
// correct query's state while multiple queries run concurrently.
type ToolDef = Omit<McpToolDef, "handler">;

/** What the bridge's MCP server declares for Pi's tools. A forked summary declares
 *  the same list, so it must come from here too. */
function toolDefsFor(tools: Tool[], alwaysLoad: ReadonlySet<string> = new Set()): ToolDef[] {
	return tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.parameters, alwaysLoad: alwaysLoad.has(tool.name) }));
}

function buildMcpServers(
	tools: Tool[], queryCtx: QueryContext, alwaysLoad: ReadonlySet<string> = new Set(),
): Record<string, ReturnType<typeof createToolServer>> | undefined {
	if (!tools.length) return undefined;
	const mcpTools = toolDefsFor(tools, alwaysLoad).map((def) => ({
		...def,
		handler: async (toolCallId: string) => {
			if (queryCtx.pendingResults.has(toolCallId)) {
				const result = queryCtx.pendingResults.get(toolCallId)!;
				queryCtx.pendingResults.delete(toolCallId);
				debug(`mcp handler: ${def.name} [${toolCallId}] → resolved from queue (${queryCtx.pendingResults.size} remaining)`);
				return result;
			}
			debug(`mcp handler: ${def.name} [${toolCallId}] → waiting`);
			return new Promise<McpResult>((resolve) => {
				queryCtx.pendingToolCalls.set(toolCallId, { toolName: def.name, resolve });
			});
		},
	}));
	return { [MCP_SERVER_NAME]: createToolServer(MCP_SERVER_NAME, mcpTools) };
}

// --- Usage helpers ---

// Scoped to the Pi message, not the long-lived Claude Code query. Frames and
// completed assistant records repeat cumulative counters for the same API id.
const requestUsage = new WeakMap<AssistantMessage, Map<string, { price: Model<any>; input: number; output: number; cacheRead: number; cacheWrite: number }>>();

function updateUsage(output: AssistantMessage, usage: Record<string, number | undefined>, model: Model<any>, requestId = "single"): void {
	let requests = requestUsage.get(output);
	if (!requests) requestUsage.set(output, requests = new Map());
	let request = requests.get(requestId);
	if (!request) {
		// Subscription models register zero prices. For metered callers, price each
		// leg separately: the refused request and its retry can have different rates.
		const id = output.responseModel;
		const price = id && id !== model.id && Object.values(model.cost).some(Boolean)
			? catalog.find(m => m.id === id) ?? model : model;
		request = { price, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		requests.set(requestId, request);
	}
	for (const [source, target] of [
		["input_tokens", "input"], ["output_tokens", "output"],
		["cache_read_input_tokens", "cacheRead"], ["cache_creation_input_tokens", "cacheWrite"],
	] as const) {
		const value = usage[source];
		if (value == null) continue;
		output.usage[target] += value - request[target];
		request[target] = value;
	}
	// Claude Code may report reasoning/thinking tokens separately, while pi's Usage type does not model that field.
	// The SDK nests them under output_tokens_details (upstream de007f9); the flat names are older shapes.
	const details = (usage as { output_tokens_details?: { thinking_tokens?: number } }).output_tokens_details;
	const reasoning = details?.thinking_tokens ?? usage.reasoning_tokens ?? usage.thinking_tokens;
	if (reasoning != null) (output.usage as typeof output.usage & { reasoning?: number }).reasoning = reasoning;
	// Pi's calculateContextTokens reads totalTokens before the billable counters.
	// Keep its usual prompt + output occupancy for the latest API request only;
	// input/output/cache counters and calculateCost cover ALL requests in this message.
	const latest = [...requests.values()].at(-1)!;
	output.usage.totalTokens = latest.input + latest.output + latest.cacheRead + latest.cacheWrite;
	const total = output.usage.cost;
	const fields = ["input", "output", "cacheRead", "cacheWrite", "total"] as const;
	for (const key of fields) total[key] = 0;
	for (const leg of requests.values()) {
		const cost = calculateCost(leg.price, { ...leg, totalTokens: 0, cost: { ...total } });
		for (const key of fields) total[key] += cost[key];
	}
	const promptTokens = output.usage.input + output.usage.cacheRead + output.usage.cacheWrite;
	const cachePct = promptTokens > 0 ? Math.round(output.usage.cacheRead / promptTokens * 100) : 0;
	const reasoningText = reasoning != null ? ` reasoning=${reasoning}` : "";
	debug(`usage: in=${output.usage.input} out=${output.usage.output} cacheRead=${output.usage.cacheRead} cacheWrite=${output.usage.cacheWrite} total=${output.usage.totalTokens}${reasoningText} cachePct=${cachePct}% model=${model.id}`);
}

// Log the *served* context window reported by an SDK result message
// (modelUsage[id].contextWindow), which can differ from the window pi
// registered (model.contextWindow) when the runtime entitlement doesn't
// match the docs — e.g. bare Opus served 200K on Pro, or [1m] not honored.
// The result message's modelUsage is otherwise discarded; this makes the
// gap observable. See issue #18.
function logServedContextWindow(label: string, message: SDKMessage, model: Model<any>): void {
	const modelUsage = (message as any).modelUsage as Record<string, { contextWindow?: number; maxOutputTokens?: number }> | undefined;
	if (!modelUsage) return;
	for (const [k, v] of Object.entries(modelUsage)) {
		debug(`${label}: served contextWindow=${v.contextWindow ?? "?"} maxOutputTokens=${v.maxOutputTokens ?? "?"} servedModel=${k} registered=${model.contextWindow}`);
	}
}

// --- Effort level mapping ---
// Pi reasoning levels → CC SDK effort levels

const REASONING_TO_EFFORT: Record<string, EffortLevel> = {
	minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "max", max: "max",
};

const VALID_EFFORTS = new Set<string>(["low", "medium", "high", "xhigh", "max"]);

// Prefer the model's own thinkingLevelMap (per-model overrides — e.g. a map can
// route xhigh→xhigh where the generic table maps xhigh→max). pi-ai's catalog
// ships a map for most Claude models; the table above covers models without
// one, and the levels a map leaves unnamed. A null entry means the level is
// unsupported on that model: no effort argument is sent, so Claude Code's own
// default applies rather than the generic table's value. Map values are
// provider-generic strings, so a map value is trusted only when it names a
// level CC accepts.
function effortForReasoning(model: Model<any>, reasoning: string | undefined): EffortLevel | undefined {
	if (!reasoning) return undefined;
	const mapped = model.thinkingLevelMap?.[reasoning];
	if (mapped === undefined) return REASONING_TO_EFFORT[reasoning];
	return VALID_EFFORTS.has(mapped as EffortLevel) ? mapped as EffortLevel : undefined;
}

// --- Provider helpers: misc ---

function mapStopReason(reason: string | undefined): "stop" | "length" | "toolUse" {
	switch (reason) {
		case "tool_use": return "toolUse";
		case "max_tokens": return "length";
		case "end_turn": default: return "stop";
	}
}

function parsePartialJson(input: string, fallback: Record<string, unknown>): Record<string, unknown> {
	if (!input) return fallback;
	try { return JSON.parse(input); } catch { return fallback; }
}


// --- Provider: streaming function ---
//
// Push-based streaming with MCP tool bridge:
// 1. streamSimple starts a query() and kicks off consumeQuery() in background
// 2. consumeQuery() iterates the SDK generator, pushing events to currentPiStream
// 3. On tool_use: ends the current pi stream, nulls it out. The MCP handler
//    blocks the generator naturally — no events arrive until resolved.
// 4. Pi executes the tool, calls streamSimple again. We swap in the new stream,
//    resolve the MCP handler, and the generator unblocks — events flow to new stream.
//
// Note: resetTurnState clears turnSawStreamEvent while the generator may still
// have queued messages from the previous turn. This is safe because step 3 nulls
// currentPiStream, so any leftover messages hit the `!ctx().currentPiStream` guard
// in consumeQuery and are skipped before resetTurnState runs.

const completedStreams = new WeakSet<object>();

function markStreamComplete(stream: AssistantMessageEventStream | null): void {
	if (stream) completedStreams.add(stream as object);
}

function claimCurrentPiStream(stream: AssistantMessageEventStream, label: string, c: QueryContext, options: SimpleStreamOptions | undefined): void {
	if (c.currentPiStream && !completedStreams.has(c.currentPiStream as object)) {
		debug(`WARNING: currentPiStream overwritten before terminal event (${label}); activeQuery=${Boolean(c.activeQuery)} pendingHandlers=${c.pendingToolCalls.size}`);
	}
	c.currentPiStream = stream;
	c.currentOnResponse = options?.onResponse;
}

function ensureTurnStarted(c: QueryContext): void {
	if (!c.turnStarted && c.currentPiStream && c.turnOutput) {
		c.currentPiStream!.push({ type: "start", partial: c.turnOutput });
		c.turnStarted = true;
	}
}

/** The turn's message while its stream is still open. Once the stream has ended,
 *  Pi holds that very object as a finished message (and has saved it), so it must
 *  not change: a late abort or error marking a delivered toolUse turn "aborted"
 *  made Pi drop the call from later requests while keeping its result. */
function openTurnOutput(c: QueryContext): AssistantMessage | null {
	return c.currentPiStream ? c.turnOutput : null;
}

function finalizeCurrentStream(c: QueryContext, stopReason?: string): void {
	if (!c.currentPiStream || !c.turnOutput) return;
	debug(`provider: finalizeCurrentStream called, stopReason=${stopReason}, turnOutput=${JSON.stringify({stopReason: c.turnOutput!.stopReason, error: c.turnOutput!.errorMessage})}`);
	if (!c.turnStarted) ensureTurnStarted(c);
	const stream = c.currentPiStream;
	if (c.turnOutput.stopReason === "error") {
		stream!.push({ type: "error", reason: "error", error: c.turnOutput });
	} else {
		const reason = stopReason === "length" ? "length" : "stop";
		stream!.push({ type: "done", reason, message: c.turnOutput });
	}
	markStreamComplete(stream);
	stream!.end();
	c.currentPiStream = null;
}

/** Maps Anthropic stream events to pi stream events (text, thinking, toolcall).
 *  On message_stop with tool_use: ends currentPiStream so pi can execute the tool. */
function processStreamEvent(
	message: SDKMessage,
	customToolNameToPi: Map<string, string>,
	model: Model<any>,
	c: QueryContext,
): void {
	if (!c.currentPiStream || !c.turnOutput) return;
	c.turnSawStreamEvent = true;
	const event = (message as SDKMessage & { event: any }).event;

	if (event?.type === "message_start") {
		// Still open from an earlier message_start: Claude Code gave up on that
		// stream and is retrying it. Its blocks were never completed.
		if (c.turnStreamOpen) dropAbandonedStreamBlocks(c, `restreamed as ${event.message?.id}`);
		c.turnToolCallIds = [];
		c.turnStreamMessageId = event.message?.id;
		// Keep model as the selected model: Pi uses it to restore the session.
		if (event.message?.model) c.turnOutput.responseModel = event.message.model;
		c.turnStreamOpen = true;
		c.turnStreamBlockStart = c.turnBlocks.length;
		if (event.message?.usage) updateUsage(c.turnOutput, event.message.usage, model, c.turnStreamMessageId);
		return;
	}

	if (event?.type === "content_block_start") {
		ensureTurnStarted(c);
		if (event.content_block?.type === "text") {
			c.turnBlocks.push({ type: "text", text: "", index: event.index });
			c.currentPiStream!.push({ type: "text_start", contentIndex: c.turnBlocks.length - 1, partial: c.turnOutput });
		} else if (event.content_block?.type === "thinking") {
			c.turnBlocks.push({ type: "thinking", thinking: "", thinkingSignature: "", index: event.index });
			c.currentPiStream!.push({ type: "thinking_start", contentIndex: c.turnBlocks.length - 1, partial: c.turnOutput });
		} else if (event.content_block?.type === "tool_use") {
			const piName = piToolNameFor(event.content_block.name, customToolNameToPi);
			if (!piName) {
				debug(`processStreamEvent: skipping tool_use for unserved tool ${event.content_block.name} [${event.content_block.id}] — ${event.content_block.name === TOOL_SEARCH_TOOL ? "CC runs its tool search" : "CC rejects it and retries"}`);
				return;
			}
			c.turnToolCallIds.push(event.content_block.id);
			c.turnBlocks.push({
				type: "toolCall", id: event.content_block.id,
				name: piName,
				arguments: (event.content_block.input as Record<string, unknown>) ?? {},
				partialJson: "", index: event.index,
			});
			c.currentPiStream!.push({ type: "toolcall_start", contentIndex: c.turnBlocks.length - 1, partial: c.turnOutput });
		} else {
			debug("processStreamEvent: unhandled content_block_start type", event.content_block?.type);
		}
		return;
	}

	if (event?.type === "content_block_delta") {
		const index = c.turnBlocks.findIndex((b: any) => b.index === event.index);
		const block = c.turnBlocks[index];
		if (!block) return;
		if (event.delta?.type === "text_delta" && block.type === "text") {
			block.text += event.delta.text;
			c.currentPiStream!.push({ type: "text_delta", contentIndex: index, delta: event.delta.text, partial: c.turnOutput });
		} else if (event.delta?.type === "thinking_delta" && block.type === "thinking") {
			block.thinking += event.delta.thinking;
			c.currentPiStream!.push({ type: "thinking_delta", contentIndex: index, delta: event.delta.thinking, partial: c.turnOutput });
		} else if (event.delta?.type === "input_json_delta" && block.type === "toolCall") {
			block.partialJson += event.delta.partial_json;
			block.arguments = parsePartialJson(block.partialJson, block.arguments);
			c.currentPiStream!.push({ type: "toolcall_delta", contentIndex: index, delta: event.delta.partial_json, partial: c.turnOutput });
		} else if (event.delta?.type === "signature_delta" && block.type === "thinking") {
			block.thinkingSignature = (block.thinkingSignature ?? "") + event.delta.signature;
		} else {
			debug("processStreamEvent: unhandled content_block_delta type", event.delta?.type);
		}
		return;
	}

	if (event?.type === "content_block_stop") {
		const index = c.turnBlocks.findIndex((b: any) => b.index === event.index);
		const block = c.turnBlocks[index];
		if (!block) return;
		delete block.index;
		if (block.type === "text") {
			c.currentPiStream!.push({ type: "text_end", contentIndex: index, content: block.text, partial: c.turnOutput });
		} else if (block.type === "thinking") {
			c.currentPiStream!.push({ type: "thinking_end", contentIndex: index, content: block.thinking, partial: c.turnOutput });
		} else if (block.type === "toolCall") {
			c.turnSawToolCall = true;
			block.arguments = mapToolArgs(
				block.name, parsePartialJson(block.partialJson, block.arguments),
			);
			delete block.partialJson;
			c.currentPiStream!.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: c.turnOutput });
		}
		return;
	}

	if (event?.type === "message_delta") {
		if (event.delta?.stop_reason === "refusal") {
			debug("provider: response stopped by a safety classifier (refusal)");
		}
		c.turnOutput.stopReason = mapStopReason(event.delta?.stop_reason);
		if (event.usage) updateUsage(c.turnOutput, event.usage, model, c.turnStreamMessageId);
		return;
	}

	if (event?.type === "message_stop") {
		dropUnfinishedStreamBlocks(c, `message_stop for ${c.turnStreamMessageId}`);
		c.turnStreamOpen = false;
	}

	if (event?.type === "message_stop" && c.turnSawToolCall) {
		// Tool call complete — end this pi stream. The SDK will still yield an
		// assistant message for this turn, but currentPiStream=null causes
		// consumeQuery to skip it. The MCP handler blocks the generator until
		// pi delivers the tool result via the next streamSimple call.
		c.turnOutput.stopReason = "toolUse";
		const stream = c.currentPiStream;
		stream!.push({ type: "done", reason: "toolUse", message: c.turnOutput });
		markStreamComplete(stream);
		stream!.end();
		c.currentPiStream = null;

		// Cursor is updated by the next streamSimple call (tool result delivery path)
		// which sets cursor = context.messages.length with the post-tool-result context.
		return;
	}

	if (event?.type !== "message_stop" && event?.type !== "ping") {
		debug("processStreamEvent: unhandled event type", event?.type);
	}
}

/** Remove the blocks of the message that just stopped which never got their own
 *  content_block_stop, because the stream was cut inside them. A tool call left
 *  that way carries whatever JSON survived the cut — `{}` when no delta landed at
 *  all — under an id Claude Code drops from its own conversation before resuming
 *  the turn, so it will never dispatch that id and nothing could answer a result
 *  keyed to it; pi would reject the call, and its result would sit unmatched while
 *  the resumed call waited in a handler. A thinking block left that way has no
 *  signature.
 *
 *  Per block rather than per message: Claude Code keeps the blocks that did
 *  complete, tool calls included, and one it dispatched while pi was never told is
 *  the same deadlock the other way round. Nothing here ends the pi turn — with no
 *  finished tool call left the resume is more of this same turn, and a turn ended
 *  here would leave the real call with no stream to arrive on. */
function dropUnfinishedStreamBlocks(c: QueryContext, why: string): void {
	const dropped: string[] = [];
	for (let i = c.turnBlocks.length - 1; i >= c.turnStreamBlockStart; i--) {
		// `index` is deleted at content_block_stop, so it marks a block that never closed.
		if (c.turnBlocks[i].index === undefined) continue;
		dropped.push(`${c.turnBlocks[i].type}${c.turnBlocks[i].id ? `[${c.turnBlocks[i].id}]` : ""}`);
		c.turnBlocks.splice(i, 1);
	}
	if (!dropped.length) return;
	debug(`dropUnfinishedStreamBlocks: ${why}; dropped ${dropped.reverse().join(",")}`);
	c.turnToolCallIds = c.turnBlocks.filter((b: any) => b.type === "toolCall").map((b: any) => b.id);
	c.turnSawToolCall = c.turnBlocks.some((b: any) => b.type === "toolCall");
}

/** Remove the blocks a stream Claude Code abandoned mid-message. Their own
 *  content_block_stop never came, so a thinking block has no signature and a tool
 *  call is one CC will never dispatch; left in, pi would run the tool and the turn
 *  would wait on a handler that never comes, or the next request would replay a
 *  broken block.
 *  The fallback then restarts those indices. pi's normal provider path tolerates that;
 *  pi-agent-core's experimental harness frame encoder keys blocks by contentIndex and
 *  rejects a repeated start, so it would need a change there to drive this provider. */
function dropAbandonedStreamBlocks(c: QueryContext, why: string): void {
	const dropped = c.turnBlocks.splice(c.turnStreamBlockStart);
	debug(`dropAbandonedStreamBlocks: ${why}; dropped ${dropped.length} blocks from ${c.turnStreamMessageId} types=${dropped.map((b: any) => b.type).join(",")}`);
	c.turnToolCallIds = [];
	c.turnSawToolCall = c.turnBlocks.some((b: any) => b.type === "toolCall");
	c.turnStreamOpen = false;
}

// The SDK always yields `assistant` messages (completed content blocks) after streaming.
// When stream_events already delivered the content, this is a no-op. But after
// resetTurnState (e.g. tool result delivery), if the next turn's assistant message
// arrives before any stream_events, this is the primary content path. Must maintain
// the same stream lifecycle as processStreamEvent — including ending the stream on
// tool_use to prevent deadlock with the MCP handler.
//
// It is also the content path when a stream stalls: Claude Code drops it and asks
// again without streaming ("Error streaming, falling back to non-streaming mode"),
// and the answer arrives as one assistant message, under a new message id, with no
// stream_events of its own. turnSawStreamEvent is already set by the dead stream,
// so gating on it alone dropped that message: its tool calls never reached pi, CC
// sat in the MCP handler waiting for their results, and the turn hung on "Working"
// until the user aborted it.
function processAssistantMessage(message: SDKMessage, model: Model<any>, customToolNameToPi: Map<string, string>, c: QueryContext): void {
	const assistantMsg = (message as any).message;
	if (!assistantMsg?.content) return;
	// Claude Code reports API failures and its own quota/context notices as a
	// `<synthetic>` assistant message: a report, not model output. Streaming its text
	// pins the turn's output before the failure it describes, and a consumer that only
	// fails over before output commits (pi-model-fallback-alias) then cannot reach the
	// next provider. Keep the wording on the failed turn — the error event carries it —
	// but emit no events, so the turn still reads as a call that produced no output.
	// Issue #162.
	if (assistantMsg.model === "<synthetic>") {
		// The report can follow a stalled stream whose non-streaming retry also failed;
		// drop the abandoned partial blocks (unsigned thinking, a tool call CC will never
		// dispatch) the way the fallback path below would.
		if (c.turnSawStreamEvent && c.turnStreamOpen) dropAbandonedStreamBlocks(c, "synthetic failure report");
		debug(`processAssistantMessage: <synthetic> message, keeping ${assistantMsg.content.length} block(s) off the stream`);
		for (const block of assistantMsg.content) {
			if (block.type === "text" && block.text) c.turnBlocks.push({ type: "text", text: block.text });
			else debug("processAssistantMessage: unhandled <synthetic> block type", block.type);
		}
		if (assistantMsg.usage && c.turnOutput) updateUsage(c.turnOutput, assistantMsg.usage, model);
		return;
	}
	if (c.turnSawStreamEvent) {
		// Same id was already delivered; a new id is CC's non-streaming fallback.
		// Drop the stalled stream's partial blocks if it never stopped. Deliberately
		// deliver even if it stopped, at the risk of duplication if CC renumbers it.
		const id = assistantMsg.id;
		if (!id || !c.turnStreamMessageId || id === c.turnStreamMessageId) {
			if (assistantMsg.usage && c.turnOutput) updateUsage(c.turnOutput, assistantMsg.usage, model, id ?? c.turnStreamMessageId);
			return;
		}
		if (c.turnStreamOpen) dropAbandonedStreamBlocks(c, `non-streaming fallback ${id}`);
	}
	c.turnToolCallIds = [];
	if (assistantMsg.model && c.turnOutput) c.turnOutput.responseModel = assistantMsg.model;
	debug(`processAssistantMessage fallback: ${assistantMsg.content.length} blocks, types=${assistantMsg.content.map((b: any) => b.type).join(",")}`);
	for (const block of assistantMsg.content) {
		if (block.type === "text" && block.text) {
			ensureTurnStarted(c);
			c.turnBlocks.push({ type: "text", text: block.text });
			const idx = c.turnBlocks.length - 1;
			c.currentPiStream?.push({ type: "text_start", contentIndex: idx, partial: c.turnOutput });
			c.currentPiStream?.push({ type: "text_delta", contentIndex: idx, delta: block.text, partial: c.turnOutput });
			c.currentPiStream?.push({ type: "text_end", contentIndex: idx, content: block.text, partial: c.turnOutput });
		} else if (block.type === "thinking") {
			ensureTurnStarted(c);
			c.turnBlocks.push({ type: "thinking", thinking: block.thinking ?? "", thinkingSignature: block.signature ?? "" });
			const idx = c.turnBlocks.length - 1;
			c.currentPiStream?.push({ type: "thinking_start", contentIndex: idx, partial: c.turnOutput });
			if (block.thinking) c.currentPiStream?.push({ type: "thinking_delta", contentIndex: idx, delta: block.thinking, partial: c.turnOutput });
			c.currentPiStream?.push({ type: "thinking_end", contentIndex: idx, content: block.thinking ?? "", partial: c.turnOutput });
		} else if (block.type === "tool_use") {
			const piName = piToolNameFor(block.name, customToolNameToPi);
			if (!piName) {
				debug(`processAssistantMessage: skipping tool_use for unserved tool ${block.name} [${block.id}] — CC rejects it and retries`);
				continue;
			}
			ensureTurnStarted(c);
			c.turnSawToolCall = true;
			c.turnToolCallIds.push(block.id);
			c.turnBlocks.push({
				type: "toolCall", id: block.id,
				name: piName,
				arguments: mapToolArgs(piName, block.input),
			});
			const idx = c.turnBlocks.length - 1;
			const toolBlock = c.turnBlocks[idx];
			c.currentPiStream?.push({ type: "toolcall_start", contentIndex: idx, partial: c.turnOutput });
			c.currentPiStream?.push({ type: "toolcall_end", contentIndex: idx, toolCall: toolBlock as any, partial: c.turnOutput });
		} else {
			debug("processAssistantMessage: unhandled block type", block.type);
		}
	}
	if (assistantMsg.usage && c.turnOutput) updateUsage(c.turnOutput, assistantMsg.usage, model, assistantMsg.id);

	// End the stream on tool_use, same as processStreamEvent's message_stop handler.
	if (c.turnSawToolCall && c.currentPiStream && c.turnOutput) {
		c.turnOutput.stopReason = "toolUse";
		const stream = c.currentPiStream;
		stream.push({ type: "done", reason: "toolUse", message: c.turnOutput });
		markStreamComplete(stream);
		stream.end();
		c.currentPiStream = null;
	}
}

/** Background consumer: iterates the SDK generator, pushing events to currentPiStream.
 *  Runs until the query ends. Per turn, the SDK yields stream_events (deltas), then
 *  an assistant message (completed blocks). On tool_use, the stream is ended by
 *  whichever path handles it first (processStreamEvent or processAssistantMessage),
 *  and the MCP handler blocks the generator until pi delivers the tool result. */
/** How long stdin stays open after a result that followed a steer. CC starts a
 *  queued steer's turn within milliseconds of the result (3 ms observed). */
const UNDRAINED_STEER_GRACE_MS = 500;

/** Close CC's stdin at a result, unless a steer went in since the last one.
 *  CC usually drains a steer at the next model call, but not always: then the
 *  turn ends, CC runs the steer as a turn of its own, and with stdin closed every
 *  MCP tool call in it fails at once ("interrupted before a result was
 *  received") and later steers are lost. So hold the close for a short grace;
 *  consumeQuery cancels it when that turn starts, and its result closes stdin. */
function endInputAfterResult(c: QueryContext): void {
	if (c.deferredInputEnd) clearTimeout(c.deferredInputEnd);
	c.deferredInputEnd = null;
	const promptStream = c.promptStream;
	if (!c.steerSinceResult) {
		promptStream?.end();
		return;
	}
	c.steerSinceResult = false;
	c.deferredInputEnd = setTimeout(() => {
		c.deferredInputEnd = null;
		promptStream?.end();
	}, UNDRAINED_STEER_GRACE_MS);
	c.deferredInputEnd.unref?.();
}

function reportModelSwitch(
	message: Extract<SDKMessage, { subtype: "model_refusal_fallback" }>,
	c: QueryContext,
	blocks: Map<string, AssistantMessage["content"]>,
): void {
	const session = c.piSessionId ?? captureSessionId ?? message.session_id;
	const { original_model: asked, fallback_model: answering, scope = "session", direction } = message;
	recordRefusal({ kind: "model_switch", session, asked, answering, scope, direction, category: message.api_refusal_category ?? null });

	const open = openTurnOutput(c);
	if (scope === "session" && open && message.retracted_message_uuids?.length) {
		const removed = new Set(message.retracted_message_uuids.flatMap(id => blocks.get(id) ?? []));
		if (removed.size) open.content = open.content.filter(block => !removed.has(block));
	}
	const line = scope === "local"
		? `Claude Code requested ${asked}; ${answering} answered only this side request. The session model is unchanged.`
		: `Claude Code requested ${asked}; ${answering} now answers for this Claude Code session.`;
	piUI?.notify(line, "warning");
	// Pi flushes context-only messages after tool results. A steer would
	// start another turn even after a one-shot agent's final answer.
	if (isOwnPiSession({ sessionId: c.piSessionId ?? undefined })) sendSwitchNotice?.(line);
}

async function consumeQuery(
	sdkQuery: ReturnType<typeof query>,
	customToolNameToPi: Map<string, string>,
	model: Model<any>,
	wasAborted: () => boolean,
	queryCtx: QueryContext,
): Promise<{ capturedSessionId?: string; lastAssistantUuid?: string }> {
	let capturedSessionId: string | undefined;
	let lastAssistantUuid: string | undefined;
	const notices = new Set<string>();
	// Only blocks still in the open Pi message are eligible for retraction.
	const blocks = new Map<string, AssistantMessage["content"]>();
	let refused = false;
	let resolved = false;
	const finishRefusal = () => {
		if (refused && !resolved) {
			recordRefusal({ kind: "turn", session: queryCtx.piSessionId ?? captureSessionId ?? capturedSessionId, model: model.id });
			piUI?.notify("Claude's safety classifier stopped part of this reply. Check the answer is complete.", "warning");
		}
		refused = resolved = false;
	};

	for await (const message of sdkQuery) {
		if (RECORD_STREAM_PATH) appendFileSync(RECORD_STREAM_PATH, `${JSON.stringify(message)}\n`);
		if (wasAborted()) break;
		// Output after a result that followed a steer: CC is running the steer it
		// left queued as a new turn. Its MCP tool answers come back over stdin, so
		// stdin stays open until that turn's own result.
		if (queryCtx.deferredInputEnd && (message.type === "assistant" || message.type === "stream_event" || message.type === "user")) {
			clearTimeout(queryCtx.deferredInputEnd);
			queryCtx.deferredInputEnd = null;
			debug("consumeQuery: CC started a turn from a steer it did not drain mid-turn; keeping stdin open");
		}

		await reportHeldRateLimit(queryCtx, model);
		// A resolution can precede the last refusal delta or arrive after a tool
		// call closes Pi's stream. Don't infer a switch from a delta alone.
		if (message.type === "system" && (message.subtype === "model_refusal_fallback" || message.subtype === "model_refusal_no_fallback")) {
			if (message.uuid && notices.has(message.uuid)) continue;
			notices.add(message.uuid);
			if (message.subtype === "model_refusal_no_fallback") {
				const session = queryCtx.piSessionId ?? captureSessionId ?? message.session_id;
				resolved = true;
				recordRefusal({ kind: "turn", session, model: message.original_model, category: message.api_refusal_category ?? null });
				continue;
			}
			if (message.scope !== "local") resolved = true;
			reportModelSwitch(message, queryCtx, blocks);
			continue;
		}
		if ((message.type === "assistant" || message.type === "stream_event") && (message.parent_tool_use_id || ("agent_id" in message && message.agent_id))) continue;
		if (message.type === "stream_event" && message.event.type === "message_delta" && message.event.delta.stop_reason === "refusal") refused = true;
		if (message.type === "result") finishRefusal();
		// Everything below the currentPiStream guard is content, which there is
		// nowhere to put once a turn has ended on a tool call. These three are not
		// content and must not share that gate:
		//
		// - stdin: nothing else closes the CLI's stdin now that the prompt is a
		//   streamed generator (isSingleUserTurn=false), so missing this hangs the query.
		// - the failure a `result` carries: it is the only record that the turn
		//   failed at all. Behind the guard, a 429 arriving at a tool boundary set
		//   no stopReason, no errorMessage, and logged nothing — the turn simply
		//   ended empty.
		// - rate-limit events: notifications to the user, which are most likely to
		//   fire during exactly the long tool-using turns the guard was skipping.
		let resultError: string | undefined;
		if (message.type === "result") {
			endInputAfterResult(queryCtx);
			logServedContextWindow("result", message, model);
			resultError = resultErrorText(message);
			if (resultError !== undefined) {
				// Consume the rejection alongside the failure it caused, so a later
				// unrelated failure on this query doesn't inherit the label.
				if (queryCtx.rateLimitRejection) {
					resultError = describeRateLimitFailure(queryCtx.rateLimitRejection, resultError);
					queryCtx.rateLimitRejection = null;
				}
				debug(`consumeQuery: error result, subtype=${message.subtype}, error=${resultError}`);
				const open = openTurnOutput(queryCtx);
				if (open) {
					open.stopReason = "error";
					open.errorMessage = resultError;
				} else {
					queryCtx.closedTurnFailure = resultError;
				}
			}
		}
		if (message.type === "rate_limit_event") {
			const info = (message as any).rate_limit_info;
			debug("consumeQuery: rate_limit_event", JSON.stringify(info).slice(0, 300));
			if (info) queryCtx.heldRateLimit = info;
			await reportHeldRateLimit(queryCtx, model);
			if (info?.status === "rejected") {
				// Held so the failure Claude Code sends next can be named as a rate limit.
				queryCtx.rateLimitRejection = info;
				// The "rate limit reached" notice below supersedes warnings; re-arm so the next
				// window's warnings fire even if it opens straight into allowed_warning.
				queryCtx.lastRateLimitWarnStep = null;
				queryCtx.lastRateLimitWarnThreshold = undefined;
				// resetsAt is Unix seconds, not milliseconds.
				const resetsAt = info.resetsAt ? new Date(info.resetsAt * 1000).toLocaleTimeString() : "unknown";
				piUI?.notify(`Claude subscription rate limit reached (${info.rateLimitType ?? "unknown"}) — resets at ${resetsAt}`, "warning");
			} else if (info?.status === "allowed") {
				// Back under the threshold (window reset) — re-arm the warning dedupe.
				queryCtx.lastRateLimitWarnStep = null;
				queryCtx.lastRateLimitWarnThreshold = undefined;
			} else if (info?.status === "allowed_warning") {
				// utilization is a fraction (0..1); allowed_warning fires once it crosses surpassedThreshold.
				const percent = Math.round((info.utilization ?? 0) * 100);
				// The SDK emits one event per request, so only re-notify when the level
				// rises past a new 5% step or the threshold changes.
				const step = Math.floor(percent / 5);
				const rose = queryCtx.lastRateLimitWarnStep === null || step > queryCtx.lastRateLimitWarnStep;
				if (rose || info.surpassedThreshold !== queryCtx.lastRateLimitWarnThreshold) {
					queryCtx.lastRateLimitWarnStep = step;
					queryCtx.lastRateLimitWarnThreshold = info.surpassedThreshold;
					piUI?.notify(`Claude rate limit warning: ${percent}% used (${info.rateLimitType ?? ""})`, "warning");
				}
			}
			continue;
		}
		// The transcript's newest assistant record, for the warm-restart pointer.
		// Taken whether or not a Pi stream is waiting: the record is written either way.
		if (message.type === "assistant" && message.parent_tool_use_id === null && message.uuid) lastAssistantUuid = message.uuid;
		if (message.type === "assistant" && message.parent_tool_use_id === null && queryCtx.cacheTtl) {
			const body = (message as { message?: { id?: string; model?: string } }).message;
			if (body?.id && body.id !== queryCtx.cacheAnnouncedId) {
				queryCtx.cacheAnnouncedId = body.id;
				emitPiEvent?.(CACHE_CHANNEL, { ttl: queryCtx.cacheTtl, source: queryCtx.cacheTtlSource, sessionId: capturedSessionId ?? queryCtx.liveSessionId, model: body.model, at: Date.now() });
			}
		}
		if (!queryCtx.currentPiStream || !queryCtx.turnOutput) continue;

		switch (message.type) {
			case "stream_event":
				processStreamEvent(message, customToolNameToPi, model, queryCtx);
				if (!queryCtx.currentPiStream) blocks.clear();
				break;
			case "assistant": {
				const output = queryCtx.turnOutput;
				// CC emits a normalized assistant record as each block completes.
				// Don't assign earlier blocks in the same stream to this UUID.
				const start = queryCtx.turnSawStreamEvent && message.message.id === queryCtx.turnStreamMessageId
					? Math.max(queryCtx.turnStreamBlockStart, output.content.length - message.message.content.length)
					: output.content.length;
				processAssistantMessage(message, model, customToolNameToPi, queryCtx);
				if (message.uuid) blocks.set(message.uuid, output.content.slice(start));
				if (!queryCtx.currentPiStream) blocks.clear();
				break;
			}
			case "result": {
					// The failure itself was recorded above the guard, along with the served
					// context window. What is left here is the success path: push the result
					// text when no assistant message already delivered it.
					if (resultError === undefined && !queryCtx.turnSawStreamEvent && message.subtype === "success") {
					ensureTurnStarted(queryCtx);
					const text = message.result || "";
					queryCtx.turnBlocks.push({ type: "text", text });
					const idx = queryCtx.turnBlocks.length - 1;
					queryCtx.currentPiStream?.push({ type: "text_start", contentIndex: idx, partial: queryCtx.turnOutput });
					queryCtx.currentPiStream?.push({ type: "text_delta", contentIndex: idx, delta: text, partial: queryCtx.turnOutput });
					queryCtx.currentPiStream?.push({ type: "text_end", contentIndex: idx, content: text, partial: queryCtx.turnOutput });
				}
				break;
			}
			case "system":
				if ((message as any).subtype === "init" && (message as any).session_id) {
					capturedSessionId = (message as any).session_id;
					queryCtx.liveSessionId = capturedSessionId ?? null;
				}
				break;
			case "user":
				// SDK echo of the user prompt — no stream events to emit. Note it
				// carries only prompts and tool results: a steer CC drained at a
				// tool boundary is recorded in its session transcript as a
				// `queued_command` attachment and never reaches this stream, which
				// is why the mid-turn steering tripwire has to live in the
				// integration test.
				break;
			default:
				debug("consumeQuery: unhandled SDK message type", message.type);
				break;
		}
	}

	finishRefusal();
	// DEBUG: trace when consumeQuery exits
	debug(`consumeQuery: for-await loop exited, wasAborted=${wasAborted()}, capturedSessionId=${capturedSessionId?.slice(0, 8) ?? "none"}`);

	return { capturedSessionId, lastAssistantUuid };
}

/** The trailing user turn as content blocks, or null if there isn't one.
 *  Blocks rather than text so image steers keep their images. */
function steerBlocks(messages: Context["messages"]): ContentBlockParam[] | null {
	const blocks = extractUserPromptBlocks(messages);
	if (blocks) return blocks;
	const text = extractUserPrompt(messages);
	return text ? [{ type: "text", text }] : null;
}

/** A steer that never made it into CC's session. The cursor has already counted
 *  it, so count-based sync would skip it forever — rebuild instead, which
 *  re-imports the message from pi's context. */
function steerMissedSession(text: string): void {
	if (!sharedSession) return;
	sharedSession = { ...sharedSession, needsRebuild: true };
	debug(`provider: steer never reached CC, marked session for rebuild: ${text.slice(0, 60)}`);
}

/** Releases this turn's tool results to their MCP handlers, after first pushing
 *  any steer to CC.
 *
 *  The ordering is mandatory, not an optimization. The steer and the MCP tool
 *  result travel back to CC over the same stdin FIFO. Awaiting the push ack
 *  (which resolves only once the SDK's write to stdin completed) before
 *  resolving any handler guarantees CC enqueues the steer *before* it reads the
 *  tool result, so its post-tool-call drain sees it and acts on it this turn.
 *  Resolve first and the steer misses the drain, silently degrading to
 *  follow-up semantics.
 *
 *  Both the post-tool-call drain and the FIFO ordering are CC CLI internals,
 *  not SDK contract — tests/int-tool-message.mjs is the tripwire if they move. */
async function deliverToolResults(
	c: QueryContext,
	results: McpResult[],
	steer: ContentBlockParam[] | null,
	contextLength: number,
): Promise<void> {
	if (steer) {
		const text = steer.map((b) => (b.type === "text" ? b.text : "[image]")).join("\n");
		if (!c.promptStream) {
			debug(`WARNING: steer with no prompt stream, dropping: ${text.slice(0, 60)}`);
			steerMissedSession(text);
		} else {
			try {
				await c.promptStream.push(userMessage(steer, "next"));
				c.steerSinceResult = true;
				debug(`provider: steer written to CC stdin before tool result: ${text.slice(0, 60)}`);
			} catch (error) {
				// The query is ending — pushing further input would wedge tool-result
				// delivery, so the steer doesn't reach this query. It is still in
				// pi's context, and the caller has already advanced the session
				// cursor past it, so force a rebuild or CC would never see it.
				debug(`provider: steer push rejected, delivering tool result anyway:`, error);
				steerMissedSession(text);
			}
		}
	}

	debug(`provider: tool results, ${results.length} results, ${c.pendingToolCalls.size} waiting handlers, ctx.msgs=${contextLength}`);
	for (const result of results) {
		const id = result.toolCallId;
		if (id && c.pendingToolCalls.has(id)) {
			const pending = c.pendingToolCalls.get(id)!;
			c.pendingToolCalls.delete(id);
			debug(`provider: resolving ${pending.toolName} [${id}]${result.isError ? " (error)" : ""}`, JSON.stringify(result.content).slice(0, 200));
			pending.resolve(result);
		} else if (id) {
			c.pendingResults.set(id, result);
			debug(`provider: queued result [${id}] (${c.pendingResults.size} pending)`);
		} else {
			debug(`WARNING: tool result without toolCallId, cannot match`);
		}
		if (c.pendingToolCalls.size > 0 && c.pendingResults.size > 0) {
			debug(`BUG: both maps non-empty! handlers=${c.pendingToolCalls.size} results=${c.pendingResults.size}`);
		}
	}
	if (c.pendingToolCalls.size > 0) {
		debug(`WARNING: ${c.pendingToolCalls.size} MCP handlers still waiting after delivering ${results.length} results`);
		piUI?.notify(`Claude bridge: ${c.pendingToolCalls.size} tool handler(s) still waiting — provider may be stuck`, "warning");
	}
}

/** Abort teardown for one query: settle everything that would otherwise be left
 *  awaiting a subprocess we are about to kill. The pump abandons iteration on
 *  abort, so an in-flight prompt-stream push would hang forever and take
 *  tool-result delivery with it. */
function drainForAbort(c: QueryContext, promptStream: PromptStream): void {
	promptStream.fail(new Error("Operation aborted"));
	c.releasePendingToolCalls("Operation aborted");
}

/** Provider entry point. Pi calls this for each new prompt and each tool result.
 *  Two cases: tool result delivery (active query) or fresh query. */
function streamClaudeAgentSdk(model: Model<any>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream {
	showStartupNoticeOnce();
	const piContext = context;
	const promptParts = transcriptPromptParts(context);
	const systemState = piAi.getCurrentSystemMessage(context.messages);
	const resourceSections = systemState?.sections && !piAi.contentText(systemState.content)
		? Object.fromEntries(Object.entries(systemState.sections).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
		: undefined;
	context = toBridgeContext(context);
	// A summary extension's fork request carries the whole history, wake prompts
	// included, and must not touch the live query: route it before anything else.
	if (isForkRequest(options)) return forkRequestStreamFn(model, context, options);
	// Also reject concurrent/reentrant replay while execution outcome is unknown.
	wakeRecoveryBoundary.assertNotRetired(context.messages);
	// Pi's one-off summarizers (including /bug) deliberately disable caching
	// and carry one user request without tools. Never send them into the live
	// Claude conversation or try to resolve them as a captured agent prompt.
	if (isOneOffSummary(context, options)) return isolatedStreamFn(model, context, options);
	const stream = newAssistantMessageEventStream();

	// DEBUG: trace followUp message triggering
	const lastMsgRole = context.messages[context.messages.length - 1]?.role;
	debug(`provider: streamClaudeAgentSdk called, activeQuery=${!!ctx().activeQuery}, lastMsgRole=${lastMsgRole}, isReentrant=${ctx().activeQuery !== null}`);

	const activeQuery = ctx().activeQuery !== null;
	const allResults = activeQueryContexts.size > 0 ? extractAllToolResults(context) : [];
	const resultCtx = allResults.length > 0 ? contextForToolResults(allResults) : undefined;
	const isReentrantUserQuery = activeQuery && lastMsgRole === "user" && allResults.length === 0;
	if (isReentrantUserQuery) {
		debug(`provider: active query user-only call treated as reentrant fresh query, waitingHandlers=${ctx().pendingToolCalls.size}, ctx.msgs=${context.messages.length}`);
	}

	// --- Tool result delivery ---
	// Pi appends tool results to context and calls back. Extract this turn's results
	// (everything after the last assistant message) and match against waiting MCP
	// handlers. Results that arrive before their handler get queued in pendingResults.
	// The live Claude Code process holds the history it started from. If Pi's
	// history was rewritten underneath it since (an extension's boundary
	// compaction or context_edit, which fire no event the bridge sees), feeding
	// it these results would carry on from the old transcript. Treat it like a
	// mid-turn session_compact: release the live query, then continue the turn
	// from a session rebuilt from Pi's current history.
	if (resultCtx && resultCtx === ctx() && sharedSession && !sharedSession.needsRebuild && sharedPrefixChanged(context.messages)) {
		const label = "history-rewrite";
		debug(`${label}: Pi's history changed under the live query (cursor=${sharedSession.cursor}, msgs=${context.messages.length}) — continuing the turn from a rebuilt session`);
		sharedSession = { ...sharedSession, needsRebuild: true };
		midTurnContinuation = label;
		void tearDownLiveQueryForCompaction(label)
			.then(() => forwardStream(streamClaudeAgentSdk(model, piContext, options), stream))
			.catch((error) => {
				stream.push({ type: "error", reason: "error", error: newAssistantOutput(model, "", "error", errorMessage(error)) });
				markStreamComplete(stream);
				stream.end();
			});
		return stream;
	}
	if (resultCtx) {
		claimCurrentPiStream(stream, "tool-result", resultCtx, options);
		resultCtx.resetTurnState(model);
		// User messages (steer/followUp) pi injected into context during the
		// active query: a steer sent while a tool was executing, drained by pi at
		// the turn boundary and appended alongside the tool result.
		const steer = lastMsgRole === "user" ? steerBlocks(context.messages) : null;
		// Delivery is async because the steer must reach CC's stdin *before* the
		// tool result does — see deliverToolResults. Detached so the provider
		// still returns its stream synchronously.
		void deliverToolResults(resultCtx, allResults, steer, context.messages.length);
		// The shared cursor tracks the top-level conversation. A reentrant subagent
		// delivering its own results would drag it to that subagent's message count
		// — observed pulling a parent from 5 back to 3, which cost the parent's next
		// turn a full rebuild and a flushed prompt cache.
		if (sharedSession && resultCtx === ctx()) {
			sharedSession.cursor = context.messages.length;
			sharedSession.prefix = prefixDigest(context.messages, context.messages.length);
			const epoch = persistedRewriteEpoch();
			if (epoch !== undefined) sharedSession.epoch = epoch;
		}
		resultCtx.latestCursor = Math.max(resultCtx.latestCursor, context.messages.length);
		return stream;
	}

	// A tool result with no live query to take it is an orphan (below), the turn
	// pi compacted underneath us, whose query the session_compact handler already
	// tore down, or the result of another provider's tool call: the model was
	// switched to this one while that tool ran, and the turn is ours to finish.
	// The flag is consumed here whatever the outcome: a stale one must not turn a
	// later orphan into a query.
	// Only a result delivered on an aborted signal is an orphan: after an abort
	// during a tool call, pi calls back with the run's already-aborted signal. One
	// that arrives otherwise (a restart or durable host resuming a run, a crash, a
	// stall, a retry) resumes the turn (upstream #174).
	const continuation = lastMsgRole === "toolResult"
		? midTurnContinuation ?? (endsOnForeignToolCall(context.messages) ? "provider-switch"
			: options?.signal?.aborted ? null : "resume")
		: null;
	midTurnContinuation = null;

	// --- Orphaned tool result (e.g. user aborted a tool call) ---
	// The query is gone but pi still delivered the result. Nothing to do — just
	// emit end_turn so pi waits for the next real user message.
	const lastMsg = context.messages[context.messages.length - 1];
	if (lastMsg?.role === "toolResult" && !continuation) {
		debug(`provider: orphaned tool result after abort, emitting end_turn`);
		if (sharedSession && activeQueryContexts.size === 0) {
			sharedSession.cursor = context.messages.length;
			sharedSession.prefix = prefixDigest(context.messages, context.messages.length);
		}
		// No query owns this result, so there is no context to reset: resetTurnState
		// on the top-level ctx() would replace a live parent's turnOutput mid-stream,
		// stranding the blocks it had already emitted. A throwaway context just
		// supplies the empty message this turn ends with.
		const c = new QueryContext();
		c.resetTurnState(model);
		queueMicrotask(() => {
			stream.push({ type: "done", reason: "stop", message: c.turnOutput });
			markStreamComplete(stream);
			stream.end();
		});
		return stream;
	}

	// --- Fresh query ---
	const spawnCwd = (options as { cwd?: string } | undefined)?.cwd ?? sessionCwdFor(options?.sessionId);
	let envConfig: ProviderEnv | undefined;
	let cacheTtl: CacheTtlResolution = { ttl: "5m", source: "config" };
	let toolSearch: ToolSearchPlan = toolSearchPlan(undefined);
	try {
		const gone = missingWorkingDirectory(spawnCwd);
		if (gone) throw gone;
		const providerConfig = loadConfig(spawnCwd, true).provider;
		envConfig = providerConfig?.env;
		cacheTtl = resolveProcessCacheTtl(providerConfig?.cacheTtl);
		toolSearch = toolSearchPlan(providerConfig?.toolSearch);
	}
	catch (error) {
		stream.push({ type: "error", reason: "error", error: newAssistantOutput(model, "", "error", errorMessage(error)) });
		markStreamComplete(stream);
		stream.end();
		return stream;
	}
	// Resolve before claiming/resetting a QueryContext. While a lease is pending,
	// another spawn can start; re-evaluate reentrancy when this spawn is ready.
	const startQuery = (resolvedEnv: NodeJS.ProcessEnv) => {
	wakeRecoveryBoundary.assertNotRetired(context.messages);

	// 1. Determine reentrancy. Reentrant queries get their own QueryContext so
	//    background subagents can run concurrently with the parent query.
	const isReentrant = ctx().activeQuery !== null;
	const queryCtx = isReentrant ? new QueryContext() : ctx();
	debug(`provider: fresh query setup, isReentrant=${isReentrant}, activeContexts=${activeQueryContexts.size}`);

	// Resolved first: an unaccountable system prompt throws, and doing that before
	// anything is claimed or reset leaves no half-built query behind — in particular
	// no stream claimed on the shared context that nobody will ever end.
	const { mcpTools, customToolNameToSdk, customToolNameToPi } = resolveMcpTools(context, askClaudeToolName);
	// Build from what Pi loaded for this run, so `--no-context-files` and
	// `--no-skills` reach Claude Code by leaving nothing to forward. A sub-agent's
	// custom override embeds its parent's assembled Pi prompt; recursive projection
	// replaces that exact inherited prompt with its already-safe portable parts.
	let promptCapture: ReturnType<typeof resolveProviderCapture>;
	try {
		promptCapture = resolveProviderCapture(context.systemPrompt, promptParts, resourceSections);
	} catch (error) {
		// A timer/intercom wake skips before_agent_start, so its prompt can be
		// unverifiable. End it quietly and let agent_settled resubmit it as an
		// ordinary user turn, which captures current policy. User turns still throw.
		// expectedWakePrompt is set only when a run started without before_agent_start.
		if (isReentrant || expectedWakePrompt === undefined || !isPromptCaptureError(error)) {
			if (!isReentrant) {
				wakeRecoveryPending = false;
				wakeRecoveryBoundary.invalidate();
			}
			throw error;
		}
		debug(`provider: blocked wake, scheduling user-turn recovery: ${(error as Error).message}`);
		wakeRecoveryPending = true;
		const c = new QueryContext();
		c.resetTurnState(model);
		// This output is a policy barrier, not an inferred assistant reply.
		// Its process-local capability keeps the original wake in the current
		// recovery prompt instead of importing an unfinished user tail into CC.
		wakeRecoveryBoundary.markBlocked(c.turnOutput!, context.messages);
		queueMicrotask(() => {
			stream.push({ type: "done", reason: "stop", message: c.turnOutput });
			markStreamComplete(stream);
			stream.end();
		});
		return stream;
	}
	const systemPromptAppend = promptCapture
		? projectPromptCapture(promptCapture, {
			skillReadTool: mcpTools.some((tool) => tool.name === "read") ? "mcp" : "none",
		})
		: undefined;

	// Retired recovery contexts fail before history sync and SDK construction.
	// A fresh ordinary prompt is explicit new authority, never an automatic retry.
	const recoveredWake = !isReentrant && wakeRecoveryBoundary.prepare(context.messages);
	if (recoveredWake && sharedSession) {
		// Actual SDK/CC resume retains its previous append-system-prompt on reuse.
		// Recovery has just verified CURRENT policy. Unless the session's snapshot
		// already holds exactly that policy, import priors into a new session so
		// it reaches the wire; leave the old saved history untouched (forceRotate
		// prevents the rebuild's in-place delete/save). See promptSnapshots.
		if (recoveryNeedsRebuild(sharedSession, systemPromptAppend)) {
			sharedSession = { ...sharedSession, needsRebuild: true, forceRotate: true };
		} else {
			debug(`provider: wake recovery resumes session ${sharedSession.sessionId.slice(0, 8)}, whose prompt snapshot already holds the verified policy`);
		}
	}

	// 2. Fresh child context — constructor already gave us clean Maps and empty
	//    arrays. For a reused top-level context, clear explicitly.
	claimCurrentPiStream(stream, "fresh-query", queryCtx, options);
	// A held event belongs to the query that received it, not to this request.
	queryCtx.heldRateLimit = undefined;
	queryCtx.pendingToolCalls.clear();
	queryCtx.pendingResults.clear();
	// Stale ids would let a late result from the previous query route here via
	// contextForToolResults — which now means pushing its steer into this
	// query's stdin, not just mismatching a map.
	queryCtx.turnToolCallIds = [];
	// A steer pushed into an earlier query on this context is not queued in this one.
	queryCtx.steerSinceResult = false;
	if (queryCtx.deferredInputEnd) clearTimeout(queryCtx.deferredInputEnd);
	queryCtx.deferredInputEnd = null;
	queryCtx.resetTurnState(model);
	queryCtx.latestCursor = 0;
	queryCtx.piSessionId = options?.sessionId ?? null;

	const cwd = (options as { cwd?: string } | undefined)?.cwd ?? sessionCwdFor(options?.sessionId);
	// cliModel is the actual id sent to Claude Code (may carry [1m]); model.id is the
	// pi-registered id. Log cliModel so debug lines reflect what CC actually received.
	const cliModel = claudeCodeModelId(model, longContextSettings);
	// Only the conversation this Pi session is having may rebuild the shared
	// session from a rewritten history. Nested queries and other sessions' agents
	// get a clean start instead (see syncSharedSession).
	const topLevel = !isReentrant && isOwnPiSession(options);
	const syncResult = syncSharedSession(context.messages, cwd, customToolNameToSdk, cliModel, { topLevel, ...(topLevel ? { adopt: { append: systemPromptAppend } } : {}) });
	const { sessionId: resumeSessionId } = syncResult;
	const promptBlocks = extractUserPromptBlocks(context.messages);
	let promptText = extractUserPrompt(context.messages) ?? "";
	// All three history/text/image splits above used the same boundary. Consume
	// it once before dispatch, so a replayed suffix cannot re-run the old wake.
	if (!isReentrant) wakeRecoveryBoundary.consume(context.messages);

	// Mid-turn continuation: the rebuild above wrote pi's compacted history, tool
	// results and all, so the transcript now ends on a tool_result carrier. The
	// resume prompt continues the turn as an ordinary prompt, so Claude Code has
	// taken the SDK's initialize request, and Pi's system prompt with it, before
	// the model runs (see MID_TURN_RESUME_PROMPT).
	if (continuation) {
		debug(`provider: mid-turn continuation (${continuation}) — resuming ${resumeSessionId?.slice(0, 8) ?? "none"} with the resume prompt`);
		promptText = continuation === "resume" ? CONTINUE_AFTER_RESUME_PROMPT : MID_TURN_RESUME_PROMPT;
	}

	// Guard: empty prompt means the last context message isn't a user message.
	// This should never happen with per-query state — dump diagnostics if it does.
	if (!promptText && !promptBlocks) {
		diagDump("empty_prompt", {
			contextLength: context.messages.length,
			lastMsgRole: lastMsg?.role,
			isReentrant,
			activeQueryContexts: activeQueryContexts.size,
			activeQueryExists: queryCtx.activeQuery !== null,
			sharedSession: sharedSession ? { sessionId: sharedSession.sessionId.slice(0, 8), cursor: sharedSession.cursor } : null,
			messageRoles: context.messages.map((m, i) => `[${i}]${m.role}`).join(" "),
		});
		// Recover: use a continuation prompt so the SDK doesn't send an empty text block
		promptText = "[continue]";
	}

	// Always stream the prompt rather than passing a string: a parked input
	// generator is what lets us write steers to CC's stdin mid-turn. The cost is
	// that `isSingleUserTurn` is false, so the SDK no longer closes stdin on the
	// first result — consumeQuery ends the stream explicitly instead, or the
	// query would never terminate.
	const promptStream = makePromptStream();
	void promptStream.push(userMessage(continuation ? [{ type: "text", text: promptText }] : promptBlocks ?? [{ type: "text", text: promptText }]))
		.catch((error) => debug(`provider: initial prompt push rejected:`, error));
	queryCtx.promptStream = promptStream;
	const mcpServers = buildMcpServers(mcpTools, queryCtx, toolSearch.alwaysLoad);
	// Claude Code's interrupted-turn resume (which mid-turn continuations used
	// before MID_TURN_RESUME_PROMPT) fires its API request as soon as startup settles, without waiting for SDK MCP servers to connect; tools that
	// are not in by then are absent from the resumed turn, and the model ends it
	// having only described the call it meant to make. CC does run
	// UserPromptSubmit hooks for the resume prompt and blocks on them, so the hook
	// holds the request until CC itself reports our server connected. Our
	// tools/list handler running is not enough: CC still has to take the answer
	// in, and with a real session's ~40k tokens of tools the hook's reply
	// overtook it in about half of the overflow recoveries tested. A pushed prompt already waits for
	// the connection (both pinned in tests/int-tool-listing-gate.mjs), but every
	// fresh query is gated anyway: it costs one status round trip, and it keeps
	// the guarantee if CC stops waiting. The cap only guards against a server
	// that never connects, in which case the turn proceeds as it would have anyway.
	let gatedQuery: ReturnType<typeof query> | undefined;
	const toolListingHooks = mcpServers
		? { UserPromptSubmit: [{ hooks: [makeToolListingGate(mcpServers[MCP_SERVER_NAME].listed, async () => {
			const statuses = gatedQuery ? await gatedQuery.mcpServerStatus() : [];
			return statuses.some((s) => s.name === MCP_SERVER_NAME && s.status === "connected");
		})] }] }
		: undefined;

	// MCP auto-loading suppression: CC reads MCP servers from ~/.claude.json (top-level
	// + per-project) and .mcp.json. Since pi executes tools (not CC), those are pure
	// token overhead. --strict-mcp-config tells the binary to use ONLY mcpServers passed
	// programmatically and ignore filesystem MCP entries — applied unconditionally because
	// settingSources is left at CC's default, which loads all sources.
	const strictMcpConfigEnabled = providerSettings.strictMcpConfig !== false;
	const claudeExecutable = providerSettings.pathToClaudeCodeExecutable;

	// Prefer the model's own thinkingLevelMap; see effortForReasoning.
	const effort = effortForReasoning(model, options?.reasoning);

	const extraArgs: Record<string, string | null> = { model: cliModel };
	if (strictMcpConfigEnabled) extraArgs["strict-mcp-config"] = null;
	// Opus 4.7 defaults thinking.display to "omitted" (empty thinking text in stream).
	// Force summarized so thinking_delta events arrive. See anthropics/claude-agent-sdk-python#830.
	if (effort) extraArgs["thinking-display"] = "summarized";

	// Suppress claude.ai cloud MCP servers (Figma/Canva/etc. auto-discovered via OAuth
	// when the user is logged into Anthropic). These are a separate code path from
	// filesystem MCP and are NOT blocked by --strict-mcp-config or settingSources=undefined.
	// The native CC binary gates them on env var ENABLE_CLAUDEAI_MCP_SERVERS: setting it
	// to "0"/"false"/"no"/"off" makes the loader return early before any cloud fetch.
	// DISABLE_AUTO_COMPACT=1: pi owns context-management and propagates its own
	// /compact via session_compact (see handler in default export). Letting CC
	// also autocompact would double-flush the prompt cache and races pi's
	// threshold with CC's, including CC's anti-thrashing guard (issue #8).
	// Manual /compact in CC still works (we never invoke it).
	if (cacheTtl.source === "override") debug(`provider: prompt cache TTL ${cacheTtl.ttl} (override)`);
	else if (cacheTtl.ttl !== "5m") debug(`provider: prompt cache TTL ${cacheTtl.ttl}`);
	const toolSearchOptions = toolSearchQueryOptions(toolSearch);
	if (toolSearch.enabled) debug(`provider: tool search on, ${toolSearch.alwaysLoad.size} tool(s) always loaded`);
	// Everything this query adds over the resolved provider env; a forked summary re-sends it.
	const envOverlay = { ...toolSearchOptions.env };
	const providerEnvSetsTtl = envConfig !== undefined && Object.hasOwn(envConfig, "CLAUDE_CODE_PROMPT_CACHE_TTL");
	// The TTL reported is the one in the env the child actually receives.
	const { env: childEnv, report: cacheReport } = applyCacheTtl({ ...resolvedEnv, ...envOverlay }, cacheTtl, providerEnvSetsTtl);
	queryCtx.cacheTtl = cacheReport.ttl;
	queryCtx.cacheTtlSource = cacheReport.source;
	const queryOptions: NonNullable<Parameters<typeof query>[0]["options"]> = {
		cwd,
		env: childEnv,
		// Empty unless tool search is on, which needs Claude Code's own ToolSearch.
		tools: toolSearchOptions.tools,
		permissionMode: "bypassPermissions",
		includePartialMessages: true,
		// includeGitInstructions:false drops the gitStatus block from the preset.
		// That block is the trailing suffix of the cached system block, and a
		// git-state transition (new file, staging, commit) rewrites it — busting
		// the prompt cache for the whole conversation from there on (see
		// diag/probe-git-cache.mjs). The bridge re-invokes CC per turn, so this
		// hit on every transition. Cost here is nil: the setting also strips
		// CC's git-workflow guidance from its Bash tool prompt, but the provider
		// path runs CC with `tools: []`, so those definitions never ship.
		// AskClaude keeps CC's native tools and its guidance — unaffected.
		settings: {
			...claudeCodeSettings(providerSettings),
			claudeMdExcludes: CLAUDE_MD_EXCLUDES,
			includeGitInstructions: false,
		},
		systemPrompt: {
			type: "preset", preset: "claude_code",
			append: systemPromptAppend ? systemPromptAppend : undefined,
		},
		extraArgs,
		...(effort ? { effort } : {}),
		...(mcpServers ? { mcpServers } : {}),
		...(toolListingHooks ? { hooks: toolListingHooks } : {}),
		...(resumeSessionId ? { resume: resumeSessionId } : {}),
		// Claude Code copies the transcript to a new id (reported in system/init)
		// and leaves the original, and its prompt snapshot, untouched.
		...(resumeSessionId && syncResult.fork ? { forkSession: true } : {}),
		...(claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {}),
		...makeCliDebugOptions("provider", envConfig !== undefined),
	};

	debug("provider: fresh query",
		`model=${cliModel} msgs=${context.messages.length} tools=${mcpTools.length}`,
		`resume=${resumeSessionId?.slice(0, 8) ?? "none"}${syncResult.fork ? " (fork)" : ""} effort=${effort ?? "default"}`,
		`mode=${continuation ? "continuation" : "prompt"}`,
		`ctxFiles=${promptCapture?.contextFiles.length ?? 0} strictMcp=${strictMcpConfigEnabled}`,
		`prompt=${promptText.slice(0, 60)}${promptBlocks ? " [+images]" : ""}`);

	if (!isReentrant) {
		const { env: _env, mcpServers: _servers, hooks: _hooks, resume: _resume, forkSession: _fork, debug: _debug, debugFile: _debugFile, stderr: _stderr, ...shared } = queryOptions;
		forkShape = { cwd, options: shared, envConfig, envOverlay, cacheTtl, providerEnvSetsTtl, toolDefs: toolDefsFor(mcpTools, toolSearch.alwaysLoad) };
	}

	// 3. Start SDK query and claim it for this context
	let wasAborted = false;
	try {
		providerEnvResolver.assertFresh(resolvedEnv);
		if (envConfig !== undefined && options?.signal?.aborted) throw new Error("claude-bridge: provider.env resolution aborted");
	} catch (error) {
		promptStream.fail(new Error("provider environment unavailable"));
		if (queryCtx.promptStream === promptStream) queryCtx.promptStream = null;
		if (queryCtx.currentPiStream === stream) queryCtx.currentPiStream = null;
		throw error;
	}
	const sdkQuery = query({ prompt: promptStream.stream, options: queryOptions }, syncResult.parentSessionId);
	queryCtx.liveSessionId = null;
	gatedQuery = sdkQuery;
	queryCtx.activeQuery = sdkQuery;
	activeQueryContexts.add(queryCtx);

	// 4. Capture context for abort handling
	const abortCtx = queryCtx;

	const requestAbort = () => {
		// interrupt() asks the CLI to stop gracefully; close() kills it immediately.
		// Both are needed — interrupt alone lets the current API call finish.
		void sdkQuery.interrupt().catch(() => {});
		try { sdkQuery.close(); } catch {}
	};
	const onAbort = () => {
		wasAborted = true;
		drainForAbort(abortCtx, promptStream);
		requestAbort();
	};
	if (options?.signal) {
		if (options.signal.aborted) onAbort();
		else options.signal.addEventListener("abort", onAbort, { once: true });
	}

	// Background consumer — runs until query ends
	const done = consumeQuery(sdkQuery, customToolNameToPi, model, () => wasAborted, queryCtx)
		.then(async ({ capturedSessionId, lastAssistantUuid }) => {
			debug(`provider: consumeQuery completed, stopReason=${queryCtx.turnOutput?.stopReason}, error=${queryCtx.turnOutput?.errorMessage}, aborted=${wasAborted}` +
				(queryCtx.closedTurnFailure ? `, failure after the turn went to Pi=${queryCtx.closedTurnFailure}` : ""));

			// --- Abort detection in normal completion path ---
			if (wasAborted || options?.signal?.aborted) {
				if (sharedSession) sharedSession = { ...sharedSession, needsRebuild: true, forceRotate: true };
				debug(`provider: abort detected, marked sharedSession needsRebuild + forceRotate`);
				const open = openTurnOutput(queryCtx);
				if (open) {
					open.stopReason = "aborted";
					open.errorMessage = "Operation aborted";
				}
				const stream = queryCtx.currentPiStream;
				stream?.push({ type: "error", reason: "aborted", error: queryCtx.turnOutput! });
				markStreamComplete(stream);
				stream?.end();
				queryCtx.currentPiStream = null;
				queryCtx.heldRateLimit = undefined;
				return;
			}

			// --- Capture session ID ---
			const sessionId = capturedSessionId ?? sharedSession?.sessionId;
			if (syncResult.preserveSharedSession) {
				if (capturedSessionId && capturedSessionId !== sharedSession?.sessionId) {
					deleteSession(capturedSessionId, cwd, process.env.CLAUDE_CONFIG_DIR);
					debug(`provider: query done, deleted ephemeral session ${capturedSessionId.slice(0, 8)} to preserve shared session`);
				}
				debug(`provider: query done, ignoring captured session ${capturedSessionId?.slice(0, 8) ?? "none"} to preserve shared session`);
			} else if (sessionId) {
				const cursor = Math.max(context.messages.length, queryCtx.latestCursor, sharedSession?.cursor ?? 0);
				debug(`provider: query done, session=${sessionId.slice(0, 8)}, cursor=${cursor}`);
				advanceSharedSession(sessionId, context.messages, cursor, cwd, syncResult.epoch, lastAssistantUuid);
				// A fork inherits its parent's snapshot, which adoption checked
				// against this very append (adoptionRefusal).
				if ((syncResult.fresh || syncResult.fork) && !isReentrant) notePromptSnapshot(sessionId, systemPromptAppend);
			}

			if (!isReentrant && queryCtx.activeQuery === sdkQuery) {
				debug("provider: clearing activeQuery before final stream completion");
				queryCtx.activeQuery = null;
			}
			finalizeCurrentStream(queryCtx, queryCtx.turnOutput?.stopReason);
		})
		.catch((error) => {
			debug(`provider: query error, model=${cliModel}, aborted=${Boolean(options?.signal?.aborted)}, error=`, error);
			// An aborted query's held rate-limit event must not reach the next call's stream.
			if (wasAborted || options?.signal?.aborted) queryCtx.heldRateLimit = undefined;
			if ((wasAborted || options?.signal?.aborted) && sharedSession) {
				sharedSession = { ...sharedSession, needsRebuild: true, forceRotate: true };
			} else {
				sharedSession = null;
			}
			promptStream.fail(error instanceof Error ? error : new Error(String(error)));
			const open = openTurnOutput(queryCtx);
			if (open) {
				open.stopReason = options?.signal?.aborted ? "aborted" : "error";
				// The SDK drops its copy of the result text if any message follows the error
				// result, so prefer the cause consumeQuery recorded off the result itself.
				open.errorMessage ??= connectionHint(error instanceof Error ? error.message : String(error), baseUrl);
			}
			if (!isReentrant && queryCtx.activeQuery === sdkQuery) {
				queryCtx.releasePendingToolCalls("Query ended");
				debug("provider: clearing activeQuery before error stream completion");
				queryCtx.activeQuery = null;
			}
			const stream = queryCtx.currentPiStream;
			stream?.push({ type: "error", reason: (queryCtx.turnOutput?.stopReason ?? "error") as "aborted" | "error", error: queryCtx.turnOutput! });
			markStreamComplete(stream);
			stream?.end();
			queryCtx.currentPiStream = null;
		})
		.finally(() => {
			if (options?.signal) options.signal.removeEventListener("abort", onAbort);
			// Settle any ack still parked in the generator — the CLI is gone, so
			// nothing will resume it. Clear the handle only if a later query
			// hasn't already claimed the shared context.
			promptStream.fail(new Error("query ended"));
			if (queryCtx.promptStream === promptStream) queryCtx.promptStream = null;
			// A later query claiming this context sets activeQuery to its own handle;
			// null means the .then/.catch above cleared ours and nothing replaced it.
			// Testing only for `=== sdkQuery` would never fire on the non-reentrant
			// path, leaving the top-level context in the routing set forever — where a
			// later orphaned tool result matches its stale turnToolCallIds and takes
			// the delivery branch, returning a stream nothing ends.
			if (queryCtx.activeQuery === sdkQuery || queryCtx.activeQuery === null) {
				queryCtx.releasePendingToolCalls("Query ended");
				queryCtx.activeQuery = null;
				queryCtx.teardown = null;
				activeQueryContexts.delete(queryCtx);
			}
			sdkQuery.close();
		});
	// The abort path already settles everything a dying query leaves behind and
	// marks the session for a rotated rebuild, which is what a compaction
	// underneath the query needs too. `done` resolves after the finally above, so
	// an awaiting caller sees the context out of activeQueryContexts.
	queryCtx.teardown = () => {
		// A first turn or a fork may only have its id in the live query.
		if (topLevel && compactionParent !== null && queryCtx.liveSessionId) compactionParent = queryCtx.liveSessionId;
		onAbort();
		return done;
	};
	return stream;
	};
	// No env block: original synchronous spawn path, no lease or extra microtask.
	if (envConfig === undefined) return startQuery({ ...inheritedChildEnv(), ...CC_CHILD_ENV });
	void providerEnvResolver.resolve(envConfig, inheritedChildEnv(), CC_CHILD_ENV, options?.signal)
		.then((env) => startQuery(env))
		.catch((error) => {
			// Resolution failures never spawn or fall back to stored Claude login.
			const reason = options?.signal?.aborted ? "aborted" : "error";
			stream.push({ type: "error", reason, error: newAssistantOutput(model, "", reason, errorMessage(error)) });
			markStreamComplete(stream);
			stream.end();
		});
	return stream;
}

const TOOL_LISTING_GATE_CAP_MS = 10_000;
const TOOL_LISTING_GATE_POLL_MS = 25;

/** A UserPromptSubmit hook that lets the query's first prompt through once
 *  Claude Code has asked for the tool list (`listed`) and then reports the
 *  server connected (`isConnected`), or after the cap. The hook fires for every
 *  prompt of the query; once open, later steers pass straight through. */
function makeToolListingGate(listed: Promise<void>, isConnected: () => Promise<boolean>): HookCallback {
	let open = false;
	return async () => {
		if (open) return { continue: true };
		const started = Date.now();
		const outcome = await waitForToolListing(listed, isConnected, started + TOOL_LISTING_GATE_CAP_MS);
		open = true;
		const waited = Date.now() - started;
		if (outcome.kind === "connected") {
			debug(`provider: tool-listing gate: tools/list served after ${outcome.listedAfter}ms, ${MCP_SERVER_NAME} connected after ${waited}ms, releasing prompt`);
		} else {
			debug(`WARNING: tool-listing gate released after ${waited}ms before Claude Code reported ${MCP_SERVER_NAME} connected (${outcome.reason}) — the turn may run without tools`);
		}
		return { continue: true };
	};
}

type ToolListingOutcome =
	| { kind: "connected"; listedAfter: number }
	| { kind: "released"; reason: string };

async function waitForToolListing(listed: Promise<void>, isConnected: () => Promise<boolean>, deadline: number): Promise<ToolListingOutcome> {
	const started = Date.now();
	const beforeDeadline = <T>(work: Promise<T>): Promise<T | "capped"> => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const cap = new Promise<"capped">((resolve) => { timer = setTimeout(() => resolve("capped"), Math.max(0, deadline - Date.now())); });
		return Promise.race([work, cap]).finally(() => clearTimeout(timer));
	};
	if (await beforeDeadline(listed) === "capped") return { kind: "released", reason: "no tools/list" };
	const listedAfter = Date.now() - started;
	while (true) {
		let status: boolean | "capped";
		try {
			status = await beforeDeadline(isConnected());
		} catch (error) {
			return { kind: "released", reason: `status failed: ${error instanceof Error ? error.message : String(error)}` };
		}
		if (status === true) return { kind: "connected", listedAfter };
		if (status === "capped" || Date.now() >= deadline) return { kind: "released", reason: "not connected by the cap" };
		await beforeDeadline(new Promise((resolve) => setTimeout(resolve, TOOL_LISTING_GATE_POLL_MS)));
	}
}

/** Whether pi's history ends on tool results whose assistant message the rebuild
 *  will replay as a tool_use turn — the shape Claude Code's interrupted-turn
 *  resume looks for. convertPiMessages drops an assistant message with no content
 *  at all (an aborted turn), and a result behind one of those would be repaired
 *  into nothing CC can continue. */
/** Whether the trailing tool results answer a tool call another provider made.
 *  Ending that turn as an orphan would stop the agent mid-task with an empty
 *  reply (2026-10-11: a worker switched from a Codex model kept its uncommitted
 *  work idle for 20 minutes). */
function endsOnForeignToolCall(messages: Context["messages"]): boolean {
	if (!hasRebuildableToolTail(messages)) return false;
	let i = messages.length - 1;
	while (messages[i].role !== "assistant") i--;
	return (messages[i] as { provider?: string }).provider !== PROVIDER_ID;
}

function hasRebuildableToolTail(messages: Context["messages"]): boolean {
	let i = messages.length - 1;
	if (i < 0 || messages[i].role !== "toolResult") return false;
	while (i >= 0 && messages[i].role !== "assistant") i--;
	if (i < 0) return false;
	const assistant = messages[i];
	return assistant.role === "assistant" && assistant.content.some((block) => block.type === "toolCall");
}

/** Kill the top-level query pi has just compacted underneath. Its Claude Code
 *  process holds the pre-compaction transcript and is parked in an MCP handler
 *  waiting for tool results; releasing it lets the next provider call rebuild a
 *  session from the compacted history instead. No-op when nothing is live — a
 *  /compact at a turn boundary, or auto-compaction before a new prompt. */
const COMPACTION_TEARDOWN_TIMEOUT_MS = 10_000;

/** Kill the top-level query pi has just compacted underneath (see above).
 *  Bounded: Pi awaits this inside its compaction, and a query that never
 *  settles would leave the session "compacting" with no output and no way out
 *  but a model switch. Past the bound, drop the query's state so the next call
 *  is not mistaken for a nested one, and rebuild from a fresh session.
 *  Resolves true when the query settled in time. */
async function tearDownLiveQueryForCompaction(label: string, timeoutMs = COMPACTION_TEARDOWN_TIMEOUT_MS): Promise<boolean> {
	const c = ctx();
	if (!c.teardown) return true;
	debug(`${label}: tearing down live query (pendingToolCalls=${c.pendingToolCalls.size}) — its Claude Code process holds the pre-compaction transcript`);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const settled = await Promise.race([
		c.teardown().then(() => true, () => true),
		new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
	]);
	clearTimeout(timer);
	if (!settled) {
		debug(`${label}: live query did not settle within ${timeoutMs}ms; abandoning it`);
		c.releasePendingToolCalls("Query abandoned after compaction");
		c.activeQuery = null;
		c.teardown = null;
		activeQueryContexts.delete(c);
		if (sharedSession) sharedSession = { ...sharedSession, needsRebuild: true, forceRotate: true };
		return false;
	}
	debug(`${label}: live query released, activeContexts=${activeQueryContexts.size}`);
	return true;
}

/** Whether the session branch, after compaction, ends on a tool result — i.e.
 *  pi compacted inside a tool loop and will call the provider next to continue
 *  that loop rather than with a user prompt. */
function branchEndsOnToolResult(branch: ReadonlyArray<{ type: string; message?: { role?: string } }>): boolean {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "message") return entry.message?.role === "toolResult";
	}
	return false;
}

// --- AskClaude: prompt and wait ---

async function promptAndWait(
	prompt: string,
	mode: "full" | "read" | "none",
	toolCalls: Map<string, ToolCallState>,
	signal?: AbortSignal,
	options?: {
		systemPrompt?: string;
		appendSkills?: boolean;
		onStreamUpdate?: (responseText: string) => void;
		model?: string;
		thinking?: string;
		isolated?: boolean;
		context?: Context["messages"];
	},
): Promise<{ responseText: string; stopReason: string }> {
	const cwd = process.cwd();
	const requestedModel = options?.model ?? "opus";
	const model = resolveModel(requestedModel);
	const modelId = model?.id ?? requestedModel;
	const cliModel = model ? claudeCodeModelId(model, longContextSettings) : modelId;

	// Session resume for shared mode — reuse provider's session if it exists,
	// otherwise create one from pi's context.
	// Note: doesn't update sharedSession.cursor after completion, so the next
	// provider call will see missed messages and trigger a Case 4 rebuild.
	let resumeSessionId: string | null = null;
	let forkResume = false;
	if (!options?.isolated && options?.context?.length) {
		if (sharedSession) {
			// Provider already has a session — just resume from it
			// Any missed messages from other providers were already handled by the provider's Case 4
			resumeSessionId = sharedSession.sessionId;
			// Another process's transcript: never write into it.
			forkResume = sharedSession.fork === true;
		} else {
			// No provider session yet — create one from pi's context
			const contextWithPrompt = [...options.context, { role: "user" as const, content: prompt, timestamp: Date.now() }];
			const sync = syncSharedSession(contextWithPrompt as Context["messages"], cwd, undefined, cliModel);
			resumeSessionId = sync.sessionId;
		}
	}

	// Mode → disallowed tools
	const disallowedTools = MODE_DISALLOWED_TOOLS[mode] ?? [];

	// AskClaude uses Claude Code's native Read tool rather than Pi's MCP bridge.
	// Same resolver as the provider path: a prompt neither recorded nor derivable
	// throws here too, rather than silently sending Claude Code no skills.
	//
	// Resolved only when the answer would be used. The throw is justified by what a
	// miss would cost, so where it costs nothing — skills switched off, or no reader
	// to open a skill file with — an unrelated miss must not fail the call.
	const skillReadTool = disallowedTools.includes("Read") ? "none" : "native";
	const skillCapture = options?.appendSkills !== false && skillReadTool !== "none"
		? promptCaptures.resolveOrDerive(options?.systemPrompt)
		: undefined;
	const skillsBlock = skillCapture
		? renderSkillsBlock(collectPromptSkills(skillCapture), skillReadTool)
		: undefined;

	// Effort
	const effort = options?.thinking && options.thinking !== "off"
		? REASONING_TO_EFFORT[options.thinking] : undefined;

	const claudeExecutable = providerSettings.pathToClaudeCodeExecutable;

	const extraArgs: Record<string, string | null> = {
		"strict-mcp-config": null,
		model: cliModel,
	};
	if (effort) extraArgs["thinking-display"] = "summarized";

	debug("askClaude:",
		`mode=${mode} model=${modelId} cliModel=${cliModel} effort=${effort ?? "default"}`,
		`isolated=${options?.isolated ?? false} resume=${resumeSessionId?.slice(0, 8) ?? "none"}`,
		`skills=${Boolean(skillsBlock)} promptLen=${prompt.length}`);

	// skills: [] suppresses Claude Code's own skill listing, a system-reminder naming every
	// skill under the ~/.claude estate. The provider path gets this for free — `tools: []`
	// removes the Skill tool and the listing with it — but AskClaude runs on CC's native
	// tools, so it has to be asked for. Pi-side skills still arrive via skillsBlock below,
	// which is meant to be the only channel.
	const envConfig = loadConfig(cwd, true).provider?.env;
	const childEnv = envConfig === undefined ? { ...inheritedChildEnv(), ...CC_CHILD_ENV }
		: await providerEnvResolver.resolve(envConfig, inheritedChildEnv(), CC_CHILD_ENV, signal);
	providerEnvResolver.assertFresh(childEnv);
	const sdkQuery = query({
		prompt,
		options: {
			cwd,
			env: withCacheTtlOverride(childEnv),
			permissionMode: "bypassPermissions",
			settings: { ...claudeCodeSettings(providerSettings), claudeMdExcludes: CLAUDE_MD_EXCLUDES },
			skills: [],
			...(disallowedTools.length ? { disallowedTools } : {}),
			...(effort ? { effort } : {}),
			// Preset unconditionally: omitting it leaves the child on the SDK's bare default,
			// without the tool and permission guidance the bridge relies on everywhere else.
			// Whether pi has skills to append is unrelated to whether the child needs that.
			systemPrompt: { type: "preset", preset: "claude_code", append: skillsBlock },
			settingSources: ["user", "project"] as SettingSource[],
			extraArgs,
			...(resumeSessionId ? { resume: resumeSessionId } : {}),
			...(resumeSessionId && forkResume ? { forkSession: true } : {}),
			...(options?.isolated ? { persistSession: false } : {}),
			...(claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {}),
			...makeCliDebugOptions("askclaude", envConfig !== undefined),
		},
	});

	// Abort handling
	let wasAborted = false;
	const onAbort = () => {
		wasAborted = true;
		sdkQuery.interrupt().catch(() => { try { sdkQuery.close(); } catch {} });
	};
	if (signal?.aborted) { onAbort(); throw new Error("Aborted"); }
	signal?.addEventListener("abort", onAbort, { once: true });

	let responseText = "";
	let sdkMessageCount = 0;
	let textDeltaCount = 0;
	let resultSubtype: string | undefined;

	try {
		for await (const message of sdkQuery) {
			if (wasAborted) break;
			sdkMessageCount++;

			switch (message.type) {
				case "stream_event": {
					const event = (message as SDKMessage & { event: any }).event;
					// Text deltas → accumulate and stream
					if (event?.type === "content_block_delta" && event.delta?.type === "text_delta") {
						responseText += event.delta.text;
						textDeltaCount++;
						options?.onStreamUpdate?.(responseText);
					}
					// Tool call start → track for action summary progress
					if (event?.type === "content_block_start" && event.content_block?.type === "tool_use") {
						debug(`askClaude: tool_use start: ${event.content_block.name}`);
						toolCalls.set(event.content_block.id, {
							name: mapToolName(event.content_block.name),
							status: "running",
						});
					}
					break;
				}
				case "assistant": {
					// Update tool calls with full input for action summary
					for (const block of (message as any).message?.content ?? []) {
						if (block.type === "tool_use") {
							toolCalls.set(block.id, {
								name: mapToolName(block.name),
								status: "complete",
								rawInput: block.input,
							});
						}
					}
					break;
				}
				case "result": {
					resultSubtype = message.subtype;
					const r = message as any;
					if (r.usage) {
						debug(`askClaude: result usage: in=${r.usage.input_tokens} out=${r.usage.output_tokens} cacheRead=${r.usage.cache_read_input_tokens ?? 0} cacheWrite=${r.usage.cache_creation_input_tokens ?? 0} turns=${r.num_turns ?? "?"}`);
					}
					// Claude Code reports an API failure with `is_error` on a result whose
					// subtype is still "success", so without this the error text was returned
					// as Claude's answer and pi's model read a 429 as content. Throwing hands
					// it to the tool's own catch, which renders it as an error result.
					const failure = wasAborted ? undefined : resultErrorText(message);
					if (failure) throw new Error(failure);
					if (!responseText && message.subtype === "success" && message.result) {
						responseText = message.result;
					}
					break;
				}
			}
		}

		const stopReason = wasAborted ? "cancelled" : "stop";
		debug(`askClaude: done`,
			`stopReason=${stopReason} resultSubtype=${resultSubtype ?? "none"}`,
			`sdkMessages=${sdkMessageCount} textDeltas=${textDeltaCount} responseLen=${responseText.length}`,
			`toolCalls=${toolCalls.size}`);
		return { responseText, stopReason };
	} finally {
		signal?.removeEventListener("abort", onAbort);
		sdkQuery.close();
	}
}

// --- Extension registration ---

const DEFAULT_TOOL_DESCRIPTION_FULL = "Delegate to Claude Code for a second opinion or analysis (code review, architecture questions, debugging theories), or to autonomously handle a task. Defaults to read-only mode — use full mode when the user wants to delegate a task that requires changes. Prefer to handle straightforward tasks yourself.";
const DEFAULT_TOOL_DESCRIPTION = "Delegate to Claude Code for a second opinion or analysis (code review, architecture questions, debugging theories). Read-only — Claude Code can explore the codebase but not make changes. Prefer to handle straightforward tasks yourself.";

const PREVIEW_MAX_CHARS = 1000;
const PREVIEW_MAX_LINES = 6;

let askClaudeToolName = "AskClaude";

export default function (pi: ExtensionAPI) {
	emitPiEvent = (channel, data) => pi.events?.emit(channel, data);
	sendSwitchNotice = line => pi.sendMessage?.({ customType: "claude-bridge:model-switch", content: line, display: false }, { triggerTurn: false });
	// Disable non-essential Claude Code traffic (update checks, MCP registry, telemetry)
	process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";

	const config = loadConfig(process.cwd());
	debug("loadConfig: loaded"); // Never serialize config: arbitrary env literals may be credentials.
	providerSettings = config.provider ?? {};
	// We need these settings to know if we're eligible for 1M context on certain models
	// Validate at the boundary: a non-array here would throw inside every
	// claudeCodeModelId call and brick the extension at activation.
	const forceTwoHundredK = Array.isArray(providerSettings.forceTwoHundredK)
		? providerSettings.forceTwoHundredK.filter((id): id is string => typeof id === "string")
		: undefined;
	longContextSettings = {
		plan: providerSettings.plan ?? "pro",
		longContextExtraUsage: providerSettings.longContextExtraUsage ?? false,
		forceTwoHundredK,
	};
	const registeredModels = applyLongContext(MODELS, longContextSettings);

	if (!config.startupNoticeShown) {
		if (config.provider?.plan === undefined) pendingNotices.push('Are you using a Max plan? You need to set provider.plan to "max" to unlock 1M context in Opus.');
		if (config.askClaude?.enabled === undefined) pendingNotices.push("The AskClaude tool is opt-in only. Set askClaude.enabled to use it.");
	}

	// The event options remain mutable through later before_agent_start handlers.
	let lastSystemPromptOptions: BuildSystemPromptOptions | undefined;
	let basePromptBeforeHandlers: string | undefined;

	// Extensions that own compaction for this session, from `compaction:claim`.
	const compactionClaims = new Set<string>();
	let sessionBranch: (() => Parameters<typeof branchEndsOnToolResult>[0]) | undefined;
	// Extensions that rewrite history check this before relying on the bridge to
	// pass the rewrite on; an older bridge never answers, so they fail safe.
	const announceCapabilities = () => {
		pi.events?.emit(CAPABILITIES_CHANNEL, { v: 1, historyRewrite: 1, boundaryEvent: "flowing-view:boundary", compactionClaim: true,
			cacheEvent: CACHE_CHANNEL, forkSummaryHeader: FORK_REQUEST_HEADER });
	};

	// Reset shared session on pi session lifecycle events
	const clearSession = (event: string) => {
		debug(`${event}: clearing session ${sharedSession?.sessionId?.slice(0, 8) ?? "none"}`);
		sharedSession = null;
		compactionParent = null;
		persistedPointerKey = undefined;
		promptCaptures.clear();
		promptCompositionError = undefined;
		lastSystemPromptOptions = undefined;
		basePromptBeforeHandlers = undefined;
		wakePrompt = undefined;
		lastResourceRefreshPrompt = undefined;
		expectedWakePrompt = undefined;
		midTurnContinuation = null;
		wakeRecoveryPending = false;
		wakeRecoveryBoundary.clear();

		// Clear the global streamSimple if this instance registered it.
		// This allows /reload to work — the old instance clears the flag so
		// the new instance can register fresh without wrapping stale state.
		const g = globalThis as Record<symbol, any>;
		if (g[ACTIVE_STREAM_SIMPLE_KEY] === streamClaudeAgentSdk) {
			debug(`${event}: clearing ACTIVE_STREAM_SIMPLE_KEY`);
			g[ACTIVE_STREAM_SIMPLE_KEY] = undefined;
		}
	};
	pi.on("session_start", (event, ctx) => {
		announceCapabilities();
		piUI = ctx.ui;
		piMode = ctx.mode;
		captureSessionId = ctx?.sessionManager?.getSessionId?.();
		// A host serving many sessions from one process has one process cwd;
		// Claude Code must run in, and load instructions from, the session's.
		if (captureSessionId && ctx?.cwd) rememberSessionCwd(captureSessionId, ctx.cwd);
		sessionBranch = () => ctx.sessionManager.getBranch();
		sessionBranchSource = typeof ctx?.sessionManager?.getBranch === "function" ? () => ctx.sessionManager.getBranch() : undefined;
		appendSessionEntry = typeof pi.appendEntry === "function" ? (customType, data) => pi.appendEntry(customType, data) : undefined;
		const globals = promptCaptureReloadGlobals();
		if (event.reason === "reload") {
			const carrier = globals[PROMPT_CAPTURE_RELOAD_KEY];
			delete globals[PROMPT_CAPTURE_RELOAD_KEY];
			if (isPromptCaptureCarrier(carrier)) {
				promptCaptures.restore(carrier.captures);
				wakePrompt = carrier.wakePrompt;
				debug(`session_start:reload: restored ${carrier.captures.length} prompt captures`);
			}
		} else {
			delete globals[PROMPT_CAPTURE_RELOAD_KEY];
			if (event.reason === "new" || event.reason === "resume" || event.reason === "fork") {
				clearSession(`session_start:${event.reason}`);
			}
			// A process that starts on an existing session (startup with --continue,
			// or /resume) restores that session's captures from disk, so its first
			// timer/intercom wake resolves exactly as it would have before the restart.
			// Any resource drift since then still goes through resolveResourceUpdate;
			// anything else still fails closed.
			if (event.reason === "startup" || event.reason === "resume") {
				try {
					const carrier = loadPromptCaptures(captureSessionId);
					if (carrier) {
						promptCaptures.restore(carrier.captures);
						wakePrompt = carrier.wakePrompt;
						debug(`session_start:${event.reason}: restored ${carrier.captures.length} persisted prompt captures`);
					}
				} catch (error) {
					debug(`session_start:${event.reason}: unreadable persisted prompt captures`, error);
				}
				if (event.reason === "startup") prunePromptCaptures();
			}
		}
	});
	// `--system-prompt` replaces pi's default rather than adding to it, but Claude
	// Code's preset carries its own tool and permission guidance that the bridge
	// still depends on, so both flags are forwarded as an append.
	function recordSystemPrompt(systemPrompt: string, options: BuildSystemPromptOptions, nativePrompt?: string, wrappedBase?: string): void {
		// Bind ordinary wrappers to the current native rendering, in either hook
		// order. Never infer ownership from policy-looking tags inside the wrapper.
		if (options.forceSystemPrompt !== undefined) {
			const mcpBlock = options.sections?.mcp_servers
				? `\n\n<mcp_servers>\n${options.sections.mcp_servers}\n</mcp_servers>` : undefined;
			const nativeWithoutMcp = mcpBlock && nativePrompt?.endsWith(mcpBlock)
				? nativePrompt.slice(0, -mcpBlock.length) : undefined;
			if (nativePrompt !== undefined && nativePrompt !== systemPrompt && systemPrompt.includes(nativePrompt)) {
				recordSystemPrompt(nativePrompt, { ...options, forceSystemPrompt: undefined });
			} else if (nativeWithoutMcp !== undefined && systemPrompt.includes(nativeWithoutMcp)) {
				// Built-in MCP runs after legacy wrappers. Its late discovery section
				// is excluded by this runtime's ordinary provider projection as well.
				// Certify the entire counterfactual native rendering, not selected tags:
				// any other missing typed policy still fails the terminal guard below.
				const { mcp_servers: _discovery, ...sections } = options.sections ?? {};
				recordSystemPrompt(nativeWithoutMcp, {
					...options, sections, forceSystemPrompt: undefined,
				});
			} else if (nativePrompt !== undefined && wrappedBase !== undefined && wrappedBase !== nativePrompt
				// On a tool-loop turn Pi renders from a normalized copy of the options, so
				// the native read returns the wrapper itself. Rebasing onto that would
				// splice the wrapper's own text in a second time.
				&& nativePrompt !== systemPrompt
				&& systemPrompt.indexOf(wrappedBase) !== -1
				&& systemPrompt.indexOf(wrappedBase) === systemPrompt.lastIndexOf(wrappedBase)) {
				// The wrapper was built around Pi's rendering at before_agent_start,
				// and Pi re-rendered its own prompt since (a later extension changed
				// the active tools). Swap the stale copy for the current rendering,
				// keep the wrapper's own text, and project that: Claude gets current
				// policy, not tool guidance that no longer applies.
				recordSystemPrompt(nativePrompt, { ...options, forceSystemPrompt: undefined });
				const rebased = systemPrompt.replace(wrappedBase, () => nativePrompt);
				debug(`prompt capture: rebased a wrapper onto Pi's re-rendered prompt (${wrappedBase.length} → ${nativePrompt.length} chars)`);
				promptCaptures.record(systemPrompt, { custom: rebased, contextFiles: [], skills: [] });
				return;
			} else if (nativePrompt !== undefined && nativePrompt !== systemPrompt && Object.values(options.sections ?? {}).some(Boolean)) {
				promptCompositionError = new Error("Claude bridge blocked an unsupported prompt composition before contacting Claude. "
					+ "A forced wrapper does not contain the current native prompt with its typed policy sections. "
					+ "Compose those sections before wrapping, or use typed prompt sections throughout, then send an ordinary message. "
					+ "No automatic wake recovery can repair this ordering.");
				return;
			}
			// A genuine standalone replacement still owns its instructions.
			if (!promptCaptures.resolve(systemPrompt)) {
				promptCaptures.record(systemPrompt, { custom: systemPrompt, contextFiles: [], skills: [] });
			}
			return;
		}
		const selectedTools = pi.getActiveTools?.() ?? options.selectedTools;
		const hasRead = !selectedTools || selectedTools.includes("read");
		// Tools may share one guideline block; Pi lists each trimmed rule once, and so do we.
		const guidelines = [...new Set([
			...(options.promptGuidelines ?? []),
			...(selectedTools ?? []).flatMap((name) => options.toolGuidelines?.[name] ?? []),
		].map((rule) => rule.trim()))];
		const remainder = [
			...guidelines,
			...Object.entries(options.sections ?? {}).filter(([, text]) => text)
				.map(([name, text]) => `<${name}>\n${text}\n</${name}>`),
		].filter(Boolean).join("\n\n");
		promptCaptures.record(systemPrompt, {
			custom: options.customPrompt,
			append: [options.appendSystemPrompt, remainder].filter(Boolean).join("\n\n") || undefined,
			// An explicit override of these names is not a resource-loader refresh.
			resourceAppendRemainder: Object.keys(options.sections ?? {}).some((name) => name === "addendum" || name === "project_context")
				? undefined : remainder,
			baseSystemPromptLengths: findBaseSystemPromptLengths(systemPrompt, options.cwd),
			contextFiles: options.contextFiles ?? [],
			skills: hasRead ? options.skills ?? [] : [],
		});
	}
	pi.on("before_agent_start", (event) => {
		promptCompositionError = undefined;
		expectedWakePrompt = undefined;
		lastSystemPromptOptions = event.systemPromptOptions;
		basePromptBeforeHandlers = event.systemPrompt;
		wakePrompt = undefined;
		if (lastSystemPromptOptions) {
			// Earlier extensions may already have wrapped Pi's base via the legacy
			// systemPrompt return. The event getter renders these mutable options:
			// capture the underlying base before recording the wrapper, so it is
			// projected as Pi-owned scaffolding, not forwarded as custom policy.
			const forced = lastSystemPromptOptions.forceSystemPrompt;
			if (forced !== undefined) {
				try {
					lastSystemPromptOptions.forceSystemPrompt = undefined;
					basePromptBeforeHandlers = event.systemPrompt;
					recordSystemPrompt(basePromptBeforeHandlers, lastSystemPromptOptions);
				} finally {
					lastSystemPromptOptions.forceSystemPrompt = forced;
				}
			}
			recordSystemPrompt(event.systemPrompt, lastSystemPromptOptions, basePromptBeforeHandlers);
		}
	});
	// Pi 0.86 can widen tools and mutate prompt options after our start hook.
	// Capture the finalized prompt before every request. On a post-reload wake
	// there are no fresh options: retain the restored graph instead of wiping it.
	const captureCurrentPrompt = (_event: unknown, ctx: ExtensionContext) => {
		if (!lastSystemPromptOptions) expectedWakePrompt = ctx.getSystemPrompt();
		if (lastSystemPromptOptions) {
			const assembledPrompt = ctx.getSystemPrompt();
			let nativePrompt: string | undefined;
			const forced = lastSystemPromptOptions.forceSystemPrompt;
			if (forced !== undefined) {
				try {
					lastSystemPromptOptions.forceSystemPrompt = undefined;
					nativePrompt = ctx.getSystemPrompt();
				} finally {
					lastSystemPromptOptions.forceSystemPrompt = forced;
				}
			}
			recordSystemPrompt(assembledPrompt, lastSystemPromptOptions, nativePrompt, basePromptBeforeHandlers);
			if (basePromptBeforeHandlers !== undefined) {
				// A tool-loop turn may normalize the options into a new object. Keep
				// native evidence only while both ends of its verified pair are exact;
				// re-capturing an unchanged final prompt must not erase that evidence.
				const nativePrompt = wakePrompt?.basePrompt === basePromptBeforeHandlers
					&& wakePrompt.assembledPrompt === assembledPrompt ? wakePrompt.nativePrompt : undefined;
				wakePrompt = { basePrompt: basePromptBeforeHandlers, assembledPrompt,
					...(nativePrompt !== undefined ? { nativePrompt } : {}) };
			}
		}
	};
	// Observe Pi's typed state before its forced-prompt projection. This records
	// section ownership without interpreting XML inside user-supplied text.
	pi.on("context_with_system", (event, ctx) => {
		const state = piAi.getCurrentSystemMessage(event.messages);
		if (!state?.sections || piAi.contentText(state.content)) return;
		const sections = Object.fromEntries(Object.entries(state.sections)
			.filter((entry): entry is [string, string] => typeof entry[1] === "string"));
		const nativePrompt = piAi.getCurrentSystemPrompt(event.messages);
		// Capture the finalized native policy before Pi projects a forced wrapper.
		// Late structured sections are not necessarily in the base recorded by our
		// start hook. Only a live user-turn options object can establish this alias;
		// a cold wake or an arbitrary context rewrite cannot invent one.
		if (lastSystemPromptOptions && wakePrompt && typeof ctx?.getSystemPrompt === "function") {
			const forced = lastSystemPromptOptions.forceSystemPrompt;
			let liveNative: string;
			try {
				lastSystemPromptOptions.forceSystemPrompt = undefined;
				liveNative = ctx.getSystemPrompt();
			} finally {
				lastSystemPromptOptions.forceSystemPrompt = forced;
			}
			// The wrapper contains Pi's live rendering; replay may reorder the same
			// whole sections. Verify ownership against that rendering, not replay order.
			if ((nativePrompt === liveNative || isExactPartPermutation(liveNative, Object.values(sections)))
				&& wakePrompt.assembledPrompt.includes(liveNative)) {
				recordSystemPrompt(nativePrompt, { ...lastSystemPromptOptions, forceSystemPrompt: undefined });
				wakePrompt = { ...wakePrompt, nativePrompt };
			}
		}
		promptCaptures.recordResourceSections(nativePrompt, sections);
	});
	pi.on("agent_start", captureCurrentPrompt);
	pi.on("turn_start", captureCurrentPrompt);
	pi.on("agent_end", () => {
		lastSystemPromptOptions = undefined;
		persistPromptCaptures("agent_end");
		// Once per run, at a turn boundary: the next process resumes from here.
		persistSharedSession();
	});
	// Pi defers prompts submitted during agent_settled until the run has fully
	// finished. The recovery is a user turn, so it cannot itself be recovered: a
	// second capture failure surfaces as a normal error.
	pi.on("agent_settled", () => {
		if (!wakeRecoveryPending) return;
		wakeRecoveryPending = false;
		Promise.resolve(pi.sendUserMessage(WAKE_RECOVERY_PROMPT, { deliverAs: "followUp" }))
			.catch((error) => {
				wakeRecoveryBoundary.invalidate();
				debug(`wake recovery: sendUserMessage failed: ${(error as Error).message}`);
			});
	});
	pi.on("session_shutdown", (event, ctx) => {
		const shutdownSessionId = ctx?.sessionManager?.getSessionId?.();
		if (shutdownSessionId) forgetSessionCwd(shutdownSessionId);
		const globals = promptCaptureReloadGlobals();
		persistPromptCaptures(`session_shutdown:${event.reason}`);
		if (event.reason === "reload") {
			globals[PROMPT_CAPTURE_RELOAD_KEY] = promptCaptureCarrier();
		} else {
			delete globals[PROMPT_CAPTURE_RELOAD_KEY];
		}
		reportLeaks("session_shutdown");
		clearSession("session_shutdown");
		// A claimant re-claims at its next session_start; one that crashed must
		// not leave the takeover switched off.
		compactionClaims.clear();
		compactionStopped = false;
		sessionBranch = undefined;
		sessionBranchSource = undefined;
		appendSessionEntry = undefined;
	});

	// Summarize a compaction on the configured fallback model after Claude refused
	// the summary. Only the summary moves; the session stays on its Claude model. If
	// there is no fallback, or it fails too, say so once and stop compacting through
	// the bridge: every later attempt would send the same history and be refused.
	let compactionStopped = false;
	async function refusedSummaryFallback(event: SessionBeforeCompactEvent, ctx: ExtensionContext, refusal: string) {
		const spec = loadConfig(ctx.cwd ?? process.cwd()).provider?.compactionFallbackModel;
		const session = ctx.sessionManager?.getSessionId?.();
		const stop = (reason: string) => {
			compactionStopped = true;
			recordRefusal({ kind: "summary", session, fallback: spec ?? null, ok: false, reason });
			debug(`session_before_compact: ${refusal}; ${reason}; compaction stopped for this session`);
			ctx.ui?.notify?.(`${refusal}. ${reason}. This session will not compact on its own any more: switch to a non-Claude model, or start a fresh session.`, "error");
			return { cancel: true };
		};
		if (!spec) return stop("No compactionFallbackModel is configured");
		const slash = spec.indexOf("/");
		const fallbackModel = slash > 0 ? ctx.modelRegistry?.find(spec.slice(0, slash), spec.slice(slash + 1)) : undefined;
		if (!fallbackModel) return stop(`The fallback model ${spec} is not registered`);
		try {
			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(fallbackModel);
			if (auth.ok === false) return stop(`The fallback model ${spec} has no credentials (${auth.error})`);
			const requestModel = auth.baseUrl ? { ...fallbackModel, baseUrl: auth.baseUrl } : fallbackModel;
			const compaction = await compact(event.preparation, requestModel, auth.apiKey, auth.headers,
				event.customInstructions, event.signal, undefined, undefined, auth.env);
			recordRefusal({ kind: "summary", session, fallback: spec, ok: true });
			debug(`session_before_compact: ${refusal}; summarized on ${spec} instead, summaryLen=${compaction.summary.length}`);
			ctx.ui?.notify?.(`${refusal}. Summarized this compaction with ${spec} instead.`, "warning");
			return { compaction };
		} catch (err) {
			return stop(`The fallback summary on ${spec} failed too (${errorMessage(err)})`);
		}
	}

	// The summary on a fork of the live Claude Code conversation, which reads its
	// prompt cache. Undefined when it cannot run, with the reason logged: the
	// caller then summarizes as a one-shot, as before.
	async function forkedCompaction(event: SessionBeforeCompactEvent, ctx: ExtensionContext, omitted?: { omittedRead: number; omittedModified: number }) {
		const oneShot = (reason: string) => {
			debug(`session_before_compact: one-shot summary, no fork (${reason})`);
			return undefined;
		};
		const source = forkSource();
		if ("reason" in source) return oneShot(source.reason);
		const messages = buildSessionContext(event.branchEntries as Parameters<typeof buildSessionContext>[0]).messages as Context["messages"];
		if (sharedPrefixChanged(messages)) return oneShot("Pi's history no longer matches the Claude Code transcript");
		const { preparation } = event;
		const kept = keptStart(event.branchEntries as Parameters<typeof keptStart>[0], preparation.firstKeptEntryId);
		if (!kept) return oneShot("no kept message has text to mark where the summary ends");
		let outcome: ForkSummaryOutcome;
		try {
			outcome = await runForkedSummary(summaryInstruction(kept, event.customInstructions), source, event.signal);
		} catch (error) {
			if (event.signal?.aborted) return { cancel: true as const };
			return oneShot(`the fork failed: ${errorMessage(error)}`);
		}
		if (outcome.aborted) return { cancel: true as const };
		if (outcome.refused) return refusedSummaryFallback(event, ctx, SUMMARY_REFUSED);
		if (outcome.error) return oneShot(`the fork failed: ${outcome.error}`);
		if (outcome.calledTool) return oneShot("the fork called a tool instead of summarizing");
		if (!outcome.text.trim()) return oneShot("the fork returned no summary");
		const files = fileOperations(preparation.fileOps, omitted);
		const usage = ctx.model ? usageMessage(ctx.model, "", outcome.usage, "stop").usage : undefined;
		debug(`session_before_compact: forked summary complete summaryLen=${outcome.text.length} kept=${kept.count}`);
		return {
			compaction: {
				summary: outcome.text.trim() + files.suffix,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				...(usage ? { usage } : {}),
				details: { readFiles: files.readFiles, modifiedFiles: files.modifiedFiles },
			},
		};
	}

	pi.on("session_before_compact", async (event, ctx) => {
		// Pi forwards this signal to every summary call, which carries no session id.
		const summarySession = ctx?.sessionManager?.getSessionId?.();
		if (event.signal && summarySession) rememberSummarySession(event.signal, summarySession);
		if (ctx.model?.baseUrl !== "claude-bridge") return undefined;
		// Another extension compacts this session itself. A Claude Code summary
		// here would either be thrown away or replace its compaction.
		if (compactionClaims.size > 0) {
			debug(`session_before_compact: deferring to compaction claim by ${[...compactionClaims].join(", ")}`);
			return undefined;
		}
		debug(
			`session_before_compact: takeover reason=${event.reason} willRetry=${event.willRetry} ` +
			`isSplitTurn=${event.preparation.isSplitTurn} messages=${event.preparation.messagesToSummarize.length} ` +
			`turnPrefix=${event.preparation.turnPrefixMessages.length}`,
		);
		if (compactionStopped) {
			debug("session_before_compact: summaries were refused and the fallback failed earlier; not retrying");
			return { cancel: true };
		}
		try {
			const omitted = reinjectPriorCompactionFileOps(event.branchEntries, event.preparation);
			const forked = await forkedCompaction(event, ctx, omitted);
			if (forked) return forked;
			const compaction = await compact(
				event.preparation,
				ctx.model,
				undefined,
				undefined,
				event.customInstructions,
				event.signal,
				undefined,
				isolatedStreamFn,
				undefined,
			);
			debug(`session_before_compact: takeover complete summaryLen=${compaction.summary.length}`);
			return { compaction };
		} catch (err) {
			const msg = errorMessage(err);
			// Pi's compact() wraps the stream error ("Summarization failed: …").
			if (msg.includes(SUMMARY_REFUSED)) return refusedSummaryFallback(event, ctx, msg.slice(msg.indexOf(SUMMARY_REFUSED)));
			debug("session_before_compact: takeover failed; cancelling to avoid native compact fallback", err);
			ctx.ui?.notify?.(
				`Claude bridge compact failed (${msg}); cancelled to avoid known hang. Retry, switch model, or reduce context.`,
				"error",
			);
			return { cancel: true };
		}
	});

	// pi /compact and session-tree navigation (rewind / fork-at-point /
	// branch switch) both mutate pi's messages array out from under the
	// bridge. syncSharedSession's REUSE check would otherwise see
	// slice(cursor) === [] (or skip entries) and keep --resume'ing a CC
	// session that no longer matches pi's history. /compact in particular
	// triggers CC's autocompact-thrashing guard (issue #8). Force the next
	// call down the REBUILD path so CC sees the current history.
	const markRebuild = (event: string) => {
		if (sharedSession) {
			debug(`${event}: marking needsRebuild on session ${sharedSession.sessionId.slice(0, 8)}`);
			sharedSession = { ...sharedSession, needsRebuild: true };
		}
	};
	//
	// Pi 0.85 also compacts inside a tool loop, between a tool result and the
	// next assistant response. The live Claude Code process is then a liability:
	// it holds the pre-compaction transcript, and feeding it the tool results
	// would keep every later request at full size. Kill it here, and tell the
	// next provider call — which arrives carrying those tool results — to start a
	// query from the rebuilt history instead of treating them as orphans. The
	// overflow-retry compaction (willRetry) continues the turn the same way after
	// CC's own request failed on context size.
	const rebuildAfterRewrite = async (label: string, midTurnHint: boolean, branch?: Parameters<typeof branchEndsOnToolResult>[0]) => {
		markRebuild(label);
		const settled = await tearDownLiveQueryForCompaction(label);
		const midTurn = midTurnHint || (branch !== undefined && branchEndsOnToolResult(branch));
		midTurnContinuation = midTurn ? label : null;
		if (midTurn) debug(`${label}: history ends inside a tool loop — next provider call continues the turn from the rebuilt session`);
		return settled;
	};
	pi.on("session_compact", async (event, ctx) => {
		const settled = await rebuildAfterRewrite(`session_compact:${event.reason}:willRetry=${event.willRetry}`, event.willRetry, ctx.sessionManager.getBranch());
		if (!settled) {
			ctx.ui?.notify?.("Claude bridge: the Claude Code process did not stop after compaction; abandoned it and continuing from a fresh session.", "warning");
		}
	});

	// Extensions that rewrite history at Pi 1.x turn boundaries (compactions,
	// context_edit replacements) fire no event of Pi's own. The next provider call
	// would catch the change by content anyway; the signal releases a live query
	// at once, the way session_compact does. Payload beyond midTurn is for logs.
	pi.events?.on("flowing-view:boundary", (data) => {
		const payload = (data ?? {}) as { reason?: unknown; midTurn?: unknown };
		void rebuildAfterRewrite(`flowing-view:boundary:${String(payload.reason ?? "unspecified")}`, payload.midTurn === true, sessionBranch?.());
	});
	pi.events?.on("compaction:claim", (data) => {
		const owner = (data as { owner?: unknown } | undefined)?.owner;
		if (typeof owner === "string" && owner) compactionClaims.add(owner);
	});
	pi.events?.on("compaction:release", (data) => {
		const owner = (data as { owner?: unknown } | undefined)?.owner;
		if (typeof owner === "string") compactionClaims.delete(owner);
	});
	pi.events?.on(`${CAPABILITIES_CHANNEL}?`, () => announceCapabilities());
	pi.on("session_tree", () => {
		wakeRecoveryPending = false;
		wakeRecoveryBoundary.invalidate();
		compactionParent = null;
		markRebuild("session_tree");
	});

	// Branch summarization — rewind or fork-at-point with "summarize" — is the other
	// place pi asks the model for a summary, and unlike compaction it runs through
	// the *agent's* stream function (agent-session passes `streamFn:
	// this.agent.streamFunction`). On a bridge model that reaches this provider
	// carrying pi's internal summarization prompt, which no `before_agent_start`
	// ever recorded, so the prompt-capture resolver has nothing to resolve it to.
	// Take it over the way compaction is taken over: the summary runs as its own
	// Claude Code subprocess, never touching the live session or the resolver.
	pi.on("session_before_tree", async (event, ctx) => {
		const summarySession = ctx?.sessionManager?.getSessionId?.();
		if (event.signal && summarySession) rememberSummarySession(event.signal, summarySession);
		if (ctx.model?.baseUrl !== "claude-bridge") return undefined;
		const { entriesToSummarize, userWantsSummary, customInstructions, replaceInstructions } = event.preparation;
		if (!userWantsSummary || entriesToSummarize.length === 0) return undefined;
		debug(`session_before_tree: takeover entries=${entriesToSummarize.length} target=${event.preparation.targetId.slice(0, 8)}`);
		try {
			const result = await generateBranchSummary(entriesToSummarize, {
				model: ctx.model,
				signal: event.signal,
				customInstructions,
				replaceInstructions,
				streamFn: isolatedStreamFn,
			});
			return branchSummaryOutcome(result);
		} catch (err) {
			debug("session_before_tree: takeover failed; cancelling navigation", err);
			ctx.ui?.notify?.(
				`Claude bridge branch summary failed (${errorMessage(err)}); navigation cancelled.`,
				"error",
			);
			return { cancel: true };
		}
	});

	// --- Provider ---
	//
	// Registration policy across module instances (a subagent session can load
	// this module fresh): the FIRST instance registers unconditionally at load,
	// which is what puts claude-bridge models in the picker before any session
	// starts. Later instances decide at session_start, when ctx.modelRegistry
	// reveals who owns this session's registry:
	//
	// - Registry already has the provider (host passes the parent's registry down,
	//   e.g. pi-subagents >=0.14.3): skip. Re-registering would overwrite the
	//   parent's pinned streamSimple with this instance's fresh — empty-state —
	//   stream fn, and the parent's next tool-result delivery would route into it.
	// - Registry lacks the provider (host gives the child its own, e.g. older
	//   pi-subagents forks): register, or every claude-bridge/* dispatch in the
	//   child fails with "Model not found" (#91). Even loading the bridge via the
	//   agent's `extensions:` frontmatter didn't help there — the module loaded,
	//   hit the old skip-guard, and the child's registry stayed empty.
	//
	// A per-instance stream fn registered into a per-instance registry is
	// self-consistent: that session's traffic flows through this module state,
	// which starts clean and serves only that session.
	//
	// On session_shutdown (including /reload), clearSession() resets
	// ACTIVE_STREAM_SIMPLE_KEY so a freshly loaded module can register as first
	// again.

	const g = globalThis as Record<symbol, any>;
	const providerConfig = {
		baseUrl: "claude-bridge",
		apiKey: "not-used",
		api: "claude-bridge",
		models: registeredModels,
		// Cast: pi-ai AssistantMessageEventStream diamond dep between pi-coding-agent and pi-agent-core
		streamSimple: streamClaudeAgentSdk as any,
	};
	if (!g[ACTIVE_STREAM_SIMPLE_KEY]) {
		// First instance: store our streamSimple and register.
		g[ACTIVE_STREAM_SIMPLE_KEY] = streamClaudeAgentSdk;
		pi.registerProvider(PROVIDER_ID, providerConfig);
	} else {
		// Later instance: register only if this session's registry lacks the provider.
		debug(`provider: deferring registration decision to session_start (module=${moduleInstanceId})`);
		pi.on("session_start", (_event, ctx) => {
			if (ctx.modelRegistry.getProvider(PROVIDER_ID)) {
				debug(`provider: registry already has ${PROVIDER_ID}, skipping registration (module=${moduleInstanceId})`);
				return;
			}
			debug(`provider: registry lacks ${PROVIDER_ID}, registering (module=${moduleInstanceId})`);
			pi.registerProvider(PROVIDER_ID, providerConfig);
		});
	}

	// --- AskClaude tool ---

	const askConf = config.askClaude;
	const allowFull = askConf?.allowFullMode !== false;
	const defaultMode = askConf?.defaultMode ?? "read";
	const defaultIsolated = askConf?.defaultIsolated ?? false;
	askClaudeToolName = askConf?.name ?? "AskClaude";

	const modeValues = allowFull ? ["read", "full", "none"] as const : ["read", "none"] as const;
	let modeDesc = `"read" (default): questions about the codebase — review, analysis, explain. "none": general knowledge only (no file access).`;
	if (allowFull) modeDesc += ` "full": allows writing and bash execution (careful: runs without feedback to pi).`;

	if (askConf?.enabled) {
		const askClaudeParams = Type.Object({
			prompt: Type.String({ description: "The question or task for Claude Code. By default Claude sees the full conversation history. Don't research up front, let Claude explore." }),
			mode: Type.Optional(StringEnum(modeValues, { description: modeDesc })),
			model: Type.Optional(Type.String({ description: 'Claude model (e.g. "opus", "sonnet", "haiku", or full ID). Defaults to "opus".' })),
			thinking: Type.Optional(StringEnum(["off", "minimal", "low", "medium", "high", "xhigh"] as const, { description: "Thinking effort level. Omit to use Claude Code's default." })),
			isolated: Type.Optional(Type.Boolean({ description: "When true, Claude sees only this prompt (clean session). When false (default), Claude sees the full conversation history." })),
		});
		pi.registerTool<typeof askClaudeParams>({
			name: askConf?.name ?? "AskClaude",
			label: askConf?.label ?? "Ask Claude Code",
			description: askConf?.description ?? (allowFull ? DEFAULT_TOOL_DESCRIPTION_FULL : DEFAULT_TOOL_DESCRIPTION),
			parameters: askClaudeParams,
			renderCall(args, theme) {
				let text = theme.fg("mdLink", theme.bold("AskClaude "));
				const mode = args.mode ?? defaultMode;
				const tags: string[] = [];
				if (mode !== defaultMode) tags.push(`mode=${mode}`);
				if (args.model) tags.push(`model=${args.model}`);
				if (args.thinking) tags.push(`thinking=${args.thinking}`);
				if (args.isolated) tags.push("isolated");
				if (tags.length) text += `${theme.fg("accent", `[${tags.join(", ")}]`)} `;
				const truncated = args.prompt.length > PREVIEW_MAX_CHARS ? args.prompt.substring(0, PREVIEW_MAX_CHARS) : args.prompt;
				const lines = truncated.split("\n").slice(0, PREVIEW_MAX_LINES);
				text += theme.fg("muted", `"${lines.join("\n")}"`);
				if (args.prompt.length > PREVIEW_MAX_CHARS || args.prompt.split("\n").length > PREVIEW_MAX_LINES) text += theme.fg("dim", " …");
				return new Text(text, 0, 0);
			},
			renderResult(result, { expanded, isPartial }, theme) {
				if (isPartial) {
					const status = result.content[0]?.type === "text" ? result.content[0].text : "working...";
					return new Text(theme.fg("mdLink", "◉ Claude Code ") + theme.fg("muted", status), 0, 0);
				}

				const details = result.details as { prompt?: string; executionTime?: number; actions?: string; error?: boolean } | undefined;
				const body = result.content[0]?.type === "text" ? result.content[0].text : "";

				let text = details?.error
					? theme.fg("error", "✗ Claude Code error")
					: theme.fg("mdLink", "✓ Claude Code");

				if (details?.executionTime) text += ` ${theme.fg("dim", `${(details.executionTime / 1000).toFixed(1)}s`)}`;
				if (details?.actions) text += ` ${theme.fg("muted", details.actions)}`;

				if (expanded) {
					if (details?.prompt) text += `\n${theme.fg("dim", `Prompt: ${details.prompt}`)}`;
					if (details?.prompt && body) text += `\n${theme.fg("dim", "─".repeat(40))}`;
					if (body) text += `\n${theme.fg("toolOutput", body)}`;
				} else {
					const truncated = body.length > PREVIEW_MAX_CHARS ? body.substring(0, PREVIEW_MAX_CHARS) : body;
					const lines = truncated.split("\n").slice(0, PREVIEW_MAX_LINES);
					if (lines.length) text += `\n${theme.fg("toolOutput", lines.join("\n"))}`;
					if (body.length > PREVIEW_MAX_CHARS || body.split("\n").length > PREVIEW_MAX_LINES) text += `\n${theme.fg("dim", `… (${keyHint("app.tools.expand", "to expand")})`)}`;

				}

				return new Text(text, 0, 0);
			},
			async execute(_id, params, signal, onUpdate, ctx) {
				// Guard: circular delegation
				if (ctx.model?.baseUrl === "claude-bridge") {
					debug("askClaude: blocked circular delegation (active provider is claude-bridge)");
					return {
						content: [{ type: "text" as const, text: "Error: AskClaude cannot be used when the active provider is claude-bridge — you're already running through Claude Code." }],
						details: { error: true },
					};
				}

				const mode = (params.mode ?? defaultMode) as "full" | "read" | "none";
				const isolated = params.isolated ?? defaultIsolated;
				const toolCalls = new Map<string, ToolCallState>();
				const start = Date.now();

				const progressInterval = setInterval(() => {
					const elapsed = ((Date.now() - start) / 1000).toFixed(0);
					const summary = buildActionSummary(toolCalls);
					const status = summary ? `${elapsed}s — ${summary}` : `${elapsed}s — working...`;
					onUpdate?.({
						content: [{ type: "text", text: status }],
						details: { prompt: params.prompt, executionTime: Date.now() - start },
					});
				}, 1000);

				try {
					const result = await promptAndWait(params.prompt, mode, toolCalls, signal, {
						systemPrompt: ctx.getSystemPrompt(),
						appendSkills: askConf?.appendSkills,
						model: params.model,
						thinking: params.thinking,
						isolated,
						context: isolated ? undefined : buildSessionContext(ctx.sessionManager.getBranch()).messages as Context["messages"],
					});
					clearInterval(progressInterval);
					onUpdate?.({ content: [{ type: "text", text: "" }], details: {} });
					const executionTime = Date.now() - start;
					const actions = buildActionSummary(toolCalls);

					const text = actions
						? `${result.responseText}\n\n[Claude Code actions: ${actions}]`
						: result.responseText;
					return {
						content: [{ type: "text" as const, text }],
						details: { prompt: params.prompt, executionTime, actions },
					};
				} catch (err) {
					clearInterval(progressInterval);
					debug(`askClaude error: mode=${mode}, model=${params.model ?? "default"}, isolated=${isolated}, elapsed=${((Date.now() - start) / 1000).toFixed(1)}s, error=`, err);
					const msg = errorMessage(err);
					return {
						content: [{ type: "text" as const, text: `Error: ${msg}` }],
						details: { prompt: params.prompt, executionTime: Date.now() - start, error: true },
					};
				}
			},
		});
	}
}
