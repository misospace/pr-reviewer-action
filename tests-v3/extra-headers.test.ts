import test from "node:test";
import assert from "node:assert/strict";
import {
  ExtraHeadersError,
  MAX_EXTRA_HEADERS,
  RESERVED_EXTRA_HEADER_NAMES,
  applyExtraHeaders,
  callKnownSecrets,
  extraHeaderFingerprint,
  extraHeadersForEnv,
  parseExtraHeaders,
} from "../src/transport/headers.js";
import { configuredKnownSecrets } from "../src/run/review.js";
import { parseVerdictResponse } from "../src/model/verdict.js";
import { KNOWN_SECRET_REDACTED } from "../src/context/redact.js";

/** The proxy/gateway token every masking test below configures as a header
 * VALUE. Deliberately unframed (`no token:`/`Bearer ` prefix): `redactText`'s
 * heuristics do not catch it, so a test that passes cannot be passing on the
 * heuristics instead of the known-secret list. */
const CANARY = "gw-8f2a1c9d3b7e4a10";

test("#1037: unset/blank input parses to no headers (byte-for-byte unchanged request path)", () => {
  assert.deepEqual(parseExtraHeaders(""), {});
  assert.deepEqual(parseExtraHeaders("   \n\n\t\n"), {});
});

test("#1037: Name: value pairs parse with case-preserved names and trimmed values", () => {
  const parsed = parseExtraHeaders("x-litellm-session-id: run-42\n  X-Team-Id :  platform  \n\nanthropic-beta: fine-grained-tool-streaming-2025-05-14\n");
  assert.deepEqual(parsed, {
    "x-litellm-session-id": "run-42",
    "X-Team-Id": "platform",
    "anthropic-beta": "fine-grained-tool-streaming-2025-05-14",
  });
});

test("#1037: CRLF line endings parse like LF (Actions inputs carry \\r\\n)", () => {
  // The parser splits on \n and trims, so a Windows-style multi-line input
  // yields the same headers with no stray \r in any value.
  const parsed = parseExtraHeaders("X-A: 1\r\nX-B: 2\r\n");
  assert.deepEqual(parsed, { "X-A": "1", "X-B": "2" });
});

test("#1037: an empty header value is legal HTTP and stays empty", () => {
  assert.deepEqual(parseExtraHeaders("X-Empty:"), { "X-Empty": "" });
});

test("#1037: a line without a colon is rejected and the value is never echoed", () => {
  assert.throws(
    () => parseExtraHeaders("just-a-word"),
    (error: unknown) => error instanceof ExtraHeadersError && !String(error.message).includes("just-a-word"),
  );
});

test("#1037: invalid header names are rejected by name, values never echoed", () => {
  assert.throws(() => parseExtraHeaders(": value"), /empty header name/);
  for (const name of ["X Foo", "X(Foo)", "X@Foo", "X Foo;"]) {
    assert.throws(
      () => parseExtraHeaders(`${name}: secret-value-here`),
      (error: unknown) => error instanceof ExtraHeadersError
        && error.message.includes(`'${name}'`)
        && !error.message.includes("secret-value-here"),
      name,
    );
  }
});

test("#1037: every reserved transport header is rejected case-insensitively", () => {
  const spellings: [string, string][] = [
    ["x-api-key", "X-Api-Key"],
    ["authorization", "AUTHORIZATION"],
    ["anthropic-version", "Anthropic-Version"],
    ["content-type", "Content-Type"],
    ["host", "Host"],
    ["content-length", "CONTENT-LENGTH"],
    // Beyond the issue's six: the action owns Accept on streamed Anthropic
    // calls, and Node owns connection framing (review finding #3).
    ["accept", "Accept"],
    ["accept-encoding", "Accept-Encoding"],
    ["connection", "Connection"],
    ["transfer-encoding", "Transfer-Encoding"],
    ["upgrade", "Upgrade"],
    // `__proto__` is a valid RFC 7230 token but assignment onto a plain
    // object is a silent no-op (review finding #1) — reject, never swallow.
    ["__proto__", "__Proto__"],
  ];
  for (const [lower, spelling] of spellings) {
    assert.ok(RESERVED_EXTRA_HEADER_NAMES.has(lower));
    assert.throws(
      () => parseExtraHeaders(`${spelling}: override`),
      (error: unknown) => error instanceof ExtraHeadersError && /collides with a transport header/.test(error.message),
      spelling,
    );
  }
});

