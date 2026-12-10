import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { parse } from "yaml";
import { validateContract } from "../src/config/contract.js";
import { decideAdoption } from "../src/config/adoption.js";
import { normalizeGitLabProjectPath } from "../src/platform/repo-identity.js";
import {
  forgeFamily,
  MAX_INSTANCE_CONFIG_BYTES,
  parseInstanceConfigText,
  parseKubernetesDeploymentDefaults,
  parseKubernetesSharedVolumes,
  resolveKubernetesExecutorSpec,
  validateInstanceConfig,
  type InstanceConfig,
} from "../src/config/instance-config.js";

const contract = validateContract(parse(readFileSync("contracts/action-v3.yml", "utf8")));

function baseInstance(): Record<string, unknown> {
  return {
    version: 1,
    "model-profiles": [
      { name: "fast", endpoint: "http://127.0.0.1:4000", "api-format": "openai", credential: "litellm-ref" },
    ],
    "default-model-profile": "fast",
  };
}

function validate(values: unknown): InstanceConfig {
  return validateInstanceConfig(values, contract);
}

function expectError(values: unknown, fragment: string): void {
  assert.throws(() => validate(values), (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    return message.includes(fragment) && message.startsWith("instance config");
  }, `expected an error containing '${fragment}'`);
}

test("a minimal instance config validates and is deeply frozen", () => {
  const instance = validate(baseInstance());
  assert.equal(instance.version, 1);
  assert.equal(instance.unknownProfilePolicy, "reject");
  assert.equal(instance.modelProfiles.length, 1);
  assert.equal(instance.modelProfiles[0]!.name, "fast");
  assert.equal(instance.modelProfiles[0]!.endpoint, "http://127.0.0.1:4000");
  assert.equal(instance.defaultModelProfile, "fast");
  assert.equal(instance.executorProfiles.length, 0);
  assert.equal(instance.defaultExecutorProfile, null);
  // Conservative adoption defaults: nothing reviews until the operator says so.
  assert.equal(instance.adoption.mode, "allowlist");
  assert.deepEqual([...instance.adoption.allowlist], []);
  assert.equal(instance.adoption.discoveredDefault, "skip");
  assert.deepEqual({ ...instance.reviewerDefaults }, {});
  assert.equal(instance.allowRepoPolicyOverrides, false);
  assert.throws(() => {
    (instance as unknown as { modelProfiles: unknown[] }).modelProfiles.push({});
  });
});

test("parseInstanceConfigText parses YAML and rejects invalid syntax", () => {
  const text = [
    "version: 1",
    "model-profiles:",
    "  - name: fast",
    "    endpoint: http://127.0.0.1:4000",
    "    api-format: openai",
    "    credential: litellm-ref",
    "default-model-profile: fast",
  ].join("\n");
  const instance = parseInstanceConfigText(text, contract);
  assert.equal(instance.defaultModelProfile, "fast");
  assert.throws(() => parseInstanceConfigText("version: 1\n\tbad: [", contract), /not valid YAML/);
  assert.throws(() => parseInstanceConfigText("- just\n- a list\n", contract), /must be a mapping/);
});

test("the instance file is byte-capped", () => {
  assert.throws(
    () => parseInstanceConfigText(`# ${"x".repeat(MAX_INSTANCE_CONFIG_BYTES)}\n`, contract),
    /byte cap/,
  );
});

test("unknown fields are rejected at every level, including hostile inline credentials", () => {
  expectError({ ...baseInstance(), "api-key": "sk-hostile" }, "unsupported field 'api-key'");
  expectError(
    {
      ...baseInstance(),
      "model-profiles": [{ name: "fast", endpoint: "http://127.0.0.1:4000", "api-format": "openai", credential: "ref", podSpec: { containers: [] } }],
    },
    "unsupported field 'podSpec'",
  );
  expectError({ ...baseInstance(), queue: { "max-concurrent-reviews": 2, burst: 9 } }, "unsupported field 'burst'");
  // There is nowhere in the schema an inline secret can land: every field is
  // enumerated, so an injection attempt hits the unknown-field rejection.
  expectError({ ...baseInstance(), credential: "sk-hostile" }, "unsupported field 'credential'");
});

test("version must be exactly 1", () => {
  expectError({ ...baseInstance(), version: 2 }, "must be exactly 1");
  const { version: _version, ...withoutVersion } = baseInstance() as Record<string, unknown>;
  expectError(withoutVersion, "must be exactly 1");
});

test("model profiles are required and names must be unique and referenced by the default", () => {
  const { "model-profiles": _profiles, ...withoutProfiles } = baseInstance() as Record<string, unknown>;
  expectError(withoutProfiles, "must be a non-empty list");
  expectError({ ...baseInstance(), "default-model-profile": "nope" }, "does not name a profile");
  expectError(
    {
      version: 1,
      "model-profiles": [
        { name: "fast", endpoint: "http://127.0.0.1:4000", "api-format": "openai", credential: "a" },
        { name: "fast", endpoint: "http://127.0.0.1:4001", "api-format": "anthropic", credential: "b" },
      ],
      "default-model-profile": "fast",
    },
    "duplicate names",
  );
  const firstProfile = (baseInstance()["model-profiles"] as readonly Record<string, unknown>[])[0]!;
  expectError({ ...baseInstance(), "model-profiles": [{ ...firstProfile, name: "Bad_Name" }] }, "must match");
});

test("endpoints are scheme-checked absolute URLs without embedded credentials", () => {
  // Local/self-hosted http endpoints stay first-class.
  const ok = validate({ ...baseInstance(), "model-profiles": [{ name: "fast", endpoint: "http://model.internal:8080/v1", "api-format": "openai", credential: "ref" }] });
  assert.equal(ok.modelProfiles[0]!.endpoint, "http://model.internal:8080/v1");
  for (const [endpoint, why] of [
    ["ftp://model.internal", "http or https"],
    ["https://user:secret@model.internal", "must not embed credentials"],
    ["not a url", "absolute URL"],
  ] as const) {
    assert.throws(
      () => validate({ ...baseInstance(), "model-profiles": [{ name: "fast", endpoint, "api-format": "openai", credential: "ref" }] }),
      new RegExp(why),
      endpoint,
    );
  }
});

