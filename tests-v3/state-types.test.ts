/** Control-plane record contracts (#736): fail-closed validators,
 * rebuilt-frozen outputs, sentinel shape, the secret-free record
 * surface, and the no-fabricated-cost invariant. */

import test from "node:test";
import assert from "node:assert/strict";

import {
  INVESTIGATION_EVIDENCE_DETAIL_MAX_CHARS,
  INVESTIGATION_EVIDENCE_PATH_MAX_CHARS,
  PUBLICATION_ENVELOPE_MAX_CHARS,
  PUBLICATION_ENVELOPE_SCHEMA,
  PUBLICATION_HISTORY_CAP,
  PUBLICATION_PAYLOAD_MAX_CHARS,
  newRunRecord,
  validateAdoptedRepository,
  validateIdempotencyKey,
  validateInstallation,
  validateInvestigationEvidence,
  validateInvestigationEvidencePurgeFilter,
  validatePublication,
  validateRun,
  validateUsage,
  type InstallationRecord,
  type PublicationRecord,
  type RunRecord,
  type UsageRecord,
} from "../src/state/index.js";
import { validateRunPatch } from "../src/state/types.js";
import {
  FAILURE_REASON_MAX_CHARS,
  runFailureReason,
} from "../src/controller/run-lifecycle.js";

function validInstallation(): Record<string, unknown> {
  return {
    installationId: "123",
    platform: "github",
    profileName: "default",
    accountLogin: "octo-org",
    configRef: "instance-config:rev-7",
    createdAtMs: 1000,
    updatedAtMs: 1000,
  };
}

function validAdoptedRepository(): Record<string, unknown> {
  return {
    platform: "github",
    installationId: "123",
    repoFullName: "octo-org/repo",
    adoptionEpoch: "epoch-1",
    configFingerprint: "abcdef1234567890",
    headFingerprint: "",
    enabled: true,
    adoptedAtMs: 1000,
    updatedAtMs: 1000,
  };
}

function validRun(): Record<string, unknown> {
  return {
    runId: "run-1",
    jobId: "job-1",
    kind: "review",
    state: "queued",
    executorIdentity: "local:v1",
    attempt: 0,
    headSha: "abcdef1234567",
    configFingerprint: "abcdef1234567890",
    leaseOwner: "",
    leaseExpiresAtMs: 0,
    resultHeadSha: "",
    failureReason: "",
    supersededByJobId: "",
    createdAtMs: 1000,
    updatedAtMs: 1000,
    startedAtMs: 0,
    finishedAtMs: 0,
  };
}

function validIdempotencyKey(): Record<string, unknown> {
  return { key: "evt-1", binding: "job-1", createdAtMs: 1000, expiresAtMs: 0 };
}

function validPublication(): Record<string, unknown> {
  return {
    jobId: "job-1",
    publicationState: "pending",
    destination: "github-comment:42",
    publicationId: "",
    attempt: 0,
    lastError: "",
    resultHeadSha: "",
    resultPayload: '{"verdict":"approved"}',
    history: [],
    createdAtMs: 1000,
    updatedAtMs: 1000,
  };
}

function validUsage(): Record<string, unknown> {
  return {
    usageId: "run-1:0",
    runId: "run-1",
    route: "primary-profile",
    role: "primary",
    requestCount: 2,
    inputTokens: 100,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 50,
    costMicros: 0,
    costProvenance: "unknown",
    recordedAtMs: 1000,
  };
}

test("installation validator rebuilds frozen and drops extras", () => {
  const value = {
    ...validInstallation(),
    secret: "provider-api-key",
    extra: true,
  };
  const record = validateInstallation(value);
  assert.ok(record !== null);
  assert.deepEqual(Object.keys(record).sort(), [
    "accountLogin",
    "configRef",
    "createdAtMs",
    "installationId",
    "platform",
    "profileName",
    "updatedAtMs",
  ]);
  assert.equal(Object.isFrozen(record), true);
  assert.equal((record as unknown as Record<string, unknown>)["secret"], undefined);
});

test("installation validator rejects malformed shapes", () => {
  assert.equal(validateInstallation(null), null);
  assert.equal(validateInstallation("string"), null);
  assert.equal(validateInstallation({ ...validInstallation(), installationId: "0" }), null);
  assert.equal(validateInstallation({ ...validInstallation(), installationId: "x1" }), null);
  assert.equal(validateInstallation({ ...validInstallation(), platform: "gitea" }), null);
  assert.equal(validateInstallation({ ...validInstallation(), profileName: "" }), null);
  assert.equal(
    validateInstallation({ ...validInstallation(), profileName: "bad\nname" }),
    null,
  );
  assert.equal(validateInstallation({ ...validInstallation(), createdAtMs: -1 }), null);
  assert.equal(validateInstallation({ ...validInstallation(), updatedAtMs: Number.NaN }), null);
});