test("#252 boundary: the reserved token ITSELF is fed to the wire-boundary fence", () => {
  // applyExtraHeaders must refuse a hand-built map that bypassed startup
  // validation — the fence holds on the attack string, not on benign input.
  const headers: Record<string, string> = { "x-api-key": "real-key", "Content-Type": "application/json" };
  assert.throws(
    () => applyExtraHeaders(headers, { "X-Api-Key": "attacker-key" }),
    ExtraHeadersError,
  );
  assert.equal(headers["x-api-key"], "real-key");
  assert.throws(() => applyExtraHeaders(headers, { Authorization: "Bearer attacker" }), ExtraHeadersError);
  applyExtraHeaders(headers, { "x-litellm-session-id": "run-1" });
  assert.equal(headers["x-litellm-session-id"], "run-1");
});

test("#252 boundary: CR/LF injection attempts in the value itself are rejected", () => {
  // A raw CR or LF cannot survive the line split (that IS the split), so the
  // injection surface that reaches the value is the remaining control set:
  // NUL, VT, FF, ESC, and DEL — every one must fail closed.
  for (const control of ["\u0000", "\u000B", "\u000C", "\u001B", "\u007F", "\u0001evil"]) {
    assert.throws(
      () => parseExtraHeaders(`X-Injection: prefix${control}suffix`),
      (error: unknown) => error instanceof ExtraHeadersError && !error.message.includes("suffix"),
      JSON.stringify(control),
    );
  }
  // A value that merely LOOKS like a folded header continuation is data for
  // this header, not a second header — legal tab stays legal, nothing else.
  assert.deepEqual(parseExtraHeaders("X-Tab: a\tb"), { "X-Tab": "a\tb" });
});

test("#252 boundary: values outside Node's latin-1 header alphabet fail at startup, not mid-request", () => {
  // Node's `checkInvalidHeaderChar` rejects anything above U+00FF with
  // ERR_INVALID_CHAR at setHeader time; the parser refuses the same set up
  // front so the operator hears about it before the review starts.
  for (const value of ["run-\u{1F600}-42", "line\u2028sep", "emoji:\u{1F389}"]) {
    assert.throws(
      () => parseExtraHeaders(`X-Trace: ${value}`),
      (error: unknown) => error instanceof ExtraHeadersError && /latin-1/.test(error.message),
      value,
    );
  }
  // Latin-1 extensions and ordinary UTF-8 within range stay legal (Node sends them).
  assert.deepEqual(parseExtraHeaders("X-Trace: café-255-ÿ"), { "X-Trace": "café-255-ÿ" });
});

test("#1037: case-insensitive duplicates are rejected; different names are fine", () => {
  assert.throws(
    () => parseExtraHeaders("X-Team-Id: a\nx-team-id: b"),
    (error: unknown) => error instanceof ExtraHeadersError && /duplicate header/.test(error.message),
  );
});

test("#1037: the header count is bounded", () => {
  const many = Array.from({ length: MAX_EXTRA_HEADERS + 1 }, (_unused, i) => `X-H-${i}: v`).join("\n");
  assert.throws(() => parseExtraHeaders(many), /at most 16/);
  const ok = Array.from({ length: MAX_EXTRA_HEADERS }, (_unused, i) => `X-H-${i}: v`).join("\n");
  assert.equal(Object.keys(parseExtraHeaders(ok)).length, MAX_EXTRA_HEADERS);
});

