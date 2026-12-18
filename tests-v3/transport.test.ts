import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import {
  runHttpRequest,
  resolveEndpoint,
  resolveEndpointChannel,
  endpointUrlCredential,
  endpointUrlCredentialOrEmpty,
  redactEndpointUrlCredential,
  assertSingleCredentialChannel,
  CREDENTIAL_CHANNEL_CONFLICT_MESSAGE,
  TransportFailure,
  classifySocketError,
  describeTransportFailure,
  describedTransportFailure,
  DEFAULT_MAX_RESPONSE_BYTES,
  OVERSIZE_ERROR_BODY_PREFIX_BYTES,
} from "../src/transport/http.js";
import { KNOWN_SECRET_REDACTED, maskKnownSecrets, redactText } from "../src/context/redact.js";
import { HTTP_RETRY_ATTEMPTS, parseStatedTokenCap, runChatRequest } from "../src/transport/transport.js";
import { classifyTerminalProviderFailure } from "../src/transport/terminal.js";
import { callKnownSecrets, ExtraHeadersError } from "../src/transport/headers.js";
import { startMockServer, sseResponse } from "./helpers.js";
import type { TransportWirePayload } from "../src/model/types.js";

for (const kind of ["connect_timeout", "request_timeout"] as const) {
  test(`${kind} settles even if destroying the socket emits no error`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const request = Object.assign(new EventEmitter(), {
      destroy: t.mock.fn(),
      end: () => request.emit("socket", Object.assign(new EventEmitter(), { connecting: true })),
    });
    t.mock.method(http, "request", () => request);
    const pending = runHttpRequest({
      baseUrl: "http://localhost", apiFormat: "openai", bodyText: "{}", apiKey: "",
      anthropicVersion: "", stream: false,
      connectTimeoutSec: kind === "connect_timeout" ? 1 : 3,
      requestTimeoutSec: 2,
    });
    t.mock.timers.tick(kind === "connect_timeout" ? 1000 : 2000);
    assert.equal(request.destroy.mock.callCount(), 1);
    const result = await Promise.race([pending.catch(error => error), new Promise(resolve => setImmediate(resolve))]);
    assert.ok(result instanceof TransportFailure, "the deadline must settle the request directly");
    assert.equal(result.kind, kind);
    t.mock.timers.tick(3000);
    assert.equal(request.destroy.mock.callCount(), 1);
  });
}

function payload(body: Record<string, unknown>): TransportWirePayload {
  return { endpointPath: "/chat/completions", body: body as unknown as TransportWirePayload["body"] };
}

test("endpoint join strips trailing slashes and picks the protocol path", () => {
  assert.equal(resolveEndpoint("http://x:8080/v1", "openai").toString(), "http://x:8080/v1/chat/completions");
  assert.equal(resolveEndpoint("http://x:8080/v1/", "openai").toString(), "http://x:8080/v1/chat/completions");
  assert.equal(resolveEndpoint("http://x:8080", "anthropic").toString(), "http://x:8080/messages");
});

test("openai non-streamed success sends Bearer auth and the wire payload", async () => {
  const server = await startMockServer((_req, _body, res) => {
    res.statusCode = 200;
    res.end(JSON.stringify({ id: "1", choices: [{ message: { content: "hi" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } }));
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false, messages: [] }),
      apiKey: "sk-test",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "ok");
    if (outcome.status !== "ok") return;
    assert.equal(outcome.response.content, "hi");
    assert.deepEqual(outcome.response.usage, { promptTokens: 3, completionTokens: 2, totalTokens: 5 });
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0]!.headers.authorization, "Bearer sk-test");
    assert.equal(server.requests[0]!.headers["content-type"], "application/json");
    assert.equal(server.requests[0]!.headers["anthropic-version"], undefined);
    assert.equal(JSON.parse(server.requests[0]!.body).model, "m");
  } finally {
    await server.close();
  }
});

test("anthropic sends x-api-key and anthropic-version, never Bearer", async () => {
  const server = await startMockServer((_req, _body, res) => {
    res.statusCode = 200;
    res.end(JSON.stringify({ id: "m1", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 4, output_tokens: 1 }, stop_reason: "end_turn" }));
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: `${server.url}/v1/`,
      apiFormat: "anthropic",
      payload: { endpointPath: "/messages", body: { model: "m", stream: false, max_tokens: 8 } as unknown as TransportWirePayload["body"] },
      apiKey: "ak-test",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "ok");
    assert.equal(server.requests[0]!.headers["x-api-key"], "ak-test");
    assert.equal(server.requests[0]!.headers["anthropic-version"], "2023-06-01");
    assert.equal(server.requests[0]!.headers.authorization, undefined);
    // Anthropic non-streamed bodies normalize into the shared shape too.
    if (outcome.status === "ok") {
      assert.equal(outcome.response.content, "ok");
      assert.equal(outcome.response.finishReason, "end_turn");
      assert.deepEqual(outcome.response.usage, { promptTokens: 4, completionTokens: 1, totalTokens: 5 });
    }
  } finally {
    await server.close();
  }
});

test("empty api key sends no auth header", async () => {
  const server = await startMockServer((_req, _body, res) => {
    res.statusCode = 200;
    res.end("{}");
  });
  try {
    await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(server.requests[0]!.headers.authorization, undefined);
  } finally {
    await server.close();
  }
});

test("the api key rides only the auth headers — never the URL, body, or failure diagnostics", async () => {
  // The durable secret-transport invariant (successor of the deleted v2
  // argv guard, #706 wave 1): credentials travel exclusively in the auth
  // header; they must not appear in the request URL, the serialized wire
  // body, or any locally generated failure/diagnostic text.
  const key = "sk-secret-7f4c9a1d-no-leak";
  const seenUrls: string[] = [];

  for (const apiFormat of ["openai", "anthropic"] as const) {
    const server = await startMockServer((req, _body, res) => {
      seenUrls.push(req.url ?? "");
      res.statusCode = 200;
      res.end(apiFormat === "openai"
        ? '{"id":"1","choices":[{"message":{"content":"hi"},"finish_reason":"stop"}]}'
        : '{"id":"m1","content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn"}');
    });
    try {
      const outcome = await runChatRequest({
        baseUrl: server.url,
        apiFormat,
        payload: apiFormat === "openai"
          ? payload({ model: "m", stream: false })
          : ({ endpointPath: "/messages", body: { model: "m", stream: false, max_tokens: 8 } } as unknown as TransportWirePayload),
        apiKey: key,
        anthropicVersion: "2023-06-01",
        requestTimeoutSec: 5,
        connectTimeoutSec: 5,
      });
      assert.equal(outcome.status, "ok");
      // Positive control: the key was sent, and only via the auth header.
      const headers = server.requests.at(-1)!.headers;
      assert.ok(
        headers.authorization === `Bearer ${key}` || headers["x-api-key"] === key,
        "the key must ride the provider's auth header",
      );
      assert.ok(!seenUrls.at(-1)!.includes(key), "the request URL must not carry the key");
      assert.ok(!server.requests.at(-1)!.body.includes(key), "the wire body must not carry the key");
    } finally {
      await server.close();
    }
  }

  // Typed failures are locally generated diagnostics: neither the message
  // nor the preserved body may echo the credential.
  const failServer = await startMockServer((_req, _body, res) => {
    res.statusCode = 400;
    res.end(JSON.stringify({ error: { message: "bad request" } }));
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: failServer.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false }),
      apiKey: key,
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "failure");
    if (outcome.status !== "failure") return;
    assert.ok(!outcome.failure.message.includes(key), "the failure message must not carry the key");
    assert.ok(!String(outcome.failure.body ?? "").includes(key), "the preserved failure body must not carry the key");
    assert.ok(!JSON.stringify(outcome.failure, ["kind", "status", "body"]).includes(key), "the serialized failure must not carry the key");
  } finally {
    await failServer.close();
  }

  const refused = await runChatRequest({
    baseUrl: "http://127.0.0.1:1",
    apiFormat: "anthropic",
    payload: { endpointPath: "/messages", body: { model: "m", stream: false, max_tokens: 8 } } as unknown as TransportWirePayload,
    apiKey: key,
    anthropicVersion: "2023-06-01",
    requestTimeoutSec: 5,
    connectTimeoutSec: 5,
  });
  assert.equal(refused.status, "failure");
  if (refused.status !== "failure") return;
  assert.equal(refused.failure.kind, "network");
  assert.ok(!refused.failure.message.includes(key), "the network-failure message must not carry the key");
});

test("#1428: a credential from the endpoint URL's userinfo travels as HTTP Basic and nowhere else", async () => {
  // The URL userinfo is the credential channel RFC 7617 assigns to HTTP
  // Basic. The request target, the Host header, the request line, and the
  // body must all be credential-free; the credential rides only the
  // Authorization header.
  const credential = "lane-operator:hunter2";
  const expectedBasic = `Basic ${Buffer.from(credential, "utf8").toString("base64")}`;
  for (const apiFormat of ["openai", "anthropic"] as const) {
    const seenTargets: string[] = [];
    const server = await startMockServer((req, body, res) => {
      seenTargets.push(`${req.method} ${req.url}`);
      if (apiFormat === "anthropic") {
        sseResponse([
          'data: {"type":"message_start","message":{"id":"m1","model":"m","usage":{"input_tokens":1,"output_tokens":0}}}',
          'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}',
          'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}',
          'data: {"type":"message_stop"}',
        ])(req, body, res);
        return;
      }
      res.statusCode = 200;
      res.end('{"id":"1","choices":[{"message":{"content":"hi"},"finish_reason":"stop"}]}');
    });
    try {
      const credentialedBase = server.url.replace("http://", `http://${credential}@`);
      const outcome = await runChatRequest({
        baseUrl: credentialedBase,
        apiFormat,
        payload: apiFormat === "openai"
          ? payload({ model: "m", stream: false })
          : ({ endpointPath: "/messages", body: { model: "m", stream: true, max_tokens: 8 } } as unknown as TransportWirePayload),
        apiKey: "",
        anthropicVersion: "2023-06-01",
        requestTimeoutSec: 5,
        connectTimeoutSec: 5,
      });
      assert.equal(outcome.status, "ok");
      const captured = server.requests.at(-1)!;
      // The credential rides exactly one header, and it is the Basic one.
      assert.equal(captured.headers.authorization, expectedBasic);
      // The URL channel replaces the separate-key channels, never joins them.
      assert.equal(captured.headers["x-api-key"], undefined, "the URL credential must not also ride x-api-key");
      // Request line: the userinfo never reaches the request target...
      assert.deepEqual(seenTargets, [`POST ${apiFormat === "anthropic" ? "/messages" : "/chat/completions"}`]);
      // ...nor the Host header...
      assert.equal(captured.headers.host, server.url.replace("http://", ""));
      // ...nor any other header (even the Basic header carries only the
      // base64 form, never the raw credential), nor the body.
      const base64 = expectedBasic.slice("Basic ".length);
      const echoed = captured.rawHeaders.filter(
        (value) => value.includes(credential)
          || (value.includes(base64) && value !== expectedBasic),
      );
      assert.deepEqual(echoed, [], "the credential must ride only the Authorization header");
      assert.ok(!captured.body.includes(credential), "the wire body must not carry the credential");
      assert.ok(!captured.body.includes(base64), "the wire body must not carry the encoded credential either");
      // Only the credential channel changes: the Anthropic framing headers
      // ride a URL-credentialed request exactly like a keyed one.
      if (apiFormat === "anthropic") {
        assert.equal(captured.headers["anthropic-version"], "2023-06-01");
        assert.equal(captured.headers.accept, "text/event-stream");
      }
    } finally {
      await server.close();
    }
  }
});

