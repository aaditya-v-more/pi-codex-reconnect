// Runs the installed Pi against a stand-in Codex service on loopback, first without this extension and
// then with it. The service drops the WebSocket on the second request with close code 1012 (service
// restart), as the real one does, and records which transport carried each request.
//   node test/real-pi.mjs        (PI_BIN=/path/to/pi picks another Pi)
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
const STEPS = 4;
const DROP_AT = 2;

/** The events of a one-word answer, as the Responses API streams them. */
function answer(id) {
	const item = { type: "message", id: `msg_${id}`, role: "assistant" };
	return [
		{ type: "response.created", response: { id, status: "in_progress" } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "ok" },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: { ...item, status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] },
		},
		{
			type: "response.completed",
			response: { id, status: "completed", usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } },
		},
	];
}

/** Which of the prompts below a request answers: the latest one its input mentions. */
function stepOf(body) {
	const steps = [...JSON.stringify(body.input ?? []).matchAll(/step (\d+)/g)].map((match) => Number(match[1]));
	return Math.max(0, ...steps);
}

function sendFrame(socket, opcode, payload) {
	const length = payload.length;
	let header;
	if (length < 126) header = Buffer.from([0x80 | opcode, length]);
	else if (length < 65536) header = Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff]);
	else {
		header = Buffer.alloc(10);
		header[0] = 0x80 | opcode;
		header[1] = 127;
		header.writeBigUInt64BE(BigInt(length), 2);
	}
	socket.write(Buffer.concat([header, payload]));
}

/** Calls onMessage(opcode, payload) for each whole message the client sends. Client frames are masked. */
function readMessages(socket, onMessage) {
	let buffer = Buffer.alloc(0);
	let fragments = [];
	let fragmentedOpcode = 0;
	socket.on("data", (data) => {
		buffer = Buffer.concat([buffer, data]);
		while (buffer.length >= 2) {
			const fin = (buffer[0] & 0x80) !== 0;
			const opcode = buffer[0] & 0x0f;
			let length = buffer[1] & 0x7f;
			let offset = 2;
			if (length === 126) {
				if (buffer.length < 4) return;
				length = buffer.readUInt16BE(2);
				offset = 4;
			} else if (length === 127) {
				if (buffer.length < 10) return;
				length = Number(buffer.readBigUInt64BE(2));
				offset = 10;
			}
			const mask = buffer.subarray(offset, offset + 4);
			offset += 4;
			if (buffer.length < offset + length) return;
			const payload = Buffer.from(buffer.subarray(offset, offset + length));
			for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
			buffer = buffer.subarray(offset + length);
			if (!fin) {
				if (opcode !== 0) fragmentedOpcode = opcode;
				fragments.push(payload);
			} else if (opcode === 0) {
				onMessage(fragmentedOpcode, Buffer.concat([...fragments, payload]));
				fragments = [];
			} else {
				onMessage(opcode, payload);
			}
		}
	});
	socket.on("error", () => {});
}

