# pi-claude-bridge

[![npm version](https://img.shields.io/npm/v/pi-claude-bridge)](https://www.npmjs.com/package/pi-claude-bridge)

Pi extension that integrates Claude Code via the [Agent SDK](https://github.com/anthropics/claude-agent-sdk-typescript). Originally based on [claude-agent-sdk-pi](https://github.com/prateekmedia/claude-agent-sdk-pi) by Prateek Sunal.

1. **Provider** — Use Opus/Sonnet/Haiku as models in pi, with all tool calls flowing through pi's TUI
2. **AskClaude tool** — Delegate tasks or questions to Claude Code when using another provider


**FYI:** Anthropic [announced and then unannounced](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) a change to how you would be billed for tools that use the Agent SDK like this one. It currently uses your regular subscription quota just like Claude Code.

<p>
<a href="assets/claude-bridge1.png"><img src="assets/claude-bridge1.png" width="49%"></a>&nbsp;
<a href="assets/claude-bridge2.png"><img src="assets/claude-bridge2.png" width="49%"></a>
</p>

## Install

```
pi install npm:pi-claude-bridge
```

Requires pi 0.86.1 or newer.

## Provider

Use `/model` to select any Claude model in pi-ai's catalog, e.g. `claude-bridge/claude-fable-5-1`, `claude-bridge/claude-opus-5`, or `claude-bridge/claude-haiku-4-5`.

Behind the scenes, pi's tools are bridged to Claude Code but everything works like normal in pi. Bash commands get Claude Code's 120-second default timeout since pi's bash has none. Skills are forwarded to Claude Code's system prompt, and steering mid-turn reaches Claude at the next tool boundary.

The model list comes from pi-ai's Anthropic catalog automatically — when pi-ai adds a new Claude model, it appears in `/model` after updating the package, no bridge update needed. Dated snapshot ids (e.g. `claude-opus-4-5-20251101`) are not shown.

**1M Context:** Fable 5/5.1, Opus 5.5/5/4.8/4.7, and Sonnet 5.5/5 get 1M context. Opus 4.6 gets 1M only on a Max plan or with Extra Usage, and Sonnet 4.6 only with Extra Usage — set `provider.plan` and/or `provider.longContextExtraUsage` as described in [Configuration](#configuration).

## AskClaude Tool

**Deprecated:** AskClaude is an opt-in legacy tool and may be removed in a future release. You should set `askClaude.enabled` to `true` (see [Configuration](#configuration)) to use it. You can recreate similar functionality with one of the many Pi subagent extensions.

## Configuration

Config: `~/.pi/agent/claude-bridge.json` (global) or the project Pi config directory, usually `.pi/claude-bridge.json` (project; merged over global).

```json
{
  "askClaude": {
    "enabled": true,
    "allowFullMode": true,
    "defaultIsolated": false,
    "description": "Custom tool description override"
  },
  "provider": {
    "plan": "max",
    "longContextExtraUsage": false,
    "strictMcpConfig": true,
    "pathToClaudeCodeExecutable": "/home/you/.nix-profile/bin/claude"
  }
}
```

`askClaude`:
- `enabled` — register the AskClaude tool (default `false`). If it's unset, the startup notice below points this out once.
- `name` — override the tool's pi-side name (default `"AskClaude"`)
- `label` — override the TUI label (default `"Ask Claude Code"`)
- `description` — override the tool description. Default when `allowFullMode: true`: *"Delegate to Claude Code for a second opinion or analysis (code review, architecture questions, debugging theories), or to autonomously handle a task. Defaults to read-only mode — use full mode when the user wants to delegate a task that requires changes. Prefer to handle straightforward tasks yourself."*
- `defaultMode` — `"read"` (default), `"none"`, or `"full"`
- `defaultIsolated` — start each call in a fresh session (default `false`)
- `allowFullMode` — allow `mode: "full"`; set `false` to lock it out
- `appendSkills` — forward pi's skills block into the system prompt (default `true`)

`provider`:
- `env` — child environment overrides; `CLAUDE_CODE_MAX_RETRIES` defaults to `15` (about 5–7 minutes of Claude Code's own backoff for immediate connection refusals), unless process env or `provider.env` supplies a value; `provider.env` takes precedence. `CLAUDE_CODE_DISABLE_FILE_MENTIONS` is always `1`, whatever process env, `provider.env` or user or project Claude Code settings say; only administrator-managed Claude Code settings could still override it. Text in a prompt can name local files, and Claude Code would attach them without a tool call. Attach files with Pi instead.
- `plan` (default `"pro"`) — set to `"max"` if you have a Max (or Team Premium/Enterprise) Anthropic plan. This enables Opus with 1M context.
- `longContextExtraUsage` — set to `true` to enable 1M context models even if they cost money through Extra Usage on your plan. It enables Sonnet 4.6 with 1M on every plan and Opus 4.6 with 1M on Pro. Not needed for Opus 4.7 or 4.8.
- `forceTwoHundredK` — array of model ids to pin to 200K context (bare id, no `[1m]` suffix). Use if pi-ai declares a model at 1M but Claude Code won't serve it on your plan.
- `strictMcpConfig` — block MCP servers from `~/.claude.json` / `.mcp.json` (default `true`). Cloud MCP (Gmail/Drive via claude.ai OAuth) is always blocked.
- `autoMemoryEnabled` — enable Claude Code's auto-memory system (default `false`)
- `pathToClaudeCodeExecutable` — path to the `claude` binary. Useful if your OS/filesystem has the SDK's bundled musl/glibc binaries in a place where they can't run. For example, with Nix you can set the binary to e.g. `"/home/you/.nix-profile/bin/claude"`.
- `compactionFallbackModel` — a Pi model as `"provider/model"` that summarizes a compaction when Claude's safety classifier refuses the summary. Unset (the default): no fallback, and the session stops compacting through the bridge. Each refusal and fallback is logged to `claude-bridge/refusals.jsonl` in Pi's agent directory.
- `cacheTtl` — `"5m"` (default) or `"1h"`, Claude Code's prompt-cache lifetime for this bridge's queries. A 1-hour write costs 2x the input price instead of 1.25x and pays back when a conversation comes back after 5 to 60 minutes. To set it for one Pi process instead of a directory, see [Per-process cache TTL](#per-process-cache-ttl).
- `toolSearch` — let Claude Code defer Pi's tools (default off: every tool is declared upfront). `true` declares only their names, and Claude loads a definition with Claude Code's `ToolSearch` tool when it needs one. `{ "alwaysLoad": ["read", "bash"] }` does the same but keeps the named Pi tools declared upfront. The prompt prefix stays cached when a tool loads. Measured with Opus 5.5 and 28 tools: the first request fell from 11,654 to 3,203 prompt tokens, and the turn after a load read 3,937 tokens from cache and wrote 83.


**Prompt text is taken as written.** Claude Code's own shortcuts don't work in a prompt sent through the bridge: file mentions, agent mentions, slash commands, skills named after a slash, and thinking keywords all reach the model as plain text. Prompts often quote text from elsewhere, and that text shouldn't be able to trigger them. Use Pi's own files, skills, commands and thinking levels instead.

A message sent while a turn is running reaches the model during that turn, and one that starts with a slash is plain text too. Claude Code puts that one in the system role, labelled as a new message from the user. Since 2.1.332 it puts other messages sent during a turn in the user role; the bundled version uses the system role for both. A message with an image is always in the user role. One case is left: a message that doesn't start with a slash and arrives too late for the turn. Claude Code runs that as a turn of its own, where a file mention, an agent mention or a thinking keyword still adds Claude Code's note for the model. A named file is still not attached.

If you set `pathToClaudeCodeExecutable`, use Claude Code 2.1.300 or later: versions before 2.1.248 run the shortcuts anyway, 2.1.248 to 2.1.280 leave the tool search listing out of the first request, 2.1.268 to 2.1.280 also leave out the whole environment block (working directory, platform and so on), and 2.1.296 and older don't know the file mentions setting.

**Compaction summaries read the prompt cache.** When Pi compacts a session on a Claude model, the bridge writes the summary on a fork of the live Claude Code conversation: the same transcript, system prompt, tools and thinking settings, with the summary instruction as one more user turn. Nothing is persisted and the live transcript is only read, so the summary pays cache-read prices for the history instead of full input. When a fork can't run (no Claude Code query has run in this process yet, the transcript is waiting for a rebuild, Pi's history no longer matches it, or the fork calls a tool), the bridge summarizes as a one-shot, as before, and logs why. A summary the safety classifier refuses still goes to `compactionFallbackModel`.

Other extensions can ask for the same fork: a request carrying the header `x-claude-bridge-fork: 1`, ending on a user instruction, runs that instruction on a fork when the history before it is the live conversation, and as a one-shot of that history otherwise. The bridge announces this, and the cache event below, on `claude-bridge:capabilities`.

**Cache lifetime event:** after each Claude Code API response on a live query, the bridge emits `claude-bridge:cache` on `pi.events` with `{ ttl: "5m" | "1h", source: "config" | "override" | "inherited" | "provider.env", sessionId, model, at }`. `ttl` is the TTL in the environment Claude Code actually received, and `source` names what decided it: `cacheTtl`, a [per-process override](#per-process-cache-ttl), a `CLAUDE_CODE_PROMPT_CACHE_TTL` inherited from Pi's own environment, or one set in `provider.env`. The conversation's prompt cache expires at `at` plus `ttl`. Forked summaries emit nothing, so they never move that expiry.

### Claude Code base URL

To route one desk through a local proxy, set `CLAUDE_BRIDGE_ANTHROPIC_BASE_URL` when starting Pi:

```sh
CLAUDE_BRIDGE_ANTHROPIC_BASE_URL=http://127.0.0.1:18743 pi
```

Use only a trusted listener: it receives prompts and authentication headers. The bridge accepts `http://127.0.0.1:PORT`, `http://localhost:PORT` or `http://[::1]:PORT` (port 1–65535), and nothing else. No credentials, paths, queries or fragments. An invalid value stops the bridge at startup. Unset or empty leaves the SDK options unchanged.

The bridge sets `ANTHROPIC_BASE_URL` in Claude Code's inline settings, ahead of `~/.claude/settings.json`, for turns, AskClaude, forked summaries and one-shot summaries. It leaves `apiKeyHelper`, the cache TTL and other provider settings alone. Debug logging shows the selected address. If the listener is down, unset `CLAUDE_BRIDGE_ANTHROPIC_BASE_URL` and restart the desk.

The bridge strips the active switch from the Claude Code child environment. Claude Code and its tools can see the effective `ANTHROPIC_BASE_URL`. Other children of Pi inherit the bridge variable, not a rewritten shell `ANTHROPIC_BASE_URL`. Ordinary clients ignore it; a nested Pi with this bridge will use the same route unless you unset it for that child.

### Optional parent session header

If your proxy can route a new Claude session to the same account as its predecessor, set the header name it expects:

```sh
CLAUDE_BRIDGE_PARENT_SESSION_HEADER=X-Example-Parent-Session pi
```

The bridge reads this setting for each query. It sends the previous Claude session ID on rotated rebuilds, restart forks and summary forks. It replaces any inherited copy of that header in the child's `ANTHROPIC_CUSTOM_HEADERS` and removes it when there is no parent. Unset or empty leaves headers untouched.

Names must start with `X-` followed by 1–63 letters, digits or hyphens, starting with a letter or digit. Names are case-insensitive. `X-Api-Key` is not allowed. Nested Pi processes can inherit the setting, but `provider.env` cannot set it.

### Per-process cache TTL

`cacheTtl` applies to every Pi started in a directory. To give one Pi process its own TTL, bind it to that process's pid and `exec` Pi, which keeps the pid:

```sh
exec env CLAUDE_BRIDGE_CACHE_TTL=1h CLAUDE_BRIDGE_CACHE_TTL_PID=$$ pi
```

The bridge applies the override only when `CLAUDE_BRIDGE_CACHE_TTL_PID` equals its own pid and `CLAUDE_BRIDGE_CACHE_TTL` is `1h` or `5m`. A bound override decides the TTL for every Claude Code child of that Pi (live queries, forked and one-shot summaries, AskClaude): it beats `cacheTtl`, and a bound `5m` drops a `CLAUDE_CODE_PROMPT_CACHE_TTL` inherited from the environment or set in `provider.env`. Anything that Pi runs inherits the pair but has a different pid, so a nested `pi -p` ignores it and uses its config, and the bridge strips both variables from every Claude Code child (Claude Code gets the TTL only as `CLAUDE_CODE_PROMPT_CACHE_TTL`). A pair that doesn't apply is logged once to the debug log with the reason. `provider.env` can't set either variable.

The binding is a pid, so it could in principle match an unrelated later process that reuses that pid and inherited the pair. That needs the binding process to have exited and the reusing process to have inherited the pair from it, so the bridge accepts the risk rather than adding a second check. If a launcher outlives its Pi, unset the pair before starting anything else.

**Notices:** the startup notice points out when `provider.plan` is unset and records `startupNoticeShown` in the global config. There's also a deprecation notice on first use of AskClaude that records its display date as `askClaudeDeprecationShown`.

**Extension providers and models.json:** pi's `modelOverrides` in `~/.pi/agent/models.json` do not currently apply to extension-registered providers (like claude-bridge). Overriding `contextWindow` or other fields requires editing `src/models.ts` directly — to pin a model to 200K, use `provider.forceTwoHundredK` instead.

## Tests

`npm run test:unit` for offline tests. `npm test` adds integration tests that hit APIs; set `CLAUDE_BRIDGE_TESTING_ALT_MODEL` in `.env.test` for the alt-provider smoke test.

Integration tests spawn real `pi` and Claude Code subprocesses and need write access to `~/.claude` — a sandbox that blocks it makes `--resume` fail with `No conversation found with session ID`.

## Debugging

Set `CLAUDE_BRIDGE_DEBUG=1` to enable debug output:

- **Bridge log** at `claude-bridge.log` in pi's agent dir (`PI_CODING_AGENT_DIR`, default `~/.pi/agent`) — provider calls, session sync decisions, tool results, CC stderr. Override location with `CLAUDE_BRIDGE_DEBUG_PATH`.
- **Per-query CC CLI logs** at `cc-cli-logs/<timestamp>-<tag>-<seq>.log` in the same directory — the subprocess's own debug stream; tag is `provider` or `askclaude`. Shows CC's view of session loading, API requests, and tool calls.

When filing a bug about a session-resume failure (e.g. "No conversation found"), the most useful attachments are the `syncResult:` lines from the bridge log plus the matching `cc-cli-logs/` file for the failing query.

## Compatibility with other extensions

### Which injection routes reach Claude Code

The bridge forwards pi's structured parts — project context files, skills, custom prompt, appended instructions, and custom prompt sections (`systemPromptOptions.sections`) — and drops the rest. Measured against the request body (`diag/capture-proxy.mjs`):

| Route | Reaches Claude Code |
|---|---|
| `before_agent_start` -> `message` | Yes, as literal prompt text in the user turn |
| `context` editing the last user message | Yes, as literal prompt text |
| `--append-system-prompt` | Yes, with pi's appended instructions |
| `context_with_system` editing the system message | Yes when it wraps pi's prompt; the turn fails when it replaces one |
| `before_agent_start` -> `systemPromptOptions.sections` | Yes, one `<name>` block per section |
| `before_agent_start` -> `systemPrompt` | No, dropped |

Two traps. Returning `systemPrompt` from `before_agent_start` makes pi replace the whole system prompt, discarding any `context_with_system` edit in the same run — only one reaches the request. And system-prompt edits work by *wrapping*: replacing pi's prompt leaves the bridge with nothing to match, so it refuses the turn rather than send Claude Code a request missing your context files, skills and custom instructions. The error names the closest known prompt and where it diverged.

To add instructions, use `message`, `context`, or a system-message edit that keeps pi's prompt intact.

### Hooks written for Claude Code

`~/.claude/settings.json` hooks fire inside bridge turns, so a hook injecting Claude-specific guidance duplicates what pi's extensions already provide. pi sets `PI_CODING_AGENT=true` for child processes, including the Claude Code child; a hook can skip itself on that:

```sh
[ -n "$PI_CODING_AGENT" ] && exit 0
```

Hooks do not fire on isolated summary queries.

### Compaction and branch summaries

pi runs compaction and branch summaries natively. The bridge routes their `cacheRetention: "none"` calls to isolated Claude Code queries, leaving the live session untouched until pi completes the history rewrite. Other extensions can provide summaries through pi's hooks.

### System prompt rejections

Other extensions can change the system prompt. When the result still contains pi's built-in system prompt text, or the two documentation paths that Anthropic looks for (`docs/custom-provider.md` in the same prompt with `docs/packages.md`), the bridge stops the turn instead of sending it, since Anthropic may otherwise bill these requests as Extra Usage. Fix the source extension before retrying; `CLAUDE_BRIDGE_DEBUG=1` writes the full prompt to the bridge log when this happens.

### Plan usage for footers and quota extensions

The bridge does not show plan usage itself. Claude Code sends a `rate_limit_event` when a usage window changes, and the bridge passes it to pi's `after_provider_response` event as `anthropic-ratelimit-unified-*` headers. Events are not tied to one response: one that arrives after a turn has ended on a tool call is reported on the next provider call, and only the latest is kept. The headers use the names that the Anthropic API uses (for example `anthropic-ratelimit-unified-5h-utilization`). The bridge sends only the headers that it can make from the event: the status, the reset time, the representative claim, the overage status and reset, and the utilization and reset of each window. The status code is always 200. An extension that reads these headers for the built-in `anthropic` provider can also accept `claude-bridge` without other changes.

### Using claude bridge with @gotgenes/pi-subagents

Requires the following in `~/.pi/agent/subagents.json`:

```json
{"promptInheritance": {"claude-bridge": "portable"}}
```

## Known issues

**Model switches after a refusal.** Pi keeps the selected `model` and records the answering `responseModel` on each reply. The bridge warns you and the agent whether the switch affects the Claude Code session or just one side request, and logs metadata only in `claude-bridge/refusals.jsonl`.

**A session rebuild re-sends the whole conversation.** The bridge rewrites Claude Code's session from pi's history whenever the two diverge — after an abort, `/compact`, tree navigation, an API error, or on returning to a session — and the next request usually misses the prompt cache for everything past the system prompt. Abort-heavy sessions cost noticeably more.

**Files Claude Code edits are not carried across a rebuild.** The edit itself survives in the history as a tool call and result — what's lost is the post-edit file snapshot. `@file` expansions *are* carried.

**System prompt changes mid-session may not reach the model.** The bridge keeps Claude Code's default prompt recording: project context (AGENTS.md/CLAUDE.md), skills, and extension-written instructions are captured on the first request and reused on resume. This keeps the cached prefix stable, but later changes may not take effect until a rebuild or compaction. Start a new session if updated instructions must take effect immediately.

**Exported Anthropic environment variables override the Claude Code child (issue #107).** An exported `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY`, or `ANTHROPIC_AUTH_TOKEN` redirects Claude Code to that gateway and every turn fails with its auth error. Unset them for the pi process.