test("#1428: an endpoint URL credential and a separate API key are refused before any request", async () => {
  const server = await startMockServer((_req, _body, res) => {
    res.statusCode = 200;
    res.end("{}");
  });
  try {
    const credentialedBase = server.url.replace("http://", "http://lane-operator:hunter2@");
    let caught: unknown = null;
    try {
      await runHttpRequest({
        baseUrl: credentialedBase,
        apiFormat: "openai",
        bodyText: "{}",
        apiKey: "sk-separate-key",
        anthropicVersion: "2023-06-01",
        requestTimeoutSec: 5,
        connectTimeoutSec: 5,
        stream: false,
      });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof Error);
    assert.equal(caught.message, CREDENTIAL_CHANNEL_CONFLICT_MESSAGE);
    assert.ok(!caught.message.includes("hunter2"), "the refusal must not echo the credential");
    assert.equal(server.requests.length, 0, "the refusal must happen before any request");
  } finally {
    await server.close();
  }
});

test("#1428: endpoint userinfo resolves fail-closed, and credential-free endpoints are untouched", () => {
  // The decoded userinfo is the credential, whatever characters it carries —
  // decoded one escape at a time, exactly like the reference resolver's
  // `urllib.parse.unquote` (a valid escape is its byte, an invalid escape
  // sequence stays literal, invalid UTF-8 replaces).
  assert.equal(endpointUrlCredential("https://user:pa%2Fss@host/v1"), "user:pa/ss");
  assert.equal(endpointUrlCredential("https://user:p%2Fss%FF@host/v1"), "user:p/ss\uFFFD");
  // A non-BMP character sharing a segment with an escape survives intact.
  assert.equal(endpointUrlCredential("https://user:%F0%9F%94%92p%41@host/v1"), "user:🔒pA");
  assert.equal(endpointUrlCredential("https://token@host"), "token");
  assert.equal(endpointUrlCredential("https://user%40x:pass@host/v1"), "user@x:pass");
  // An empty userinfo carries no credential.
  assert.equal(endpointUrlCredential("https://@host/v1"), "");
  assert.equal(endpointUrlCredential("https://host/v1"), "");
  // Fail-closed shapes, mirrored from the shared resolver (#1414/#1419).
  assert.throws(() => endpointUrlCredential("https://user:pa/ss@host/v1"), /credential outside its authority/);
  assert.throws(() => endpointUrlCredential("https://host/pa@ss/v1"), /credential outside its authority/);
  assert.throws(() => endpointUrlCredential("https://host/pa%40ss%zz/v1"), /credential outside its authority/);
  assert.throws(() => endpointUrlCredential("https://host%40x/v1"), /encoded credential/);
  assert.throws(() => endpointUrlCredential("https://@/v1"), /unparseable credential/);
  // Reference parity: with the credential attributed to the authority, an
  // `@` further along the path is path data, not an ambiguous credential.
  assert.equal(endpointUrlCredential("https://u:p@host/pa@ss/v1"), "u:p");
  // A credential-free endpoint resolves byte-for-byte as before #1428.
  assert.equal(resolveEndpoint("https://host/v1", "openai").toString(), "https://host/v1/chat/completions");
  // The resolved request target loses only the userinfo; identity is kept.
  const resolved = resolveEndpointChannel("https://user:pass@host:8443/v1", "openai");
  assert.equal(resolved.url.toString(), "https://host:8443/v1/chat/completions");
  assert.equal(resolved.urlCredential, "user:pass");
  // The one-credential assertion itself.
  assert.throws(() => assertSingleCredentialChannel("user:pass", "sk-key"), /one request carries one credential/);
  assert.doesNotThrow(() => assertSingleCredentialChannel("user:pass", ""));
  assert.doesNotThrow(() => assertSingleCredentialChannel("", "sk-key"));
});

test("#1428: the diagnostic redaction of a credential-bearing endpoint URL is structural and fail-closed", () => {
  // The credential leaves the URL exactly as the resolver removes it from
  // the request target — scheme, host, port, and path survive.
  assert.equal(redactEndpointUrlCredential("https://user:pass@host:8443/v1"), "https://host:8443/v1");
  assert.equal(redactEndpointUrlCredential("https://user:pa%2Fss@host/v1"), "https://host/v1");
  // A credential-free URL passes through byte-for-byte.
  assert.equal(redactEndpointUrlCredential("https://host/v1"), "https://host/v1");
  // Fail closed: a URL whose credential cannot be attributed is replaced
  // wholesale, never echoed in any form. The placeholder is whitespace-free,
  // so the published engine-string strip (#832) removes it whole.
  assert.equal(redactEndpointUrlCredential("https://host/pa@ss/v1"), "<redacted-endpoint-URL>");
  // The masking-value helper never throws and never echoes a hostile shape.
  assert.equal(endpointUrlCredentialOrEmpty("https://u:p@host/v1"), "u:p");
  assert.equal(endpointUrlCredentialOrEmpty("https://host/v1"), "");
  assert.equal(endpointUrlCredentialOrEmpty("https://host/pa@ss/v1"), "");
});

test("#1428: the response-side known-secret list carries the URL credential and the exact Basic header value", () => {
  // A provider error body can quote the request's Authorization value back —
  // #1428 puts the decoded URL credential on that same list, so the echo
  // masks like every other configured credential. The list also carries the
  // exact `Basic <base64>` header value the wire sent (shared builder, so the
  // mask list cannot drift from the header): an echo of the literal header
  // value masks whole.
  const credential = "u:p";
  const expectedBasic = `Basic ${Buffer.from(credential, "utf8").toString("base64")}`;
  const secrets = callKnownSecrets("sk-key", { "x-gateway": "gw-token" }, credential);
  assert.ok(secrets.includes(credential), "the URL credential must join the response-side mask set");
  assert.ok(secrets.includes(expectedBasic), "the exact Basic header value must join the response-side mask set");
  assert.ok(maskKnownSecrets(`rejected credential u:p for sk-key`, secrets).includes(KNOWN_SECRET_REDACTED));
  assert.ok(!maskKnownSecrets(`rejected credential u:p for sk-key`, secrets).includes("u:p"));
  // The wire value the transport actually sends is the masked one, byte for
  // byte: a response echoing `Authorization: Basic <base64>` fully masks.
  const echoed = `request rejected: Authorization: ${expectedBasic} is invalid`;
  const masked = maskKnownSecrets(echoed, secrets);
  assert.ok(masked.includes(KNOWN_SECRET_REDACTED));
  assert.ok(!masked.includes(expectedBasic), "the echoed Basic header value must not survive masking");
  assert.ok(!masked.includes("u:p"), "the decoded credential must not survive masking");
  // An absent or unattributable credential contributes nothing and never throws.
  assert.ok(callKnownSecrets("sk-key", undefined, "").includes("sk-key"));
  assert.ok(callKnownSecrets("sk-key", undefined, undefined).includes("sk-key"));
});

test("#1037: configured extra-header VALUES are credentials too — only the wire headers, never the URL, body, or a secret-aware failure detail", async () => {
  // Same durable invariant as above, extended to the surface this input adds:
  // an `ai-extra-headers` value routinely carries a proxy/gateway token, so it
  // joins the per-call known-secret list (`callKnownSecrets`) and must ride
  // ONLY its request header — never the request URL, never the serialized
  // wire body, never a locally generated diagnostic that masks against that
  // list.
  const key = "sk-secret-7f4c9a1d-no-leak";
  const canary = "gw-8f2a1c9d3b7e4a10";
  const extraHeaders = { "x-gateway-credential": canary };
  const secrets = callKnownSecrets(key, extraHeaders);

  for (const apiFormat of ["openai", "anthropic"] as const) {
    const seenUrls: string[] = [];
    const server = await startMockServer((req, body, res) => {
      seenUrls.push(req.url ?? "");
      assert.ok(!body.includes(canary), "the wire body must not carry the header value");
      res.statusCode = 200;
      res.end(apiFormat === "openai"
        ? '{"id":"1","choices":[{"message":{"content":"hi"},"finish_reason":"stop"}]}'
        : '{"id":"m1","content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn"}');
    });
    try {
      const outcome = await runChatRequest({
        baseUrl: server.url,
        apiFormat,
        payload: apiFormat === "openai"
          ? payload({ model: "m", stream: false })
          : ({ endpointPath: "/messages", body: { model: "m", stream: false, max_tokens: 8 } } as unknown as TransportWirePayload),
        apiKey: key,
        anthropicVersion: "2023-06-01",
        extraHeaders,
        requestTimeoutSec: 5,
        connectTimeoutSec: 5,
      });
      assert.equal(outcome.status, "ok");
      // Positive control: the value WAS sent, and only as its request header.
      const headers = server.requests.at(-1)!.headers;
      assert.equal(headers["x-gateway-credential"], canary);
      assert.ok(!seenUrls.at(-1)!.includes(canary), "the request URL must not carry the header value");
      // The credential-aware failure detail stays clean even when the
      // provider echoes the value back in an error body.
      const leaky = new TransportFailure("http_status", "model endpoint returned HTTP 400", {
        status: 400,
        body: JSON.stringify({ error: { message: `upstream rejected the credential ${canary}` } }),
      });
      const detail = describeTransportFailure(leaky, { secrets });
      assert.ok(!detail.includes(canary), detail);
      assert.match(detail, /HTTP 400/);
    } finally {
      await server.close();
    }
  }
});

test("streamed responses reassemble through the transport", async () => {
  const server = await startMockServer(sseResponse([
    'data: {"choices":[{"delta":{"content":"a"}}]}',
    'data: {"choices":[{"delta":{"content":"b"},"finish_reason":null}]}',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":2}}',
    "data: [DONE]",
  ]));
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: true }),
      apiKey: "k",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "ok");
    if (outcome.status === "ok") assert.equal(outcome.response.content, "ab");
  } finally {
    await server.close();
  }
});

test("HTTP error bodies are preserved on typed failures", async () => {
  const server = await startMockServer((_req, _body, res) => {
    res.statusCode = 400;
    res.end(JSON.stringify({ error: { message: "context length exceeded" } }));
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "failure");
    if (outcome.status !== "failure") return;
    assert.equal(outcome.failure.kind, "http_status");
    assert.equal(outcome.failure.status, 400);
    assert.equal(outcome.failure.body, '{"error":{"message":"context length exceeded"}}');
    assert.equal(outcome.failure.message, "model endpoint returned HTTP 400");
  } finally {
    await server.close();
  }
});

test("3xx redirects are typed http_status failures and are never followed", async () => {
  let requests = 0;
  const server = await startMockServer((_req, _body, res) => {
    requests++;
    res.statusCode = 302;
    res.setHeader("Location", `${_req.headers.origin ?? "http://elsewhere.invalid"}/redirected`);
    res.end("Moved: see the Location header");
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "failure");
    if (outcome.status !== "failure") return;
    assert.equal(outcome.failure.kind, "http_status");
    assert.equal(outcome.failure.status, 302);
    assert.equal(outcome.failure.body, "Moved: see the Location header");
    assert.equal(outcome.failure.message, "model endpoint returned HTTP 302");
    // Deterministic proof the redirect was not followed: exactly one request
    // hit the wire; the Location target was never requested.
    assert.equal(requests, 1);
  } finally {
    await server.close();
  }
});

test("connection refused is a typed network failure", async () => {
  const outcome = await runChatRequest({
    baseUrl: "http://127.0.0.1:1",
    apiFormat: "openai",
    payload: payload({ model: "m", stream: false }),
    apiKey: "",
    anthropicVersion: "2023-06-01",
    requestTimeoutSec: 5,
    connectTimeoutSec: 5,
  });
  assert.equal(outcome.status, "failure");
  if (outcome.status === "failure") assert.equal(outcome.failure.kind, "network");
});

test("a server that never responds trips the request deadline", async () => {
  const server = await startMockServer(() => { /* never respond */ });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 0.3,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "failure");
    if (outcome.status === "failure") assert.equal(outcome.failure.kind, "request_timeout");
  } finally {
    await server.close();
  }
});

test("connect-timeout classification maps socket codes to typed failures", () => {
  assert.equal(classifySocketError(Object.assign(new Error("refused"), { code: "ECONNREFUSED" })).kind, "network");
  assert.equal(classifySocketError(Object.assign(new Error("dns"), { code: "ENOTFOUND" })).kind, "network");
  assert.equal(classifySocketError(new Error("weird")).kind, "network");
  const existing = new TransportFailure("connect_timeout", "x");
  assert.equal(classifySocketError(existing), existing);
});

