// Prompt-cache TTL for the bridge's Claude Code children.
//
// Claude Code writes 5-minute cache entries unless CLAUDE_CODE_PROMPT_CACHE_TTL
// asks for 1 hour. A 1-hour write costs 2.0x the input price instead of 1.25x,
// and pays back when the conversation comes back after 5-60 minutes: then the
// prompt is read at 0.1x instead of written again. Desks that wake every 10-40
// minutes win; sessions that only run back-to-back, or sleep for hours, lose.
//
// Deciding per conversation was tried and replayed over a day of traffic: every
// variant saved less than 1 hour everywhere, because changing the TTL misses the
// cache and the next request writes its whole prompt again.

export type CacheTtl = "5m" | "1h";

export function parseCacheTtl(value: unknown): CacheTtl {
	return value === "1h" ? "1h" : "5m";
}

/** Child environment overlay for the TTL. */
export function cacheTtlEnv(ttl: CacheTtl): Record<string, string> {
	return ttl === "1h" ? { CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" } : {};
}

// A per-process override for one launching Pi, bound to its pid so that nothing
// it runs inherits it: a nested `pi -p` sees a pid that isn't its own and
// ignores the pair, and the bridge strips both variables from every Claude Code
// child (see withoutCacheTtlOverride). Launch with
//   exec env CLAUDE_BRIDGE_CACHE_TTL=1h CLAUDE_BRIDGE_CACHE_TTL_PID=$$ pi …
// `exec` keeps the shell's pid, so the binding names the Pi process.
export const CACHE_TTL_OVERRIDE_VAR = "CLAUDE_BRIDGE_CACHE_TTL";
export const CACHE_TTL_OVERRIDE_PID_VAR = "CLAUDE_BRIDGE_CACHE_TTL_PID";

export type CacheTtlSource = "config" | "override";

export interface CacheTtlResolution {
	ttl: CacheTtl;
	source: CacheTtlSource;
	/** Why a present override pair was ignored; undefined when absent or applied. */
	ignored?: string;
}

/** The TTL in effect for this process: a pid-bound override when it is bound to
 *  `pid` and valid, otherwise the config's `cacheTtl` exactly as before. */
export function resolveCacheTtl(
	configValue: unknown,
	env: Readonly<Record<string, string | undefined>>,
	pid: number,
): CacheTtlResolution {
	const fromConfig = (ignored?: string): CacheTtlResolution =>
		({ ttl: parseCacheTtl(configValue), source: "config", ...(ignored ? { ignored } : {}) });
	const value = env[CACHE_TTL_OVERRIDE_VAR];
	const boundPid = env[CACHE_TTL_OVERRIDE_PID_VAR];
	if (value === undefined && boundPid === undefined) return fromConfig();
	if (boundPid === undefined) return fromConfig(`${CACHE_TTL_OVERRIDE_PID_VAR} missing`);
	if (!/^[1-9][0-9]*$/.test(boundPid)) return fromConfig(`${CACHE_TTL_OVERRIDE_PID_VAR} malformed`);
	if (Number(boundPid) !== pid) return fromConfig(`bound to pid ${boundPid}, not this process (${pid})`);
	if (value !== "1h" && value !== "5m") return fromConfig(`${CACHE_TTL_OVERRIDE_VAR} must be 1h or 5m`);
	return { ttl: value, source: "override" };
}

/** A copy of `env` without the override pair: it never reaches a Claude Code
 *  child, which gets the TTL only through cacheTtlEnv(). */
export function withoutCacheTtlOverride<T extends Record<string, string | undefined>>(env: T): T {
	const copy = { ...env };
	delete copy[CACHE_TTL_OVERRIDE_VAR];
	delete copy[CACHE_TTL_OVERRIDE_PID_VAR];
	return copy;
}

/** Where the TTL a child actually receives was decided. */
export type CacheTtlReportSource = CacheTtlSource | "inherited" | "provider.env";

export interface CacheTtlReport {
	ttl: CacheTtl;
	source: CacheTtlReportSource;
}

const CHILD_TTL_VAR = "CLAUDE_CODE_PROMPT_CACHE_TTL";

/**
 * The child env with the resolved TTL applied, and the TTL that env actually
 * carries. A bound override is authoritative: the child gets exactly its value,
 * so a bound 5m drops an inherited or provider.env `CLAUDE_CODE_PROMPT_CACHE_TTL`.
 * Otherwise the env is built as it always was (config 1h on top of whatever was
 * inherited), and the report says what decided it.
 */
export function applyCacheTtl<T extends Record<string, string | undefined>>(
	base: T,
	resolution: CacheTtlResolution,
	providerEnvSetsTtl: boolean,
): { env: T; report: CacheTtlReport } {
	if (resolution.source === "override") {
		const env: T = { ...base };
		delete env[CHILD_TTL_VAR];
		return { env: { ...env, ...cacheTtlEnv(resolution.ttl) }, report: { ttl: resolution.ttl, source: "override" } };
	}
	const env: T = { ...base, ...cacheTtlEnv(resolution.ttl) };
	const ttl: CacheTtl = env[CHILD_TTL_VAR] === "1h" ? "1h" : "5m";
	const fromEnv = resolution.ttl !== "1h" && base[CHILD_TTL_VAR] !== undefined;
	return { env, report: { ttl, source: fromEnv ? (providerEnvSetsTtl ? "provider.env" : "inherited") : "config" } };
}
