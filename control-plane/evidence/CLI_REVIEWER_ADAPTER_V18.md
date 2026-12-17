# CLI Reviewer Adapter v1.8 — Evidence (generic core + GPT/Codex driver)

LAB_ONLY. Implemented locally against a fake `claude` binary and a
temporary git repository. No real account, no network, no VPS, no
push/PR/merge in this slice. No merge/completion/approval/deploy
authority: provider output remains untrusted DATA revalidated by
Reviewer Transport v1.7 and Reviewer Automation v1.6; the human
remains final authority.

Design: `control-plane/CLAUDE_REVIEWER_ADAPTER_V18.md` (subscription
CLI route, operator decisions 2026-12-17: run on the plans already
paid, no metered API; Cursor executes, GPT reviews — Claude is the
AI the operator uses least, so the GPT/Codex driver is primary and
Claude is an optional future driver).

## Architecture

- `src/adapters/cliReviewerCore.js` — provider-neutral core: request
  validation, exact-head/base binding, read-only diff materialization
  with caps, daily invocation cap/state, prompt framing (diff =
  untrusted data), bounded spawn, structured-review validation,
  response stamping. Driver contract: `buildArgs(config, schema,
  runDir)`, `buildEnv(config, credential, baseEnv)`,
  `parseEnvelope(run, config, runDir)`.
- `src/adapters/codexReviewer.js` — primary driver: GPT via Codex
  CLI (`codex exec`) on the operator's ChatGPT plan.
- `src/adapters/claudeReviewer.js` — second driver, already working
  against the same core; optional/future in the operator flow.
- A Cursor driver (executor side, or reviewer if ever wanted) plugs
  into the same core without rewriting it.

## What was built

- `src/adapters/codexReviewer.js` — primary process adapter (GPT
  reviews; Cursor is the executor identity): `codex
  --ask-for-approval never exec --sandbox read-only --ephemeral
  --ignore-user-config --json --output-schema <generated>
  --output-last-message <temp> [--model <pinned>] -`, prompt on
  stdin, empty temp cwd (project config/MCP only load for trusted
  projects, and the reviewed repo is never the cwd). Auth: operator
  ChatGPT login under `CODEX_HOME` outside any repository; adapter
  passes only `CODEX_HOME`, never reads `auth.json`.
  `OPENAI_API_KEY`/`CODEX_API_KEY` are stripped from the child env
  (`CODEX_API_KEY` would override the saved ChatGPT sign-in in
  `codex exec` and switch billing to metered API). JSONL events:
  `turn.failed`/`error` fail closed (plan-limit/auth distinct
  codes), `turn.completed` usage recorded as counts, last message
  must be schema JSON.
- `src/adapters/claudeReviewer.js` — second driver, same core,
  argv `[requestPath, resultPath, configPath]`, stdout empty, stderr
  machine-readable codes only.
  - Validates request, requires exact `base_head_sha`, identity match,
    executor/reviewer separation, same-family refusal via operator
    `executor_families` map.
  - Materializes diff read-only (`git cat-file`, `git diff
    --no-ext-diff --no-textconv base...head`, spawn `shell=false`,
    bounded). Over `max_diff_bytes` ⇒ verdict `BLOCKED` /
    `diff_too_large`, exit 0, zero invocations, never truncated.
  - Daily cap via state file outside any repository ⇒ `BLOCKED` /
    `daily_review_cap_exceeded`, zero invocations beyond the cap.
    Invocation is recorded before spawn, so a crash still counts.
  - Invokes official Claude Code CLI headless with containment:
    empty temp cwd, `--tools ""`, `--strict-mcp-config` with zero MCP
    servers, `--setting-sources ""`, `--permission-mode dontAsk`,
    `--max-turns` (default 3), `--no-session-persistence`,
    `--output-format json --json-schema <schema>`, pinned `--model`,
    prompt on stdin (never argv), `--bare` deliberately not used
    (it would force an API key and defeat the subscription route).
  - `ANTHROPIC_API_KEY` is never forwarded to the child, so billing
    cannot silently switch from subscription to metered API.
  - OAuth token (VPS route) only from `oauth_token_file` outside any
    repository, POSIX group/world-readable refused, value set only in
    the Claude child environment, absent from stdout/stderr/result.
  - Model supplies `verdict`/`summary`/`findings` only; binding
    fields are stamped from the request. Forged model-supplied ids
    are dropped. `APPROVED` is unrepresentable and fails closed.
  - Envelope `is_error`, malformed JSON, missing
    `structured_output`, permission denials (tool use), turns over
    cap, timeout ⇒ nonzero exit, no result file, exactly one
    invocation, no retry. Plan-limit and auth failures surface as
    distinct stderr codes (`claude_plan_limit_reached`,
    `claude_auth_failed`).
  - Usage counts (`input_tokens`, `output_tokens`,
    `estimated_cost_usd`, `num_turns`, `billing:
    subscription_plan_pool`) recorded in `provider_usage`; prompt and
    diff text never enter the result.
