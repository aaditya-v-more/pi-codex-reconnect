// pi-codex-reconnect
//
// Puts a Codex session back on its WebSocket on the request after the socket drops.
//
// When a Codex WebSocket fails, Pi sends that request over SSE and keeps the session on SSE until Pi
// exits. Over SSE every request carries the whole conversation, while a reused socket sends only what
// is new since the last response, so the rest of the session runs slower. The drops seen in practice
// are ordinary server-side closes (a service restart, a keepalive timeout, a proxy restarting), and a
// fresh socket works straight after.
//
// Pi keeps that choice in its Codex provider module, which none of the modules Pi gives extensions
// exposes. Loading the same file Pi loaded returns the same module, so this clears the choice with the
// provider's own reset, just before the next request reads it. After three failed reconnects in a row
// the session stays on SSE, so a network that blocks WebSockets doesn't pay for a failed connect on
// every request.
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** The two functions of Pi's Codex provider module this uses. */
export type CodexTransport = {
	getOpenAICodexWebSocketDebugStats(
		sessionId: string,
	): { websocketFallbackActive?: boolean; lastWebSocketError?: string } | undefined;
	resetOpenAICodexWebSocketDebugStats(sessionId: string): void;
};

const CODEX_API = "openai-codex-responses";
export const MAX_FAILED_RECONNECTS = 3;

/** Where this Pi build keeps its Codex provider module. */
function providerFiles(cli: string): string[] {
	// `pi` runs a bundle that carries its own copy of the provider, in a chunk with a hashed name.
	const chunks = join(dirname(cli), "chunks");
	if (existsSync(chunks)) {
		return readdirSync(chunks)
			.filter((name) => /^openai-codex-responses-[\w-]+\.js$/.test(name))
			.map((name) => join(chunks, name));
	}
	// An unbundled build imports pi-ai's own file, found the way Node resolves it from the CLI.
	for (let dir = dirname(cli); dir !== dirname(dir); dir = dirname(dir)) {
		const file = join(dir, "node_modules", "@earendil-works", "pi-ai", "dist", "api", "openai-codex-responses.js");
		if (existsSync(file)) return [file];
	}
	return [];
}

/**
 * The Codex provider module of the running Pi. Node keeps one module per file, so requiring the file
 * Pi imported returns the module Pi uses, not a second copy with its own state.
 */
export function findCodexTransport(cli = process.argv[1]): CodexTransport | undefined {
	let files: string[];
	try {
		files = cli ? providerFiles(realpathSync(cli)) : [];
	} catch {
		return undefined;
	}
	for (const file of files) {
		try {
			const real = realpathSync(file);
			const provider = createRequire(real)(real) as Partial<CodexTransport>;
			if (
				typeof provider.getOpenAICodexWebSocketDebugStats === "function" &&
				typeof provider.resetOpenAICodexWebSocketDebugStats === "function"
			) {
				return provider as CodexTransport;
			}
		} catch {
			// Not this file; try the next.
		}
	}
	return undefined;
}

/** Before each Codex request, takes a session that fell back to SSE back to the WebSocket. */
export function reconnectAfterDrops(pi: ExtensionAPI, find: () => CodexTransport | undefined = findCodexTransport): void {
	let transport: CodexTransport | undefined;
	let looked = false;
	// Reconnects tried since the session's WebSocket last worked.
	const reconnects = new Map<string, number>();

	pi.on("before_provider_request", (_event, ctx) => {
		if (ctx.model?.api !== CODEX_API) return;
		// By the first Codex request Pi has loaded the provider, so there is something to find.
		if (!looked) {
			looked = true;
			transport = find();
			if (!transport && ctx.hasUI) {
				ctx.ui.notify(
					"pi-codex-reconnect can't find the Codex provider in this Pi build, so a dropped WebSocket still leaves the session on SSE",
					"warning",
				);
			}
		}
		if (!transport) return;

		const sessionId = ctx.sessionManager.getSessionId();
		const stats = transport.getOpenAICodexWebSocketDebugStats(sessionId);
		if (!stats?.websocketFallbackActive) {
			reconnects.delete(sessionId);
			return;
		}
		const tried = reconnects.get(sessionId) ?? 0;
		if (tried >= MAX_FAILED_RECONNECTS) {
			if (tried === MAX_FAILED_RECONNECTS && ctx.hasUI) {
				ctx.ui.notify(
					`pi-codex-reconnect: the Codex WebSocket failed ${MAX_FAILED_RECONNECTS} reconnects in a row, so this session stays on SSE`,
					"warning",
				);
			}
			reconnects.set(sessionId, MAX_FAILED_RECONNECTS + 1);
			return;
		}
		transport.resetOpenAICodexWebSocketDebugStats(sessionId);
		reconnects.set(sessionId, tried + 1);
		if (tried === 0 && ctx.hasUI) {
			const reason = stats.lastWebSocketError ? ` (${stats.lastWebSocketError})` : "";
			ctx.ui.notify(`pi-codex-reconnect: the Codex WebSocket dropped${reason}; reconnecting instead of staying on SSE`, "info");
		}
	});
}

export default function (pi: ExtensionAPI): void {
	reconnectAfterDrops(pi);
}
