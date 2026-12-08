/** #1821: SSRF + allowlist gating for the npm published-package transport.
 * Pins the closed URL grammars for version documents and tarballs, the
 * operator `allowed-source-hosts` gate (the AC2 override still holds: a
 * restrictive list that omits the registry refuses every npm read), the
 * seam contract (fetchJson throws / fetchBytes returns null on any refusal),
 * and the fence behavior on redirect hops: public-https hops are followed,
 * private/loopback/metadata hops are refused before the next request, and a
 * non-https or credentialed hop is refused without even resolving it. */

import test from "node:test";
import assert from "node:assert/strict";
import {
  createNpmFetches,
  npmPackageDeadline,
  npmTransportAllowsTarball,
  npmTransportAllowsVersionDoc,
  registryVersionDocUrl,
} from "../src/context/index.js";
import type { ExchangeRequest, ExchangeResponse } from "../src/platform/safe-fetch.js";

const REGISTRY_HOSTS: ReadonlySet<string> = new Set(["registry.npmjs.org"]);
const DOC = "https://registry.npmjs.org/@types%2Fnode/26.6.7";
const TARBALL = "https://registry.npmjs.org/@types/node/-/node-26.6.7.tgz";
const DOC_BODY = Buffer.from('{"name":"@types/node","version":"26.6.7"}');
const TARBALL_BODY = Buffer.from("published-tarball-bytes");

// ── URL grammar + host allowlist (before any transport exists) ────────────

test("the canonical version-doc and tarball grammars are accepted for an allowlisted registry", () => {
  assert.equal(npmTransportAllowsVersionDoc(DOC, REGISTRY_HOSTS), true, "scoped @scope%2Fname doc");
  assert.equal(npmTransportAllowsVersionDoc("https://registry.npmjs.org/lodash/4.17.21", REGISTRY_HOSTS), true, "unscoped doc");
  // A build-metadata version reaches the transport in the exact percent-encoded
  // spelling registryVersionDocUrl produces (`+` → `%2B`) — it must not be
  // refused into a silent UNRESOLVED (#1821 review round 4).
  assert.equal(npmTransportAllowsVersionDoc("https://registry.npmjs.org/lodash/4.17.21%2Bbuild.1", REGISTRY_HOSTS), true, "build-metadata doc");
  assert.equal(npmTransportAllowsVersionDoc("https://registry.npmjs.org/@types%2Fnode/26.6.10-rc.1%2Bbuild", REGISTRY_HOSTS), true, "scoped prerelease+build doc");
  assert.equal(npmTransportAllowsTarball(TARBALL, REGISTRY_HOSTS), true, "scoped tarball (unencoded @scope/name)");
  assert.equal(npmTransportAllowsTarball("https://registry.npmjs.org/ms/-/ms-2.1.3.tgz", REGISTRY_HOSTS), true, "unscoped tarball");
});

test("every URL registryVersionDocUrl builds passes the transport grammar (producer/consumer agreement)", () => {
  // The round-4 bug was producer/consumer drift: the builder percent-encodes
  // `+`, the grammar did not know `%2B`. Pin the pair against each other.
  const cases: Array<[string, string]> = [
    ["types/node", "26.6.10"],
    ["lodash", "4.17.21"],
    ["escape-string-regexp", "4.0.0-alpha.1"],
    ["lodash", "4.17.21+build"],
    ["types/node", "1.0.0-rc.1+meta.2"],
  ];
  for (const [slug, version] of cases) {
    const url = registryVersionDocUrl(slug, version);
    assert.notEqual(url, null, `${slug}@${version} must build a url`);
    assert.equal(npmTransportAllowsVersionDoc(String(url), REGISTRY_HOSTS), true, String(url));
  }
  // An already-percent-encoded version string is never double-accepted.
  assert.equal(registryVersionDocUrl("lodash", "4.17.21%2Bbuild"), null);
});

