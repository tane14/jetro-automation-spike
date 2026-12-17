"use strict";

/**
 * Reviewer Transport v1.7.
 *
 * Provider-neutral transport around the v1.6 ReviewerAdapter contract.
 * Materializes an immutable transport request from a canonical
 * review_handoff, invokes an injected transport (fake/local process in
 * this slice), and independently validates the structured response
 * before delegating verdict handling to ReviewerAutomation v1.6.
 *
 * Transport output is untrusted DATA. Exit code 0 alone is never PASS.
 * No merge, GitHub approval, Task completion, policy, or evidence
 * authority. No real Claude/GPT provider in this slice.
 * FAIL_CLOSED=YES. EVIDENCE_AUTHORITY=NO. LAB_ONLY=YES.
 */

const { createHash } = require("node:crypto");
const { assertStore } = require("./MissionTaskStore");
const { MemoryEvidenceSink } = require("./GovernedExecutionRuntime");

const SCHEMA_VERSION = "1.7-reviewer-transport";
const REQUEST_KIND = "review_transport_request";
const ATTEMPT_KIND = "review_transport_attempt";
const RESPONSE_KIND = "review_transport_response";
const EVIDENCE_KIND = "reviewer_transport_evidence_data";
const GIT_SHA = /^[a-f0-9]{40}$/;
const ALLOWED_VERDICTS = new Set(["PASS", "PASS_WITH_QUALIFICATIONS", "REQUEST_CHANGES", "BLOCKED"]);

const CLASSIFICATION = Object.freeze({
  TRANSPORT_NOT_PREPARED: "TRANSPORT_NOT_PREPARED",
  TRANSPORT_PREPARED: "TRANSPORT_PREPARED",
  TRANSPORT_INVOKED: "TRANSPORT_INVOKED",
  TRANSPORT_RESULT_RETURNED: "TRANSPORT_RESULT_RETURNED",
  TRANSPORT_PROVIDER_FAILED: "TRANSPORT_PROVIDER_FAILED",
  TRANSPORT_TIMEOUT: "TRANSPORT_TIMEOUT",
  TRANSPORT_RESULT_INVALID: "TRANSPORT_RESULT_INVALID",
  TRANSPORT_RESULT_STALE_HEAD: "TRANSPORT_RESULT_STALE_HEAD",
  TRANSPORT_IDENTITY_CONFLICT: "TRANSPORT_IDENTITY_CONFLICT",
  TRANSPORT_CORRUPT_BINDING: "TRANSPORT_CORRUPT_BINDING",
  AMBIGUOUS_REVIEW_PROVIDER_INVOCATION: "AMBIGUOUS_REVIEW_PROVIDER_INVOCATION",
  TRANSPORT_BLOCKED: "TRANSPORT_BLOCKED",
});

const SECRET_KEY = /(secret|password|passwd|credential|private[_-]?key|api[_-]?key|access[_-]?token|auth[_-]?token)/i;
const SECRET_VALUE_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/i,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
];

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function isoNow(clock) {
  return clock().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function identityKey(value) {
  return typeof value === "string" && value ? value.toLowerCase() : null;
}

function transportRequestIdFor(reviewId, reviewerIdentity, provider) {
  const digest = createHash("sha256")
    .update(`${reviewId}|${identityKey(reviewerIdentity) || ""}|${provider || ""}`, "utf8")
    .digest("hex");
  return `RT-${digest.slice(0, 32)}`;
}

/**
 * Returns machine-readable reasons only; never echoes the secret value.
 */
function detectSecretMaterial(value, path = "$", reasons = []) {
  if (value === null || value === undefined) {
    return reasons;
  }
  if (typeof value === "string") {
    for (const pattern of SECRET_VALUE_PATTERNS) {
      if (pattern.test(value)) {
        reasons.push(`secret-like value detected at ${path}`);
        return reasons;
      }
    }
    return reasons;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => detectSecretMaterial(item, `${path}[${index}]`, reasons));
    return reasons;
  }
  if (typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (SECRET_KEY.test(key) && item !== null && item !== undefined && item !== "") {
        reasons.push(`secret-like field detected at ${path}.${key}`);
      } else {
        detectSecretMaterial(item, `${path}.${key}`, reasons);
      }
    }
  }
  return reasons;
}