test("non-JSON 200 bodies are a typed failure, not a crash", async () => {
  const server = await startMockServer((_req, _body, res) => {
    res.statusCode = 200;
    res.end("<html>gateway</html>");
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    if (outcome.status === "failure") assert.equal(outcome.failure.kind, "network");
    else assert.fail("expected failure");
  } finally {
    await server.close();
  }
});

// ---------------------------------------------------------------------------
// Response-byte ceiling (#745). The cap is enforced during receipt at the
// HTTP boundary, below the SSE reassembler, for successes, streams, and
// error bodies alike. Tests drive the real receive path
// (socket -> data chunks -> byte accounting -> abort -> typed failure)
// against the mock server; small caps keep them fast.
// ---------------------------------------------------------------------------

const CAP = 64;

function byteChunks(total: number, chunkSize: number, fill = 0x61): Buffer[] {
  const chunks: Buffer[] = [];
  for (let written = 0; written < total; written += chunkSize) {
    chunks.push(Buffer.alloc(Math.min(chunkSize, total - written), fill));
  }
  return chunks;
}

/** Streams raw byte chunks back-to-back, tolerating client aborts. */
function streamBytes(res: import("node:http").ServerResponse, chunks: Buffer[]): void {
  res.statusCode = 200;
  res.on("error", () => {});
  let index = 0;
  const writeNext = (): void => {
    if (res.destroyed || index >= chunks.length) {
      res.end();
      return;
    }
    res.write(chunks[index++]);
    setImmediate(writeNext);
  };
  writeNext();
}

test("within-limit non-streamed success succeeds under a small cap", async () => {
  const server = await startMockServer((_req, _body, res) => {
    res.statusCode = 200;
    res.end(JSON.stringify({ id: "1", choices: [{ message: { content: "hi" } }] }));
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
      maxResponseBytes: CAP,
    });
    assert.equal(outcome.status, "ok");
    if (outcome.status === "ok") assert.equal(outcome.response.content, "hi");
  } finally {
    await server.close();
  }
});

test("within-limit SSE response succeeds under a small cap", async () => {
  const server = await startMockServer(sseResponse([
    'data: {"choices":[{"delta":{"content":"a"}}]}',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
    "data: [DONE]",
  ]));
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: true }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
      maxResponseBytes: 512,
    });
    assert.equal(outcome.status, "ok");
    if (outcome.status === "ok") assert.equal(outcome.response.content, "a");
  } finally {
    await server.close();
  }
});

test("within-limit HTTP error body is still fully preserved under a small cap", async () => {
  const body = JSON.stringify({ error: { message: "context length exceeded" } });
  assert.ok(Buffer.byteLength(body) <= CAP);
  const server = await startMockServer((_req, _body, res) => {
    res.statusCode = 400;
    res.end(body);
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
      maxResponseBytes: CAP,
    });
    assert.equal(outcome.status, "failure");
    if (outcome.status !== "failure") return;
    assert.equal(outcome.failure.kind, "http_status");
    assert.equal(outcome.failure.body, body);
  } finally {
    await server.close();
  }
});

test("oversized non-streamed success aborts mid-receipt with a typed failure", async () => {
  // The server intends ~100x the cap; the client must bail out holding at
  // most the cap plus the single chunk that crossed it.
  const intended = CAP * 100;
  const chunkSize = 32;
  let sawClose: (() => void) | null = null;
  const responseClosed = new Promise<void>((resolve) => { sawClose = resolve; });
  const server = await startMockServer((_req, _body, res) => {
    streamBytes(res, byteChunks(intended, chunkSize));
    res.on("close", () => sawClose?.());
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
      maxResponseBytes: CAP,
    });
    assert.equal(outcome.status, "failure");
    if (outcome.status !== "failure") return;
    assert.equal(outcome.failure.kind, "response_too_large");
    assert.equal(outcome.failure.maxResponseBytes, CAP);
    assert.ok(outcome.failure.bytesReceived !== undefined);
    // The client never retained anywhere near the full body: at most the
    // cap plus the one crossing chunk was ever accumulated.
    assert.ok(outcome.failure.bytesReceived <= CAP + chunkSize);
    assert.ok(outcome.failure.bytesReceived > CAP);
    // The intentional abort tears the response down promptly; the server
    // side sees the close rather than streaming the full body.
    await Promise.race([responseClosed, new Promise<void>((r) => setTimeout(r, 1000))]);
    // Settles exactly once: no later socket error or timeout overwrote the
    // typed failure (an unhandled rejection or crash would fail the test).
    await new Promise<void>((r) => setTimeout(r, 100));
  } finally {
    await server.close();
  }
});

test("many small chunks collectively exceeding the cap abort mid-stream", async () => {
  // Deliberately not one giant chunk: N small writes cross the cap
  // cumulatively, exposing implementations that only check after concat.
  const chunkSize = 8;
  const intended = CAP * 20;
  const server = await startMockServer((_req, _body, res) => {
    streamBytes(res, byteChunks(intended, chunkSize));
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
      maxResponseBytes: CAP,
    });
    assert.equal(outcome.status, "failure");
    if (outcome.status !== "failure") return;
    assert.equal(outcome.failure.kind, "response_too_large");
    assert.ok(outcome.failure.bytesReceived !== undefined);
    assert.ok(outcome.failure.bytesReceived <= CAP + chunkSize);
    assert.ok(intended > CAP + chunkSize);
  } finally {
    await server.close();
  }
});

test("oversized SSE stream fails at the HTTP boundary, before reassembly", async () => {
  const event = 'data: {"choices":[{"delta":{"content":"aaaaaaaa"}}]}\n\n';
  const chunks: Buffer[] = [];
  for (let i = 0; i < CAP * 10; i += Buffer.byteLength(event)) chunks.push(Buffer.from(event));
  const server = await startMockServer((_req, _body, res) => {
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/event-stream");
    streamBytes(res, chunks);
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: true }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
      maxResponseBytes: CAP,
    });
    assert.equal(outcome.status, "failure");
    if (outcome.status !== "failure") return;
    // Typed response-size failure, not a network/socket misclassification
    // of the intentional abort, and the SSE reassembler never ran.
    assert.equal(outcome.failure.kind, "response_too_large");
    assert.equal(outcome.failure.maxResponseBytes, CAP);
  } finally {
    await server.close();
  }
});

test("oversized HTTP error body is not retained; typed failure wins over http_status", async () => {
  // Larger than both the cap and the diagnostic-prefix budget, so real
  // truncation (not just cap-trip) is proven.
  const oversized = "E".repeat(CAP * 100);
  const server = await startMockServer((_req, _body, res) => {
    res.statusCode = 500;
    res.end(oversized);
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
      maxResponseBytes: CAP,
    });
    assert.equal(outcome.status, "failure");
    if (outcome.status !== "failure") return;
    assert.equal(outcome.failure.kind, "response_too_large");
    assert.equal(outcome.failure.status, 500);
    assert.equal(outcome.failure.maxResponseBytes, CAP);
    assert.ok(outcome.failure.bytesReceived !== undefined && outcome.failure.bytesReceived > CAP);
    // Bounded diagnostic prefix with explicit truncation, never the body.
    assert.ok(outcome.failure.body !== undefined);
    assert.ok(outcome.failure.body.startsWith("E"));
    assert.ok(outcome.failure.body.endsWith("…[error body truncated: response exceeded the transport response-byte limit]"));
    assert.ok(outcome.failure.body.length <= OVERSIZE_ERROR_BODY_PREFIX_BYTES + 100);
    assert.ok(outcome.failure.body.length < oversized.length);  } finally {
    await server.close();
  }
});

test("a response of exactly the byte limit succeeds; one byte over fails", async () => {
  const atLimit = Buffer.alloc(CAP, 0x61).toString("latin1");
  const server = await startMockServer((_req, _body, res) => {
    res.statusCode = 200;
    res.end(Buffer.from(atLimit, "latin1"));
  });
  try {
    const result = await runHttpRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      bodyText: "{}",
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
      stream: false,
      maxResponseBytes: CAP,
    });
    assert.equal(result.body, atLimit);
  } finally {
    await server.close();
  }

  const server2 = await startMockServer((_req, _body, res) => {
    res.statusCode = 200;
    res.end(Buffer.alloc(CAP + 1, 0x61));
  });
  try {
    let caught: unknown = null;
    try {
      await runHttpRequest({
        baseUrl: server2.url,
        apiFormat: "openai",
        bodyText: "{}",
        apiKey: "",
        anthropicVersion: "2023-06-01",
        requestTimeoutSec: 5,
        connectTimeoutSec: 5,
        stream: false,
        maxResponseBytes: CAP,
      });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof TransportFailure);
    assert.equal((caught as TransportFailure).kind, "response_too_large");
    assert.equal((caught as TransportFailure).bytesReceived, CAP + 1);
  } finally {
    await server2.close();
  }
});

test("UTF-8 multibyte content is counted in bytes, including chunks split mid-character", async () => {
  // "😀αα" is 4 + 2 + 2 = 8 bytes; the first chunk deliberately splits the
  // emoji after 3 bytes so byte accounting, not string length, decides.
  const emoji = Buffer.from("😀", "utf8");
  const alpha = Buffer.from("αα", "utf8");
  const body = Buffer.concat([emoji, alpha]);
  assert.equal(body.length, 8);

  const server = await startMockServer((_req, _body, res) => {
    res.statusCode = 200;
    res.write(body.subarray(0, 3));
    res.write(body.subarray(3));
    res.end();
  });
  try {
    const result = await runHttpRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      bodyText: "{}",
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
      stream: false,
      maxResponseBytes: 8,
    });
    assert.equal(result.body, "😀αα");
  } finally {
    await server.close();
  }

  const server2 = await startMockServer((_req, _body, res) => {
    res.statusCode = 200;
    res.write(body);
    res.end();
  });
  try {
    let caught: unknown = null;
    try {
      await runHttpRequest({
        baseUrl: server2.url,
        apiFormat: "openai",
        bodyText: "{}",
        apiKey: "",
        anthropicVersion: "2023-06-01",
        requestTimeoutSec: 5,
        connectTimeoutSec: 5,
        stream: false,
        maxResponseBytes: 7,
      });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof TransportFailure);
    assert.equal((caught as TransportFailure).kind, "response_too_large");
    assert.equal((caught as TransportFailure).bytesReceived, 8);
  } finally {
    await server2.close();
  }
});

test("the default response-byte ceiling is enforced without per-call configuration", async () => {
  const server = await startMockServer((_req, _body, res) => {
    res.statusCode = 200;
    res.end(Buffer.alloc(DEFAULT_MAX_RESPONSE_BYTES + 1, 0x61));
  });
  try {
    let caught: unknown = null;
    try {
      await runHttpRequest({
        baseUrl: server.url,
        apiFormat: "openai",
        bodyText: "{}",
        apiKey: "",
        anthropicVersion: "2023-06-01",
        requestTimeoutSec: 5,
        connectTimeoutSec: 5,
        stream: false,
      });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof TransportFailure);
    assert.equal((caught as TransportFailure).kind, "response_too_large");
    assert.equal((caught as TransportFailure).maxResponseBytes, DEFAULT_MAX_RESPONSE_BYTES);
  } finally {
    await server.close();
  }
});

test("an endless response is abandoned at the cap without unbounded buffering or crashes", async () => {
  // Adversarial: the endpoint never stops writing. The transport must stop
  // receiving, settle exactly once with the typed failure, and survive the
  // server's post-abort writes (no unhandled socket errors, no
  // request_timeout overwrite) — node:test fails the test otherwise.
  let sawClose: (() => void) | null = null;
  const responseClosed = new Promise<void>((resolve) => { sawClose = resolve; });
  const server = await startMockServer((_req, _body, res) => {
    res.statusCode = 200;
    res.on("error", () => {});
    const chunk = Buffer.alloc(32, 0x61);
    const timer = setInterval(() => {
      if (res.destroyed) {
        clearInterval(timer);
        return;
      }
      res.write(chunk);
    }, 1);
    res.on("close", () => {
      clearInterval(timer);
      sawClose?.();
    });
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 30,
      connectTimeoutSec: 5,
      maxResponseBytes: CAP,
    });
    assert.equal(outcome.status, "failure");
    if (outcome.status !== "failure") return;
    assert.equal(outcome.failure.kind, "response_too_large");
    // The abort closed the connection while the server was still writing.
    await Promise.race([responseClosed, new Promise<void>((r) => setTimeout(r, 1000))]);
    // Give any post-abort socket noise time to surface; settle-once means
    // the original typed failure must stand and nothing may crash.
    await new Promise<void>((r) => setTimeout(r, 100));
    assert.equal(outcome.failure.kind, "response_too_large");
  } finally {
    await server.close();
  }
});