- `src/runtime/ReviewerTransport.js` — additive `base_head_sha` /
  `repository_id`: carried in the transport request when present,
  format-validated when present, response mismatch rejected. Absent
  base keeps v1.7 fake/local flows working; the real adapter is the
  layer that requires it.
- `src/runtime/ReviewerAutomation.js` — handoff carries additive
  `base_head_sha` / `repository_id` from input, format-validated.
- `childEnvironment.js` untouched; no validation weakened; zero new
  dependencies (Node built-ins only).

## Tests

`src/runtime/codexReviewerAdapter.v18.test.js` — 8 tests, fake
`codex` binary + temporary git repo (containment argv, stdin prompt,
CODEX_HOME passed, no API keys in child env, auth canary never in
output, turn.failed/plan-limit/error/malformed fail-closed, caps,
same-family refusal, end-to-end Cursor-executes/GPT-reviews).
`src/runtime/claudeReviewerAdapter.v18.test.js` — 14 tests, fake
`claude` binary script + temporary git repo, covering the design
matrix: happy path with containment argv/empty cwd/prompt-on-stdin;
forged binding dropped; `APPROVED` fail-closed; missing base and
absent head fail before invocation; diff cap and daily cap `BLOCKED`
with zero invocations; token file inside-repo and world-readable
refused, valid token reaches only the Claude child and appears in no
output; prompt injection framed as untrusted data; envelope
error/plan-limit/auth/malformed/no-structured-output/tool-use
fail-closed with exactly one invocation each; adapter timeout;
identity mismatch and same-family refusal before invocation;
end-to-end through `ReviewerTransport` + `ProcessReviewerTransport`
accepted as `TRANSPORT_RESULT_RETURNED`.

Full suite: baseline 249 tests / 247 pass / 2 skipped → final
271 tests / 269 pass / 2 skipped (see commit message / report).

## Divergences and verification items

- Design test-matrix item 6 (API cost cap) does not apply to the
  subscription route; replaced by the daily review cap (pool guard),
  as the revised design specifies.
- Codex flags verified against current documentation (codex-cli
  0.170 era): `exec`, `-` stdin prompt, `--sandbox read-only`,
  `--ephemeral`, `--json`, `--output-schema`,
  `--output-last-message`, `--ask-for-approval never`,
  `--ignore-user-config`, `--model`. `--ignore-user-config` is the
  newest of these; verify on the VPS and drop only that flag if the
  installed version rejects it (empty cwd + read-only sandbox remain
  the containment floor).
- Claude `--setting-sources ""` (load no settings layers, so user hooks
  cannot run) and `--strict-mcp-config`/`--mcp-config` with zero
  servers are included per current Claude Code CLI documentation,
  but were only exercised against the fake binary. **Verify against
  the installed CLI version on the VPS before the first real
  invocation** (`claude --help`); if a flag is rejected, the adapter
  fails closed with a provider failure and the flag set must be
  adjusted to the equivalent containment for that version. Do not
  drop containment to make it run.
- Identity remains a configuration assertion backed by possession of
  the operator's subscription login/token, not cryptographic proof
  of which model answered. Evidence records model, usage counts and
  invocation binding for human audit.
- Windows token-file ACLs are not checked (POSIX mode check only);
  the target deployment is the Linux VPS.

## Not done / next steps (operator-gated)

1. Install Codex CLI on the VPS; Alexandre signs in himself with
   his ChatGPT account via device auth (`codex login
   --device-auth`) with `CODEX_HOME` outside any repository, and
   confirms `codex login status` shows the ChatGPT plan (not an API
   key). Credentials never enter chat or Git; the adapter never
   reads `auth.json`.
2. Verify containment flags against the installed CLI version
   (`codex exec --help`), especially `--ignore-user-config`.
3. First real invocation: review a small known diff in this
   laboratory repository; compare verdict/usage against human review.
4. Only after lab proof and Alexandre's explicit order: point
   `repo_path` at a real Jetro repository. No production, database,
   or deploy authority at any step.