function authorityReasons(doc, label) {
  if (!doc || typeof doc !== "object") {
    return [`${label} missing`];
  }
  const reasons = [];
  if (Object.prototype.hasOwnProperty.call(doc, "authority_claim") && doc.authority_claim !== "none") {
    reasons.push(`${label} authority_claim is not none`);
  }
  for (const key of [
    "merge_authorized",
    "merge_authority",
    "github_approval",
    "github_approved",
    "task_completion_authorized",
    "completion_authorized",
    "evidenceAuthority",
    "lifecycleAuthority",
  ]) {
    if (doc[key] === true) {
      reasons.push(`${label} attempts to claim forbidden authority via ${key}`);
    }
  }
  return reasons;
}

function buildTransportRequest(handoff, options = {}) {
  const provider = options.provider || handoff.reviewer_class || handoff.provider || "fake_reviewer";
  const reviewerIdentity = handoff.requested_reviewer_identity || handoff.reviewer_identity;
  return {
    schema_version: SCHEMA_VERSION,
    document_kind: REQUEST_KIND,
    transport_request_id: transportRequestIdFor(handoff.review_id, reviewerIdentity, provider),
    review_id: handoff.review_id,
    mission_id: handoff.mission_id,
    task_id: handoff.task_id,
    execution_id: handoff.execution_id,
    contract_id: handoff.contract_id,
    contract_hash: handoff.contract_hash,
    implementation_head_sha: handoff.implementation_head_sha,
    // v1.8 additive: real providers need the diff base. Optional at the
    // transport layer (fake/local v1.7 flows keep working without it);
    // a real adapter fails closed when it is missing or invalid.
    base_head_sha:
      typeof options.base_head_sha === "string"
        ? options.base_head_sha
        : typeof handoff.base_head_sha === "string"
          ? handoff.base_head_sha
          : null,
    repository_id:
      typeof options.repository_id === "string"
        ? options.repository_id
        : typeof handoff.repository_id === "string"
          ? handoff.repository_id
          : null,
    executor_identity: handoff.executor_identity,
    requested_reviewer_identity: reviewerIdentity,
    reviewer_class: provider,
    provider,
    review_scope: handoff.review_scope || "implementation_head_technical_review",
    required_checks: Array.isArray(handoff.required_checks) ? handoff.required_checks.slice() : [],
    input_artifact_refs: Array.isArray(options.input_artifact_refs)
      ? options.input_artifact_refs.slice()
      : Array.isArray(handoff.input_artifact_refs)
        ? handoff.input_artifact_refs.slice()
        : [],
    created_at: options.created_at || handoff.created_at || null,
    authority_claim: "none",
  };
}