test("a slow but within-limit stream still succeeds (byte cap does not alter timing behavior)", async () => {
  const server = await startMockServer(sseResponse([
    'data: {"choices":[{"delta":{"content":"a"}}]}',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
    "data: [DONE]",
  ], { delayMs: 20 }));
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: true }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
      maxResponseBytes: 512,
    });
    assert.equal(outcome.status, "ok");
  } finally {
    await server.close();
  }
});

// ── retry on transient statuses ─────────────────────────────────────────────

function retryServer(statuses: number[], retryAfter?: string) {
  let requests = 0;
  return startMockServer((_req, _body, res) => {
    const status = statuses[Math.min(requests, statuses.length - 1)]!;
    requests++;
    res.statusCode = status;
    if (retryAfter !== undefined) res.setHeader("Retry-After", retryAfter);
    res.end(status < 400
      ? JSON.stringify({ id: "1", choices: [{ message: { content: "ok" }, finish_reason: "stop" }] })
      : JSON.stringify({ error: { message: "slow down" } }));
  }).then((server) => ({ server, count: () => requests }));
}

function retryInput(baseUrl: string, slept: number[]) {
  return {
    baseUrl,
    apiFormat: "openai" as const,
    payload: payload({ model: "m", stream: false }),
    apiKey: "",
    anthropicVersion: "2023-06-01",
    requestTimeoutSec: 5,
    connectTimeoutSec: 5,
    sleep: async (ms: number) => { slept.push(ms); },
  };
}

test("a budget-limited request does not time out before the fractional deadline", async (t) => {
  let onRequest!: () => void;
  const arrived = new Promise<void>((resolve) => { onRequest = resolve; });
  const server = await startMockServer(() => onRequest());
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  try {
    const deadline = Date.now() + 1750;
    let finished = false;
    const pending = runChatRequest({
      ...retryInput(server.url, []),
      attemptBudgetSec: () => (deadline - Date.now()) / 1000,
    }).then((result) => { finished = true; return result; });
    await arrived;
    t.mock.timers.tick(1000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const failedEarly = finished;
    t.mock.timers.tick(750);
    const result = await pending;
    assert.equal(failedEarly, false);
    assert.equal(result.status === "failure" && result.failure.kind, "request_timeout");
  } finally {
    t.mock.timers.reset();
    await server.close();
  }
});

test("429 with Retry-After 0 is retried once and then succeeds", async () => {
  const { server, count } = await retryServer([429, 200], "0");
  const slept: number[] = [];
  try {
    const outcome = await runChatRequest(retryInput(server.url, slept));
    assert.equal(outcome.status, "ok");
    assert.equal(count(), 2);
    assert.deepEqual(slept, [0]);
  } finally {
    await server.close();
  }
});

test("5xx without Retry-After backs off 1s then 2s", async () => {
  const { server, count } = await retryServer([503, 503, 200]);
  const slept: number[] = [];
  try {
    const outcome = await runChatRequest(retryInput(server.url, slept));
    assert.equal(outcome.status, "ok");
    assert.equal(count(), 3);
    assert.deepEqual(slept, [1000, 2000]);
  } finally {
    await server.close();
  }
});

test("a persistent 429 gives up after three attempts with the status preserved", async () => {
  const { server, count } = await retryServer([429], "0");
  const slept: number[] = [];
  try {
    const outcome = await runChatRequest(retryInput(server.url, slept));
    assert.equal(outcome.status, "failure");
    if (outcome.status !== "failure") return;
    assert.equal(outcome.failure.kind, "http_status");
    assert.equal(outcome.failure.status, 429);
    assert.equal(outcome.failure.retryAfterSec, 0);
    assert.equal(count(), 3);
  } finally {
    await server.close();
  }
});

test("#1464 review: maxRetryAttempts 1 makes a retryable 429 return after ONE wire attempt; unset keeps the three attempts", async () => {
  // #1464 review: an exploration-clamped model wait passes 1 so a
  // rate-limited round cannot multiply its wait (attempts × backoff) into
  // the verdict's reserved slice. With the cap, the first 429 is returned
  // immediately — no retry, no backoff sleep.
  const { server, count } = await retryServer([429, 200], "0");
  const slept: number[] = [];
  try {
    const outcome = await runChatRequest({ ...retryInput(server.url, slept), maxRetryAttempts: 1 });
    assert.equal(outcome.status, "failure");
    if (outcome.status !== "failure") return;
    assert.equal(outcome.failure.kind, "http_status");
    assert.equal(outcome.failure.status, 429);
    assert.equal(count(), 1, "the cap stops the same-request retry before a second wire attempt");
    assert.deepEqual(slept, [], "no backoff sleep runs under the cap");
  } finally {
    await server.close();
  }
  // Omitting the field keeps the default three-attempt budget.
  const defaultRun = await retryServer([429], "0");
  const defaultSlept: number[] = [];
  try {
    const outcome = await runChatRequest(retryInput(defaultRun.server.url, defaultSlept));
    assert.equal(outcome.status, "failure");
    assert.equal(defaultRun.count(), 3, "unset maxRetryAttempts keeps the default retry budget");
  } finally {
    await defaultRun.server.close();
  }
});

// #1464 review (AI blocker): the same-request retry cap only bounds the
// 429/5xx branch — the #824/#1047 clamp/strip repair recursions each fired a
// fresh full-timeout request, so an exploration-clamped wait could spend the
// verdict's reserved slice on a slow 400 repair hop. The `attemptBudgetSec`
// hook makes the caller's deadline a boundary of the WHOLE transport retry
// tree: every attempt's timeout is capped at the remaining budget and no
// follow-up attempt fires once it is spent.

test("#1464 review: the clamp repair hop is refused once the attempt budget is spent", async () => {
  const { server, requests } = await cappedServer(8192, (requested) =>
    `max_tokens: ${requested} > 8192, which is the maximum allowed number of output tokens for <model>`);
  const slept: number[] = [];
  const stderr = captureStderr();
  let hookReads = 0;
  try {
    const outcome = await runChatRequest({
      ...retryInput(server.url, slept),
      payload: payload({ model: "m", stream: false, max_tokens: 16384, messages: [] }),
      attemptBudgetSec: () => ++hookReads <= 1 ? 30 : 0,
    });
    assert.equal(outcome.status, "failure");
    if (outcome.status !== "failure") return;
    assert.equal(outcome.failure.kind, "http_status");
    assert.equal(outcome.failure.status, 400, "the original 400 is returned unchanged, not a repair outcome");
    assert.equal(requests.length, 1, "no clamp repair request fires past the boundary");
    assert.deepEqual(stderr.lines.filter((line) => line.includes("clamped")), [], "no clamp repair is even announced");
  } finally {
    stderr.restore();
    await server.close();
  }
});

test("#1464 review: the clamp repair hop's timeout is capped at the remaining budget", async () => {
  // Request 1 answers 400 immediately; the clamp repair (request 2) never
  // responds. With the hook reporting 2s left, the repair must time out in
  // ~2s instead of riding the full 30s request timeout past the boundary.
  let requests = 0;
  const server = await startMockServer((_req, body, res) => {
    requests++;
    if (requests === 1) {
      const sent = JSON.parse(body) as Record<string, unknown>;
      res.statusCode = 400;
      res.end(JSON.stringify({ error: { message: `max_tokens: ${sent.max_tokens} > 8192, which is the maximum allowed number of output tokens for <model>` } }));
      return;
    }
    // Never respond: only the capped timeout can end this attempt.
  });
  const slept: number[] = [];
  let hookReads = 0;
  const started = Date.now();
  try {
    const outcome = await runChatRequest({
      ...retryInput(server.url, slept),
      requestTimeoutSec: 30,
      connectTimeoutSec: 5,
      payload: payload({ model: "m", stream: false, max_tokens: 16384, messages: [] }),
      attemptBudgetSec: () => ++hookReads <= 1 ? 30 : 2,
    });
    assert.equal(outcome.status, "failure");
    const elapsedSec = (Date.now() - started) / 1000;
    assert.ok(elapsedSec < 10, `the repair hop timed out at the budgeted ~2s, not the 30s request timeout (took ${elapsedSec.toFixed(1)}s)`);
    assert.equal(requests, 2, "the repair hop fired once, bounded by the hook");
  } finally {
    await server.close();
  }
});

test("#1464 review: the strip repair hop is refused once the attempt budget is spent", async () => {
  let requests = 0;
  const server = await startMockServer((_req, _body, res) => {
    requests++;
    res.statusCode = 400;
    res.end(JSON.stringify({ error: { message: "response_format is not supported by this model" } }));
  });
  const slept: number[] = [];
  let hookReads = 0;
  try {
    const outcome = await runChatRequest({
      ...retryInput(server.url, slept),
      payload: payload({ model: "m", stream: false, max_tokens: 900, response_format: { type: "json_object" }, messages: [] }),
      attemptBudgetSec: () => ++hookReads <= 1 ? 30 : 0,
    });
    assert.equal(outcome.status, "failure");
    if (outcome.status !== "failure") return;
    assert.equal(outcome.failure.status, 400, "the original 400 is returned unchanged");
    assert.equal(requests, 1, "no strip repair request fires past the boundary");
  } finally {
    await server.close();
  }
});

test("#1464 review: a 429 retry is refused once the attempt budget is spent", async () => {
  const { server, count } = await retryServer([429, 200], "0");
  const slept: number[] = [];
  let hookReads = 0;
  try {
    const outcome = await runChatRequest({
      ...retryInput(server.url, slept),
      attemptBudgetSec: () => ++hookReads <= 1 ? 30 : 0,
    });
    assert.equal(outcome.status, "failure");
    if (outcome.status !== "failure") return;
    assert.equal(outcome.failure.status, 429);
    assert.equal(count(), 1, "no same-request retry fires past the boundary");
    assert.deepEqual(slept, [], "no backoff sleep runs past the boundary");
  } finally {
    await server.close();
  }
});

test("#1464 review: with the budget hook set, the 429 backoff sleep is capped at the remaining budget", async () => {
  // Retry-After 600 would ride the 30s maximum unhooked; the hook reports 5s
  // of remaining budget, so the sleep is capped at 4s (remaining − 1s) and
  // the follow-up attempt cannot cross the boundary.
  const { server, count } = await retryServer([429, 200], "600");
  const slept: number[] = [];
  let hookReads = 0;
  try {
    const outcome = await runChatRequest({
      ...retryInput(server.url, slept),
      maxRetryAttempts: 3,
      attemptBudgetSec: () => ++hookReads <= 1 ? 30 : 5,
    });
    assert.equal(outcome.status, "ok");
    assert.equal(count(), 2);
    assert.deepEqual(slept, [4000], "the backoff sleep is capped at the remaining budget minus the 1s floor");
  } finally {
    await server.close();
  }
});

test("#1464 review: a successful clamp repair still works with the budget hook present", async () => {
  // Regression pin: the hook caps and gates follow-ups without breaking the
  // ordinary clamp path when budget remains.
  const { server, requests } = await cappedServer(8192, (requested) =>
    `max_tokens: ${requested} > 8192, which is the maximum allowed number of output tokens for <model>`);
  const slept: number[] = [];
  const stderr = captureStderr();
  try {
    const outcome = await runChatRequest({
      ...retryInput(server.url, slept),
      payload: payload({ model: "m", stream: false, max_tokens: 16384, messages: [] }),
      attemptBudgetSec: () => 30,
    });
    assert.equal(outcome.status, "ok");
    assert.deepEqual(requests.map((call) => call.requested), [16384, 8192]);
  } finally {
    stderr.restore();
    await server.close();
  }
});

test("client errors are never retried", async () => {
  const { server, count } = await retryServer([400]);
  const slept: number[] = [];
  try {
    const outcome = await runChatRequest(retryInput(server.url, slept));
    assert.equal(outcome.status, "failure");
    assert.equal(count(), 1);
    assert.deepEqual(slept, []);
  } finally {
    await server.close();
  }
});

test("Retry-After is capped at the maximum delay; HTTP-date forms are ignored", async () => {
  const { server } = await retryServer([429, 200], "600");
  const slept: number[] = [];
  try {
    const outcome = await runChatRequest(retryInput(server.url, slept));
    assert.equal(outcome.status, "ok");
    assert.deepEqual(slept, [30000]);
  } finally {
    await server.close();
  }
  const dated = await retryServer([429, 200], "Wed, 21 Oct 2026 07:28:00 GMT");
  const slept2: number[] = [];
  try {
    await runChatRequest(retryInput(dated.server.url, slept2));
    assert.deepEqual(slept2, [1000]);
  } finally {
    await dated.server.close();
  }
});

// ── per-wire-call reports for per-attempt attribute telemetry (#1200) ────────
// The request loop can make SEVERAL actual wire attempts inside one
// `runChatRequest` call (retryable 429/5xx statuses, the #824 clamp, the
// #1047 strip); `onWireCall` turns each into one bounded report so the
// specialist attempt telemetry can account them exactly once.

interface SeenWireCall {
  discarded: boolean;
  elapsedSec: number;
  maxTokens: number | null;
}

/** An input with a token budget, an injectable sleep capture, and a report
 * collector for `onWireCall`. */
function reportInput(baseUrl: string, slept: number[], seen: SeenWireCall[], maxTokens = 256) {
  return {
    ...retryInput(baseUrl, slept),
    payload: payload({ model: "m", stream: false, max_tokens: maxTokens, messages: [] }),
    onWireCall: (report: SeenWireCall): void => { seen.push(report); },
  };
}

test("#1200: one successful wire call reports exactly once, not discarded", async () => {
  const { server, count } = await retryServer([200]);
  const slept: number[] = [];
  const seen: SeenWireCall[] = [];
  try {
    const outcome = await runChatRequest(reportInput(server.url, slept, seen));
    assert.equal(outcome.status, "ok");
    assert.equal(count(), 1);
    assert.deepEqual(seen.map((call) => call.discarded), [false]);
    assert.deepEqual(seen.map((call) => call.maxTokens), [256], "the budget this call actually sent");
    assert.ok(seen[0]!.elapsedSec >= 0, "each report carries the call's own elapsed time");
  } finally {
    await server.close();
  }
});

test("#1200: a retryable 429 discard and its follow-up are two reports on one call", async () => {
  const { server, count } = await retryServer([429, 200], "0");
  const slept: number[] = [];
  const seen: SeenWireCall[] = [];
  try {
    const outcome = await runChatRequest(reportInput(server.url, slept, seen));
    assert.equal(outcome.status, "ok");
    assert.equal(count(), 2);
    assert.deepEqual(seen.map((call) => call.discarded), [true, false]);
    assert.deepEqual(seen.map((call) => call.maxTokens), [256, 256], "both wire calls sent the same budget");
    assert.deepEqual(slept, [0], "the backoff stays inside the one reported wire call's lifetime");
  } finally {
    await server.close();
  }
});

test("#1200: each side of a clamp retry reports the budget its wire call actually sent", async () => {
  const { server, requests } = await cappedServer(8192, (requested) =>
    `max_tokens: ${requested} > 8192, which is the maximum allowed number of output tokens for <model>`);
  const slept: number[] = [];
  const seen: SeenWireCall[] = [];
  const stderr = captureStderr();
  try {
    const outcome = await runChatRequest(reportInput(server.url, slept, seen, 16384));
    assert.equal(outcome.status, "ok");
    assert.equal(requests.length, 2);
    assert.deepEqual(seen.map((call) => call.discarded), [true, false]);
    assert.deepEqual(seen.map((call) => call.maxTokens), [16384, 8192], "the clamp lowered the follow-up call's budget");
    assert.deepEqual(stderr.lines.filter((line) => line.includes("clamped")),
      ["clamped max_tokens 16384 -> 8192 (provider limit)\n"]);
  } finally {
    stderr.restore();
    await server.close();
  }
});

test("#1200: a single non-retryable failure reports once as not discarded", async () => {
  const server = await startMockServer((_req, _reqBody, res) => {
    res.statusCode = 400;
    res.end(JSON.stringify({ error: { message: "unrelated 400" } }));
  });
  const slept: number[] = [];
  const seen: SeenWireCall[] = [];
  try {
    const outcome = await runChatRequest(reportInput(server.url, slept, seen));
    assert.equal(outcome.status, "failure");
    assert.deepEqual(seen.map((call) => call.discarded), [false], "a returned failure is a real wire attempt that caused no follow-up");
    assert.deepEqual(seen.map((call) => call.maxTokens), [256]);
    assert.deepEqual(slept, []);
  } finally {
    await server.close();
  }
});

test("#1200: a strip-retry discard reports the pre-strip call and carries the token field through", async () => {
  let requests = 0;
  const server = await startMockServer((_req, _body, res) => {
    requests++;
    if (requests === 1) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: { message: "response_format is not supported by this model" } }));
      return;
    }
    res.end(JSON.stringify({ id: "1", choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }));
  });
  const slept: number[] = [];
  const seen: SeenWireCall[] = [];
  try {
    const outcome = await runChatRequest({
      ...reportInput(server.url, slept, seen, 900),
      payload: payload({ model: "m", stream: false, max_tokens: 900, response_format: { type: "json_object" } }),
    });
    assert.equal(outcome.status, "ok", "the strip retry succeeded");
    assert.deepEqual(seen.map((call) => call.discarded), [true, false], "the pre-strip call was discarded for the one retry");
    assert.deepEqual(seen.map((call) => call.maxTokens), [900, 900], "the strip leaves the token field untouched on both calls");
  } finally {
    await server.close();
  }
});

