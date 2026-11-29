#!/usr/bin/env node
// #1765: the instance config the chart GENERATES from the standard
// `config` section must validate through the SAME production parser raw
// configs use — parseInstanceConfigText with the shipped contract. CI
// feeds this script the rendered `helm template` output of a
// standard-config posture; it fails non-zero (with the parser's own
// message) when the generated document is not a valid instance config.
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
      'export { validateContract } from "./src/config/contract.js";\n',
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
const { parseInstanceConfigText, validateContract } = loaded.parseInstanceConfigText ? loaded : loaded.default;

const contract = validateContract(parse(readFileSync(path.join(repoRoot, "contracts/action-v3.yml"), "utf8")));
const text = generated[0].stringData["instance-config.yaml"];
const parsed = parseInstanceConfigText(text, contract);
console.log(
  `generated instance config validates through the production parser ` +
    `(forge ${parsed.forges.map((forge) => forge.name).join(",") || "-"}, ` +
    `model ${parsed.defaultModelProfile}, adoption ${parsed.adoption.mode})`,
);
