/** provider.cacheTtl maps to Claude Code's prompt-cache TTL environment. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cacheTtlEnv, parseCacheTtl } from "../src/cache-ttl.js";

describe("cache TTL setting", () => {
	it("defaults to 5 minutes and accepts only 1h besides", () => {
		assert.equal(parseCacheTtl(undefined), "5m");
		assert.equal(parseCacheTtl("1h"), "1h");
		assert.equal(parseCacheTtl("adaptive"), "5m");
		assert.equal(parseCacheTtl("2h"), "5m");
	});

	it("sets the child variable only for 1 hour", () => {
		assert.deepEqual(cacheTtlEnv("1h"), { CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" });
		assert.deepEqual(cacheTtlEnv("5m"), {});
	});
});

import { resolveCacheTtl, withoutCacheTtlOverride } from "../src/cache-ttl.js";

describe("per-process cache TTL override", () => {
	const pid = 4242;
	const pair = (ttl, boundPid) => ({ CLAUDE_BRIDGE_CACHE_TTL: ttl, CLAUDE_BRIDGE_CACHE_TTL_PID: boundPid });

	it("applies when bound to this pid", () => {
		assert.deepEqual(resolveCacheTtl(undefined, pair("1h", "4242"), pid), { ttl: "1h", source: "override" });
	});

	it("is ignored by a process that inherited another pid's binding (nested pi -p)", () => {
		const r = resolveCacheTtl(undefined, pair("1h", "4241"), pid);
		assert.equal(r.ttl, "5m");
		assert.equal(r.source, "config");
		assert.match(r.ignored, /pid 4241/);
		assert.equal(resolveCacheTtl("1h", pair("5m", "4241"), pid).ttl, "1h");
	});

	it("is ignored when the pid is missing, malformed or 0", () => {
		for (const bad of [undefined, "", "abc", "42.0", " 4242", "0", "-4242", "04242"]) {
			const r = resolveCacheTtl(undefined, pair("1h", bad), pid);
			assert.deepEqual([r.ttl, r.source], ["5m", "config"], `pid ${JSON.stringify(bad)}`);
			assert.ok(r.ignored, `pid ${JSON.stringify(bad)} names why`);
		}
	});

	it("is ignored for a bad TTL value", () => {
		for (const bad of [undefined, "", "2h", "1H", "60m", "adaptive"]) {
			const r = resolveCacheTtl("1h", pair(bad, "4242"), pid);
			assert.deepEqual([r.ttl, r.source], ["1h", "config"], `ttl ${JSON.stringify(bad)}`);
			assert.ok(r.ignored);
		}
	});

	it("leaves normal project settings alone", () => {
		assert.deepEqual(resolveCacheTtl("1h", {}, pid), { ttl: "1h", source: "config" });
		assert.deepEqual(resolveCacheTtl(undefined, {}, pid), { ttl: "5m", source: "config" });
	});

	it("wins over the config when bound", () => {
		assert.deepEqual(resolveCacheTtl("1h", pair("5m", "4242"), pid), { ttl: "5m", source: "override" });
	});

	it("strips the pair without touching anything else", () => {
		const env = { ...pair("1h", "4242"), PATH: "/bin", CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" };
		assert.deepEqual(withoutCacheTtlOverride(env), { PATH: "/bin", CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" });
		assert.equal(env.CLAUDE_BRIDGE_CACHE_TTL, "1h", "input not mutated");
	});
});

import { applyCacheTtl } from "../src/cache-ttl.js";

describe("applyCacheTtl: the child env and the TTL it really carries", () => {
	const config = (ttl) => ({ ttl, source: "config" });
	const override = (ttl) => ({ ttl, source: "override" });
	const inherited1h = { PATH: "/bin", CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" };

	it("builds the env exactly as before without an override", () => {
		assert.deepEqual(applyCacheTtl({ PATH: "/bin" }, config("5m"), false),
			{ env: { PATH: "/bin" }, report: { ttl: "5m", source: "config" } });
		assert.deepEqual(applyCacheTtl({ PATH: "/bin" }, config("1h"), false),
			{ env: { PATH: "/bin", CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" }, report: { ttl: "1h", source: "config" } });
	});

	it("passes an inherited or provider.env value through and names it", () => {
		assert.deepEqual(applyCacheTtl(inherited1h, config("5m"), false), { env: inherited1h, report: { ttl: "1h", source: "inherited" } });
		assert.deepEqual(applyCacheTtl(inherited1h, config("5m"), true).report, { ttl: "1h", source: "provider.env" });
		assert.deepEqual(applyCacheTtl({ CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" }, config("5m"), false).report, { ttl: "5m", source: "inherited" });
		assert.deepEqual(applyCacheTtl(inherited1h, config("1h"), false).report, { ttl: "1h", source: "config" });
	});

	it("makes a bound override authoritative", () => {
		assert.deepEqual(applyCacheTtl(inherited1h, override("5m"), true), { env: { PATH: "/bin" }, report: { ttl: "5m", source: "override" } });
		assert.deepEqual(applyCacheTtl({ PATH: "/bin" }, override("1h"), false),
			{ env: { PATH: "/bin", CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" }, report: { ttl: "1h", source: "override" } });
		assert.equal(inherited1h.CLAUDE_CODE_PROMPT_CACHE_TTL, "1h", "input not mutated");
	});
});
