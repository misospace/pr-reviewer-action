/** #1929: `allowed-source-hosts-mode` decides how the operator's
 * `allowed-source-hosts` combines with the shipped defaults. Covers the one
 * resolution point (`resolveAllowedSourceHosts` / `loadConfig`) and proves the
 * resolved value is what actually gates fetching. No real network: the fake
 * resolver/exchange shape mirrors safe-fetch.test.ts. */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { contractInputDefault, validateContract } from "../src/config/contract.js";
import { loadConfig } from "../src/config/load-config.js";
import { ALLOWED_SOURCE_HOSTS_MODE_VALUES } from "../src/config/schema.js";
import { canonicalSourceHosts, resolveAllowedSourceHosts } from "../src/config/source-hosts.js";
import { parseAllowedHosts } from "../src/context/enrichment.js";
import {
  fetchSource,
  hostAllowed,
  type Exchange,
  type ExchangeRequest,
  type Resolver,
} from "../src/platform/safe-fetch.js";
import { stageEnvFromConfig } from "../src/run/env.js";

const contract = validateContract(parse(readFileSync("contracts/action-v3.yml", "utf8")) as unknown);
const DEFAULT_HOSTS = contractInputDefault("allowed-source-hosts")!;
const DEFAULT_LIST = DEFAULT_HOSTS.split(",");
const BASE = { "ai-base-url": "https://llm.example", "ai-model": "m" };
const RESTRICTIVE = "internal.example,registry.internal.example";

const PUBLIC = "104.16.1.1";

function fakeResolver(answers: Record<string, string[]>): Resolver & { calls: string[] } {
  const calls: string[] = [];
  const resolver = (async (host: string) => {
    calls.push(host);
    const entry = answers[host];
    if (!entry) throw new Error(`ENOTFOUND ${host}`);
    return entry;
  }) as Resolver & { calls: string[] };
  resolver.calls = calls;
  return resolver;
}

interface Hop {
  status?: number;
  location?: string;
  body?: string;
}

function fakeExchange(routes: Record<string, Hop>): Exchange & { seen: ExchangeRequest[] } {
  const seen: ExchangeRequest[] = [];
  const exchange: Exchange = async (request) => {
    seen.push(request);
    const hop = routes[request.url];
    if (!hop) throw new Error(`no route ${request.url}`);
    return { status: hop.status ?? 200, headers: { location: hop.location }, body: Buffer.from(hop.body ?? "") };
  };
  return Object.assign(exchange, { seen });
}

// ── overwrite (the default) is verbatim ──────────────────────────────────

test("#1929: default and explicit overwrite keep the configured list verbatim, restrictive stays restrictive", () => {
  assert.equal(resolveAllowedSourceHosts(RESTRICTIVE, "overwrite"), RESTRICTIVE);
  assert.equal(resolveAllowedSourceHosts(RESTRICTIVE, ""), RESTRICTIVE);

  for (const mode of [undefined, "overwrite"]) {
    const raw = mode === undefined ? { ...BASE, "allowed-source-hosts": RESTRICTIVE } : { ...BASE, "allowed-source-hosts": RESTRICTIVE, "allowed-source-hosts-mode": mode };
    const config = loadConfig(contract, raw);
    assert.equal(config.allowedSourceHosts, RESTRICTIVE, String(mode));
    const hosts = parseAllowedHosts(config.allowedSourceHosts);
    // A restrictive override withholds the canonical registry hosts exactly as before #1929.
    for (const withheld of ["github.com", "registry.npmjs.org", "ghcr.io", "quay.io"]) {
      assert.equal(hosts.has(withheld), false, `${withheld} absent for mode ${String(mode)}`);
    }
    assert.equal(stageEnvFromConfig(config).ALLOWED_SOURCE_HOSTS, RESTRICTIVE, String(mode));
  }

  // An unset input equals the contract default string, not a second copy.
  assert.equal(loadConfig(contract, BASE).allowedSourceHosts, DEFAULT_HOSTS);
});

// ── append merges onto the shipped defaults ──────────────────────────────

test("#1929: append yields defaults ∪ configured, defaults first, deduped and normalized", () => {
  const configured = " Registry.Internal.Example ,, ghcr.io ";
  const resolved = resolveAllowedSourceHosts(configured, "append");
  const hosts = resolved.split(",");
  assert.deepEqual(hosts.slice(0, DEFAULT_LIST.length), DEFAULT_LIST, "shipped defaults keep their declared order at the front");
  assert.deepEqual(hosts.slice(DEFAULT_LIST.length), ["registry.internal.example"], "only the new host is added, normalized (trim, lowercase)");
  assert.equal(new Set(hosts).size, hosts.length, "no duplicates");
  assert.equal(hosts.filter((host) => host === "ghcr.io").length, 1, "an already-default host added back contributes nothing");

  const config = loadConfig(contract, { ...BASE, "allowed-source-hosts": configured, "allowed-source-hosts-mode": "append" });
  assert.equal(config.allowedSourceHosts, resolved);
  assert.equal(stageEnvFromConfig(config).ALLOWED_SOURCE_HOSTS, resolved);
  assert.equal(canonicalSourceHosts(config.allowedSourceHosts), canonicalSourceHosts(`${DEFAULT_HOSTS},registry.internal.example`));
});