test("the host allowlist gates even the canonical forms (empty list = the override case)", () => {
  const empty: ReadonlySet<string> = new Set();
  const other: ReadonlySet<string> = new Set(["github.com"]);
  assert.equal(npmTransportAllowsVersionDoc(DOC, empty), false, "empty allowedHosts");
  assert.equal(npmTransportAllowsVersionDoc(DOC, other), false, "registry not allowlisted");
  assert.equal(npmTransportAllowsTarball(TARBALL, empty), false);
  assert.equal(npmTransportAllowsTarball(TARBALL, other), false);
});

test("non-canonical version documents are refused by the grammar", () => {
  const refused = [
    "http://registry.npmjs.org/@types%2Fnode/26.6.7",
    "https://registry.npmjs.org:8443/@types%2Fnode/26.6.7",
    "https://user@registry.npmjs.org/@types%2Fnode/26.6.7",
    "https://user:pw@registry.npmjs.org/@types%2Fnode/26.6.7",
    "https://registry.npmjs.org/@types%2Fnode/26.6.7?access=full",
    "https://registry.npmjs.org/@types%2Fnode/26.6.7#latest",
    "https://registry.npmjs.org/%40evil%2Fpkg/1.0.0",
    "https://registry.npmjs.org/@evil%2fnode/1.0.0",
    "https://registry.npmjs.org/@types/node/../../secret",
    "https://registry.npmjs.org/@types%2Fnode/latest",
    "https://registry.npmjs.org/lodash/4.17.21%2bbuild",
    "https://registry.npmjs.org/lodash/4.17.21%2F..%2F..%2Fsecret",
    "https://registry.npmjs.org/lodash/4.17.21%build",
    "https://registry.npmjs.org/lodash/4.17.21%2B",
    "https://registry.npmjs.org.evil.test/@types%2Fnode/26.6.7",
    "https://evil.test/@types%2Fnode/26.6.7",
    "not a url",
  ];
  for (const url of refused) {
    assert.equal(npmTransportAllowsVersionDoc(url, REGISTRY_HOSTS), false, url);
  }
});

test("non-canonical tarball URLs are refused by the grammar", () => {
  const refused = [
    "",
    "http://registry.npmjs.org/@types/node/-/node-26.6.7.tgz",
    "https://registry.npmjs.org:444/@types/node/-/node-26.6.7.tgz",
    "https://user@registry.npmjs.org/@types/node/-/node-26.6.7.tgz",
    "https://cdn.example.com/@types/node/-/node-26.6.7.tgz",
    "https://registry.npmjs.org/@types/node/node-26.6.7.tgz",
    "https://registry.npmjs.org/@types/node/-/node-26.6.7.zip",
    "https://registry.npmjs.org/@types/node/-/node-26.6.7.tgz#sig=1",
    "https://registry.npmjs.org/@types/node/-/node-26.6.7.tgz?cache=1",
    "https://registry.npmjs.org//@types/node/-/node-26.6.7.tgz",
    "https://registry.npmjs.org/@types/node/-/../../evil.tgz",
    "https://registry.npmjs.org/@types/node/-/..\\evil.tgz",
  ];
  for (const url of refused) {
    assert.equal(npmTransportAllowsTarball(url, REGISTRY_HOSTS), false, url);
  }
});

// ── The SSRF-gated transport (fake DNS + exchange, like image-transport) ──

type Routes = (request: ExchangeRequest) => ExchangeResponse;

function npmHarness(
  routes: Routes,
  options: { allowedHosts?: ReadonlySet<string>; dns?: Record<string, string[]>; deadline?: number | null } = {},
): { exchanged: ExchangeRequest[]; lookups: string[]; fetches: ReturnType<typeof createNpmFetches> } {
  const exchanged: ExchangeRequest[] = [];
  const lookups: string[] = [];
  const resolver = async (host: string): Promise<string[]> => {
    lookups.push(host);
    return options.dns?.[host] ?? ["93.184.216.34"];
  };
  const exchange = async (request: ExchangeRequest): Promise<ExchangeResponse> => {
    exchanged.push(request);
    return routes(request);
  };
  const fetches = createNpmFetches({
    allowedHosts: options.allowedHosts ?? REGISTRY_HOSTS,
    resolver,
    exchange,
    ...(options.deadline !== undefined ? { deadline: options.deadline } : {}),
  });
  return { exchanged, lookups, fetches };
}

