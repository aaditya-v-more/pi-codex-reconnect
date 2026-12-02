# pi-codex-reconnect

Puts a [Pi](https://pi.dev) Codex session back on its WebSocket on the request after the socket drops.

When a Codex WebSocket fails, Pi answers that request over SSE and keeps the session on SSE until Pi exits. Over SSE every request carries the whole conversation, while a reused WebSocket sends only what is new since the last response, so one dropped socket slows down the rest of the session. The drops are ordinary server-side closes: a service restart (1012), a keepalive ping timeout (1011), a proxy restarting (1001), a plain close (1000). A fresh socket works straight after.

With pi-codex-reconnect a drop costs one request. That request still goes out over SSE, and the next one opens a new socket.

## What happens when

| Situation | What happens |
|---|---|
| The WebSocket drops before a reply starts | Pi sends that request over SSE, as before. The next request opens a new socket and sends the conversation once; the ones after it send only what is new |
| The WebSocket drops during a reply | That request fails, as it does without this. The next request, a retry included, goes out on a new socket |
| Three reconnects in a row fail | The session stays on SSE, where Pi would have left it, so a network that blocks WebSockets doesn't pay for a failed connect on every request |
| `transport` is `sse` in Pi's settings | Nothing: Pi never tries the WebSocket |
| Any other provider | Nothing |

## What you see

A notice when a socket drops:

```text
pi-codex-reconnect: the Codex WebSocket dropped (WebSocket closed 1012 service restart); reconnecting instead of staying on SSE
```

and, if three reconnects in a row fail:

```text
pi-codex-reconnect: the Codex WebSocket failed 3 reconnects in a row, so this session stays on SSE
```

Print and JSON mode reconnect without notices.

## Why it matters

Ten days of my own Codex sessions in Pi: 19 of 74 fell back to SSE, each time after one of the closes above. Median time per request at 50–150k input tokens:

| Reasoning effort | Pi on the WebSocket | Pi after falling back to SSE | Codex CLI |
|---|---|---|---|
| high | 8.5 s | 12.4 s | 7.2 s |
| xhigh | 10.0 s | 27.7 s | 9.1 s |

The prompt cache served 98–99% of the input either way, so the difference is the transport.

## How it works

Pi keeps the sessions it moved to SSE in a set inside its Codex provider module, and only the provider's own `resetOpenAICodexWebSocketDebugStats` clears it. None of the modules Pi gives extensions exports that function, and importing `@earendil-works/pi-ai/api/openai-codex-responses` from an extension loads a second copy with an empty set of its own. So pi-codex-reconnect requires the file Pi itself loaded (in the `pi` bundle, the `openai-codex-responses-*.js` chunk beside the CLI). Node keeps one module per file, so that is Pi's own instance. Pi runs `before_provider_request` just before the provider checks the set, and that is where the current session is taken out of it.

If a Pi release moves the provider where this can't find it, it says so once and does nothing, and Pi behaves as it does without it.

## Install

```sh
pi install git:github.com/aaditya-v-more/pi-codex-reconnect
```

Tested with Pi 1.7.0.

## Tests

```sh
npm test
npm run test:pi
```

`npm test` runs against a stand-in Pi and stand-in provider modules, with plain Node 23.6 or later. `npm run test:pi` runs the installed Pi twice, without and then with the extension, against a stand-in Codex service on loopback that closes the WebSocket with 1012 on the second request:

```text
Pi alone
  step 1: WebSocket                   2 item(s), the whole conversation
  step 2: WebSocket, closed with 1012 1 new item(s) after the previous response
  step 2: SSE                         4 item(s), the whole conversation
  step 3: SSE                         6 item(s), the whole conversation
  step 4: SSE                         8 item(s), the whole conversation

Pi with pi-codex-reconnect
  step 1: WebSocket                   2 item(s), the whole conversation
  step 2: WebSocket, closed with 1012 1 new item(s) after the previous response
  step 2: SSE                         4 item(s), the whole conversation
  step 3: WebSocket                   6 item(s), the whole conversation
  step 4: WebSocket                   1 new item(s) after the previous response
```

## License

MIT
