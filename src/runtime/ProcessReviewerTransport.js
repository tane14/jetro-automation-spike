"use strict";

/**
 * Process/CLI reviewer transport v1.7 (LAB_ONLY).
 *
 * Explicit command + argv from configuration outside canonical review
 * documents. shell=false always: untrusted review fields are never
 * interpolated into a shell command. {requestPath} / {resultPath}
 * placeholders are substituted as single argv elements.
 *
 * Environment is allowlist-only (buildChildEnvironment baseline plus
 * explicitly allowlisted names); secret-like keys are always denied.
 * stdout/stderr capture is bounded. Evidence carries byte counts only.
 * SECURITY_BOUNDARY=NO.
 */

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildChildEnvironment, isDeniedKey } = require("./childEnvironment");

const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;

function assertSafeArgv(args) {
  if (!Array.isArray(args)) {
    throw new Error("args must be an array");
  }
  for (const arg of args) {
    if (typeof arg !== "string" || arg.includes("\0")) {
      throw new Error("args must be strings without NUL");
    }
  }
}

class ProcessReviewerTransport {
  /**
   * @param {{
   *   command: string,
   *   args?: string[],
   *   timeoutMs?: number,
   *   envAllowlist?: string[],
   *   parentEnv?: NodeJS.ProcessEnv,
   *   spawnFn?: typeof spawn,
   *   maxOutputBytes?: number,
   *   cwd?: string,
   * }} options
   */
  constructor(options = {}) {
    if (typeof options.command !== "string" || !options.command || options.command.includes("\0")) {
      throw new Error("ProcessReviewerTransport requires an explicit command");
    }
    if (/\.(cmd|bat)$/i.test(options.command)) {
      throw new Error("ProcessReviewerTransport rejects .cmd/.bat commands");
    }
    this.command = options.command;
    this.args = options.args ? options.args.slice() : ["{requestPath}", "{resultPath}"];
    assertSafeArgv(this.args);
    this.timeoutMs =
      Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 30000;
    this.envAllowlist = Array.isArray(options.envAllowlist) ? options.envAllowlist.slice() : [];
    this.parentEnv = options.parentEnv && typeof options.parentEnv === "object" ? options.parentEnv : process.env;
    this.spawnFn = typeof options.spawnFn === "function" ? options.spawnFn : spawn;
    this.maxOutputBytes =
      Number.isInteger(options.maxOutputBytes) && options.maxOutputBytes > 0
        ? options.maxOutputBytes
        : DEFAULT_MAX_OUTPUT_BYTES;
    this.cwd = typeof options.cwd === "string" ? options.cwd : undefined;
    this.calls = [];
  }

