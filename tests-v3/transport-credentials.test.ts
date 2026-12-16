// Credential-protection boundary tests replacing the deleted Python
// transport/judge credential suites: argv refusal without echo, URL userinfo
// to header-only auth, redirect refusal, and authority-ambiguity refusal.
import test from "node:test";
import assert from "node:assert/strict";
import {
  assertSingleCredentialChannel,
  endpointUrlCredential,
  redactEndpointUrlCredential,
  resolveEndpointChannel,
  runHttpRequest,
  CREDENTIAL_CHANNEL_CONFLICT_MESSAGE,
} from "../src/transport/http.js";
import { runChatRequest } from "../src/transport/transport.js";
import { basicAuthorizationHeaderValue } from "../src/transport/headers.js";
import { forgeMain } from "../src/platform/forge-cli.js";
import { forkGateMain, ForkGateError } from "../src/gates/fork-gate.js";
import { startMockServer } from "./helpers.js";

const SECRET = "token-that-must-never-leak";

async function capture<T>(fn: () => Promise<T>): Promise<{ value: T; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    err.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;
  try {
    return { value: await fn(), stdout: out.join(""), stderr: err.join("") };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

test("a credential flag passed in argv is refused and never echoed", async () => {
  const calls: unknown[] = [];
  const fetchImpl = async (input: string | URL) => {
    calls.push(input);
    return new Response("[]", { status: 200 });
  };
  for (const argv of [
    ["issue-labels", "--repo", "o/r", "--number", "42", "--token", SECRET],
    ["issue-labels", "--repo", "o/r", "--number", "42", `--api-key=${SECRET}`],
    ["pr-details", "--repo", "o/r", "--number", "42", "--password", SECRET],
  ]) {
    const { value, stdout, stderr } = await capture(() =>
      forgeMain(argv, { GITHUB_TOKEN: "ambient" }, { fetchImpl }),
    );
    assert.equal(value, 2, argv.join(" "));
    assert.ok(!stdout.includes(SECRET));
    assert.ok(!stderr.includes(SECRET));
    assert.ok(!stderr.includes("ambient"));
  }
  assert.deepEqual(calls, [], "no request may go out for rejected argv");

  const gate = await capture(() =>
    forkGateMain(
      ["gate", "--event-file", "/tmp/unused", "--token", SECRET],
      { GITHUB_REPOSITORY: "o/r" },
      { fetchImpl },
    ),
  ).then(
    () => null,
    (error: unknown) => error,
  );
  assert.ok(gate instanceof ForkGateError);
  assert.ok(!gate!.message.includes(SECRET));
  assert.deepEqual(calls, []);
});

test("a credential-bearing endpoint URL moves the credential to HTTP Basic only", async () => {
  const credential = "lane-operator:hunter2";
  const servers = await Promise.all([
    startMockServer((_req, _body, res) => {
      res.statusCode = 200;
      res.end('{"id":"1","choices":[{"message":{"content":"ok"},"finish_reason":"stop"}]}');
    }),
    startMockServer((_req, _body, res) => {
      res.statusCode = 200;
      res.end('{"id":"1","content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn"}');
    }),
  ]);
  try {
    for (const [index, apiFormat] of (["openai", "anthropic"] as const).entries()) {
      const server = servers[index]!;
      const baseUrl = server.url.replace("http://", `http://${credential}@`);
      const resolved = resolveEndpointChannel(baseUrl, apiFormat);
      assert.equal(resolved.url.username, "");
      assert.equal(resolved.url.password, "");
      assert.equal(resolved.urlCredential, credential);
      assert.equal(endpointUrlCredential(baseUrl), credential);
      const expectedHeader = basicAuthorizationHeaderValue(credential);
      assert.equal(expectedHeader, `Basic ${Buffer.from(credential, "utf8").toString("base64")}`);

      const outcome = await runChatRequest({
        baseUrl,
        apiFormat,
        payload:
          apiFormat === "openai"
            ? ({ endpointPath: "/chat/completions", body: { model: "m", stream: false, messages: [] } } as never)
            : ({ endpointPath: "/messages", body: { model: "m", stream: false, max_tokens: 8 } } as never),
        apiKey: "",
        anthropicVersion: "2023-06-01",
        requestTimeoutSec: 5,
        connectTimeoutSec: 5,
      });
      assert.equal(outcome.status, "ok");
      const request = server.requests.at(-1)!;
      assert.equal(request.headers.authorization, expectedHeader);
      assert.equal(request.headers["x-api-key"], undefined);
      assert.ok(!request.headers.host?.includes(credential));
      assert.ok(!request.body.includes(credential));
      const echoed = request.rawHeaders.filter((value) => value.includes(credential) || value.includes("hunter2"));
      assert.deepEqual(echoed, [], "raw credential must not appear outside the Basic header");
    }
  } finally {
    await Promise.all(servers.map((server) => server.close()));
  }
});

test("an endpoint URL credential and a separate API key are refused before any request", async () => {
  const server = await startMockServer((_req, _body, res) => {
    res.statusCode = 200;
    res.end("{}");
  });
  try {
    const baseUrl = server.url.replace("http://", "http://operator:hunter2@");
    let raised: unknown;
    try {
      await runHttpRequest({
        baseUrl,
        apiFormat: "openai",
        bodyText: "{}",
        apiKey: "sk-separate",
        anthropicVersion: "2023-06-01",
        requestTimeoutSec: 5,
        connectTimeoutSec: 5,
        stream: false,
      });
    } catch (error) {
      raised = error;
    }
    assert.ok(raised instanceof Error);
    assert.equal(raised.message, CREDENTIAL_CHANNEL_CONFLICT_MESSAGE);
    assert.ok(!raised.message.includes("hunter2"));
    assert.equal(server.requests.length, 0);
    assert.throws(() => assertSingleCredentialChannel("user:pass", "key"), /one request carries one credential/);
  } finally {
    await server.close();
  }
});

test("a redirect is refused and the Authorization header never reaches the target", async () => {
  const target = await startMockServer((_req, _body, res) => {
    res.statusCode = 200;
    res.end("{}");
  });
  let requests = 0;
  const redirector = await startMockServer((_req, _body, res) => {
    requests += 1;
    res.statusCode = 307;
    res.setHeader("Location", target.url);
    res.end("redirect");
  });
  try {
    const outcome = await runChatRequest({
      baseUrl: redirector.url,
      apiFormat: "openai",
      payload: { endpointPath: "/chat/completions", body: { model: "m", stream: false } } as never,
      apiKey: SECRET,
      anthropicVersion: "2023-06-01",
      requestTimeoutSec: 5,
      connectTimeoutSec: 5,
    });
    assert.equal(outcome.status, "failure");
    if (outcome.status !== "failure") return;
    assert.equal(outcome.failure.kind, "http_status");
    assert.equal(outcome.failure.status, 307);
    assert.ok(!outcome.failure.message.includes(SECRET));
    assert.equal(requests, 1);
    assert.equal(target.requests.length, 0, "redirect target must never receive the credential");
  } finally {
    await redirector.close();
    await target.close();
  }
});

test("ambiguous authority shapes (encoded @ or @ outside authority) fail closed", () => {
  const hostile = [
    "https://host%40x/v1",
    "https://user:pa/ss@host/v1",
    "https://host/pa@ss/v1",
    "https://host/pa%40ss%zz/v1",
    "https://@/v1",
  ];
  for (const url of hostile) {
    assert.throws(() => resolveEndpointChannel(url, "openai"), /credential|unparseable/);
    assert.equal(redactEndpointUrlCredential(url), "<redacted-endpoint-URL>");
    const redacted = redactEndpointUrlCredential(url);
    assert.ok(!redacted.includes("pa") || redacted === "<redacted-endpoint-URL>");
  }
  assert.equal(
    redactEndpointUrlCredential("https://user:secret@host/v1"),
    "https://host/v1",
  );
  assert.equal(
    redactEndpointUrlCredential("https://host/v1"),
    "https://host/v1",
  );
  assert.throws(() => endpointUrlCredential("https://host/pa@ss/v1"), /credential outside its authority/);
  assert.throws(() => endpointUrlCredential("https://host%40x/v1"), /encoded credential/);
});
