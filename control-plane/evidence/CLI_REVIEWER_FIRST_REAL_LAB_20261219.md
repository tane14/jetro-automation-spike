# CLI Reviewer Adapter — first real laboratory review evidence

Date: 2026-12-19
Classification: LAB_ONLY. Not approval, merge, completion, or deploy authority.

## Setup proved on the operator VPS

- Repository cloned at main `1c1317b` (adapter v1.8, PR #35).
- Codex CLI 0.179.0 installed in a user prefix.
- Operator signed in with ChatGPT Plus via device auth after enabling
  device-code login in ChatGPT security settings.
- `codex login status` reported: `Logged in using ChatGPT` (no API key).
- Full suite before the fix: 271 tests, 269 pass, 0 fail, 2 skipped.

## Defect found by the real run

The adapter runs `codex exec` in an empty temp cwd. Real Codex CLI
refuses outside a git repository without `--skip-git-repo-check`,
surfacing as `codex_envelope_malformed`. Fake-binary tests never
caught this. Fix: pass `--skip-git-repo-check` in the driver argv.
Adapter tests after the fix: 8/8 pass.

## Laboratory review result

Planted defect: removed the zero-divisor guard from `divide(a, b)`.
GPT reviewer (executor identity `cursor-executor`, reviewer
`gpt-reviewer-lab`, class `codex_cli`) returned:

- Verdict: `REQUEST_CHANGES`
- Finding: medium, `app.js` line 1 — division by zero now returns
  Infinity/NaN instead of throwing; preserve the guard.
- Exact head/base SHA binding present in the transport response.
- Usage recorded with billing `subscription_plan_pool`
  (input 11697 tokens, output 109 tokens).

The reviewer correctly identified the planted defect on the first
real run, consuming the operator's ChatGPT plan pool with no metered
API cost.
