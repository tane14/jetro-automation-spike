"use strict";

/**
 * Claude Code CLI reviewer driver (LAB_ONLY) — first driver on the
 * generic CLI reviewer core (cliReviewerCore.js).
 *
 * Only Claude-specifics live here: containment argv for `claude -p`,
 * subscription credential wiring (interactive login on the machine,
 * or `claude setup-token` OAuth token from a file outside any
 * repository), and JSON envelope parsing. Everything else — diff
 * materialization, binding, caps, state, validation, stamping — is
 * the shared core, so GPT/Codex and Cursor drivers plug in later
 * without rewriting it.
 *
 * No metered API: ANTHROPIC_API_KEY is never forwarded, so billing
 * cannot silently switch from the operator's subscription to API.
 * `--bare` is deliberately not used (it skips OAuth/keychain and
 * would force an API key).
 */

const { AdapterFailure, runDriverMain } = require("./cliReviewerCore");

const claudeDriver = {
  provider: "claude_code_cli",
  defaultBinary: "claude",
  binaryConfigKey: "claude_binary",
  credentialConfigKey: "oauth_token_file",
  defaults: {
    provider: "claude_code_cli",
    provider_family: "anthropic",
    model: "sonnet",
  },

  buildArgs(config, schema) {
    return [
      "-p",
      "--output-format", "json",
      "--json-schema", JSON.stringify(schema),
      "--model", config.model,
      "--tools", "",
      "--strict-mcp-config",
      "--mcp-config", JSON.stringify({ mcpServers: {} }),
      "--setting-sources", "",
      "--permission-mode", "dontAsk",
      "--max-turns", String(config.max_turns),
      "--no-session-persistence",
    ];
  },

  buildEnv(_config, credential, env) {
    delete env.ANTHROPIC_API_KEY;
    if (credential) env.CLAUDE_CODE_OAUTH_TOKEN = credential;
    return env;
  },

  parseEnvelope(run, config) {
    let envelope;
    try {
      envelope = JSON.parse(run.stdout.toString("utf8"));
    } catch (_err) {
      throw new AdapterFailure("claude_envelope_malformed");
    }
    if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
      throw new AdapterFailure("claude_envelope_malformed");
    }
    if (envelope.is_error === true || run.exitCode !== 0) {
      const text = typeof envelope.result === "string" ? envelope.result : "";
      if (/usage limit|rate limit|limit reached|quota/i.test(text)) {
        throw new AdapterFailure("claude_plan_limit_reached");
      }
      if (/auth|login|token|credential/i.test(text)) {
        throw new AdapterFailure("claude_auth_failed");
      }
      throw new AdapterFailure("claude_invocation_failed");
    }
    if (Array.isArray(envelope.permission_denials) && envelope.permission_denials.length > 0) {
      throw new AdapterFailure("claude_tool_use_attempted");
    }
    if (Number.isInteger(envelope.num_turns) && envelope.num_turns > config.max_turns) {
      throw new AdapterFailure("claude_turns_exceeded");
    }
    const usageRaw = envelope.usage && typeof envelope.usage === "object" ? envelope.usage : {};
    return {
      review: envelope.structured_output,
      usage: {
        input_tokens: Number.isInteger(usageRaw.input_tokens) ? usageRaw.input_tokens : null,
        output_tokens: Number.isInteger(usageRaw.output_tokens) ? usageRaw.output_tokens : null,
        estimated_cost_usd: typeof envelope.total_cost_usd === "number" ? envelope.total_cost_usd : null,
        num_turns: Number.isInteger(envelope.num_turns) ? envelope.num_turns : null,
        billing: "subscription_plan_pool",
      },
    };
  },
};

if (require.main === module) {
  runDriverMain(claudeDriver);
}

module.exports = { claudeDriver };