test("adopted-repository validator accepts and rebuilds", () => {
  const record = validateAdoptedRepository(validAdoptedRepository());
  assert.ok(record !== null);
  assert.equal(record!.enabled, true);
  assert.equal(record!.headFingerprint, "");
  const withHead = validateAdoptedRepository({
    ...validAdoptedRepository(),
    headFingerprint: "abcdef1234567",
  });
  assert.ok(withHead !== null);
  assert.equal(withHead!.headFingerprint, "abcdef1234567");
});

test("adopted-repository validator rejects malformed fields", () => {
  assert.equal(validateAdoptedRepository({ ...validAdoptedRepository(), repoFullName: "" }), null);
  assert.equal(
    validateAdoptedRepository({ ...validAdoptedRepository(), adoptionEpoch: "" }),
    null,
  );
  assert.equal(
    validateAdoptedRepository({ ...validAdoptedRepository(), configFingerprint: "xyz" }),
    null,
  );
  assert.equal(
    validateAdoptedRepository({ ...validAdoptedRepository(), headFingerprint: "ABCDEFG" }),
    null,
  );
  assert.equal(validateAdoptedRepository({ ...validAdoptedRepository(), enabled: "yes" }), null);
});

test("run validator accepts the sentinel shape and rebuilds", () => {
  const record = validateRun(validRun());
  assert.ok(record !== null);
  assert.equal(record!.state, "queued");
  assert.equal(record!.leaseOwner, "");
  assert.equal(record!.resultHeadSha, "");
  assert.equal(record!.supersededByJobId, "");
  assert.equal(Object.isFrozen(record), true);
});

test("run validator rejects malformed fields", () => {
  assert.equal(validateRun({ ...validRun(), runId: "" }), null);
  assert.equal(validateRun({ ...validRun(), runId: " run-1" }), null);
  assert.equal(validateRun({ ...validRun(), jobId: "" }), null);
  assert.equal(validateRun({ ...validRun(), kind: "qa" }), null);
  assert.equal(validateRun({ ...validRun(), state: "paused" }), null);
  assert.equal(validateRun({ ...validRun(), executorIdentity: "" }), null);
  assert.equal(validateRun({ ...validRun(), attempt: -1 }), null);
  assert.equal(validateRun({ ...validRun(), attempt: 1.5 }), null);
  assert.equal(validateRun({ ...validRun(), headSha: "ABCDEF1234567" }), null);
  assert.equal(validateRun({ ...validRun(), headSha: "abc" }), null);
  assert.equal(validateRun({ ...validRun(), configFingerprint: "abc" }), null);
  assert.equal(validateRun({ ...validRun(), leaseExpiresAtMs: -1 }), null);
  assert.equal(validateRun({ ...validRun(), startedAtMs: -1 }), null);
  assert.equal(validateRun({ ...validRun(), finishedAtMs: -1 }), null);
});

test("newRunRecord builds a sentinel-shaped queued run and fails closed", () => {
  const record = newRunRecord(
    {
      runId: "run-9",
      jobId: "job-9",
      kind: "follow_up",
      executorIdentity: "local:v1",
      headSha: "",
      configFingerprint: "",
      platform: "github",
      installationId: "987",
      repoFullName: "octo-org/repo",
      prNumber: 7,
      baseSha: "",
    },
    5000,
  );
  assert.equal(record.state, "queued");
  assert.equal(record.attempt, 0);
  assert.equal(record.createdAtMs, 5000);
  assert.equal(record.updatedAtMs, 5000);
  assert.equal(record.startedAtMs, 0);
  assert.equal(record.finishedAtMs, 0);
  assert.equal(record.leaseOwner, "");
  assert.throws(() => newRunRecord(
    {
      runId: "run-9",
      jobId: "job-9",
      kind: "follow_up",
      executorIdentity: "local:v1",
      headSha: "",
      configFingerprint: "",
      platform: "github",
      installationId: "987",
      repoFullName: "octo-org/repo",
      prNumber: 7,
      baseSha: "",
    },
    Number.NaN,
  ), RangeError);
  assert.throws(() => newRunRecord(
    {
      runId: "",
      jobId: "job-9",
      kind: "follow_up",
      executorIdentity: "local:v1",
      headSha: "",
      configFingerprint: "",
      platform: "github",
      installationId: "987",
      repoFullName: "octo-org/repo",
      prNumber: 7,
      baseSha: "",
    },
    5000,
  ), RangeError);
});

test("idempotency-key validator accepts and rebuilds", () => {
  const record = validateIdempotencyKey(validIdempotencyKey());
  assert.ok(record !== null);
  assert.equal(record!.expiresAtMs, 0);
  const expiring = validateIdempotencyKey({ ...validIdempotencyKey(), expiresAtMs: 9000 });
  assert.ok(expiring !== null);
  assert.equal(expiring!.expiresAtMs, 9000);
});

