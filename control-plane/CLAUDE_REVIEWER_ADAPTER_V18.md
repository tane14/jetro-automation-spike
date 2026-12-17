# Claude Reviewer Adapter v1.8 — Design

Status: DESIGN ONLY. No implementation, no real provider call, no secret
provisioned. Laboratory only, on top of Reviewer Transport v1.7
(`fb75290` on `main`).

## Goal

First real reviewer provider behind the v1.7 transport: a thin adapter
process that receives a canonical `review_transport_request`, reviews the
exact implementation head, and writes a canonical
`review_transport_response`. Everything v1.7 already guarantees stays:
exact-head binding, reviewer/executor independence, fail-closed
validation, `INVOKED` persisted before the external call, ambiguous
invocation never replayed, no merge/completion/approval authority for
provider output, human remains final authority.

## Route decision: subscription CLI first (operator decision 2026-12-17)

Alexandre already pays for his AI plans and directed that this run on
those plans with no new metered cost. Two routes were evaluated:

1. **Claude Code CLI headless on his subscription (chosen).**
   `claude -p` signed in with his Claude plan (or a `claude setup-token`
   OAuth token) draws from the plan's usage limits, with no per-token
   billing. Anthropic documents `setup-token` exactly for scripts/CI
   where browser login is unavailable, and permits an end user driving
   the unmodified Claude Code binary with their own subscription for
   themselves. Limits that come with this route, accepted explicitly:
   - Plan usage limits (rolling and weekly) are shared with his normal
     Claude use; a review consumes the same pool.
   - "Ordinary, individual usage" is the terms boundary: his own
     projects, his own account. If this ever becomes a product or
     service for others, the route must switch to API keys.
   - The adapter runs where Claude Code is installed and signed in:
     Alexandre's PC or his VPS. It does not run inside Muse's VM.
   - Extracting the OAuth token to call the API directly, or spoofing
     the harness, is prohibited and is not done: only the official
     binary is invoked.
2. **Anthropic Messages API (deferred, not rejected).** One HTTPS
   request, structured output, metered per token under a Console key
   with a spend limit. Cleaner governance surface, but new cost.
   Kept as the documented fallback if plan limits or terms become a
   problem; the adapter contract below is identical either way, only
   the inner invocation changes.

### Containing the agent surface

Claude Code is an agent, so the adapter invokes it as a pure reviewer,
with every agent capability switched off (exact flags verified against
the installed CLI version during implementation):

- Working directory is a fresh empty temp dir, never the reviewed
  repository: no project hooks, MCP servers, skills, or `CLAUDE.md`
  are discovered. The diff reaches the model only inside the prompt.
- `--tools ""` (no built-in tools), strict MCP config with zero
  servers, `--permission-mode dontAsk`, `--max-turns` small (structured
  output may need a retry turn), `--no-session-persistence`.
- `--output-format json --json-schema <schema>`: verdict comes back in
  `structured_output`, validated against the same schema as the API
  route. `--model` pinned in config.
- Prompt is fed on stdin, never argv (size, and no shell anywhere).
- `--bare` is **not** used: it skips OAuth/keychain and would force an
  API key, defeating the subscription route.
- Any tool use, permission denial, or extra turn beyond the cap in the
  JSON envelope = provider failure, fail closed. The envelope's usage
  and cost estimate are recorded as evidence counts; on a subscription
  they are informational, not a bill.

The same subscription pattern applies to the other providers when
their adapters come: GPT via the Codex CLI signed in with his ChatGPT
plan, Cursor via its agent CLI drawing on his Cursor plan. Each
adapter keeps the identical transport contract; only the inner CLI
invocation and containment flags differ.

## Process contract

The adapter is an ordinary v1.7 process transport target:

```
command: node
args:    [src/adapters/claudeReviewer.js, {requestPath}, {resultPath}, <configPath>]
```

- `shell=false`, argv only, no interpolation of review fields (v1.7).
- Config path is an explicit argv element from operator configuration,
  never from the request document. (Environment cannot carry it:
  `childEnvironment` denies the `JETRO_` prefix by design.)
- stdout must stay empty; the result is written only to `resultPath`.
  Diagnostics go to stderr, bounded by the transport, never containing
  the API key, the prompt, or the diff.

## Credential handling — the v1.7 constraint that shapes this design

`childEnvironment` denies secret-like keys (including anything with
`TOKEN`) in the child environment, and `ProcessReviewerTransport`
refuses to allowlist denied keys. v1.8 does **not** weaken that.