function validateHandoff(handoff) {
  if (!handoff || typeof handoff !== "object" || Array.isArray(handoff)) {
    return { classification: CLASSIFICATION.TRANSPORT_NOT_PREPARED, reasons: ["canonical review_handoff missing"] };
  }
  if (handoff.document_kind !== "review_handoff") {
    return { classification: CLASSIFICATION.TRANSPORT_BLOCKED, reasons: ["review_handoff document_kind is invalid"] };
  }
  const authority = authorityReasons(handoff, "review_handoff");
  if (authority.length) {
    return { classification: CLASSIFICATION.TRANSPORT_BLOCKED, reasons: authority };
  }
  const secrets = detectSecretMaterial(handoff);
  if (secrets.length) {
    return { classification: CLASSIFICATION.TRANSPORT_BLOCKED, reasons: secrets };
  }
  for (const field of ["review_id", "mission_id", "task_id", "execution_id", "contract_id", "contract_hash"]) {
    if (typeof handoff[field] !== "string" || !handoff[field]) {
      return { classification: CLASSIFICATION.TRANSPORT_CORRUPT_BINDING, reasons: [`review_handoff ${field} missing`] };
    }
  }
  if (typeof handoff.implementation_head_sha !== "string" || !GIT_SHA.test(handoff.implementation_head_sha)) {
    return {
      classification: CLASSIFICATION.TRANSPORT_BLOCKED,
      reasons: ["implementation_head_sha is missing or not an exact git SHA"],
    };
  }
  if (
    handoff.base_head_sha !== undefined &&
    handoff.base_head_sha !== null &&
    (typeof handoff.base_head_sha !== "string" || !GIT_SHA.test(handoff.base_head_sha))
  ) {
    return {
      classification: CLASSIFICATION.TRANSPORT_BLOCKED,
      reasons: ["base_head_sha is present but is not an exact git SHA"],
    };
  }
  if (
    handoff.repository_id !== undefined &&
    handoff.repository_id !== null &&
    (typeof handoff.repository_id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(handoff.repository_id))
  ) {
    return {
      classification: CLASSIFICATION.TRANSPORT_BLOCKED,
      reasons: ["repository_id is present but is not a plain operator label"],
    };
  }
  const reviewer = handoff.requested_reviewer_identity || handoff.reviewer_identity;
  if (typeof reviewer !== "string" || !reviewer) {
    return { classification: CLASSIFICATION.TRANSPORT_IDENTITY_CONFLICT, reasons: ["requested reviewer identity missing"] };
  }
  if (identityKey(reviewer) === identityKey(handoff.executor_identity)) {
    return {
      classification: CLASSIFICATION.TRANSPORT_IDENTITY_CONFLICT,
      reasons: ["requested reviewer identity equals executor identity"],
    };
  }
  return { classification: null, reasons: [] };
}

/**
 * Independent transport-response validation. A valid response here is
 * still only transport DATA; ReviewerAutomation revalidates the
 * embedded review_result before any verdict is accepted.
 */