test("#1200: an exhausted 429 loop reports every discarded attempt and its final call", async () => {
  const { server, count } = await retryServer([429], "0");
  const slept: number[] = [];
  const seen: SeenWireCall[] = [];
  try {
    const outcome = await runChatRequest(reportInput(server.url, slept, seen));
    assert.equal(outcome.status, "failure");
    assert.equal(count(), HTTP_RETRY_ATTEMPTS);
    assert.deepEqual(seen.map((call) => call.discarded), [true, true, false], "each retried call is discarded; the final call returns");
    assert.deepEqual(seen.map((call) => call.maxTokens), [256, 256, 256]);
  } finally {
    await server.close();
  }
});

// ── max_tokens clamp-and-retry on HTTP 400 (#824) ───────────────────────────
// Some providers reject a max_tokens above the model's output cap with a 400
// instead of truncating. The transport parses only an explicitly stated cap
// and retries the same request once at that cap.

/** Swallows and records stderr while a clamp log line is expected. */
function captureStderr(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const original = process.stderr.write;
  process.stderr.write = ((chunk: unknown): boolean => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  return { lines, restore: (): void => { process.stderr.write = original; } };
}

const okCompletion = JSON.stringify({ id: "1", choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });

test("parseStatedTokenCap: the fixtured error shapes and the no-retry shapes", () => {
  const anthropicText = "max_tokens: 16384 > 8192, which is the maximum allowed number of output tokens for <model>";
  const openaiText = "max_tokens is too large: 16384. This model supports at most 4096 completion tokens, whereas you provided 16384.";
  const contextText = "This model's maximum context length is 8192 tokens and your request has 6000 input tokens.";

  assert.deepEqual(parseStatedTokenCap(anthropicText), { cap: 8192, reason: "provider limit" });
  assert.deepEqual(parseStatedTokenCap(JSON.stringify({ error: { message: anthropicText } })), { cap: 8192, reason: "provider limit" });
  assert.deepEqual(parseStatedTokenCap(openaiText), { cap: 4096, reason: "provider limit" });
  assert.deepEqual(parseStatedTokenCap(JSON.stringify({ error: { message: openaiText, type: "invalid_request_error" } })), { cap: 4096, reason: "provider limit" });
  assert.deepEqual(parseStatedTokenCap("max_completion_tokens: 16384 > 8192, which is the maximum allowed number of output tokens"), { cap: 8192, reason: "provider limit" });
  assert.deepEqual(parseStatedTokenCap(contextText), { cap: 2192, reason: "context window" });
  // Context-length without both numbers, or with no room left, never clamps.
  assert.equal(parseStatedTokenCap("This model's maximum context length is 8192 tokens."), null);
  assert.equal(parseStatedTokenCap("the maximum context length is 4096 tokens and your request has 4096 input tokens"), null);
  // An unrelated "supports at most <N>" figure (tools, not tokens) in the
  // same sentence is never taken as the output cap.
  assert.equal(parseStatedTokenCap("max_tokens is too large: 16384. This model supports at most 128 tools and 4096 completion tokens."), null);
  // Unparseable / unrelated / absent bodies never clamp.
  assert.equal(parseStatedTokenCap("invalid_request_error"), null);
  assert.equal(parseStatedTokenCap('{"error":{"message":"invalid api key"}}'), null);
  assert.equal(parseStatedTokenCap('{"error":{"code":"context_too_large"}}'), null);
  assert.equal(parseStatedTokenCap(""), null);
  assert.equal(parseStatedTokenCap(undefined), null);
});

/** A mock endpoint that refuses every request whose token field exceeds the
 * cap with a JSON 400 carrying `message(requested)`, and serves a minimal
 * completion otherwise. Records each request's token field and value. */
async function cappedServer(
  cap: number,
  message: (requested: number) => string,
): Promise<{ server: Awaited<ReturnType<typeof startMockServer>>; requests: Array<{ requested: number | undefined; field: string }> }> {
  const requests: Array<{ requested: number | undefined; field: string }> = [];
  const server = await startMockServer((_req, body, res) => {
    const sent = JSON.parse(body) as Record<string, unknown>;
    const field = sent.max_completion_tokens !== undefined ? "max_completion_tokens" : "max_tokens";
    const requested = sent[field] as number | undefined;
    requests.push({ requested, field });
    if (requested !== undefined && requested > cap) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: { message: message(requested) } }));
      return;
    }
    res.end(okCompletion);
  });
  return { server, requests };
}

test("a 400 stating an output cap retries once with the token field at the cap", async () => {
  const { server, requests } = await cappedServer(8192, (requested) =>
    `max_tokens: ${requested} > 8192, which is the maximum allowed number of output tokens for <model>`);
  const stderr = captureStderr();
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false, max_tokens: 16384 }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "ok");
    if (outcome.status === "ok") assert.equal(outcome.response.content, "ok");
    assert.equal(requests.length, 2);
    assert.equal(requests[0]!.requested, 16384);
    assert.equal(requests[1]!.requested, 8192);
    // One log line, numbers and reason only — no body contents.
    assert.deepEqual(stderr.lines.filter((line) => line.includes("clamped")),
      ["clamped max_tokens 16384 -> 8192 (provider limit)\n"]);
  } finally {
    stderr.restore();
    await server.close();
  }
});

test("the OpenAI too-large shape clamps max_completion_tokens without introducing max_tokens", async () => {
  const { server, requests } = await cappedServer(4096, (requested) =>
    `max_completion_tokens is too large: ${requested}. This model supports at most 4096 completion tokens, whereas you provided ${requested}.`);
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false, max_completion_tokens: 16384 }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "ok");
    assert.equal(requests.length, 2);
    assert.equal(requests[1]!.requested, 4096);
    assert.equal(requests[1]!.field, "max_completion_tokens");
    const secondBody = JSON.parse(server.requests[1]!.body) as Record<string, unknown>;
    assert.equal(secondBody.max_completion_tokens, 4096);
    assert.equal(secondBody.max_tokens, undefined);
  } finally {
    await server.close();
  }
});

