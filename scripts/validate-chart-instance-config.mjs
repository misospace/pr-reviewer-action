#!/usr/bin/env node
// #1765: the instance config the chart GENERATES from the standard
// `config` section must validate through the SAME production parser raw
// configs use — parseInstanceConfigText with the shipped contract. CI
// feeds this script the rendered `helm template` output of a
// standard-config posture; it fails non-zero (with the parser's own
// message) when the generated document is not a valid instance config.
//
// #1766 adds the second half: the synthesized executor profile is only
// complete once the chart's own `PR_REVIEWER_KUBERNETES_*` env supplies
// what the profile omits, so this script resolves every generated
// Kubernetes profile against the SAME env the rendered controller
// receives and refuses any required fact neither side provides.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse, parseAllDocuments } from "yaml";
import { build } from "esbuild";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const input = process.argv[2];
if (!input) {
  console.error("usage: node scripts/validate-chart-instance-config.mjs <rendered-manifest.yaml>");
  process.exit(2);
}

const docs = parseAllDocuments(readFileSync(input, "utf8"))
  .map((doc) => doc.toJS())
  .filter(Boolean);
const generated = docs.filter(
  (doc) => doc?.kind === "Secret" && typeof doc?.stringData?.["instance-config.yaml"] === "string",
);
if (generated.length !== 1) {
  console.error(`expected exactly one chart-rendered instance-config Secret, found ${generated.length}`);
  process.exit(2);
}