test("model profile model id is optional, bounded, and control-free (#1496)", () => {
  const withModel = {
    ...baseInstance(),
    "model-profiles": [{ name: "fast", endpoint: "http://127.0.0.1:4000", "api-format": "openai", credential: "ref", model: "qwen3-coder:30b" }],
  };
  const ok = validate(withModel);
  assert.equal(ok.modelProfiles[0]!.model, "qwen3-coder:30b");
  // Absent → the sentinel "" (consumers never branch on undefined).
  assert.equal(validate(baseInstance()).modelProfiles[0]!.model, "");
  const profileWith = (model: unknown) => ({
    ...baseInstance(),
    "model-profiles": [{ name: "fast", endpoint: "http://127.0.0.1:4000", "api-format": "openai", credential: "ref", model }],
  });
  expectError(profileWith(3), "must be a non-empty string");
  expectError(profileWith(""), "must be a non-empty string");
  expectError(profileWith("bad\r\nmodel"), "must not contain control characters");
  expectError(profileWith("m".repeat(513)), "must be at most 512 characters");
  // Exactly at the ceiling passes — the cap is inclusive.
  assert.equal(validate(profileWith("m".repeat(512))).modelProfiles[0]!.model, "m".repeat(512));
});

test("executor profiles are a closed set — an arbitrary image/PodSpec/host path has nowhere to land", () => {
  for (const field of ["image", "podSpec", "nodeSelector", "hostPath", "command"] as const) {
    expectError(
      {
        ...baseInstance(),
        "executor-profiles": [{ name: "default", kind: "kubernetes", [field]: "arbitrary" }],
      },
      `unsupported field '${field}'`,
    );
  }
  expectError(
    { ...baseInstance(), "executor-profiles": [{ name: "default", kind: "vm" }] },
    "must be 'local', 'oci', or 'kubernetes'",
  );
  const ok = validate({
    ...baseInstance(),
    "executor-profiles": [{
      name: "default",
      kind: "oci",
      "max-reviews": 4,
      oci: { image: "ghcr.io/acme/review-worker:1" },
    }],
    "default-executor-profile": "default",
  });
  assert.deepEqual(
    { ...ok.executorProfiles[0]! },
    {
      name: "default",
      kind: "oci",
      maxReviews: 4,
      local: null,
      oci: { image: "ghcr.io/acme/review-worker:1" },
      kubernetes: null,
    },
  );
  // Specs are frozen at validation.
  assert.ok(Object.isFrozen(ok.executorProfiles[0]));
  assert.ok(Object.isFrozen(ok.executorProfiles[0]!.oci));
  assert.throws(() => {
    (ok.executorProfiles[0]!.oci as unknown as { image: string }).image = "evil";
  });
  expectError(
    { ...baseInstance(), "executor-profiles": [{ name: "default", kind: "oci", "max-reviews": 65, oci: { image: "ghcr.io/acme/review-worker:1" } }] },
    "must be between 1 and 64",
  );
});

test("executor profiles carry exactly one kind-matching backend spec (#733)", () => {
  const localOk = validate({
    ...baseInstance(),
    "executor-profiles": [{
      name: "local-dev",
      kind: "local",
      local: { command: "/usr/local/bin/pr-reviewer-worker", args: ["--worker"] },
    }],
  });
  const profile = localOk.executorProfiles[0]!;
  assert.equal(profile.kind, "local");
  assert.deepEqual({ ...profile.local! }, { command: "/usr/local/bin/pr-reviewer-worker", args: ["--worker"] });
  assert.equal(profile.oci, null);
  assert.ok(Object.isFrozen(profile.local));
  assert.ok(Object.isFrozen(profile.local!.args));

  // A `local` kind without its spec fails closed — the executor has
  // nothing to launch.
  expectError(
    { ...baseInstance(), "executor-profiles": [{ name: "default", kind: "local" }] },
    "is required for kind 'local'",
  );
  // ... and never carries both specs.
  expectError(
    {
      ...baseInstance(),
      "executor-profiles": [{
        name: "default",
        kind: "local",
        local: { command: "worker", args: [] },
        oci: { image: "ghcr.io/acme/worker:1" },
      }],
    },
    "must be absent for kind 'local'",
  );
  expectError(
    { ...baseInstance(), "executor-profiles": [{ name: "default", kind: "oci", local: { command: "worker", args: [] } }] },
    "is required for kind 'oci'",
  );
  expectError(
    { ...baseInstance(), "executor-profiles": [{ name: "default", kind: "oci", oci: { image: "ghcr.io/acme/worker:1" }, local: { command: "worker", args: [] } }] },
    "must be absent for kind 'oci'",
  );
  // Kubernetes carries its per-profile facts since #734 — no raw pod
  // infrastructure; deployment facts may inherit from a trusted producer.
  const kubernetesSpec = {
    image: "ghcr.io/acme/pr-reviewer-worker:1.2.3",
    args: ["--worker"],
    namespace: "review-workers",
    "service-account": "pr-reviewer-worker",
    "ttl-seconds-after-finished": 3_600,
    resources: {
      requests: { cpu: "500m", memory: "512Mi" },
      limits: { cpu: "2", memory: "2Gi" },
    },
    volumes: [{
      claim: "pr-reviewer-data",
      "controller-root": "/var/lib/pr-reviewer",
    }],
  };
  const kubernetesOk = validate({
    ...baseInstance(),
    "executor-profiles": [{ name: "k8s", kind: "kubernetes", kubernetes: kubernetesSpec }],
  });
  assert.equal(kubernetesOk.executorProfiles[0]!.local, null);
  assert.equal(kubernetesOk.executorProfiles[0]!.oci, null);
  assert.deepEqual({ ...kubernetesOk.executorProfiles[0]!.kubernetes! }, {
    image: "ghcr.io/acme/pr-reviewer-worker:1.2.3",
    args: ["--worker"],
    namespace: "review-workers",
    serviceAccount: "pr-reviewer-worker",
    ttlSecondsAfterFinished: 3_600,
    resources: {
      requests: { cpu: "500m", memory: "512Mi" },
      limits: { cpu: "2", memory: "2Gi" },
    },
    volumes: [{
      claim: "pr-reviewer-data",
      controllerRoot: "/var/lib/pr-reviewer",
    }],
    podLabels: null,
  });
  assert.ok(Object.isFrozen(kubernetesOk.executorProfiles[0]!.kubernetes));
  assert.ok(Object.isFrozen(kubernetesOk.executorProfiles[0]!.kubernetes!.volumes));
  const inheritedProfile = validate({
    ...baseInstance(),
    "executor-profiles": [{ name: "k8s", kind: "kubernetes", kubernetes: {
      args: [], namespace: "review-workers", "service-account": "pr-reviewer-worker",
      volumes: [{ claim: "data", "controller-root": "/var/lib/data" }],
    } }],
  }).executorProfiles[0]!.kubernetes!;
  assert.equal(inheritedProfile.image, null);
  assert.equal(inheritedProfile.ttlSecondsAfterFinished, null);
  assert.equal(inheritedProfile.resources, null);
  // A kubernetes kind without its spec fails closed — the executor has
  // nothing to build a Job from.
  expectError(
    { ...baseInstance(), "executor-profiles": [{ name: "k8s", kind: "kubernetes" }] },
    "is required for kind 'kubernetes'",
  );
  expectError(
    { ...baseInstance(), "executor-profiles": [{ name: "k8s", kind: "kubernetes", kubernetes: kubernetesSpec, local: { command: "worker", args: [] } }] },
    "must be absent for kind 'kubernetes'",
  );
  expectError(
    { ...baseInstance(), "executor-profiles": [{ name: "k8s", kind: "kubernetes", kubernetes: kubernetesSpec, oci: { image: "ghcr.io/acme/worker:1" } }] },
    "must be absent for kind 'kubernetes'",
  );
  // The other kinds must not carry the kubernetes spec either.
  expectError(
    {
      ...baseInstance(),
      "executor-profiles": [{ name: "default", kind: "local", local: { command: "worker", args: [] }, kubernetes: kubernetesSpec }],
    },
    "must be absent for kind 'local'",
  );
  expectError(
    {
      ...baseInstance(),
      "executor-profiles": [{ name: "default", kind: "oci", oci: { image: "ghcr.io/acme/worker:1" }, kubernetes: kubernetesSpec }],
    },
    "must be absent for kind 'oci'",
  );
});