test("a context-length 400 clamps to window minus input when both are stated", async () => {
  const server = await startMockServer((_req, body, res) => {
    const sent = JSON.parse(body) as { max_tokens?: number };
    if ((sent.max_tokens ?? 0) > 8192) {
      res.statusCode = 400;
      res.end("the maximum context length is 8192 tokens and your request has 6000 input tokens");
      return;
    }
    res.end(okCompletion);
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false, max_tokens: 16384 }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "ok");
    assert.equal((JSON.parse(server.requests[1]!.body) as { max_tokens: number }).max_tokens, 2192);
  } finally {
    await server.close();
  }
});

test("a stated cap at or above the sent value does not retry", async () => {
  // The body claims a cap larger than what was actually sent: not the error
  // we are looking for, so the original failure stands untouched.
  const server = await startMockServer((_req, _body, res) => {
    res.statusCode = 400;
    res.end("max_tokens: 4096 > 16384, which is the maximum allowed number of output tokens for <model>");
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false, max_tokens: 4096 }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "failure");
    assert.equal(server.requests.length, 1);
  } finally {
    await server.close();
  }
});

test("an unrelated 'supports at most <N>' figure before the completion-token cap is never the output cap", async () => {
  // Adversarial: the body does state a real completion-token cap (4096), but
  // an unrelated 128 sits between "supports at most" and the unit. Parsing
  // is conservative: no unambiguous cap, no retry.
  let requests = 0;
  const server = await startMockServer((_req, _body, res) => {
    requests += 1;
    res.statusCode = 400;
    res.end("max_tokens is too large: 16384. This model supports at most 128 tools and 4096 completion tokens.");
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false, max_tokens: 16384 }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "failure");
    if (outcome.status === "failure") assert.equal(outcome.failure.status, 400);
    assert.equal(requests, 1);
  } finally {
    await server.close();
  }
});

test("an unparseable or unrelated 400 is returned unchanged, with no retry", async () => {
  for (const body of ["invalid_request_error", '{"error":{"message":"invalid api key"}}', '{"error":{"code":"bad"}}']) {
    const server = await startMockServer((_req, _body, res) => {
      res.statusCode = 400;
      res.end(body);
    });
    try {
      const outcome = await runChatRequest({
        baseUrl: server.url,
        apiFormat: "openai",
        payload: payload({ model: "m", stream: false, max_tokens: 16384 }),
        apiKey: "",
        anthropicVersion: "2023-06-01",
        requestTimeoutSec: 5,
        connectTimeoutSec: 5,
      });
      assert.equal(outcome.status, "failure");
      if (outcome.status === "failure") assert.equal(outcome.failure.body, body);
      assert.equal(server.requests.length, 1);
    } finally {
      await server.close();
    }
  }
});

test("a clamped request that still fails returns the second failure, never a third attempt", async () => {
  let requests = 0;
  const server = await startMockServer((_req, _body, res) => {
    requests += 1;
    res.statusCode = 400;
    res.end("max_tokens: 16384 > 8192, which is the maximum allowed number of output tokens for <model>");
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false, max_tokens: 16384 }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "failure");
    if (outcome.status === "failure") {
      assert.equal(outcome.failure.kind, "http_status");
      assert.equal(outcome.failure.status, 400);
      assert.match(outcome.failure.body ?? "", /8192/);
    }
    assert.equal(requests, 2);
  } finally {
    await server.close();
  }
});

test("the clamp sits before the 429/5xx decision and does not consume its attempts", async () => {
  // First request: clampable 400. The clamped retry then hits a 429 (with
  // Retry-After 0) and finally succeeds — so the clamped request re-enters
  // the ordinary retry loop with its backoff intact.
  let requests = 0;
  const server = await startMockServer((_req, body, res) => {
    requests += 1;
    const sent = JSON.parse(body) as { max_tokens?: number };
    if ((sent.max_tokens ?? 0) > 8192) {
      res.statusCode = 400;
      res.end("max_tokens: 16384 > 8192, which is the maximum allowed number of output tokens for <model>");
      return;
    }
    if (requests === 2) {
      res.statusCode = 429;
      res.setHeader("Retry-After", "0");
      res.end('{"error":{"message":"slow down"}}');
      return;
    }
    res.end(okCompletion);
  });
  const slept: number[] = [];
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false, max_tokens: 16384 }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
      sleep: async (ms: number) => { slept.push(ms); },
    });
    assert.equal(outcome.status, "ok");
    assert.equal(requests, 3);
    assert.deepEqual(slept, [0]);
    assert.equal((JSON.parse(server.requests[2]!.body) as { max_tokens: number }).max_tokens, 8192);
  } finally {
    await server.close();
  }
});

/** True when redactText's pattern heuristics alone would NOT catch `secret`
 * in `body` — i.e. the gap `maskKnownSecrets` exists to close. */
function redactTextLeaksTheSecret(body: string, secret: string): boolean {
  return redactText(body).includes(secret);
}

test("maskKnownSecrets: exact, URL-encoded, and base64 forms of a known secret are all masked", () => {
  const secret = "sk-primary-key-value";
  assert.equal(maskKnownSecrets(`credential ${secret} rejected`, [secret]), `credential ${KNOWN_SECRET_REDACTED} rejected`);
  assert.equal(
    maskKnownSecrets(`token=${encodeURIComponent(secret)}`, [secret]),
    `token=${KNOWN_SECRET_REDACTED}`,
  );
  assert.equal(
    maskKnownSecrets(`b64:${Buffer.from(secret, "utf8").toString("base64")}`, [secret]),
    `b64:${KNOWN_SECRET_REDACTED}`,
  );
  // Multiple secrets, only the relevant one present; empty/undefined entries are skipped safely.
  assert.equal(maskKnownSecrets(`x=${secret}`, ["", undefined, secret]), `x=${KNOWN_SECRET_REDACTED}`);
  // No known secret present: text passes through unchanged.
  assert.equal(maskKnownSecrets("nothing sensitive here", [secret]), "nothing sensitive here");
});

test("maskKnownSecrets: a configured key of any length is masked — ai-api-key has no minimum", () => {
  // A one-character key: every literal occurrence is masked. Chosen against
  // surrounding words with no incidental match, so the exact-equality
  // assertion is unambiguous; a separate case below shows over-redaction
  // (an accepted cost) when the letter also appears elsewhere.
  assert.equal(maskKnownSecrets("credential k rejected", ["k"]), `credential ${KNOWN_SECRET_REDACTED} rejected`);
  assert.equal(maskKnownSecrets("token k rejected", ["k"]).includes("k"), false);
  // A three-character key.
  assert.equal(maskKnownSecrets("credential abc was rejected", ["abc"]), `credential ${KNOWN_SECRET_REDACTED} was rejected`);
  // Only an empty string is skipped; a merely-short one is still masked.
  assert.equal(maskKnownSecrets("abc stays abc", ["abc", ""]), `${KNOWN_SECRET_REDACTED} stays ${KNOWN_SECRET_REDACTED}`);
});

test("#882: configured keys 'E', 'R', 'A' and 'ED' — letters of the old '[REDACTED]' marker — are fully absent from the masked output", () => {
  // Before #882, a one-character key equal to a letter inside the known-secret
  // marker itself ('R', 'E', 'D', 'A', 'C', 'T') could never be fully masked:
  // every replacement reintroduced the character via the marker text. The
  // marker is now non-alphanumeric, so this no longer collides.
  for (const key of ["E", "R", "A", "ED"]) {
    const masked = maskKnownSecrets(`credential ${key} rejected`, [key]);
    assert.ok(!masked.includes(key), `key ${JSON.stringify(key)} survived in: ${masked}`);
    assert.ok(masked.includes(KNOWN_SECRET_REDACTED), `expected the marker in: ${masked}`);
  }
});

test("#882: a configured key equal to a character IN the new marker itself is a documented, non-looping edge case", () => {
  // Document the choice for the one edge #882 leaves open: a configured
  // secret exactly equal to one of the marker's own literal characters
  // ('⟦', '•', '⟧') is pathological — masking it necessarily reintroduces
  // that character as part of the freshly-inserted marker, the same way a
  // one-character key equal to a letter of the OLD '[REDACTED]' marker did.
  // The fix doesn't special-case this (an extremely unlikely configured
  // secret), it only removes the collision for any ALPHANUMERIC secret.
  // What matters is that a single `maskKnownSecrets` call always finishes in
  // one bounded pass over the input — it never loops trying to re-mask its
  // own output — so repeated calls (as `maskDiagnostic`'s documented second
  // whole-string pass does) nest the marker by exactly one level per call,
  // rather than growing without bound.
  const once = maskKnownSecrets("credential • rejected", ["•"]);
  assert.equal(once, `credential ${KNOWN_SECRET_REDACTED} rejected`);
  const twice = maskKnownSecrets(once, ["•"]);
  assert.equal(twice, "credential ⟦⟦•⟧⟧ rejected", "a second pass nests by exactly one level — bounded, not unbounded");
  // A third pass nests by exactly one more level (linear growth per call),
  // never an unbounded/infinite loop within a single call.
  assert.equal(maskKnownSecrets(twice, ["•"]), "credential ⟦⟦⟦•⟧⟧⟧ rejected");
});

test("describeTransportFailure: a known secret echoed bare in the body is masked even though it matches no redactText pattern", () => {
  const secret = "specialist-secret-key-value";
  const failure = new TransportFailure("http_status", "model endpoint returned HTTP 404", {
    status: 404,
    body: `{"error":{"message":"no route for this model; credential ${secret} was rejected"}}`,
  });
  const detail = describeTransportFailure(failure, { secrets: [secret] });
  assert.match(detail, /HTTP 404/);
  assert.match(detail, /check ai-api-format for this model \(openai vs anthropic\)/);
  assert.ok(!detail.includes(secret), `expected the known secret to be masked, got: ${detail}`);
  assert.ok(detail.includes(KNOWN_SECRET_REDACTED), `expected the known-secret marker in: ${detail}`);

  // Without the plain-prose framing that redactText's heuristics look for
  // (no "key="/"Bearer "/etc.), the SAME body leaks the secret if only
  // redactText's heuristics run — this is exactly the gap `secrets` closes.
  assert.ok(redactTextLeaksTheSecret(failure.body!, secret), "test sanity: redactText alone must not already catch this shape");

  // The legacy (failure, maxBodyChars) call shape still works.
  const legacy = describeTransportFailure(failure, 300);
  assert.match(legacy, /HTTP 404/);
  assert.ok(legacy.includes(secret), "the legacy call shape has no secrets to mask (regression guard on the old signature)");
});

test("describeTransportFailure: secrets are masked before truncation, so a secret split at the boundary is never partially exposed", () => {
  const secret = "a-secret-that-is-quite-long-1234567890";
  const failure = new TransportFailure("http_status", "model endpoint returned HTTP 500", {
    status: 500,
    body: `padding-${"x".repeat(280)}-${secret}`,
  });
  const detail = describeTransportFailure(failure, { maxBodyChars: 300, secrets: [secret] });
  assert.ok(!detail.includes(secret));
  // The masked marker survives even though the raw secret would have
  // straddled the 300-char truncation boundary.
  assert.ok(detail.includes(KNOWN_SECRET_REDACTED), `expected the known-secret marker in: ${detail}`);
});

test("describeTransportFailure: a secret in a status-less failure's bare message is also masked", () => {
  const secret = "fallback-tier-secret";
  const failure = new TransportFailure("network", `model request failed: proxy rejected ${secret}`);
  const detail = describeTransportFailure(failure, { secrets: [secret] });
  assert.ok(!detail.includes(secret));
});

// ── #1047: the single structured-output strip on a capability-mismatch 400 ──

test("#1047: a 400 naming response_format is retried once without it (openai)", async () => {
  const bodies: Record<string, unknown>[] = [];
  let requests = 0;
  const server = await startMockServer((_req, body, res) => {
    requests++;
    bodies.push(JSON.parse(body) as Record<string, unknown>);
    if (requests === 1) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: { message: "response_format is not supported by this model" } }));
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }));
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false, response_format: { type: "json_object" } }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "ok");
    assert.equal(requests, 2);
    assert.ok(bodies[0]!.response_format, "the first attempt carried the parameter");
    assert.equal("response_format" in bodies[1]!, false, "the retry stripped it");
    // #1047 (review): the successful outcome is TAGGED with the surface the
    // effective request dropped, so callers report the stripped state.
    assert.equal(outcome.status === "ok" && outcome.strippedStructuredOutput, "response_format");
  } finally {
    await server.close();
  }
});