test("idempotency-key validator rejects malformed fields", () => {
  assert.equal(validateIdempotencyKey({ ...validIdempotencyKey(), key: "" }), null);
  assert.equal(validateIdempotencyKey({ ...validIdempotencyKey(), binding: "" }), null);
  assert.equal(validateIdempotencyKey({ ...validIdempotencyKey(), createdAtMs: -1 }), null);
  assert.equal(validateIdempotencyKey({ ...validIdempotencyKey(), expiresAtMs: -1 }), null);
});

test("publication validator accepts, rebuilds, and enforces the history cap", () => {
  const record = validatePublication(validPublication());
  assert.ok(record !== null);
  assert.equal(record!.publicationState, "pending");
  const history = Array.from({ length: PUBLICATION_HISTORY_CAP }, (_, index) => ({
    atMs: 1000 + index,
    outcome: "attempt",
    detail: `attempt ${index}`,
  }));
  const atCap = validatePublication({ ...validPublication(), history });
  assert.ok(atCap !== null);
  assert.equal(atCap!.history.length, PUBLICATION_HISTORY_CAP);
  const overCap = validatePublication({
    ...validPublication(),
    history: [...history, { atMs: 99999, outcome: "failed", detail: "one too many" }],
  });
  assert.equal(overCap, null);
});

test("publication validator rejects malformed fields", () => {
  assert.equal(validatePublication({ ...validPublication(), publicationState: "retrying" }), null);
  assert.equal(validatePublication({ ...validPublication(), destination: "" }), null);
  assert.equal(validatePublication({ ...validPublication(), attempt: -1 }), null);
  assert.equal(validatePublication({ ...validPublication(), history: "nope" }), null);
  assert.equal(
    validatePublication({
      ...validPublication(),
      history: [{ atMs: 1000, outcome: "unknown", detail: "" }],
    }),
    null,
  );
  assert.equal(
    validatePublication({
      ...validPublication(),
      history: [{ atMs: 1000, outcome: "attempt", detail: "bad\u0000detail" }],
    }),
    null,
  );
});

test("publication payload is required, bounded, and control-char-free", () => {
  // The payload is what makes a restart-resume possible WITHOUT
  // rerunning the model — an empty or smuggled delimiter payload is a
  // record that cannot be honestly retried.
  assert.equal(validatePublication({ ...validPublication(), resultPayload: "" }), null);
  assert.equal(validatePublication({ ...validPublication(), resultPayload: undefined }), null);
  assert.equal(
    validatePublication({ ...validPublication(), resultPayload: "x".repeat(PUBLICATION_PAYLOAD_MAX_CHARS + 1) }),
    null,
  );
  assert.equal(
    validatePublication({ ...validPublication(), resultPayload: "line1\nline2" }),
    null,
  );
  assert.equal(
    validatePublication({ ...validPublication(), resultPayload: "```forge\u0000```" }),
    null,
  );
  const capPayload = JSON.stringify({ note: "x".repeat(PUBLICATION_PAYLOAD_MAX_CHARS - 11) });
  const atCap = validatePublication({
    ...validPublication(),
    resultPayload: capPayload,
  });
  assert.ok(atCap !== null);
  assert.equal(atCap!.resultPayload.length, PUBLICATION_PAYLOAD_MAX_CHARS);
});

test("#1926: only the schema-TAGGED verdict envelope gets the envelope ceiling", () => {
  const envelopePayload = JSON.stringify({
    schema: PUBLICATION_ENVELOPE_SCHEMA,
    review_id: "abcd1234",
    review: { note: "y".repeat(PUBLICATION_ENVELOPE_MAX_CHARS - 200) },
    analysis_engine: "",
    fields: { required_checks: "none", incomplete_reason: "none" },
  });
  assert.ok(envelopePayload.length > PUBLICATION_PAYLOAD_MAX_CHARS);
  assert.ok(envelopePayload.length <= PUBLICATION_ENVELOPE_MAX_CHARS);
  const accepted = validatePublication({ ...validPublication(), resultPayload: envelopePayload });
  assert.ok(accepted !== null, "a well-formed envelope within its own ceiling persists");
  assert.equal(
    validatePublication({
      ...validPublication(),
      resultPayload: JSON.stringify({
        schema: PUBLICATION_ENVELOPE_SCHEMA,
        blob: "z".repeat(PUBLICATION_ENVELOPE_MAX_CHARS + 1),
      }),
    }),
    null,
    "the envelope ceiling is still a ceiling",
  );
  // A legacy document that merely MENTIONS the tag (inside some prose
  // string, not at the top-level `schema` position) must not inherit the
  // envelope ceiling: its replay renders inside one fenced comment.
  const mention = JSON.stringify({
    note: `"schema":"${PUBLICATION_ENVELOPE_SCHEMA}"` + "x".repeat(PUBLICATION_PAYLOAD_MAX_CHARS),
  });
  assert.ok(mention.length > PUBLICATION_PAYLOAD_MAX_CHARS);
  assert.equal(validatePublication({ ...validPublication(), resultPayload: mention }), null);
});

