"use strict";

/**
 * GPT/Codex reviewer driver (LAB_ONLY) — primary reviewer driver on
 * the generic CLI reviewer core (cliReviewerCore.js).
 * Operator flow: Cursor executes, GPT reviews.
 *
 * Only Codex-specifics live here: `codex exec` containment argv,
 * ChatGPT-plan credential wiring, and JSONL envelope parsing.
 * Auth is the operator's ChatGPT login on the machine (device auth
 * on the VPS), stored by Codex itself under CODEX_HOME outside any
 * repository. The adapter only passes CODEX_HOME in the child
 * environment; it never reads, copies, or logs auth.json.
 * OPENAI_API_KEY / CODEX_API_KEY are never forwarded: CODEX_API_KEY
 * would take precedence over the saved ChatGPT sign-in in
 * `codex exec` and silently switch billing to metered API.
 */

const fs = require("node:fs");
const path = require("node:path");
const { AdapterFailure, runDriverMain } = require("./cliReviewerCore");

function isInside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

const codexDriver = {
  provider: "codex_cli",
  defaultBinary: "codex",
  binaryConfigKey: "codex_binary",
  credentialConfigKey: null, // no credential file: Codex owns its login
  defaults: {
    provider: "codex_cli",
    provider_family: "openai",
    model: null, // plan default unless operator pins config.model
  },

  buildArgs(config, schema, runDir) {
    const schemaPath = path.join(runDir, "review-schema.json");
    fs.writeFileSync(schemaPath, `${JSON.stringify(schema)}\n`, "utf8");
    const args = [
      "--ask-for-approval", "never",
      "exec",
      "--sandbox", "read-only",
      "--ephemeral",
      "--ignore-user-config",
      "--skip-git-repo-check", // empty temp cwd is not a git repo
      "--json",
      "--output-schema", schemaPath,
      "--output-last-message", path.join(runDir, "last-message.json"),
    ];
    if (config.model) args.push("--model", config.model);
    args.push("-"); // prompt is the whole stdin
    return args;
  },

  buildEnv(config, _credential, env) {
    for (const key of Object.keys(env)) {
      if (key.startsWith("OPENAI_") || key === "CODEX_API_KEY") delete env[key];
    }
    if (!config.codex_home || typeof config.codex_home !== "string") {
      throw new AdapterFailure("config_codex_home_missing");
    }
    if (isInside(config.codex_home, config.repo_path)) {
      throw new AdapterFailure("config_codex_home_inside_repository");
    }
    env.CODEX_HOME = path.resolve(config.codex_home);
    return env;
  },

  parseEnvelope(run, _config, runDir) {
    const events = [];
    for (const line of run.stdout.toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        events.push(JSON.parse(line));
      } catch (_err) {
        throw new AdapterFailure("codex_envelope_malformed");
      }
    }
    if (events.length === 0) throw new AdapterFailure("codex_envelope_malformed");
    for (const event of events) {
      if (event.type === "turn.failed" || event.type === "error" || event.is_error === true) {
        const text = JSON.stringify(event.error || event.message || "");
        if (/usage limit|rate limit|limit reached|quota/i.test(text)) {
          throw new AdapterFailure("codex_plan_limit_reached");
        }
        if (/auth|login|token|credential|unauthorized/i.test(text)) {
          throw new AdapterFailure("codex_auth_failed");
        }
        throw new AdapterFailure("codex_turn_failed");
      }
    }
    if (run.exitCode !== 0) throw new AdapterFailure("codex_invocation_failed");
    const completed = events.filter((e) => e.type === "turn.completed").pop();
    if (!completed) throw new AdapterFailure("codex_turn_not_completed");

    let lastRaw;
    try {
      lastRaw = fs.readFileSync(path.join(runDir, "last-message.json"), "utf8");
    } catch (_err) {
      throw new AdapterFailure("codex_last_message_missing");
    }
    let review;
    try {
      review = JSON.parse(lastRaw);
    } catch (_err) {
      throw new AdapterFailure("codex_last_message_malformed");
    }
    const usageRaw = completed.usage && typeof completed.usage === "object" ? completed.usage : {};
    const intOrNull = (v) => (Number.isInteger(v) ? v : null);
    return {
      review,
      usage: {
        input_tokens: intOrNull(usageRaw.input_tokens),
        cached_input_tokens: intOrNull(usageRaw.cached_input_tokens),
        output_tokens: intOrNull(usageRaw.output_tokens),
        reasoning_output_tokens: intOrNull(usageRaw.reasoning_output_tokens),
        billing: "subscription_plan_pool",
      },
    };
  },
};

if (require.main === module) {
  runDriverMain(codexDriver);
}

module.exports = { codexDriver };