test("a version document and a tarball are fetched when the registry is allowlisted and resolves public", async () => {
  const harness = npmHarness((request) => {
    if (request.host !== "registry.npmjs.org") throw new Error(`unexpected host ${request.host}`);
    if (request.path === "/@types%2Fnode/26.6.7") return { status: 200, headers: {}, body: DOC_BODY };
    if (request.path === "/@types/node/-/node-26.6.7.tgz") return { status: 200, headers: {}, body: TARBALL_BODY };
    throw new Error(`unexpected path ${request.path}`);
  });
  assert.deepEqual(await harness.fetches.fetchJson(DOC), { name: "@types/node", version: "26.6.7" });
  assert.deepEqual(await harness.fetches.fetchBytes(TARBALL), new Uint8Array(TARBALL_BODY));
  assert.deepEqual(harness.exchanged.map((r) => [r.host, r.addresses]), [
    ["registry.npmjs.org", ["93.184.216.34"]],
    ["registry.npmjs.org", ["93.184.216.34"]],
  ]);
});

test("a build-metadata version document is fetched at its exact %2B spelling", async () => {
  // The round-4 regression guard: `1.0.0+build` must reach the registry as
  // `1.0.0%2Bbuild` and be ANSWERED, not refused into a silent UNRESOLVED.
  const buildDoc = "https://registry.npmjs.org/@types%2Fnode/26.6.7%2Bbuild";
  const harness = npmHarness((request) => {
    if (request.path === "/@types%2Fnode/26.6.7%2Bbuild") {
      return { status: 200, headers: {}, body: Buffer.from('{"name":"@types/node","version":"26.6.7+build"}') };
    }
    throw new Error(`unexpected path ${request.path}`);
  });
  assert.deepEqual(await harness.fetches.fetchJson(buildDoc), { name: "@types/node", version: "26.6.7+build" });
  assert.deepEqual(harness.exchanged.map((r) => r.path), ["/@types%2Fnode/26.6.7%2Bbuild"]);
});

test("a grammar refusal at either seam happens before any connection or lookup", async () => {
  const harness = npmHarness(() => {
    throw new Error("the network must never be reached for a refused read");
  });
  await assert.rejects(harness.fetches.fetchJson("http://registry.npmjs.org/@types%2Fnode/26.6.7"), /outside the registry document allowlist/);
  await assert.rejects(harness.fetches.fetchJson("https://registry.npmjs.org/@types%2Fnode/26.6.7?access=full"), /outside the registry document allowlist/);
  await assert.rejects(harness.fetches.fetchJson("https://evil.test/@types%2Fnode/26.6.7"), /outside the registry document allowlist/);
  assert.equal(await harness.fetches.fetchBytes("https://cdn.example.com/@types/node/-/node-26.6.7.tgz"), null);
  assert.equal(await harness.fetches.fetchBytes("https://registry.npmjs.org/@types/node/node-26.6.7.tgz"), null);
  assert.equal(harness.exchanged.length, 0);
  assert.deepEqual(harness.lookups, []);
});

test("AC2: an explicit restrictive allowlist that omits the registry refuses every npm read", async () => {
  const harness = npmHarness(
    () => {
      throw new Error("the network must never be reached when the registry is not allowlisted");
    },
    { allowedHosts: new Set(["github.com"]) },
  );
  await assert.rejects(harness.fetches.fetchJson(DOC), /outside the registry document allowlist/);
  assert.equal(await harness.fetches.fetchBytes(TARBALL), null);
  assert.equal(harness.exchanged.length, 0);
  assert.deepEqual(harness.lookups, [], "the refused host is not even resolved");
});