test("publication payload boundary refuses secret-shaped content (fail closed)", () => {
  // The payload is replayed verbatim to the forge on restart, so a
  // credential shape in it would be both PERSISTED and PUBLISHED. The
  // upstream render pipeline redacts first; the validator refuses (never
  // normalizes) when content that is not secret-free reaches the durable
  // boundary — each case below is a shape the shared redactor masks.
  const secretPayloads: readonly string[] = [
    // GitHub token shapes (flat masker inside a string leaf)
    '{"verdict":"approved","note":"token ghp_AbcdEfghIjklMnOpqrStuvwx012345"}',
    '{"verdict":"approved","note":"Bearer abcdefghijklmnopqrstuvwx"}',
    '{"verdict":"approved","note":"AKIAIOSFODNN7EXAMPLE"}',
    '{"verdict":"approved","note":"sk-abcdef0123456789abcdef"}',
    // Generic key=value assignment inside a string leaf
    '{"note":"export DB_PASSWORD=hunter2hunter2"}',
    '{"note":"password: hunter2hunter2"}',
    '{"note":"api_key=supersecretvalue1"}',
    // Quoted assignment quoted inside a prose leaf (line core on the leaf;
    // the flat pass is structurally blind to it — the quote blocks the
    // separator)
    '{"note":"leaked: \\"password\\": \\"hunter2hunter2\\""}',
  ];
  for (const payload of secretPayloads) {
    assert.equal(
      validatePublication({ ...validPublication(), resultPayload: payload }),
      null,
      `expected refusal for ${payload}`,
    );
  }
});

test("publication payload must be the canonical JSON object the publisher replays", () => {
  // "Canonical JSON encoding of the normalized review result" is a
  // structural contract, not prose: a payload that is not a JSON object is
  // malformed whatever it contains, and parseability is what makes the
  // secret-shape check total (a non-JSON payload cannot route around it).
  assert.equal(validatePublication({ ...validPublication(), resultPayload: "not json at all" }), null);
  assert.equal(validatePublication({ ...validPublication(), resultPayload: "12345" }), null);
  assert.equal(validatePublication({ ...validPublication(), resultPayload: '"just a string"' }), null);
  assert.equal(validatePublication({ ...validPublication(), resultPayload: '["an","array"]' }), null);
  assert.equal(validatePublication({ ...validPublication(), resultPayload: '{"verdict":"approved"' }), null);
});

test("publication payload encoding must be canonical, so a lossy parse cannot hide a credential", () => {
  // `JSON.parse` keeps the LAST occurrence of a duplicate key, so a payload
  // whose EARLIER value carries a credential parses to a value with no
  // credential shape — while the credential stays in the bytes the record
  // persists and the publisher replays verbatim. The durable bytes must
  // therefore be exactly the canonical encoding of the value they carry.
  const lossyPayloads: readonly string[] = [
    '{"x":"token ghp_AbcdEfghIjklMnOpqrStuvwx012345","x":"ok"}',
    '{"note":"api_key=supersecretvalue1","note":"ok"}',
    '{"outer":{"b":"AKIAIOSFODNN7EXAMPLE"},"outer":{"b":"ok"}}',
  ];
  for (const payload of lossyPayloads) {
    assert.equal(
      validatePublication({ ...validPublication(), resultPayload: payload }),
      null,
      `expected refusal for ${payload}`,
    );
  }
  // A non-canonical encoding of benign content is refused too: the payload
  // contract IS the canonical encoding the publisher replays.
  assert.equal(validatePublication({ ...validPublication(), resultPayload: '{"verdict": "approved"}' }), null);
  // A credential used as a property NAME is a credential in the durable bytes.
  assert.equal(
    validatePublication({
      ...validPublication(),
      resultPayload: '{"ghp_AbcdEfghIjklMnOpqrStuvwx012345":"ok"}',
    }),
    null,
  );
  // The canonical encoding of the same benign content is accepted — the
  // refusal above is about the encoding, not about the verdict content.
  assert.ok(validatePublication({ ...validPublication(), resultPayload: '{"x":"ok"}' }) !== null);
});

test("publication payload boundary accepts already-redacted and reference content", () => {
  // Idempotency (#252) at the boundary: a payload the upstream redactor
  // already sanitized — including the redaction markers THEMSELVES — is
  // secret-free by construction and must stay publishable; a reference
  // value is a pointer to a secret, not the secret. The detector mirrors
  // the producer's verdict-content sanitizer (key-name rule off), so
  // legitimate verdict-content keys — including the
  // `secret_handling_changes` classification category — and credential-
  // named JSON keys (a render-layer schema concern) are never refused
  // here, and the flat pass never runs across serialized-JSON structural
  // boundaries.
  const cleanPayloads: readonly string[] = [
    '{"verdict":"approved"}',
    '{"verdict":"approved","secret_handling_changes":"none found"}',
    '{"secret_handling_changes":{"label":"clear","count":2}}',
    '{"a":["token=",12345678901234]}',
    '{"api_key":"supersecretvalue1"}',
    '{"config":{"password":"[REDACTED]"}}',
    '{"note":"the env file showed ⟦redacted:credential⟧"}',
    '{"note":"bearer header was ⟦•⟧ in the log"}',
    '{"config":{"password":"${DB_PASSWORD}"}}',
    '{"config":{"api_key":"op://vault/item/field"}}',
  ];
  for (const payload of cleanPayloads) {
    const record = validatePublication({ ...validPublication(), resultPayload: payload });
    assert.ok(record !== null, `expected acceptance for ${payload}`);
    assert.equal(record!.resultPayload, payload);
  }
});