test("#1037: extraHeadersForEnv omits the field entirely when nothing is configured", () => {
  assert.equal(extraHeadersForEnv(""), undefined);
  assert.equal(extraHeadersForEnv("  \n\t\n "), undefined);
  assert.deepEqual(extraHeadersForEnv("X-LiteLLM-Session-Id: run-1"), { "X-LiteLLM-Session-Id": "run-1" });
  assert.throws(() => extraHeadersForEnv("no colon here"), ExtraHeadersError);
});

test("#1037: extraHeaderFingerprint names ephemeral correlation headers and digests everything else", () => {
  // Ephemeral correlation/session/trace headers participate by NAME only — a
  // per-run value is the canonical use of this input and must not churn the
  // review fingerprint.
  const before = extraHeaderFingerprint("X-LiteLLM-Session-Id: run-1\nX-Request-Id: req-7\ntraceparent: 00-a\nX-B3-TraceId: t\nx-b3-parentspanid: p\nx-litellm-run-id: run-1");
  const after = extraHeaderFingerprint("X-LiteLLM-Session-Id: run-2\nX-Request-Id: req-9\ntraceparent: 00-b\nX-B3-TraceId: u\nx-b3-parentspanid: q\nx-litellm-run-id: run-2");
  assert.equal(before, after);
  assert.equal(before, "traceparent,x-b3-parentspanid,x-b3-traceid,x-litellm-run-id,x-litellm-session-id,x-request-id");

  // Every other header participates by name + a value digest, so a value
  // change invalidates while the value itself never reaches the fingerprint.
  const beta = extraHeaderFingerprint("anthropic-beta: pdfs-2024-05-04");
  assert.match(beta, /^anthropic-beta=[0-9a-f]{12}$/);
  assert.notEqual(beta, extraHeaderFingerprint("anthropic-beta: pdfs-2024-09-01"));
  assert.equal(beta.includes("pdfs"), false, "the raw value must never be emitted");
  // Same set, different order/case → same canonical fingerprint.
  assert.equal(
    extraHeaderFingerprint("anthropic-beta: pdfs-2024-05-04\nX-Team-Id: platform"),
    extraHeaderFingerprint("x-team-id: platform\nANTHROPIC-BETA: pdfs-2024-05-04"),
  );

  // Blank input is the unset baseline; malformed input fails like the parser.
  assert.equal(extraHeaderFingerprint(""), "");
  assert.equal(extraHeaderFingerprint("  \n "), "");
  assert.throws(() => extraHeaderFingerprint("no colon here"), ExtraHeadersError);
});

test("#1037: Sentry trace headers are ephemeral by NAME (a per-run trace must not invalidate a cached review)", () => {
  // Each `sentry-trace` value is minted per transaction, exactly like a run
  // id: name-only participation keeps the unchanged-diff skip intact.
  assert.equal(
    extraHeaderFingerprint("sentry-trace: 12312062333120006606170673895230005242-1121206233312000-1-0"),
    extraHeaderFingerprint("sentry-trace: 12312062333120009999170673895230007333-1121206233312999-1-0"),
  );
  assert.equal(
    extraHeaderFingerprint("X-Sentry-Trace: a-1-1"),
    extraHeaderFingerprint("X-Sentry-Trace: b-2-1"),
  );
  // The canonical form is the bare lowercased NAME — no value digest at all.
  assert.equal(extraHeaderFingerprint("sentry-trace: a-1-1"), "sentry-trace");
  assert.equal(extraHeaderFingerprint("X-Sentry-Trace: a-1-1"), "x-sentry-trace");
  // Bare `session-id` / `run-id` stay value-digested: without a vendor prefix
  // they are as plausible as a stable operator credential.
  assert.match(extraHeaderFingerprint("session-id: s-1"), /^session-id=[0-9a-f]{12}$/);
  assert.notEqual(extraHeaderFingerprint("session-id: s-1"), extraHeaderFingerprint("session-id: s-2"));
  assert.match(extraHeaderFingerprint("run-id: r-1"), /^run-id=[0-9a-f]{12}$/);
});