function validateTransportResponse(request, response) {
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    return { classification: CLASSIFICATION.TRANSPORT_RESULT_INVALID, reasons: ["transport response missing or malformed"] };
  }
  const authority = authorityReasons(response, "transport response");
  if (authority.length) {
    return { classification: CLASSIFICATION.TRANSPORT_BLOCKED, reasons: authority };
  }
  const secrets = detectSecretMaterial(response);
  if (secrets.length) {
    return { classification: CLASSIFICATION.TRANSPORT_BLOCKED, reasons: secrets };
  }
  if (response.document_kind !== RESPONSE_KIND) {
    return { classification: CLASSIFICATION.TRANSPORT_RESULT_INVALID, reasons: ["transport response document_kind is invalid"] };
  }
  if (response.transport_request_id !== request.transport_request_id) {
    return { classification: CLASSIFICATION.TRANSPORT_CORRUPT_BINDING, reasons: ["transport_request_id mismatch"] };
  }
  if (response.review_id !== request.review_id) {
    return { classification: CLASSIFICATION.TRANSPORT_CORRUPT_BINDING, reasons: ["review_id mismatch"] };
  }
  if (typeof response.reviewed_head_sha !== "string" || !GIT_SHA.test(response.reviewed_head_sha)) {
    return { classification: CLASSIFICATION.TRANSPORT_RESULT_INVALID, reasons: ["reviewed_head_sha missing or invalid"] };
  }
  if (response.reviewed_head_sha !== request.implementation_head_sha) {
    return {
      classification: CLASSIFICATION.TRANSPORT_RESULT_STALE_HEAD,
      reasons: ["reviewed_head_sha does not equal implementation_head_sha"],
    };
  }
  const reviewer = response.reviewer_identity;
  if (typeof reviewer !== "string" || !reviewer) {
    return {
      classification: CLASSIFICATION.TRANSPORT_IDENTITY_CONFLICT,
      reasons: ["reviewer_identity missing; provider label is not identity proof"],
    };
  }
  if (identityKey(reviewer) === identityKey(request.executor_identity)) {
    return { classification: CLASSIFICATION.TRANSPORT_IDENTITY_CONFLICT, reasons: ["reviewer identity equals executor identity"] };
  }
  if (identityKey(reviewer) !== identityKey(request.requested_reviewer_identity)) {
    return { classification: CLASSIFICATION.TRANSPORT_IDENTITY_CONFLICT, reasons: ["reviewer_identity mismatch"] };
  }
  if (request.base_head_sha && response.base_head_sha && response.base_head_sha !== request.base_head_sha) {
    return { classification: CLASSIFICATION.TRANSPORT_CORRUPT_BINDING, reasons: ["base_head_sha mismatch"] };
  }
  if (request.repository_id && response.repository_id && response.repository_id !== request.repository_id) {
    return { classification: CLASSIFICATION.TRANSPORT_CORRUPT_BINDING, reasons: ["repository_id mismatch"] };
  }
  const provider = response.provider || response.reviewer_class;
  if (provider && provider !== request.provider) {
    return { classification: CLASSIFICATION.TRANSPORT_CORRUPT_BINDING, reasons: ["provider/reviewer_class mismatch"] };
  }
  if (response.process_completed !== true) {
    return { classification: CLASSIFICATION.TRANSPORT_PROVIDER_FAILED, reasons: ["provider process did not complete"] };
  }
  if (response.process_exit_code !== 0) {
    return { classification: CLASSIFICATION.TRANSPORT_PROVIDER_FAILED, reasons: ["provider process exit code is not zero"] };
  }
  const result = response.review_result;
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return { classification: CLASSIFICATION.TRANSPORT_RESULT_INVALID, reasons: ["structured review_result missing"] };
  }
  const resultAuthority = authorityReasons(result, "review_result");
  if (resultAuthority.length) {
    return { classification: CLASSIFICATION.TRANSPORT_BLOCKED, reasons: resultAuthority };
  }
  if (result.document_kind !== "review_result") {
    return { classification: CLASSIFICATION.TRANSPORT_RESULT_INVALID, reasons: ["review_result document_kind is invalid"] };
  }
  if (!ALLOWED_VERDICTS.has(result.verdict)) {
    return { classification: CLASSIFICATION.TRANSPORT_RESULT_INVALID, reasons: [`unknown verdict: ${String(result.verdict)}`] };
  }
  if (result.review_id !== request.review_id) {
    return { classification: CLASSIFICATION.TRANSPORT_CORRUPT_BINDING, reasons: ["review_result review_id mismatch"] };
  }
  if (result.reviewed_head_sha !== request.implementation_head_sha) {
    return {
      classification: CLASSIFICATION.TRANSPORT_RESULT_STALE_HEAD,
      reasons: ["review_result reviewed_head_sha does not equal implementation_head_sha"],
    };
  }
  if (identityKey(result.reviewer_identity) !== identityKey(request.requested_reviewer_identity)) {
    return { classification: CLASSIFICATION.TRANSPORT_IDENTITY_CONFLICT, reasons: ["review_result reviewer_identity mismatch"] };
  }
  for (const field of ["mission_id", "task_id", "execution_id", "contract_id", "contract_hash"]) {
    if (result[field] !== request[field]) {
      return { classification: CLASSIFICATION.TRANSPORT_CORRUPT_BINDING, reasons: [`review_result ${field} mismatch`] };
    }
  }
  return { classification: CLASSIFICATION.TRANSPORT_RESULT_RETURNED, reasons: ["structured transport response independently validated"] };
}

class ReviewerTransport {
  /**
   * @param {{
   *   store: object,
   *   transport?: { invoke: Function },
   *   reviewerAutomation?: { ingestReviewResult: Function },
   *   evidenceSink?: { putEvidence: Function, listEvidence?: Function },
   *   clock?: () => Date,
   *   timeoutMs?: number,
   * }} options
   */
  constructor(options = {}) {
    this.store = assertStore(options.store);
    this.transport =
      options.transport && typeof options.transport.invoke === "function" ? options.transport : null;
    this.reviewerAutomation =
      options.reviewerAutomation && typeof options.reviewerAutomation.ingestReviewResult === "function"
        ? options.reviewerAutomation
        : null;
    this.evidenceSink =
      options.evidenceSink && typeof options.evidenceSink.putEvidence === "function"
        ? options.evidenceSink
        : new MemoryEvidenceSink();
    this.clock = typeof options.clock === "function" ? options.clock : () => new Date();
    this.timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 30000;
  }