test("numeric fields fail closed beyond the safe integer range", () => {
  // Every numeric column is BIGINT and the pg driver crosses bigint
  // strings through Number(): anything outside the safe integer domain
  // would round SILENTLY, so the validator must refuse it instead.
  const unsafe = Number.MAX_SAFE_INTEGER + 2;
  assert.equal(validatePublication({ ...validPublication(), attempt: unsafe }), null);
  assert.equal(validatePublication({ ...validPublication(), attempt: 1e30 }), null);
  assert.equal(validatePublication({ ...validPublication(), createdAtMs: unsafe }), null);
  assert.equal(validatePublication({ ...validPublication(), updatedAtMs: 1500.5 }), null);
  assert.equal(validateUsage({ ...validUsage(), inputTokens: unsafe }), null);
  assert.equal(validateUsage({ ...validUsage(), costMicros: 1e30 }), null);
  assert.equal(validateUsage({ ...validUsage(), recordedAtMs: unsafe }), null);
  assert.equal(validateIdempotencyKey({ ...validIdempotencyKey(), expiresAtMs: unsafe }), null);
  assert.equal(validateInstallation({ ...validInstallation(), createdAtMs: unsafe }), null);
  assert.equal(
    validateAdoptedRepository({ ...validAdoptedRepository(), adoptedAtMs: 1000.25 }),
    null,
  );
  assert.equal(validateRun({ ...validRun(), attempt: unsafe }), null);
  assert.equal(validateRun({ ...validRun(), leaseExpiresAtMs: unsafe }), null);
  const maxSafe = validateUsage({ ...validUsage(), inputTokens: Number.MAX_SAFE_INTEGER });
  assert.ok(maxSafe !== null, "the safe-integer boundary itself stays valid");
});

test("usage validator accepts and rebuilds", () => {
  const record = validateUsage(validUsage());
  assert.ok(record !== null);
  assert.equal(record!.costProvenance, "unknown");
  assert.equal(record!.costMicros, 0);
});

test("usage validator rejects malformed fields", () => {
  assert.equal(validateUsage({ ...validUsage(), usageId: "" }), null);
  assert.equal(validateUsage({ ...validUsage(), requestCount: 0 }), null);
  assert.equal(validateUsage({ ...validUsage(), inputTokens: -1 }), null);
  assert.equal(validateUsage({ ...validUsage(), outputTokens: 1.5 }), null);
  assert.equal(validateUsage({ ...validUsage(), role: "orchestrator" }), null);
  assert.equal(validateUsage({ ...validUsage(), costProvenance: "guessed" }), null);
});

test("cost invariant: unknown provenance can never carry a nonzero cost", () => {
  assert.equal(
    validateUsage({ ...validUsage(), costProvenance: "unknown", costMicros: 500 }),
    null,
  );
  const reported = validateUsage({
    ...validUsage(),
    costProvenance: "provider-reported",
    costMicros: 500,
  });
  assert.ok(reported !== null);
  assert.equal(reported!.costMicros, 500);
  const estimated = validateUsage({
    ...validUsage(),
    costProvenance: "configured-estimate",
    costMicros: 250,
  });
  assert.ok(estimated !== null);
  assert.equal(estimated!.costProvenance, "configured-estimate");
});

test("record surfaces carry no secret-bearing fields", () => {
  // The #736 "do not persist" rule enforced structurally: no record
  // contract has a credential/secret-shaped field, and a hostile extra
  // key riding in on the input is DROPPED by the rebuilt-frozen
  // validators, never carried into durable state.
  const secretish = /(secret|password|credential|bearer|authorization|api_?key|auth_?token|^token$)/i;
  const surfaces: Array<[string, readonly string[]]> = [
    ["installation", Object.keys(validateInstallation(validInstallation())!)],
    [
      "adoptedRepository",
      Object.keys(validateAdoptedRepository(validAdoptedRepository())!),
    ],
    ["run", Object.keys(validateRun(validRun())!)],
    [
      "idempotencyKey",
      Object.keys(validateIdempotencyKey(validIdempotencyKey())!),
    ],
    [
      "publication",
      Object.keys(validatePublication(validPublication())!),
    ],
    ["usage", Object.keys(validateUsage(validUsage())!)],
    [
      "investigationEvidence",
      Object.keys(validateInvestigationEvidence(validEvidence())!),
    ],
  ];
  for (const [name, keys] of surfaces) {
    for (const key of keys) {
      assert.equal(
        secretish.test(key),
        false,
        `${name} record surface must not carry a secret-shaped field: ${key}`,
      );
    }
  }
  // A hostile `secret` field on ANY record input is dropped on rebuild.
  for (const value of [
    validInstallation(),
    validAdoptedRepository(),
    validRun(),
    validIdempotencyKey(),
    validPublication(),
    validUsage(),
  ]) {
    const poisoned = { ...value, secret: "provider-api-key" };
    const validators = [
      validateInstallation,
      validateAdoptedRepository,
      validateRun,
      validateIdempotencyKey,
      validatePublication,
      validateUsage,
    ];
    let survived = false;
    for (const validator of validators) {
      const rebuilt = validator(poisoned) as unknown as Record<string, unknown> | null;
      if (rebuilt !== null && rebuilt["secret"] !== undefined) {
        survived = true;
      }
    }    assert.equal(survived, false, "a smuggled secret field must never survive a rebuild");
  }
});