test("the kubernetes executor spec is a closed set — a PodSpec fragment has nowhere to land", () => {
  const baseKubernetes = {
    image: "ghcr.io/acme/pr-reviewer-worker:1",
    namespace: "review-workers",
    "service-account": "pr-reviewer-worker",
    "ttl-seconds-after-finished": 3_600,
    resources: {
      requests: { cpu: "500m", memory: "512Mi" },
      limits: { cpu: "2", memory: "2Gi" },
    },
    volumes: [{
      claim: "pr-reviewer-data",
      "controller-root": "/var/lib/pr-reviewer",
    }],
  };
  for (const field of [
    "podSpec", "nodeSelector", "hostPath", "command", "tolerations", "affinity",
    "securityContext", "env", "volumeMounts", "containers", "imagePullPolicy",
    "runtimeClassName",
  ] as const) {
    expectError(
      {
        ...baseInstance(),
        "executor-profiles": [{ name: "k8s", kind: "kubernetes", kubernetes: { ...baseKubernetes, [field]: "arbitrary" } }],
      },
      `unsupported field '${field}'`,
    );
  }
});

test("the kubernetes executor spec's fields are grammar-bounded (#734)", () => {
  const baseKubernetes = () => ({
    image: "ghcr.io/acme/pr-reviewer-worker:1",
    namespace: "review-workers",
    "service-account": "pr-reviewer-worker",
    "ttl-seconds-after-finished": 3_600,
    resources: {
      requests: { cpu: "500m", memory: "512Mi" },
      limits: { cpu: "2", memory: "2Gi" },
    },
    volumes: [{
      claim: "pr-reviewer-data",
      "controller-root": "/var/lib/pr-reviewer",
    }],
  });
  const broken = (label: string, mutate: (spec: ReturnType<typeof baseKubernetes>) => unknown, why: string) => {
    const spec = baseKubernetes();
    const result = mutate(spec);
    expectError(
      { ...baseInstance(), "executor-profiles": [{ name: "k8s", kind: "kubernetes", kubernetes: result }] },
      why,
    );
  };
  // image grammar (shared with oci).
  broken("image", (spec) => ({ ...spec, image: "Not An Image Ref" }), "must be an image reference");
  // namespace / service-account / claim: DNS-1123 labels.
  broken("namespace", (spec) => ({ ...spec, namespace: "Review_Workers" }), "DNS-1123");
  broken("namespace", (spec) => ({ ...spec, namespace: "-workers" }), "DNS-1123");
  broken("service-account", (spec) => ({ ...spec, "service-account": "Default" }), "DNS-1123");
  broken("volumes", (spec) => ({ ...spec, volumes: [{ ...spec.volumes[0], claim: "Bad_Claim" }] }), "DNS-1123");
  // ttl: bounded positive integer.
  broken("ttl", (spec) => ({ ...spec, "ttl-seconds-after-finished": 0 }), "must be between 1 and 604800");
  broken("ttl", (spec) => ({ ...spec, "ttl-seconds-after-finished": 604_801 }), "must be between 1 and 604800");
  // resources: required, quantity grammar.
  broken("resources", (spec) => ({ ...spec, resources: null }), "must be a mapping");
  broken("cpu", (spec) => ({
    ...spec,
    resources: { requests: { cpu: "fast", memory: "512Mi" }, limits: { cpu: "2", memory: "2Gi" } },
  }), "must be a resource quantity");
  broken("memory", (spec) => ({
    ...spec,
    resources: { requests: { cpu: "500m", memory: "lots" }, limits: { cpu: "2", memory: "2Gi" } },
  }), "must be a resource quantity");
  broken("limits", (spec) => ({
    ...spec,
    resources: { requests: { cpu: "500m", memory: "512Mi" } },
  }), "must be a mapping");
  // args: single argv elements only.
  broken("args", (spec) => ({ ...spec, args: ["a | b"] }), "single argv element");
  // volumes: 1..8, absolute non-root paths, no overlaps.
  broken("volumes", (spec) => ({ ...spec, volumes: [] }), "must have at least 1 entry");
  broken("volumes", (spec) => ({
    ...spec,
    volumes: [
      ...spec.volumes,
      { claim: "other", "controller-root": "/var/lib/pr-reviewer/runs" },
    ],
  }), "overlapping controller roots");
  broken("root", (spec) => ({
    ...spec,
    volumes: [{ ...spec.volumes[0], "controller-root": "var/lib" }],
  }), "must be an absolute path");
  broken("root-slash", (spec) => ({
    ...spec,
    volumes: [{ ...spec.volumes[0], "controller-root": "/" }],
  }), "must not be the filesystem root");
  assert.equal(validate({ ...baseInstance(), "executor-profiles": [{ name: "k8s", kind: "kubernetes", kubernetes: { ...baseKubernetes(), volumes: undefined } }] }).executorProfiles[0]!.kubernetes!.volumes, null);
});