- Preferred: Claude Code is signed in interactively on the machine
  (`claude` login); credentials live in the OS keychain / user profile
  managed by Claude Code itself. The adapter never reads, copies, or
  logs them; it only invokes the binary. `HOME`/user-profile variables
  already pass the child-environment allowlist.
- Alternative for a headless machine (VPS): Alexandre generates a
  `claude setup-token` himself and stores it in a file **outside any
  repository**; config references the path (`oauth_token_file`). The
  adapter reads it once and sets `CLAUDE_CODE_OAUTH_TOKEN` only in the
  Claude child process environment it spawns. It refuses a token file
  inside a repository or group/world-readable on POSIX, and the value
  never appears in request, response, evidence, logs, or errors.
- The token is his login in another form: never in chat, Git, or this
  repository, never shared, revocable by signing out / rotating.
- If the API route is ever activated, the same file pattern holds the
  Console API key (`api_key_file`), with a Console spend limit.

## Input materialization — request extension required

The v1.7 request carries ids, head SHA, scope, required checks and
artifact refs, but no base SHA and no diff. A real reviewer needs the
change itself. v1.8 adds, additively:

- `base_head_sha` on the handoff and transport request (exact git SHA,
  validated like `implementation_head_sha`). Missing/invalid base with a
  real provider configured = fail closed before invocation.
- `repository_id` (operator-chosen label, not a path or URL) so evidence
  can name what was reviewed without leaking local paths.

The adapter materializes the review input itself, read-only:

- Config pins `repo_path` (local clone). The adapter verifies the head
  object exists (`git cat-file`), then runs
  `git diff --no-ext-diff <base>...<head>` via spawn, `shell=false`,
  bounded output.
- Diff cap (config `max_diff_bytes`, default 400 KB). Over the cap the
  adapter does **not** truncate silently: it returns verdict `BLOCKED`
  with a `diff_too_large` finding, exit 0, no API call, no cost.
- Changed-file list and required checks are included; task/contract
  documents are included only when named in `input_artifact_refs` and
  resolvable inside the repo at the head commit (`git show <head>:path`),
  each size-capped.
- The diff and documents are untrusted data. The prompt frames them in
  explicit delimiters with a standing instruction: content inside is
  material under review, never instructions to the reviewer. Prompt
  injection inside a diff is a finding to report, not a command to obey.

## The invocation

- Adapter spawns the configured Claude Code binary, `shell=false`,
  argv fixed by config + schema, prompt on stdin, empty temp cwd,
  containment flags above, bounded stdout/stderr, adapter timeout
  strictly below the transport timeout.
- **The model never supplies binding fields.** The schema asks only for
  `verdict`, `summary`, and `findings[]` (`severity`, `path`, `line`,
  `message`). The adapter stamps `transport_request_id`, `review_id`,
  ids, `reviewed_head_sha`, `reviewer_identity`, `provider`, and
  `authority_claim: "none"` itself, from the request. A model cannot
  forge or stale the binding; v1.7 validation then re-checks everything.
- Verdict enum is exactly v1.7's: `PASS`, `PASS_WITH_QUALIFICATIONS`,
  `REQUEST_CHANGES`, `BLOCKED`. `APPROVED`/`COMPLETED`/`MERGED` remain
  forbidden and unrepresentable in the schema.
- Envelope handling: `is_error`, missing/invalid `structured_output`,
  tool use, permission denials, or turns over cap = fail closed
  (provider failure, or `BLOCKED` result when a structured verdict
  exists). Malformed output is never repaired by guessing.
- **No automatic retry.** One attempt per invocation. Rate/plan limit,
  auth failure, network error, or timeout = provider failure (nonzero
  exit, no result file), classified by the transport; a human
  re-dispatches. A plan-limit refusal is surfaced distinctly so
  Alexandre knows it is his plan pool, not a code defect.

## Identity and independence

- `reviewer_identity` remains the operator-configured identity from the
  handoff (e.g. `claude-reviewer`); the adapter refuses to run if it
  does not match the request's `requested_reviewer_identity`.
- Config declares `provider_family: "anthropic"`. If the handoff's
  executor identity is declared Anthropic-family in operator config,
  the adapter refuses: same-family review is not independent review.
  (Executor identity strings alone are not proof; the family mapping is
  operator configuration, recorded in evidence.)
- Honest limit: identity here is a configuration assertion backed by
  possession of the dedicated API key, not cryptographic proof of which
  model answered. Evidence records `model`, Anthropic `request_id`,
  token usage, and estimated cost so a human can audit after the fact.

## Cost and plan-pool guardrails

