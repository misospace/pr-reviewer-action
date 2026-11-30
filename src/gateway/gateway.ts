/** The model gateway for #765: the controller-side boundary one review
 * run's model traffic flows through when the operator enables gateway mode.
 *
 * The flow per call, in order: verify the run-scoped capability token
 * (expired/cancelled/wrong-run/wrong-profile tokens refuse with their own
 * closed codes — verification comes FIRST, before any profile existence
 * check, so an unauthenticated caller cannot enumerate configured
 * profiles) → resolve the token's profile endpoint → reserve the operator's
 * per-call budget bound against the run's remaining allowance BEFORE the
 * wire call → resolve the provider credential through
 * the #735 credential broker (purpose `model`, bound to the token's
 * profile and the run's forge scope) → call the provider through the
 * SHARED transport (`runChatRequest`) with the provider key traveling only
 * in the transport's auth header → record normalized usage (`UsageRecord`,
 * validated by `validateUsage`; cost from operator-configured per-million
 * pricing as `configured-estimate`, else the #736 never-fabricate rule:
 * zero cost, `unknown` provenance) → commit the reservation with actuals,
 * or refund it on failure.
 *
 * A concurrent replay of the same `(runId, reservationId)` while the
 * owning call is still in flight JOINS it (#1397): the replay runs the
 * full synchronous admission preamble itself, then shares the owner's
 * in-flight promise instead of dispatching a second provider request. The
 * owner alone resolves the broker, calls the transport, and settles the
 * reservation; a joiner never touches the ledger.
 *
 * `call` is a TOTAL function: it never rejects. The response-byte ceiling
 * and any extra headers are operator config carried by the profile
 * endpoint — a worker supplies neither — and any unexpected throw from the
 * transport or credential seam becomes a typed `gateway_error` refusal
 * with the reservation refunded.
 *
 * What this seam deliberately does NOT do: it does not reimplement the
 * transport (streaming and non-streaming semantics are `runChatRequest`'s),
 * it does not route or fall back between providers (provider
 * fallback/routing stays the engine's declared route, never gateway
 * policy), and it never lets provider credentials reach the review
 * workspace: the gateway's outcomes carry the normalized response, the raw
 * provider body, and the usage record — never key material — and the
 * gateway object itself serializes to names and caps only. Because the
 * provider can quote the credential it was given straight back into its own
 * answer, the boundary closes those three paths itself (`./sanitize.ts`):
 * the raw provider body and a transport failure body are MASKED, and a
 * completion that carries the credential is REFUSED rather than published
 * or masked into a corrupted verdict.
 *
 * Gateway mode is not a lesser endpoint: the operator's per-profile
 * config (base URL, timeouts, response-byte ceiling, extra headers) is
 * applied exactly as direct mode applies it, so a provider that needs the
 * operator's proxy/token headers behaves identically in both modes.
 *
 * Budget refusal is its own stop reason (`budget_exhausted`, a closed
 * refusal code): it is never evidence about the PR and must never be
 * surfaced as a safety finding. Local/self-hosted endpoints are first-class:
 * a profile with no pricing records tokens normally at zero cost.
 */
import {
  validateBudgetLimits,
  validatePerRequestBudget,
  type BudgetLedger,
  type GatewayBudgetLimits,
  type GatewayCallInput,
  type GatewayCallOutcome,
  type GatewayCapabilityAuth,
  type GatewayPerRequestBudget,
  type GatewayProfileEndpoint,
  type GatewayRefusalCode,
  type ModelGateway,
} from "./types.js";
import { RUN_ID_RE, isSecretShapedValue, isValidProfileName, type CredentialBroker, type ResolutionRefusalCode } from "../credentials/types.js";
import { runChatRequest, type ChatRequestInput, type ChatRequestOutcome } from "../transport/transport.js";
import { TransportFailure } from "../transport/http.js";
import { applyExtraHeaders } from "../transport/headers.js";
import type { NormalizedModelResponse } from "../model/types.js";
import { usageWithoutCost } from "../state/usage.js";
import { validateUsage, type UsageCostProvenance, type UsageRecord } from "../state/types.js";
import { gatewayCallSecrets, maskProviderBody, maskTransportFailure, responseCarriesKnownSecret } from "./sanitize.js";