  #childEnv() {
    const env = buildChildEnvironment(this.parentEnv);
    for (const name of this.envAllowlist) {
      if (typeof name !== "string" || isDeniedKey(name)) {
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(this.parentEnv, name)) {
        const value = this.parentEnv[name];
        if (typeof value === "string") {
          env[name] = value;
        }
      }
    }
    return env;
  }

  /**
   * @param {{ request: object, timeoutMs?: number, requestPath?: string, resultPath?: string }} input
   * @returns {Promise<object>} transport outcome; never raw stdout/stderr
   */
  async invoke(input = {}) {
    const request = input.request;
    if (!request || typeof request !== "object") {
      throw new Error("ProcessReviewerTransport.invoke requires a transport request");
    }
    const timeoutMs =
      Number.isInteger(input.timeoutMs) && input.timeoutMs > 0 ? input.timeoutMs : this.timeoutMs;
    const ownDir = !input.requestPath && !input.resultPath;
    const dir = ownDir ? fs.mkdtempSync(path.join(os.tmpdir(), "jetro-reviewer-transport-")) : null;
    const requestPath = input.requestPath || path.join(dir, "request.json");
    const resultPath = input.resultPath || path.join(dir, "result.json");
    try {
      fs.mkdirSync(path.dirname(requestPath), { recursive: true });
      fs.writeFileSync(requestPath, `${JSON.stringify(request, null, 2)}\n`, "utf8");
      if (fs.existsSync(resultPath)) {
        fs.rmSync(resultPath, { force: true });
      }
      const argv = this.args.map((arg) =>
        arg.replaceAll("{requestPath}", requestPath).replaceAll("{resultPath}", resultPath),
      );
      assertSafeArgv(argv);
      this.calls.push({ command: this.command, argv: argv.slice(), shell: false });

      const outcome = await new Promise((resolve) => {
        let child;
        try {
          child = this.spawnFn(this.command, argv, {
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
            env: this.#childEnv(),
            shell: false,
            cwd: this.cwd,
          });
        } catch (err) {
          resolve({
            exitCode: null,
            timedOut: false,
            stdout: Buffer.alloc(0),
            stderr: Buffer.alloc(0),
            spawnError: err instanceof Error ? err.message : "spawn failed",
            outputLimitExceeded: false,
          });
          return;
        }
        const stdoutChunks = [];
        const stderrChunks = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let timedOut = false;
        let outputLimitExceeded = false;
        let settled = false;
        const kill = () => {
          try {
            child.kill();
          } catch (_err) {
            /* ignore */
          }
        };
        const timer = setTimeout(() => {
          timedOut = true;
          kill();
        }, timeoutMs);
        const collect = (chunks, isStdout) => (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (isStdout) stdoutBytes += buf.length;
          else stderrBytes += buf.length;
          if (stdoutBytes + stderrBytes > this.maxOutputBytes) {
            if (!outputLimitExceeded) {
              outputLimitExceeded = true;
              kill();
            }
            return;
          }
          chunks.push(buf);
        };
        if (child.stdout) child.stdout.on("data", collect(stdoutChunks, true));
        if (child.stderr) child.stderr.on("data", collect(stderrChunks, false));
        const finish = (exitCode, spawnError) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({
            exitCode: typeof exitCode === "number" ? exitCode : null,
            timedOut,
            stdout: Buffer.concat(stdoutChunks),
            stderr: Buffer.concat(stderrChunks),
            stdoutBytes,
            stderrBytes,
            spawnError: spawnError || null,
            outputLimitExceeded,
          });
        };
        child.once("error", (err) => finish(null, err instanceof Error ? err.message : "spawn error"));
        child.once("close", (code) => finish(code, null));
      });

      const result = {
        exitCode: outcome.exitCode,
        timedOut: outcome.timedOut,
        stdoutBytes: outcome.stdoutBytes,
        stderrBytes: outcome.stderrBytes,
        outputLimitExceeded: outcome.outputLimitExceeded,
        multipleOutputs: false,
        parseError: null,
        response: null,
        spawnError: outcome.spawnError,
      };
      if (outcome.spawnError && outcome.exitCode === null && !outcome.timedOut) {
        result.parseError = null;
        return result;
      }
      if (outcome.timedOut || outcome.outputLimitExceeded || outcome.exitCode !== 0) {
        return result;
      }

      let fileResponse = null;
      let stdoutResponse = null;
      if (fs.existsSync(resultPath)) {
        const raw = fs.readFileSync(resultPath, "utf8");
        if (raw.trim()) {
          try {
            fileResponse = JSON.parse(raw);
          } catch (_err) {
            result.parseError = "result file is not valid JSON";
            return result;
          }
        }
      }
      const stdoutText = outcome.stdout.toString("utf8").trim();
      if (stdoutText) {
        try {
          stdoutResponse = JSON.parse(stdoutText);
        } catch (_err) {
          result.parseError = "stdout is not a single structured JSON document";
          return result;
        }
      }
      if (fileResponse && stdoutResponse && JSON.stringify(fileResponse) !== JSON.stringify(stdoutResponse)) {
        result.multipleOutputs = true;
        return result;
      }
      result.response = fileResponse || stdoutResponse || null;
      return result;
    } finally {
      if (ownDir && dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }
}

module.exports = {
  ProcessReviewerTransport,
  DEFAULT_MAX_OUTPUT_BYTES,
};