execFileSync(process.execPath, ["scripts/generate-v3-contract.mjs"], { cwd: repoRoot, stdio: "inherit" });
const bundle = await build({
  stdin: {
    contents:
      'export { parseInstanceConfigText } from "./src/config/instance-config.js";\n' +
      'export { parseKubernetesDeploymentDefaults, parseKubernetesSharedVolumes, resolveKubernetesExecutorSpec } from "./src/config/instance-config.js";\n' +
      'export { validateContract } from "./src/config/contract.js";\n' +
      'export { decideAdoption } from "./src/config/adoption.js";\n' +
      'export { normalizeRepoFullName } from "./src/platform/repo-identity.js";\n',
    resolveDir: repoRoot,
    sourcefile: "validate-entry.ts",
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  tsconfig: path.join(repoRoot, "tsconfig.build.json"),
  write: false,
});
const entry = path.join(mkdtempSync(path.join(os.tmpdir(), "pr-reviewer-instance-config-check-")), "entry.cjs");
writeFileSync(entry, bundle.outputFiles[0].contents);
const loaded = await import(pathToFileURL(entry).href);
const {
  parseInstanceConfigText,
  parseKubernetesDeploymentDefaults,
  parseKubernetesSharedVolumes,
  resolveKubernetesExecutorSpec,
  validateContract,
  decideAdoption,
  normalizeRepoFullName,
} = loaded.parseInstanceConfigText ? loaded : loaded.default;

const contract = validateContract(parse(readFileSync(path.join(repoRoot, "contracts/action-v3.yml"), "utf8")));
const text = generated[0].stringData["instance-config.yaml"];
const parsed = parseInstanceConfigText(text, contract);
console.log(
  `generated instance config validates through the production parser ` +
    `(forge ${parsed.forges.map((forge) => forge.name).join(",") || "-"}, ` +
    `model ${parsed.defaultModelProfile}, adoption ${parsed.adoption.mode})`,
);

// #1766: the generated profile is intentionally minimal, so it is only a
// complete spec once the chart's own env supplies the rest. Resolve it
// against exactly what the rendered controller receives.
const chartEnv = (name) =>
  docs
    .flatMap((doc) => doc?.spec?.template?.spec?.containers ?? [])
    .flatMap((container) => container?.env ?? [])
    .find((entry) => entry?.name === name)?.value;

const kubeProfiles = parsed.executorProfiles.filter((profile) => profile.kind === "kubernetes");
const defaultsText = chartEnv("PR_REVIEWER_KUBERNETES_DEPLOYMENT_DEFAULTS");
const sharedText = chartEnv("PR_REVIEWER_KUBERNETES_SHARED_VOLUMES");
if (kubeProfiles.length === 0) {
  console.log("executor profiles: none (workerExecutor.mode stays disabled)");
} else if (defaultsText === undefined || sharedText === undefined) {
  console.error(
    "the generated config carries kubernetes executor profiles but the rendered controller lacks " +
      "PR_REVIEWER_KUBERNETES_DEPLOYMENT_DEFAULTS/PR_REVIEWER_KUBERNETES_SHARED_VOLUMES to inherit from",
  );
  process.exit(2);
} else {
  const defaults = parseKubernetesDeploymentDefaults(defaultsText);
  const sharedVolumes = parseKubernetesSharedVolumes(sharedText);
  if (parsed.defaultExecutorProfile === null || !kubeProfiles.some((profile) => profile.name === parsed.defaultExecutorProfile)) {
    console.error(`kubernetes executor profiles exist but default-executor-profile (${parsed.defaultExecutorProfile}) names none of them`);
    process.exit(2);
  }
  for (const profile of kubeProfiles) {
    const spec = resolveKubernetesExecutorSpec(profile.kubernetes, defaults, profile.name, sharedVolumes);
    console.log(
      `executor profile '${profile.name}' resolves to a complete spec ` +
        `(image ${spec.image}, namespace ${spec.namespace}, service-account ${spec.serviceAccount}, ` +
        `ttl ${spec.ttlSecondsAfterFinished}, ${spec.volumes.length} shared claim mapping(s): ` +
        `${spec.volumes.map((volume) => volume.claim).join(",")})`,
    );
  }
}

if (parsed.adoption.mode !== "allowlist") {
  console.error(`expected adoption mode "allowlist", got "${parsed.adoption.mode}"`);
  process.exit(2);
}

// The controller poll list is derived from the same values as the allowlist, so compare canonical identities.
const reconcile = docs
  .filter((doc) => doc?.kind === "Deployment")
  .flatMap((doc) => doc.spec?.template?.spec?.containers ?? [])
  .flatMap((container) => container?.env ?? [])
  .find((env) => env?.name === "PR_REVIEWER_RECONCILE_REPOS");
const reconcileValue = typeof reconcile?.value === "string" ? reconcile.value.trim() : "";
if (reconcileValue === "") {
  console.error("controller Deployment is missing or has an empty PR_REVIEWER_RECONCILE_REPOS env var");
  process.exit(2);
}
const pollTargets = [
  ...new Set(reconcileValue.split(",").map((target) => normalizeRepoFullName(target))),
].sort();
const allowlist = [...new Set(parsed.adoption.allowlist)].sort();
if (pollTargets.length !== allowlist.length || pollTargets.some((t, i) => t !== allowlist[i])) {
  console.error(
    `reconcile targets [${pollTargets.join(",")}] diverge from adoption allowlist [${allowlist.join(",")}]`,
  );
  process.exit(2);
}

const listed = parsed.adoption.allowlist[0];
const decide = (identity, repositoryConfigEnabled) =>
  decideAdoption(parsed.adoption, { identity, operatorOptedIn: false, operatorOptedOut: false, repositoryConfigEnabled });
const expect = (label, decision, predicate, expected) => {
  if (!predicate(decision.state)) {
    console.error(
      `adoption decision failed for ${label}: expected ${expected}, got ${decision.state} (${decision.reason})`,
    );
    process.exit(2);
  }
};
expect(`listed ${listed}`, decide(listed, null), (s) => s === "enabled", "enabled");
const unlisted = decide("pr-reviewer-unlisted/unlisted-repo", null);
expect("unlisted repo", unlisted, (s) => s !== "enabled" && s !== "adopted", "not enabled/adopted");
expect(`listed ${listed} with repository config off`, decide(listed, false), (s) => s === "disabled", "disabled");

console.log(
  `adoption adopt-by-default verified: ${listed} enabled, unlisted ${unlisted.state}, repository-config disable honored`,
);