test("an oversized executor failure reason is bounded before the durable record, not rejected by it (#1786 review)", () => {
  // The worst-case #1775 git-stderr message (~337 chars: exit prefix +
  // 300-char capped class + truncation marker) exceeds REASON_MAX_CHARS.
  // The pair below is
  // the writer's guarantee: an unbounded reason is REFUSED fail-closed
  // (never half-written), and the one sanitizer on the daemon's terminal
  // path truncates it into the range the reader accepts — so a verbose
  // git-failure class can never make the terminal transition poisonous.
  const raw = `git fetch: exited 128: ${"A".repeat(313)}`;
  assert.equal(raw.length, 336);
  assert.equal(
    validateRunPatch({ failureReason: raw }),
    null,
    "an over-length raw reason is refused by the record rule",
  );
  const bounded = runFailureReason(raw, "execution-failed");
  assert.ok(bounded.length <= 256, `bounded reason must fit the durable bound: ${bounded.length}`);
  assert.match(bounded, /^git fetch: exited 128: /, "the leading class survives the bound");
  assert.ok(bounded.endsWith("…"), "the truncation is visible");
  assert.notEqual(
    validateRunPatch({ failureReason: bounded }),
    null,
    "the bounded reason is accepted by the same write-path validator",
  );
  // Same sanitizer keeps the reader's C0 contract for ANSI-bearing input.
  const dirty = runFailureReason("git fetch: exited 128: \u001b[31mfatal\u001b[0m", "execution-failed");
  assert.notEqual(validateRunPatch({ failureReason: dirty }), null);
});

test("a bounded failure reason never splits a surrogate pair (#1787)", () => {
  // A lone surrogate is not a control character, so the record validator
  // cannot refuse one, and the text column silently stores U+FFFD. The cap
  // counts UTF-16 units (a code-point cap would overshoot the validator),
  // so the unit at the cut decides: a split pair is dropped whole.
  const reason = (raw: string) => {
    const bounded = runFailureReason(raw, "execution-failed");
    assert.ok(
      bounded.length <= FAILURE_REASON_MAX_CHARS,
      `bounded reason must fit the durable bound: ${bounded.length}`,
    );
    assert.equal(
      bounded,
      Buffer.from(bounded, "utf8").toString("utf8"),
      "a bounded reason must survive the store's UTF-8 encoding unchanged",
    );
    assert.notEqual(
      validateRunPatch({ failureReason: bounded }),
      null,
      "the bounded reason is accepted by the write-path validator",
    );
    return bounded;
  };

  // Astral character straddling the cut: the orphaned high surrogate goes.
  const split = reason(`${"x".repeat(FAILURE_REASON_MAX_CHARS - 2)}😀tail`);
  assert.equal(split.length, FAILURE_REASON_MAX_CHARS - 1);
  assert.match(split, /^x+…$/, "the lead survives and the truncation is visible");

  // A pair ending exactly at the cut is complete and stays.
  const kept = reason(`${"y".repeat(FAILURE_REASON_MAX_CHARS - 3)}😀tail`);
  assert.equal(kept.length, FAILURE_REASON_MAX_CHARS);
  assert.ok(kept.endsWith("…"));
  assert.ok(kept.includes("😀"), "a complete pair inside the cap is never dropped");

  // An astral-heavy raw reason (the worst case for a code-point cap): the
  // cut lands inside a pair at every even unit, so the kept head is one
  // unit short of the cap rather than 255 code points (510 units) wide,
  // which the write-path validator would refuse outright.
  const astral = reason("😀".repeat(300));
  assert.equal(astral, `${"😀".repeat((FAILURE_REASON_MAX_CHARS - 2) / 2)}…`);
});

// ── InvestigationEvidenceRecord (#1871) ─────────────────────────────────

const DIGEST_A = "a".repeat(64);