test("adversarial: an off-registry redirect is refused — the trust anchor never leaves the registry host", async () => {
  // The version document is the provenance anchor; a registry that 302s to any
  // other host (a CDN misconfig or worse) could serve a document naming this
  // package and pinning its own attacker tarball + integrity. So redirects must
  // stay on registry.npmjs.org; a cross-host hop fails closed, never fetched.
  const harness = npmHarness((request) => ({
    status: 302,
    headers: { location: request.path.endsWith(".tgz") ? "https://npm-cdn.example.org/pkg.tgz" : "https://npm-cdn.example.org/doc.json" },
    body: Buffer.alloc(0),
  }), { dns: { "npm-cdn.example.org": ["185.199.108.154"] } });
  await assert.rejects(harness.fetches.fetchJson(DOC), /version document read failed/);
  assert.equal(await harness.fetches.fetchBytes(TARBALL), null);
  // Only the two initial registry requests happen; the CDN hop is never made.
  assert.deepEqual(harness.exchanged.map((r) => r.host), ["registry.npmjs.org", "registry.npmjs.org"]);
});

test("a redirect that stays on the registry host is followed", async () => {
  const harness = npmHarness((request) => {
    if (request.host !== "registry.npmjs.org") throw new Error(`unexpected host ${request.host}`);
    if (request.path === "/@types%2Fnode/26.6.7") {
      return { status: 302, headers: { location: "https://registry.npmjs.org/@types%2Fnode/26.6.7?canonical=1" }, body: Buffer.alloc(0) };
    }
    if (request.path === "/@types/node/-/node-26.6.7.tgz") {
      return { status: 302, headers: { location: "https://registry.npmjs.org/@types/node/-/node-26.6.7-moved.tgz" }, body: Buffer.alloc(0) };
    }
    if (request.path === "/@types/node/-/node-26.6.7-moved.tgz") return { status: 200, headers: {}, body: TARBALL_BODY };
    return { status: 200, headers: {}, body: DOC_BODY };
  });
  assert.deepEqual(await harness.fetches.fetchJson(DOC), { name: "@types/node", version: "26.6.7" });
  assert.deepEqual(await harness.fetches.fetchBytes(TARBALL), new Uint8Array(TARBALL_BODY));
});

test("adversarial: redirects to loopback, RFC1918 and link-local/metadata hosts are refused before the next hop", async () => {
  const cases: Array<[string, Record<string, string[]>]> = [
    ["https://127.0.0.1/doc.json", {}],
    ["https://localhost.attacker.test/doc.json", { "localhost.attacker.test": ["127.0.0.1"] }],
    ["https://10.1.2.3/doc.json", {}],
    ["https://internal.corp.test/doc.json", { "internal.corp.test": ["93.184.216.34", "192.168.1.10"] }],
    ["https://169.254.169.254/latest/meta-data/iam/", {}],
    ["https://metadata.attacker.test/computeMetadata/v1/", { "metadata.attacker.test": ["169.254.169.254"] }],
    ["https://[::1]/doc.json", {}],
  ];
  for (const [location, dns] of cases) {
    const harness = npmHarness(() => ({ status: 302, headers: { location }, body: Buffer.alloc(0) }), { dns });
    await assert.rejects(harness.fetches.fetchJson(DOC), /version document read failed/, location);
    assert.equal(await harness.fetches.fetchBytes(TARBALL), null, location);
    assert.equal(harness.exchanged.length, 2, `${location}: one read each; the refused hop is never requested`);
  }
});

