// #1912: the runtime bundle (dist/index.js) inlines third-party code from the
// npm dependency tree. esbuild only preserves a dependency's license when that
// dependency put it in the source as a legal comment, and the shipped runtime
// dependencies do not, so the notices are generated here from the bundle's own
// module graph and embedded in the artifact. The same text is written to
// THIRD-PARTY-NOTICES (and the chart copy) by
// scripts/generate-third-party-notices.mjs.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// Single source of the esbuild options so the generated notices describe
// exactly the module graph the real build produces. Callers override
// `metafile` and write what they need.
export const BUNDLE_BUILD_OPTIONS = {
  entryPoints: ['src/index.ts'],
  tsconfig: 'tsconfig.build.json',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  outfile: 'dist/index.js',
  sourcemap: false,
  // esbuild's bundling default: keep any dependency legal comments and move
  // them to the end of the file. `none` stripped them entirely.
  legalComments: 'eof',
  minify: true,
  metafile: false,
  write: false,
};

// The bundle graph imports generated assets that only these generators write.
// A standalone notices refresh must produce them when missing — never by
// clearing the shared directory, which concurrent suites compile against
// (#1456). Each entry lists EVERY asset its generator owns: a partially
// populated `.v3-generated/` must still re-run the generator instead of
// failing at esbuild resolve time. Paths live here so scripts/generate-*.mjs
// stays free of generated-directory knowledge the build-ownership test
// screens for.
export const BUNDLE_PREREQUISITES = [
  {
    script: 'scripts/generate-v3-contract.mjs',
    assets: [
      '.v3-generated/contract.generated.ts',
      '.v3-generated/prompt-assets.generated.ts',
      '.v3-generated/version.generated.ts',
    ],
  },
  {
    script: 'scripts/generate-action-source.mjs',
    assets: ['.v3-generated/action-source.generated.ts'],
  },
];

const LICENSE_FILENAMES = [
  'LICENSE',
  'LICENSE.md',
  'LICENSE.txt',
  'licence',
  'license',
  'COPYING',
  'NOTICE',
];