function validEvidence(): Record<string, unknown> {
  return {
    evidenceId: "run-1:0",
    runId: "run-1",
    source: "tool",
    sourceId: "read_file",
    path: "src/state/store.ts",
    query: "read the control-plane seam",
    revision: "abcdef1234567",
    contentDigest: DIGEST_A,
    representation: "committed_source",
    redactionCount: 0,
    summary: "the seam is async",
    recordedAtMs: 1000,
  };
}

test("validateInvestigationEvidence rebuilds a frozen record and drops extras", () => {
  const record = validateInvestigationEvidence({
    ...validEvidence(),
    secret: "ghp_AbcdEfghIjklMnOpqrStuvwx012345",
    rawContent: "the whole file body",
  });
  assert.notEqual(record, null);
  assert.equal(Object.isFrozen(record), true);
  assert.equal("secret" in (record as unknown as Record<string, unknown>), false);
  assert.equal("rawContent" in (record as unknown as Record<string, unknown>), false);
  assert.deepEqual(Object.keys(record!).sort(), [
    "contentDigest",
    "evidenceId",
    "path",
    "query",
    "recordedAtMs",
    "redactionCount",
    "representation",
    "revision",
    "runId",
    "source",
    "sourceId",
    "summary",
  ]);
});

test("validateInvestigationEvidence refuses a malformed or hostile record", () => {
  const rejected: ((base: Record<string, unknown>) => Record<string, unknown>)[] = [
    (b) => ({ ...b, evidenceId: "" }),
    (b) => ({ ...b, evidenceId: "x".repeat(257) }),
    // A padded or control-bearing identity is refused, never trimmed in.
    (b) => ({ ...b, evidenceId: " run-1:0" }),
    (b) => ({ ...b, evidenceId: "run-1:0\n" }),
    (b) => ({ ...b, runId: "" }),
    (b) => ({ ...b, sourceId: "" }),
    // An unknown provenance source is a vocabulary the schema cannot name.
    (b) => ({ ...b, source: "vibe" }),
    (b) => ({ ...b, representation: "definitely_committed" }),
    (b) => ({ ...b, contentDigest: "nope" }),
    (b) => ({ ...b, contentDigest: DIGEST_A.toUpperCase() }),
    (b) => ({ ...b, contentDigest: "a".repeat(63) }),
    (b) => ({ ...b, revision: "NOT-A-SHA" }),
    (b) => ({ ...b, redactionCount: -1 }),
    (b) => ({ ...b, redactionCount: 1.5 }),
    (b) => ({ ...b, recordedAtMs: -1 }),
    // Multi-line prose breaks the single-line persisted-field rule.
    (b) => ({ ...b, summary: "line one\nline two" }),
    (b) => ({ ...b, query: "x".repeat(INVESTIGATION_EVIDENCE_DETAIL_MAX_CHARS + 1) }),
    // A non-integer revision/number smuggled as a string.
    (b) => ({ ...b, recordedAtMs: "1000" }),
  ];
  for (const mutate of rejected) {
    const value = mutate(validEvidence());
    assert.equal(validateInvestigationEvidence(value), null, `must refuse: ${JSON.stringify(value)}`);
  }
  // Anything that is not an object at all.
  for (const value of [null, undefined, "x", 7, [], true]) {
    assert.equal(validateInvestigationEvidence(value), null);
  }
});

test("validateInvestigationEvidence enforces the provenance/redaction coupling", () => {
  // The #1015 producers' promise is a claim about provenance: committed
  // bytes were not redacted, sanitized bytes had something masked.
  assert.notEqual(validateInvestigationEvidence(validEvidence()), null);
  assert.equal(
    validateInvestigationEvidence({ ...validEvidence(), redactionCount: 3 }),
    null,
    "committed_source with a positive count is a contradiction",
  );
  assert.equal(
    validateInvestigationEvidence({ ...validEvidence(), representation: "sanitized_source" }),
    null,
    "sanitized_source with a zero count is a contradiction",
  );
  assert.notEqual(
    validateInvestigationEvidence({
      ...validEvidence(),
      representation: "sanitized_source",
      redactionCount: 2,
    }),
    null,
  );
  // Untrusted text is not vouched either way, so either count is honest.
  assert.notEqual(
    validateInvestigationEvidence({
      ...validEvidence(),
      representation: "untrusted_text",
      redactionCount: 0,
    }),
    null,
  );
  assert.notEqual(
    validateInvestigationEvidence({
      ...validEvidence(),
      representation: "untrusted_text",
      redactionCount: 4,
    }),
    null,
  );
});

test("validateInvestigationEvidence refuses a path that is not repository-relative", () => {
  for (const path of ["src/a.ts", "a", ".github/workflows/ci.yaml", "src/", "a/b/c.md"]) {
    assert.notEqual(validateInvestigationEvidence({ ...validEvidence(), path }), null, path);
  }
  for (const path of [
    "/etc/passwd",
    "//etc/passwd",
    "../secret",
    "src/../../secret",
    "./src/a.ts",
    "src//a.ts",
    "src/./a.ts",
    "C:/Windows/win.ini",
    "c:/Windows/win.ini",
    "src\\a.ts",
    "src/\u0000a.ts",
    " src/a.ts",
    "src/a.ts ",
    "src/a\u0000b.ts",
    "x".repeat(INVESTIGATION_EVIDENCE_PATH_MAX_CHARS + 1),
  ]) {
    assert.equal(
      validateInvestigationEvidence({ ...validEvidence(), path }),
      null,
      `must refuse non-relative path: ${JSON.stringify(path)}`,
    );
  }
  // "" is the legitimate sentinel for a source with no path.
  assert.notEqual(validateInvestigationEvidence({ ...validEvidence(), path: "" }), null);
});