test("#1037: accept-encoding is transport-owned — an operator override is refused at startup", () => {
  // Node negotiates and decodes the response body itself; a configured
  // `accept-encoding: gzip` would duplicate the header Node sets (endpoint
  // picks either) or hand a gzipped body to the JSON parser mid-review. It
  // must fail at config load with a NAME-only diagnostic.
  assert.ok(RESERVED_EXTRA_HEADER_NAMES.has("accept-encoding"));
  assert.throws(
    () => parseExtraHeaders("Accept-Encoding: gzip"),
    (error: unknown) => error instanceof ExtraHeadersError
      && /collides with a transport header/.test(error.message)
      && !error.message.includes("gzip"),
  );
  // The wire fence holds the same rule for a map that skipped startup.
  assert.throws(() => applyExtraHeaders({}, { "accept-encoding": "gzip" }), ExtraHeadersError);
});

test("#1037: callKnownSecrets is the one per-call known-secret list (key + every header VALUE)", () => {
  // Names are never in the list — only values. This is the list every
  // response-body surface of a call masks against, so a diagnostic can name a
  // header and still never echo it.
  assert.deepEqual(callKnownSecrets("sk-key", { "x-gateway-credential": CANARY }), ["sk-key", CANARY]);
  assert.deepEqual(callKnownSecrets("sk-key"), ["sk-key"]);
  assert.deepEqual(callKnownSecrets("sk-key", {}), ["sk-key"]);
  assert.deepEqual(callKnownSecrets(undefined, { "x-litellm-session-id": "run-1" }), [undefined, "run-1"]);
  assert.equal(callKnownSecrets("sk-key", { "X-Gateway-Credential": CANARY }).includes("x-gateway-credential"), false);
});

test("#252 boundary: the wire fence revalidates the WHOLE shared per-pair rule set", () => {
  // The attack tokens themselves, fed straight to the wire merge — the startup
  // parser is bypassed on purpose (#252: a mock that omits the attack encodes
  // the same blind spot as the code).
  const cases: [string, Readonly<Record<string, unknown>>][] = [
    ["empty name", { "": "v" }],
    ["space in name", { "X Foo": "v" }],
    ["control char in value", { "X-Injection": "prefix\u0000suffix" }],
    ["non-latin1 value", { "X-Emoji": "run-\u{1F600}" }],
    ["reserved name", { "X-Api-Key": "attacker" }],
    ["reserved proto name", { "__Proto__": "polluted" }],
    ["duplicate name", { "X-Team-Id": "a", "x-team-id": "b" }],
    ["over the bound", Object.fromEntries(Array.from({ length: MAX_EXTRA_HEADERS + 1 }, (_u, i) => [`X-H-${i}`, "v"]))],
    // A JS caller can hand the merge a map whose values are not strings; the
    // shape checks coerce those and only Node's request time would throw.
    ["null value", { "X-Null": null }],
    ["number value", { "X-Number": 42 }],
    ["object value", { "X-Object": { toString: () => "v" } }],
  ];
  for (const [label, hostile] of cases) {
    const headers: Record<string, string> = { "x-api-key": "real-key" };
    assert.throws(() => applyExtraHeaders(headers, hostile), ExtraHeadersError, label);
    // Atomic: a rejected set never leaves a partially merged header block.
    assert.deepEqual(headers, { "x-api-key": "real-key" }, label);
  }
  // A non-string value is named by TYPE only — never echoed.
  assert.throws(
    () => applyExtraHeaders({}, { "X-Token": { secret: "do-not-echo-me" } }),
    (error: unknown) => error instanceof ExtraHeadersError
      && /values must be strings/.test(error.message)
      && !error.message.includes("do-not-echo-me"),
  );
  // The benign path still merges, case-preserved.
  const headers: Record<string, string> = {};
  applyExtraHeaders(headers, { "X-Team-Id": "platform", "x-tab": "a\tb", "x-latin1": "café" });
  assert.deepEqual(headers, { "X-Team-Id": "platform", "x-tab": "a\tb", "x-latin1": "café" });
});

