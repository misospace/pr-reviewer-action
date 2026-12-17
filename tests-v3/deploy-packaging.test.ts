/** #738 Phase B structural gates for the self-hosted packaging: the OCI
 * images and the Helm chart are locked to the runtime's contracts
 * WITHOUT helm being available in the test environment — YAML is parsed
 * with the `yaml` package and the Dockerfile/chart templates are
 * regex-scanned. CI (`.github/workflows/charts.yaml`) runs the real
 * `helm dependency build`/`lint`/`template`/kubeconform battery. */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, chmodSync, existsSync, rmSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parse } from "yaml";
import { parseKubernetesDeploymentDefaults, parseKubernetesSharedVolumes } from "../src/config/instance-config.js";

function read(path: string): string {
  return readFileSync(path, "utf8");
}

interface ChartYaml {
  apiVersion: string;
  name: string;
  version: string;
  appVersion: string;
  dependencies: { name: string; repository: string; version: string }[];
}

/** The chart's env names for the controller, extracted from the env
 * helper template (the single place the wiring lives). */
function chartControllerEnvNames(): string[] {
  const template = read("deploy/charts/pr-reviewer/templates/_helpers.tpl");
  const names: string[] = [];
  for (const match of template.matchAll(/- name: (PR_REVIEWER_[A-Z0-9_]+|FORGEJO_TOKEN)\n/g)) {
    if (!names.includes(match[1]!)) names.push(match[1]!);
  }
  return names.sort();
}

const DOCKERFILE = "deploy/images/Dockerfile";

test("chart dependency: bjw-s common pinned to an exact version", () => {
  const chart = parse(read("deploy/charts/pr-reviewer/Chart.yaml")) as ChartYaml;
  assert.equal(chart.apiVersion, "v2");
  assert.equal(chart.name, "pr-reviewer");
  const common = chart.dependencies.filter((dep) => dep.name === "common");
  assert.equal(common.length, 1);
  // Exact stable pin only: ranges, wildcards, and prereleases fail closed. The
  // version itself stays unfrozen — a concrete bump is reviewed on the bump PR,
  // so Renovate goes green without a manual pin re-sync.
  assert.match(common[0]!.version, /^\d+\.\d+\.\d+$/);
  assert.equal(common[0]!.repository, "https://bjw-s-labs.github.io/helm-charts");
});

test("#1708: chart release coordinates equal the application release (version, appVersion, manifest)", () => {
  const chart = parse(read("deploy/charts/pr-reviewer/Chart.yaml")) as ChartYaml;
  const manifest = JSON.parse(read(".release-please-manifest.json")) as Record<string, string>;
  const version = manifest["."];
  assert.match(
    version ?? "",
    /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/,
    "the manifest must carry a plain semver release version",
  );
  // Helm OCI artifacts are tagged by Chart.yaml.version, so the chart's
  // own version is the OCI artifact tag: a constant chart version would
  // collide with the already-published artifact on every release. Both
  // coordinates equal the application release (one release, one
  // coordinate), and release-please bumps them together (pinned by the
  // release-please synchronization test below).
  assert.equal(
    chart.version,
    version,
    "Chart.yaml.version is the OCI artifact tag and must equal the application release",
  );
  assert.equal(chart.appVersion, version);
});

/** Deployment files whose version fields release-please must bump in the
 * release PR, and the number of annotated fields each one carries. Since
 * #1708 the chart's own `version` is bound too: Helm OCI artifacts are
 * tagged by Chart.yaml.version, so it must equal the application release
 * alongside `appVersion`. Since #1762 nothing under the examples is bound:
 * the controller image (and the worker image before it) takes its tag from
 * the chart's own appVersion at render time, so the examples restate no
 * release coordinate and carry no version field for release-please to
 * maintain. */
const VERSION_BOUND_DEPLOY_FILES = new Map<string, number>([
  ["deploy/charts/pr-reviewer/Chart.yaml", 2],
]);

interface ReleasePleaseExtraFile {
  type?: string;
  path?: string;
}

function releasePleaseExtraFiles(): ReleasePleaseExtraFile[] {
  const config = JSON.parse(read("release-please-config.json")) as {
    packages: Record<string, { "extra-files"?: (string | ReleasePleaseExtraFile)[] }>;
  };
  return (config.packages["."]?.["extra-files"] ?? []).map((entry) =>
    typeof entry === "string" ? { path: entry } : entry,
  );
}

test("release-please synchronizes every version-bound deployment file", () => {
  const manifest = JSON.parse(read(".release-please-manifest.json")) as Record<string, string>;
  const version = manifest["."];
  assert.match(
    version ?? "",
    /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/,
    "the manifest must carry a plain semver release version",
  );

  const extraFiles = releasePleaseExtraFiles();
  for (const [path, annotatedFields] of VERSION_BOUND_DEPLOY_FILES) {
    const entry = extraFiles.find((candidate) => candidate.path === path);
    assert.ok(entry, `${path} must be declared in release-please-config.json extra-files`);
    // The annotated generic updater rewrites just the version token on the
    // marked line, preserving comments and formatting. The yaml/jsonpath
    // updater would re-serialize the whole file and strip its comments.
    assert.equal(entry.type, "generic", `${path} must use the annotated generic updater`);

    const annotated = read(path)
      .split("\n")
      .filter((line) => line.includes("x-release-please-version"))
      .map((line) => /\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(line)?.[1]);
    assert.equal(
      annotated.length,
      annotatedFields,
      `${path} must annotate exactly ${annotatedFields} release-version field(s)`,
    );
    for (const value of annotated) {
      assert.equal(value, version, `${path}'s annotated version must track the release manifest`);
    }
  }
});

test("chart default values parse with hardened security defaults", () => {
  const values = parse(read("deploy/charts/pr-reviewer/values.yaml")) as Record<string, unknown>;
  const controller = values.controller as Record<string, unknown>;
  assert.equal(controller.enabled, true);
  const reconcile = controller.reconcile as Record<string, unknown>;
  assert.equal(reconcile.enabled, true, "polling should not depend on webhook delivery");
  assert.equal(reconcile.intervalMs, 900_000, "default poll is every 15 minutes");
  assert.deepEqual(reconcile.repos, [], "default must never scan unapproved repositories");
  const webhook = controller.webhook as Record<string, unknown>;
  assert.equal(webhook.enabled, false, "webhook remains optional");
  // defaultPodOptions: non-root pod identity.
  const pod = controller.defaultPodOptions as Record<string, unknown>;
  const podSecurity = pod.securityContext as Record<string, unknown>;
  assert.equal(podSecurity.runAsNonRoot, true);
  assert.equal(podSecurity.runAsUser, 1000);
  assert.deepEqual(podSecurity.seccompProfile, { type: "RuntimeDefault" });
  assert.equal(pod.automountServiceAccountToken, false);
  // Container: no privilege escalation, read-only rootfs, all caps dropped.
  const container = (
    ((controller.controllers as Record<string, unknown>).main as Record<string, unknown>)
      .containers as Record<string, unknown>
  ).main as Record<string, unknown>;
  const containerSecurity = container.securityContext as Record<string, unknown>;
  assert.equal(containerSecurity.allowPrivilegeEscalation, false);
  assert.equal(containerSecurity.readOnlyRootFilesystem, true);
  assert.deepEqual(containerSecurity.capabilities, { drop: ["ALL"] });
  // Chart posture defaults: NetworkPolicies OFF, monitoring off, no database.
  const workerExecutor = values.workerExecutor as Record<string, unknown>;
  assert.equal(workerExecutor.mode, "disabled");
  const networkPolicy = values.networkPolicy as Record<string, unknown>;
  assert.equal(networkPolicy.enabled, false);
  const serviceMonitor = values.serviceMonitor as Record<string, unknown>;
  assert.equal(serviceMonitor.enabled, false);
});

test("#1762: default values give the chart its own controller image, not required boilerplate", () => {
  const values = parse(read("deploy/charts/pr-reviewer/values.yaml")) as Record<string, unknown>;
  const controller = values.controller as Record<string, unknown>;
  const container = (
    ((controller.controllers as Record<string, unknown>).main as Record<string, unknown>)
      .containers as Record<string, unknown>
  ).main as Record<string, unknown>;
  const image = container.image as Record<string, unknown>;
  assert.equal(
    image.repository,
    "ghcr.io/misospace/pr-reviewer-controller",
    "the chart must default the controller image to the canonical upstream repository it publishes",
  );
  assert.equal(image.tag, "", "an empty tag is what the render-time appVersion resolution keys on");
  assert.equal(image.digest, "", "the digest is an optional operator byte pin");
  assert.equal(image.pullPolicy, "IfNotPresent");
});

test("#1762: the helpers resolve the appVersion tag and no longer require the repository", () => {
  const helpers = read("deploy/charts/pr-reviewer/templates/_helpers.tpl");
  assert.ok(
    !helpers.includes("controller.controllers.main.containers.main.image.repository is required"),
    "the chart-owned repository required failure must be gone; the common library keeps its own fail-closed image validation",
  );
  assert.match(
    helpers,
    /\{\{- \$controllerImage := dig "controllers" "main" "containers" "main" "image" dict \$v -\}\}/,
    "the controller image must be resolved through the single configure injection",
  );
  assert.match(
    helpers,
    /\{\{- if and \(kindIs "map" \$controllerImage\) \(empty \$controllerImage\.tag\) \(empty \$controllerImage\.digest\) -\}\}/,
    "the tag resolution must fire only when both tag and digest are unset, and only on a map-shaped image (a string-shaped image must fail with the library's own message)",
  );
  assert.match(
    helpers,
    /\{\{- \$_ := set \$controllerImage "tag" \$ctx\.Chart\.AppVersion -\}\}/,
    "an unset tag must resolve to Chart.AppVersion (the release coordinate — never latest, never an independent version)",
  );
});

test("#1762: no example restates the controller image (zero-image upstream install path)", () => {
  for (const example of [
    "deploy/charts/pr-reviewer/examples/values-controller-only.yaml",
    "deploy/charts/pr-reviewer/examples/values-kubernetes-executor.yaml",
    "deploy/charts/pr-reviewer/examples/values-admin-oidc.yaml",
    "deploy/charts/pr-reviewer/examples/values-standard.yaml",
    "deploy/charts/pr-reviewer/examples/values-standard-config.yaml",
    "deploy/charts/pr-reviewer/examples/values-standard-minimal.yaml",
  ]) {
    const doc = parse(read(example)) as Record<string, unknown>;
    const controller = doc.controller as Record<string, unknown>;
    assert.equal(
      controller.controllers,
      undefined,
      `${example} must rely on the chart's controller image defaults instead of restating them`,
    );
    assert.ok(
      !read(example).includes("x-release-please-version"),
      `${example} must carry no release-bound version field the chart already derives`,
    );
  }
});