  #storeReady() {
    return [
      "putReviewTransportRequest",
      "getReviewTransportRequest",
      "putReviewTransportAttempt",
      "getReviewTransportAttempt",
      "putReviewTransportResponse",
      "getReviewTransportResponse",
    ].every((name) => typeof this.store[name] === "function");
  }

  #evidence(request, attempt, classification, reasons, outcome) {
    return {
      schema_version: SCHEMA_VERSION,
      record_kind: EVIDENCE_KIND,
      transport_request_id: request ? request.transport_request_id : null,
      review_id: request ? request.review_id : null,
      implementation_head_sha: request ? request.implementation_head_sha : null,
      provider: request ? request.provider : null,
      reviewer_identity: request ? request.requested_reviewer_identity : null,
      invocation_state: attempt ? attempt.invocation_state : null,
      classification,
      reasons: (reasons || []).slice(),
      process_exit_code: attempt && attempt.process_exit_code !== undefined ? attempt.process_exit_code : null,
      timed_out: Boolean(attempt && attempt.timed_out),
      stdout_bytes: attempt && Number.isInteger(attempt.stdout_bytes) ? attempt.stdout_bytes : 0,
      stderr_bytes: attempt && Number.isInteger(attempt.stderr_bytes) ? attempt.stderr_bytes : 0,
      result_ref: attempt && attempt.result_ref ? attempt.result_ref : null,
      validated_verdict:
        outcome && outcome.review && outcome.review.validated_verdict ? outcome.review.validated_verdict : null,
      authority_claim: "none",
      evidenceAuthority: false,
      taskCompletionAuthorized: false,
      githubApprovalAuthority: false,
      mergeAuthorized: false,
    };
  }

  async #finish(request, attempt, classification, reasons, extra = {}) {
    const review = extra.review || null;
    let outcome = "BLOCKED";
    if (
      classification === CLASSIFICATION.TRANSPORT_PREPARED ||
      classification === CLASSIFICATION.TRANSPORT_RESULT_RETURNED
    ) {
      outcome = review ? review.outcome : "PASS";
      if (review && review.validated_verdict === "REQUEST_CHANGES") {
        outcome = "BLOCKED";
      }
    }
    const payload = {
      schema_version: SCHEMA_VERSION,
      record_kind: "reviewer_transport_result",
      classification,
      outcome,
      reasons: (reasons || []).slice(),
      transport_request: request ? clone(request) : null,
      transport_attempt: attempt ? clone(attempt) : null,
      transport_response: extra.response ? clone(extra.response) : null,
      review_result:
        extra.response && extra.response.review_result ? clone(extra.response.review_result) : null,
      review,
      provider_invoked: extra.provider_invoked === true,
      idempotent_replay: extra.idempotent_replay === true,
      authority_claim: "none",
      evidenceAuthority: false,
      taskCompletionAuthorized: false,
      githubApprovalAuthority: false,
      mergeAuthorized: false,
    };
    payload.evidence = this.#evidence(request, attempt, classification, reasons, payload);
    const records =
      typeof this.evidenceSink.listEvidence === "function" ? await this.evidenceSink.listEvidence() : [];
    const exists = records.some(
      (item) =>
        item &&
        item.record_kind === EVIDENCE_KIND &&
        item.transport_request_id === payload.evidence.transport_request_id &&
        item.classification === classification &&
        item.invocation_state === payload.evidence.invocation_state &&
        item.validated_verdict === payload.evidence.validated_verdict,
    );
    if (!exists && payload.evidence.transport_request_id) {
      await this.evidenceSink.putEvidence(payload.evidence);
    }
    return payload;
  }

  async prepare(handoff, options = {}) {
    if (!this.#storeReady()) {
      return this.#finish(null, null, CLASSIFICATION.TRANSPORT_BLOCKED, [
        "review transport persistence is required",
      ]);
    }
    const invalid = validateHandoff(handoff);
    if (invalid.classification) {
      return this.#finish(null, null, invalid.classification, invalid.reasons);
    }
    const request = buildTransportRequest(handoff, {
      ...options,
      created_at: options.created_at || isoNow(this.clock),
    });
    const secretReasons = detectSecretMaterial(request);
    if (secretReasons.length) {
      return this.#finish(null, null, CLASSIFICATION.TRANSPORT_BLOCKED, secretReasons);
    }
    const id = request.transport_request_id;
    const existingRequest = await this.store.getReviewTransportRequest(id);
    const existingAttempt = await this.store.getReviewTransportAttempt(id);
    if (existingRequest && existingAttempt) {
      const sameBinding =
        existingRequest.review_id === request.review_id &&
        existingRequest.implementation_head_sha === request.implementation_head_sha &&
        identityKey(existingRequest.requested_reviewer_identity) ===
          identityKey(request.requested_reviewer_identity) &&
        existingRequest.provider === request.provider &&
        existingRequest.contract_hash === request.contract_hash;
      if (!sameBinding) {
        return this.#finish(existingRequest, existingAttempt, CLASSIFICATION.TRANSPORT_CORRUPT_BINDING, [
          "persisted transport request binding differs from canonical review_handoff",
        ]);
      }
      if (existingAttempt.invocation_state === "INVOKED") {
        return this.#finish(
          existingRequest,
          existingAttempt,
          CLASSIFICATION.AMBIGUOUS_REVIEW_PROVIDER_INVOCATION,
          ["prior provider invocation outcome is unknown; automatic replay is forbidden"],
        );
      }
      if (existingAttempt.invocation_state === "RETURNED") {
        const response = await this.store.getReviewTransportResponse(id);
        return this.#finish(existingRequest, existingAttempt, CLASSIFICATION.TRANSPORT_RESULT_RETURNED, [
          "transport result already returned; invocation not replayed",
        ], { response, idempotent_replay: true });
      }
      if (existingAttempt.invocation_state === "FAILED" || existingAttempt.invocation_state === "TIMED_OUT") {
        return this.#finish(
          existingRequest,
          existingAttempt,
          existingAttempt.classification ||
            (existingAttempt.invocation_state === "TIMED_OUT"
              ? CLASSIFICATION.TRANSPORT_TIMEOUT
              : CLASSIFICATION.TRANSPORT_PROVIDER_FAILED),
          ["prior provider invocation already reached a terminal state; automatic replay is forbidden"],
        );
      }
      return this.#finish(existingRequest, existingAttempt, CLASSIFICATION.TRANSPORT_PREPARED, [
        "transport request already prepared",
      ], { idempotent_replay: true });
    }
    await this.store.putReviewTransportRequest(id, request);
    const attempt = {
      schema_version: SCHEMA_VERSION,
      document_kind: ATTEMPT_KIND,
      transport_request_id: id,
      review_id: request.review_id,
      implementation_head_sha: request.implementation_head_sha,
      reviewer_identity: request.requested_reviewer_identity,
      provider: request.provider,
      provider_invocation_id: id,
      invocation_state: "PREPARED",
      classification: CLASSIFICATION.TRANSPORT_PREPARED,
      reasons: ["transport request prepared; provider not invoked"],
      started_at: null,
      finished_at: null,
      process_exit_code: null,
      timed_out: false,
      stdout_bytes: 0,
      stderr_bytes: 0,
      result_ref: null,
      authority_claim: "none",
    };
    await this.store.putReviewTransportAttempt(id, attempt);
    return this.#finish(request, attempt, CLASSIFICATION.TRANSPORT_PREPARED, attempt.reasons);
  }

  async #ingestValidated(request, response) {
    if (!this.reviewerAutomation) {
      return null;
    }
    return this.reviewerAutomation.ingestReviewResult({
      execution_id: request.execution_id,
      implementation_head_sha: request.implementation_head_sha,
      result: clone(response.review_result),
      provider_executed: true,
    });
  }

  async ingestTransportResponse(handoff, response) {
    const prepared = await this.prepare(handoff);
    const request = prepared.transport_request;
    if (!request) {
      return prepared;
    }
    if (prepared.classification === CLASSIFICATION.AMBIGUOUS_REVIEW_PROVIDER_INVOCATION) {
      return prepared;
    }
    const validated = validateTransportResponse(request, response);
    if (validated.classification !== CLASSIFICATION.TRANSPORT_RESULT_RETURNED) {
      const attempt = await this.store.getReviewTransportAttempt(request.transport_request_id);
      return this.#finish(request, attempt, validated.classification, validated.reasons, {
        response: detectSecretMaterial(response).length ? null : response,
      });
    }
    const existingResponse = await this.store.getReviewTransportResponse(request.transport_request_id);
    const idempotent = Boolean(
      existingResponse && JSON.stringify(existingResponse) === JSON.stringify(response),
    );
    if (!existingResponse) {
      await this.store.putReviewTransportResponse(request.transport_request_id, clone(response));
    }
    let attempt = await this.store.getReviewTransportAttempt(request.transport_request_id);
    if (!attempt || attempt.invocation_state !== "RETURNED") {
      attempt = {
        ...(attempt || {}),
        schema_version: SCHEMA_VERSION,
        document_kind: ATTEMPT_KIND,
        transport_request_id: request.transport_request_id,
        review_id: request.review_id,
        implementation_head_sha: request.implementation_head_sha,
        reviewer_identity: request.requested_reviewer_identity,
        provider: request.provider,
        provider_invocation_id: request.transport_request_id,
        invocation_state: "RETURNED",
        classification: CLASSIFICATION.TRANSPORT_RESULT_RETURNED,
        reasons: validated.reasons,
        finished_at: isoNow(this.clock),
        process_exit_code: response.process_exit_code,
        timed_out: false,
        stdout_bytes: attempt && attempt.stdout_bytes ? attempt.stdout_bytes : 0,
        stderr_bytes: attempt && attempt.stderr_bytes ? attempt.stderr_bytes : 0,
        result_ref: request.transport_request_id,
        authority_claim: "none",
      };
      await this.store.putReviewTransportAttempt(request.transport_request_id, attempt);
    }
    const review = await this.#ingestValidated(request, response);
    return this.#finish(request, attempt, CLASSIFICATION.TRANSPORT_RESULT_RETURNED, validated.reasons, {
      response,
      review,
      idempotent_replay: idempotent,
    });
  }

  async invoke(handoff, options = {}) {
    const prepared = await this.prepare(handoff, options);
    if (prepared.classification !== CLASSIFICATION.TRANSPORT_PREPARED) {
      if (
        prepared.classification === CLASSIFICATION.TRANSPORT_RESULT_RETURNED &&
        prepared.transport_response &&
        this.reviewerAutomation
      ) {
        const review = await this.#ingestValidated(prepared.transport_request, prepared.transport_response);
        return this.#finish(
          prepared.transport_request,
          prepared.transport_attempt,
          CLASSIFICATION.TRANSPORT_RESULT_RETURNED,
          prepared.reasons,
          { response: prepared.transport_response, review, idempotent_replay: true },
        );
      }
      return prepared;
    }
    if (!this.transport) {
      return this.#finish(
        prepared.transport_request,
        prepared.transport_attempt,
        CLASSIFICATION.TRANSPORT_BLOCKED,
        ["reviewer transport is not configured; provider was not invoked"],
      );
    }
    const request = prepared.transport_request;
    const id = request.transport_request_id;
    const invokedAttempt = {
      ...prepared.transport_attempt,
      invocation_state: "INVOKED",
      classification: CLASSIFICATION.TRANSPORT_INVOKED,
      reasons: ["provider invocation started; outcome not yet known"],
      started_at: isoNow(this.clock),
      finished_at: null,
    };
    // Persist INVOKED before the external call: a crash after this
    // point is ambiguous and must never auto-replay a paid provider.
    await this.store.putReviewTransportAttempt(id, invokedAttempt);

    let outcome;
    try {
      outcome = await this.transport.invoke({
        request: clone(request),
        timeoutMs: Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : this.timeoutMs,
      });
    } catch (err) {
      const attempt = {
        ...invokedAttempt,
        invocation_state: "FAILED",
        classification: CLASSIFICATION.TRANSPORT_PROVIDER_FAILED,
        reasons: [`provider transport threw: ${err instanceof Error ? err.message : "unknown transport error"}`],
        finished_at: isoNow(this.clock),
      };
      await this.store.putReviewTransportAttempt(id, attempt);
      return this.#finish(request, attempt, attempt.classification, attempt.reasons, {
        provider_invoked: true,
      });
    }

    const stdoutBytes = outcome && Number.isInteger(outcome.stdoutBytes) ? outcome.stdoutBytes : 0;
    const stderrBytes = outcome && Number.isInteger(outcome.stderrBytes) ? outcome.stderrBytes : 0;
    const exitCode = outcome && Number.isInteger(outcome.exitCode) ? outcome.exitCode : null;
    const baseAttempt = {
      ...invokedAttempt,
      finished_at: isoNow(this.clock),
      process_exit_code: exitCode,
      timed_out: Boolean(outcome && outcome.timedOut),
      stdout_bytes: stdoutBytes,
      stderr_bytes: stderrBytes,
    };

    const failWith = async (classification, reasons, state = "FAILED", response = null) => {
      const attempt = { ...baseAttempt, invocation_state: state, classification, reasons };
      await this.store.putReviewTransportAttempt(id, attempt);
      return this.#finish(request, attempt, classification, reasons, {
        response,
        provider_invoked: true,
      });
    };

    if (!outcome || typeof outcome !== "object") {
      return failWith(CLASSIFICATION.TRANSPORT_RESULT_INVALID, ["transport outcome missing or malformed"]);
    }
    if (outcome.timedOut) {
      return failWith(CLASSIFICATION.TRANSPORT_TIMEOUT, ["provider transport timed out"], "TIMED_OUT");
    }
    if (outcome.outputLimitExceeded) {
      return failWith(CLASSIFICATION.TRANSPORT_RESULT_INVALID, ["provider output exceeded bounded capture limit"]);
    }
    if (outcome.multipleOutputs) {
      return failWith(CLASSIFICATION.TRANSPORT_RESULT_INVALID, ["multiple conflicting provider outputs"]);
    }
    if (exitCode !== 0) {
      return failWith(CLASSIFICATION.TRANSPORT_PROVIDER_FAILED, [
        "provider process exit code is not zero; exit status alone never implies PASS",
      ]);
    }
    if (outcome.parseError) {
      return failWith(CLASSIFICATION.TRANSPORT_RESULT_INVALID, [
        `structured provider output is malformed: ${String(outcome.parseError)}`,
      ]);
    }
    if (!outcome.response) {
      return failWith(CLASSIFICATION.TRANSPORT_RESULT_INVALID, ["structured provider output missing"]);
    }

    const response = outcome.response;
    const validated = validateTransportResponse(request, response);
    if (validated.classification !== CLASSIFICATION.TRANSPORT_RESULT_RETURNED) {
      const safeResponse = detectSecretMaterial(response).length ? null : response;
      return failWith(validated.classification, validated.reasons, "FAILED", safeResponse);
    }

    await this.store.putReviewTransportResponse(id, clone(response));
    const attempt = {
      ...baseAttempt,
      invocation_state: "RETURNED",
      classification: CLASSIFICATION.TRANSPORT_RESULT_RETURNED,
      reasons: validated.reasons,
      result_ref: id,
    };
    await this.store.putReviewTransportAttempt(id, attempt);
    const review = await this.#ingestValidated(request, response);
    return this.#finish(request, attempt, CLASSIFICATION.TRANSPORT_RESULT_RETURNED, validated.reasons, {
      response,
      review,
      provider_invoked: true,
    });
  }
}

module.exports = {
  ReviewerTransport,
  CLASSIFICATION,
  SCHEMA_VERSION,
  buildTransportRequest,
  validateTransportResponse,
  detectSecretMaterial,
  transportRequestIdFor,
};