test("#1094: configuredKnownSecrets merges API keys + every configured header VALUE (deduped, longest-first), and masks a hostile parse message", () => {
  // What this pins, precisely: the LIST the native-loop reuse parse
  // (`src/run/review.ts`, both the primary and smart sites) masks against, and
  // that a parse failure over hostile body text is clean with it. It does NOT
  // pin that both call sites pass this list — that wiring is unreachable by
  // construction from a black-box run: the harness writes the artifact only
  // when the verdict was ACCEPTED, and an accepted verdict re-parses, so the
  // reuse parse's failure branch fires only on a tampered/corrupted artifact.
  // Driving it end-to-end would need an injectable parse seam, which this
  // change did not add. Primary path masked API keys only before; both sites
  // now go through this one helper.
  const env = { AI_API_KEY: "sk-not-a-real-key-0000", AI_EXTRA_HEADERS: `X-Gateway-Credential: ${CANARY}\nX-Team-Id: platform` };
  const knownSecrets = configuredKnownSecrets(env as never, { primary: {}, smart: {}, fallback: {}, dependencyPrimary: {} } as never);
  assert.ok(knownSecrets.includes(CANARY), "the reuse parse must mask configured header values");
  assert.ok(knownSecrets.includes("platform"), "every configured header value is a known secret");
  assert.ok(knownSecrets.includes("sk-not-a-real-key-0000"), "the route-bound key is still masked");
  assert.deepEqual(knownSecrets, [...new Set(knownSecrets)], "the merged list is deduped");
  assert.equal(knownSecrets[0]!.length >= knownSecrets[knownSecrets.length - 1]!.length, true, "sorted longest-first");
  const hostile = { choices: [{ message: { content: JSON.stringify({ verdict: CANARY, review_markdown: "## Review\nLooks fine." }) } }] };
  let thrown = "";
  try {
    parseVerdictResponse(hostile, knownSecrets);
  } catch (error) {
    thrown = error instanceof Error ? error.message : String(error);
  }
  assert.match(thrown, /Expected verdict to be 'approve', 'request_changes', or 'incomplete'/);
  assert.equal(thrown.includes(CANARY), false, thrown);
  assert.ok(thrown.includes(KNOWN_SECRET_REDACTED), thrown);
});

test("#1428: configuredKnownSecrets includes the credential an endpoint URL carries in its userinfo", () => {
  // A URL credential is a configured credential too: the mask set that backs
  // the fallback-recovery line and the persisted re-parse must mask a decoded
  // echo of it, not just the raw URL (which the interpolation sites redact
  // structurally). A hostile URL shape contributes nothing and never throws.
  const env = { AI_API_KEY: "sk-route-key" };
  const profiles = {
    primary: { apiKey: "", baseUrl: "https://primary-user:primary-pass@llm.example/v1" },
    smart: { apiKey: "", baseUrl: "https://llm.example/v1" },
    fallback: { apiKey: "", baseUrl: "https://llm.example/pa@ss/v1" },
    dependencyPrimary: { apiKey: "dep-key", baseUrl: "https://llm.example/v1" },
  } as never;
  const knownSecrets = configuredKnownSecrets(env as never, profiles);
  assert.ok(knownSecrets.includes("dep-key"), "the dependency primary key must be a known secret");
  assert.ok(knownSecrets.includes("primary-user:primary-pass"), "the URL credential must be a known secret");
  assert.ok(!knownSecrets.some((s) => s.includes("@")), "no URL ever enters the mask set, only its credential value");
  assert.ok(knownSecrets.includes("sk-route-key"), "the route-bound key is still masked");
});