/** A stand-in for the Codex Responses service, over both transports. */
function startService() {
	const requests = [];
	let responses = 0;
	let dropped = false;
	const record = (transport, body) =>
		requests.push({
			step: stepOf(body),
			transport,
			inputItems: body.input?.length ?? 0,
			continues: Boolean(body.previous_response_id),
		});

	const server = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		let raw = Buffer.concat(chunks);
		if (req.headers["content-encoding"] === "zstd") raw = zlib.zstdDecompressSync(raw);
		const body = JSON.parse(raw.toString("utf8"));
		record("SSE", body);
		res.writeHead(200, { "content-type": "text/event-stream" });
		for (const event of answer(`resp_${++responses}`)) res.write(`data: ${JSON.stringify(event)}\n\n`);
		res.end();
	});

	server.on("upgrade", (req, socket) => {
		const accept = createHash("sha1")
			.update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
			.digest("base64");
		socket.write(
			`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
		);
		readMessages(socket, (opcode, payload) => {
			if (opcode === 0x8) {
				sendFrame(socket, 0x8, payload.subarray(0, 2));
				socket.end();
				return;
			}
			if (opcode === 0x9) return sendFrame(socket, 0xa, payload);
			if (opcode !== 0x1) return;
			const body = JSON.parse(payload.toString("utf8"));
			if (stepOf(body) === DROP_AT && !dropped) {
				dropped = true;
				record("WebSocket, closed with 1012", body);
				const reason = Buffer.from("service restart");
				const close = Buffer.alloc(2 + reason.length);
				close.writeUInt16BE(1012);
				reason.copy(close, 2);
				sendFrame(socket, 0x8, close);
				socket.end();
				return;
			}
			record("WebSocket", body);
			for (const event of answer(`resp_${++responses}`)) sendFrame(socket, 0x1, Buffer.from(JSON.stringify(event)));
		});
	});

	return new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve({ server, requests, port: server.address().port })),
	);
}

/** A key the Codex provider accepts: a JWT whose claims carry an account id. Nothing checks the signature. */
function standInKey() {
	const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64");
	return `${part({ alg: "none" })}.${part({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-standin" } })}.sig`;
}

/** Sends the prompts to one Pi process, one after another, and returns what the service saw. */
async function runPi(withExtension) {
	const service = await startService();
	const agentDir = mkdtempSync(join(tmpdir(), "pi-codex-reconnect-"));
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				standin: {
					name: "Stand-in Codex",
					baseUrl: `http://127.0.0.1:${service.port}`,
					api: "openai-codex-responses",
					apiKey: standInKey(),
					models: [
						{
							id: "standin-codex",
							name: "Stand-in Codex",
							contextWindow: 200000,
							maxTokens: 4096,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						},
					],
				},
			},
		}),
	);
	// Installed as a package, the way a user installs it; the other run differs only in leaving it out.
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: withExtension ? [PACKAGE] : [] }));

	const args = ["--mode", "rpc", "--no-session", "--offline", "--no-mcp", "--model", "standin/standin-codex"];
	const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
	delete env.PI_CACHE_RETENTION;
	const pi = spawn(process.env.PI_BIN ?? "pi", args, { cwd: agentDir, env, stdio: ["pipe", "pipe", "pipe"] });
	let stderr = "";
	pi.stderr.on("data", (data) => (stderr += data));

	const notices = [];
	const transportFailures = [];
	let settle;
	createInterface({ input: pi.stdout }).on("line", (line) => {
		let event;
		try {
			event = JSON.parse(line);
		} catch {
			return;
		}
		if (event.type === "agent_settled") settle?.();
		if (event.type === "extension_ui_request" && event.method === "notify") notices.push(event.message);
		if (event.type === "message_end" && event.message?.role === "assistant") {
			if (event.message.errorMessage) transportFailures.push(`error: ${event.message.errorMessage}`);
			for (const diagnostic of event.message.diagnostics ?? []) {
				if (diagnostic.type === "provider_transport_failure") transportFailures.push(diagnostic.error?.message ?? "no message");
			}
		}
	});

	try {
		for (let step = 1; step <= STEPS; step++) {
			const settled = new Promise((resolve) => (settle = resolve));
			pi.stdin.write(`${JSON.stringify({ id: `step-${step}`, type: "prompt", message: `step ${step}` })}\n`);
			const timeout = new Promise((_, reject) =>
				setTimeout(() => reject(new Error(`step ${step} didn't settle within 30 s\n${stderr}`)), 30_000).unref(),
			);
			await Promise.race([settled, timeout]);
		}
	} finally {
		pi.kill();
		service.server.close();
		service.server.closeAllConnections?.();
		rmSync(agentDir, { recursive: true, force: true });
	}
	return { requests: service.requests, notices, transportFailures };
}

function show(title, { requests, notices, transportFailures }) {
	console.log(`\n${title}`);
	for (const r of requests) {
		const input = r.continues ? `${r.inputItems} new item(s) after the previous response` : `${r.inputItems} item(s), the whole conversation`;
		console.log(`  step ${r.step}: ${r.transport.padEnd(27)} ${input}`);
	}
	for (const failure of transportFailures) console.log(`  transport failure: ${failure}`);
	for (const notice of notices) console.log(`  notice: ${notice}`);
}

/** The transport that answered each step. */
const answeredBy = (requests) =>
	Object.fromEntries(requests.filter((r) => !r.transport.includes("closed")).map((r) => [r.step, r.transport]));

const before = await runPi(false);
show("Pi alone", before);
const after = await runPi(true);
show("Pi with pi-codex-reconnect", after);

assert.deepEqual(answeredBy(before.requests), { 1: "WebSocket", 2: "SSE", 3: "SSE", 4: "SSE" }, "Pi alone stays on SSE after the drop");
assert.deepEqual(
	answeredBy(after.requests),
	{ 1: "WebSocket", 2: "SSE", 3: "WebSocket", 4: "WebSocket" },
	"with the extension, the request after the drop is back on the WebSocket",
);
assert.ok(after.requests.find((r) => r.step === 4)?.continues, "the step after that reuses the socket and sends only what is new");
assert.equal(after.notices.length, 1, "the drop is shown once");
console.log("\nok: the drop cost one request");