test("adversarial: a non-https or credentialed redirect hop is refused without even resolving it", async () => {
  for (const location of ["http://npm-cdn.example.org/doc.json", "ftp://files.example/doc", "file:///etc/passwd", "gopher://x.example/"]) {
    const harness = npmHarness(() => ({ status: 302, headers: { location }, body: Buffer.alloc(0) }));
    await assert.rejects(harness.fetches.fetchJson(DOC), /version document read failed/, location);
    assert.equal(await harness.fetches.fetchBytes(TARBALL), null, location);
    assert.equal(harness.exchanged.length, 2, location);
    assert.deepEqual(harness.lookups, ["registry.npmjs.org", "registry.npmjs.org"], `${location}: the refused hop is never even resolved`);
  }
  const creds = npmHarness(() => ({ status: 302, headers: { location: "https://user:pw@npm-cdn.example.org/doc.json" }, body: Buffer.alloc(0) }));
  await assert.rejects(creds.fetches.fetchJson(DOC), /version document read failed/);
  assert.equal(creds.exchanged.length, 1);
});

test("a failed or non-2xx read surfaces as the seam contract: fetchJson throws, fetchBytes returns null", async () => {
  const harness = npmHarness(() => ({ status: 404, headers: {}, body: Buffer.from("not found") }));
  await assert.rejects(harness.fetches.fetchJson(DOC), /version document read failed/);
  assert.equal(await harness.fetches.fetchBytes(TARBALL), null);
  assert.equal(harness.exchanged.length, 2);

  const broken = npmHarness(() => {
    throw new Error("connection reset");
  });
  await assert.rejects(broken.fetches.fetchJson(DOC), /version document read failed/);
  assert.equal(await broken.fetches.fetchBytes(TARBALL), null);
});

test("budget deadline: past it both seams refuse before any connection or lookup", async () => {
  const harness = npmHarness(
    () => {
      throw new Error("no request may be issued once the npm package budget deadline has passed");
    },
    { deadline: Date.now() - 1 },
  );
  await assert.rejects(harness.fetches.fetchJson(DOC), /budget deadline passed/);
  assert.equal(await harness.fetches.fetchBytes(TARBALL), null);
  assert.equal(harness.exchanged.length, 0);
  assert.deepEqual(harness.lookups, []);
});

test("budget deadline clamps an in-flight read to the time left, not the 40s whole-request bound", async () => {
  // The reviewer-identified overshoot: a request started just before the
  // deadline must abort AT the deadline, not run out the full per-request
  // timeout. fetchImpl never answers; only the composed deadline signal can
  // end the read.
  let sawSignal: AbortSignal | undefined;
  const fetchImpl = (_input: string | URL, init?: RequestInit): Promise<Response> =>
    new Promise<Response>((_resolve, reject) => {
      sawSignal = init?.signal ?? undefined;
      const abort = (): void => reject(sawSignal?.reason ?? new Error("aborted"));
      if (sawSignal?.aborted === true) abort();
      else sawSignal?.addEventListener("abort", abort, { once: true });
    });
  const fetches = createNpmFetches({ allowedHosts: REGISTRY_HOSTS, fetchImpl, deadline: Date.now() + 25 });
  const started = Date.now();
  await assert.rejects(fetches.fetchJson(DOC));
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 5_000, `read ran ${elapsed}ms — the deadline did not clamp it`);
  assert.equal(sawSignal?.aborted, true, "the composed deadline signal fired");
});

test("npmPackageDeadline parses like imageDigestDeadline (default 60, <=0 disables)", () => {
  assert.equal(npmPackageDeadline({}, 1000), 61_000);
  assert.equal(npmPackageDeadline({ NPM_PACKAGE_BUDGET_SEC: " 5 " }, 0), 5000);
  assert.equal(npmPackageDeadline({ NPM_PACKAGE_BUDGET_SEC: "" }, 0), 60_000);
  assert.equal(npmPackageDeadline({ NPM_PACKAGE_BUDGET_SEC: "junk" }, 0), 60_000);
  // pyIntFromText lineage (#1821 review round 4): a trailing-junk prefix is
  // rejected to the documented default, never silently truncated to `5`.
  assert.equal(npmPackageDeadline({ NPM_PACKAGE_BUDGET_SEC: "5abc" }, 0), 60_000);
  assert.equal(npmPackageDeadline({ NPM_PACKAGE_BUDGET_SEC: "5.5" }, 0), 60_000);
  assert.equal(npmPackageDeadline({ NPM_PACKAGE_BUDGET_SEC: "0" }, 0), null);
  assert.equal(npmPackageDeadline({ NPM_PACKAGE_BUDGET_SEC: "-3" }, 0), null);
});