test("#1929: append inherits the contract-declared defaults rather than a copy", () => {
  // The merge base is read through contractInputDefault, so a host added to
  // the contract in a later release flows into append automatically: the
  // resolved value must start with the contract default verbatim and contain
  // every host it declares.
  const resolved = resolveAllowedSourceHosts("mirror.example", "append");
  assert.ok(resolved.startsWith(`${DEFAULT_HOSTS},`), "the resolved list opens with the contract default string");
  for (const host of DEFAULT_LIST) {
    assert.ok(parseAllowedHosts(resolved).has(host), host);
  }
});

test("#1929: append with omitted, empty, or garbage-only additions preserves the defaults exactly", () => {
  for (const additions of ["", " , , ", ",,,", "   "]) {
    assert.equal(resolveAllowedSourceHosts(additions, "append"), DEFAULT_HOSTS, JSON.stringify(additions));
  }
  const config = loadConfig(contract, { ...BASE, "allowed-source-hosts-mode": "append" });
  assert.equal(config.allowedSourceHosts, DEFAULT_HOSTS, "unset additions leave the contract default untouched");
});

// ── the mode vocabulary is closed at both boundaries ─────────────────────

test("#1929: an unknown mode throws from the resolver and from loadConfig", () => {
  for (const bad of ["add", "merge", "OVERWRITE", "overwrite "]) {
    assert.throws(
      () => resolveAllowedSourceHosts("example.test", bad),
      /Input 'allowed-source-hosts-mode' must be one of: overwrite, append/,
      bad,
    );
    assert.throws(
      () => loadConfig(contract, { ...BASE, "allowed-source-hosts-mode": bad }),
      /Input 'allowed-source-hosts-mode' must be one of: overwrite, append/,
      bad,
    );
  }
  assert.deepEqual([...ALLOWED_SOURCE_HOSTS_MODE_VALUES], ["overwrite", "append"]);
});

// ── the operator-shaped fixture gates real fetching ──────────────────────

interface HomeOpsFixture {
  allowed_source_hosts: string;
  allowed_source_hosts_mode: string;
  expected_custom_hosts: string[];
  expected_canonical_hosts: string[];
}

test("#1929: the home-ops append fixture's effective allowlist gates the real fetch stack", async () => {
  const fixture = JSON.parse(
    readFileSync(join(process.cwd(), "tests", "fixtures", "source-hosts", "home-ops-append.json"), "utf8"),
  ) as HomeOpsFixture;
  const config = loadConfig(contract, {
    ...BASE,
    "allowed-source-hosts": fixture.allowed_source_hosts,
    "allowed-source-hosts-mode": fixture.allowed_source_hosts_mode,
  });
  const effective = parseAllowedHosts(String(config.allowedSourceHosts));
  for (const host of fixture.expected_custom_hosts) assert.ok(effective.has(host), host);
  for (const host of fixture.expected_canonical_hosts) assert.ok(effective.has(host), host);

  const resolver = fakeResolver({
    "registry.home-ops.example": [PUBLIC],
    "ghcr.io": [PUBLIC],
    "registry.npmjs.org": [PUBLIC],
    "evil.example": [PUBLIC],
  });
  const exchange = fakeExchange({
    "https://registry.home-ops.example/react": { body: "custom registry payload" },
    "https://ghcr.io/to-evil": { status: 302, location: "https://evil.example/" },
  });
  const appended = { allowedHosts: effective, resolver, exchange };

  // The custom host is allowed by the gate, not just present in the string.
  assert.equal(Buffer.from((await fetchSource("https://registry.home-ops.example/react", appended)) ?? []).toString(), "custom registry payload");
  // A redirect off the allowlist is refused with no request to the off-list host.
  const before = exchange.seen.length;
  assert.equal(await fetchSource("https://ghcr.io/to-evil", appended), null);
  assert.deepEqual(exchange.seen.slice(before).map((request) => request.url), ["https://ghcr.io/to-evil"], "the refused hop never reaches the transport");
  assert.equal(resolver.calls.includes("evil.example"), false, "an off-allowlist hop is never resolved");
  assert.equal(await hostAllowed("https://evil.example/", effective, resolver), false);

  // Under the restrictive overwrite authority the canonical hosts are refused.
  const restrictive = parseAllowedHosts(String(loadConfig(contract, { ...BASE, "allowed-source-hosts": "registry.home-ops.example" }).allowedSourceHosts));
  const isolated = fakeExchange({});
  const refused = await fetchSource("https://registry.npmjs.org/react", { allowedHosts: restrictive, resolver, exchange: isolated });
  assert.equal(refused, null);
  assert.equal(isolated.seen.length, 0, "registry.npmjs.org is refused with no request");
});
