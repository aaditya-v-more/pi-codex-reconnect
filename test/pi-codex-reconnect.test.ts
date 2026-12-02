// The extension against a stand-in Pi and stand-in Codex provider modules: node --test test/*.test.ts
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { MAX_FAILED_RECONNECTS, findCodexTransport, reconnectAfterDrops, type CodexTransport } from "../index.ts";

// Shaped like Pi's provider: a module-level fallback set, the two functions the extension calls, and
// `drop`, which does what the provider does when a WebSocket fails.
const PROVIDER = `
const fallback = new Map();
export function drop(sessionId, error) { fallback.set(sessionId, error); }
export function getOpenAICodexWebSocketDebugStats(sessionId) {
	return fallback.has(sessionId) ? { websocketFallbackActive: true, lastWebSocketError: fallback.get(sessionId) } : undefined;
}
export function resetOpenAICodexWebSocketDebugStats(sessionId) { fallback.delete(sessionId); }
`;

// Pi's packages are ES modules, so their .js files are too.
const MODULE_PACKAGE = '{ "type": "module" }';

type StandInProvider = CodexTransport & { drop(sessionId: string, error: string): void };

function writeFile(path: string, text: string) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

describe("finding the provider Pi loaded", () => {
	test("in the bundled build, it finds the provider chunk beside the CLI and shares Pi's instance", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-codex-reconnect-"));
		const cli = join(root, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
		const chunk = join(dirname(cli), "chunks/openai-codex-responses-B54DADY4.js");
		writeFile(join(root, "node_modules/@earendil-works/pi-coding-agent/package.json"), MODULE_PACKAGE);
		writeFile(cli, "");
		writeFile(chunk, PROVIDER);
		writeFile(join(dirname(cli), "chunks/openai-codex.js"), "export const unrelated = true;");
		const bin = join(root, "node_modules/.bin/pi");
		mkdirSync(dirname(bin), { recursive: true });
		symlinkSync(cli, bin);

		// Pi imports the chunk itself and marks a session as fallen back to SSE.
		const loadedByPi = (await import(pathToFileURL(chunk).href)) as StandInProvider;
		loadedByPi.drop("session-1", "WebSocket closed 1012 service restart");

		const transport = findCodexTransport(bin);
		assert.ok(transport, "the chunk is found from the pi command, through its symlink");
		assert.equal(transport.getOpenAICodexWebSocketDebugStats("session-1")?.websocketFallbackActive, true, "it sees the state Pi set");
		transport.resetOpenAICodexWebSocketDebugStats("session-1");
		assert.equal(loadedByPi.getOpenAICodexWebSocketDebugStats("session-1"), undefined, "and its reset clears Pi's copy");
	});

	test("in an unbundled build, it finds pi-ai's module the way Node resolves it from the CLI", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-codex-reconnect-"));
		const cli = join(root, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
		writeFile(cli, "");
		writeFile(join(root, "node_modules/@earendil-works/pi-ai/package.json"), MODULE_PACKAGE);
		writeFile(join(root, "node_modules/@earendil-works/pi-ai/dist/api/openai-codex-responses.js"), PROVIDER);
		assert.equal(typeof findCodexTransport(cli)?.resetOpenAICodexWebSocketDebugStats, "function");
	});

	test("a build without the provider on disk gets nothing", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-codex-reconnect-"));
		writeFile(join(root, "package.json"), MODULE_PACKAGE);
		writeFile(join(root, "pi"), "");
		writeFile(join(root, "chunks/openai-codex-responses-OLD.js"), "export const somethingElse = 1;");
		assert.equal(findCodexTransport(join(root, "pi")), undefined, "a chunk without the reset is not taken");
		assert.equal(findCodexTransport(join(root, "missing")), undefined);
		assert.equal(findCodexTransport(""), undefined);
	});
});

type Handler = (event: unknown, ctx: unknown) => unknown;