test("validateInvestigationEvidence refuses credential-shaped content", () => {
  // The adversarial-boundary rule (#252): the boundary token itself, in
  // each free-text field, must be refused — never redacted into place.
  for (const field of ["summary", "query", "sourceId"] as const) {
    assert.equal(
      validateInvestigationEvidence({
        ...validEvidence(),
        [field]: "token ghp_AbcdEfghIjklMnOpqrStuvwx012345",
      }),
      null,
      `a credential in ${field} must refuse the record`,
    );
  }
});

test("validateInvestigationEvidence bounds every field of the worst-case record", () => {
  // The record is flat, so the per-field caps ARE the whole-record bound.
  // A record with every field at its maximum must validate (the caps are
  // coherent), and one character over any of them must not.
  const widestPath = "d/".repeat(INVESTIGATION_EVIDENCE_PATH_MAX_CHARS / 2 - 1) + "le";
  assert.equal(widestPath.length, INVESTIGATION_EVIDENCE_PATH_MAX_CHARS);
  const widest = {
    ...validEvidence(),
    path: widestPath,
    query: "q".repeat(INVESTIGATION_EVIDENCE_DETAIL_MAX_CHARS),
    summary: "s".repeat(INVESTIGATION_EVIDENCE_DETAIL_MAX_CHARS),
  };
  assert.notEqual(validateInvestigationEvidence(widest), null);
  assert.equal(
    validateInvestigationEvidence({ ...widest, query: `${widest.query}q` }),
    null,
  );
  assert.equal(
    validateInvestigationEvidence({ ...widest, summary: `${widest.summary}s` }),
    null,
  );
  assert.equal(
    validateInvestigationEvidence({ ...widest, path: `${widestPath}x` }),
    null,
  );
});

test("validateInvestigationEvidencePurgeFilter requires exactly one selector", () => {  assert.deepEqual(validateInvestigationEvidencePurgeFilter({ runId: "run-1" }), { runId: "run-1" });
  assert.deepEqual(validateInvestigationEvidencePurgeFilter({ beforeMs: 5000 }), { beforeMs: 5000 });
  assert.deepEqual(validateInvestigationEvidencePurgeFilter({ beforeMs: 0 }), { beforeMs: 0 });
  for (const value of [
    {},
    { runId: "" },
    { runId: "run-1", beforeMs: 5 },
    { beforeMs: -1 },
    { beforeMs: 1.5 },
    { beforeMs: "5" },
    { runId: 7 },
    null,
    "run-1",
  ]) {
    assert.equal(
      validateInvestigationEvidencePurgeFilter(value),
      null,
      `an unscoped or malformed purge must be refused: ${JSON.stringify(value)}`,
    );
  }
});

test("validateInvestigationEvidence refuses a sourceId that is a URL with credentials", () => {
  // `sourceId` names a tool/provider/host. A URL with userinfo is the
  // shape a credential hides in, and it is not a name.
  for (const sourceId of [
    "https://user:password@host.example/x",
    "http://u:p1ssw0rd@h:5432/db",
    "git://tok@internal",
  ]) {
    assert.equal(
      validateInvestigationEvidence({ ...validEvidence(), sourceId }),
      null,
      `must refuse a credential-bearing sourceId: ${sourceId}`,
    );
  }
  for (const sourceId of ["read_file", "provider-3", "github.com", "registry.npmjs.org", "user@host"]) {
    assert.notEqual(validateInvestigationEvidence({ ...validEvidence(), sourceId }), null, sourceId);
  }
});

test("validateInvestigationEvidence refuses an unpaired surrogate", () => {
  // PostgreSQL rewrites one to U+FFFD on store, so the persisted bytes
  // would not be the record that was validated.
  for (const field of ["evidenceId", "summary", "query", "path", "sourceId"] as const) {
    assert.equal(
      validateInvestigationEvidence({ ...validEvidence(), [field]: `x\uD800y` }),
      null,
      `a lone high surrogate in ${field} must refuse the record`,
    );
    assert.equal(
      validateInvestigationEvidence({ ...validEvidence(), [field]: `x\uDC00y` }),
      null,
      `a lone low surrogate in ${field} must refuse the record`,
    );
  }
  // Complete pairs are ordinary content and stay accepted.
  assert.notEqual(validateInvestigationEvidence({ ...validEvidence(), summary: "seen 😀 twice 😀" }), null);
});