function normalizeRepositoryUrl(value) {
  if (!value) return '';
  const raw = typeof value === 'string' ? value : value.url;
  if (!raw) return '';
  const sshMatch = /^(?:git\+)?(?:git|ssh):\/\/(?:www\.)?(?:github|gitlab|bitbucket)\.com[/:](.+?)(?:\.git)?$/.exec(raw);
  const scpMatch = /^(?:git\+)?(?:git|ssh)@(github|gitlab|bitbucket)\.com[:/](.+?)(?:\.git)?$/.exec(raw);
  const githubShort = /^github:([^/]+\/[^/]+?)(?:\.git)?$/.exec(raw);
  const bare = /^([^/\s]+)\/([^/\s]+?)(?:\.git)?$/.exec(raw);
  if (githubShort) return `https://github.com/${githubShort[1]}`;
  if (sshMatch) return `https://github.com/${sshMatch[1]}`;
  if (scpMatch) return `https://${scpMatch[1]}.com/${scpMatch[2]}`;
  if (/^https?:\/\//.test(raw)) return raw.replace(/\.git$/, '');
  if (bare) return `https://github.com/${bare[1]}/${bare[2]}`;
  return raw;
}

// Map a metafile input path (relative to the build cwd) to the directory of
// the package that owns it. The directory is taken from the input path itself,
// not by resolving the name against the top-level node_modules, so a nested
// (non-hoisted) transitive is attributed to its real location.
function owningPackageDir(inputPath) {
  const segments = inputPath.split('/');
  let lastIndex = -1;
  for (let i = 0; i < segments.length; i += 1) {
    if (segments[i] === 'node_modules') lastIndex = i;
  }
  if (lastIndex === -1 || !segments[lastIndex + 1]) return null;
  let end = lastIndex + 2;
  if (segments[lastIndex + 1].startsWith('@')) end += 1;
  if (end > segments.length) return null;
  return segments.slice(0, end).join('/');
}

export function collectBundledPackageDirs(metafile) {
  const dirs = new Set();
  for (const inputPath of Object.keys(metafile.inputs)) {
    const dir = owningPackageDir(inputPath);
    if (dir) dirs.add(dir);
  }
  return [...dirs].sort();
}

function readLicenseFile(packageDir) {
  // Use on-disk casing so generated notices match on macOS and Linux.
  const names = new Set(readdirSync(packageDir));
  for (const filename of LICENSE_FILENAMES) {
    const candidate = join(packageDir, filename);
    if (names.has(filename)) {
      return { filename, text: readFileSync(candidate, 'utf8').replace(/\r\n/g, '\n').replace(/\s+$/, '') };
    }
  }
  return null;
}

// Copyleft-permissive licenses such as MIT require the copyright notice and
// permission text to be reproduced in redistributed copies, so a bare
// "license": "MIT" declaration in package.json is not enough. When an upstream
// ships no standalone license file, the complete text it publishes in its
// version-tagged README is reproduced verbatim below.
const LICENSE_TEXT_REQUIRED = /^(MIT|ISC|BSD-2-Clause|BSD-3-Clause|Apache-2.0)([+-]|$)/;

// Upstream state verified 2026-12-07: neither npm tarball ships a standalone
// license file, but each version-tagged README publishes the full MIT text
// embedded below. A bundled package that needs its text reproduced and is not
// listed here fails the build rather than redistributing a declaration. Each
// entry pins the verified version, license, author, and source, so a future
// release that drifts from that state fails closed for re-verification instead
// of silently redistributing stale text (#1940 review).
const SUPPLEMENTED_LICENSE_TEXTS = {
  'pg-types': {
    version: '2.2.0',
    license: 'MIT',
    author: 'Brian M. Carlson',
    source: 'https://github.com/brianc/node-pg-types/blob/v2.2.0/README.md#license',
    text: `The MIT License (MIT)

Copyright (c) 2014 Brian M. Carlson

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.`,
  },
  pgpass: {
    version: '1.0.5',
    license: 'MIT',
    author: 'Hannes Hörl',
    source: 'https://github.com/hoegaarden/pgpass/blob/v1.0.5/README.md#license',
    text: `Copyright (c) 2013-2016 Hannes Hörl

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`,
  },
};

// A package.json `author` is a string or `{ name, email, url }`; the copyright
// holder is the bare name, so an optional trailing email/URL decoration is
// dropped by taking the text before it. This is attribution parsing, not HTML
// sanitization (the output is plain text and a JS comment).
function normalizeAuthor(author) {
  if (!author) return '';
  const raw = typeof author === 'object' ? author.name ?? '' : author;
  return String(raw)
    .split('<')[0]
    .split('(')[0]
    .replace(/\s+/g, ' ')
    .trim();
}

function supplementedLicenseText(name, version, licenseField, manifestAuthor) {
  if (!LICENSE_TEXT_REQUIRED.test(licenseField)) return null;
  const pinned = SUPPLEMENTED_LICENSE_TEXTS[name];
  if (!pinned) {
    throw new Error(
      `bundled package ${name} declares "${licenseField}" but ships no standalone ` +
        'license file; MIT-family licenses require the notice to be reproduced in ' +
        'redistributed copies — vendor the upstream text or add the package to ' +
        'SUPPLEMENTED_LICENSE_TEXTS in scripts/third-party-notices.mjs',
    );
  }
  const actualAuthor = normalizeAuthor(manifestAuthor);
  if (
    version !== pinned.version ||
    licenseField !== pinned.license ||
    actualAuthor !== normalizeAuthor(pinned.author)
  ) {
    throw new Error(
      `bundled package ${name} no longer matches the text pinned in ` +
        `SUPPLEMENTED_LICENSE_TEXTS (expected version "${pinned.version}" license ` +
        `"${pinned.license}" author "${pinned.author}"; found version ` +
        `"${version || '(none)'}" license "${licenseField}" author ` +
        `"${actualAuthor || '(none)'}") — re-verify the upstream license and ` +
        'copyright holder before redistributing the supplemental text',
    );
  }
  return {
    filename: 'README.md',
    note: `license section at ${pinned.source}`,
    text: pinned.text,
  };
}

function describePackage(packageDir) {
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
  const name = manifest.name ?? packageDir.split('/').pop();
  const licenseField = typeof manifest.license === 'string' ? manifest.license : manifest.license?.type;
  const licenseFile =
    readLicenseFile(packageDir) ??
    supplementedLicenseText(name, manifest.version ?? '', licenseField ?? 'UNKNOWN', manifest.author);
  return {
    name,
    version: manifest.version ?? '',
    license: licenseField ?? 'UNKNOWN',
    repository: normalizeRepositoryUrl(manifest.repository) || normalizeRepositoryUrl(manifest.url),
    licenseFile,
  };
}

const RULE = '-'.repeat(78);

export function renderThirdPartyNotices(packageDirs) {
  const byPackage = new Map();
  for (const dir of packageDirs) {
    const entry = describePackage(dir);
    const key = `${entry.name}@${entry.version}`;
    if (!byPackage.has(key)) byPackage.set(key, entry);
  }
  const entries = [...byPackage.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
  );
  const lines = [
    'THIRD-PARTY NOTICES',
    '===================',
    '',
    'The pr-reviewer-action runtime bundle (dist/index.js) embeds the following',
    'third-party components. Each component stays under its own license; the',
    'copyright holders and license terms are reproduced below. This project\'s own',
    'licenses are in LICENSE and NOTICE, and the policy is documented in',
    'docs/licensing.md.',
    '',
    'This file is generated by scripts/generate-third-party-notices.mjs from the',
    'bundled dependency tree. Do not edit it by hand.',
    '',
  ];
  for (const entry of entries) {
    lines.push(RULE);
    lines.push(`${entry.name}@${entry.version}`);
    lines.push(`  License:    ${entry.license}`);
    if (entry.repository) lines.push(`  Source:     ${entry.repository}`);
    if (entry.licenseFile) {
      lines.push(
        `  Notice file: ${entry.licenseFile.filename} (${entry.licenseFile.note ?? 'reproduced verbatim below'})`,
      );
      lines.push('');
      for (const bodyLine of entry.licenseFile.text.split('\n')) {
        lines.push(bodyLine ? `  ${bodyLine}` : '');
      }
    } else {
      lines.push(
        `  License text: not shipped in the published package; declared as`,
      );
      lines.push(`                "license": "${entry.license}" in package.json`);
    }
    lines.push('');
  }
  return `${lines.join('\n').replace(/\n+$/, '')}\n`;
}

// Wrap the notices as a JavaScript block comment safe to append to the
// minified CommonJS bundle: esbuild legal comments use `/*!`, and any `*/` in a
// license body is neutralized so it cannot terminate the comment early.
export function noticesAsJsComment(text) {
  const safe = text.replace(/\*\//g, '*\\/').replace(/^\n+|\n+$/g, '');
  return `/*!\n${safe}\n*/\n`;
}

export function generateNoticesText(buildResultMetafile) {
  return renderThirdPartyNotices(collectBundledPackageDirs(buildResultMetafile));
}
