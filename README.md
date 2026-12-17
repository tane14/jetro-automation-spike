# jetro-automation-spike

Web Control Plane MVP (local, read-only, consumes Contracts v0.5): see `src/web-mvp/README.md`.

Task/Handoff contracts v0.5: see `control-plane/contracts/v0.5/README.md`.

Mission/Task runtime v0.7 (local JSON store, Node only, not authority): see `src/runtime/` and `control-plane/evidence/MISSION_TASK_RUNTIME_V07.md`.

Task Dispatch runtime v0.8 (assignment + LEASED execution + READY + JSON package; not Cursor automation, not approval): see `control-plane/evidence/TASK_DISPATCH_RUNTIME_V08.md`.

Executor Exchange runtime v0.9 (local outbox/inbox + `execution_handoff` ingest; human-triggered CLI; not Cursor/Claude automation, not approval): see `control-plane/evidence/EXECUTOR_EXCHANGE_V09.md`.

Pre-Execution Gate v1.0 (human ack → Task AUTHORIZED; operational start authorization only; not GitHub/PR/merge approval; no agent spawn): see `control-plane/evidence/PRE_EXECUTION_GATE_V10.md`.

Reviewer Automation v1.6 (governed reviewer lifecycle, fake adapter, exact-head binding; not approval/merge/completion): see `control-plane/evidence/REVIEWER_AUTOMATION_V16.md`.

Reviewer Transport v1.7 (provider-neutral process transport, fake/local provider only, replay-safe invocation tracking; no real Claude/GPT, not approval): see `control-plane/evidence/REVIEWER_TRANSPORT_V17.md`.


CLI Reviewer Adapter v1.8 (LAB_ONLY; generic core `src/adapters/cliReviewerCore.js`, primary driver GPT via Codex CLI on the operator's ChatGPT plan — Cursor executes, GPT reviews — Claude driver optional/future; no metered API; not approval/merge/completion/deploy): see `control-plane/evidence/CLI_REVIEWER_ADAPTER_V18.md`.

### GPT/Codex reviewer adapter — operator setup (VPS, laboratory)

The adapter runs where Codex CLI is installed and signed in with the operator's own ChatGPT plan. It never uses an API key and never forwards one (`CODEX_API_KEY` would override the ChatGPT sign-in in `codex exec`).

1. Install Codex CLI on the VPS and verify flags (`codex exec --help`): `--sandbox`, `--ephemeral`, `--ignore-user-config`, `--json`, `--output-schema`, `--output-last-message`, `--model`. If `--ignore-user-config` is missing in that version, stop and adjust; empty temp cwd + `--sandbox read-only` are the containment floor.
2. Sign in yourself with your ChatGPT account, credentials outside any repository:

```bash
mkdir -p ~/.config/jetro/codex-home
CODEX_HOME=~/.config/jetro/codex-home codex login --device-auth
CODEX_HOME=~/.config/jetro/codex-home codex login status   # must show ChatGPT plan, not API key
```

Never commit or paste credentials; the adapter only passes `CODEX_HOME` and never reads `auth.json`.

3. Write the adapter config outside any repository (no secrets in it):

```json
{
  "repo_path": "/path/to/lab-clone",
  "repository_id": "lab-repo",
  "codex_binary": "codex",
  "codex_home": "/home/operator/.config/jetro/codex-home",
  "reviewer_identity": "gpt-reviewer-lab",
  "provider": "codex_cli",
  "provider_family": "openai",
  "executor_families": { "cursor-executor": "cursor", "gpt-executor": "openai" },
  "state_file": "/home/operator/.config/jetro/codex-reviewer-state.json",
  "max_diff_bytes": 409600,
  "max_reviews_per_day": 10,
  "timeout_ms": 240000
}
```

Pin `"model"` in config only if you want a specific model; otherwise the plan default is used.

4. Run one laboratory review through the transport (command `node`, args `src/adapters/codexReviewer.js {requestPath} {resultPath} <configPath>`), on a small known diff first. The request must carry exact `implementation_head_sha` and `base_head_sha`; handoff `reviewer_class` must be `codex_cli`, executor identity is the Cursor executor.
5. Verify result binding, verdict and `provider_usage` against a human review before trusting it on anything real. Reviews consume the ChatGPT plan pool shared with interactive use; daily/diff caps protect it.

Claude driver (`src/adapters/claudeReviewer.js`) exists on the same core as an optional future driver; it is not part of the primary flow. No step above grants merge, completion, approval or deploy authority. The human remains final authority.
