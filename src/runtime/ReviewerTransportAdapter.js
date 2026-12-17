"use strict";

/**
 * ReviewerTransportAdapter v1.7.
 *
 * Bridges ReviewerAutomation.dispatchReview (v1.6 adapter contract)
 * to ReviewerTransport (v1.7). Returns only the structured
 * review_result; ReviewerAutomation independently revalidates it.
 * Transport failures throw with the machine-readable classification
 * attached so dispatch fails closed as REVIEW_PROVIDER_FAILED.
 * No authority is granted to provider output.
 */

const { ReviewerAdapter } = require("./ReviewerAdapter");
const { ReviewerTransport, CLASSIFICATION } = require("./ReviewerTransport");

class ReviewerTransportAdapter extends ReviewerAdapter {
  /**
   * @param {{
   *   store: object,
   *   transport: { invoke: Function },
   *   clock?: () => Date,
   *   timeoutMs?: number,
   *   evidenceSink?: object,
   * }} options
   */
  constructor(options = {}) {
    super();
    this.store = options.store;
    this.reviewerTransport = new ReviewerTransport({
      store: options.store,
      transport: options.transport,
      clock: options.clock,
      timeoutMs: options.timeoutMs,
      evidenceSink: options.evidenceSink,
      // No reviewerAutomation here: dispatchReview owns ingestion.
    });
    this.calls = [];
  }

  async review(reviewRequest) {
    this.calls.push(reviewRequest);
    let handoff =
      reviewRequest && reviewRequest.review_id && this.store
        ? await this.store.getReviewHandoff(reviewRequest.review_id)
        : null;
    if (!handoff) {
      handoff = {
        schema_version: reviewRequest.schema_version,
        document_kind: "review_handoff",
        review_id: reviewRequest.review_id,
        mission_id: reviewRequest.mission_id,
        task_id: reviewRequest.task_id,
        execution_id: reviewRequest.execution_id,
        contract_id: reviewRequest.contract_id,
        contract_hash: reviewRequest.contract_hash,
        implementation_head_sha: reviewRequest.implementation_head_sha,
        executor_identity: reviewRequest.executor_identity || "unknown-executor",
        requested_reviewer_identity: reviewRequest.requested_reviewer_identity,
        reviewer_class: reviewRequest.reviewer_class,
        review_scope: reviewRequest.review_scope,
        required_checks: reviewRequest.required_checks,
        authority_claim: "none",
      };
    }
    const out = await this.reviewerTransport.invoke(handoff);
    if (out.classification !== CLASSIFICATION.TRANSPORT_RESULT_RETURNED || !out.review_result) {
      const err = new Error(
        `reviewer transport failed: ${out.classification}: ${(out.reasons || []).join("; ")}`,
      );
      err.transportClassification = out.classification;
      err.transportReasons = (out.reasons || []).slice();
      throw err;
    }
    return JSON.parse(JSON.stringify(out.review_result));
  }
}

module.exports = {
  ReviewerTransportAdapter,
};