test("#1047: a 400 naming output_config.format strips only the format key, keeping sibling keys (anthropic)", async () => {
  const bodies: Record<string, unknown>[] = [];
  let requests = 0;
  const server = await startMockServer((_req, body, res) => {
    requests++;
    bodies.push(JSON.parse(body) as Record<string, unknown>);
    if (requests === 1) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: { message: "output_config.format is not supported here" } }));
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "anthropic",
      payload: payload({
        model: "m", max_tokens: 64, stream: false, system: "s",
        messages: [{ role: "user", content: "u" }],
        output_config: { format: { type: "json_schema", schema: { type: "object" } }, effort: "medium" },
      }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "ok");
    assert.equal(requests, 2);
    assert.ok((bodies[0]!.output_config as Record<string, unknown>).format);
    // The operator's asserted effort survives; only the unsupported format goes.
    assert.deepEqual(bodies[1]!.output_config, { effort: "medium" });
    assert.equal(outcome.status === "ok" && outcome.strippedStructuredOutput, "output_config.format");
  } finally {
    await server.close();
  }
});

test("#1047: a plain success carries no strip metadata", async () => {
  const server = await startMockServer((_req, _body, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: {} }));
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false, response_format: { type: "json_object" } }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "ok");
    assert.equal(outcome.status === "ok" && outcome.strippedStructuredOutput, undefined);
  } finally {
    await server.close();
  }
});

test("#1047: the strip is strictly evidence-gated and once-per-request", async () => {
  // A 400 that does NOT name the parameter never triggers a strip.
  let requests = 0;
  const unrelated = await startMockServer((_req, _body, res) => {
    requests++;
    res.statusCode = 400;
    res.end(JSON.stringify({ error: { message: "max_tokens: 64 > 8, which is the maximum allowed number of output tokens" } }));
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: unrelated.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false, max_tokens: 64, response_format: { type: "json_object" } }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "failure");
    // The token clamp handled it, not the strip — but either way the request
    // never re-ran with a silently stripped parameter on an unrelated 400.
    assert.equal(requests, 2);
    assert.equal(requests === 2 && outcome.status, "failure");
  } finally {
    await unrelated.close();
  }

  // A payload carrying no structured-output parameter never strips anything.
  let plainRequests = 0;
  const plain = await startMockServer((_req, _body, res) => {
    plainRequests++;
    res.statusCode = 400;
    res.end(JSON.stringify({ error: { message: "response_format is not supported by this model" } }));
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: plain.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "failure");
    assert.equal(plainRequests, 1, "nothing to strip: no retry");
  } finally {
    await plain.close();
  }
});

// ── #1655 review: the Anthropic system cache checkpoint strip on a shape rejection
// The corpus-only Anthropic request carries a prompt-cache checkpoint on its
// system prompt (#1655). A gateway that only accepts a STRING `system` answers
// with a request-shape rejection (400, or 415/422 from a validation-style
// gateway), and the review would die on bytes the pre-#1655 request never
// had. The transport degrades the request once instead — the same posture the
// #1047 structured-output strip already takes, on the same single strip budget.

test("#1655 review: a 400 naming cache_control is retried once with the plain-string system", async () => {
  const bodies: Record<string, unknown>[] = [];
  let requests = 0;
  const server = await startMockServer((_req, body, res) => {
    requests++;
    bodies.push(JSON.parse(body) as Record<string, unknown>);
    if (requests === 1) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: { message: "cache_control is not supported by this endpoint" } }));
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "anthropic",
      payload: payload({
        model: "m", max_tokens: 64, stream: false,
        system: [{ type: "text", text: "SYSTEM", cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: "u" }],
      }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "ok");
    assert.equal(requests, 2, "exactly one follow-up wire call");
    assert.deepEqual(
      bodies[0]!.system,
      [{ type: "text", text: "SYSTEM", cache_control: { type: "ephemeral" } }],
      "the first attempt carried the checkpoint",
    );
    // The retry carries the exact pre-#1655 bytes: the system prompt back as
    // the plain string.
    assert.equal(bodies[1]!.system, "SYSTEM", "the retry sent the plain string");
    // The successful outcome of the follow-up is the one returned.
    assert.equal(outcome.status === "ok" && outcome.response.content, "ok");
    // The strip dropped the CHECKPOINT, not the structured-output parameter:
    // that tag means exactly one thing and stays untouched here.
    assert.equal(outcome.status === "ok" && outcome.strippedStructuredOutput, undefined);
    // And it carries its OWN tag: the successful request went out with the
    // plain-string system, so callers must report the effective state.
    assert.equal(outcome.status === "ok" && outcome.strippedSystemCacheCheckpoint, true);
  } finally {
    await server.close();
  }
});

test("#1655 review: a 400 naming the system field's type is stripped the same way", async () => {
  const bodies: Record<string, unknown>[] = [];
  let requests = 0;
  const server = await startMockServer((_req, body, res) => {
    requests++;
    bodies.push(JSON.parse(body) as Record<string, unknown>);
    if (requests === 1) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: { message: "system must be a string" } }));
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }));
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "anthropic",
      payload: payload({
        model: "m", max_tokens: 64, stream: false,
        system: [{ type: "text", text: "SYSTEM", cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: "u" }],
      }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "ok");
    assert.equal(requests, 2);
    assert.equal(bodies[1]!.system, "SYSTEM");
  } finally {
    await server.close();
  }
});

test("#1655 review: a native-loop-like body is never stripped", async () => {
  // The native tool loop's body carries tool definitions and a moving message
  // breakpoint. It is not the request shape #1655 changed, so its behavior is
  // unchanged: the 400 fails the request, with no follow-up call.
  let requests = 0;
  const server = await startMockServer((_req, _body, res) => {
    requests++;
    res.statusCode = 400;
    res.end(JSON.stringify({ error: { message: "cache_control is not supported by this endpoint" } }));
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "anthropic",
      payload: payload({
        model: "m", max_tokens: 64, stream: false,
        system: [{ type: "text", text: "SYSTEM", cache_control: { type: "ephemeral" } }],
        tools: [{ name: "read_file", input_schema: { type: "object" } }],
        messages: [{
          role: "user",
          content: [{ type: "text", text: "u", cache_control: { type: "ephemeral" } }],
        }],
      }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "failure");
    assert.equal(requests, 1, "the native tool loop keeps its bytes: no follow-up call");
  } finally {
    await server.close();
  }
});

test("#1655 review (round 3): a 415/422 shape rejection naming the checkpoint degrades the same way", async () => {
  // The strip used to fire only on HTTP 400. A validation-style gateway
  // rejects the block-array system / cache_control with 415 Unsupported
  // Media Type or 422 Unprocessable Content instead; the review must degrade
  // to the plain-string system there too, not die on request bytes the
  // pre-#1655 request never carried.
  for (const status of [415, 422] as const) {
    const bodies: Record<string, unknown>[] = [];
    let requests = 0;
    const server = await startMockServer((_req, body, res) => {
      requests++;
      bodies.push(JSON.parse(body) as Record<string, unknown>);
      if (requests === 1) {
        res.statusCode = status;
        res.end(JSON.stringify({ error: { message: "cache_control is not supported by this endpoint" } }));
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }));
    });
    try {
      const outcome = await runChatRequest({
        baseUrl: server.url,
        apiFormat: "anthropic",
        payload: payload({
          model: "m", max_tokens: 64, stream: false,
          system: [{ type: "text", text: "SYSTEM", cache_control: { type: "ephemeral" } }],
          messages: [{ role: "user", content: "u" }],
        }),
        apiKey: "",
        anthropicVersion: "2023-06-01",
        requestTimeoutSec: 5,
        connectTimeoutSec: 5,
      });
      assert.equal(outcome.status, "ok", `HTTP ${status} degrades instead of failing the review`);
      assert.equal(requests, 2, `HTTP ${status}: exactly one follow-up wire call`);
      assert.equal(bodies[1]!.system, "SYSTEM", `HTTP ${status}: the retry sent the plain string`);
      assert.equal(
        outcome.status === "ok" && outcome.strippedSystemCacheCheckpoint,
        true,
        `HTTP ${status}: the outcome is tagged with the degradation`,
      );
    } finally {
      await server.close();
    }
  }
});

test("#1655 review (round 3): a non-shape 4xx naming the checkpoint never strips", async () => {
  // 401/403/404 are authorization/routing failures, not request-shape
  // rejections: even a body naming cache_control must not spend the strip or
  // mask the real failure with a follow-up call.
  for (const status of [401, 403, 404] as const) {
    let requests = 0;
    const server = await startMockServer((_req, _body, res) => {
      requests++;
      res.statusCode = status;
      res.end(JSON.stringify({ error: { message: "cache_control is not supported by this endpoint" } }));
    });
    try {
      const outcome = await runChatRequest({
        baseUrl: server.url,
        apiFormat: "anthropic",
        payload: payload({
          model: "m", max_tokens: 64, stream: false,
          system: [{ type: "text", text: "SYSTEM", cache_control: { type: "ephemeral" } }],
          messages: [{ role: "user", content: "u" }],
        }),
        apiKey: "",
        anthropicVersion: "2023-06-01",
        requestTimeoutSec: 5,
        connectTimeoutSec: 5,
      });
      assert.equal(outcome.status, "failure", `HTTP ${status}: the real failure stands`);
      assert.equal(requests, 1, `HTTP ${status}: not a shape rejection: no follow-up call`);
    } finally {
      await server.close();
    }
  }
});

test("#1655 review: a 400 that does not name the checkpoint surface never strips", async () => {
  // "internal system error" names no surface: a bare "system" is too weak a
  // signal, so the strip budget is not spent on it.
  let requests = 0;
  const server = await startMockServer((_req, _body, res) => {
    requests++;
    res.statusCode = 400;
    res.end(JSON.stringify({ error: { message: "internal system error" } }));
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "anthropic",
      payload: payload({
        model: "m", max_tokens: 64, stream: false,
        system: [{ type: "text", text: "SYSTEM", cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: "u" }],
      }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "failure");
    assert.equal(requests, 1, "the body named no surface: no follow-up call");
  } finally {
    await server.close();
  }
});

test("#1655 review: the checkpoint strip happens at most once per request", async () => {
  // The strip shares the #1047 budget: a follow-up that fails the same way is
  // the request's failure, never a third attempt.
  let requests = 0;
  const server = await startMockServer((_req, _body, res) => {
    requests++;
    res.statusCode = 400;
    res.end(JSON.stringify({ error: { message: "cache_control is not supported by this endpoint" } }));
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "anthropic",
      payload: payload({
        model: "m", max_tokens: 64, stream: false,
        system: [{ type: "text", text: "SYSTEM", cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: "u" }],
      }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "failure");
    assert.equal(requests, 2, "one strip retry, never a third attempt");
  } finally {
    await server.close();
  }
});

test("#1655 review: an openai-format body is never stripped", async () => {
  let requests = 0;
  const server = await startMockServer((_req, _body, res) => {
    requests++;
    res.statusCode = 400;
    res.end(JSON.stringify({ error: { message: "cache_control is not supported by this endpoint" } }));
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false, max_tokens: 64, messages: [{ role: "user", content: "u" }] }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "failure");
    assert.equal(requests, 1, "the openai wire carries no checkpoint: no follow-up call");
  } finally {
    await server.close();
  }
});

// ── #1037: ai-extra-headers on the wire ───────────────────────────────────

test("#1037: extra headers ride every request format with case-preserved names", async () => {
  const server = await startMockServer((_req, _body, res) => {
    res.statusCode = 200;
    res.end(JSON.stringify({ id: "1", choices: [{ message: { content: "hi" }, finish_reason: "stop" }] }));
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false, messages: [] }),
      apiKey: "sk-test",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
      extraHeaders: { "X-LiteLLM-Session-Id": "run-42", "x-team-id": "platform" },
    });
    assert.equal(outcome.status, "ok");
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0]!.headers["x-litellm-session-id"], "run-42");
    assert.equal(server.requests[0]!.headers["x-team-id"], "platform");
    // Case preservation is asserted on the RAW wire names, not the
    // Node-lowercased `headers` view.
    const rawNames = server.requests[0]!.rawHeaders.filter((_v, i) => i % 2 === 0);
    assert.ok(rawNames.includes("X-LiteLLM-Session-Id"), `raw names: ${rawNames.join(",")}`);
    assert.ok(rawNames.includes("x-team-id"), `raw names: ${rawNames.join(",")}`);
    // The action's own headers are untouched alongside the extras.
    assert.equal(server.requests[0]!.headers.authorization, "Bearer sk-test");
    assert.equal(server.requests[0]!.headers["content-type"], "application/json");
  } finally {
    await server.close();
  }
});