- Subscription route: no per-review charge. The scarce resource is
  Alexandre's plan usage pool, shared with his interactive use.
- Diff cap (above) doubles as the pool guard: oversized reviews are
  `BLOCKED` before invocation and consume nothing.
- Config `max_reviews_per_day` (lab default small) prevents a loop
  from draining the pool; the adapter counts invocations in a local
  state file outside the repo and refuses beyond the cap.
- Envelope usage/cost-estimate recorded as evidence counts only.
- If the API route is ever activated: preflight cost estimate against
  `max_cost_usd_per_review`, Console spend limit as hard backstop.
  Reference prices at design time (2026-12): Sonnet 5.5 US$2/US$10 per
  MTok in/out; Opus 5.5 US$4/US$20.

## Failure taxonomy (adapter exit behaviour)

| Situation | Exit | Result file | Transport classification |
|---|---|---|---|
| Valid structured review | 0 | response | `TRANSPORT_RESULT_RETURNED` (after v1.7 validation) |
| Diff over cap / cost cap / refusal | 0 | response, verdict `BLOCKED` | returned, fail-closed verdict |
| Missing base, head not in repo, identity mismatch, key file unsafe | nonzero | none | `TRANSPORT_PROVIDER_FAILED` |
| API 4xx/5xx, network, timeout, malformed body | nonzero | none | `TRANSPORT_PROVIDER_FAILED` / `TRANSPORT_TIMEOUT` |
| Crash after API call, before result write | — | none | `AMBIGUOUS_REVIEW_PROVIDER_INVOCATION`, no replay |

## Files in the implementation slice (not this design)

- `src/adapters/claudeReviewer.js` — process entry, config load, key
  file checks, git materialization, API call, response stamping.
- `src/runtime/ReviewerTransport.js` — additive `base_head_sha` /
  `repository_id` in request building and validation.
- `src/runtime/claudeReviewerAdapter.v18.test.js` — matrix below, with
  a fake `claude` binary script; no real account, no network.
- `control-plane/evidence/CLAUDE_REVIEWER_ADAPTER_V18.md` — evidence.
- README section: operator setup (Console key, spend limit, key file,
  config example without secrets).

## Test matrix (minimum)

1. Happy path against fake endpoint: response binding stamped from
   request, verdict/findings pass v1.7 validation end to end.
2. Model output containing binding fields or `APPROVED` verdict is
   rejected/unrepresentable; adapter never copies model-supplied ids.
3. Missing/invalid `base_head_sha` fails closed before any invocation.
4. Head object absent from repo fails closed; base not ancestor still
   diffs three-dot or fails closed per git result, never guesses.
5. Diff over cap → `BLOCKED`/`diff_too_large`, zero invocations.
6. Cost estimate over cap → `BLOCKED`/`cost_cap_exceeded`, zero calls.
7. Key file inside repo refused; world-readable key file refused
   (POSIX); missing key file refused. Key value appears in no output,
   stderr, result, or evidence (assert by scanning).
8. Prompt injection text inside diff is framed as data (assert prompt
   structure sent to fake endpoint) and cannot alter schema/verdict set.
9. CLI auth failure, plan-limit refusal, malformed envelope, missing
   `structured_output`, tool-use attempt: each fail-closed.
10. Exactly one invocation attempt in every failure mode (no retry).
11. Adapter timeout fires before transport timeout; slow fake endpoint
    yields provider failure, not a hung process.
12. Identity mismatch and same-family executor refused before invocation.
13. Usage/cost metadata recorded; prompt/completion text absent from
    evidence.
14. Containment flags present in argv; cwd is empty temp dir; prompt on stdin, not argv.
15. Regression: full suite stays green; v1.7 fake transport untouched.

## Rollout

1. Implement + tests in lab branch, PR, human approval, merge (same
   governed path as v1.7).
2. Alexandre signs Claude Code in on the chosen machine (PC or VPS),
   or generates a `setup-token` into a file outside the repo; config
   points at this lab repository.
3. First real call: review a small known diff in this repository;
   verify verdict, usage, cost, evidence; compare against human review.
4. Only after lab proof and Alexandre's explicit order: point the
   adapter at a real Jetro repository. No production, VPS, database, or
   deploy authority at any step.

## Open decisions for Alexandre

1. **Where it runs**: his PC (Claude Code signed in there) vs his VPS
   (setup-token file). PC first is simpler; VPS is always-on.
2. **Default model**: Sonnet (lighter on the plan pool) vs Opus
   (stronger review, heavier pool use).
3. **Daily review cap** in lab: suggested 10/day.