/** Loads the extension into a stand-in Pi whose Codex provider is an in-memory fallback set. */
function load({ found = true, hasUI = true } = {}) {
	const fallback = new Map<string, string>();
	const provider: CodexTransport = {
		getOpenAICodexWebSocketDebugStats: (sessionId) =>
			fallback.has(sessionId) ? { websocketFallbackActive: true, lastWebSocketError: fallback.get(sessionId) } : undefined,
		resetOpenAICodexWebSocketDebugStats: (sessionId) => void fallback.delete(sessionId),
	};
	let lookups = 0;
	const handlers: Handler[] = [];
	const notices: { message: string; type: string }[] = [];
	const pi = { on: (name: string, handler: Handler) => name === "before_provider_request" && handlers.push(handler) };
	reconnectAfterDrops(pi as any, () => (lookups++, found ? provider : undefined));

	const request = (api = "openai-codex-responses", sessionId = "session-1") => {
		const ctx = {
			model: { api },
			hasUI,
			sessionManager: { getSessionId: () => sessionId },
			ui: { notify: (message: string, type: string) => notices.push({ message, type }) },
		};
		for (const handler of handlers) assert.equal(handler({ type: "before_provider_request", payload: {} }, ctx), undefined);
	};
	const onSse = (sessionId = "session-1") => fallback.has(sessionId);
	return { fallback, request, onSse, notices, lookups: () => lookups };
}

describe("before each Codex request", () => {
	test("a session that fell back to SSE is back on the WebSocket for the next request, with one notice", () => {
		const pi = load();
		pi.request();
		pi.fallback.set("session-1", "WebSocket closed 1012 service restart");
		pi.request();
		assert.equal(pi.onSse(), false);
		assert.deepEqual(pi.notices, [
			{
				message: "pi-codex-reconnect: the Codex WebSocket dropped (WebSocket closed 1012 service restart); reconnecting instead of staying on SSE",
				type: "info",
			},
		]);
	});

	test("requests to other APIs are left alone, and the provider isn't looked for", () => {
		const pi = load();
		pi.fallback.set("session-1", "WebSocket error");
		pi.request("anthropic-messages");
		assert.equal(pi.onSse(), true);
		assert.equal(pi.lookups(), 0);
	});

	test("only the session that dropped is touched", () => {
		const pi = load();
		pi.fallback.set("session-2", "WebSocket error");
		pi.request("openai-codex-responses", "session-1");
		assert.equal(pi.onSse("session-2"), true);
	});

	test("once a reconnect works, the next drop is retried and shown again", () => {
		const pi = load();
		pi.fallback.set("session-1", "WebSocket closed 1011 keepalive ping timeout");
		pi.request();
		pi.request();
		pi.fallback.set("session-1", "WebSocket closed 1001 proxy restarting");
		pi.request();
		assert.equal(pi.onSse(), false);
		assert.equal(pi.notices.length, 2);
	});

	test(`after ${MAX_FAILED_RECONNECTS} failed reconnects in a row the session stays on SSE, and that is said once`, () => {
		const pi = load();
		for (let reconnect = 1; reconnect <= MAX_FAILED_RECONNECTS; reconnect++) {
			pi.fallback.set("session-1", "WebSocket error");
			pi.request();
			assert.equal(pi.onSse(), false, `reconnect ${reconnect} is tried`);
		}
		pi.fallback.set("session-1", "WebSocket error");
		pi.request();
		pi.request();
		assert.equal(pi.onSse(), true);
		assert.deepEqual(
			pi.notices.map((notice) => notice.type),
			["info", "warning"],
		);
		assert.match(pi.notices[1].message, /failed 3 reconnects in a row, so this session stays on SSE/);
	});

	test("without a UI (print and JSON mode) it still reconnects, silently", () => {
		const pi = load({ hasUI: false });
		pi.fallback.set("session-1", "WebSocket error");
		pi.request();
		assert.equal(pi.onSse(), false);
		assert.deepEqual(pi.notices, []);
	});

	test("when the provider can't be found, it warns once and changes nothing", () => {
		const pi = load({ found: false });
		pi.fallback.set("session-1", "WebSocket error");
		pi.request();
		pi.request();
		assert.equal(pi.onSse(), true);
		assert.equal(pi.lookups(), 1);
		assert.deepEqual(
			pi.notices.map((notice) => notice.type),
			["warning"],
		);
	});
});
