# Reviewer Transport v1.7 — implementation evidence

## Classification

- RISK_TIER=T1
- ENVIRONMENT=LAB_ONLY
- SECURITY_BOUNDARY=NO
- EVIDENCE_AUTHORITY=NO
- TASK_COMPLETION_AUTHORIZED=NO
- GITHUB_APPROVAL_AUTHORITY=NO
- MERGE_AUTHORIZED=NO
- FAIL_CLOSED=YES
- AUTHORITY_CLAIM=none
- REAL_CLAUDE_INTEGRATION=NO
- REAL_GPT_INTEGRATION=NO

This slice is **not** GitHub approval, merge authority, Task completion,
policy authority, or an append-only Evidence Ledger. Transport output is
untrusted DATA, independently validated before Reviewer Automation v1.6
handles any verdict. Process exit code 0 alone is never PASS.

## Scope

Implements `control-plane/REVIEWER_TRANSPORT_V17.md` on branch
`feat/reviewer-transport-v17` from canonical main
`8325a9a679444972a6cbe265525cf42ca7073e24`.

Provider-neutral first slice only: injected fake transport and a local
process/CLI transport proven against a fake provider executable.
No real Claude/GPT invocation, no API keys or secrets, no JETRO/IBE
production, VPS, database, or deployment changes. v1.6 reviewer
lifecycle, v1.5 recovery, v1.4.1 lifecycle, and approval-provenance
remain unchanged.

## Layering

`ReviewerAutomation -> ReviewerAdapter -> ReviewerTransport -> external reviewer process/provider`

- `src/runtime/ReviewerTransport.js` — canonical transport
  request/attempt/response records, deterministic
  `transport_request_id` (SHA-256 of review_id + reviewer identity +
  provider), exact-head/identity/correlation validation, secret-material
  detection, classifications, idempotency, replay prevention, evidence.
- `src/runtime/ProcessReviewerTransport.js` — explicit command + argv
  from configuration, `shell=false`, `{requestPath}`/`{resultPath}`
  substituted as single argv elements, explicit timeout, bounded
  stdout/stderr capture, allowlist-only child environment with
  secret-like keys always denied, one structured JSON result from the
  result file or stdout (conflicting dual output fails closed).
- `src/runtime/ReviewerTransportAdapter.js` — bridges
  `ReviewerAutomation.dispatchReview` to the transport; failures throw
  with the machine-readable transport classification attached.
- Additive store methods for transport request/attempt/response records
  (`MissionTaskStore`, `JsonFileMissionTaskStore`).

## Invocation identity and replay prevention

The attempt is persisted as `INVOKED` **before** the external call.
Terminal states are `RETURNED`, `FAILED`, and `TIMED_OUT`. Repeated
invocation is allowed only from `PREPARED`. A prior `INVOKED` attempt
with unknown outcome classifies as
`AMBIGUOUS_REVIEW_PROVIDER_INVOCATION` and is never auto-replayed.
Repeated ingestion of the same valid response is idempotent.

## Exact-head and identity binding

`review_id`, `execution_id`, `contract_id`, `contract_hash`,
implementation/reviewed head SHA, and canonical reviewer identity must
match across `review_handoff`, transport request, attempt, response,
and embedded `review_result`. A result for HEAD A cannot satisfy HEAD B.
Provider label is not reviewer identity; executor identity must differ
from reviewer identity.

## Evidence

Evidence records carry classification, machine-readable reasons,
invocation state, process exit code, timeout fact, stdout/stderr
**byte counts only**, result reference, and `authority_claim=none`.
No raw stdout/stderr dumps and no secret material are persisted in
request, attempt, response, or evidence artifacts.

## Tests

- targeted: `node --test src/runtime/reviewerTransport.v17.test.js`
  (27 pass, covering the 24-item design matrix; items 22–24 are the
  regression suites below)
- regression v1.6: `reviewerAutomation.v16.test.js` (22 pass)
- regression v1.5: `governedExecutionRecovery.v15.test.js` (16 pass)
- regression v1.4.1: `governedExecution.v14a.test.js` (29 pass)
- full suite `src/**/*.test.js`: 249 tests, 247 pass, 0 fail, 2 skipped
  (baseline before this slice: 222 tests, 220 pass, 0 fail, 2 skipped)

## Authority boundaries

- Task completion authority: none
- GitHub approval authority: none
- Merge authority: none
- Policy authority: none
- Evidence authority: none (DATA only)
- Reviewer authority: technical assessment only
- Human remains final approval authority

## Next gate

Independent review of this branch at its exact head, then explicit
human approval before any push/PR/merge. A real provider wrapper
(Claude/GPT CLI or API) is a later thin adapter slice, only in an
isolated lab environment, with credentials supplied outside canonical
artifacts.