test("#1762: charts.yaml pins the zero-image-config render path", () => {
  const workflow = read(".github/workflows/charts.yaml");
  assert.ok(
    workflow.includes('image: ghcr.io/misospace/pr-reviewer-controller:$app_version'),
    "charts.yaml must pin that a render without controller image values emits the canonical repository at the release coordinate",
  );
  assert.ok(
    workflow.includes("registry.internal.example/pr-reviewer-controller"),
    "charts.yaml must pin that an operator-set repository overrides the upstream default",
  );
  assert.ok(
    workflow.includes(
      "image: ghcr.io/misospace/pr-reviewer-controller@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    ),
    "charts.yaml must pin the digest-only operator pin (repository@digest, no restated tag)",
  );
});

test("#1768: the derived standard HTTPRoute never rewrites paths and never routes the unauthenticated surface", () => {
  const route = read("deploy/charts/pr-reviewer/templates/httproute.yaml");
  // The admin listener answers /metrics, /healthz, and /readyz BEFORE its
  // auth gate, so the public route must never carry a rule VALUE naming
  // those paths, and a rewrite would let a prefix rule grow into one that
  // could. The exact "/" rule is the shell's native address (no
  // RequestRedirect fallback).
  assert.doesNotMatch(route, /urlRewrite|RequestRedirect|RequestRedirectFilter/);
  assert.doesNotMatch(route, /"value" "\/metrics|"value" "\/healthz|"value" "\/readyz/);
  assert.match(route, /"Exact" "value" "\/"/, "the exact-root dashboard rule must be present");
  // Rule order is built in one place: the intake rule (via the
  // webhook.path knob) first, then /admin, /auth, /dashboard, and the
  // exact root LAST.
  const order = [...route.matchAll(/"value" "([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(order, ["/admin", "/auth", "/dashboard", "/"], `derived literal rules must be ordered /admin, /auth, /dashboard, exact /; got ${JSON.stringify(order)}`);
  assert.ok(route.indexOf("$webhook.path") >= 0 && route.indexOf("$webhook.path") < route.indexOf('"value" "/admin"'), "the intake rule must precede the admin rules");
  // The route's intake path comes from `webhook.path` (default /hook),
  // never a literal /hook in the rule builder.
  assert.match(route, /\$webhook\.path/, "the intake rule must use the webhook.path knob");
});

test("#1768: standard mode fails closed on advanced residue instead of silently merging", () => {
  const helpers = read("deploy/charts/pr-reviewer/templates/_helpers.tpl");
  // Advanced secret material would shadow a standard section (the env
  // wiring prefers existingSecret over secret), and bjw-s common enables
  // a Service whenever `enabled` is absent — so ANY advanced service or
  // secret residue for a standard-owned concern must refuse the render.
  for (const fragment of [
    "conflicts with the standard webhook.secret/webhook.existingSecret",
    "conflicts with the standard dashboard.secret/dashboard.existingSecret",
    "conflicts with the standard webhook Service derivation",
    "conflicts with the standard dashboard Service derivation",
    "webhook.path must be an absolute request path",
    "route.raw requires route.enabled: true",
    "serviceMonitor.port must equal the admin listener port",
  ]) {
    assert.ok(helpers.includes(fragment) || read("deploy/charts/pr-reviewer/templates/httproute.yaml").includes(fragment) || read("deploy/charts/pr-reviewer/templates/servicemonitor.yaml").includes(fragment), `missing fail-closed guard: ${fragment}`);
  }
  // The standard-mode backend names derive from the fullname the helpers
  // already lowercase (#1807 moved the lowercase rule into the helpers), so
  // the HTTPRoute backendRefs and the rendered Services never diverge.
  assert.match(helpers, /printf "%s-webhook" \$fullname\)/);
  assert.match(helpers, /printf "%s-admin" \$fullname\)/);
});

test("#1807: the fullname mirrors carry the library's global-override precedence and lowercase", () => {
  const helpers = read("deploy/charts/pr-reviewer/templates/_helpers.tpl");
  // bjw-s.common.lib.chart.names.fullname resolves global.nameOverride and
  // global.fullnameOverride before the component ones (global wins), and
  // determineResourceNameFromValues lowercases every rendered object name.
  // A mirror that drops either rule desyncs the chart-injected objects
  // (worker RBAC subject, Secret mounts) from the library-rendered ones on
  // that override path.
  assert.match(
    helpers,
    /\$name := dig "nameOverride" "" \(\.Values\.global \| default dict\) \| default \(\.Values\.nameOverride \| default \.Chart\.Name\)/,
    "pr-reviewer.name must resolve the global nameOverride before the component one",
  );
  assert.match(
    helpers,
    /\$fullname := dig "fullnameOverride" "" \(\.Values\.global \| default dict\) \| default \.Values\.fullnameOverride/,
    "pr-reviewer.fullname must resolve the global fullnameOverride before the component one",
  );
  assert.match(
    helpers,
    /\$fullname := dig "fullnameOverride" "" \$global \| default \(index \. "fullnameOverride"\)/,
    "pr-reviewer.resource-fullname must resolve the passed global fullnameOverride before the component one",
  );
  // The lowercase lives in the two helpers, not at call sites.
  assert.equal(
    (helpers.match(/\| trunc 63 \| trimSuffix "-" \| lower/g) ?? []).length,
    2,
    "both fullname helpers must own the lowercase rule",
  );
  // Every resource-fullname caller must pass the chart's global values, or
  // that template alone desyncs on the global-override path.
  for (const [template, sites] of [
    ["worker-rbac.yaml", 1],
    ["httproute.yaml", 1],
    ["networkpolicy.yaml", 2],
    ["servicemonitor.yaml", 1],
  ] as const) {
    const text = read(`deploy/charts/pr-reviewer/templates/${template}`);
    assert.equal(
      (text.match(/include "pr-reviewer\.resource-fullname"/g) ?? []).length,
      sites,
      `${template} call-site count changed; update this pin`,
    );
    assert.equal(
      (text.match(/"global" \(\.Values\.global \| default dict\)/g) ?? []).length,
      sites,
      `${template} must pass "global" to every resource-fullname call`,
    );
  }
  assert.equal(
    (helpers.match(/"global" \(\.Values\.global \| default dict\)/g) ?? []).length,
    2,
    "the std webhook/admin service-name derivations must pass global too",
  );
});

test("#1765: the standard config section owns instance-config generation with stable internal names", () => {
  const helpers = read("deploy/charts/pr-reviewer/templates/_helpers.tpl");
  // The synthesis exists as ONE define and controller.configure consumes
  // it, so the generated document and the derived advanced wiring cannot
  // drift apart.
  assert.match(helpers, /\{\{- define "pr-reviewer\.std\.instance-config" -\}\}/);
  assert.match(helpers, /\$stdConfig := include "pr-reviewer\.std\.instance-config" \$root \| fromYaml/);
  assert.match(helpers, /\$_ := set \$v "instanceConfig" \$stdConfig\.document/);
  // Chart-owned stable internal names: the operator never writes or
  // coordinates them (forge `github` + credential ref `github-app`,
  // model profile `primary` + credential ref `model`).
  assert.match(helpers, /"name" "github" "kind" "github"[^\n]*"credential" "github-app"/);
  assert.match(helpers, /"name" "primary" "endpoint"[^\n]*"credential" "model"/);
  assert.match(helpers, /"default-model-profile" "primary"/);
  assert.match(
    helpers,
    /"adoption" \(dict "mode" "allowlist" "allowlist" \$repos "discovered-default" "adopt"\)/,
    "adoption must derive from the single repository list AND adopt it: the parser defaults discovered-default to skip, which would leave every listed repository merely eligible",
  );
  // The single repository list also drives reconciliation.
  assert.match(helpers, /\$_ := set \$v\.reconcile "repos" \$stdConfig\.repos/);
  // Standard mode hard-wires the GitHub forge, so the deepest identity its
  // list can express is `owner/name`; the refusal names that boundary and
  // sends a nested GitLab project to the raw surface instead of accepting an
  // entry that could never match an event identity (#1810).
  assert.match(helpers, /\$_ := set \$v\.forgeAuth "platform" "github"/);
  assert.ok(
    helpers.includes("must be GitHub owner/name") &&
      helpers.includes("nested GitLab group/subgroup/project path is adopted through the raw controller.instanceConfig surface"),
    "config.repos refusal must state the GitHub-only grammar and the raw-surface pointer",
  );
  // Raw mode and advanced residue cannot co-own the generated facts.
  for (const fragment of [
    "are the advanced raw-mode owners and conflict with it",
    "controller.credentials conflicts with the standard config section",
    "controller.reconcile.repos conflicts with config.repos",
    "conflicts with config.github.installationId",
    "controller.forgeAuth.github conflicts with the standard config.github section",
    "config.github.existingSecret and config.github.secret are mutually exclusive",
    "config.model.existingSecret and config.model.secret are mutually exclusive",
    "config.repos is required in standard config mode",
    "must be a Kubernetes Secret key name",
  ]) {
    assert.ok(helpers.includes(fragment), `missing fail-closed guard: ${fragment}`);
  }
  // CI validates the generated document through the production parser and
  // the real adoption decision, and asserts both dot-only layers.
  const workflow = read(".github/workflows/charts.yaml");
  assert.match(
    workflow,
    /node scripts\/validate-chart-instance-config\.mjs \/var\/tmp\/render-standard-config\.yaml/,
    "charts.yaml must pin the production-parser validation of the generated config",
  );
  assert.match(
    workflow,
    /grep -q 'discovered-default: adopt' \/var\/tmp\/render-standard-config-secret\.yaml/,
    "charts.yaml must pin that the generated document states adopt-by-default",
  );
  assert.match(
    workflow,
    /expect_refusal 'does not match pattern' --set 'config\.repos\[0\]=\.\.\/x'/,
    "charts.yaml must keep the values-schema refusal of a dot-only repository",
  );
  assert.match(
    workflow,
    /expect_refusal 'must not contain a dot-only segment' --skip-schema-validation/,
    "charts.yaml must keep the template refusal even when schema validation is skipped",
  );
  const validator = read("scripts/validate-chart-instance-config.mjs");
  assert.match(validator, /parseInstanceConfigText/);
  assert.match(validator, /validateContract/);
  // The generated policy is checked by deciding, not by printing its mode.
  assert.match(validator, /decideAdoption\(parsed\.adoption/);
  assert.match(validator, /s === "enabled"/);
  assert.match(validator, /s !== "enabled" && s !== "adopted"/);
  assert.match(validator, /s === "disabled"/);
  assert.match(validator, /PR_REVIEWER_RECONCILE_REPOS/);
});

test("#1765: standard config values, schema, and example agree on the structured surface", () => {
  const values = parse(read("deploy/charts/pr-reviewer/values.yaml")) as Record<string, any>;
  assert.deepEqual(values.config.repos, [], "standard config must ship inert by default");
  assert.equal(values.config.github.appId, "");
  assert.equal(values.config.github.secretKey, "private-key.pem");
  assert.equal(values.config.model.apiFormat, "openai");
  assert.equal(values.config.model.secretKey, "api-key");
  assert.equal(values.config.concurrency, null, "unset concurrency keeps the product default");
  const schema = parse(read("deploy/charts/pr-reviewer/values.schema.json")) as Record<string, any>;
  // The chart's top level is additionalProperties:false, so the new
  // section must be declared or every standard install fails schema.
  assert.ok(schema.properties.config, "values.schema.json must declare the config section");
  assert.equal(schema.properties.config.additionalProperties, false);
  assert.deepEqual(
    Object.keys(schema.properties.config.properties).sort(),
    ["concurrency", "github", "model", "repos"],
  );
  // The schema is the first line of defense for the two identity-shaped
  // strings, so its pattern has to carry the same dot-only refusal the
  // template keeps (a dot-only segment survives a charset check and is
  // rewritten by URL normalization).
  const reposPattern = new RegExp(schema.properties.config.properties.repos.items.pattern);
  assert.ok(reposPattern.test("example-org/example-repo"));
  for (const rejected of ["../x", "x/..", "./x", "a/.", "..", "org/repo/../x"]) {
    assert.ok(!reposPattern.test(rejected), `schema must reject ${rejected}`);
  }
  // The schema keeps the GitHub-only two-segment grammar (#1810): a nested
  // GitLab project has no GitHub event identity, so standard mode refuses it
  // rather than adopting an entry nothing can ever match.
  assert.ok(!reposPattern.test("group/sub/project"), "standard config.repos stays GitHub owner/name");
  const reposDescription = String(schema.properties.config.properties.repos.description);
  assert.match(reposDescription, /GitHub owner\/name/);
  assert.match(reposDescription, /controller\.instanceConfig/, "the schema must point nested GitLab paths at the raw surface");
  for (const [scope, key] of [
    ["github", "private-key.pem"],
    ["model", "api-key"],
  ] as const) {
    const secretKey = schema.properties.config.properties[scope].properties.secretKey;
    assert.equal(secretKey.pattern, "^[A-Za-z0-9._-]+$", `${scope} Secret key needs the Kubernetes key charset`);
    assert.ok(new RegExp(secretKey.pattern).test(key));
    assert.ok(!new RegExp(secretKey.pattern).test("../key"));
  }
  const example = parse(read("deploy/charts/pr-reviewer/examples/values-standard-config.yaml")) as Record<string, any>;
  assert.ok(Array.isArray(example.config.repos) && example.config.repos.length > 0);
  assert.ok(example.config.github.appId && example.config.github.installationId && example.config.github.existingSecret);
  assert.ok(example.config.model.endpoint && example.config.model.model && example.config.model.existingSecret);
  // The example states intent only: it never touches the raw or advanced
  // owners the standard mode contradicts.
  assert.equal(example.controller.instanceConfig, undefined);
  assert.equal(example.controller.forgeAuth, undefined);
  assert.equal(example.controller.credentials, undefined);
  assert.equal(example.controller.reconcile, undefined);
});

test("#1766: standard Kubernetes mode synthesizes the executor profile instead of asking for one", () => {
  const helpers = read("deploy/charts/pr-reviewer/templates/_helpers.tpl");
  // Synthesis happens inside the SAME define that builds the document, so
  // the generated config cannot drift from the provisioning side.
  const define = helpers.slice(
    helpers.indexOf('{{- define "pr-reviewer.std.instance-config" -}}'),
    helpers.indexOf("The standard shared worker/controller storage"),
  );
  assert.ok(define.includes('{{- if eq (dig "mode" "disabled" $worker) "kubernetes" -}}'), "synthesis is gated on the Kubernetes worker mode");
  // Both facts the profile must name are DERIVED from the single sources
  // that provision them — the release namespace with the workerExecutor
  // override, and the chart-created ServiceAccount name.
  assert.ok(define.includes('default .Release.Namespace $worker.namespace'));
  assert.ok(define.includes('dig "name" "" ($worker.serviceAccount | default dict)'));
  assert.ok(define.includes('{{- $_ := set $document "default-executor-profile" $profileName -}}'));
  // Nothing the chart already provides through PR_REVIEWER_KUBERNETES_*
  // (#1761 image/resources/TTL, #1767 shared claim mappings) is mirrored
  // into the generated profile.
  for (const mirrored of ['set $profile "image"', 'set $profile "resources"', 'set $profile "ttl-', 'set $profile "volumes"', 'runtime-class-name']) {
    assert.ok(!define.includes(mirrored), `the synthesized profile must not mirror ${mirrored}`);
  }
  // What the profile cannot express refuses rather than provisioning a
  // resource no worker mounts, and the standard-mode-only knob refuses
  // wherever nothing would consume it: under raw mode, and under standard
  // mode with the Kubernetes worker off (#1766 review).
  for (const fragment of [
    "workerExecutor.serviceAccount.name is required in standard config mode",
    "workerExecutor.maxReviews configures the executor profile the standard config section synthesizes; raw instance-config mode authors max-reviews on the profile itself",
    "workerExecutor.maxReviews configures the executor profile the standard config section synthesizes; set workerExecutor.mode: kubernetes, or unset workerExecutor.maxReviews",
    "provisions a claim the synthesized profile never mounts",
  ]) {
    assert.ok(helpers.includes(fragment), `missing fail-closed guard: ${fragment}`);
  }
  // The namespace and ServiceAccount the profile names are only parsed when
  // the controller boots, so the render must enforce the runtime's own
  // grammar (#1766 review). Pinned to ONE source: the exact regex
  // src/config/instance-config.ts validates with.
  const runtimeGrammar = /const KUBERNETES_NAME_RE = (\/.*\/);/.exec(
    read("src/config/instance-config.ts"),
  )?.[1];
  assert.ok(runtimeGrammar, "the runtime must keep its named DNS-1123 grammar");
  const runtimePattern = runtimeGrammar.slice(1, -1);
  const chartPattern = /\$k8sName := `(.+?)`/.exec(define)?.[1];
  assert.equal(
    chartPattern,
    runtimePattern,
    "the chart's render-time grammar must be the runtime's KUBERNETES_NAME_RE, verbatim",
  );
  for (const derived of ["$namespace", "$serviceAccount"]) {
    assert.ok(
      define.includes(`regexMatch $k8sName ${derived}`),
      `the derived ${derived} must be validated at render time`,
    );
  }
});

test("#1769: the canonical minimal standard install stays free of internal boilerplate", () => {
  const path = "deploy/charts/pr-reviewer/examples/values-standard-minimal.yaml";
  const text = read(path);
  const doc = parse(text) as Record<string, any>;

  // It states the ordinary production topology through standard intent only.
  assert.ok(Array.isArray(doc.config.repos) && doc.config.repos.length > 0);
  assert.ok(doc.config.github.appId && doc.config.github.installationId && doc.config.github.existingSecret);
  assert.ok(doc.config.model.endpoint && doc.config.model.model && doc.config.model.existingSecret);
  assert.equal(doc.workerExecutor.mode, "kubernetes");
  assert.equal(doc.webhook.enabled, true);
  assert.equal(doc.dashboard.enabled, true);
  assert.equal(doc.route.enabled, true);
  assert.equal(doc.monitoring.serviceMonitor.enabled, true);
  assert.ok(doc.controller.controlPlaneUrlExistingSecret.name, "the PostgreSQL Secret is operator-owned");
  assert.ok(doc.controller.persistence.runs.existingClaim, "the runs claim is operator-provided");
  assert.ok(doc.controller.persistence["workspace-cache"].existingClaim, "the workspace-cache claim is operator-provided");

  // It never touches the raw or advanced owners the standard path derives.
  assert.equal(doc.controller.instanceConfig, undefined);
  assert.equal(doc.controller.instanceConfigExistingSecret, undefined);
  assert.equal(doc.controller.forgeAuth, undefined);
  assert.equal(doc.controller.credentials, undefined);
  assert.equal(doc.controller.reconcile, undefined);
  assert.equal(doc.controller.controllers, undefined, "no controller image restatement (#1762)");

  // The durable regression contract: none of the known boilerplate classes
  // reappear on the standard path. Strip comments — the prose explains the
  // absence, so it must neither trip nor satisfy this check.
  const code = text
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, ""))
    .join("\n");
  for (const token of [
    "image:", "repository:", "tag:", "digest:",
    "instanceConfig", "executor-profile", "executorProfile",
    "forgeAuth", "credentials:", "reconcile:", "controllerRoot", "volumeClaims",
    "backendRefs", "PathPrefix", "urlRewrite",
    "resources:", "ttl", "port:", "targetPort",
  ]) {
    assert.ok(
      !code.includes(token),
      `the minimal fixture must not restate internal wiring: ${token}`,
    );
  }

  // CI renders it, validates the generated config through the production
  // parser, kubeconforms it, and re-asserts the boilerplate absence on every
  // pull request that touches deploy/.
  const workflow = read(".github/workflows/charts.yaml");
  assert.ok(
    workflow.includes("values-standard-minimal.yaml"),
    "charts.yaml must render the canonical minimal fixture",
  );
  assert.match(
    workflow,
    /node scripts\/validate-chart-instance-config\.mjs \/var\/tmp\/render-minimal\.yaml/,
    "charts.yaml must validate the minimal fixture's generated config through the production parser",
  );
  assert.match(
    workflow,
    /-summary \/var\/tmp\/render-minimal\.yaml/,
    "charts.yaml must kubeconform the minimal fixture render",
  );
  assert.ok(
    workflow.includes("must not restate") && workflow.includes("must not author"),
    "charts.yaml must fail the standard path when a known boilerplate class is reintroduced",
  );

  // Docs lead with the minimal fixture as the primary install example.
  assert.match(read("docs/self-hosted-deployment.md"), /values-standard-minimal\.yaml/);
  assert.match(read("deploy/charts/pr-reviewer/examples/README.md"), /values-standard-minimal\.yaml/);
});

test("#1766 review: CI renders the override postures the profile derives from", () => {
  // Source-string assertions cannot see a profile that drifted from the
  // objects the chart provisions, so the workflow must render the overrides
  // and cross-check the generated Secret against the ServiceAccount object.
  const workflow = read(".github/workflows/charts.yaml");
  const step = workflow.slice(
    workflow.indexOf("Render (standard instance config #1765)"),
    workflow.indexOf("kubeconform rendered output"),
  );
  assert.ok(
    step.includes("--set workerExecutor.serviceAccount.name=dedicated-worker") &&
      step.includes("--set workerExecutor.namespace=pr-reviewer"),
    "the serviceAccount.name and namespace override postures must be rendered",
  );
  assert.ok(
    step.includes("render-standard-config-overrides-check.txt") &&
      step.includes("namespace pr-reviewer, service-account dedicated-worker"),
    "the override render must be resolved through the production parser",
  );
  assert.ok(
    /kind: ServiceAccount/.test(step) && /name: dedicated-worker/.test(step),
    "the generated profile must be cross-checked against the provisioned ServiceAccount object",
  );
  // Both DNS-1123 refusals, including the all-existingClaim posture where
  // the #1767 namespace-equality guard stays silent.
  for (const fragment of [
    'workerExecutor.serviceAccount.name "Bad_Name" must be a DNS-1123 label',
    'synthesized executor profile namespace "Bad_NS" must be a DNS-1123 label',
    "--set controller.persistence.runs.existingClaim=ops-runs",
  ]) {
    assert.ok(step.includes(fragment), `missing rendered refusal: ${fragment}`);
  }
  // The volumeClaims surface is asserted as postures too: the unrelated claim
  // refuses, and the existingClaim provisioner posture keeps rendering with
  // the claim it provisions named by the derived mapping.
  for (const fragment of [
    'workerExecutor.volumeClaims entry "extra" provisions a claim the synthesized profile never mounts',
    "render-standard-config-provisioner.yaml",
    '{"claim":"ops-runs","controllerRoot":"\\/var\\/lib\\/pr-reviewer\\/runs"}',
    "must not redeclare the chart-created standard claim",
  ]) {
    assert.ok(step.includes(fragment), `missing rendered volumeClaims posture: ${fragment}`);
  }
});

test("#1766: maxReviews is a declared value and the example shows a full Kubernetes posture", () => {
  const values = parse(read("deploy/charts/pr-reviewer/values.yaml")) as Record<string, any>;
  assert.equal(values.workerExecutor.maxReviews, null, "maxReviews must ship inert by default");
  const schema = parse(read("deploy/charts/pr-reviewer/values.schema.json")) as Record<string, any>;
  const maxReviews = schema.properties.workerExecutor.properties.maxReviews;
  // The bound is the runtime cap (MAX_EXECUTOR_MAX_REVIEWS), so a value the
  // production validator would refuse can never reach a deployed controller.
  assert.equal(maxReviews.maximum, 64);
  assert.equal(maxReviews.minimum, 1);
  assert.ok(maxReviews.type.includes("null"));
  const example = parse(read("deploy/charts/pr-reviewer/examples/values-standard-config.yaml")) as Record<string, any>;
  assert.equal(example.workerExecutor.mode, "kubernetes", "the standard example shows the posture #1766 makes expressible");
  assert.ok(Number(example.workerExecutor.maxReviews) >= 1);
  // A standard-mode example never authors the internal profile it replaces.
  assert.equal(example.workerExecutor.volumeClaims, undefined);
  const workflow = read(".github/workflows/charts.yaml");
  assert.match(
    workflow,
    /executor profile 'k8s-jobs' resolves to a complete spec/,
    "charts.yaml must pin that the synthesized profile resolves against the chart's own env",
  );
});

test("#1712: executor-mode token projection uses the bjw-s common 5.x `pod` key, never the v1 `podOptions` spelling", () => {  const helpers = read("deploy/charts/pr-reviewer/templates/_helpers.tpl");
  // bjw-s common 5.x reads pod-level overrides from
  // `controllers.<name>.pod` (`templates/lib/pod/_getOption.tpl`);
  // `podOptions` is the v1 key and is silently ignored by the library, so
  // the Kubernetes executor's controller pod never mounted its
  // service-account token over `defaultPodOptions.automountServiceAccountToken:
  // false`. The v1 spelling must never reappear.
  assert.match(
    helpers,
    /\$_ := set \$main "pod" \(mustMergeOverwrite \(\$main\.pod \| default dict\) \(dict "automountServiceAccountToken" true\)\)/,
    "the executor branch must set controllers.main.pod.automountServiceAccountToken",
  );
  assert.doesNotMatch(helpers, /podOptions/, "the v1 podOptions key must not remain");
  // CI is where the real renders assert the projection both ways: the
  // Kubernetes-executor example must render the controller Deployment
  // with automountServiceAccountToken: true, and the controller-only
  // example must keep the default-deny false (both assertions scoped to
  // the Deployment via the awk kind filter).
  const workflow = read(".github/workflows/charts.yaml");
  const deploymentScope = String.raw`awk '/\^kind: Deployment\$/,0'`;
  assert.match(
    workflow,
    new RegExp(
      String.raw`${deploymentScope} [^\n]*\| grep "automountServiceAccountToken: true" > /dev/null`,
    ),
    "charts.yaml must pin the kubernetes-executor render assertion (Deployment automount true)",
  );
  assert.match(
    workflow,
    new RegExp(
      String.raw`if ${deploymentScope} [^\n]*\| grep "automountServiceAccountToken: true" > /dev/null; then`,
    ),
    "charts.yaml must pin the controller-only render assertion (Deployment automount stays false)",
  );
});

test("#1725/#1737: every executor mode injects the fix-roots claim-root init container, CI pins each render's root shape", () => {
  const helpers = read("deploy/charts/pr-reviewer/templates/_helpers.tpl");
  // The kubelet applies fsGroup to freshly provisioned claim roots as
  // group-WRITABLE (0775, uid 0) — and a claim without fsGroup stays uid 0
  // at 0755 — which the runtime's cache-root trust walk
  // (assertTrustedDirChain in src/acquisition/mirror.ts) refuses. The chart
  // must fix the roots in EVERY executor mode: owner = the pod's runAsUser,
  // group = the shared fsGroup, mode selected by the write trace below the
  // root (2750 setgid for the Kubernetes executor's #1631 exchange, 0750
  // for controller-only where the local executor keeps the controller uid).
  assert.ok(
    helpers.includes('{{- $rootUid := int64 ($podSecurity.runAsUser | default 1000) -}}'),
    "the fix must chown to the pod's runAsUser (default 1000)",
  );
  assert.ok(
    helpers.includes('{{- $rootGid := int64 ($podSecurity.fsGroup | default 65532) -}}'),
    "the fix must keep the shared fsGroup (default 65532)",
  );
  assert.match(
    helpers,
    /\(list \$v\.paths\.runsRoot \$v\.paths\.workspaceCacheRoot\)/,
    "the fix must target exactly the runs and workspace-cache roots",
  );
  assert.match(
    helpers,
    /\(printf "chown %d:%d %s && chmod %s %s"/,
    "the fix command must be chown + a template-selected chmod mode",
  );
  assert.match(
    helpers,
    /\{\{- \$claimRootMode := "0750" -\}\}/,
    "controller-only roots default to 0750 (no setgid without a cross-uid writer below the root)",
  );
  assert.match(
    helpers,
    /\{\{- if \$kubeExecutor -\}\}\n\{\{- \$claimRootMode = "2750" -\}\}\n\{\{- end -\}\}/,
    "only the Kubernetes executor takes the setgid 2750 shape (#1631 group inheritance)",
  );
  assert.match(
    helpers,
    /controller-only: mode 0750, same owner\/group, NO setgid/,
    "the helper must justify the controller-only mode from the write trace, not by analogy",
  );
  assert.match(
    helpers,
    /\(mustMergeOverwrite \$operatorInitContainers \(dict "fix-roots"/,
    "fix-roots must merge into controllers.main.initContainers, preserving operator-defined ones",
  );
  // The common library models initContainers as a map keyed by name; a
  // raw Kubernetes container list must fail with that guidance instead of
  // an opaque sprig merge type error.
  assert.match(
    helpers,
    /\{\{- if not \(kindIs "map" \$operatorInitContainers\) -\}\}\n\{\{- fail "controller\.controllers\.main\.initContainers must be a map keyed by container name/,
    "a list-shaped controllers.main.initContainers must fail closed with the map-shape guidance",
  );
  // The root fix must sit OUTSIDE the Kubernetes-executor-only branch: the
  // service-account token injection closes (`end` for its inner `if`, then
  // `end` for the executor branch) before the fix-roots comment starts.
  assert.match(
    helpers,
    /\{\{- \$_ := set \$sa "automountServiceAccountToken" true -\}\}\n\{\{- end -\}\}\n\{\{- end -\}\}\n\{\{- \/\* #1725\/#1737/,
    "fix-roots must render in every executor mode, outside the Kubernetes-executor branch",
  );
  assert.equal(
    helpers.split('"fix-roots"').length - 1,
    1,
    "fix-roots must appear exactly once (one container, both modes)",
  );
  assert.match(
    helpers,
    /"capabilities" \(dict "drop" \(list "ALL"\) "add" \(list "CHOWN" "FOWNER"\)\)/,
    "the fix container must run with only CHOWN/FOWNER added",
  );
  // CI pins each render's behavior: both Deployments carry the init
  // container, the Kubernetes-executor one keeps 2750 and the
  // controller-only one renders 0750 (and never the setgid shape). The
  // rendered fix command is one folded YAML scalar, hence the tr-joining
  // pipeline.
  const workflow = read(".github/workflows/charts.yaml");
  assert.ok(
    workflow.includes(
      `awk '/^kind: Deployment$/,0' /var/tmp/render-kubernetes-executor.yaml | grep "name: fix-roots" > /dev/null`,
    ),
    "charts.yaml must pin the fix-roots render assertion for the Kubernetes executor",
  );
  assert.ok(
    workflow.includes(
      String.raw`| tr '\n' ' ' | tr -s ' ' | grep -E 'chown 1000:65532 .* && chmod 2750 ' > /dev/null`,
    ),
    "charts.yaml must pin the exact chown/chmod 2750 fix command in the Kubernetes-executor Deployment",
  );
  assert.ok(
    workflow.includes(
      `awk '/^kind: Deployment$/,0' /var/tmp/render-controller-only.yaml | grep "name: fix-roots" > /dev/null`,
    ),
    "charts.yaml must pin the fix-roots render assertion for controller-only mode",
  );
  assert.ok(
    workflow.includes(
      String.raw`| tr '\n' ' ' | tr -s ' ' | grep -E 'chown 1000:65532 .* && chmod 0750 ' > /dev/null`,
    ),
    "charts.yaml must pin the exact chown/chmod 0750 fix command in the controller-only Deployment",
  );
  assert.ok(
    workflow.includes(`grep -E 'chmod 2750 ' > /dev/null; then`),
    "charts.yaml must pin the controller-only rejection of the Kubernetes-mode setgid shape",
  );
  // Review follow-ups (#1736): CI must pin that fix-roots actually receives
  // the claim-root mounts, that an operator-defined init container
  // coexists with fix-roots, and that a list-shaped initContainers refuses.
  assert.ok(
    workflow.includes(`grep -A1 'mountPath: /var/lib/pr-reviewer/runs' /var/tmp/render-init-section.yaml | grep 'name: runs' > /dev/null`),
    "charts.yaml must pin the runs mount on fix-roots",
  );
  assert.ok(
    workflow.includes(`grep -A1 'mountPath: /var/lib/pr-reviewer/cache' /var/tmp/render-init-section.yaml | grep 'name: workspace-cache' > /dev/null`),
    "charts.yaml must pin the workspace-cache mount on fix-roots",
  );
  assert.ok(
    workflow.includes(`grep -A1 'mountPath: /var/lib/pr-reviewer/runs' /var/tmp/render-controller-only-init-section.yaml | grep 'name: runs' > /dev/null`),
    "charts.yaml must pin the controller-only runs mount on fix-roots",
  );
  assert.ok(
    workflow.includes(`grep -A1 'mountPath: /var/lib/pr-reviewer/cache' /var/tmp/render-controller-only-init-section.yaml | grep 'name: workspace-cache' > /dev/null`),
    "charts.yaml must pin the controller-only workspace-cache mount on fix-roots",
  );
  assert.ok(
    workflow.includes(`awk '/initContainers:/,/containers:/' /var/tmp/render-operator-init.yaml | grep 'name: operator-init' > /dev/null`),
    "charts.yaml must pin operator-defined init container preservation",
  );
  assert.ok(
    workflow.includes("a raw list under controller.controllers.main.initContainers must refuse the render"),
    "charts.yaml must pin the list-shaped initContainers refusal",
  );
  // The operator-facing contract is documented (acceptance criterion 3):
  // one container, two mode-specific shapes, and the matching live stat.
  const chartReadme = read("deploy/charts/pr-reviewer/README.md");
  assert.match(chartReadme, /`2750\s+1000 65532` under `workerExecutor\.mode: kubernetes`, `0750 1000 65532`/);
  assert.match(chartReadme, /fix-roots/);
  const deployment = read("docs/self-hosted-deployment.md");
  assert.match(deployment, /Controller-only → `0750`, no setgid/, "deployment doc must document the controller-only root shape");
  assert.match(deployment, /`0750 1000 65532` \(controller-only\)/, "deployment doc must state the controller-only stat contract");
});

test("#1767: standard shared storage is declared once and derived; ambiguous topologies fail closed", () => {
  const helpers = read("deploy/charts/pr-reviewer/templates/_helpers.tpl");
  // The single derivation artifact: one entry per standard key, resolving
  // the claim from existingClaim or the chart-created <fullname>-<key>,
  // with the controller root taken from controller.paths.
  assert.match(
    helpers,
    /\{\{- define "pr-reviewer\.shared-volume-mappings" -\}\}/,
    "the shared-volume-mappings derivation define must exist",
  );
  assert.match(
    helpers,
    /\{\{- define "pr-reviewer\.chart-created-claim-name" -\}\}/,
    "the chart-created claim-name resolution define must exist",
  );
  assert.match(
    helpers,
    /\{\{- \$claim = include "pr-reviewer\.chart-created-claim-name" \(dict "values" \$v "fullname" \$fullname "key" \$key "entry" \$entry\) -\}\}/,
    "a chart-created standard claim must resolve through the common library's naming rules",
  );
  assert.match(
    helpers,
    /is required as the standard shared storage/,
    "a missing or disabled standard entry must fail closed",
  );
  assert.match(
    helpers,
    /must be an operator-provided existingClaim or a chart-created persistentVolumeClaim/,
    "a non-claim standard storage type (hostPath and friends) must fail closed",
  );
  // The standard mount path derives from controller.paths (the same
  // source as the env contract and fix-roots); an agreeing explicit
  // globalMounts wins, a conflicting one fails closed.
  assert.match(
    helpers,
    /\{\{- \$_ := set \$entry "globalMounts" \(list \(dict "path" \$mapping\.controllerRoot\)\) -\}\}/,
    "the standard globalMounts must derive from controller.paths",
  );
  assert.match(
    helpers,
    /globalMounts must include the writable controller\.paths root/,
    "an explicit globalMounts without the writable standard root must fail closed",
  );
  // Chart-created standard claims are pinned with forceRename to the name
  // the chart's own resolution derived (the common library's rules,
  // reproduced below), so the rendered PVC and every derived reference
  // stay in lockstep even if the library's naming changes upstream.
  assert.match(
    helpers,
    /\{\{- \$_ := set \$entry "forceRename" \$mapping\.claim -\}\}/,
    "the derived claim name must be pinned with forceRename",
  );
  // Upgrade continuity: chart-created standard claim names (runs,
  // workspace-cache, durable-state) resolve with the common library's own
  // naming rules, reproduced by the chart in the library's order, because
  // the pre-#1767 chart let that same chain name its claims — an upgrade
  // that keeps the storage topology therefore keeps every claim name
  // exactly (forceRename first; then prefix, the enabled-PVC-count
  // identifier rule, and suffix; lowercased). A per-mode pin would
  // silently rename the posture whose count the mode guess misses, and
  // Helm would delete the renamed-off claim with the durable state on it.
  assert.match(
    helpers,
    /\{\{- if not \(empty \$entry\.forceRename\) -\}\}/,
    "an operator-set forceRename must win before any other naming rule",
  );
  assert.match(
    helpers,
    /\(eq \(\$persistenceItem\.type \| default "persistentVolumeClaim"\) "persistentVolumeClaim"\) \(empty \$persistenceItem\.existingClaim\)/,
    "the naming rule must count chart-created PVC entries exactly like bjw-s common's enabledPVCs",
  );
  assert.match(
    helpers,
    /"alwaysAppendIdentifierToResourceName"/,
    "the naming rule must honor the library's global always-append flag",
  );
  assert.match(
    helpers,
    /\{\{- \$name = printf "%s-%s" \$entry\.prefix \$name -\}\}/,
    "the naming rule must reproduce the library's prefix prepend",
  );
  assert.match(
    helpers,
    /\{\{- \$name = printf "%s-%s" \$name \$entry\.suffix -\}\}/,
    "the naming rule must reproduce the library's suffix append",
  );
  // The fullname the claim names resolve from is the library's own chain
  // (global overrides win over the component ones, then release
  // containment), not the chart's mirror: an override install's claims
  // were named from that chain pre-#1767, and following the mirror would
  // rename them on upgrade.
  assert.match(
    helpers,
    /\{\{- \$claimName := dig "nameOverride" "" \(\$v\.global \| default dict\) \| default \(\$v\.nameOverride \| default \$ctx\.Chart\.Name\) -\}\}/,
    "the claim fullname must follow the library's name chain (global override, component override, chart name)",
  );
  assert.match(
    helpers,
    /\{\{- \$claimFullname := dig "fullnameOverride" "" \(\$v\.global \| default dict\) \| default \$v\.fullnameOverride -\}\}/,
    "the claim fullname must follow the library's fullname chain (global override, then component override)",
  );
  // The mappings include must receive the library-chain fullname (not the
  // chart's mirror): reverting that to the mirror renames exactly the
  // shared claims of an override install, the regression the chain exists
  // to prevent.
  assert.match(
    helpers,
    /\{\{- \$mappings := include "pr-reviewer\.shared-volume-mappings" \(dict "values" \$v "fullname" \$claimFullname\) \| fromYamlArray -\}\}/,
    "the shared-volume-mappings derivation must resolve claims from the library-chain fullname",
  );
  assert.match(
    helpers,
    /must be a literal name \(the derived claim resolution does not evaluate templates\)/,
    "a template string in a derived rename field must fail closed with guidance instead of corrupting the name",
  );
  assert.match(
    helpers,
    /\{\{- \$_ := set \$durableState "forceRename" \(include "pr-reviewer\.chart-created-claim-name" \(dict "values" \$v "fullname" \$claimFullname "key" "durable-state" "entry" \$durableState\)\) -\}\}/,
    "durable-state must resolve its name with the rule the pre-#1767 chart named claims from",
  );
  assert.match(
    helpers,
    /\{\{- \$_ := set \$durableState "retain" true -\}\}/,
    "durable-state must be retained across uninstalls and chart renames",
  );
  // Duplicated declarations and mismatched namespaces fail closed.
  assert.match(
    helpers,
    /workerExecutor\.volumeClaims must not redeclare the chart-created standard claim/,
    "redeclaring a chart-created standard claim in volumeClaims must fail closed",
  );
  assert.match(
    helpers,
    /workerExecutor\.volumeClaims must not redeclare the chart-created durable-state claim/,
    "redeclaring the chart-created durable-state claim in volumeClaims must fail closed",
  );
  assert.match(
    helpers,
    /standard topology requires workerExecutor\.namespace/,
    "a worker namespace other than the release namespace must fail closed",
  );
  assert.match(
    helpers,
    /instance config executor-profiles\.kubernetes\.namespace %q must equal the release namespace/,
    "an inline instance config whose kubernetes namespace differs from the release namespace must fail closed",
  );
  // The standard root mount must exist and be writable.
  assert.match(
    helpers,
    /is mounted readOnly at the controller\.paths root/,
    "a readOnly standard root mount must fail closed",
  );
  assert.match(
    helpers,
    /globalMounts must include the writable controller\.paths root/,
    "an explicit globalMounts without the writable standard root must fail closed",
  );
  // controller.paths is the single source for the three standard roots.
  assert.match(
    helpers,
    /controller\.paths\.%s must be a non-empty absolute path starting with \//,
    "an empty or relative standard root path must fail closed",
  );
  // A removed standard entry must fail closed, not silently unmount.
  assert.match(
    helpers,
    /\{\{- if not \(hasKey \$persistenceValues \$mapping\.key\) -\}\}/,
    "a missing standard persistence entry must fail closed before the mount derivation",
  );
  // The derived artifact's worker-profile consumer at render time: an
  // inline kubernetes profile that repeats a derived standard claim at
  // any other controller root diverges from the single source and fails
  // closed, while mappings on non-standard claims stay untouched.
  assert.match(
    helpers,
    /\$rootByClaim/,
    "the inline instance-config check must resolve the derived claim-to-root mapping",
  );
  assert.match(
    helpers,
    /instance config executor-profiles\.kubernetes volumes claim %q must mount at the derived controller root %q/,
    "a divergent manual volume mapping for a derived claim must fail closed",
  );
  assert.match(
    helpers,
    /\$declaredRoot := index \$volume "controller-root"/,
    "the declared controller root must be read with index (hyphenated key)",
  );
  // Both guards are scoped, not unconditional: the namespace guards fire
  // only when the chart actually derives a shared claim (the legacy
  // all-existingClaim posture — including a dedicated worker namespace —
  // must keep rendering), and the root check applies to the default
  // executor profile only (non-default profiles keep raw advanced
  // mappings supported unchecked).
  assert.match(
    helpers,
    /\$chartCreatesShared := false/,
    "the namespace guards must be conditioned on chart-created shared claims",
  );
  assert.match(
    helpers,
    /"chartCreated" \(empty \$entry\.existingClaim\)/,
    "the derived artifact must carry the provisioning fact, not a name shape",
  );
  assert.match(
    helpers,
    /\{\{- if \$mapping\.chartCreated -\}\}/,
    "chartCreatesShared must key on the artifact's chartCreated flag, not claim-name equality",
  );
  assert.match(
    helpers,
    /\{\{- if and \$chartCreatesShared \(kindIs "map" \$kubeProfile\)/,
    "the instance-config namespace guard must be conditioned on chart-created shared claims",
  );
  assert.match(
    helpers,
    /\$defaultTrusted := and \(not \(empty \$defaultProfile\)\) \(has \$defaultProfile \$kubeProfileNames\)/,
    "a declared default must be trusted only when it names a kubernetes profile",
  );
  assert.match(
    helpers,
    /\$enforceRoot := or \(not \$defaultTrusted\) \(eq \(index \$profile "name" \| default ""\) \$defaultProfile\)/,
    "the root check must apply to the trusted default executor profile only",
  );
  // Worker provisioning without the controller fails closed.
  const workerRbac = read("deploy/charts/pr-reviewer/templates/worker-rbac.yaml");
  assert.match(
    workerRbac,
    /workerExecutor\.mode kubernetes requires controller\.enabled/,
    "worker provisioning with the controller disabled must fail closed",
  );
  // CI pins the rendered contract: three chart-created PVCs, no
  // worker-rbac PVC, the durable-state name and retain policy, the
  // existingClaim posture, the relocated-root single-source, and each
  // fail-closed guard.
  const workflow = read(".github/workflows/charts.yaml");
  assert.ok(
    workflow.includes(`[ "$(grep -c '^kind: PersistentVolumeClaim$' /var/tmp/render-kubernetes-executor.yaml)" -eq 3 ]`),
    "charts.yaml must pin exactly three chart-created PVCs in the standard topology",
  );
  assert.ok(
    workflow.includes("worker-rbac must not render PVCs in the standard topology"),
    "charts.yaml must pin that worker-rbac renders no PVC in the standard topology",
  );
  assert.ok(
    workflow.includes(`index($0,"\\n  name: pr-reviewer-durable-state\\n")`),
    "charts.yaml must pin the durable-state PVC metadata name in the chart-created shared-claims topology (not its labels)",
  );
  assert.ok(
    workflow.includes(`index($0,"\\n  name: pr-reviewer\\n")`),
    "charts.yaml must pin the legacy single-chart-created-PVC posture keeping the bare-fullname durable-state claim",
  );
  assert.ok(
    workflow.includes("render-legacy-single-pvc.yaml"),
    "charts.yaml must pin the pre-#1767 example posture's durable-state continuity render",
  );
  assert.ok(
    workflow.includes("render-durable-state-adoption-pin.yaml"),
    "charts.yaml must pin the adoption path's explicit operator forceRename render",
  );
  assert.ok(
    workflow.includes("render-naming-prefix.yaml") &&
      workflow.includes("render-naming-suffix.yaml") &&
      workflow.includes("render-naming-override.yaml"),
    "charts.yaml must pin the entry-rename (prefix/suffix) and fullname-override continuity renders",
  );
  assert.ok(
    workflow.includes("helm.sh/resource-policy: keep"),
    "charts.yaml must pin the durable-state retain policy",
  );
  for (const message of [
    "must not redeclare the chart-created standard claim",
    "must not redeclare the chart-created durable-state claim",
    "must be an operator-provided existingClaim or a chart-created persistentVolumeClaim",
    "is required as the standard shared storage",
    "is required (the standard storage is single-source",
    "must be a non-empty absolute path starting with /",
    "must include the writable controller.paths root",
    "mounted readOnly at the controller.paths root",
    "requires workerExecutor.namespace",
    "requires controller.enabled",
    "must equal the release namespace",
    "must mount at the derived controller root",
  ]) {
    assert.ok(workflow.includes(message), `charts.yaml must pin the fail-closed guard: ${message}`);
  }
  assert.ok(
    workflow.includes(`grep -A1 'mountPath: /data/runs' /var/tmp/render-relocated-init-section.yaml | grep 'name: runs' > /dev/null`),
    "charts.yaml must pin the relocated-root single-source render",
  );
  assert.ok(
    workflow.includes("render-advanced-mapping.yaml"),
    "charts.yaml must pin the permissive side: a mapping on a non-standard claim keeps rendering",
  );
  assert.ok(
    workflow.includes("render-legacy-namespace.yaml"),
    "charts.yaml must pin the permissive side: the legacy all-existingClaim posture keeps rendering a dedicated worker namespace",
  );
  assert.ok(
    workflow.includes("render-non-default-divergent.yaml"),
    "charts.yaml must pin the permissive side: a non-default executor profile keeps raw advanced mappings supported",
  );
  // The operator-facing contract is documented.
  const chartReadme = read("deploy/charts/pr-reviewer/README.md");
  assert.match(chartReadme, /## Shared storage \(single source, #1767\)/);
  assert.match(chartReadme, /`pr-reviewer\.shared-volume-mappings`/);
});

test("#1736: durability is 'no fsGroup mount', never OnRootMismatch skipping — no doc keeps the false premise", () => {
  // Kubelet OnRootMismatch skips group application only when the volume
  // root mode is a superset of 0770 WITH setgid (requiresPermissionChange
  // in kubernetes pkg/volume/volume_linux.go), so a trusted non-group-
  // writable 2750 root NEVER matches. Any prose claiming the kubelet
  // stops re-applying once the root carries the group must stay gone —
  // that false premise was the review blocker on #1736.
  const helpers = read("deploy/charts/pr-reviewer/templates/_helpers.tpl");
  assert.doesNotMatch(helpers, /never re-applies|treats\s*\n?\s*the fixed roots as matching/, "helper comment must not claim OnRootMismatch skips a fixed root");
  assert.match(helpers, /superset of 0770[\s\S]*setgid set/, "helper comment must state the real skip condition");
  assert.match(helpers, /volume_linux\.go/, "helper comment must cite the kubelet source");
  const chartReadme = read("deploy/charts/pr-reviewer/README.md");
  assert.doesNotMatch(chartReadme, /makes the fix durable: once the/, "chart README must not keep the OnRootMismatch durability claim");
  assert.match(chartReadme, /no other workload mounts these claims with/, "chart README must name the real durability rule");
  const deployment = read("docs/self-hosted-deployment.md");
  assert.doesNotMatch(deployment, /kubelet no longer re-applies/, "deployment doc must not keep the OnRootMismatch durability claim");
  assert.match(deployment, /worker Jobs carry no `fsGroup`/, "deployment doc must pin the no-fsGroup worker rule");
  assert.match(deployment, /stat -c '%a %u %g'/, "deployment doc must keep the live root-shape check");
  const boundary = read("docs/architecture/executor-boundary.md");
  assert.doesNotMatch(boundary, /worker\s*\n?\s*pod pins `fsGroup/, "executor-boundary must not claim the worker pins fsGroup");
  assert.match(boundary, /MUST NOT carry\s*\n?\s*`fsGroup`/, "executor-boundary must state the worker no-fsGroup rule");
  // fix-roots needs uid 0, so the pod is not Pod Security `restricted`
  // compatible — an operator-facing constraint the chart README must state.
  assert.match(chartReadme, /Pod Security\s*\n?\s*`restricted`/, "chart README must name the Pod Security restricted constraint on fix-roots");
  assert.match(chartReadme, /`baseline`/, "chart README must name the profile that accepts fix-roots");
  // kubelet's restyle cannot be simulated in-repo: the durability check is
  // operator-side, and the doc must say so instead of implying coverage.
  assert.match(deployment, /[Nn]o repository test can simulate kubelet/, "deployment doc must state the live-cluster run is operator-side");
});

test("worker deployment defaults are chart-owned and emitted only in Kubernetes mode", () => {
  const helpers = read("deploy/charts/pr-reviewer/templates/_helpers.tpl");
  assert.match(helpers, /if \$kubeExecutor[\s\S]*PR_REVIEWER_KUBERNETES_DEPLOYMENT_DEFAULTS/);
  assert.match(helpers, /regexMatch "\^sha256:\[0-9a-f\]\{64\}\$"/);
  assert.match(helpers, /\.Chart\.AppVersion/);
  assert.match(helpers, /worker-deployment-defaults/);
  const defaultsHelper = /\{\{- define "pr-reviewer\.worker-deployment-defaults" -\}\}([\s\S]*?)\{\{- end -\}\}/.exec(helpers)?.[1] ?? "";
  // The unconditional key set must be EXACTLY the runtime's accepted
  // grammar: an added key would brick every controller startup with
  // 'unsupported field'. podLabels joins the set ONLY when non-empty (the
  // off-state key is genuinely absent), asserted right below.
  const dictLine = /dict "image"[^\n]*/.exec(defaultsHelper)?.[0] ?? "";
  const emittedKeys = [...dictLine.matchAll(/"([A-Za-z]+)"\s+(?:\(|\$worker\.)/g)].map((m) => m[1]).sort();
  assert.deepEqual(emittedKeys, ["image", "resources", "ttlSecondsAfterFinished"]);
  assert.match(
    defaultsHelper,
    /if not \(empty \$podLabels\)[\s\S]*set \$defaults "podLabels" \$podLabels/,
    "an empty podLabels block must never serialize",
  );
  assert.match(read("src/controller/main.ts"), /PR_REVIEWER_KUBERNETES_DEPLOYMENT_DEFAULTS/);
  assert.match(helpers, /PR_REVIEWER_KUBERNETES_SHARED_VOLUMES/);
  assert.match(helpers, /"controllerRoot" \$mapping\.controllerRoot/);
  assert.match(helpers, /"sharedVolumesJson" \$sharedVolumesJson/);
  assert.match(read("src/controller/main.ts"), /parseKubernetesSharedVolumes\(sharedVolumesText\)/);
  const example = parse(read("deploy/charts/pr-reviewer/examples/values-kubernetes-executor.yaml")) as {
    controller: { instanceConfig: string };
  };
  assert.doesNotMatch(example.controller.instanceConfig, /volumes:/, "standard example must inherit chart-derived shared volumes");
});

test("chart shared-volume JSON matches the runtime grammar", () => {
  const values = parse(read("deploy/charts/pr-reviewer/values.yaml")) as {
    controller: { paths: { durableStateDir: string; runsRoot: string; workspaceCacheRoot: string } };
  };
  // The chart projects each standard mapping to exactly {claim,
  // controllerRoot} (the runtime's closed key set) in the fixed
  // runs → workspace-cache order; for the default values the three
  // chart-created PVCs render <fullname>-<key>, release name
  // `pr-reviewer` included. Build the same JSON from the values source
  // of truth and require the runtime parser to accept it.
  const paths = values.controller.paths;
  const sharedJson = JSON.stringify([
    { claim: "pr-reviewer-runs", controllerRoot: paths.runsRoot },
    { claim: "pr-reviewer-workspace-cache", controllerRoot: paths.workspaceCacheRoot },
  ]);
  const parsed = parseKubernetesSharedVolumes(sharedJson);
  assert.deepEqual(parsed, JSON.parse(sharedJson));
  assert.equal(parsed[0]?.controllerRoot, paths.runsRoot);
  assert.equal(parsed[1]?.controllerRoot, paths.workspaceCacheRoot);
});

test("chart deployment-default JSON matches the runtime grammar, including digest pins", () => {
  const values = parse(read("deploy/charts/pr-reviewer/values.yaml")) as {
    workerExecutor: {
      image: { repository: string; tag?: string; digest?: string };
      resources: unknown;
      ttlSecondsAfterFinished: number;
    };
  };
  const chart = parse(read("deploy/charts/pr-reviewer/Chart.yaml")) as ChartYaml;
  const worker = values.workerExecutor;
  const imageFor = (digest: string | undefined) => {
    const tag = worker.image.tag || chart.appVersion;
    return digest ? `${worker.image.repository}:${tag}@${digest}` : `${worker.image.repository}:${tag}`;
  };
  const defaultsJson = (digest?: string) => JSON.stringify({
    image: imageFor(digest),
    ttlSecondsAfterFinished: worker.ttlSecondsAfterFinished,
    resources: worker.resources,
  });
  const parsed = parseKubernetesDeploymentDefaults(defaultsJson());
  assert.equal(parsed.image, `${worker.image.repository}:${chart.appVersion}`);
  assert.equal(parsed.ttlSecondsAfterFinished, worker.ttlSecondsAfterFinished);
  assert.deepEqual(parsed.resources, worker.resources);

  const digest = `sha256:${"a".repeat(64)}`;
  assert.equal(parseKubernetesDeploymentDefaults(defaultsJson(digest)).image, `${worker.image.repository}:${chart.appVersion}@${digest}`);
  assert.throws(
    () => parseKubernetesDeploymentDefaults(JSON.stringify({ ttl_seconds_after_finished: 1800 })),
    /unsupported field 'ttl_seconds_after_finished'/,
  );
  // podLabels round-trips through the runtime parser; the off-state key stays absent.
  assert.deepEqual(
    parseKubernetesDeploymentDefaults(JSON.stringify({
      image: imageFor(undefined),
      ttlSecondsAfterFinished: worker.ttlSecondsAfterFinished,
      resources: worker.resources,
      podLabels: { team: "platform" },
    })).podLabels,
    { team: "platform" },
  );
  assert.equal(parseKubernetesDeploymentDefaults(defaultsJson()).podLabels, null);
});

test("values.schema.json is structurally valid with fail-closed top level", () => {
  const schema = JSON.parse(read("deploy/charts/pr-reviewer/values.schema.json")) as Record<string, unknown>;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ["controller", "workerExecutor"]);
  const properties = schema.properties as Record<string, Record<string, unknown>>;
  const workerExecutor = properties.workerExecutor!;
  assert.deepEqual(workerExecutor.required, ["mode"]);
  assert.equal(workerExecutor.additionalProperties, false, "workerExecutor stays closed: podLabels is an explicit field");
  const workerExecutorProps = workerExecutor.properties as Record<string, { enum?: unknown; properties?: Record<string, unknown>; description?: string; type?: string; additionalProperties?: unknown }>;
  assert.deepEqual(workerExecutorProps.mode!.enum, ["disabled", "kubernetes"]);
  const image = workerExecutorProps.image!.properties as Record<string, unknown>;
  assert.ok("digest" in image);
  // workerExecutor.podLabels: string-valued map, the render-time guard
  // owns the grammar/reserved-key/cap enforcement.
  assert.equal(workerExecutorProps.podLabels!.type, "object");
  assert.deepEqual(workerExecutorProps.podLabels!.additionalProperties, { type: "string", maxLength: 63 });
  const values = parse(read("deploy/charts/pr-reviewer/values.yaml")) as { workerExecutor: { image: { repository: string }; podLabels?: unknown } };
  assert.equal(values.workerExecutor.image.repository, "ghcr.io/misospace/pr-reviewer-worker");
  assert.deepEqual(values.workerExecutor.podLabels, {}, "the off-state podLabels ships inert");
  // The bjw-s passthrough sections under controller stay permissive.
  assert.equal((properties.controller as Record<string, unknown>).additionalProperties, true);
  assert.equal((properties.global as Record<string, unknown>).additionalProperties, true);
});

test("every operator label surface is guarded at render time (reserved keys and grammar)", () => {
  const helpers = read("deploy/charts/pr-reviewer/templates/_helpers.tpl");
  // The guard mirrors the runtime grammars and refuses the hostile keys
  // themselves on ALL operator label surfaces — the library passes these
  // through verbatim, so the render is the only fence for them.
  assert.match(helpers, /is reserved for the product's own identity labels/);
  assert.match(helpers, /must be a qualified label key/);
  assert.match(helpers, /must be a Kubernetes label value/);
  assert.match(helpers, /must have at most 16 entries/);
  for (const path of [
    "workerExecutor.podLabels",
    "controller.defaultPodOptions.labels",
    "controller.defaultPodOptions.annotations",
    "controller.controllers.%s.extraSelectorLabels",
    "controller.controllers.%s.labels",
    "controller.controllers.%s.annotations",
    "controller.controllers.%s.pod.labels",
    "controller.controllers.%s.pod.annotations",
  ]) {
    assert.ok(helpers.includes(path), `the guard must cover ${path}`);
  }
  // The reserved set matches the runtime's (RESERVED_LABEL_KEYS plus the
  // pr-reviewer.io/ prefix rule).
  for (const key of [
    "app.kubernetes.io/managed-by", "app.kubernetes.io/name", "app.kubernetes.io/instance",
    "app.kubernetes.io/controller", "helm.sh/chart",
    "batch.kubernetes.io/controller-uid", "batch.kubernetes.io/job-name",
    "controller-uid", "job-name",
  ]) {
    assert.ok(helpers.includes(`"${key}"`), `the guard must reserve ${key}`);
  }
  assert.ok(helpers.includes('"pr-reviewer.io/"'));
  // CI renders the passthrough ON and both refusal directions.
  const workflow = read(".github/workflows/charts.yaml");
  assert.match(workflow, /workerExecutor\.podLabels=\{"team":"platform"/);
  assert.match(workflow, /controller\.defaultPodOptions\.labels=\{"team":"platform"\}/);
  assert.match(workflow, /reserved\/invalid pod label rendered/);
  // The refusal battery covers the selector-merge and object-metadata
  // surfaces too (the audit's bypass classes).
  assert.match(workflow, /controller\.controllers\.main\.extraSelectorLabels=\{"app\.kubernetes\.io\/managed-by":"evil"\}\|is reserved'/);
  assert.match(workflow, /controller\.controllers\.main\.extraSelectorLabels=\{"Bad Key":"x"\}\|qualified label key'/);
  assert.match(workflow, /controller\.controllers\.main\.labels=\{"app\.kubernetes\.io\/managed-by":"evil"\}\|is reserved'/);
  assert.match(workflow, /controller\.controllers\.main\.annotations=\{"app\.kubernetes\.io\/managed-by":"x"\}\|is reserved'/);
  // The Job identity keys refuse on both the worker and the controller surface.
  assert.match(workflow, /workerExecutor\.podLabels=\{"job-name":"x"\}\|is reserved'/);
  assert.match(workflow, /controller\.defaultPodOptions\.labels=\{"controller-uid":"x"\}\|is reserved'/);
  // An empty value is a valid label value: both surfaces render it.
  assert.match(workflow, /workerExecutor\.podLabels=\{"team":""\}/);
  assert.match(workflow, /controller\.defaultPodOptions\.labels=\{"team":""\}/);
});

test("#1709: worker model-endpoint egress exception is worker-only and fail-closed", () => {
  const values = parse(read("deploy/charts/pr-reviewer/values.yaml")) as {
    networkPolicy: Record<string, unknown>;
  };
  assert.deepEqual(
    values.networkPolicy.workerAdditionalEgress,
    [],
    "worker egress must default to the DNS + TLS posture without an override",
  );
  const schema = JSON.parse(read("deploy/charts/pr-reviewer/values.schema.json")) as {
    properties: {
      networkPolicy: {
        additionalProperties: boolean;
        properties: Record<string, { type?: string }>;
      };
    };
  };
  const netpolSchema = schema.properties.networkPolicy;
  assert.equal(netpolSchema.additionalProperties, false, "unknown policy keys must stay rejected");
  assert.equal(netpolSchema.properties.workerAdditionalEgress?.type, "array");
  const template = read("deploy/charts/pr-reviewer/templates/networkpolicy.yaml");
  // Each extension is consumed exactly once.
  assert.equal(
    template.match(/\{\{- with \.Values\.networkPolicy\.additionalEgress \}\}/g)?.length,
    1,
    "additionalEgress must be consumed exactly once (controller policy)",
  );
  assert.equal(
    template.match(/\{\{- with \.Values\.networkPolicy\.workerAdditionalEgress \}\}/g)?.length,
    1,
    "workerAdditionalEgress must be consumed exactly once (worker policy)",
  );
  // The worker consumption sits inside the worker policy document: after
  // the worker policy name, and the controller consumption before it.
  const workerDoc = template.indexOf("}}-worker");
  assert.ok(workerDoc > -1, "worker policy document marker must remain");
  assert.ok(
    template.indexOf("with .Values.networkPolicy.workerAdditionalEgress") > workerDoc,
    "workerAdditionalEgress must render only into the worker policy",
  );
  assert.ok(
    template.indexOf("with .Values.networkPolicy.additionalEgress") < workerDoc,
    "additionalEgress must stay in the controller policy",
  );
  // Fail closed: an exception with no rendered worker policy refuses,
  // and the guard shares ONE condition with the worker document gate
  // (a second mode-check could desynchronize from the guard).
  assert.match(
    template,
    /\{\{- fail "networkPolicy\.workerAdditionalEgress requires/,
    "a silently-dropped worker exception must refuse the render",
  );
  assert.equal(
    template.match(/dig "mode"/g)?.length,
    1,
    "the worker-policy render condition must be computed exactly once",
  );
  assert.match(template, /\{\{- if \$workerPolicy \}\}/, "the worker document must reuse the shared condition");
  // CI renders both leak directions and the refusals.
  const workflow = read(".github/workflows/charts.yaml");
  assert.match(workflow, /workerAdditionalEgress leaked into the controller policy/);
  assert.match(workflow, /additionalEgress leaked into the worker policy/);
  assert.match(
    workflow,
    /workerAdditionalEgress without a kubernetes worker executor must refuse/,
  );
  // Docs state the product fact: workers, not only the controller, need
  // the model endpoint.
  assert.match(read("deploy/charts/pr-reviewer/README.md"), /workerAdditionalEgress/);
  assert.match(read("deploy/charts/pr-reviewer/examples/README.md"), /workerAdditionalEgress/);
  assert.match(read("docs/self-hosted-deployment.md"), /workerAdditionalEgress/);
});

test("example values parse and stay non-privileged", () => {
  for (const example of [
    "values-controller-only.yaml",
    "values-kubernetes-executor.yaml",
    "values-external-postgres.yaml",
    "values-admin-oidc.yaml",
    "values-standard-config.yaml",
    "values-standard-minimal.yaml",
  ]) {
    const text = read(`deploy/charts/pr-reviewer/examples/${example}`);
    const values = parse(text) as Record<string, unknown> | null;
    assert.notEqual(values, null, `${example} must parse`);
    // No privileged overrides anywhere in an example.
    assert.doesNotMatch(text, /privileged:\s*true/);
    assert.doesNotMatch(text, /runAsUser:\s*0\b/);
    assert.doesNotMatch(text, /allowPrivilegeEscalation:\s*true/);
  }
  // The kubernetes-executor example really enables the executor.
  const kubernetes = parse(
    read("deploy/charts/pr-reviewer/examples/values-kubernetes-executor.yaml"),
  ) as { workerExecutor: Record<string, unknown> };
  assert.equal(kubernetes.workerExecutor.mode, "kubernetes");
});

test("chart env names never drift from the controller entrypoint", () => {
  const mainSource = read("src/controller/main.ts");
  const oidcSource = read("src/admin/oidc.ts");
  // FORGEJO_TOKEN is consumed by the platform seam's own env helper, not the
  // entrypoint directly.
  const platformSource = read("src/platform/forge-identity.ts") + read("src/platform/forgejo-auth.ts");
  for (const name of chartControllerEnvNames()) {
    // For the #1770 OIDC names, pin the actual env read: these names also
    // appear in refusal message strings, and a name-only check would pass
    // code that stopped consuming the variable. Legacy names keep the
    // original presence check because several are read through helpers like
    // portFromEnv(env, "PR_REVIEWER_ADMIN_PORT"), not a literal env access.
    const strict = name.startsWith("PR_REVIEWER_ADMIN_OIDC_") || name === "PR_REVIEWER_ADMIN_AUTH_MODE";
    assert.ok(
      strict
        ? oidcSource.includes(`env.${name}`)
        : mainSource.includes(name) || oidcSource.includes(name) || platformSource.includes(name),
      `chart sets ${name} but the controller does not read it`,
    );
  }
  // Credential material is env-wired through the documented prefix.
  assert.ok(mainSource.includes("PR_REVIEWER_CREDENTIAL_"));
  const helper = read("deploy/charts/pr-reviewer/templates/_helpers.tpl");
  for (const name of ["PR_REVIEWER_ADMIN_AUTH_MODE", "PR_REVIEWER_ADMIN_OIDC_ISSUER", "PR_REVIEWER_ADMIN_OIDC_CLIENT_ID", "PR_REVIEWER_ADMIN_OIDC_CLIENT_SECRET", "PR_REVIEWER_ADMIN_OIDC_REDIRECT_BASE", "PR_REVIEWER_ADMIN_OIDC_ALLOWED_SUBJECTS", "PR_REVIEWER_ADMIN_OIDC_ALLOWED_EMAILS", "PR_REVIEWER_ADMIN_OIDC_ALLOWED_GROUPS", "PR_REVIEWER_ADMIN_OIDC_SESSION_TTL_MS"]) assert.ok(helper.includes(name), name);
  const example = parse(read("deploy/charts/pr-reviewer/examples/values-admin-oidc.yaml")) as any;
  assert.equal(example.controller.admin.auth.mode, "oidc");
});

test("credential env name: chart helper sanitizes exactly like credentialEnvName (#1710)", () => {
  const mainSource = read("src/controller/main.ts");
  // The runtime derivation, pinned literally: the reference uppercased
  // with every non-alphanumeric character mapped to `_` (deliberately
  // many-to-one — colliding references share one operator Secret).
  assert.match(
    mainSource,
    /return `PR_REVIEWER_CREDENTIAL_\$\{reference\.toUpperCase\(\)\.replaceAll\(\/\[\^A-Z0-9\]\/g, "_"\)\}`;/,
    "credentialEnvName must keep the upper + [^A-Z0-9] → _ derivation",
  );
  const helpers = read("deploy/charts/pr-reviewer/templates/_helpers.tpl");
  const helperBlock =
    /\{\{- define "pr-reviewer\.credential-env-name"[\s\S]*?\{\{- end -\}\}/.exec(helpers)?.[0] ?? "";
  assert.ok(helperBlock, "the credential-env-name helper must stay defined");
  // The chart derivation: same character class, same replacement, and the
  // subject passed as regexReplaceAll's explicit SECOND argument. Piped
  // usage appends the piped value last, so `upper . | regexReplaceAll
  // "[^A-Z0-9]" "_"` matches the regex against the literal "_" and emits
  // the reference verbatim (#1710: 'model-key' rendered
  // PR_REVIEWER_CREDENTIAL_MODEL-KEY, unreadable by the runtime).
  assert.match(
    helperBlock,
    /regexReplaceAll "\[\^A-Z0-9\]" \(upper \.\) "_"/,
    "the chart credential-env-name helper must sanitize with the runtime's exact transform, subject as regexReplaceAll's second argument",
  );
  assert.doesNotMatch(
    helperBlock,
    /upper \.[^}]*\|\s*regexReplaceAll/,
    "never pipe into regexReplaceAll — the subject lands last and swaps with the replacement (#1710)",
  );
  // Both sides sanitize the SAME character class — the agreement itself.
  const chartClass = /regexReplaceAll "(\[\^A-Z0-9\])" \(upper \.\) "_"/.exec(helperBlock)?.[1];
  const runtimeClass = /replaceAll\(\/(\[\^A-Z0-9\])\/g/.exec(mainSource)?.[1];
  assert.ok(chartClass, "chart helper sanitize class must be extractable");
  assert.ok(runtimeClass, "runtime sanitize class must be extractable");
  assert.equal(chartClass, runtimeClass, "chart and runtime must sanitize the same character class");
  // Property-style references name exactly what the runtime reads; these
  // are the names the charts.yaml render assertions pin end to end.
  const envName = (reference: string) =>
    `PR_REVIEWER_CREDENTIAL_${reference.toUpperCase().replaceAll(/[^A-Z0-9]/g, "_")}`;
  assert.equal(envName("a-b"), "PR_REVIEWER_CREDENTIAL_A_B");
  assert.equal(envName("a.b"), "PR_REVIEWER_CREDENTIAL_A_B");
  assert.equal(envName("a_b"), "PR_REVIEWER_CREDENTIAL_A_B");
});

test("admin bind: chart sets the pod-wide wildcard, entrypoint allowlists literal addresses", () => {
  const mainSource = read("src/controller/main.ts");
  // The entrypoint accepts only literal loopback/wildcard addresses — a
  // hostname must never resolve-and-rebind the admin surface.
  for (const address of ['"127.0.0.1"', '"0.0.0.0"', '"::1"', '"::"']) {
    assert.ok(mainSource.includes(address), `src/controller/main.ts must allowlist ${address}`);
  }
  // The chart always binds the pod-wide wildcard when the admin surface is
  // enabled (that is what makes /healthz, /readyz and /metrics reachable),
  // and never with the admin surface disabled.
  const envTemplate = read("deploy/charts/pr-reviewer/templates/_helpers.tpl");
  assert.match(
    envTemplate,
    /admin\.enabled[\s\S]{0,700}PR_REVIEWER_ADMIN_BIND[\s\S]{0,80}value: "0\.0\.0\.0"/,
    "chart must set PR_REVIEWER_ADMIN_BIND=0.0.0.0 inside the admin-enabled block",
  );
  const monitor = read("deploy/charts/pr-reviewer/templates/servicemonitor.yaml");
  assert.match(
    monitor,
    /serviceMonitor\.enabled[\s\S]{0,200}controller\.admin\.enabled/,
    "serviceMonitor must fail closed when the admin surface is disabled",
  );
});

test("admin dashboard knob: default off, on renders an accepted spelling, requires the admin listener", () => {
  const values = parse(read("deploy/charts/pr-reviewer/values.yaml")) as {
    controller: { admin: Record<string, unknown> };
  };
  assert.equal(values.controller.admin.dashboard, false, "the dashboard must default off");

  const helpers = read("deploy/charts/pr-reviewer/templates/_helpers.tpl");
  // The env entry renders only under its own knob, INSIDE the
  // admin-enabled block (the trailing double `end` pins the nesting), and
  // OFF stays genuinely absent: no else branch emits the variable.
  assert.match(
    helpers,
    /\{\{- if \$v\.admin\.dashboard \}\}\n\{\{\/\*[\s\S]*?\*\/\}\}\n- name: PR_REVIEWER_ADMIN_DASHBOARD\n {2}value: "true"\n\{\{- end \}\}\n\{\{- end \}\}/,
    "PR_REVIEWER_ADMIN_DASHBOARD must render value \"true\" under admin.dashboard inside the admin block",
  );
  // "true" must stay an accepted ON spelling of the controller's lexical
  // check (#1621 keeps chart and entrypoint from drifting apart).
  const mainSource = read("src/controller/main.ts");
  const onSpellings = /const DASHBOARD_ON = \[([^\]]+)\]/.exec(mainSource)?.[1] ?? "";
  assert.ok(
    onSpellings.includes('"true"'),
    'src/controller/main.ts must keep "true" an accepted ON spelling of PR_REVIEWER_ADMIN_DASHBOARD',
  );
  // Fail closed at render time: the knob without the admin listener is a
  // contradiction, never a silently dropped setting.
  assert.match(
    helpers,
    /\{\{- if and \$v\.admin\.dashboard \(not \$v\.admin\.enabled\) -\}\}\n\{\{- fail "controller\.admin\.dashboard requires controller\.admin\.enabled/,
    "admin.dashboard without admin.enabled must fail the render",
  );
  // The closed admin schema must admit the boolean knob.
  const schema = JSON.parse(read("deploy/charts/pr-reviewer/values.schema.json")) as {
    properties: {
      controller: {
        properties: {
          admin: { additionalProperties: boolean; properties: Record<string, unknown> };
        };
      };
    };
  };
  assert.equal(schema.properties.controller.properties.admin.additionalProperties, false);
  assert.deepEqual(schema.properties.controller.properties.admin.properties.dashboard, {
    type: "boolean",
  });
});

test("#1855 checkpoint knob: default off, on renders an accepted spelling", () => {
  const values = parse(read("deploy/charts/pr-reviewer/values.yaml")) as {
    controller: Record<string, unknown>;
  };
  assert.equal(values.controller.checkpoints, false, "checkpoint recovery must default off");

  const helpers = read("deploy/charts/pr-reviewer/templates/_helpers.tpl");
  // The env entry renders only under its own knob, and OFF stays genuinely
  // absent: no else branch emits the variable (unset is the controller's OFF).
  assert.match(
    helpers,
    /\{\{- if \$v\.checkpoints \}\}\n\{\{\/\*[\s\S]*?\*\/\}\}\n- name: PR_REVIEWER_CHECKPOINTS\n {2}value: "true"\n\{\{- end \}\}/,
    "PR_REVIEWER_CHECKPOINTS must render value \"true\" under controller.checkpoints only",
  );
  // "true" must stay an accepted ON spelling of the controller's lexical check.
  const mainSource = read("src/controller/main.ts");
  const onSpellings = /const FLAG_ON = \[([^\]]+)\]/.exec(mainSource)?.[1] ?? "";
  assert.ok(
    onSpellings.includes('"true"'),
    'src/controller/main.ts must keep "true" an accepted ON spelling of PR_REVIEWER_CHECKPOINTS',
  );
  // The controller values schema carries the boolean knob.
  const schema = JSON.parse(read("deploy/charts/pr-reviewer/values.schema.json")) as {
    properties: { controller: { properties: Record<string, unknown> } };
  };
  assert.deepEqual(schema.properties.controller.properties.checkpoints, { type: "boolean" });
});

test("worker-executor Role grants the Secret verbs the credential projection path needs", () => {
  const template = read("deploy/charts/pr-reviewer/templates/worker-rbac.yaml");
  // (a) the Job lifecycle verbs, exactly.
  assert.match(
    template,
    /-\s+apiGroups: \["batch"\]\n\s+resources: \["jobs"\]\n\s+verbs: \["create", "get", "list", "delete"\]/,
  );
  // (b) the per-run credential Secret surface (InClusterCredentialStore:
  // create, get on conflict, replace, label-list, ownerReference patch,
  // delete).
  assert.match(
    template,
    /-\s+apiGroups: \[""\]\n\s+resources: \["secrets"\]\n\s+verbs: \["create", "get", "list", "update", "patch", "delete"\]/,
  );
  // (c) no rule names any resource outside jobs/secrets.
  const listed = [...template.matchAll(/^\s+resources: \[([^\]]*)\]$/gm)]
    .flatMap((match) => match[1]!.split(",").map((item) => item.trim().replace(/^"|"$/g, "")));
  assert.equal(listed.length, 2, "exactly the jobs and secrets rules");
  for (const resource of listed) {
    assert.ok(resource === "jobs" || resource === "secrets", `unexpected RBAC resource ${resource}`);
  }
  // (d) the CONTROLLER's service account is bound to exactly this Role.
  assert.match(
    template,
    /roleRef:\n\s+apiGroup: rbac\.authorization\.k8s\.io\n\s+kind: Role\n\s+name: \{\{ \$fullname \}\}-worker-executor/,
  );
  assert.match(
    template,
    /subjects:\n(?:\s+#[^\n]*\n)*\s+- kind: ServiceAccount\n\s+name: \{\{ \$controllerSaName \}\}/,
  );
  // (e) nothing cluster-scoped: no ClusterRole, and every namespaced kind
  // carries its namespace.
  assert.doesNotMatch(template, /kind:\s*ClusterRole/);
  const scoped = [...template.matchAll(/^kind: (?:Role|RoleBinding)\b/gm)];
  assert.equal(scoped.length, 2);
  for (const match of scoped) {
    assert.match(
      template.slice(match.index, match.index + 400),
      /namespace: \{\{ \$namespace \}\}/,
      `the ${match[0]} object must be namespace-scoped`,
    );
  }
});

test("Dockerfile: non-root USER 1000, exec-form entrypoint, worker argv", () => {
  const dockerfile = read(DOCKERFILE);
  assert.match(dockerfile, /^USER 1000$/m);
  assert.match(dockerfile, /^ENTRYPOINT \["node", "\/app\/dist\/index\.js"\]$/m);
  // One exec-form ENTRYPOINT per target (never a shell wrapper: the
  // controller's graceful drain and the worker's SIGTERM handling
  // require node itself to be PID 1).
  const entrypoints = dockerfile.split("\n").filter((line) => line.startsWith("ENTRYPOINT "));
  assert.equal(entrypoints.length, 2);
  for (const entrypoint of entrypoints) {
    assert.match(entrypoint, /^ENTRYPOINT \[[^\]]+\]$/);
  }
  const cmds = dockerfile.split("\n").filter((line) => line.startsWith("CMD "));
  assert.deepEqual(cmds, ['CMD ["controller"]', 'CMD ["worker"]']);
  // No committed dist, no shell transport, no node_modules in runtime.
  assert.doesNotMatch(dockerfile, /npm start|sh -c|bash -c/);
  assert.doesNotMatch(dockerfile, /COPY --from=build .*node_modules/);
  // Both production targets inherit the same runtime stage. The subprocess
  // boundary refuses every launch without pgrep, and git's https transport
  // has no trust store without the ca-certificates bundle (#1775: it is
  // only a Recommends, so --no-install-recommends drops it). Pin the
  // image contract: package list AND the in-layer assertions.
  assert.match(dockerfile, /apt-get install -y --no-install-recommends git procps ca-certificates/);
  assert.match(dockerfile, /command -v git && command -v pgrep && command -v pkill/);
  assert.match(dockerfile, /test -f \/etc\/ssl\/certs\/ca-certificates\.crt/);
  assert.match(dockerfile, /rm -rf \/var\/lib\/apt\/lists/);
  // #1910: both published targets inherit the revision label from the shared
  // runtime stage; the build workflow passes the exact source SHA as
  // GIT_REVISION so the label binds the image to its built commit.
  assert.match(dockerfile, /^ARG GIT_REVISION=""$/m);
  assert.match(dockerfile, /org\.opencontainers\.image\.revision="\$\{GIT_REVISION\}"/);
  // #1584: every external base image stays pinned by sha256 digest, and
  // the whole file builds on ONE base revision. Stage-name FROMs are
  // internal links, not registry references.
  const stageNames = new Set(
    [...dockerfile.matchAll(/^FROM \S+ AS ([a-z0-9-]+)$/gm)].map((match) => match[1]!),
  );
  const externalBases = [...dockerfile.matchAll(/^FROM (\S+)(?: AS [a-z0-9-]+)?$/gm)]
    .map((match) => match[1]!)
    .filter((reference) => !stageNames.has(reference));
  assert.equal(externalBases.length, 2, "build and runtime stages each pull one base image");
  const baseDigests = externalBases.map((reference) => {
    const pinned = /^[^\s@]+@sha256:([0-9a-f]{64})$/.exec(reference);
    assert.ok(pinned, `base image ${reference} must be pinned by sha256 digest, not a mutable tag`);
    return pinned[1]!;
  });
  assert.equal(new Set(baseDigests).size, 1, "both stages must pin the same base revision");
});

test("chart keeps dependency artifacts loadable and gitignored; CI gates render", () => {
  // Helm 4 applies .helmignore when READING the chart directory: ignoring
  // the dependency-build artifacts there hides the packaged bjw-s common
  // library at render time. They must NOT appear in .helmignore — the
  // repository .gitignore is what keeps them out of commits.
  const helmignore = read("deploy/charts/pr-reviewer/.helmignore");
  for (const forbidden of ["charts/", "Chart.lock", "*.tgz"]) {
    assert.ok(!helmignore.includes(forbidden), `.helmignore must not ignore ${forbidden}`);
  }
  const gitignore = read(".gitignore");
  for (const artifact of [
    "deploy/charts/pr-reviewer/charts/",
    "deploy/charts/pr-reviewer/Chart.lock",
  ]) {
    assert.ok(gitignore.includes(artifact), `.gitignore must ignore ${artifact}`);
  }
  const workflow = read(".github/workflows/charts.yaml");
  assert.match(workflow, /permissions:\s*\n\s*contents: read/);
  assert.match(workflow, /helm dependency build/);
  assert.match(workflow, /helm lint/);
  assert.match(workflow, /helm template/);
  assert.match(workflow, /kubeconform/);
  // actionlint's shellcheck pass rejects a bare `!` outside a condition
  // (SC2251: errexit is skipped): negative assertions use if/exit.
  assert.doesNotMatch(workflow, /^\s*!\s/gm);
});

test("#1704 image-publishing workflow: PR/main/tag triggers, PR/SHA/SemVer refs, fork trust boundary", () => {
  const path = ".github/workflows/publish-images.yaml";
  const workflow = read(path);
  const parsed = parse(workflow) as {
    on: {
      pull_request?: { branches?: string[] };
      push?: { branches?: string[]; tags?: string[] };
      workflow_dispatch: unknown;
    };
    permissions: { contents: string };
    concurrency: { group: string; "cancel-in-progress": boolean };
    jobs: Record<string, {
      if?: string;
      permissions: { contents: string; packages: string };
      steps: { id?: string; if?: string; uses?: string; run?: string; env?: Record<string, unknown>; with?: Record<string, unknown> }[];
    }>;
  };

  // ── Triggers (#1704): same-repo PRs, pushes to protected main, exact
  // `vX.Y.Z` tag pushes, and retained manual dispatch. #1742: the filter
  // itself excludes the floating git major tag (`v3`) and a floating
  // `vX.Y`, because such a push could only produce a run the strict
  // validation refuses: the spurious alarm #1742 removes.
  assert.ok(parsed.on, "triggers must parse");
  assert.deepEqual(
    Object.keys(parsed.on).sort(),
    ["pull_request", "push", "workflow_dispatch"],
  );
  assert.deepEqual(parsed.on.pull_request?.branches, ["main"], "PR runs must target main");
  assert.deepEqual(parsed.on.push?.branches, ["main"], "every push to main must publish");
  // GitHub filter patterns are globs, not regex, but they support
  // character classes with a following `+` quantifier (the documented
  // `v[12].[0-9]+.[0-9]+` shape). This matcher covers exactly that
  // subset: literals (dots included), `[...]` classes, and `+`.
  const ghFilterToRegExp = (pattern: string): RegExp => {
    let source = "";
    for (let i = 0; i < pattern.length; i++) {
      const ch = pattern[i]!;
      if (ch === "[") {
        const end = pattern.indexOf("]", i);
        assert.notEqual(end, -1, "unterminated character class in the tag filter");
        source += pattern.slice(i, end + 1);
        i = end;
        if (pattern[i + 1] === "+") {
          source += "+";
          i++;
        }
      } else {
        source += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      }
    }
    return new RegExp(`^${source}$`);
  };
  assert.deepEqual(
    parsed.on.push?.tags,
    ["v[0-9]+.[0-9]+.[0-9]+"],
    "only exact vX.Y.Z tag pushes may trigger the workflow",
  );
  const tagFilter = ghFilterToRegExp(parsed.on.push!.tags![0]!);
  for (const exact of ["v1.0.0", "v3.9.1", "v10.20.30"]) {
    assert.ok(tagFilter.test(exact), `the exact release tag ${exact} must trigger the workflow`);
  }
  for (const floating of ["v3", "v3.9", "v", "v3.", "v3.9.0-rc.1", "nightly"]) {
    assert.ok(
      !tagFilter.test(floating),
      `the floating/non-release ref ${floating} must never start an image-publication run`,
    );
  }
  // A canceled run would silently skip publishing the sha refs of the
  // commit it raced, so runs serialize per ref and never cancel.
  assert.match(parsed.concurrency.group, /publish-images-\$\{\{ github\.ref \}\}/);
  assert.equal(parsed.concurrency["cancel-in-progress"], false);

  // ── Two jobs, split by trust: publish (same-repo heads) vs. the fork
  // build/validation job.
  assert.deepEqual(Object.keys(parsed.jobs).sort(), ["build-fork-pr", "publish"]);
  const publish = parsed.jobs["publish"]!;
  const fork = parsed.jobs["build-fork-pr"]!;
  // Top-level permissions stay least-privileged; only the publish job
  // gains packages: write.
  assert.deepEqual(parsed.permissions, { contents: "read" });

  // ── Publish job: same-repository PRs and non-PR events; a fork
  // pull_request event never enters it.
  assert.match(
    publish.if ?? "",
    /github\.event_name != 'pull_request' \|\| github\.event\.pull_request\.head\.repo\.full_name == github\.repository/,
    "the publish job must refuse fork pull_request events",
  );
  assert.deepEqual(publish.permissions, { contents: "read", packages: "write" });

  // ── Fork job: forks only, `contents: read` ONLY (packages: write is not
  // granted), no GHCR login, no secret, and nothing pushed.
  assert.match(
    fork.if ?? "",
    /github\.event_name == 'pull_request' && github\.event\.pull_request\.head\.repo\.full_name != github\.repository/,
  );
  assert.deepEqual(
    fork.permissions,
    { contents: "read" },
    "fork PRs must not receive packages: write",
  );
  assert.equal(
    fork.steps.filter((step) => step.uses?.includes("docker/login-action")).length,
    0,
    "fork PRs must not log in to GHCR",
  );
  assert.ok(
    !JSON.stringify(fork).includes("secrets."),
    "no secret may be reachable from fork-PR code",
  );
  assert.equal(
    fork.steps.filter((step) => step.with?.["push"] === true).length,
    0,
    "fork PRs publish nothing",
  );
  // Fork PRs still build and validate both image targets locally.
  for (const target of ["controller", "worker"]) {
    assert.ok(
      fork.steps.some(
        (step) =>
          step.with?.["target"] === target &&
          step.with?.["push"] === false &&
          step.with?.["load"] === true,
      ),
      `fork PRs must build and locally validate the ${target} target`,
    );
    // #1910: the fork builds pin the revision label to the PR head commit,
    // and the validation steps assert the built image carries it — the
    // provenance contract is exercised, not just declared. #1911: the fork
    // builds ALSO offer the FORK's source URL — a fork build never silently
    // advertises unmodified upstream.
    const forkBuild = fork.steps.find(
      (step) => step.with?.["target"] === target && step.with?.["push"] === false,
    );
    assert.equal(
      forkBuild?.with?.["build-args"],
      "GIT_REVISION=${{ github.event.pull_request.head.sha }}\nSOURCE_OFFER_URL=${{ github.event.pull_request.head.repo.html_url }}\n",
      `the fork ${target} build must pin GIT_REVISION to the PR head and offer the fork's source URL`,
    );
    const forkValidation = fork.steps
      .map((step) => step.run ?? "")
      .filter((run) => run.includes(`pr-reviewer-${target}:ci`))
      .join("\n");
    assert.match(
      forkValidation,
      /org\.opencontainers\.image\.revision/,
      `the fork ${target} validation must check the image revision label`,
    );
  }
  // Fork code never writes the GHA cache the main builds read.
  assert.equal(
    fork.steps.filter((step) => step.with?.["cache-to"] !== undefined).length,
    0,
    "fork PRs must not export the GHA cache",
  );

  // ── Checkout provenance: the default pull_request checkout builds the
  // synthetic merge commit, which would tag sha-<head> on an artifact
  // built from the merge commit. Both jobs must pin the checkout ref to
  // the commit the tags name: the PR head in the publish job (github.sha
  // as the fallback for push and dispatch events) and the PR head in the
  // fork job it validates.
  const checkoutRef = (job: { steps: { uses?: string; with?: Record<string, unknown> }[] }): string => {
    const step = job.steps.find((entry) => entry.uses?.includes("actions/checkout"));
    assert.ok(step, "each job must carry a checkout step its provenance can be proven from");
    return String(step!.with?.["ref"] ?? "");
  };
  assert.equal(
    checkoutRef(publish),
    "${{ github.event.pull_request.head.sha || github.sha }}",
    "the publish job must build the tagged commit itself: the PR head, never the merge commit",
  );
  assert.equal(
    checkoutRef(fork),
    "${{ github.event.pull_request.head.sha }}",
    "the fork job must validate the PR head commit, never the merge commit",
  );

  // ── Tag contract on the publish job's build steps (r3 review): the build
  // steps push ONLY the immutable sha-<commit> ref. No build step may name a
  // moving ref (the pr-<number> ref or the exact SemVer release alias —
  // #1742: no floating alias of any shape): the steps carry no supersession
  // check, so an ungated alias push there could move a moving ref before the
  // guarded republish step ever ran. Every moving-ref write lives behind that
  // guard (asserted with the alias step below).
  const publishTagBlocks = publish.steps.flatMap(
    (step) => (typeof step.with?.["tags"] === "string" ? [step.with["tags"] as string] : []),
  ).filter((block) =>
    // Anchor the registry match to the start of a tag line (CodeQL 379,
    // js/incomplete-url-substring-sanitization: a bare `ghcr.io`
    // substring can match anywhere in the string, so an arbitrary host
    // may come before it). A qualifying block must contain a trimmed tag
    // line that begins with the full registry path template.
    block.split("\n").map((entry) => entry.trim()).some((entry) =>
      entry.startsWith("ghcr.io/${{ env.GHCR_OWNER }}/pr-reviewer-"),
    ),
  );
  assert.equal(publishTagBlocks.length, 2, "both publish build steps carry GHCR tags");
  for (const target of ["controller", "worker"]) {
    const block = publishTagBlocks.find((entry) => entry.includes(`pr-reviewer-${target}`))!;
    const lines = block
      .split("\n")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    // Exactly ONE ref: the immutable source-SHA tag, unconditional, wired
    // from the resolved SOURCE_SHA — the same resolved SHA for both targets.
    // A second line would be a moving ref escaping the guard.
    assert.deepEqual(
      lines,
      [`ghcr.io/\${{ env.GHCR_OWNER }}/pr-reviewer-${target}:sha-\${{ env.SOURCE_SHA }}`],
      `the ${target} build step must push ONLY the immutable sha ref: no pr ref, no SemVer or floating alias, no latest, no floating branch tag`,
    );
    // Belt and braces on the moving-ref coordinates: the resolved aliases
    // must not appear anywhere in a build step, so no build step can ever
    // become a second, unguarded moving-ref writer. #1742: the RELEASE_MAJOR
    // prefix also catches a (now-impossible) floating alias variable.
    for (const coordinate of ["PR_REF", "RELEASE_VERSION", "RELEASE_MAJOR"]) {
      assert.ok(!block.includes(coordinate), `the ${target} build tags must not reference ${coordinate}`);
    }
  }
  assert.match(workflow, /GHCR_OWNER=\$\{GITHUB_REPOSITORY_OWNER,,\}/);
  assert.doesNotMatch(workflow, /:latest|:v[0-9]/);
  // #1742: the whole workflow derives no floating alias anywhere (the
  // RELEASE_MAJOR prefix also catches a major-only alias variable).
  assert.doesNotMatch(workflow, /RELEASE_MAJOR/, "no floating alias may be derived");

  // ── The source SHA: one resolution step, and PR events anchor the
  // immutable refs to the PR HEAD commit (github.sha is the merge commit
  // there), every other event to the pushed/dispatched commit.
  assert.equal(
    publish.steps.filter((step) => (step.run ?? "").includes('echo "SOURCE_SHA=')).length,
    1,
    "exactly one step resolves SOURCE_SHA for both targets",
  );
  const coordsStep = publish.steps.find((step) => (step.run ?? "").includes('echo "SOURCE_SHA='))!;
  assert.equal(coordsStep.env?.["PR_HEAD_SHA"], "${{ github.event.pull_request.head.sha }}");
  assert.equal(coordsStep.env?.["DEFAULT_SHA"], "${{ github.sha }}");
  const coordsRun = coordsStep.run ?? "";
  assert.match(
    coordsRun,
    /if \[ "\$EVENT_NAME" = "pull_request" \]; then\s*\n\s*SOURCE_SHA="\$PR_HEAD_SHA"/,
    "PR runs must anchor the immutable refs to the PR HEAD commit",
  );
  assert.match(coordsRun, /SOURCE_SHA="\$DEFAULT_SHA"/);
  // Moving PR ref is pr-<number>, derived only for pull_request events.
  assert.match(coordsRun, /PR_REF="pr-\$PR_NUMBER"/);
  // The release alias derives only from a strictly validated vX.Y.Z tag:
  // the version is stripped of its v prefix, and a non-semver ref refuses
  // the run instead of producing a wrong alias. #1742: the exact version
  // is the only alias cut from the tag.
  assert.match(coordsRun, /version="\$\{REF_NAME#v\}"/);
  assert.match(
    coordsRun,
    /\^\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\(\[-\+\]\[0-9A-Za-z\.\-\]\+\)\?\$/,
    "release aliases require a strict X.Y.Z semver check",
  );
  assert.match(coordsRun, /refusing to derive a release alias/);
  assert.match(coordsRun, /RELEASE_VERSION=""/, "non-tag events must derive no release alias");
  // #1742: the exact version is the only release coordinate derived from
  // a release tag — the resolution step computes no floating alias by
  // any means (suffix-cut, cut, or a major/minor-shaped variable).
  assert.doesNotMatch(
    coordsRun,
    /RELEASE_MAJOR|\$\{\s*version\s*%|\$\{\s*VERSION\s*%|\bcut\b/,
    "the resolution step must derive no floating alias",
  );
  // ── The resume resolver (#1741): GHCR has no registry-side tag
  // immutability, so the workflow must never re-push an existing
  // sha-<commit> tag — but it must also not refuse the whole run when only
  // part of the pair is published. The per-target state is resolved by the
  // standalone script (exercised deterministically in its own test below),
  // and the workflow consumes it: the resolver runs before any push, and
  // EACH push step is gated on its own target being absent, so a rerun
  // reuses a present target and publishes only the missing one.
  const resolverStep = publish.steps.find((step) =>
    (step.run ?? "").includes("deploy/images/resolve-sha-tag-state.sh"),
  );
  assert.ok(resolverStep, "a step must resolve the published sha-tag state");
  assert.equal(resolverStep.id, "sha_state", "the resolver step must publish its outputs under id sha_state");
  assert.deepEqual(resolverStep.env, {
    CONTROLLER_TAG: "ghcr.io/${{ env.GHCR_OWNER }}/pr-reviewer-controller:sha-${{ env.SOURCE_SHA }}",
    WORKER_TAG: "ghcr.io/${{ env.GHCR_OWNER }}/pr-reviewer-worker:sha-${{ env.SOURCE_SHA }}",
  });
  // Each target's build/push runs only when that target's sha tag is absent;
  // a present target is reused untouched (never re-pushed, never moved).
  for (const target of ["controller", "worker"]) {
    const pushStep = publish.steps.find(
      (step) => step.with?.["target"] === target && step.with?.["push"] === true,
    );
    assert.ok(pushStep, `the ${target} target must be built and pushed`);
    assert.equal(
      pushStep.if,
      `steps.sha_state.outputs.${target}_state == 'absent'`,
      `the ${target} push must be gated on its own resolved sha-tag state being absent`,
    );
  }
  const resolverIndex = publish.steps.indexOf(resolverStep);
  const firstPushIndex = publish.steps.findIndex((step) => step.with?.["push"] === true);
  assert.ok(
    firstPushIndex !== -1 && resolverIndex < firstPushIndex,
    "the sha-tag resolver must run before any push step",
  );
  // ── The moving refs of EVERY target (reused or freshly built) converge in
  // ONE dedicated step: it repoints pr-<number>/exact SemVer (#1742: no
  // floating alias of any shape) at the manifest the immutable sha tag holds
  // (no rebuild, so a moving ref can never drift off the immutable digest,
  // and aliases lost when an earlier run died after the sha push are
  // recovered on the rerun). Combined with the build-tag contract above this
  // pins the ordering the r3 review demanded: the guarded script is the
  // workflow's ONLY moving-ref writer, so no write can precede the
  // supersession check inside it.
  const aliasStep = publish.steps.find((step) =>
    (step.run ?? "").includes("deploy/images/republish-moving-refs.sh"),
  );
  assert.ok(aliasStep, "a step must publish the moving refs of every target");
  assert.deepEqual(aliasStep.env, {
    GHCR_OWNER: "${{ env.GHCR_OWNER }}",
    SOURCE_SHA: "${{ env.SOURCE_SHA }}",
    PR_REF: "${{ env.PR_REF }}",
    RELEASE_VERSION: "${{ env.RELEASE_VERSION }}",
    CONTROLLER_STATE: "${{ steps.sha_state.outputs.controller_state }}",
    WORKER_STATE: "${{ steps.sha_state.outputs.worker_state }}",
    // The supersession guard reads the live coordinate through the forge
    // API with the workflow's own token; the runner-provided repository is
    // passed explicitly so the script never trusts a stale ambient value.
    GITHUB_REPOSITORY: "${{ github.repository }}",
    GITHUB_TOKEN: "${{ secrets.GITHUB_TOKEN }}",
  });
  const lastPushIndex = publish.steps.reduce(
    (last, step, i) => (step.with?.["push"] === true ? i : last),
    -1,
  );
  assert.ok(
    publish.steps.indexOf(aliasStep) > lastPushIndex,
    "the moving-refs step must run after the build-push steps",
  );
  // Both targets from the one Dockerfile, single-arch, pushed in one job —
  // the same checked-out commit is what makes the controller and worker
  // refs of one run share a source SHA.
  for (const target of ["controller", "worker"]) {
    assert.ok(
      publish.steps.some(
        (step) => step.with?.["target"] === target && step.with?.["push"] === true,
      ),
      `the ${target} target must be built and pushed`,
    );
    assert.match(workflow, new RegExp(`ghcr\\.io/\\$\\{\\{ env\\.GHCR_OWNER \\}\\}/pr-reviewer-${target}`));
  }
  assert.equal(publish.steps.filter((step) => step.with?.["platforms"] === "linux/amd64").length, 2);
  // #1910: the OCI revision label inside every published image must name the
  // same SOURCE_SHA the immutable tag is anchored to. #1911: every published
  // image ALSO carries the §13 source offer naming the actual source repository.
  for (const target of ["controller", "worker"]) {
    const pushStep = publish.steps.find(
      (step) => step.with?.["target"] === target && step.with?.["push"] === true,
    );
    assert.ok(pushStep, `the ${target} target must have a push step`);
    assert.equal(
      pushStep.with?.["build-args"],
      "GIT_REVISION=${{ env.SOURCE_SHA }}\nSOURCE_OFFER_URL=${{ github.server_url }}/${{ github.repository }}\n",
      `the ${target} build must pass the resolved SOURCE_SHA as GIT_REVISION and the actual source repository as SOURCE_OFFER_URL`,
    );
  }
  // #1910/#1939 review: wrong or missing build-arg wiring must fail the
  // publish RUN on every attempt, not only show up in the summary text. A
  // dedicated step re-reads the revision label of BOTH sha manifests —
  // freshly pushed and reused on a resume alike — and runs after every push
  // and BEFORE the moving-ref writer, so a rejected push cannot be promoted
  // by a rerun.
  const labelStep = publish.steps.find((step) =>
    (step.run ?? "").includes("deploy/images/verify-sha-tag-revision.sh"),
  );
  assert.ok(labelStep, "the publish job must re-verify the revision label of both sha manifests");
  assert.deepEqual(labelStep.env, {
    GHCR_OWNER: "${{ env.GHCR_OWNER }}",
    SOURCE_SHA: "${{ env.SOURCE_SHA }}",
  });
  assert.equal(labelStep.if, undefined, "the label check must run for reused and freshly pushed targets alike");
  const verifyScript = read("deploy/images/verify-sha-tag-revision.sh");
  assert.match(
    verifyScript,
    /--format '\{\{ index \.Image\.Config\.Labels "org\.opencontainers\.image\.revision" \}\}'/,
    "the label check must read the OCI revision label from the manifest config",
  );
  assert.doesNotMatch(
    verifyScript,
    /_STATE|return 0/,
    "the label check must not skip a target based on its resolved state",
  );
  for (const target of ["controller", "worker"]) {
    assert.match(
      verifyScript,
      new RegExp(`verify_target ${target}`),
      `the label check must verify the ${target} sha ref`,
    );
  }
  assert.ok(
    lastPushIndex < publish.steps.indexOf(labelStep) &&
      publish.steps.indexOf(labelStep) < publish.steps.indexOf(aliasStep),
    "the label check must run after every push and before any moving ref is written",
  );
  // GHA caching: PR builds read but never export; non-PR runs export
  // mode=max so publishing on every PR/commit does not rebuild the world.
  for (const step of publish.steps.filter((candidate) => candidate.with?.["cache-from"] !== undefined)) {
    assert.equal(step.with?.["cache-from"], "type=gha");
    assert.equal(
      step.with?.["cache-to"],
      "${{ github.event_name != 'pull_request' && 'type=gha,mode=max' || '' }}",
    );
  }
  // ── The run summary must carry the exact pull-able references for BOTH
  // images and the source commit they were built from. Each digest is wired
  // from BOTH sources the resume can produce: the freshly-built digest from
  // the gated build step AND the reused digest the resolver read for an
  // already-published tag (#1741) — so a recovery run still reports the full
  // pair, including the image it did not build itself.
  for (const target of ["controller", "worker"]) {
    const upper = target.toUpperCase();
    assert.match(
      workflow,
      new RegExp(`BUILT_${upper}_DIGEST: \\$\\{\\{ steps\\.${target}\\.outputs\\.digest \\}\\}`),
      `the summary must receive the freshly built ${target} digest`,
    );
    assert.match(
      workflow,
      new RegExp(`RESOLVED_${upper}_DIGEST: \\$\\{\\{ steps\\.sha_state\\.outputs\\.${target}_digest \\}\\}`),
      `the summary must receive the reused ${target} digest the resolver read`,
    );
    assert.match(
      workflow,
      new RegExp(`${upper}_STATE: \\$\\{\\{ steps\\.sha_state\\.outputs\\.${target}_state \\}\\}`),
      `the summary must receive the resolved ${target} state`,
    );
  }
  const summaryStep = publish.steps.find((step) => (step.run ?? "").includes("GITHUB_STEP_SUMMARY"))?.run ?? "";
  assert.notEqual(summaryStep, "", "a step must write the run summary");
  assert.equal(summaryStep.includes("SOURCE_SHA"), true, "the summary step must receive the resolved source SHA");
  // The summary picks the reused digest when present, else the built one, so a
  // resume reports the immutable reference it preserved rather than a rebuild.
  for (const target of ["controller", "worker"]) {
    const upper = target.toUpperCase();
    assert.match(
      summaryStep,
      new RegExp(`${upper}_DIGEST="\\$\\{RESOLVED_${upper}_DIGEST:-\\$BUILT_${upper}_DIGEST\\}"`),
      `the summary must prefer the reused ${upper} digest over the built one`,
    );
  }
  // Anchor to the brace group redirected into the summary itself: the
  // same references are echoed to the job log, and the log echo alone
  // must not satisfy the contract.
  const summaryBlock = /\n[ \t]*\{[\s\S]*?\n[ \t]*\} >> "\$GITHUB_STEP_SUMMARY"/.exec(summaryStep)?.[0] ?? "";
  assert.notEqual(summaryBlock, "", "a brace block must be redirected into GITHUB_STEP_SUMMARY");
  assert.match(summaryBlock, /Source commit: \\?`\$\{SOURCE_SHA\}\\?`/);
  assert.match(summaryBlock, /sha-\$\{SOURCE_SHA\}/, "the summary must state the immutable sha refs");
  assert.match(
    summaryBlock,
    /org\.opencontainers\.image\.revision=\$\{SOURCE_SHA\}/,
    "the summary must state the OCI revision label binding (#1910)",
  );
  // #1939 review: verification now covers reused manifests too, so the
  // summary may state the binding for the whole pair — and must claim no
  // ref went unchecked.
  assert.doesNotMatch(summaryStep, /VERIFIED=/);
  assert.match(
    summaryBlock,
    /Both \\?`sha-\$\{SOURCE_SHA\}\\?` manifests were read back and carry the OCI label/,
    "the summary must state the verified binding for both manifests",
  );
  assert.match(
    summaryBlock,
    /each reused manifest was re-read and verified/,
    "the summary must state that reused manifests were verified, not assumed",
  );
  assert.doesNotMatch(
    summaryBlock,
    /not verified here/,
    "the summary must not disclose an unverified reused ref: it is now checked",
  );
  for (const target of ["controller", "worker"]) {
    assert.match(
      summaryBlock,
      new RegExp(`pr-reviewer-${target}@\\$\\{${target.toUpperCase()}_DIGEST\\}`),
      `the run summary block must carry the ${target} image@digest reference`,
    );
  }
  // Checkout never hands its token to the build, and GHCR login uses the
  // workflow's own GITHUB_TOKEN — no other credential surface exists.
  for (const job of [publish, fork]) {
    for (const checkout of job.steps.filter((step) => step.uses?.includes("actions/checkout"))) {
      assert.equal((checkout.with ?? {})["persist-credentials"], false);
    }
    // Every action is pinned by commit SHA (40 hex chars), matching the
    // repository-wide pinning convention.
    for (const uses of job.steps.map((step) => step.uses ?? "")) {
      if (uses) assert.match(uses, /@[0-9a-f]{40}( # |$)/, `${uses} must be pinned by commit SHA`);
    }
  }
  const login = publish.steps.find((step) => step.uses?.includes("docker/login-action"));
  assert.ok(login, "the publish job must log in to GHCR");
  assert.equal((login.with ?? {})["registry"], "ghcr.io");
  assert.equal((login.with ?? {})["password"], "${{ secrets.GITHUB_TOKEN }}");
  assert.deepEqual(
    [...new Set([...workflow.matchAll(/\$\{\{ secrets\.[A-Z_]+ \}\}/g)].map((match) => match[0]))],
    ["${{ secrets.GITHUB_TOKEN }}"],
    "the workflow's own GITHUB_TOKEN is the only secret in play",
  );
});

// #1741: the sha-tag state resolver is the single decision point for whether
// each image target is reused or published. It is exercised here with a
// STUBBED `docker` (no live registry writes), so the control flow is a
// deterministic regression test, not a regex over YAML. The stub reads
// CONTROLLER_STATE / WORKER_STATE (present | absent | ambiguous |
// present-no-digest) plus the per-target digest, and emulates the two
// registry reads the resolver makes: `docker manifest inspect` (presence +
// the 404/ambiguous answer) and `docker buildx imagetools inspect` (the
// digest a present tag resolves to).
const RESOLVER = "deploy/images/resolve-sha-tag-state.sh";
const CTRL_DIGEST = `sha256:${"a".repeat(64)}`;
const WORKER_DIGEST = `sha256:${"b".repeat(64)}`;

function runResolver(states: {
  controller: "present" | "absent" | "absent-notfound" | "ambiguous" | "auth-denial" | "present-no-digest";
  worker: "present" | "absent" | "absent-notfound" | "ambiguous" | "auth-denial" | "present-no-digest";
}): { status: number | null; outputs: Record<string, string> } {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "resolver-"));
  const docker = join(dir, "docker");
  writeFileSync(
    docker,
    [
      "#!/usr/bin/env bash",
      'sub="$1"; shift',
      'tag="${@: -1}"',
      'which=controller; [ "$tag" = "$WORKER_TAG" ] && which=worker',
      'state_var="${which^^}_STATE"',
      'if [ "$sub" = manifest ]; then',
      '  case "${!state_var}" in',
      '    present|present-no-digest) echo \'{"schemaVersion":2}\'; exit 0;;',
      '    absent) echo "errors: MANIFEST_UNKNOWN: manifest unknown"; exit 1;;',
      '    absent-notfound) echo "$tag: not found"; exit 1;;',
      '    ambiguous) echo "error: x509: certificate signed by unknown authority"; exit 1;;',
      '    auth-denial) echo "errors: unauthorized: basic credential not found"; exit 1;;',
      "  esac",
      "fi",
      'if [ "$sub" = buildx ]; then',
      '  case "${!state_var}" in',
      '    present) echo "Name: $tag"; dvar="${which^^}_DIGEST"; echo "Digest: ${!dvar}"; exit 0;;',
      '    present-no-digest) echo "Name: $tag"; exit 0;;',
      "  esac",
      '  echo "not found"; exit 1',
      "fi",
      "exit 1",
    ].join("\n"),
  );
  chmodSync(docker, 0o755);
  const outFile = join(dir, "github_output.txt");
  const result = spawnSync("bash", [RESOLVER], {
    encoding: "utf8",
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      HOME: process.env.HOME,
      CONTROLLER_TAG: "ghcr.io/o/pr-reviewer-controller:sha-cafe",
      WORKER_TAG: "ghcr.io/o/pr-reviewer-worker:sha-cafe",
      CONTROLLER_STATE: states.controller,
      WORKER_STATE: states.worker,
      CONTROLLER_DIGEST: CTRL_DIGEST,
      WORKER_DIGEST: WORKER_DIGEST,
      GITHUB_OUTPUT: outFile,
    },
  });
  const outputs: Record<string, string> = {};
  try {
    for (const line of readFileSync(outFile, "utf8").split("\n")) {
      const i = line.indexOf("=");
      if (i > 0) outputs[line.slice(0, i)!] = line.slice(i + 1);
    }
  } catch {
    /* no output written */
  }
  return { status: result.status, outputs };
}

test("#1741 resolver resumes a half-published pair, reuses present tags, fails closed on ambiguity", () => {
  // The exact bug: controller published, worker failed. The rerun must reuse
  // the controller tag (its digest preserved, NOT re-pushed) and publish the
  // worker — exit 0 with the full pair addressable.
  const partial = runResolver({ controller: "present", worker: "absent" });
  assert.equal(partial.status, 0, "a half-published pair resumes without error");
  assert.equal(partial.outputs["controller_state"], "present");
  assert.equal(partial.outputs["controller_digest"], CTRL_DIGEST, "the reused controller digest is preserved");
  assert.equal(partial.outputs["worker_state"], "absent");
  assert.equal(partial.outputs["worker_digest"], undefined, "an absent target carries no digest to reuse");

  // The symmetric half: worker already present, controller missing.
  const other = runResolver({ controller: "absent", worker: "present" });
  assert.equal(other.status, 0);
  assert.equal(other.outputs["controller_state"], "absent");
  assert.equal(other.outputs["worker_state"], "present");
  assert.equal(other.outputs["worker_digest"], WORKER_DIGEST);

  // Both already published: the run verifies and reuses both, publishing
  // neither (and moving nothing).
  const both = runResolver({ controller: "present", worker: "present" });
  assert.equal(both.status, 0);
  assert.deepEqual(
    { ...both.outputs },
    {
      controller_state: "present",
      controller_digest: CTRL_DIGEST,
      worker_state: "present",
      worker_digest: WORKER_DIGEST,
    },
  );

  // First publish: both absent, both built.
  const fresh = runResolver({ controller: "absent", worker: "absent" });
  assert.equal(fresh.status, 0);
  assert.deepEqual(
    { ...fresh.outputs },
    { controller_state: "absent", worker_state: "absent" },
  );

  // Ambiguous registry answers still fail CLOSED — never push over uncertain
  // state — whether the ambiguity is on the controller or the worker.
  assert.notEqual(runResolver({ controller: "ambiguous", worker: "absent" }).status, 0, "controller ambiguity fails closed");
  assert.notEqual(runResolver({ controller: "absent", worker: "ambiguous" }).status, 0, "worker ambiguity fails closed");
  // #252 adversarial boundary: an authorization failure whose text contains
  // the phrase "not found" ("basic credential not found") must NEVER classify
  // as absent — only the registry's ": not found" suffix form counts, exactly
  // like the chart guard in publish-chart.yaml.
  assert.notEqual(
    runResolver({ controller: "auth-denial", worker: "absent" }).status,
    0,
    "an auth error containing 'not found' fails closed, never classifies absent",
  );
  assert.notEqual(
    runResolver({ controller: "absent", worker: "auth-denial" }).status,
    0,
    "a worker auth error containing 'not found' fails closed too",
  );
  // The strict form of the same phrase still classifies as absent, so the
  // tightening does not refuse genuine 404s reported as "<ref>: not found".
  const colonAbsence = runResolver({ controller: "absent-notfound", worker: "absent" });
  assert.equal(colonAbsence.status, 0);
  assert.equal(colonAbsence.outputs["controller_state"], "absent", '": not found" is an explicit registry absence');
  // The classifier itself carries the load-bearing leading colon.
  const resolverScript = read(RESOLVER);
  assert.match(resolverScript, /: not found/, "the absent classifier requires the colon before 'not found'");
  assert.doesNotMatch(resolverScript, /\|not found/, "a bare 'not found' alternative must not return");
  // A present tag whose digest cannot be read is uncertain too: it must not be
  // reused with a blank/unverifiable reference.
  assert.notEqual(
    runResolver({ controller: "present-no-digest", worker: "absent" }).status,
    0,
    "a present tag with an unreadable digest fails closed",
  );
});

// #1741 review: the build steps push only the immutable sha ref, so this
// script is the workflow's ONLY moving-ref writer: it repoints every
// target's moving refs at the sha manifest (reused targets at the preserved
// one, freshly built targets at the one their build step just pushed), all
// behind the supersession guard. Exercised with a STUBBED `docker` that
// records each invocation, so the exact registry writes are a deterministic
// regression test, not a regex over YAML.
const MOVING_REFS = "deploy/images/republish-moving-refs.sh";

// A realistic full commit SHA: the supersession guard compares the run's
// SOURCE_SHA against the 40-hex object the forge API reports, so the fixture
// must be shaped like the real value it stands in for.
const MOVING_SOURCE_SHA = "c".repeat(40);
const SUPERSEDED_SHA = "d".repeat(40);
const TAG_OBJECT_SHA = "e".repeat(40);
const FAKE_TOKEN = "gho_FAKE_TOKEN_VALUE_1234567890";

// STUBBED `curl` for the supersession guard: records every invocation's
// argv, consumes (and discards) the stdin header config the script pipes in,
// and answers with a canned git-ref / git-tag body per API_MODE scenario.
function writeCurlStub(dir: string): void {
  const curl = join(dir, "curl");
  writeFileSync(
    curl,
    [
      "#!/usr/bin/env bash",
      'printf "%s\\n" "$*" >> "$CURL_CALLS_FILE"',
      "cat > /dev/null",
      'url=""',
      'for a in "$@"; do case "$a" in http*) url="$a";; esac; done',
      'case "${API_MODE:-ok}" in',
      "  http-fail) exit 22;;",
      "  garbage) printf 'upstream returned something unparseable'; exit 0;;",
      "esac",
      '# An annotated tag ref points at a tag OBJECT, not the commit.',
      'ref_sha="$LIVE_SHA"',
      '[ "${TAG_REF_TYPE:-commit}" = tag ] && ref_sha="$TAG_OBJECT_SHA"',
      'case "$url" in',
      '  */git/ref/tags/*)',
      '    printf \'{"ref":"refs/tags/v1.2.3","object":{"sha":"%s","type":"%s","url":"u"}}\\n\' "$ref_sha" "${TAG_REF_TYPE:-commit}";;',
      "  */git/tags/*)",
      '    printf \'{"tag":"v1.2.3","object":{"sha":"%s","type":"commit","url":"u"}}\\n\' "$LIVE_SHA";;',
      '  */git/ref/*)',
      '    printf \'{"ref":"refs/pull/7/head","node_id":"n","url":"u","object":{"sha":"%s","type":"commit","url":"u"}}\\n\' "$LIVE_SHA";;',
      "  *) exit 22;;",
      "esac",
    ].join("\n"),
  );
  chmodSync(curl, 0o755);
}

function runMovingRefs(env: {
  controller: string;
  worker: string;
  prRef?: string;
  releaseVersion?: string;
  dockerFail?: boolean;
  // Forge-API emulation for the supersession guard: the sha the live
  // coordinate resolves to (default: this run's SOURCE_SHA, i.e. current),
  // plus the stubbed curl scenario and the tag-ref answer shape.
  live?: string;
  apiMode?: "ok" | "http-fail" | "garbage" | "pretty";
  tagRefType?: "commit" | "tag";
}): { status: number | null; calls: string[]; apiCalls: string[]; stdout: string } {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "moving-refs-"));
  const callsFile = join(dir, "calls.txt");
  const apiCallsFile = join(dir, "api-calls.txt");
  const docker = join(dir, "docker");
  writeFileSync(
    docker,
    [
      "#!/usr/bin/env bash",
      'printf "%s\\n" "$*" >> "$CALLS_FILE"',
      'if [ -n "${DOCKER_FAIL:-}" ]; then exit 1; fi',
    ].join("\n"),
  );
  chmodSync(docker, 0o755);
  const live = env.live ?? MOVING_SOURCE_SHA;
  const mode = env.apiMode ?? "ok";
  writeCurlStub(dir);
  if (mode === "pretty") {
    // A pretty-printed variant of the same answer: JSON whitespace is
    // insignificant, so the guard must not depend on the API compacting.
    writeFileSync(
      join(dir, "curl"),
      [
        "#!/usr/bin/env bash",
        'printf "%s\\n" "$*" >> "$CURL_CALLS_FILE"',
        "cat > /dev/null",
        'url=""',
        'for a in "$@"; do case "$a" in http*) url="$a";; esac; done',
        'case "$url" in',
        '  */git/ref/*)',
        '    printf \'{\\n  "ref": "refs/pull/7/head",\\n  "object": {\\n    "sha": "%s",\\n    "type": "commit"\\n  }\\n}\\n\' "$LIVE_SHA";;',
        "  *) exit 22;;",
        "esac",
      ].join("\n"),
    );
    chmodSync(join(dir, "curl"), 0o755);
  }
  const result = spawnSync("bash", [MOVING_REFS], {
    encoding: "utf8",
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      HOME: process.env.HOME,
      GHCR_OWNER: "o",
      SOURCE_SHA: MOVING_SOURCE_SHA,
      CONTROLLER_STATE: env.controller,
      WORKER_STATE: env.worker,
      PR_REF: env.prRef ?? "",
      RELEASE_VERSION: env.releaseVersion ?? "",
      GITHUB_REPOSITORY: "o/r",
      GITHUB_TOKEN: FAKE_TOKEN,
      CALLS_FILE: callsFile,
      CURL_CALLS_FILE: apiCallsFile,
      LIVE_SHA: live,
      TAG_OBJECT_SHA,
      ...(env.tagRefType ? { TAG_REF_TYPE: env.tagRefType } : {}),
      ...(env.dockerFail ? { DOCKER_FAIL: "1" } : {}),
      ...(mode !== "ok" ? { API_MODE: mode } : {}),
    },
  });
  const lines = (file: string): string[] => {
    try {
      return readFileSync(file, "utf8").split("\n").filter((line) => line.length > 0);
    } catch {
      return [];
    }
  };
  return {
    status: result.status,
    calls: lines(callsFile),
    apiCalls: lines(apiCallsFile),
    stdout: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}

test("#1741 moving refs of every target repoint at the sha manifest behind the guard", () => {
  // Half-published PR rerun: the reused controller's pr ref is repointed at
  // the exact sha manifest it already holds, and the freshly built worker's
  // pr ref is written here too — the build step pushed ONLY its sha ref, so
  // no alias exists (or moves) before the guard runs.
  const half = runMovingRefs({ controller: "present", worker: "absent", prRef: "pr-7" });
  assert.equal(half.status, 0);
  assert.deepEqual(half.calls, [
    `buildx imagetools create -t ghcr.io/o/pr-reviewer-controller:pr-7 ghcr.io/o/pr-reviewer-controller:sha-${MOVING_SOURCE_SHA}`,
    `buildx imagetools create -t ghcr.io/o/pr-reviewer-worker:pr-7 ghcr.io/o/pr-reviewer-worker:sha-${MOVING_SOURCE_SHA}`,
  ]);

  // Release-tag resume: every reused target gets its exact SemVer alias
  // repointed (#1742: the only release alias), each at its own sha manifest.
  const release = runMovingRefs({
    controller: "present",
    worker: "present",
    releaseVersion: "1.2.3",
  });
  assert.equal(release.status, 0);
  assert.deepEqual(release.calls, [
    `buildx imagetools create -t ghcr.io/o/pr-reviewer-controller:1.2.3 ghcr.io/o/pr-reviewer-controller:sha-${MOVING_SOURCE_SHA}`,
    `buildx imagetools create -t ghcr.io/o/pr-reviewer-worker:1.2.3 ghcr.io/o/pr-reviewer-worker:sha-${MOVING_SOURCE_SHA}`,
  ]);

  // First publish: the build steps pushed only the sha refs, so the script
  // writes every moving ref for the freshly built targets as well — again
  // only after the supersession guard confirmed this run owns the coordinate.
  const fresh = runMovingRefs({ controller: "absent", worker: "absent", prRef: "pr-7" });
  assert.equal(fresh.status, 0);
  assert.deepEqual(fresh.calls, [
    `buildx imagetools create -t ghcr.io/o/pr-reviewer-controller:pr-7 ghcr.io/o/pr-reviewer-controller:sha-${MOVING_SOURCE_SHA}`,
    `buildx imagetools create -t ghcr.io/o/pr-reviewer-worker:pr-7 ghcr.io/o/pr-reviewer-worker:sha-${MOVING_SOURCE_SHA}`,
  ]);

  // An event with no moving refs (a `main` push) is a no-op for either
  // state: imagetools is never invoked just to retag the sha ref onto itself.
  const noAliases = runMovingRefs({ controller: "present", worker: "present" });
  assert.equal(noAliases.status, 0);
  assert.deepEqual(noAliases.calls, []);
  const freshNoAliases = runMovingRefs({ controller: "absent", worker: "absent" });
  assert.equal(freshNoAliases.status, 0);
  assert.deepEqual(freshNoAliases.calls, []);

  // A failed retag must fail the step, not degrade into the no-op skip path.
  const failed = runMovingRefs({ controller: "present", worker: "absent", prRef: "pr-7", dockerFail: true });
  assert.notEqual(failed.status, 0, "a failed imagetools create propagates as a step failure");
  assert.equal(failed.calls.length, 1, "the attempted write is still recorded");

  // A state outside the resolver's present|absent vocabulary is uncertain
  // publication state: refuse, never silently skip.
  const unknown = runMovingRefs({ controller: "present-no-digest", worker: "absent", prRef: "pr-7" });
  assert.notEqual(unknown.status, 0, "an unknown state fails closed");
  assert.deepEqual(unknown.calls, [], "no registry write happens for an unknown state");
});

test("#1741 r2: only the run that still owns the moving-ref coordinate may retag", () => {
  // The regression this closes: a rerun of a SUPERSEDED PR workflow run (the
  // PR has since moved to a newer head) must not repoint pr-<number> back at
  // the older commit's sha manifest — the pre-#1741 run simply refused there.
  const stalePr = runMovingRefs({ controller: "present", worker: "absent", prRef: "pr-7", live: SUPERSEDED_SHA });
  assert.notEqual(stalePr.status, 0, "a superseded PR rerun fails closed");
  assert.match(stalePr.stdout, /superseded run/i);
  assert.deepEqual(stalePr.calls, [], "a superseded PR rerun performs no registry write");
  assert.match(stalePr.apiCalls.join("\n"), /\/repos\/o\/r\/git\/ref\/pull\/7\/head$/, "the guard resolves the live PR head ref");

  // The live release coordinate behaves the same: a rerun whose tag no longer
  // resolves to SOURCE_SHA is refused instead of dragging the aliases back.
  const staleTag = runMovingRefs({
    controller: "present",
    worker: "present",
    releaseVersion: "1.2.3",
    live: SUPERSEDED_SHA,
  });
  assert.notEqual(staleTag.status, 0, "a run whose release tag no longer resolves to SOURCE_SHA fails closed");
  assert.deepEqual(staleTag.calls, [], "a superseded release rerun performs no registry write");

  // Current runs still pass: the annotated-tag chain, where the tag ref
  // points at a tag OBJECT that dereferences to the run's commit.
  const annotated = runMovingRefs({
    controller: "present",
    worker: "present",
    releaseVersion: "1.2.3",
    tagRefType: "tag",
  });
  assert.equal(annotated.status, 0, "an annotated tag is dereferenced and, at SOURCE_SHA, still republishes");
  assert.equal(annotated.calls.length, 2, "both reused targets republish after the confirmed check");
  assert.ok(
    annotated.apiCalls.some((call) => call.includes(`/git/tags/${TAG_OBJECT_SHA}`)),
    "the tag object is dereferenced through the tag API",
  );

  // Uncertain forge answers fail CLOSED exactly like uncertain registry
  // answers: an HTTP failure (#252: the failure itself, not a benign
  // stand-in) and an unparseable answer both refuse before any write.
  const httpFail = runMovingRefs({ controller: "present", worker: "absent", prRef: "pr-7", apiMode: "http-fail" });
  assert.notEqual(httpFail.status, 0, "a failed forge API call fails closed");
  assert.ok(httpFail.apiCalls.length > 0, "the refusal came from the API answer, not a crash before it");
  assert.deepEqual(httpFail.calls, [], "no registry write follows an uncertain forge answer");
  const garbage = runMovingRefs({ controller: "present", worker: "absent", prRef: "pr-7", apiMode: "garbage" });
  assert.notEqual(garbage.status, 0, "an unparseable forge answer fails closed");
  assert.ok(garbage.apiCalls.length > 0, "the refusal came from parsing the answer, not a crash before it");
  assert.deepEqual(garbage.calls, [], "no registry write follows an unparseable forge answer");

  // JSON whitespace is insignificant: a pretty-printed answer still matches.
  const pretty = runMovingRefs({ controller: "present", worker: "absent", prRef: "pr-7", apiMode: "pretty" });
  assert.equal(pretty.status, 0, "a pretty-printed API answer parses");
  assert.equal(pretty.calls.length, 2, "the confirmed run writes exactly both targets' refs");

  // The guard fires whenever a moving-ref write is due — INCLUDING a first
  // publish: the r3 bug was exactly an absent target's aliases moving
  // unguarded from the build step, so the guard now covers every target.
  const fresh = runMovingRefs({ controller: "absent", worker: "absent", prRef: "pr-7" });
  assert.ok(fresh.apiCalls.length > 0, "a first publish checks the coordinate before writing aliases");
  assert.equal(fresh.calls.length, 2, "the confirmed first publish writes both targets' aliases");
  // A rerun whose coordinate moved, on targets whose sha tags were freshly
  // built this run: the build pushed only sha refs, so the guard still stops
  // every moving-ref write.
  const staleFresh = runMovingRefs({ controller: "absent", worker: "absent", prRef: "pr-7", live: SUPERSEDED_SHA });
  assert.notEqual(staleFresh.status, 0, "a superseded rerun of a first publish fails closed too");
  assert.deepEqual(staleFresh.calls, [], "no alias write happens when the coordinate moved mid-rerun");
  // Runs with no moving refs never contact the forge API (a `main` push,
  // reused or fresh): there is nothing for the guard to protect.
  const noAliases = runMovingRefs({ controller: "present", worker: "present" });
  assert.deepEqual(noAliases.apiCalls, [], "a reused main push with no moving refs never calls the API");
  const freshNoAliases = runMovingRefs({ controller: "absent", worker: "absent" });
  assert.deepEqual(freshNoAliases.apiCalls, [], "a fresh main push with no moving refs never calls the API");

  // The guard runs ONCE per run, not once per retag: one coordinate read
  // guards both targets. #1742: the exact SemVer tag is the only release
  // alias, so there is no shared floating bucket to enumerate.
  const once = runMovingRefs({
    controller: "present",
    worker: "present",
    releaseVersion: "1.2.3",
  });
  assert.equal(once.apiCalls.filter((call) => call.includes("/git/ref/")).length, 1, "one coordinate check guards both targets");
  assert.deepEqual(once.apiCalls.filter((call) => call.includes("/tags?")), [], "a release run enumerates no tags");

  // The PR flow needs no tag enumeration.
  const prGuard = runMovingRefs({ controller: "present", worker: "absent", prRef: "pr-7" });
  assert.equal(prGuard.status, 0);
  assert.deepEqual(prGuard.apiCalls.filter((call) => call.includes("/tags?")), [], "the PR guard never enumerates tags");

  // Credential hygiene: the token travels only in the curl config on stdin,
  // never in the recorded curl argv.
  const guard = runMovingRefs({ controller: "present", worker: "absent", prRef: "pr-7" });
  assert.equal(guard.status, 0);
  assert.ok(guard.apiCalls.length > 0, "the guard invoked curl");
  for (const invocation of guard.apiCalls) {
    assert.doesNotMatch(invocation, /FAKE_TOKEN/, "the token must never appear in curl argv");
  }

  // A PR_REF without a numeric PR cannot name a coordinate: refuse before any
  // write or API call.
  const bogus = runMovingRefs({ controller: "present", worker: "absent", prRef: "pr-latest" });
  assert.notEqual(bogus.status, 0, "a non-numeric PR ref refuses the run");
  assert.deepEqual(bogus.calls, [], "no registry write for an unresolvable coordinate");
  assert.deepEqual(bogus.apiCalls, [], "no API call for an unresolvable coordinate");
});

// #1910/#1939 review: a label gate that only inspects freshly pushed refs is
// bypassable on resume — the first attempt pushes the mislabelled immutable
// tag, fails the check, and the second attempt sees it as `present`. This
// provider-free harness runs the real resolver, verifier and moving-ref
// writer against a stubbed `docker`, so a rejected artifact can never be
// promoted regardless of which attempt observes it.
const VERIFY_REVISION = "deploy/images/verify-sha-tag-revision.sh";
const REVISION_SOURCE_SHA = "f".repeat(40);
const REVISION_WRONG_SHA = "1".repeat(40);

function runPublishAttempt(options: {
  controllerPresent: boolean;
  workerPresent: boolean;
  controllerRevision: "match" | "wrong" | "empty";
  workerRevision: "match" | "wrong" | "empty";
}): {
  resolverStatus: number | null;
  verifyStatus: number | null;
  verifyOutput: string;
  outputs: Record<string, string>;
  aliasCalls: string[];
} {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "revision-gate-"));
  const callsFile = join(dir, "calls.txt");
  const aliasFile = join(dir, "aliases.txt");
  const apiCallsFile = join(dir, "api-calls.txt");
  const outFile = join(dir, "github_output.txt");
  const docker = join(dir, "docker");
  writeFileSync(
    docker,
    [
      "#!/usr/bin/env bash",
      'printf "%s\\n" "$*" >> "$CALLS_FILE"',
      'sub="$1"; shift',
      'tag=""',
      'for a in "$@"; do case "$a" in ghcr.io/*) tag="$a";; esac; done',
      'case "$tag" in *pr-reviewer-worker*) which=worker;; *) which=controller;; esac',
      'presence_var="${which^^}_PRESENCE"',
      'revision_var="${which^^}_REVISION"',
      'digest_var="${which^^}_DIGEST"',
      'if [ "$sub" = "manifest" ]; then',
      '  if [ "${!presence_var}" = "present" ]; then echo \'{"schemaVersion":2}\'; exit 0; fi',
      '  echo "errors: MANIFEST_UNKNOWN: manifest unknown"; exit 1',
      "fi",
      'if [ "$sub" = "buildx" ] && [ "$1" = "imagetools" ]; then',
      '  verb="$2"',
      '  if [ "$verb" = "inspect" ]; then',
      '    fmt=0; for a in "${@:3}"; do [ "$a" = "--format" ] && fmt=1; done',
      '    if [ "$fmt" = "1" ]; then',
      '      case "${!revision_var}" in',
      '        match) printf "%s" "$SOURCE_SHA";;',
      '        wrong) printf "%s" "$REVISION_WRONG_SHA";;',
      '        empty) :;;',
      "      esac",
      "      exit 0",
      "    fi",
      '    echo "Digest: ${!digest_var}"; exit 0',
      "  fi",
      '  if [ "$verb" = "create" ]; then printf "CREATE %s\\n" "$*" >> "$ALIAS_FILE"; exit 0; fi',
      "fi",
      "exit 1",
    ].join("\n"),
  );
  chmodSync(docker, 0o755);
  writeCurlStub(dir);

  const env = {
    PATH: `${dir}:${process.env.PATH}`,
    HOME: process.env.HOME,
    GHCR_OWNER: "o",
    SOURCE_SHA: REVISION_SOURCE_SHA,
    REVISION_WRONG_SHA,
    CONTROLLER_TAG: `ghcr.io/o/pr-reviewer-controller:sha-${REVISION_SOURCE_SHA}`,
    WORKER_TAG: `ghcr.io/o/pr-reviewer-worker:sha-${REVISION_SOURCE_SHA}`,
    CONTROLLER_PRESENCE: options.controllerPresent ? "present" : "absent",
    WORKER_PRESENCE: options.workerPresent ? "present" : "absent",
    CONTROLLER_REVISION: options.controllerRevision,
    WORKER_REVISION: options.workerRevision,
    CONTROLLER_DIGEST: CTRL_DIGEST,
    WORKER_DIGEST: WORKER_DIGEST,
    CALLS_FILE: callsFile,
    ALIAS_FILE: aliasFile,
    GITHUB_OUTPUT: outFile,
    CURL_CALLS_FILE: apiCallsFile,
    LIVE_SHA: REVISION_SOURCE_SHA,
    TAG_OBJECT_SHA,
    PR_REF: "pr-7",
    RELEASE_VERSION: "",
    GITHUB_REPOSITORY: "o/r",
    GITHUB_TOKEN: FAKE_TOKEN,
  };
  const resolver = spawnSync("bash", [RESOLVER], { encoding: "utf8", env });
  const outputs: Record<string, string> = {};
  try {
    for (const line of readFileSync(outFile, "utf8").split("\n")) {
      const i = line.indexOf("=");
      if (i > 0) outputs[line.slice(0, i)!] = line.slice(i + 1);
    }
  } catch {
    /* no output written */
  }
  const verify = spawnSync("bash", [VERIFY_REVISION], { encoding: "utf8", env });
  // Model the workflow: the moving-ref writer runs only after the verify step
  // succeeds. The structural test above pins that order in the YAML.
  if (verify.status === 0) {
    spawnSync("bash", [MOVING_REFS], {
      encoding: "utf8",
      env: {
        ...env,
        CONTROLLER_STATE: outputs["controller_state"]!,
        WORKER_STATE: outputs["worker_state"]!,
      },
    });
  }
  let aliasCalls: string[] = [];
  try {
    aliasCalls = readFileSync(aliasFile, "utf8").split("\n").filter((line) => line.length > 0);
  } catch {
    /* no alias written */
  }
  return {
    resolverStatus: resolver.status,
    verifyStatus: verify.status,
    verifyOutput: `${verify.stdout ?? ""}${verify.stderr ?? ""}`,
    outputs,
    aliasCalls,
  };
}

test("#1939 revision gate re-checks reused manifests; mislabelled artifacts never reach aliases", () => {
  for (const [controllerRevision, workerRevision] of [
    ["wrong", "match"],
    ["empty", "match"],
    ["match", "wrong"],
    ["match", "empty"],
  ] as const) {
    const expectWrongSha = controllerRevision === "wrong" || workerRevision === "wrong";
    // Attempt 1: neither sha ref exists, so both are built and pushed; one
    // push carries the bad label. The run must fail before aliases.
    const first = runPublishAttempt({
      controllerPresent: false,
      workerPresent: false,
      controllerRevision,
      workerRevision,
    });
    assert.equal(first.resolverStatus, 0, "the first attempt resolves both targets as absent");
    assert.notEqual(
      first.verifyStatus,
      0,
      `a ${controllerRevision}/${workerRevision} label pair fails the first attempt`,
    );
    assert.match(first.verifyOutput, /revision label '.*', not source commit/, "the failure names the revision label");
    if (expectWrongSha) {
      assert.ok(
        first.verifyOutput.includes(REVISION_WRONG_SHA),
        "the first-attempt failure reports the actual wrong revision SHA",
      );
    } else {
      assert.match(first.verifyOutput, /revision label '', not source commit/, "an empty label is reported as empty");
    }
    assert.deepEqual(first.aliasCalls, [], "a mislabelled first push writes no moving ref");

    // Attempt 2: both immutable tags now exist, so the resolver reuses them.
    // The same bad label must fail the resume instead of being promoted.
    const second = runPublishAttempt({
      controllerPresent: true,
      workerPresent: true,
      controllerRevision,
      workerRevision,
    });
    assert.equal(second.resolverStatus, 0, "the resume resolves the pushed refs as present");
    assert.deepEqual(
      { controller: second.outputs["controller_state"], worker: second.outputs["worker_state"] },
      { controller: "present", worker: "present" },
      "the resume reuses both immutable tags",
    );
    assert.notEqual(
      second.verifyStatus,
      0,
      `a ${controllerRevision}/${workerRevision} label pair fails the resume`,
    );
    assert.match(second.verifyOutput, /revision label '.*', not source commit/, "the resume failure names the revision label");
    if (expectWrongSha) {
      assert.ok(
        second.verifyOutput.includes(REVISION_WRONG_SHA),
        "the resumed attempt's failure reports the actual wrong revision SHA",
      );
    } else {
      assert.match(second.verifyOutput, /revision label '', not source commit/, "an empty label is reported as empty on resume");
    }
    assert.deepEqual(second.aliasCalls, [], "the rejected artifact is never moved to a moving ref");
  }

  // Control: a correctly labelled partial resume still finishes the pair and
  // republishes both targets' moving refs at the immutable manifests.
  const resume = runPublishAttempt({
    controllerPresent: true,
    workerPresent: false,
    controllerRevision: "match",
    workerRevision: "match",
  });
  assert.equal(resume.resolverStatus, 0, "the partial resume resolves present/absent");
  assert.equal(resume.verifyStatus, 0, "a correctly labelled reused manifest passes verification");
  assert.match(
    resume.verifyOutput,
    /carries org\.opencontainers\.image\.revision=/,
    "the passing control actually read a matching label",
  );
  assert.equal(resume.aliasCalls.length, 2, "the verified resume republishes both targets' aliases");
  assert.ok(
    resume.aliasCalls.some((call) => call.includes("pr-reviewer-controller:pr-7")),
    "the reused controller is aliased from its preserved manifest",
  );
  assert.ok(
    resume.aliasCalls.some((call) => call.includes("pr-reviewer-worker:pr-7")),
    "the missing worker is aliased after being pushed and verified",
  );
});

test("#1704 image coordinates are documented for PR, main, and release flows", () => {
  const readme = read("deploy/images/README.md");
  // All three trigger classes must be documented with their coordinates.
  assert.match(readme, /pr-<number>/, "the moving same-repo PR ref must be documented");
  assert.match(readme, /sha-<commit>/, "the immutable commit ref must be documented");
  assert.match(readme, /X\.Y\.Z/, "the exact SemVer release alias must be documented");
  // #1742: the exact version is the only release alias. The docs must not
  // advertise a floating major.minor image reference, and (review
  // follow-up) they must not imply the chart carries a floating OCI alias
  // today: publish-chart.yaml publishes exact SemVer only, because Helm
  // rejects non-SemVer OCI tags.
  assert.doesNotMatch(
    readme,
    /:X\.Y(?!\.Z)|pr-reviewer-\w+:[0-9]+\.[0-9]+(?![.\d])|`X\.Y` (?:release )?alias/,
    "no floating image alias may be documented",
  );
  const readmeProse = readme.replace(/\s+/g, " ");
  assert.doesNotMatch(
    readmeProse,
    /intended destination for floating references/,
    "the docs must not present the chart as a floating-alias destination today",
  );
  assert.match(
    readmeProse,
    /No floating alias exists on the chart surface today/,
    "the docs must state that no floating reference exists on either surface today",
  );
  assert.match(
    readmeProse,
    /Helm rejects non-SemVer OCI tags/,
    "the docs must give the reason the chart carries exact tags only",
  );
  assert.match(
    readmeProse,
    /never starts an image-publication run/,
    "the docs must state the floating major tag never starts an image-publication run",
  );
  // The fork trust boundary must be stated.
  assert.match(readme, /[Ff]ork[\s\S]{0,200}publish(?:es)? nothing/, "the fork-PR no-publish contract must be documented");
  // No `latest` policy statement survives either.
  assert.match(readme, /no `latest`/);
  // The manual-canary-only scope claims are gone.
  assert.doesNotMatch(readme, /out of the initial canary scope/);
  assert.doesNotMatch(readme, /never runs from pull-request code/);
  const deploymentDoc = read("docs/self-hosted-deployment.md");
  assert.match(deploymentDoc, /pr-<number>/);
  assert.match(deploymentDoc, /sha-<commit>/);
  assert.match(deploymentDoc, /X\.Y\.Z/);
  assert.match(deploymentDoc, /[Ff]ork/);
  // #1742: same single-alias contract in the deployment runbook, with the
  // same "no floating alias exists today" honesty about the chart surface.
  assert.doesNotMatch(
    deploymentDoc,
    /:X\.Y(?!\.Z)|pr-reviewer-\w+:[0-9]+\.[0-9]+(?![.\d])|`X\.Y` (?:release )?alias/,
    "no floating image alias may be documented",
  );
  const deploymentProse = deploymentDoc.replace(/\s+/g, " ");
  assert.doesNotMatch(
    deploymentProse,
    /intended destination for floating references/,
    "the deployment doc must not present the chart as a floating-alias destination today",
  );
  assert.match(
    deploymentProse,
    /No floating alias exists on the chart surface today/,
    "the deployment doc must state that no floating reference exists on either surface today",
  );
  assert.match(
    deploymentProse,
    /never starts an image-publication run/,
    "the deployment doc must state the floating major tag never starts an image-publication run",
  );
});

test("#1910 documented image rebuild recipes pass the GIT_REVISION build arg", () => {
  // #1939 review: the revision label binds an image to its commit only when
  // the builder passes GIT_REVISION, so every documented build command must
  // carry it — a rebuilder following the docs gets the provenance contract.
  for (const path of ["deploy/images/README.md", "docs/self-hosted-deployment.md"]) {
    const doc = read(path);
    for (const target of ["controller", "worker"]) {
      assert.match(
        doc,
        new RegExp(`--build-arg GIT_REVISION="\\$\\(git rev-parse HEAD\\)"[\\s\\S]{0,120}--target ${target}`),
        `${path} must build the ${target} target with the revision build arg`,
      );
    }
    assert.match(doc, /label empty/, `${path} must state that a build without the arg leaves the label empty`);
  }
  // The provenance section's own rebuild paragraph names the required arg.
  const licensing = read("docs/licensing.md").replace(/\s+/g, " ");
  assert.match(
    licensing,
    /deploy\/images\/Dockerfile[\s\S]{0,200}--build-arg GIT_REVISION/,
    "the release provenance rebuild recipe must mention the revision build arg",
  );
});

test("#1708 chart OCI publishing workflow: release/dispatch publish, PR validate-only, coordinates fail closed", () => {
  const path = ".github/workflows/publish-chart.yaml";
  const workflow = read(path);
  const parsed = parse(workflow) as {
    on: {
      release?: { types?: string[] };
      pull_request?: { branches?: string[] };
      push?: unknown;
      workflow_dispatch?: {
        inputs?: Record<string, { required?: boolean; type?: string }>;
      };
    };
    permissions: { contents: string };
    concurrency: { group: string; "cancel-in-progress": boolean };
    jobs: Record<
      string,
      {
        if?: string;
        permissions: { contents: string; packages?: string };
        steps: {
          uses?: string;
          run?: string;
          env?: Record<string, unknown>;
          with?: Record<string, unknown>;
        }[];
      }
    >;
  };

  // ── Triggers: GitHub Release publications (the Dispatch org pattern,
  // the trusted release lifecycle of this repo), pull requests
  // (validate-only), and a manual dispatch carrying an explicit release
  // tag as the recovery path. A `push` trigger is deliberately absent:
  // this repository's release pipeline pushes the vX.Y.Z tag AND then
  // publishes the Release, so a tag-push trigger would push the same
  // chart version twice.
  assert.ok(parsed.on, "triggers must parse");
  assert.deepEqual(
    Object.keys(parsed.on).sort(),
    ["pull_request", "release", "workflow_dispatch"],
  );
  assert.deepEqual(
    parsed.on.release?.types,
    ["published"],
    "the automatic publish trigger is the trusted release publication",
  );
  assert.deepEqual(parsed.on.pull_request?.branches, ["main"]);
  assert.equal(
    parsed.on.push,
    undefined,
    "no push trigger: the release event is the single publish moment for a version",
  );
  const tagInput = parsed.on.workflow_dispatch?.inputs?.tag;
  assert.ok(tagInput, "workflow_dispatch must accept an explicit release tag");
  assert.equal(tagInput.required, true, "the recovery tag is required, never implicit");
  assert.equal(tagInput.type, "string");
  // A canceled run would silently skip publishing the release's chart, so
  // runs serialize per coordinate and never cancel. The group keys on the
  // release TAG — not github.ref: a release event (refs/tags/vX.Y.Z) and a
  // manual dispatch (a branch ref) would otherwise land in DIFFERENT
  // groups and could race between the absence probe and the push,
  // overwriting the same chart version. PR validation (publishes nothing)
  // is keyed by PR number so it does not queue behind releases.
  assert.match(
    parsed.concurrency.group,
    /publish-chart-\$\{\{ github\.event_name == 'pull_request' && github\.event\.pull_request\.number \|\| \(github\.event_name == 'release' && github\.event\.release\.tag_name \|\| inputs\.tag\) \}\}/,
    "publish runs must share one concurrency group per release tag, closing the probe/push race between release and dispatch runs",
  );
  assert.doesNotMatch(parsed.concurrency.group, /github\.ref/, "the group must not key on github.ref (release and dispatch refs differ)");
  assert.equal(parsed.concurrency["cancel-in-progress"], false);

  // ── Two jobs, split by trust: publish (release/dispatch only) and the
  // credential-free PR validation job.
  assert.deepEqual(Object.keys(parsed.jobs).sort(), ["publish", "validate"]);
  const publish = parsed.jobs["publish"]!;
  const validate = parsed.jobs["validate"]!;
  // Top-level permissions stay least-privileged; only the publish job
  // gains packages: write.
  assert.deepEqual(parsed.permissions, { contents: "read" });

  // ── Publish job: release publications and dispatches; a pull_request
  // event never enters it, so charts are never published from
  // pull-request code.
  assert.match(
    publish.if ?? "",
    /github\.event_name != 'pull_request'/,
    "the publish job must refuse pull_request events outright",
  );
  assert.deepEqual(publish.permissions, { contents: "read", packages: "write" });

  // ── Validation job: pull requests only, `contents: read` ONLY
  // (packages: write is not granted), no GHCR login, no secret, and
  // nothing pushed — while still validating, linting AND packaging the
  // chart.
  assert.match(
    validate.if ?? "",
    /github\.event_name == 'pull_request'/,
    "the credential-free job must cover every pull_request event",
  );
  assert.deepEqual(
    validate.permissions,
    { contents: "read" },
    "PRs must not receive packages: write",
  );
  assert.ok(
    !JSON.stringify(validate).includes("secrets."),
    "no secret may be reachable from pull-request code",
  );
  assert.equal(
    validate.steps.filter((step) => (step.run ?? "").includes("registry login")).length,
    0,
    "PR validation must not log in to any registry",
  );
  assert.equal(
    validate.steps.filter((step) => (step.run ?? "").includes("helm push")).length,
    0,
    "PR validation must not push any OCI artifact",
  );
  const validateRuns = validate.steps.map((step) => step.run ?? "").join("\n");
  assert.match(validateRuns, /helm dependency build/, "PRs must validate dependency resolution");
  assert.match(validateRuns, /helm lint/, "PRs must lint the chart");
  assert.match(validateRuns, /helm package/, "PRs must package the chart");

  // ── Checkout provenance: the publish job packages the TAGGED tree the
  // release names (never the branch a dispatch was started from), and the
  // validation job checks out the actual PR HEAD commit, not the
  // synthetic merge commit. No checkout ever hands its token onward.
  const checkoutRef = (job: { steps: { uses?: string; with?: Record<string, unknown> }[] }): string => {
    const step = job.steps.find((entry) => entry.uses?.includes("actions/checkout"));
    assert.ok(step, "each job must carry a checkout step its provenance can be proven from");
    return String(step!.with?.["ref"] ?? "");
  };
  assert.equal(
    checkoutRef(publish),
    "${{ github.event_name == 'release' && github.event.release.tag_name || inputs.tag }}",
    "the publish job must package the exact release tag, never the dispatching branch",
  );
  assert.equal(
    checkoutRef(validate),
    "${{ github.event.pull_request.head.sha }}",
    "the validation job must validate the PR head commit, never the merge commit",
  );
  for (const job of [publish, validate]) {
    for (const checkout of job.steps.filter((step) => step.uses?.includes("actions/checkout"))) {
      assert.equal((checkout.with ?? {})["persist-credentials"], false);
    }
    // Every action is pinned by commit SHA (40 hex chars), matching the
    // repository-wide pinning convention.
    for (const uses of job.steps.map((step) => step.uses ?? "")) {
      if (uses) assert.match(uses, /@[0-9a-f]{40}( # |$)/, `${uses} must be pinned by commit SHA`);
    }
  }

  // ── Release-coordinate validation: exactly one step resolves the chart
  // version, from a strictly validated vX.Y.Z tag, requiring the tagged
  // tree, the committed Chart.yaml version AND appVersion, and the
  // repository release manifest to agree — failing closed otherwise.
  assert.equal(
    publish.steps.filter((step) => (step.run ?? "").includes('echo "CHART_VERSION=')).length,
    1,
    "exactly one step resolves the published chart version",
  );
  const coordsStep = publish.steps.find((step) => (step.run ?? "").includes('echo "CHART_VERSION='))!;
  assert.equal(
    coordsStep.env?.["TAG"],
    "${{ github.event_name == 'release' && github.event.release.tag_name || inputs.tag }}",
  );
  const coordsRun = coordsStep.run ?? "";
  assert.match(coordsRun, /set -euo pipefail/);
  assert.match(coordsRun, /version="\$\{TAG#v\}"/, "the version is stripped of its v prefix");
  assert.match(
    coordsRun,
    /\^\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\$/,
    "publication requires a strict plain X.Y.Z semver check (no prerelease/build suffixes)",
  );
  assert.match(coordsRun, /refusing to publish/);
  // The tagged-tree assertion: the packaged tree must be the tag's commit.
  assert.match(coordsRun, /git rev-parse HEAD/);
  assert.match(coordsRun, /\$\{TAG\}\^\{commit\}/, "the checkout must be asserted to be the tag commit");
  // All three committed coordinates must be read and must agree.
  assert.match(coordsRun, /deploy\/charts\/pr-reviewer\/Chart\.yaml/, "Chart.yaml is the coordinate source");
  assert.match(coordsRun, /chart_appversion/, "Chart.yaml appVersion is validated too");
  assert.match(coordsRun, /release-please-manifest\.json/, "the repository release manifest is validated too");
  assert.match(
    coordsRun,
    /chart_version" != "\$version" \] \|\| \[ "\$chart_appversion" != "\$version" \] \|\| \[ "\$manifest_version" != "\$version"/,
    "version, appVersion and manifest must all be compared against the tag version",
  );
  // The workflow never mutates the chart to make a bad release look valid:
  // Chart.yaml is only ever read.
  assert.doesNotMatch(workflow, /sed -i/, "the workflow must never rewrite files in place");
  assert.doesNotMatch(
    workflow,
    /(>|>>)\s*deploy\/charts\/pr-reviewer\/Chart\.yaml/,
    "Chart.yaml must only ever be read, never written",
  );

  // ── Helm battery: pinned Helm (the version CI's charts.yaml class of
  // validation and the org's chart workflows use), dependency build, lint,
  // package — and the packaged artifact must be the validated version.
  // #1971: the pin is checked by SHAPE and AGREEMENT, never a frozen version
  // literal — a concrete bump stays green until the pins diverge, and the
  // shared exact-pin rule across every chart workflow lives in the #1971 guard.
  const helmSetup = publish.steps.find((step) => step.uses?.includes("azure/setup-helm"));
  assert.ok(helmSetup, "the publish job must set up pinned Helm");
  const publishHelmVersion = (helmSetup.with ?? {})["version"];
  assert.match(
    String(publishHelmVersion ?? ""),
    /^v\d+\.\d+\.\d+$/,
    "the publish job must pin the Helm CLI to an exact vMAJOR.MINOR.PATCH",
  );
  assert.match(workflow, /helm dependency build deploy\/charts\/pr-reviewer/);
  assert.match(workflow, /helm lint/);
  assert.match(workflow, /helm package deploy\/charts\/pr-reviewer/);
  assert.match(
    workflow,
    /pr-reviewer-\$\{CHART_VERSION\}\.tgz/,
    "the packaged tgz must be checked against the validated version",
  );
  const validateHelmSetup = validate.steps.find((step) => step.uses?.includes("azure/setup-helm"));
  assert.ok(validateHelmSetup, "the validation job must set up pinned Helm");
  assert.equal(
    (validateHelmSetup.with ?? {})["version"],
    publishHelmVersion,
    "PR validation runs the same pinned Helm as publishing",
  );

  // ── GHCR: lowercased owner path, the workflow's own GITHUB_TOKEN for the
  // login, and that token as the only secret in play.
  assert.match(workflow, /GHCR_OWNER=\$\{GITHUB_REPOSITORY_OWNER,,\}/);
  const login = publish.steps.find((step) => (step.run ?? "").includes("helm registry login"));
  assert.ok(login, "the publish job must log in to GHCR");
  assert.equal(login.env?.["GH_TOKEN"], "${{ secrets.GITHUB_TOKEN }}");
  assert.match(login.run ?? "", /password-stdin/, "the token travels over stdin, never argv");
  assert.deepEqual(
    [...workflow.matchAll(/\$\{\{ secrets\.[A-Z_]+ \}\}/g)].map((match) => match[0]),
    ["${{ secrets.GITHUB_TOKEN }}"],
    "the workflow's own GITHUB_TOKEN is the only secret in play",
  );

  // ── The immutability guard: Helm OCI artifacts are tagged by
  // Chart.yaml.version and GHCR has no registry-side tag immutability, so
  // the workflow itself must refuse to replace an already-published chart
  // version: re-publishing would silently move the artifact off the digest
  // the run summary reports. The guard must fail on a present version,
  // fail closed on any uncertain registry answer, and run before the push
  // step.
  const guardStep = publish.steps.find((step) => (step.run ?? "").includes("helm show chart"));
  assert.ok(guardStep, "a guard step must inspect the published chart version");
  const guardRun = guardStep.run ?? "";
  assert.match(guardRun, /set -euo pipefail/);
  assert.match(guardRun, /helm show chart "\$CHART_REF" --version "\$CHART_VERSION"/);
  // A present version refuses the run...
  assert.match(guardRun, /already exists/);
  // ...and so does any registry answer that is not an explicit absence.
  // The colon before `not found` is load-bearing: an authorization failure
  // reports "basic credential not found", which must never classify as
  // absence.
  assert.match(guardRun, /: not found\|/);
  assert.match(guardRun, /refusing to push over uncertain registry state/);
  assert.match(guardRun, /exit 1/);
  const guardIndex = publish.steps.indexOf(guardStep);
  const pushStep = publish.steps.find((step) => (step.run ?? "").includes("helm push"));
  assert.ok(pushStep, "the publish job must push the packaged chart");
  const pushIndex = publish.steps.indexOf(pushStep);
  assert.ok(
    guardIndex !== -1 && guardIndex < pushIndex,
    "the version guard must run before the push step",
  );
  // The push goes to the org chart repository (artifact
  // ghcr.io/<owner>/charts/pr-reviewer); the tag is the packaged chart
  // version, so there is no `latest` and no alias to assert away.
  assert.match(pushStep.run ?? "", /oci:\/\/ghcr\.io\/\$\{GHCR_OWNER\}\/charts/);
  assert.equal(
    (pushStep.run ?? "").match(/oci:\/\//g)?.length,
    1,
    "the push step must name exactly the org chart repository: one artifact, tagged by its own chart version",
  );
  assert.doesNotMatch(pushStep.run ?? "", /:latest|:v[0-9]/, "no mutable or non-SemVer alias is pushed");
  assert.doesNotMatch(workflow, /:latest/, "no mutable latest chart alias");
  // The digest from the push is surfaced, not silently dropped.
  const pushDigestOutput = publish.steps.find((step) =>
    (step.run ?? "").includes('>> "$GITHUB_OUTPUT"'),
  );
  assert.ok(pushDigestOutput, "the push step must expose its digest as a step output");
  assert.match(
    workflow,
    /DIGEST: \$\{\{ steps\.push\.outputs\.digest \}\}/,
    "the summary step must consume the pushed digest",
  );

  // ── The run summary must carry the exact installable reference and the
  // source commit — the operator's provenance record of a publish run.
  const summaryStep = publish.steps.find((step) => (step.run ?? "").includes("GITHUB_STEP_SUMMARY"))?.run ?? "";
  assert.notEqual(summaryStep, "", "a step must write the run summary");
  assert.equal(summaryStep.includes("SOURCE_SHA"), true, "the summary step must receive the source commit");
  const summaryBlock = /\n[ \t]*\{[\s\S]*?\n[ \t]*\} >> "\$GITHUB_STEP_SUMMARY"/.exec(summaryStep)?.[0] ?? "";
  assert.notEqual(summaryBlock, "", "a brace block must be redirected into GITHUB_STEP_SUMMARY");
  assert.match(summaryBlock, /oci:\/\/ghcr\.io\/\$\{GHCR_OWNER\}\/charts\/pr-reviewer:\$\{CHART_VERSION\}/);
  assert.match(summaryBlock, /helm install pr-reviewer/, "the summary carries the install command");
});

test("#1971: every chart workflow pins setup-helm to one exact Helm version", () => {
  // charts.yaml installed Helm with no `with: version`, so chart lint/render CI
  // ran whatever azure/setup-helm resolved by default while publish-chart.yaml
  // pinned an exact CLI — and no guard noticed. One version-agnostic rule now
  // covers every setup-helm step: an exact vMAJOR.MINOR.PATCH, and they all
  // agree. The rule stays literal-free so a concrete bump needs no test edit,
  // but an unpinned or diverging step fails. Coverage is discovered from the
  // workflow tree rather than a fixed file list, so a future chart workflow that
  // adds a setup-helm step is guarded without editing this test.
  const byFile: Record<string, string[]> = {};
  for (const entry of readdirSync(".github/workflows")) {
    if (!/\.ya?ml$/.test(entry)) continue;
    const file = join(".github/workflows", entry);
    const doc = parse(read(file)) as {
      jobs: Record<string, { steps?: { uses?: string; with?: Record<string, unknown> }[] }>;
    };
    const versions: string[] = [];
    for (const job of Object.values(doc.jobs ?? {})) {
      for (const step of job.steps ?? []) {
        if (!step.uses?.includes("azure/setup-helm")) continue;
        const version = (step.with ?? {})["version"];
        assert.equal(
          typeof version,
          "string",
          `${file}: every azure/setup-helm step must pin the Helm CLI with an exact ` +
            `"with: version", found ${JSON.stringify(version)}`,
        );
        assert.match(
          String(version),
          /^v\d+\.\d+\.\d+$/,
          `${file}: the Helm pin "${version}" must be an exact vMAJOR.MINOR.PATCH`,
        );
        versions.push(String(version));
      }
    }
    if (versions.length > 0) byFile[file] = versions;
  }
  const pins = Object.values(byFile).flat();
  assert.ok(pins.length >= 1, "at least one workflow must set up Helm");
  assert.equal(
    new Set(pins).size,
    1,
    "every setup-helm step across the chart workflows must pin the same Helm " +
      `version; got ${JSON.stringify(byFile)}`,
  );
});

test("#1708 chart OCI coordinates are documented for release and dev paths", () => {
  const deploymentDoc = read("docs/self-hosted-deployment.md");
  // The released OCI coordinate with a copy/paste-ready install command.
  // Literal substring assertions, not URL regexes: an unanchored
  // `oci://...` regex can match anywhere in a URL-shaped string (the
  // CodeQL missing-anchor class flagged on this PR) and a substring check
  // pins the exact coordinate more tightly than a loose regex anyway.
  assert.ok(
    deploymentDoc.includes("oci://ghcr.io/misospace/charts/pr-reviewer"),
    "docs must name the released OCI coordinate",
  );
  assert.ok(
    deploymentDoc.includes(
      "helm install pr-reviewer \\\n  oci://ghcr.io/misospace/charts/pr-reviewer \\\n  --version 3.9.1",
    ),
    "docs must contain a copy/paste-ready OCI install command",
  );
  assert.ok(
    deploymentDoc.includes(
      "helm upgrade pr-reviewer \\\n  oci://ghcr.io/misospace/charts/pr-reviewer \\\n  --version 3.9.1",
    ),
    "docs must contain a copy/paste-ready OCI upgrade command",
  );
  // The upgrade example must be copy/paste-ready too: no `<new release>`
  // placeholder and no ellipsis inside the upgrade command block itself
  // (the doc keeps pre-existing image-ref ellipses elsewhere, so the check
  // is scoped to the block).
  const upgradeBlock = /```sh\nhelm upgrade pr-reviewer[\s\S]*?```/.exec(deploymentDoc)?.[0] ?? "";
  assert.notEqual(upgradeBlock, "", "docs must contain an OCI upgrade command block");
  assert.doesNotMatch(upgradeBlock, /<new release>|\.\.\./, "the upgrade example must be copy/paste-ready: no placeholder or ellipsis");
  assert.ok(upgradeBlock.includes("--version 3.9.1"), "the upgrade example pins a concrete release version");
  // chart version == application release version, tied to the #1704 images.
  assert.match(deploymentDoc, /ghcr\.io\/misospace\/pr-reviewer-controller:X\.Y\.Z/);
  // Digest overrides remain the exact immutable production pin.
  assert.match(deploymentDoc, /image\.digest/);
  // Source-checkout installation stays labeled a development path.
  assert.match(deploymentDoc, /[Ss]ource-checkout install.*development path|development path/);
  assert.match(deploymentDoc, /helm dependency build deploy\/charts\/pr-reviewer/, "the dev path keeps its dependency-build step");
  // The workflow's trigger/credential model is documented.
  assert.match(deploymentDoc, /publish-chart\.yaml/);
  assert.doesNotMatch(deploymentDoc, /charts\/pr-reviewer:latest/, "no latest chart alias may be documented");
  const chartReadme = read("deploy/charts/pr-reviewer/README.md");
  assert.ok(
    chartReadme.includes("oci://ghcr.io/misospace/charts/pr-reviewer"),
    "the chart README must name the released OCI coordinate",
  );
  assert.match(chartReadme, /helm install pr-reviewer/);
  assert.match(
    chartReadme,
    /version.*equal[s]? the application release|chart version equals the application release/i,
    "the chart version == release contract must be stated",
  );
  assert.doesNotMatch(chartReadme, /:latest/);
});

test("#1912: the runtime build preserves dependency legal comments and embeds notices", () => {
  const build = read("scripts/build-v3.mjs");
  assert.ok(
    !/legalComments\s*:\s*["']none["']/.test(build),
    "build-v3.mjs must never set legalComments: 'none'",
  );
  assert.match(build, /generateNoticesText/, "the build must generate the third-party notices");
  assert.match(build, /noticesAsJsComment/, "the build must embed the notices in the bundle");
  // esbuild's build options live in ONE place shared with the notices generator.
  const shared = read("scripts/third-party-notices.mjs");
  assert.match(
    shared,
    /legalComments:\s*'eof'/,
    "the bundle build must preserve legal comments (esbuild's bundling default)",
  );
});

test("#1912: THIRD-PARTY-NOTICES ships in the action bundle and the chart, identical", () => {
  const root = read("THIRD-PARTY-NOTICES");
  const chart = read("deploy/charts/pr-reviewer/THIRD-PARTY-NOTICES");
  assert.match(root, /^THIRD-PARTY NOTICES$/m);
  assert.equal(chart, root, "the chart copy must be byte-identical to the root notices");
});

test("#1912: the notices are generated from the bundled dependency tree and stay fresh", () => {
  const check = spawnSync(process.execPath, ["scripts/generate-third-party-notices.mjs", "--check"], {
    encoding: "utf8",
  });
  assert.equal(check.status, 0, `third-party notices are stale:\n${check.stderr}`);
  const notices = read("THIRD-PARTY-NOTICES");
  // A bundled production dependency (pg) and a bundled dev dependency (yaml)
  // both appear, so the set is derived from the bundle, not just package.json.
  for (const name of ["pg@", "yaml@"]) {
    assert.ok(notices.includes(name), `the notices must list the bundled dependency ${name}`);
  }
  assert.match(notices, /License:\s+MIT/);
  assert.match(notices, /License:\s+ISC/);
  // #1912 review: MIT-family licenses require the notice to be reproduced in
  // redistributed copies, so no bundled entry may ship as a bare declaration.
  assert.ok(!notices.includes("not shipped"), "every bundled package must carry its license text");
  assert.match(
    notices,
    /pg-types@2\.2\.0[\s\S]{0,2000}The MIT License \(MIT\)[\s\S]{0,400}Copyright \(c\) 2014 Brian M\. Carlson[\s\S]{0,1200}Permission is hereby granted/,
  );
  assert.match(
    notices,
    /pgpass@1\.0\.5[\s\S]{0,2000}Copyright \(c\) 2013-2016 Hannes Hörl[\s\S]{0,1200}Permission is hereby granted/,
  );
  // The supplemental text is pinned to its verified version-tagged README.
  assert.match(notices, /node-pg-types\/blob\/v2\.2\.0\/README\.md#license/);
  assert.match(notices, /pgpass\/blob\/v1\.0\.5\/README\.md#license/);
});

test("#1912 review: the notices generator produces prerequisites without clearing shared assets", () => {
  // The bundle graph imports generated assets that only the generators write,
  // so the standalone refresh command must produce them when missing — but it
  // must not run the build entry point's directory clear: suites run
  // generators in the repository root concurrently, and wiping
  // `.v3-generated/` deletes assets they are compiling against (#1456).
  const gen = read("scripts/generate-third-party-notices.mjs");
  assert.ok(gen.includes("BUNDLE_PREREQUISITES"), "prerequisites must go through the shared list");
  assert.ok(!gen.includes("clean-generated-assets"), "#1456: the generator must not clear the shared directory");
  const shared = read("scripts/third-party-notices.mjs");
  for (const prereq of ["scripts/generate-v3-contract.mjs", "scripts/generate-action-source.mjs"]) {
    assert.ok(shared.includes(`'${prereq}'`), `${prereq} must run before the notices bundle build`);
  }
  // Every generated asset the bundle graph imports must be a listed
  // prerequisite: a partially populated `.v3-generated/` must still re-run the
  // owning generator instead of failing at esbuild resolve time.
  const listed = new Set(
    [...shared.matchAll(/'\.v3-generated\/[A-Za-z0-9_.-]+\.generated\.ts'/g)].map((m) => m[0].slice(1, -1)),
  );
  const imported = new Set<string>();
  for (const file of readdirSync("src", { recursive: true })) {
    if (!String(file).endsWith(".ts")) continue;
    for (const m of read(join("src", String(file))).matchAll(/\.v3-generated\/([A-Za-z0-9_.-]+\.generated)\.js/g)) {
      imported.add(`.v3-generated/${m[1]}.ts`);
    }
  }
  // Three generated assets remain in the bundle graph (contract, prompt-assets,
  // version); the #1238 source-claim module's action-source import was retired
  // with its caller. The guard only needs to prove the scan is not vacuous.
  assert.ok(imported.size >= 3, `expected at least three generated assets to be imported, saw ${imported.size}`);
  for (const asset of imported) {
    assert.ok(listed.has(asset), `${asset} is imported by the bundle but not listed in BUNDLE_PREREQUISITES`);
  }
  const sentinel = ".v3-generated/zz-notices-sibling-sentinel.generated.ts";
  mkdirSync(".v3-generated", { recursive: true });
  writeFileSync(sentinel, "// #1912 sentinel: an asset the notices generator does not own.\n");
  try {
    const check = spawnSync(process.execPath, ["scripts/generate-third-party-notices.mjs", "--check"], {
      encoding: "utf8",
    });
    assert.equal(check.status, 0, `third-party notices check failed:\n${check.stderr}`);
    assert.ok(existsSync(sentinel), "#1456: the notices generator deleted a source asset it does not own");
  } finally {
    rmSync(sentinel, { force: true });
  }
});

test("#1912 review: nested transitive deps resolve from their real location", () => {
  const root = mkdtempSync(join(tmpdir(), "notices-tree-"));
  const nested = join(root, "node_modules", "a", "node_modules", "b");
  mkdirSync(nested, { recursive: true });
  writeFileSync(
    join(nested, "package.json"),
    JSON.stringify({ name: "b", version: "1.0.0", license: "MIT" }),
  );
  writeFileSync(join(nested, "LICENSE"), "MIT text for b");
  const unlicensed = join(root, "node_modules", "a", "node_modules", "c");
  mkdirSync(unlicensed, { recursive: true });
  writeFileSync(
    join(unlicensed, "package.json"),
    JSON.stringify({ name: "c", version: "1.0.0", license: "MIT", author: "Test Author" }),
  );
  const script = `
    import { join } from "node:path";
    import { pathToFileURL } from "node:url";
    const m = await import(pathToFileURL(join(process.cwd(), "scripts/third-party-notices.mjs")).href);
    const dirs = m.collectBundledPackageDirs({
      inputs: {
        ${JSON.stringify(join(nested, "index.js"))}: {},
        ${JSON.stringify(join(unlicensed, "index.js"))}: {},
        "node_modules/@scope/pkg/index.js": {},
      },
    });
    assert.deepStrictEqual(dirs, [
      ${JSON.stringify(nested)},
      ${JSON.stringify(unlicensed)},
      "node_modules/@scope/pkg",
    ].sort());
    const text = m.renderThirdPartyNotices([${JSON.stringify(nested)}]);
    assert.ok(text.includes("b@1.0.0"), "the nested transitive must be attributed");
    assert.ok(text.includes("MIT text for b"));
    // A nested MIT package with no text and no supplement must fail with the
    // actionable message, never an ENOENT from a top-level-only lookup.
    assert.throws(
      () => m.renderThirdPartyNotices([${JSON.stringify(unlicensed)}]),
      /SUPPLEMENTED_LICENSE_TEXTS/,
    );
    console.log("ok");
  `;
  const run = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `import assert from "node:assert/strict";\n${script}`],
    { encoding: "utf8" },
  );
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
});

test("#1940 review: a supplemented license text is bound to its upstream version and attribution", () => {
  // A bare package-name key would let a future release of pg-types/pgpass that
  // re-attributes the package, switches its license, or changes the version the
  // README text was verified against reuse that text under a stale copyright.
  // The generator must fail closed for re-verification.
  const root = mkdtempSync(join(tmpdir(), "notices-holder-"));
  const pkg = (author: unknown, license: string, name: string, version = "2.2.0") => {
    const dir = mkdtempSync(join(root, "p-"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version, license, author }));
    return dir;
  };
  const env = {
    ...process.env,
    DRIFT: pkg("Someone Else", "MIT", "pg-types"),
    LICENSE_DRIFT: pkg("Brian M. Carlson", "ISC", "pg-types"),
    VERSION_DRIFT: pkg("Brian M. Carlson", "MIT", "pg-types", "3.0.0"),
    MATCH: pkg({ name: "Brian M. Carlson", email: "bmc@example.com", url: "https://example.com" }, "MIT", "pg-types"),
    MATCH_EMAIL: pkg("Hannes Hörl <hannes@example.com>", "MIT", "pgpass", "1.0.5"),
  };
  const script = `
    import { pathToFileURL } from "node:url";
    const m = await import(pathToFileURL(join(process.cwd(), "scripts/third-party-notices.mjs")).href);
    for (const dir of [process.env.DRIFT, process.env.LICENSE_DRIFT, process.env.VERSION_DRIFT]) {
      assert.throws(
        () => m.renderThirdPartyNotices([dir]),
        /no longer matches the text pinned in SUPPLEMENTED_LICENSE_TEXTS/,
      );
    }
    // The upstream README text is reproduced with its own copyright year.
    const match = m.renderThirdPartyNotices([process.env.MATCH]);
    assert.match(match, /The MIT License \\(MIT\\)/);
    assert.match(match, /Copyright \\(c\\) 2014 Brian M\\. Carlson/);
    assert.match(match, /Permission is hereby granted/);
    assert.match(
      match,
      /README\\.md \\(license section at https:\\/\\/github\\.com\\/brianc\\/node-pg-types\\/blob\\/v2\\.2\\.0\\/README\\.md#license\\)/,
    );
    const matchEmail = m.renderThirdPartyNotices([process.env.MATCH_EMAIL]);
    assert.match(matchEmail, /Copyright \\(c\\) 2013-2016 Hannes Hörl/);
    assert.match(
      matchEmail,
      /README\\.md \\(license section at https:\\/\\/github\\.com\\/hoegaarden\\/pgpass\\/blob\\/v1\\.0\\.5\\/README\\.md#license\\)/,
    );
    console.log("ok");
  `;
  const run = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `import assert from "node:assert/strict";\nimport { join } from "node:path";\n${script}`],
    { encoding: "utf8", env },
  );
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
});

test("#1940 review: the .v3-generated generators write each asset atomically", () => {
  // The notices refresh runs a generator the node suite may invoke at the same
  // time; a non-atomic write hands the concurrent esbuild build a partial
  // asset. Both generators go through the shared atomic writer.
  for (const script of ["scripts/generate-v3-contract.mjs", "scripts/generate-action-source.mjs"]) {
    const src = read(script);
    assert.match(
      src,
      /writeFileAtomic\s*\([\s\S]*\.v3-generated|writeFileAtomic\(OUTPUT/,
      `${script} must write its generated assets through the shared atomic writer`,
    );
    assert.ok(!/writeFileSync\s*\(/.test(src), `${script} must not write assets with a non-atomic writeFileSync`);
  }
  // The helper replaces the target in full and leaves no sibling temp behind.
  const dir = mkdtempSync(join(tmpdir(), "atomic-write-"));
  const target = join(dir, "asset.generated.ts");
  writeFileSync(target, "OLD-OLD-OLD-OLD-OLD-OLD-OLD-OLD-OLD-OLD-OLD");
  const helper = `
    import { readdirSync, readFileSync } from "node:fs";
    import { pathToFileURL } from "node:url";
    const { writeFileAtomic } = await import(
      pathToFileURL(join(process.cwd(), "scripts/write-atomic.mjs")).href
    );
    const target = ${JSON.stringify(target)};
    writeFileAtomic(target, "NEW\\n");
    assert.equal(readFileSync(target, "utf8"), "NEW\\n");
    assert.deepEqual(readdirSync(${JSON.stringify(dir)}).filter((f) => f.endsWith(".tmp")), []);
    console.log("ok");
  `;
  const run = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `import assert from "node:assert/strict";\nimport { join } from "node:path";\n${helper}`],
    { encoding: "utf8" },
  );
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
});

test("#1940 review: the atomic temp stays out of .v3-generated so a concurrent build guard passes", () => {
  // A sibling temp inside .v3-generated tripped build-v3's "not a source
  // asset" guard between write and rename, failing a concurrent build even
  // though the source asset was intact. The temp now lives in the parent
  // directory, and the real guard must still reject a compiled shadow.
  const root = mkdtempSync(join(tmpdir(), "atomic-generated-"));
  const generated = join(root, ".v3-generated");
  mkdirSync(generated);
  const target = join(generated, "asset.generated.ts");
  writeFileSync(target, "OLD\n");
  const script = `
    import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
    import { dirname, join } from "node:path";
    import { pathToFileURL } from "node:url";
    const generated = ${JSON.stringify(generated)};
    const target = ${JSON.stringify(target)};
    const { atomicTempPath, writeFileAtomic } = await import(
      pathToFileURL(join(process.cwd(), "scripts/write-atomic.mjs")).href
    );
    const { assertNoCompiledShadows } = await import(
      pathToFileURL(join(process.cwd(), "scripts/check-generated-assets.mjs")).href
    );
    const tmp = atomicTempPath(target);
    assert.notEqual(dirname(tmp), generated, "the atomic temp must not land in .v3-generated");
    // Simulate the write window: the temp exists while the source asset is complete.
    writeFileSync(tmp, "NEW\\n");
    assertNoCompiledShadows(generated);
    rmSync(tmp);
    // The guard still rejects a compiled shadow next to the source asset.
    writeFileSync(join(generated, "asset.generated.js"), "// stale shadow\\n");
    assert.throws(() => assertNoCompiledShadows(generated), /not a source asset/);
    rmSync(join(generated, "asset.generated.js"));
    // A real write replaces the asset and leaves no temp anywhere.
    writeFileAtomic(target, "NEW\\n");
    assert.equal(readFileSync(target, "utf8"), "NEW\\n");
    assert.deepEqual(readdirSync(generated).filter((f) => f.endsWith(".tmp")), []);
    assert.deepEqual(readdirSync(dirname(generated)).filter((f) => f.endsWith(".tmp")), []);
    console.log("ok");
  `;
  const run = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `import assert from "node:assert/strict";\n${script}`],
    { encoding: "utf8" },
  );
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
});

test("#1912: the built bundle carries the third-party notices and stays valid JS", () => {
  const bundle = read("dist/index.js");
  assert.match(bundle, /THIRD-PARTY NOTICES/, "the bundle must embed the third-party notices");
  assert.ok(bundle.includes("yaml@"), "the bundle notices must name a bundled dependency");
  const syntax = spawnSync(process.execPath, ["--check", "dist/index.js"], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);
});

test("#1912: NOTICE and LICENSES/MIT.txt stay part of the distribution, unchanged", () => {
  const notice = read("NOTICE");
  assert.match(notice, /Third-party software retains its own licenses/);
  assert.match(notice, /LICENSES\/MIT\.txt/);
  assert.match(read("LICENSES/MIT.txt"), /Permission is hereby granted, free of charge/);
});

test("#1912: every artifact family carries the notices — images COPY, chart packages, CI checks", () => {
  // Both image targets inherit the runtime stage, so one COPY there covers them;
  // pin that the runtime stage actually ships the file.
  const dockerfile = read("deploy/images/Dockerfile");
  assert.match(
    dockerfile,
    /COPY THIRD-PARTY-NOTICES \/usr\/share\/doc\/pr-reviewer-action\/THIRD-PARTY-NOTICES/,
    "the Dockerfile runtime stage must COPY the notices into both image targets",
  );
  // The chart is only delivered once `helm package` includes it, so CI must
  // verify the file is inside the packaged tgz, not just the source tree.
  const publishChart = read(".github/workflows/publish-chart.yaml");
  const checks = [
    ...publishChart.matchAll(/grep -F 'pr-reviewer\/THIRD-PARTY-NOTICES' > \/dev\/null/g),
  ].length;
  assert.ok(checks >= 2, "both the publish and PR-validate chart jobs must verify the packaged notices");
  // `grep -q` exits early under `set -o pipefail`, so tar can die of SIGPIPE
  // (141) and fail the check even when the file is packaged (shellcheck SC2337).
  assert.ok(!publishChart.includes("grep -q 'pr-reviewer/"), "the packaging check must not use grep -q in a pipeline");
});

test("#1912: image builds use the repository-root context so the notices COPY resolves", () => {
  const workflow = parse(read(".github/workflows/publish-images.yaml")) as {
    jobs: Record<string, { steps?: { uses?: string; with?: { context?: string } }[] }>;
  };
  const builds = Object.values(workflow.jobs)
    .flatMap((job) => job.steps ?? [])
    .filter((step) => step.uses?.startsWith("docker/build-push-action@"));
  assert.equal(builds.length, 4, "controller and worker must build for amd64 and arm64");
  for (const step of builds) {
    assert.equal(step.with?.context, ".", "the notices COPY needs the repository-root build context");
  }
});