// ── #1943: the bulk advisory lookup rides the same fence ──────────────────

const ADVISORY_REQUEST = { "fast-wrap-ansi": ["0.2.2", "0.2.4"], "@types/node": ["26.6.7", "26.6.10"] };

test("#1943: the advisory lookup is one credential-free POST to the fixed registry endpoint", async () => {
  const harness = npmHarness(() => ({ status: 200, headers: {}, body: Buffer.from("{}") }));
  assert.deepEqual(await harness.fetches.fetchAdvisories(ADVISORY_REQUEST), {});
  assert.equal(harness.exchanged.length, 1);
  const sent = harness.exchanged[0]!;
  assert.deepEqual([sent.host, sent.path, sent.method], ["registry.npmjs.org", "/-/npm/v1/security/advisories/bulk", "POST"]);
  assert.deepEqual(JSON.parse(Buffer.from(sent.body!).toString("utf8")), ADVISORY_REQUEST);
  assert.deepEqual(Object.keys(sent.headers).sort(), ["content-type", "user-agent"], "no Authorization or cookie is ever attached");
});

test("#1943: custom and empty deny-all allowlists refuse the advisory lookup before any lookup or connection", async () => {
  for (const allowedHosts of [new Set(["github.com"]), new Set<string>()]) {
    const harness = npmHarness(() => {
      throw new Error("the network must never be reached");
    }, { allowedHosts });
    await assert.rejects(harness.fetches.fetchAdvisories(ADVISORY_REQUEST), /registry host not allowlisted/);
    assert.equal(harness.exchanged.length, 0);
    assert.deepEqual(harness.lookups, []);
  }
});

test("#1943: a redirect, an HTTP failure, a non-JSON body and a passed deadline all fail the advisory lookup", async () => {
  const redirected = npmHarness(() => ({ status: 307, headers: { location: "https://registry.npmjs.org/elsewhere" }, body: Buffer.alloc(0) }));
  await assert.rejects(redirected.fetches.fetchAdvisories(ADVISORY_REQUEST), /advisory lookup failed/);
  assert.equal(redirected.exchanged.length, 1, "the redirect is not followed");
  for (const status of [403, 404, 429, 500]) {
    const failed = npmHarness(() => ({ status, headers: {}, body: Buffer.from("{}") }));
    await assert.rejects(failed.fetches.fetchAdvisories(ADVISORY_REQUEST), /advisory lookup failed/);
  }
  const truncated = npmHarness(() => ({ status: 200, headers: {}, body: Buffer.from('{"fast-wrap-ansi":[') }));
  await assert.rejects(truncated.fetches.fetchAdvisories(ADVISORY_REQUEST));
  const late = npmHarness(() => {
    throw new Error("the network must never be reached past the deadline");
  }, { deadline: Date.now() - 1 });
  await assert.rejects(late.fetches.fetchAdvisories(ADVISORY_REQUEST), /budget deadline passed/);
  assert.equal(late.exchanged.length, 0);
});

test("#1943: a private-resolving registry host is refused by the SSRF fence for the POST too", async () => {
  const harness = npmHarness(() => {
    throw new Error("the network must never be reached");
  }, { dns: { "registry.npmjs.org": ["10.0.0.5"] } });
  await assert.rejects(harness.fetches.fetchAdvisories(ADVISORY_REQUEST), /public addresses/);
  assert.equal(harness.exchanged.length, 0);
});