test("deployment defaults parse bounded image, TTL, and resources and resolve as explicit profile overrides", () => {
  const defaults = parseKubernetesDeploymentDefaults(JSON.stringify({
    image: "ghcr.io/acme/worker:1",
    ttlSecondsAfterFinished: 1800,
    resources: { requests: { cpu: "500m", memory: "512Mi" }, limits: { cpu: "2", memory: "2Gi" } },
  }));
  assert.equal(parseKubernetesDeploymentDefaults("{}").image, null);
  assert.deepEqual(defaults.resources?.requests, { cpu: "500m", memory: "512Mi" });
  for (const text of ["[]", "not json", '{"extra":1}', '{"image":"Bad Image"}', '{"resources":{"requests":{"cpu":"fast","memory":"1Gi"},"limits":{"cpu":"1","memory":"1Gi"}}}']) {
    assert.throws(() => parseKubernetesDeploymentDefaults(text), /Kubernetes deployment defaults/);
  }
  const profile = validate({ ...baseInstance(), "executor-profiles": [{ name: "k8s", kind: "kubernetes", kubernetes: {
    namespace: "review-workers", "service-account": "worker", volumes: [{ claim: "data", "controller-root": "/data" }],
  } }] }).executorProfiles[0]!.kubernetes!;
  const resolved = resolveKubernetesExecutorSpec(profile, defaults, "k8s", null);
  assert.equal(resolved.image, defaults.image);
  assert.equal(resolved.ttlSecondsAfterFinished, 1800);
  assert.throws(() => resolveKubernetesExecutorSpec(profile, parseKubernetesDeploymentDefaults("{}"), "k8s-jobs", null), /executor profile 'k8s-jobs'.*image/);
  const override = {
    ...profile,
    image: "ghcr.io/acme/override:2",
    ttlSecondsAfterFinished: 2400,
    resources: { requests: { cpu: "1", memory: "1Gi" }, limits: { cpu: "3", memory: "3Gi" } },
  };
  const resolvedOverride = resolveKubernetesExecutorSpec(override, defaults, "k8s", null);
  assert.equal(resolvedOverride.image, override.image);
  assert.equal(resolvedOverride.ttlSecondsAfterFinished, override.ttlSecondsAfterFinished);
  assert.deepEqual(resolvedOverride.resources, override.resources);

  const independentlyResolved = validate({
    ...baseInstance(),
    "executor-profiles": [
      { name: "explicit", kind: "kubernetes", kubernetes: {
        image: "ghcr.io/acme/explicit:1",
        args: [], namespace: "review-workers", "service-account": "worker",
        "ttl-seconds-after-finished": 900,
        resources: { requests: { cpu: "1", memory: "1Gi" }, limits: { cpu: "2", memory: "2Gi" } },
        volumes: [{ claim: "explicit-data", "controller-root": "/var/lib/explicit" }],
      } },
      { name: "inherited", kind: "kubernetes", kubernetes: {
        args: [], namespace: "review-workers", "service-account": "worker",
        volumes: [{ claim: "inherited-data", "controller-root": "/var/lib/inherited" }],
      } },
    ],
  }).executorProfiles;
  const explicitResolved = resolveKubernetesExecutorSpec(independentlyResolved[0]!.kubernetes!, defaults, "explicit", null);
  const inheritedResolved = resolveKubernetesExecutorSpec(independentlyResolved[1]!.kubernetes!, defaults, "inherited", null);
  assert.equal(explicitResolved.image, "ghcr.io/acme/explicit:1");
  assert.equal(explicitResolved.ttlSecondsAfterFinished, 900);
  assert.deepEqual(explicitResolved.resources?.requests, { cpu: "1", memory: "1Gi" });
  assert.equal(inheritedResolved.image, defaults.image);
  assert.equal(inheritedResolved.ttlSecondsAfterFinished, defaults.ttlSecondsAfterFinished);
  assert.deepEqual(inheritedResolved.resources, defaults.resources);
});

test("chart-derived shared volumes parse bounded mappings and resolve only when profile volumes are omitted", () => {
  const defaults = parseKubernetesDeploymentDefaults(JSON.stringify({ image: "ghcr.io/acme/worker:1", ttlSecondsAfterFinished: 1800, resources: { requests: { cpu: "500m", memory: "512Mi" }, limits: { cpu: "2", memory: "2Gi" } } }));
  const shared = parseKubernetesSharedVolumes(JSON.stringify([
    { claim: "runs", controllerRoot: "/var/lib/runs" },
    { claim: "cache", controllerRoot: "/var/lib/cache" },
  ]));
  assert.equal(Object.isFrozen(shared), true);
  assert.equal(Object.isFrozen(shared[0]), true);
  const omitted = validate({ ...baseInstance(), "executor-profiles": [{ name: "k8s", kind: "kubernetes", kubernetes: {
    namespace: "review-workers", "service-account": "worker",
  } }] }).executorProfiles[0]!.kubernetes!;
  assert.equal(omitted.volumes, null);
  assert.equal(resolveKubernetesExecutorSpec(omitted, defaults, "k8s", shared).volumes, shared);
  assert.throws(() => resolveKubernetesExecutorSpec(omitted, defaults, "k8s", null), /neither the profile nor the chart-derived shared volumes provide them/);
  const declared = validate({ ...baseInstance(), "executor-profiles": [{ name: "k8s", kind: "kubernetes", kubernetes: {
    namespace: "review-workers", "service-account": "worker", volumes: [{ claim: "own", "controller-root": "/own" }],
  } }] }).executorProfiles[0]!.kubernetes!;
  assert.equal(resolveKubernetesExecutorSpec(declared, defaults, "k8s", shared).volumes, declared.volumes);
  for (const text of ["not json", "{}", "[]", '[{"claim":"runs","controllerRoot":"/runs","extra":true}]', '[{"controllerRoot":"/runs"}]', JSON.stringify(Array.from({ length: 9 }, (_, i) => ({ claim: `c${i}`, controllerRoot: `/r${i}` }))), '[{"claim":"a","controllerRoot":"/data"},{"claim":"b","controllerRoot":"/data/child"}]', '[{"claim":"a","controllerRoot":"/"}]']) {
    assert.throws(() => parseKubernetesSharedVolumes(text), /Kubernetes shared volume mappings/);
  }
});