export interface ModelGatewayOptions {
  /** The run budget caps every capability token must carry and the ledger
   * enforces. Must equal the ledger's own caps (checked at construction —
   * two disagreeing cap sources would make admission and verification
   * diverge). */
  readonly caps: GatewayBudgetLimits;
  /** The operator-trusted worst-case reservation booked for a single call.
   * Admission reserves THIS, never a worker figure, so a worker cannot
   * under-estimate to bypass the run budget; bounded by `caps`. */
  readonly perRequestBudget: GatewayPerRequestBudget;
  readonly ledger: BudgetLedger;
  readonly capability: GatewayCapabilityAuth;
  readonly broker: CredentialBroker;
  /** The opaque reference of the selected profile's provider credential in
   * the #735 broker — never the material itself. */
  readonly modelCredentialRef: string;
  /** The controller-side per-profile endpoint configuration, keyed by
   * profile name on a null-prototype record (a key like "constructor" is a
   * name, not a profile). No secret material belongs here. */
  readonly profiles: Readonly<Record<string, GatewayProfileEndpoint>>;
  /** Injected clock, epoch ms. */
  readonly now?: (() => number) | undefined;
  /** The transport seam; defaults to the shared `runChatRequest`. Injectable
   * for tests — never reimplemented by this module. */
  readonly runChat?: ((input: ChatRequestInput) => Promise<ChatRequestOutcome>) | undefined;
}

