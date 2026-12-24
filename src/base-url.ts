import type { Options } from "@anthropic-ai/claude-agent-sdk";

export const BASE_URL_VAR = "CLAUDE_BRIDGE_ANTHROPIC_BASE_URL";

export function parseBaseUrl(value: string | undefined): string | undefined {
	if (!value) return undefined;
	// Check the spelling too: URL normalizes alternate IPv4 forms, strips
	// whitespace and erases explicit :80. Never echo rejected input (or userinfo).
	const match = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})$/.exec(value);
	if (match && Number(match[2]) > 0 && Number(match[2]) <= 65535 && new URL(value).hostname === match[1]) return value;
	throw new Error(`claude-bridge: invalid ${BASE_URL_VAR}. Set it to http://127.0.0.1:PORT, http://localhost:PORT or http://[::1]:PORT (1–65535), without credentials, path, query or fragment; or unset it and restart the desk.`);
}

export function withBaseUrl(options: Options | undefined, url: string): Options {
	const settings = options?.settings;
	if (typeof settings === "string") throw new Error(`claude-bridge: ${BASE_URL_VAR} requires inline Claude settings`);
	const env = { ...options?.env };
	delete env[BASE_URL_VAR];
	return { ...options, env, settings: { ...settings, env: { ...settings?.env, ANTHROPIC_BASE_URL: url } } };
}

export function connectionHint(message: string, url: string | undefined): string {
	if (!url || message.includes(BASE_URL_VAR) || !/ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|connection (?:error|failed|refused|reset|closed)|(?:unable|failed) to connect|fetch failed|timed out|socket hang up/i.test(message)) return message;
	return `${message}\nCheck ${url} (${BASE_URL_VAR}). To go back, unset ${BASE_URL_VAR} and restart the desk.`;
}