test("the kubernetes spec's optional runtime-class-name is a DNS-1123 label pin (#1422)", () => {
  const baseKubernetes = () => ({
    image: "ghcr.io/acme/pr-reviewer-worker:1",
    namespace: "review-workers",
    "service-account": "pr-reviewer-worker",
    "ttl-seconds-after-finished": 3_600,
    resources: {
      requests: { cpu: "500m", memory: "512Mi" },
      limits: { cpu: "2", memory: "2Gi" },
    },
    volumes: [{
      claim: "pr-reviewer-data",
      "controller-root": "/var/lib/pr-reviewer",
    }],
  });
  // A valid DNS-1123 label is accepted and carried through.
  const pinned = validate({
    ...baseInstance(),
    "executor-profiles": [{ name: "k8s", kind: "kubernetes", kubernetes: { ...baseKubernetes(), "runtime-class-name": "gvisor" } }],
  });
  assert.equal(pinned.executorProfiles[0]!.kubernetes!.runtimeClassName, "gvisor");
  // Absent means absent: no runtimeClassName key exists at all, so the
  // executor can never emit one for an unpinned spec.
  const unpinned = validate({
    ...baseInstance(),
    "executor-profiles": [{ name: "k8s", kind: "kubernetes", kubernetes: baseKubernetes() }],
  });
  assert.equal("runtimeClassName" in unpinned.executorProfiles[0]!.kubernetes!, false);
  // Invalid strings fail closed (grammar shared with namespace /
  // service-account / claim).
  for (const [value, why] of [
    ["Gvisor", "DNS-1123"],
    ["-gvisor", "DNS-1123"],
    ["gvisor-", "DNS-1123"],
    ["g_visor", "DNS-1123"],
    ["a".repeat(64), "DNS-1123"],
    ["", "non-empty string"],
    [42, "non-empty string"],
  ] as const) {
    expectError(
      {
        ...baseInstance(),
        "executor-profiles": [{ name: "k8s", kind: "kubernetes", kubernetes: { ...baseKubernetes(), "runtime-class-name": value } }],
      },
      why,
    );
  }
});