/** Perform one gateway call. */
export function createModelGateway(options: ModelGatewayOptions): ModelGateway {
  const caps = validateBudgetLimits(options.caps);
  const ledgerCaps = options.ledger.caps();
  if (
    ledgerCaps.maxRequests !== caps.maxRequests ||
    ledgerCaps.maxTokens !== caps.maxTokens ||
    ledgerCaps.maxCostMicros !== caps.maxCostMicros
  ) {
    throw new RangeError("gateway caps must equal the budget ledger's caps");
  }
  if (typeof options.broker?.resolve !== "function") {
    throw new RangeError("gateway broker must implement the credential broker seam");
  }
  const perRequestBudget = validatePerRequestBudget(options.perRequestBudget, caps);
  if (typeof options.modelCredentialRef !== "string" || options.modelCredentialRef === "") {
    throw new RangeError("gateway modelCredentialRef must be a non-empty opaque reference");
  }
  if (isSecretShapedValue(options.modelCredentialRef)) {
    throw new RangeError("gateway modelCredentialRef looks like secret material, not an opaque reference");
  }
  const profiles = validateProfiles(options.profiles);
  const runChat = options.runChat ?? runChatRequest;
  const now = options.now ?? Date.now;
  // The in-flight registry for concurrent same-reservation replays (#1397):
  // keyed by the PAIR `(runId, reservationId)` — the same #1361 identity
  // the ledger uses — so a joiner can only ever join its OWN run's
  // in-flight call, never another run's that happens to reuse the
  // reservation id. An entry lives exactly as long as the dispatch that
  // registered it and is removed when that promise settles.
  const inFlight = new Map<string, Map<string, Promise<GatewayCallOutcome>>>();
  return {
    async call(input: GatewayCallInput): Promise<GatewayCallOutcome> {
      // Total function: `call` never rejects. Any unexpected throw from a
      // seam (transport, broker) is converted into a typed closed-code
      // refusal with the reservation refunded — a seam crash must never
      // escape as a raw rejection or strand a reservation.
      //
      // The admission preamble below is fully SYNCHRONOUS — validate →
      // verify → profile → reserve → join-or-lead — so two concurrent
      // callers can never both observe an empty registry: by the time any
      // replay reaches the join-or-lead step, the owner's entry is already
      // registered (the owner registers before its first `await`).
      let reservedRunId = "";
      let reservedId = "";
      try {
        const shape = validateCallInput(input);
        if (shape !== "") {
          return refusal("invalid_request", shape, null, null);
        }
        // Capability verification FIRST: an unauthenticated caller learns
        // nothing about which profiles this gateway serves — a bad token
        // gets a capability refusal, never a profile-existence oracle.
        const expectedGeneration = options.ledger.generationFor(input.runId);
        const verdict = options.capability.verifyDetailed(input.token, {
          runId: input.runId,
          modelProfile: input.modelProfile,
          expectedGeneration,
          limits: caps,
        });
        if (!verdict.ok) {
          return refusal(verdict.code, verdict.reason, null, null);
        }
        const profile = Object.hasOwn(profiles, input.modelProfile)
          ? profiles[input.modelProfile]!
          : undefined;
        if (profile === undefined) {
          return refusal("unknown_profile", "the token's model profile has no gateway endpoint configuration", null, null);
        }
        // The admission bound is the OPERATOR's per-request budget, never a
        // worker figure: a worker cannot under-estimate (zero) to slip a
        // request past the run's signed allowance before the actuals land.
        const reservation = options.ledger.reserve({
          reservationId: input.reservationId,
          runId: input.runId,
          generation: expectedGeneration,
          modelProfile: input.modelProfile,
          estimatedTokens: perRequestBudget.maxTokens,
          estimatedCostMicros: perRequestBudget.maxCostMicros,
        });
        if (!reservation.ok) {
          return refusal(reservation.code, reservation.reason, null, null);
        }
        if (reservation.reservation.state !== "reserved") {
          return refusal(
            "reservation_settled",
            "this reservation id was already settled; a retried request must use a fresh reservation id",
            null,
            null,
          );
        }
        // The ledger's own frozen row carries the identities it accepted at
        // reserve time: capture them for dispatch and the catch-path refund
        // so the total-function guarantee never depends on re-reading a
        // caller-owned `input` object from inside `catch`.
        reservedRunId = reservation.reservation.runId;
        reservedId = reservation.reservation.reservationId;

        // CONCURRENT-REPLAY GATE (#1397): a replay of the same
        // `(runId, reservationId)` while the owning call is still in flight
        // JOINS it — it receives the owner's outcome and never dispatches a
        // second provider request, never resolves the broker a second time,
        // and never settles (commits or refunds) the owner's reservation.
        // The joiner still ran the full admission preamble above, so it
        // paid capability and admission verification; what it shares is the
        // wire call and its outcome. A caller whose row is reserved with no
        // in-flight owner (nothing to join) proceeds as the owner.
        let runCalls = inFlight.get(reservedRunId);
        if (runCalls === undefined) {
          runCalls = new Map<string, Promise<GatewayCallOutcome>>();
          inFlight.set(reservedRunId, runCalls);
        }
        const joined = runCalls.get(reservedId);
        if (joined !== undefined) {
          // `await` routes a (defensively unexpected) rejection of the
          // shared promise through this call's own catch below, keeping
          // the total-function guarantee for the joiner too.
          return await joined;
        }
        const pending = dispatch(input, profile, reservedRunId, reservedId);
        runCalls.set(reservedId, pending);
        const release = (): void => {
          const rows = inFlight.get(reservedRunId);
          if (rows === undefined) return;
          rows.delete(reservedId);
          if (rows.size === 0) inFlight.delete(reservedRunId);
        };
        pending.then(release, release);
        return await pending;
      } catch (error) {
        if (reservedId !== "") {
          // A committed row refuses the refund safely, so this can never
          // double-credit a settled reservation. Registration is
          // synchronous with the reserve, so a row reserved before a
          // preamble throw is refunded here rather than stranded.
          options.ledger.refund(reservedRunId, reservedId);
        }
        return refusal(
          "gateway_error",
          "the gateway's transport or credential seam threw an unexpected error",
          null,
          null,
        );
      }
    },
    describe() {
      return Object.freeze({
        caps,
        perRequestBudget,
        modelCredentialRef: options.modelCredentialRef,
        profileNames: Object.freeze(Object.keys(profiles).sort()),
      });
    },
    toJSON(): Record<string, unknown> {
      return { gateway: "model", ...this.describe() };
    },
  };

  /** The owning dispatch: everything after admission, for the caller that
   * holds the in-flight entry. The run and reservation identities are the
   * LEDGER's (captured from the frozen row at admission), never re-read
   * from the caller-owned `input`, so every settle path below — commit,
   * refund, and the catch-path refund — addresses exactly the row this
   * dispatch reserved. A joiner never runs this body, so no failure or
   * cancellation path can release or settle another in-flight call's
   * reservation. */
  async function dispatch(
    input: GatewayCallInput,
    profile: GatewayProfileEndpoint,
    runId: string,
    reservationId: string,
  ): Promise<GatewayCallOutcome> {
    try {
      const resolved = await options.broker.resolve(options.modelCredentialRef, {
        purpose: "model",
        platform: input.platform,
        installationId: input.installationId,
        repoFullName: input.repoFullName,
        profileName: input.modelProfile,
      });
      if (!resolved.ok) {
        options.ledger.refund(runId, reservationId);
        return refusal(
          "credential_refused",
          `credential broker refused the model credential (${resolved.code}): ${CREDENTIAL_REFUSAL_REASONS[resolved.code]}`,
          null,
          null,
        );
      }
      // The response-byte ceiling is the OPERATOR's profile config, never
      // worker input; extra headers are operator config the transport
      // seam applies itself — the worker supplies neither. Gateway mode
      // is not a lesser endpoint: an operator's proxy/token headers reach
      // the provider exactly as they do in direct mode.
      const outcome = await runChat({
        baseUrl: profile.baseUrl,
        apiFormat: profile.apiFormat,
        payload: input.payload,
        apiKey: resolved.material.value,
        anthropicVersion: profile.anthropicVersion,
        requestTimeoutSec: profile.requestTimeoutSec,
        connectTimeoutSec: profile.connectTimeoutSec,
        ...(profile.maxResponseBytes !== undefined ? { maxResponseBytes: profile.maxResponseBytes } : {}),
        ...(profile.extraHeaders !== undefined ? { extraHeaders: profile.extraHeaders } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
      // The secrets this call must never let escape: the resolved provider
      // credential plus the VALUES of the operator's extra headers (they
      // routinely carry proxy tokens), plus each value's JSON-escaped
      // spelling (a provider that echoes the credential inside a JSON
      // string writes it escaped). The transport owns the base list, so
      // gateway mode and direct mode mask the same bytes.
      const secrets = gatewayCallSecrets(resolved.material.value, profile.extraHeaders);
      if (outcome.status === "ok") {
        // CONTENT GATE: a response that quotes the credential fails the
        // whole call (the #1094 rule — refuse content, never mask a
        // verdict). The scan covers EVERY provider-authored string in
        // the response (the completion text, the tool calls, the error
        // payload, and the `id`/`model`/`finishReason` metadata), leaf
        // by leaf. The provider billed the call, so the attempt is
        // recorded honestly and the reservation is refunded.
        if (responseCarriesKnownSecret(outcome.response, secrets)) {
          options.ledger.refund(runId, reservationId);
          return refusal(
            "provider_response_unsafe",
            "the provider's response carried the model credential; the call was refused",
            attemptRecord(input, now()),
            null,
          );
        }
        const usage = buildUsageRecord(input, outcome.response, profile.pricing, now());
        if (usage === null) {
          // The provider-billed call succeeded but produced an
          // unvalidatable usage record: fail closed — refund the
          // reservation AND still record the attempt honestly (never
          // erase a provider-billed call from the accounting).
          options.ledger.refund(runId, reservationId);
          return refusal("usage_record_invalid", "the produced usage record failed durable-shape validation", attemptRecord(input, now()), null);
        }
        const committed = options.ledger.commit(runId, reservationId, {
          requestCount: 1,
          tokens: usage.inputTokens + usage.outputTokens,
          costMicros: usage.costMicros,
        });
        if (!committed.ok) {
          options.ledger.refund(runId, reservationId);
          return refusal(committed.code, committed.reason, usage, null);
        }
        return Object.freeze({
          ok: true as const,
          response: outcome.response,
          // The RAW body is a provider-authored diagnostic surface: a
          // provider can quote the credential it was given straight back
          // into it, so it is masked before it reaches the worker-facing
          // surface (#1149 composition — configured values first, then the
          // generic credential-shape heuristics).
          raw: maskProviderBody(outcome.raw, secrets),
          usage,
        });
      }
      options.ledger.refund(runId, reservationId);
      return Object.freeze({
        ok: false as const,
        code: "transport_failure",
        reason: `model request failed (${outcome.failure.kind})`,
        usage: attemptRecord(input, now()),
        // The preserved non-2xx body is provider-authored too: masked.
        transportFailure: maskTransportFailure(outcome.failure, secrets),
      });
    } catch (error) {
      // A committed row refuses the refund safely, so this can never
      // double-credit a settled reservation.
      options.ledger.refund(runId, reservationId);
      return refusal(
        "gateway_error",
        "the gateway's transport or credential seam threw an unexpected error",
        null,
        null,
      );
    }
  }
}

function refusal(
  code: GatewayRefusalCode,
  reason: string,
  usage: UsageRecord | null,
  transportFailure: TransportFailure | null,
): GatewayCallOutcome {
  return Object.freeze({ ok: false as const, code, reason, usage, transportFailure });
}

/** Fixed, bounded reasons for the broker's refusal codes: the gateway's own
 * refusal surface never interpolates a foreign reason string unbounded —
 * the code identifies the refusal, this table supplies the words. */
const CREDENTIAL_REFUSAL_REASONS: Readonly<Record<ResolutionRefusalCode, string>> = Object.freeze(
  Object.assign(Object.create(null), {
    unknown_reference: "the credential reference is not held by this broker",
    expired: "the credential material has expired or could not be refreshed",
    revoked: "the credential reference has been revoked",
    scope_mismatch: "the credential is bound to a different scope than this run",
    invalid_request: "the credential request was malformed",
  }),
);

/** The honest attempt row for a call that did not settle with usable
 * provider usage: one logical request, zero tokens, zero cost, `unknown`
 * provenance (the #736 never-fabricate rule). Returns null when the
 * caller-supplied usage id fails durable-shape validation — the attempt is
 * then simply not recordable, and the refusal carries that fact. */
function attemptRecord(input: GatewayCallInput, recordedAtMs: number): UsageRecord | null {
  return validateUsage(
    usageWithoutCost({
      usageId: input.usageId,
      runId: input.runId,
      route: input.modelProfile,
      role: input.role,
      requestCount: 1,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      recordedAtMs,
    }),
  );
}

/** Validate the per-profile endpoint configuration at construction: every
 * key a valid profile name, every endpoint an http(s) URL with no embedded
 * credentials (userinfo in a URL is a credential leak channel, not an
 * endpoint), bounded timeouts. Returns a frozen null-prototype copy. */
function validateProfiles(
  profiles: Readonly<Record<string, GatewayProfileEndpoint>>,
): Readonly<Record<string, GatewayProfileEndpoint>> {
  if (typeof profiles !== "object" || profiles === null || Array.isArray(profiles)) {
    throw new RangeError("gateway profiles must be a mapping of profile name to endpoint config");
  }
  const checked = Object.create(null) as Record<string, GatewayProfileEndpoint>;
  for (const name of Object.keys(profiles)) {
    if (!isValidProfileName(name) || name === "") {
      throw new RangeError(`gateway profile name '${name.slice(0, 16)}' is malformed`);
    }
    const endpoint = profiles[name]!;
    if (typeof endpoint !== "object" || endpoint === null) {
      throw new RangeError(`gateway profile '${name}' endpoint must be a mapping`);
    }
    if (typeof endpoint.baseUrl !== "string" || !isSafeBaseUrl(endpoint.baseUrl)) {
      throw new RangeError(`gateway profile '${name}' baseUrl must be an http(s) URL without embedded credentials`);
    }
    if (endpoint.apiFormat !== "openai" && endpoint.apiFormat !== "anthropic") {
      throw new RangeError(`gateway profile '${name}' apiFormat must be 'openai' or 'anthropic'`);
    }
    if (typeof endpoint.anthropicVersion !== "string") {
      throw new RangeError(`gateway profile '${name}' anthropicVersion must be a string`);
    }
    for (const field of ["requestTimeoutSec", "connectTimeoutSec"] as const) {
      const value = endpoint[field];
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
        throw new RangeError(`gateway profile '${name}' ${field} must be a positive integer`);
      }
    }
    if (
      endpoint.maxResponseBytes !== undefined &&
      (typeof endpoint.maxResponseBytes !== "number" || !Number.isSafeInteger(endpoint.maxResponseBytes) || endpoint.maxResponseBytes < 1)
    ) {
      throw new RangeError(`gateway profile '${name}' maxResponseBytes must be a positive integer`);
    }
    if (endpoint.pricing !== undefined) {
      const pricing = endpoint.pricing;
      if (
        typeof pricing !== "object" ||
        pricing === null ||
        !Number.isSafeInteger(pricing.inputMicrosPerMillion) ||
        pricing.inputMicrosPerMillion < 0 ||
        !Number.isSafeInteger(pricing.outputMicrosPerMillion) ||
        pricing.outputMicrosPerMillion < 0
      ) {
        throw new RangeError(`gateway profile '${name}' pricing must be non-negative integer micros per million tokens`);
      }
    }
    if (endpoint.extraHeaders !== undefined) {
      validateExtraHeaders(name, endpoint.extraHeaders);
    }
    checked[name] = Object.freeze({
      ...endpoint,
      ...(endpoint.pricing !== undefined ? { pricing: Object.freeze({ ...endpoint.pricing }) } : {}),
      ...(endpoint.extraHeaders !== undefined ? { extraHeaders: Object.freeze({ ...endpoint.extraHeaders }) } : {}),
    });
  }
  return Object.freeze(checked);
}

/** Validate the operator's extra-header set for one profile through the
 * TRANSPORT's own fence (`applyExtraHeaders`): RFC 7230 token names, values
 * free of control characters and latin-1 only, no collision with a header
 * the transport owns (the auth/protocol/framing set — so an operator can
 * never override the auth header this gateway authenticates with), no
 * case-insensitive duplicates, and at most `MAX_EXTRA_HEADERS` pairs. A
 * hand-built map that skipped the startup parser fails closed on the same
 * rules instead of reaching the wire malformed. The transport's message
 * names the offending NAME and never a value. */
function validateExtraHeaders(profileName: string, headers: Readonly<Record<string, string>>): void {
  if (typeof headers !== "object" || headers === null || Array.isArray(headers)) {
    throw new RangeError(`gateway profile '${profileName}' extraHeaders must be a mapping of header name to value`);
  }
  try {
    applyExtraHeaders({}, headers);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "the header set is malformed";
    throw new RangeError(`gateway profile '${profileName}' extraHeaders are invalid: ${detail}`);
  }
}

function isSafeBaseUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  // Userinfo in a URL is a credential smuggled through the endpoint field.
  if (url.username !== "" || url.password !== "") return false;
  return true;
}

/** Structural validation of one call input: grammars and bounded integers.
 * Returns "" when the input is well-formed, otherwise a fixed reason. */
function validateCallInput(input: GatewayCallInput): string {
  if (typeof input !== "object" || input === null) return "gateway call input must be a mapping";
  if (typeof input.token !== "string" || input.token === "" || input.token.length > 512) {
    return "gateway call token is absent or overlong";
  }
  if (typeof input.runId !== "string" || !RUN_ID_RE.test(input.runId)) {
    return "gateway call run id is malformed";
  }
  if (typeof input.modelProfile !== "string" || !isValidProfileName(input.modelProfile) || input.modelProfile === "") {
    return "gateway call model profile is malformed";
  }
  if (input.role !== "primary" && input.role !== "specialist" && input.role !== "tool" && input.role !== "evidence" && input.role !== "judge") {
    return "gateway call role must be a UsageRole";
  }
  if (typeof input.usageId !== "string" || input.usageId.length === 0 || input.usageId.length > 256 || input.usageId !== input.usageId.trim()) {
    return "gateway call usage id is malformed";
  }
  if (typeof input.reservationId !== "string" || input.reservationId.length === 0 || input.reservationId.length > 128 || input.reservationId !== input.reservationId.trim()) {
    return "gateway call reservation id is malformed";
  }
  if (input.platform !== "github" && input.platform !== "forgejo" && input.platform !== "gitlab") {
    // #740/#1677: the platform is the run's FORGE scope, forwarded to the
    // credential broker's resolution request — GitLab is a scope of its own.
    return "gateway call platform must be 'github', 'forgejo', or 'gitlab'";
  }
  if (typeof input.installationId !== "string" || input.installationId.length > 128) {
    return "gateway call installation id is malformed";
  }
  if (typeof input.repoFullName !== "string" || input.repoFullName === "" || input.repoFullName.length > 256) {
    return "gateway call repository is malformed";
  }
  if (typeof input.payload !== "object" || input.payload === null || typeof input.payload.body !== "object" || input.payload.body === null) {
    return "gateway call payload is malformed";
  }
  return "";
}

/** Build the normalized usage record for a successful call: tokens from the
 * provider-reported usage, one logical request, cost from the profile's
 * configured pricing (`configured-estimate`) or — when no pricing is
 * configured, the common local/self-hosted case — zero cost with `unknown`
 * provenance (the #736 never-fabricate rule, via `usageWithoutCost`).
 * Returns null when the caller-supplied usage id makes the record fail
 * `validateUsage` (fail closed: never accept an unvalidatable record as
 * durable-shaped). */
function buildUsageRecord(
  input: GatewayCallInput,
  response: NormalizedModelResponse,
  pricing: { inputMicrosPerMillion: number; outputMicrosPerMillion: number } | undefined,
  recordedAtMs: number,
): UsageRecord | null {
  const inputTokens = response.usage?.promptTokens ?? 0;
  const outputTokens = response.usage?.completionTokens ?? 0;
  const cacheReadTokens = response.usage?.cacheReadTokens ?? 0;
  const cacheWriteTokens = response.usage?.cacheWriteTokens ?? 0;
  let costMicros = 0;
  let costProvenance: UsageCostProvenance = "unknown";
  if (pricing !== undefined) {
    costMicros = Math.round(
      (inputTokens * pricing.inputMicrosPerMillion + outputTokens * pricing.outputMicrosPerMillion) / 1_000_000,
    );
    costProvenance = "configured-estimate";
  }
  const candidate: UsageRecord = costProvenance === "unknown"
    ? usageWithoutCost({
        usageId: input.usageId,
        runId: input.runId,
        route: input.modelProfile,
        role: input.role,
        requestCount: 1,
        inputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        outputTokens,
        recordedAtMs,
      })
    : Object.freeze({
        usageId: input.usageId,
        runId: input.runId,
        route: input.modelProfile,
        role: input.role,
        requestCount: 1,
        inputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        outputTokens,
        costMicros,
        costProvenance,
        recordedAtMs,
      });
  return validateUsage(candidate);
}