test("#1037: anthropic format carries the extras next to x-api-key and the streamed Accept header", async () => {
  const server = await startMockServer((_req, _body, res) => {
    res.statusCode = 200;
    res.end(JSON.stringify({ id: "m1", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }));
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "anthropic",
      payload: payload({ model: "m", stream: false, messages: [] }),
      apiKey: "sk-ant",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
      extraHeaders: { "anthropic-beta": "pdfs-2024-05-04" },
    });
    assert.equal(outcome.status, "ok");
    assert.equal(server.requests[0]!.headers["anthropic-beta"], "pdfs-2024-05-04");
    assert.equal(server.requests[0]!.headers["x-api-key"], "sk-ant");
    assert.equal(server.requests[0]!.headers["anthropic-version"], "2023-06-01");
    assert.equal(server.requests[0]!.headers.authorization, undefined);
  } finally {
    await server.close();
  }
});

test("#1037: unset extraHeaders leaves the outbound header set without any extras", async () => {
  const server = await startMockServer((_req, _body, res) => {
    res.statusCode = 200;
    res.end(JSON.stringify({ id: "1", choices: [{ message: { content: "hi" }, finish_reason: "stop" }] }));
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false, messages: [] }),
      apiKey: "sk-test",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "ok");
    const names = Object.keys(server.requests[0]!.headers);
    assert.ok(!names.some((name) => name.includes("session") || name.includes("team") || name.includes("beta")),
      `unexpected extra headers: ${names.join(",")}`);
    assert.equal(server.requests[0]!.headers.authorization, "Bearer sk-test");
  } finally {
    await server.close();
  }
});

test("#1037: extras survive the max_tokens clamp retry and the 429 retry on the same request", async () => {
  let served = 0;
  const server = await startMockServer((_req, body, res) => {
    served++;
    if (served === 1) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: { message: "max_tokens: 8000 > 4096, which is the maximum allowed number of output tokens" } }));
      return;
    }
    assert.equal(JSON.parse(body).max_tokens, 4096);
    res.statusCode = 200;
    res.end(JSON.stringify({ id: "1", choices: [{ message: { content: "hi" }, finish_reason: "stop" }] }));
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false, max_tokens: 8000, messages: [] }),
      apiKey: "sk-test",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
      extraHeaders: { "x-litellm-trace-id": "trace-1" },
    });
    assert.equal(outcome.status, "ok");
    assert.equal(server.requests.length, 2);
    assert.equal(server.requests[0]!.headers["x-litellm-trace-id"], "trace-1");
    assert.equal(server.requests[1]!.headers["x-litellm-trace-id"], "trace-1");
  } finally {
    await server.close();
  }
});

test("#1037: a hand-built reserved header fails closed at the wire boundary before any request", async () => {
  let served = 0;
  const server = await startMockServer((_req, _body, res) => {
    served++;
    res.statusCode = 200;
    res.end("{}");
  });
  try {
    await assert.rejects(
      () => runHttpRequest({
        baseUrl: server.url,
        apiFormat: "anthropic",
        bodyText: "{}",
        apiKey: "sk-real",
        anthropicVersion: "2023-06-01",
        requestTimeoutSec: 5,
        connectTimeoutSec: 5,
        stream: false,
        extraHeaders: { "X-API-Key": "attacker" },
      }),
      /collides with a transport header/,
    );
    assert.equal(served, 0, "no request may reach the endpoint with a colliding header");
  } finally {
    await server.close();
  }
});

test("#252 boundary: hostile extra-header pairs fail closed at the wire before ANY request", async () => {
  // The attack tokens themselves, fed directly into the outbound request —
  // the startup parser is deliberately bypassed here, so the wire fence has to
  // revalidate every rule on its own (#252: a mock that omits the attack
  // encodes the same blind spot as the code).
  let served = 0;
  const server = await startMockServer((_req, _body, res) => {
    served++;
    res.statusCode = 200;
    res.end("{}");
  });
  const hostile: [string, Record<string, string>][] = [
    ["empty name", { "": "v" }],
    ["space in name", { "X Foo": "v" }],
    ["crlf injection value", { "X-Injection": "prefix\r\nX-Evil: 1" }],
    ["nul in value", { "X-Injection": "prefix\u0000suffix" }],
    ["non-latin1 value", { "X-Emoji": "run-\u{1F600}" }],
    ["duplicate name", { "X-Team-Id": "a", "x-team-id": "b" }],
    ["over the bound", Object.fromEntries(Array.from({ length: 17 }, (_u, i) => [`X-H-${i}`, "v"]))],
  ];
  try {
    for (const [label, extraHeaders] of hostile) {
      await assert.rejects(
        () => runHttpRequest({
          baseUrl: server.url,
          apiFormat: "anthropic",
          bodyText: "{}",
          apiKey: "sk-real",
          anthropicVersion: "2023-06-01",
          requestTimeoutSec: 5,
          connectTimeoutSec: 5,
          stream: false,
          extraHeaders,
        }),
        ExtraHeadersError,
        label,
      );
    }
    assert.equal(served, 0, "no request may reach the endpoint with a hostile header pair");
  } finally {
    await server.close();
  }
});

// ── #726: engine cancellation propagates into the active request ─────────

test("#726: an in-flight abort tears the provider request down and fails cancelled", async () => {
  const controller = new AbortController();
  let tornDown!: () => void;
  const closed = new Promise<void>((resolve) => { tornDown = resolve; });
  const live: { res: { destroy(): void } | null } = { res: null };
  const server = await startMockServer((_req, _body, res) => {
    live.res = res;
    res.on("close", () => tornDown());
    // Cancellation lands while the request is in flight; the server never
    // answers, so only the client-side teardown can close this socket.
    controller.abort();
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 30,
      connectTimeoutSec: 5,
      signal: controller.signal,
    });
    assert.equal(outcome.status, "failure");
    if (outcome.status === "failure") assert.equal(outcome.failure.kind, "cancelled");
    // Hang guard: a regression that abandons the request fails here instead
    // of leaving the socket (and the suite) hanging.
    const torn = await Promise.race([closed.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000))]);
    assert.equal(torn, true, "the in-flight provider socket was physically torn down");
  } finally {
    try { live.res?.destroy(); } catch { /* already closed */ }
    await server.close();
  }
});

test("#726: an already-aborted signal never opens a socket", async () => {
  const server = await startMockServer((_req, _body, res) => { res.statusCode = 200; res.end("{}"); });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
      signal: AbortSignal.abort(),
    });
    assert.equal(outcome.status, "failure");
    if (outcome.status === "failure") assert.equal(outcome.failure.kind, "cancelled");
    assert.equal(server.requests.length, 0, "a cancelled request never reaches the endpoint");
  } finally {
    await server.close();
  }
});

test("#726: an abort during retry backoff ends the loop instead of firing again", async () => {
  const controller = new AbortController();
  let attempts = 0;
  const server = await startMockServer((_req, _body, res) => {
    attempts += 1;
    res.statusCode = 429;
    res.end("{}");
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false }),
      apiKey: "",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
      signal: controller.signal,
      sleep: async () => { controller.abort(); },
    });
    assert.equal(outcome.status, "failure");
    if (outcome.status === "failure") assert.equal(outcome.failure.kind, "cancelled");
    assert.equal(attempts, 1, "the aborted backoff never schedules another attempt");
  } finally {
    await server.close();
  }
});

// ---------------------------------------------------------------------------
// In-band provider errors: a 2xx whose BODY declares a provider error becomes
// a typed transport failure at the seam — no consumer ever receives a
// "successful" response carrying a raw error body.
// ---------------------------------------------------------------------------

test("a 200 body carrying an error envelope surfaces as a typed in-band failure, without spending a retry", async () => {
  const server = await startMockServer((_req, _body, res) => {
    res.statusCode = 200;
    res.end(JSON.stringify({ error: { message: "The model is overloaded, please try again later.", type: "server_error" } }));
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false, messages: [] }),
      apiKey: "sk-test",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "failure");
    if (outcome.status !== "failure") return;
    assert.equal(outcome.failure.kind, "provider_in_band_error");
    // The wire succeeded — no HTTP status is claimed.
    assert.equal(outcome.failure.status, undefined);
    // The provider's error text rides the failure for the terminal classifier.
    assert.ok(outcome.failure.body?.includes("overloaded"));
    // The 429/5xx loop must NOT retry it: the wire answered.
    assert.equal(server.requests.length, 1);
  } finally {
    await server.close();
  }
});

test("a streamed 200 carrying an SSE error event surfaces as the same typed in-band failure", async () => {
  const server = await startMockServer(sseResponse([
    'data: {"error":{"message":"The model is overloaded, please try again later.","type":"server_error"}}',
  ]));
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: true, messages: [] }),
      apiKey: "sk-test",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "failure");
    if (outcome.status !== "failure") return;
    assert.equal(outcome.failure.kind, "provider_in_band_error");
    // The captured error value rides a synthesized envelope the classifier's
    // own grammar reads.
    assert.ok(outcome.failure.body?.includes("overloaded"));
    assert.equal(server.requests.length, 1);
  } finally {
    await server.close();
  }
});

test("in-band terminal evidence classifies exactly like the same body on an HTTP error", async () => {
  const server = await startMockServer((_req, _body, res) => {
    res.statusCode = 200;
    res.end(JSON.stringify({ error: { message: "You exceeded your current quota, please check your plan and billing details.", type: "insufficient_quota" } }));
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false, messages: [] }),
      apiKey: "sk-test",
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "failure");
    if (outcome.status !== "failure") return;
    const terminal = classifyTerminalProviderFailure(outcome.failure);
    assert.ok(terminal !== null, "an in-band quota error must classify terminal");
    assert.equal(terminal.reason, "quota_exhausted");
    assert.equal(terminal.signature, "openai_insufficient_quota");
    // #1080 parity: the terminal decision returns on the FIRST attempt —
    // same-request retries bypassed, exactly as for the HTTP error body.
    assert.equal(server.requests.length, 1);
  } finally {
    await server.close();
  }
});

test("the in-band failure description masks the configured key the error body echoes back", async () => {
  const apiKey = "sk-live-echoed-000111222333";
  const server = await startMockServer((_req, _body, res) => {
    res.statusCode = 200;
    res.end(JSON.stringify({ error: { message: `invalid api key provided: ${apiKey}`, type: "invalid_request_error" } }));
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: server.url,
      apiFormat: "openai",
      payload: payload({ model: "m", stream: false, messages: [] }),
      apiKey,
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "failure");
    if (outcome.status !== "failure") return;
    const failure = outcome.failure;
    // The static message never carries provider text.
    assert.ok(!failure.message.includes(apiKey));
    // The raw body still holds the provider text for the classifier...
    assert.ok(failure.body?.includes("invalid api key"));
    // ...but every described form masks the configured key, through the SAME
    // redaction pipeline as the status-bearing descriptions.
    const described = describeTransportFailure(failure, { secrets: [apiKey] });
    assert.ok(described.startsWith("in-band provider error"));
    assert.ok(!described.includes(apiKey));
    const thrown = describedTransportFailure(failure, { secrets: [apiKey] });
    assert.equal(thrown.kind, "provider_in_band_error");
    assert.ok(!thrown.message.includes(apiKey));
    assert.equal(thrown.body, undefined);
  } finally {
    await server.close();
  }
});