test("the kubernetes spec's pod labels validate the label grammar, reserved keys, and the cap", () => {
  const baseKubernetes = () => ({
    image: "ghcr.io/acme/pr-reviewer-worker:1",
    namespace: "review-workers",
    "service-account": "pr-reviewer-worker",
    "ttl-seconds-after-finished": 3_600,
    resources: {
      requests: { cpu: "500m", memory: "512Mi" },
      limits: { cpu: "2", memory: "2Gi" },
    },
    volumes: [{
      claim: "pr-reviewer-data",
      "controller-root": "/var/lib/pr-reviewer",
    }],
  });
  const withLabels = (labels: unknown) => validate({
    ...baseInstance(),
    "executor-profiles": [{ name: "k8s", kind: "kubernetes", kubernetes: { ...baseKubernetes(), "pod-labels": labels } }],
  }).executorProfiles[0]!.kubernetes!;
  // Valid passthrough: the frozen map lands on the profile verbatim.
  const labeled = withLabels({ team: "platform", "app.example.com/tier": "review" });
  assert.deepEqual(labeled.podLabels, { team: "platform", "app.example.com/tier": "review" });
  assert.ok(Object.isFrozen(labeled.podLabels));
  // An empty value is valid (the API server accepts it): it parses and stays.
  assert.deepEqual(withLabels({ team: "" }).podLabels, { team: "" });
  // Absent or empty is null; a present block wins whole-value, it never merges.
  assert.equal(validate({ ...baseInstance(), "executor-profiles": [{ name: "k8s", kind: "kubernetes", kubernetes: baseKubernetes() }] }).executorProfiles[0]!.kubernetes!.podLabels, null);
  assert.equal(withLabels({}).podLabels, null);
  // The camelCase chart spelling is not a profile field; unknown-field rejection stays intact.
  expectError(
    { ...baseInstance(), "executor-profiles": [{ name: "k8s", kind: "kubernetes", kubernetes: { ...baseKubernetes(), podLabels: { team: "x" } } }] },
    "unsupported field 'podLabels'",
  );
  // Hostile VALUES fail closed: whitespace, punctuation, non-string, over-cap.
  for (const [value, fragment] of [
    ["a b", "must be a Kubernetes label value"],
    ["UPPER ok?", "must be a Kubernetes label value"],
    ["ok?", "must be a Kubernetes label value"],
    ["-lead", "must be a Kubernetes label value"],
    ["trail-", "must be a Kubernetes label value"],
    [42, "must be a string"],
    [null, "must be a string"],
    ["a".repeat(64), "must be at most 63 characters"],
  ] as const) {
    expectError(
      { ...baseInstance(), "executor-profiles": [{ name: "k8s", kind: "kubernetes", kubernetes: { ...baseKubernetes(), "pod-labels": { team: value } } }] },
      fragment,
    );
  }
  // Hostile KEYS fail closed: grammar, length, reserved identity.
  for (const [key, fragment] of [
    ["Bad Key", "must be a qualified label key"],
    ["-lead", "must be a qualified label key"],
    ["trail-", "must be a qualified label key"],
    ["UPPER/ok", "must be a qualified label key"],
    ["a//b", "must be a qualified label key"],
    [".lead", "must be a qualified label key"],
    ["x".repeat(254), "must be at most 253 characters"],
    [`example.com/${"a".repeat(64)}`, "name segment must be at most 63 characters"],
  ] as const) {
    expectError(
      { ...baseInstance(), "executor-profiles": [{ name: "k8s", kind: "kubernetes", kubernetes: { ...baseKubernetes(), "pod-labels": { [key]: "v" } } }] },
      fragment,
    );
  }
  // Every reserved key is refused at ANY value — including the identity
  // labels themselves and the whole pr-reviewer.io/ prefix.
  for (const key of [
    "app.kubernetes.io/managed-by", "app.kubernetes.io/name", "app.kubernetes.io/instance",
    "app.kubernetes.io/controller", "helm.sh/chart",
    "batch.kubernetes.io/controller-uid", "batch.kubernetes.io/job-name",
    "controller-uid", "job-name",
    "pr-reviewer.io/job-hash", "pr-reviewer.io/run-hash", "pr-reviewer.io/anything",
  ]) {
    expectError(
      { ...baseInstance(), "executor-profiles": [{ name: "k8s", kind: "kubernetes", kubernetes: { ...baseKubernetes(), "pod-labels": { [key]: "v" } } }] },
      "reserved for the product's own identity labels",
    );
  }
  // The cap: 17 entries refuse, 16 pass.
  const entries = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${i}`, "v"]));
  expectError(
    { ...baseInstance(), "executor-profiles": [{ name: "k8s", kind: "kubernetes", kubernetes: { ...baseKubernetes(), "pod-labels": entries(17) } }] },
    "must have at most 16 entries",
  );
  assert.ok(withLabels(entries(16)).podLabels !== null);
});

test("deployment defaults carry pod labels with the same grammar and resolve whole-value", () => {
  const defaults = parseKubernetesDeploymentDefaults(JSON.stringify({
    image: "ghcr.io/acme/worker:1",
    ttlSecondsAfterFinished: 1800,
    resources: { requests: { cpu: "500m", memory: "512Mi" }, limits: { cpu: "2", memory: "2Gi" } },
    podLabels: { team: "platform" },
  }));
  assert.deepEqual(defaults.podLabels, { team: "platform" });
  assert.ok(Object.isFrozen(defaults.podLabels));
  assert.equal(parseKubernetesDeploymentDefaults("{}").podLabels, null);
  // An empty value is valid: it parses and stays.
  assert.deepEqual(parseKubernetesDeploymentDefaults('{"podLabels":{"team":""}}').podLabels, { team: "" });
  for (const text of [
    '{"podLabels":{"app.kubernetes.io/managed-by":"x"}}',
    '{"podLabels":{"pr-reviewer.io/job-hash":"x"}}',
    '{"podLabels":{"job-name":"x"}}',
    '{"podLabels":{"batch.kubernetes.io/controller-uid":"x"}}',
    '{"podLabels":{"team":"a b"}}',
    '{"podLabels":{"Bad Key":"v"}}',
    '{"podLabels":{"team":42}}',
    '{"podLabels":[]}',
    JSON.stringify({ podLabels: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, "v"])) }),
  ]) {
    assert.throws(() => parseKubernetesDeploymentDefaults(text), /Kubernetes deployment defaults/);
  }
  // Whole-value resolution: the present profile block wins, else the defaults, else null.
  const profileOf = (labels: Record<string, string> | undefined) => validate({
    ...baseInstance(),
    "executor-profiles": [{ name: "k8s", kind: "kubernetes", kubernetes: labels === undefined
      ? {
        image: "ghcr.io/acme/pr-reviewer-worker:1",
        namespace: "review-workers",
        "service-account": "pr-reviewer-worker",
        "ttl-seconds-after-finished": 3_600,
        resources: { requests: { cpu: "500m", memory: "512Mi" }, limits: { cpu: "2", memory: "2Gi" } },
        volumes: [{ claim: "pr-reviewer-data", "controller-root": "/var/lib/pr-reviewer" }],
      }
      : {
        image: "ghcr.io/acme/pr-reviewer-worker:1",
        namespace: "review-workers",
        "service-account": "pr-reviewer-worker",
        "ttl-seconds-after-finished": 3_600,
        resources: { requests: { cpu: "500m", memory: "512Mi" }, limits: { cpu: "2", memory: "2Gi" } },
        volumes: [{ claim: "pr-reviewer-data", "controller-root": "/var/lib/pr-reviewer" }],
        "pod-labels": labels,
      } }],
  }).executorProfiles[0]!.kubernetes!;
  const otherDefaults = parseKubernetesDeploymentDefaults(JSON.stringify({ podLabels: { other: "defaults" } }));
  assert.deepEqual(resolveKubernetesExecutorSpec(profileOf({ team: "profile" }), defaults, "k8s", null).podLabels, { team: "profile" });
  assert.deepEqual(resolveKubernetesExecutorSpec(profileOf({ team: "profile" }), otherDefaults, "k8s", null).podLabels, { team: "profile" });
  assert.deepEqual(resolveKubernetesExecutorSpec(profileOf(undefined), defaults, "k8s", null).podLabels, { team: "platform" });
  assert.equal(resolveKubernetesExecutorSpec(profileOf(undefined), parseKubernetesDeploymentDefaults("{}"), "k8s", null).podLabels, null);
});

test("local executor specs are bounded single argv elements, not shell lines", () => {
  const spec = { command: "worker", args: ["--flag"] };
  for (const [value, why] of [
    ["sh -c 'rm -rf /' && echo pwned", "single argv element"],
    ["worker | exfiltrate", "single argv element"],
    ["worker > /etc/passwd", "single argv element"],
    ["worker; evil", "single argv element"],
    ["worker < input", "single argv element"],
    ["worker `cmd`", "single argv element"],
    ["worker $HOME", "single argv element"],
    ["", "non-empty string"],
  ] as const) {
    expectError(
      { ...baseInstance(), "executor-profiles": [{ name: "default", kind: "local", local: { ...spec, command: value } }] },
      why,
    );
    expectError(
      { ...baseInstance(), "executor-profiles": [{ name: "default", kind: "local", local: { ...spec, args: [value] } }] },
      why,
    );
  }
  // NUL is a control character and is refused like any other.
  expectError(
    { ...baseInstance(), "executor-profiles": [{ name: "default", kind: "local", local: { ...spec, command: "bad\u0000cmd" } }] },
    "control characters",
  );
  expectError(
    {
      ...baseInstance(),
      "executor-profiles": [{
        name: "default",
        kind: "local",
        local: { command: "worker", args: Array.from({ length: 33 }, (_, i) => `arg-${i}`) },
      }],
    },
    "must have at most 32 entries",
  );
  // Unknown keys inside a spec are rejected like everywhere else.
  expectError(
    {
      ...baseInstance(),
      "executor-profiles": [{
        name: "default",
        kind: "local",
        local: { command: "worker", args: [], hostPath: "/etc" },
      }],
    },
    "unsupported field 'hostPath'",
  );
});

test("oci executor specs accept only bounded image references", () => {
  for (const image of [
    "ghcr.io/acme/review-worker:1",
    "review-worker",
    "team/worker@sha256:" + "a".repeat(64),
  ]) {
    const ok = validate({
      ...baseInstance(),
      "executor-profiles": [{ name: "default", kind: "oci", oci: { image } }],
    });
    assert.equal(ok.executorProfiles[0]!.oci!.image, image);
  }
  for (const [image, why] of [
    ["GHCR.io/acme/worker", "must be an image reference"],
    ["acme/worker:latest extra", "must be an image reference"],
    ["acme/worker:Bad_Tag", "must be an image reference"],
    // The bounded v1 grammar keeps registry ports out; #734 may widen it
    // as a versioned change, never by loosening in place.
    ["registry.internal:5000/team/worker", "must be an image reference"],
    ["", "non-empty string"],
  ] as const) {
    expectError(
      { ...baseInstance(), "executor-profiles": [{ name: "default", kind: "oci", oci: { image } }] },
      why,
    );
  }
  expectError(
    { ...baseInstance(), "executor-profiles": [{ name: "default", kind: "oci", oci: { image: `ghcr.io/a/${"x".repeat(600)}` } }] },
    "must be at most 512 characters",
  );
  expectError(
    { ...baseInstance(), "executor-profiles": [{ name: "default", kind: "oci", oci: { image: "acme/worker", tag: "1" } }] },
    "unsupported field 'tag'",
  );
});

test("unknown-profile-policy is explicit and bounded", () => {
  assert.equal(validate(baseInstance()).unknownProfilePolicy, "reject");
  assert.equal(validate({ ...baseInstance(), "unknown-profile-policy": "fallback_default" }).unknownProfilePolicy, "fallback_default");
  expectError({ ...baseInstance(), "unknown-profile-policy": "invent" }, "must be 'reject' or 'fallback_default'");
});

test("#1926: review-delivery-mode is a closed set and defaults to sticky_comment", () => {
  assert.equal(validate(baseInstance()).reviewDeliveryMode, "sticky_comment");
  assert.equal(
    validate({ ...baseInstance(), "review-delivery-mode": "review_verdict" }).reviewDeliveryMode,
    "review_verdict",
  );
  expectError(
    { ...baseInstance(), "review-delivery-mode": "invent" },
    "must be 'sticky_comment' or 'review_verdict'",
  );
  expectError({ ...baseInstance(), "review-delivery-mode": true }, "must be 'sticky_comment' or 'review_verdict'");
});

test("#1941: review_verdict is refused for a GitLab instance; sticky_comment stays supported", () => {
  // GitLab's native review adapter ignores commit_id, so the verdict route
  // cannot guarantee exact-head integrity there: the config boundary
  // refuses the mode instead of ever composing an unbound native review.
  expectError(
    { ...baseInstance(), forges: forge("gitlab"), "review-delivery-mode": "review_verdict" },
    "exact-head integrity",
  );
  // The same instance keeps the default and the explicit sticky mode.
  assert.equal(validate({ ...baseInstance(), forges: forge("gitlab") }).reviewDeliveryMode, "sticky_comment");
  assert.equal(
    validate({ ...baseInstance(), forges: forge("gitlab"), "review-delivery-mode": "sticky_comment" }).reviewDeliveryMode,
    "sticky_comment",
  );
  // GitHub/Forgejo publication semantics are unchanged: review_verdict
  // stays valid, and `gitea` is the Forgejo wire family, not GitLab.
  assert.equal(
    validate({ ...baseInstance(), forges: forge("github"), "review-delivery-mode": "review_verdict" }).reviewDeliveryMode,
    "review_verdict",
  );
  assert.equal(
    validate({ ...baseInstance(), forges: forge("forgejo"), "review-delivery-mode": "review_verdict" }).reviewDeliveryMode,
    "review_verdict",
  );
  assert.equal(
    validate({ ...baseInstance(), forges: forge("gitea"), "review-delivery-mode": "review_verdict" }).reviewDeliveryMode,
    "review_verdict",
  );
});

test("reviewer defaults may only set the repo-configurable envelope, with contract-valid values", () => {
  const ok = validate({ ...baseInstance(), "reviewer-defaults": { "inline-findings-max": 5, "review-verbosity": "concise" } });
  assert.deepEqual({ ...ok.reviewerDefaults }, { "inline-findings-max": "5", "review-verbosity": "concise" });
  // Endpoints/models are operator profile territory, never reviewer defaults.
  expectError({ ...baseInstance(), "reviewer-defaults": { "ai-model": "other" } }, "not a repo-configurable input");
  // Secrets are structurally excluded from repo-configurable inputs.
  expectError({ ...baseInstance(), "reviewer-defaults": { "github-token": "stolen" } }, "not a repo-configurable input");
  expectError({ ...baseInstance(), "reviewer-defaults": { "inline-findings-max": "nope" } }, "must be an integer");
});

test("adoption policy validates modes, identities, and bounds", () => {
  const ok = validate({
    ...baseInstance(),
    adoption: { mode: "allowlist", allowlist: ["owner/repo"], denylist: ["other/repo"], "discovered-default": "adopt" },
  });
  assert.deepEqual([...ok.adoption.allowlist], ["owner/repo"]);
  assert.equal(ok.adoption.discoveredDefault, "adopt");
  expectError({ ...baseInstance(), adoption: { mode: "everything" } }, "must be 'all_allowed'");
  expectError({ ...baseInstance(), adoption: { mode: "allowlist", allowlist: ["a/.."] } }, "repository identity");
  expectError({ ...baseInstance(), adoption: { mode: "allowlist", allowlist: ["./repo"] } }, "repository identity");
  expectError({ ...baseInstance(), adoption: { mode: "allowlist", allowlist: ["owner/repo", "owner/repo"] } }, "duplicate identities");
  expectError({ ...baseInstance(), adoption: { mode: "allowlist", "discovered-default": "maybe" } }, "must be 'adopt' or 'skip'");
});

test("adoption list entries are case-canonicalized at validation (#1783)", () => {
  const ok = validate({
    ...baseInstance(),
    adoption: { mode: "allowlist", allowlist: ["MyOrg/Repo", "a/B"], denylist: ["X/y"], "discovered-default": "adopt" },
  });
  // Forge events carry lowercased identities (normalizeRepoFullName); the
  // stored policy must compare equal to them without decideAdoption changes.
  assert.deepEqual([...ok.adoption.allowlist], ["myorg/repo", "a/b"]);
  assert.deepEqual([...ok.adoption.denylist], ["x/y"]);
  // Duplicate detection runs on the canonical forms, not the raw spellings.
  expectError({ ...baseInstance(), adoption: { mode: "allowlist", allowlist: ["MyOrg/repo", "myorg/Repo"] } }, "duplicate identities");
  expectError({ ...baseInstance(), adoption: { mode: "allowlist", denylist: ["Owner/Repo", "owner/repo"] } }, "duplicate identities");
});

function forge(kind: "github" | "forgejo" | "gitea" | "gitlab"): Record<string, unknown>[] {
  return [{ name: "primary", kind, endpoint: "https://forge.internal", credential: "forge-ref" }];
}

test("adoption lists accept nested GitLab project paths and still refuse malformed ones (#1810)", () => {
  const ok = validate({
    ...baseInstance(),
    // Nested identities are only adoptable on an instance whose declared forge
    // can produce them; the controller serves exactly one platform per
    // instance, so the grammar is checked against the declared family.
    forges: forge("gitlab"),
    adoption: {
      mode: "allowlist",
      allowlist: ["Group/Project", "Ops/Platform/Svc", "a/b/c/d"],
      denylist: ["Legacy/Old/Repo"],
      "discovered-default": "adopt",
    },
  });
  // A nested path is accepted and lowercased to the exact form a GitLab event
  // identity carries, so decideAdoption's exact-equality match needs no change.
  assert.deepEqual([...ok.adoption.allowlist], ["group/project", "ops/platform/svc", "a/b/c/d"]);
  assert.deepEqual([...ok.adoption.denylist], ["legacy/old/repo"]);
  // The stored canonical form IS normalizeGitLabProjectPath of the same input.
  assert.deepEqual(
    [...ok.adoption.allowlist],
    ["Group/Project", "Ops/Platform/Svc", "a/b/c/d"].map(normalizeGitLabProjectPath),
  );
  // A stored nested entry matches the lowercased event identity end to end.
  const repo = (identity: string) => ({ identity, operatorOptedIn: false, operatorOptedOut: false, repositoryConfigEnabled: null });
  assert.equal(decideAdoption(ok.adoption, repo("ops/platform/svc")).state, "enabled");
  assert.equal(decideAdoption(ok.adoption, repo("group/other")).state, "discovered");
  assert.equal(decideAdoption({ ...ok.adoption, mode: "all_allowed" }, repo("legacy/old/repo")).state, "disabled");
  // Duplicate detection runs on canonical nested forms, not raw spellings.
  expectError({ ...baseInstance(), forges: forge("gitlab"), adoption: { mode: "allowlist", allowlist: ["Ops/Platform/Svc", "ops/PLATFORM/svc"] } }, "duplicate identities");
  // Surrounding whitespace canonicalizes to the trimmed identity instead of
  // erroring (#1810 review): the normalizer trims like every identity normalizer
  // does, and the entry still compares equal to the event identity.
  const padded = validate({
    ...baseInstance(),
    adoption: { mode: "allowlist", allowlist: ["  a/b  ", " Group/Project ", "\u00a0c/d\u00a0"] },
  });
  assert.deepEqual([...padded.adoption.allowlist], ["a/b", "group/project", "c/d"]);
  // Trimming feeds duplicate detection: the padded spelling IS the identity.
  expectError({ ...baseInstance(), adoption: { mode: "allowlist", allowlist: [" a/b ", "a/b"] } }, "duplicate identities");
  // Control-character whitespace never reaches the trim: the string boundary
  // that every config string passes refuses it first.
  expectError({ ...baseInstance(), adoption: { mode: "allowlist", allowlist: ["\ta/b"] } }, "control characters");
  // Malformed nested candidates stay refused by the same grammar.
  for (const bad of ["repo", "a//b", "a/b/", "/a/b", "a/../b", "a/./b", "a/b c"]) {
    expectError({ ...baseInstance(), adoption: { mode: "allowlist", allowlist: [bad] } }, "repository identity");
  }
  // The rejection message describes the widened grammar, not owner/name only.
  assert.throws(
    () => validate({ ...baseInstance(), adoption: { mode: "allowlist", allowlist: ["repo"] } }),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      return message.includes("nested") && !message.includes("must be an 'owner/name' repository identity");
    },
  );
});

test("nested adoption entries are refused unless a GitLab-family forge is declared (#1810 review)", () => {
  // A nested path can equal only a GitLab event identity, and the controller
  // serves exactly one platform per instance, so elsewhere it is dead
  // configuration the pre-#1810 grammar refused and this one must keep refusing.
  expectError({ ...baseInstance(), adoption: { mode: "allowlist", allowlist: ["ops/platform/svc"] } }, "declare a 'gitlab' forge");
  expectError({ ...baseInstance(), forges: forge("github"), adoption: { mode: "allowlist", allowlist: ["ops/platform/svc"] } }, "declare a 'gitlab' forge");
  expectError({ ...baseInstance(), forges: forge("forgejo"), adoption: { mode: "allowlist", denylist: ["ops/platform/svc"] } }, "declare a 'gitlab' forge");
  // Gitea is served by the Forgejo family (flat owner/name), so it refuses too.
  expectError({ ...baseInstance(), forges: forge("gitea"), adoption: { mode: "allowlist", allowlist: ["ops/platform/svc"] } }, "declare a 'gitlab' forge");
  // It is a policy refusal on the entry index, not a grammar rejection.
  assert.throws(
    () => validate({ ...baseInstance(), forges: forge("github"), adoption: { mode: "allowlist", allowlist: ["ops/platform/svc"] } }),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      return message.includes("match only GitLab events") && message.includes("instance config.adoption.allowlist[0]");
    },
  );
  // Two-segment entries are unaffected on every platform.
  const ok = validate({ ...baseInstance(), forges: forge("github"), adoption: { mode: "allowlist", allowlist: ["owner/repo"], denylist: ["other/repo"] } });
  assert.deepEqual([...ok.adoption.allowlist], ["owner/repo"]);
  assert.deepEqual([...ok.adoption.denylist], ["other/repo"]);
});

test("the config layer never depends on the event layer (#1810)", () => {
  // `src/platform/repo-identity.ts` records that the identity canonicalizers
  // live in the platform seam precisely so this direction stays one-way.
  const offenders = readdirSync("src/config")
    .filter((name) => name.endsWith(".ts"))
    .filter((name) => readFileSync(`src/config/${name}`, "utf8").includes('from "../events/'));
  assert.deepEqual(offenders, []);
});

test("queue and storage are bounded", () => {
  expectError({ ...baseInstance(), queue: { "max-concurrent-reviews": 0 } }, "must be between 1 and 256");
  expectError({ ...baseInstance(), queue: { "max-concurrent-reviews": 257 } }, "must be between 1 and 256");
  const ok = validate({ ...baseInstance(), storage: { "state-path": "/var/lib/pr-reviewer", "workspace-cache-path": "/var/cache/pr-reviewer" } });
  assert.equal(ok.storage.statePath, "/var/lib/pr-reviewer");
  assert.throws(() => validate({ ...baseInstance(), storage: { "state-path": "bad\u0000path" } }), /control characters/);
});

test("a gitea forge integration validates and carries its identity kind (#1682)", () => {
  const ok = validate({
    ...baseInstance(),
    forges: [{ name: "lab", kind: "gitea", endpoint: "https://gitea.internal", credential: "gitea-ref" }],
  });
  assert.equal(ok.forges.length, 1);
  assert.equal(ok.forges[0]!.name, "lab");
  assert.equal(ok.forges[0]!.kind, "gitea");
  assert.equal(ok.forges[0]!.endpoint, "https://gitea.internal");
  assert.equal(ok.forges[0]!.credential, "gitea-ref");
  // Frozen like every other validated structure.
  assert.ok(Object.isFrozen(ok.forges));
  assert.ok(Object.isFrozen(ok.forges[0]));
  assert.throws(() => {
    (ok.forges[0] as unknown as { kind: string }).kind = "github";
  });
});

test("a gitlab forge integration validates and keeps its own family (#740)", () => {
  const ok = validate({
    ...baseInstance(),
    forges: [{ name: "gl", kind: "gitlab", endpoint: "https://gitlab.internal", credential: "gitlab-ref" }],
  });
  assert.equal(ok.forges[0]!.kind, "gitlab");
  // GitLab is its own wire family, never folded into the Forgejo one.
  assert.equal(forgeFamily(ok.forges[0]!.kind), "gitlab");
});

test("an unknown forge kind is rejected with the closed-set message (#1682)", () => {
  expectError(
    { ...baseInstance(), forges: [{ name: "lab", kind: "stash", endpoint: "https://stash.internal", credential: "ref" }] },
    "must be 'github', 'forgejo', 'gitea', or 'gitlab'",
  );
});
