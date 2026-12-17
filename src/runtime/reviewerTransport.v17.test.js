"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { JsonFileMissionTaskStore } = require("./JsonFileMissionTaskStore");
const { MissionTaskRuntime } = require("./MissionTaskRuntime");
const { TaskDispatchRuntime } = require("./TaskDispatchRuntime");
const { PreExecutionGateRuntime } = require("./PreExecutionGateRuntime");
const { GovernedExecutionLifecycleRuntime } = require("./GovernedExecutionLifecycleRuntime");
const { ReviewerAutomation, CLASSIFICATION: REVIEW } = require("./ReviewerAutomation");
const { ReviewerTransport, CLASSIFICATION: T } = require("./ReviewerTransport");
const { ProcessReviewerTransport } = require("./ProcessReviewerTransport");
const { ReviewerTransportAdapter } = require("./ReviewerTransportAdapter");

const BASE_SHA = "21f904c2ab693699940487b307c5f759f56927a5";
const HUMAN = "MACHUB";
const HEAD_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HEAD_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const REVIEWER_ID = "claude-reviewer-lab";
const REVIEWER_CLASS = "fake_reviewer";
const CANARY = "SYNTHETIC_GOVERNED_CANARY_FIXTURE";
const HASH = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function tempEnv() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "jetro-v17-"));
  const store = new JsonFileMissionTaskStore({ rootDir });
  const clock = () => new Date("2026-09-03T22:00:00.000Z");
  const missions = new MissionTaskRuntime({ store, clock });
  const dispatch = new TaskDispatchRuntime({ store, clock });
  const gate = new PreExecutionGateRuntime({ store, clock });
  const lifecycle = new GovernedExecutionLifecycleRuntime({
    store,
    clock,
    evaluateStartAuthorization: (id) => gate.evaluateStartAuthorization(id),
  });
  return { rootDir, store, missions, dispatch, gate, lifecycle, clock };
}

async function reviewReady(env) {
  const mission = await env.missions.createMission({
    title: "v1.7 reviewer transport laboratory",
    base_sha: BASE_SHA,
    acceptance_criteria: ["transport output is not authority"],
  });
  const task = await env.missions.createTask({
    mission_id: mission.mission_id,
    acceptance_criteria: ["exact head only"],
  });
  const dispatched = await env.dispatch.dispatchTask({ task_id: task.task_id });
  await env.gate.authorizeExecution({ execution_id: dispatched.execution.execution_id, acknowledged_by: HUMAN });
  await env.lifecycle.markExecutionRunning({ execution_id: dispatched.execution.execution_id });
  const current = await env.store.getTask(task.task_id);
  await env.lifecycle.markExecutionReviewReady({
    execution_id: dispatched.execution.execution_id,
    runnerResult: {
      runId: "RUN-V17-001",
      taskId: current.task_id,
      contractId: current.contract_id,
      executionId: dispatched.execution.execution_id,
      processExitCode: 0,
      timedOut: false,
      spawnAttempts: 1,
      resultClassification: "SUCCEEDED",
      structuredOutputValid: true,
      cliProtocolStatus: "SUCCEEDED",
      lifecycleAdvanced: false,
      taskCompletionAuthorized: false,
      securityBoundary: false,
      agentResult: `workspace read ${CANARY}`,
      promptHash: HASH,
      stdoutHash: HASH,
      stderrHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
    validationExpectations: {
      expectedCanary: CANARY,
      inputShaBefore: HASH,
      inputShaAfter: HASH,
      workspaceIntegrityOk: true,
      repositoryIntegrityOk: true,
      acceptableExitCodes: [0],
    },
  });
  return {
    task: await env.store.getTask(task.task_id),
    execution: await env.store.getExecution(dispatched.execution.execution_id),
  };
}

function responseFor(request, verdict = "PASS", responseOverrides = {}, resultOverrides = {}) {
  return {
    schema_version: "1.7-reviewer-transport",
    document_kind: "review_transport_response",
    transport_request_id: request.transport_request_id,
    review_id: request.review_id,
    reviewed_head_sha: request.implementation_head_sha,
    reviewer_identity: request.requested_reviewer_identity,
    reviewer_class: request.provider,
    provider: request.provider,
    process_exit_code: 0,
    process_completed: true,
    provider_invocation_id: request.transport_request_id,
    submitted_at: "2026-09-03T22:05:00Z",
    authority_claim: "none",
    review_result: {
      schema_version: "1.6-reviewer-automation",
      document_kind: "review_result",
      review_id: request.review_id,
      mission_id: request.mission_id,
      task_id: request.task_id,
      execution_id: request.execution_id,
      contract_id: request.contract_id,
      contract_hash: request.contract_hash,
      reviewed_head_sha: request.implementation_head_sha,
      reviewer_identity: request.requested_reviewer_identity,
      reviewer_class: request.provider,
      provider: request.provider,
      verdict,
      findings: [],
      qualifications: [],
      tests_or_evidence_considered: ["reviewer-transport-v17"],
      submitted_at: "2026-09-03T22:05:00Z",
      authority_claim: "none",
      ...resultOverrides,
    },
    ...responseOverrides,
  };
}

class FakeTransport {
  constructor(handler) {
    this.handler = handler;
    this.calls = [];
  }
  async invoke(input) {
    this.calls.push(input);
    const out = await this.handler(input.request, input);
    if (out && out.document_kind === "review_transport_response") {
      return { exitCode: 0, timedOut: false, stdoutBytes: 10, stderrBytes: 0, response: out };
    }
    return out;
  }
}

async function setup(handler, head = HEAD_A) {
  const env = tempEnv();
  const { task, execution } = await reviewReady(env);
  const automation = new ReviewerAutomation({ store: env.store, clock: env.clock });
  const requested = await automation.requestReview({
    execution_id: execution.execution_id,
    implementation_head_sha: head,
    requested_reviewer_identity: REVIEWER_ID,
    reviewer_class: REVIEWER_CLASS,
  });
  assert.equal(requested.classification, REVIEW.REVIEW_REQUESTED);
  const transport = new FakeTransport(handler || ((request) => responseFor(request)));
  const service = new ReviewerTransport({
    store: env.store,
    transport,
    reviewerAutomation: automation,
    clock: env.clock,
  });
  return { env, task, execution, automation, handoff: requested.review_handoff, transport, service };
}

test("01 prepare valid transport request => TRANSPORT_PREPARED, provider not invoked", async () => {
  const { service, handoff, transport, env } = await setup();
  const out = await service.prepare(handoff);
  assert.equal(out.classification, T.TRANSPORT_PREPARED);
  assert.equal(out.transport_attempt.invocation_state, "PREPARED");
  assert.equal(out.transport_request.authority_claim, "none");
  assert.equal(transport.calls.length, 0);
  assert.equal((await env.store.listReviewTransportRequests()).length, 1);
  assert.equal((await env.store.listReviewTransportAttempts()).length, 1);
});

test("02 invoke fake process => INVOKED persisted before call, then RETURNED", async () => {
  let stateDuringCall = null;
  const ctx = await setup(async (request) => {
    const attempts = await ctx.env.store.listReviewTransportAttempts();
    stateDuringCall = attempts[0].invocation_state;
    return responseFor(request);
  });
  const out = await ctx.service.invoke(ctx.handoff);
  assert.equal(stateDuringCall, "INVOKED");
  assert.equal(out.classification, T.TRANSPORT_RESULT_RETURNED);
  assert.equal(out.transport_attempt.invocation_state, "RETURNED");
  assert.equal(out.provider_invoked, true);
});

test("03 valid structured PASS exact head => accepted by v1.6, no authority", async () => {
  const { service, handoff, env, task } = await setup();
  const out = await service.invoke(handoff);
  assert.equal(out.review.classification, REVIEW.REVIEW_RESULT_ACCEPTED);
  assert.equal(out.review.validated_verdict, "PASS");
  assert.equal(out.outcome, "PASS");
  assert.equal(out.mergeAuthorized, false);
  assert.equal(out.githubApprovalAuthority, false);
  assert.equal(out.taskCompletionAuthorized, false);
  assert.equal((await env.store.getTask(task.task_id)).state, "REVIEWED");
});

test("04 PASS_WITH_QUALIFICATIONS preserved", async () => {
  const qualifications = ["transport is lab-only"];
  const { service, handoff } = await setup((request) =>
    responseFor(request, "PASS_WITH_QUALIFICATIONS", {}, { qualifications }),
  );
  const out = await service.invoke(handoff);
  assert.equal(out.review.validated_verdict, "PASS_WITH_QUALIFICATIONS");
  assert.deepEqual(out.review.qualifications, qualifications);
});

test("05 REQUEST_CHANGES preserved and blocks advancement", async () => {
  const findings = ["blocking finding"];
  const { service, handoff, env, task } = await setup((request) =>
    responseFor(request, "REQUEST_CHANGES", {}, { findings }),
  );
  const out = await service.invoke(handoff);
  assert.equal(out.review.validated_verdict, "REQUEST_CHANGES");
  assert.deepEqual(out.review.findings, findings);
  assert.equal(out.outcome, "BLOCKED");
  assert.equal((await env.store.getTask(task.task_id)).state, "CHANGES_REQUESTED");
});

test("06 BLOCKED verdict preserved, never PASS", async () => {
  const { service, handoff, env, task } = await setup((request) => responseFor(request, "BLOCKED"));
  const out = await service.invoke(handoff);
  assert.equal(out.classification, T.TRANSPORT_RESULT_RETURNED);
  assert.equal(out.review.classification, REVIEW.REVIEW_BLOCKED);
  assert.equal(out.outcome, "BLOCKED");
  assert.equal((await env.store.getTask(task.task_id)).state, "REVIEW_READY");
});

test("07 exit 0 but malformed output => TRANSPORT_RESULT_INVALID / BLOCKED", async () => {
  const { service, handoff } = await setup(() => ({
    exitCode: 0,
    timedOut: false,
    stdoutBytes: 7,
    stderrBytes: 0,
    parseError: "stdout is not a single structured JSON document",
    response: null,
  }));
  const out = await service.invoke(handoff);
  assert.equal(out.classification, T.TRANSPORT_RESULT_INVALID);
  assert.equal(out.outcome, "BLOCKED");
  assert.equal(out.review, null);
});

test("08 process non-zero => TRANSPORT_PROVIDER_FAILED even with valid-looking result", async () => {
  const { service, handoff, env } = await setup((request) => ({
    exitCode: 3,
    timedOut: false,
    stdoutBytes: 10,
    stderrBytes: 4,
    response: responseFor(request),
  }));
  const out = await service.invoke(handoff);
  assert.equal(out.classification, T.TRANSPORT_PROVIDER_FAILED);
  assert.equal(out.outcome, "BLOCKED");
  assert.equal((await env.store.listReviewResults()).length, 0);
});

test("09 timeout => TRANSPORT_TIMEOUT and no replay", async () => {
  const { service, handoff, transport } = await setup(() => ({
    exitCode: null,
    timedOut: true,
    stdoutBytes: 0,
    stderrBytes: 0,
    response: null,
  }));
  const out = await service.invoke(handoff);
  assert.equal(out.classification, T.TRANSPORT_TIMEOUT);
  assert.equal(out.transport_attempt.invocation_state, "TIMED_OUT");
  const again = await service.invoke(handoff);
  assert.equal(again.classification, T.TRANSPORT_TIMEOUT);
  assert.equal(transport.calls.length, 1);
});

test("10 missing output => TRANSPORT_RESULT_INVALID", async () => {
  const { service, handoff } = await setup(() => ({
    exitCode: 0,
    timedOut: false,
    stdoutBytes: 0,
    stderrBytes: 0,
    response: null,
  }));
  const out = await service.invoke(handoff);
  assert.equal(out.classification, T.TRANSPORT_RESULT_INVALID);
  assert.equal(out.outcome, "BLOCKED");
});

test("11 head mismatch => TRANSPORT_RESULT_STALE_HEAD", async () => {
  const { service, handoff } = await setup((request) =>
    responseFor(request, "PASS", { reviewed_head_sha: HEAD_B }, { reviewed_head_sha: HEAD_B }),
  );
  const out = await service.invoke(handoff);
  assert.equal(out.classification, T.TRANSPORT_RESULT_STALE_HEAD);
  assert.equal(out.outcome, "BLOCKED");
});

test("12 review_id mismatch => TRANSPORT_CORRUPT_BINDING", async () => {
  const { service, handoff } = await setup((request) =>
    responseFor(request, "PASS", { review_id: "REV-other" }),
  );
  const out = await service.invoke(handoff);
  assert.equal(out.classification, T.TRANSPORT_CORRUPT_BINDING);
});

test("13 reviewer identity mismatch => TRANSPORT_IDENTITY_CONFLICT", async () => {
  const { service, handoff } = await setup((request) =>
    responseFor(request, "PASS", { reviewer_identity: "other-reviewer" }, { reviewer_identity: "other-reviewer" }),
  );
  const out = await service.invoke(handoff);
  assert.equal(out.classification, T.TRANSPORT_IDENTITY_CONFLICT);
});

test("14 executor == reviewer fails closed at prepare and at response", async () => {
  const { service, handoff, transport } = await setup((request) =>
    responseFor(request, "PASS", { reviewer_identity: handoff.executor_identity }, { reviewer_identity: handoff.executor_identity }),
  );
  const prepared = await service.prepare({ ...handoff, requested_reviewer_identity: handoff.executor_identity });
  assert.equal(prepared.classification, T.TRANSPORT_IDENTITY_CONFLICT);
  const out = await service.invoke(handoff);
  assert.equal(out.classification, T.TRANSPORT_IDENTITY_CONFLICT);
  assert.equal(transport.calls.length, 1);
});

test("15 repeated result ingestion and invoke are idempotent", async () => {
  const { service, handoff, transport, env } = await setup();
  const first = await service.invoke(handoff);
  const second = await service.invoke(handoff);
  const third = await service.ingestTransportResponse(handoff, first.transport_response);
  assert.equal(second.idempotent_replay, true);
  assert.equal(third.classification, T.TRANSPORT_RESULT_RETURNED);
  assert.equal(transport.calls.length, 1);
  assert.equal((await env.store.listReviewTransportResponses()).length, 1);
  assert.equal((await env.store.listReviewResults()).length, 1);
});

test("16 prior attempt PREPARED only => safe deterministic retry allowed", async () => {
  const { service, handoff, transport } = await setup();
  const prepared = await service.prepare(handoff);
  assert.equal(prepared.classification, T.TRANSPORT_PREPARED);
  const out = await service.invoke(handoff);
  assert.equal(out.classification, T.TRANSPORT_RESULT_RETURNED);
  assert.equal(transport.calls.length, 1);
  assert.equal(out.transport_request.transport_request_id, prepared.transport_request.transport_request_id);
});

test("17 prior INVOKED unknown => AMBIGUOUS, no replay", async () => {
  const { service, handoff, transport, env } = await setup();
  const prepared = await service.prepare(handoff);
  const id = prepared.transport_request.transport_request_id;
  await env.store.putReviewTransportAttempt(id, {
    ...prepared.transport_attempt,
    invocation_state: "INVOKED",
    classification: T.TRANSPORT_INVOKED,
    started_at: "2026-09-03T22:01:00Z",
  });
  const out = await service.invoke(handoff);
  assert.equal(out.classification, T.AMBIGUOUS_REVIEW_PROVIDER_INVOCATION);
  assert.equal(out.outcome, "BLOCKED");
  assert.equal(transport.calls.length, 0);
});

test("18 secret material never persists in request/response/evidence", async () => {
  const secret = "sk-syntheticsecretvalue123456";
  const a = await setup();
  const blockedPrepare = await a.service.prepare({ ...a.handoff, api_key: secret });
  assert.equal(blockedPrepare.classification, T.TRANSPORT_BLOCKED);
  assert.equal((await a.env.store.listReviewTransportRequests()).length, 0);
  assert.ok(!JSON.stringify(blockedPrepare).includes(secret));

  const b = await setup((request) => responseFor(request, "PASS", {}, { findings: [`leaked ${secret}`] }));
  const out = await b.service.invoke(b.handoff);
  assert.equal(out.classification, T.TRANSPORT_BLOCKED);
  assert.ok(!JSON.stringify(out).includes(secret));
  assert.equal((await b.env.store.listReviewTransportResponses()).length, 0);
  assert.equal((await b.env.store.listReviewResults()).length, 0);
});

test("20 authority_claim != none => TRANSPORT_BLOCKED", async () => {
  const { service, handoff } = await setup((request) =>
    responseFor(request, "PASS", { authority_claim: "human_approval" }),
  );
  const out = await service.invoke(handoff);
  assert.equal(out.classification, T.TRANSPORT_BLOCKED);
  assert.equal(out.outcome, "BLOCKED");
});

test("21 stale HEAD A result cannot satisfy HEAD B", async () => {
  const ctx = await setup();
  const outA = await ctx.service.invoke(ctx.handoff);
  assert.equal(outA.review.validated_verdict, "PASS");
  const requestedB = await ctx.automation.requestReview({
    execution_id: ctx.execution.execution_id,
    implementation_head_sha: HEAD_B,
    requested_reviewer_identity: REVIEWER_ID,
    reviewer_class: REVIEWER_CLASS,
  });
  const reused = await ctx.service.ingestTransportResponse(
    requestedB.review_handoff,
    outA.transport_response,
  );
  assert.notEqual(reused.classification, T.TRANSPORT_RESULT_RETURNED);
  assert.equal(reused.outcome, "BLOCKED");
  assert.equal((await ctx.env.store.listReviewResults()).length, 1);
});

test("adapter bridges dispatchReview v1.6 through transport", async () => {
  const env = tempEnv();
  const { task, execution } = await reviewReady(env);
  const transport = new FakeTransport((request) => responseFor(request));
  const adapter = new ReviewerTransportAdapter({ store: env.store, transport, clock: env.clock });
  const automation = new ReviewerAutomation({ store: env.store, reviewerAdapter: adapter, clock: env.clock });
  const out = await automation.dispatchReview({
    execution_id: execution.execution_id,
    implementation_head_sha: HEAD_A,
    requested_reviewer_identity: REVIEWER_ID,
    reviewer_class: REVIEWER_CLASS,
  });
  assert.equal(out.classification, REVIEW.REVIEW_RESULT_ACCEPTED);
  assert.equal(out.validated_verdict, "PASS");
  assert.equal(transport.calls.length, 1);
  assert.equal((await env.store.getTask(task.task_id)).state, "REVIEWED");
});

// --- Real local process transport (fake provider executable) ---

function writeProviderScript(dir) {
  const script = path.join(dir, "provider.js");
  fs.writeFileSync(
    script,
    `"use strict";
const fs = require("node:fs");
const [requestPath, resultPath, mode, extra] = process.argv.slice(2);
const request = JSON.parse(fs.readFileSync(requestPath, "utf8"));
function response(verdict, findings) {
  return {
    schema_version: "1.7-reviewer-transport",
    document_kind: "review_transport_response",
    transport_request_id: request.transport_request_id,
    review_id: request.review_id,
    reviewed_head_sha: request.implementation_head_sha,
    reviewer_identity: request.requested_reviewer_identity,
    reviewer_class: request.provider,
    provider: request.provider,
    process_exit_code: 0,
    process_completed: true,
    provider_invocation_id: request.transport_request_id,
    submitted_at: "2026-09-03T22:05:00Z",
    authority_claim: "none",
    review_result: {
      schema_version: "1.6-reviewer-automation",
      document_kind: "review_result",
      review_id: request.review_id,
      mission_id: request.mission_id,
      task_id: request.task_id,
      execution_id: request.execution_id,
      contract_id: request.contract_id,
      contract_hash: request.contract_hash,
      reviewed_head_sha: request.implementation_head_sha,
      reviewer_identity: request.requested_reviewer_identity,
      reviewer_class: request.provider,
      provider: request.provider,
      verdict: verdict || "PASS",
      findings: findings || [],
      qualifications: [],
      tests_or_evidence_considered: ["process-transport"],
      submitted_at: "2026-09-03T22:05:00Z",
      authority_claim: "none",
    },
  };
}
if (mode === "pass") fs.writeFileSync(resultPath, JSON.stringify(response()));
else if (mode === "stdout-pass") process.stdout.write(JSON.stringify(response()));
else if (mode === "malformed") process.stdout.write("not json {");
else if (mode === "missing") {}
else if (mode === "nonzero") { fs.writeFileSync(resultPath, JSON.stringify(response())); process.exit(3); }
else if (mode === "sleep") setTimeout(() => fs.writeFileSync(resultPath, JSON.stringify(response())), 5000);
else if (mode === "huge") process.stdout.write("x".repeat(100000));
else if (mode === "both") {
  fs.writeFileSync(resultPath, JSON.stringify(response("PASS")));
  process.stdout.write(JSON.stringify(response("REQUEST_CHANGES")));
}
else if (mode === "argv-echo") fs.writeFileSync(resultPath, JSON.stringify(response("PASS", [String(extra)])));
else if (mode === "env-check") {
  const findings = [
    "marker=" + String(process.env.ALLOWED_MARKER || "absent"),
    "secret_present=" + String(Boolean(process.env.FAKE_SECRET)),
  ];
  fs.writeFileSync(resultPath, JSON.stringify(response("PASS", findings)));
}
`,
    "utf8",
  );
  return script;
}

async function processSetup(mode, transportOptions = {}, extraArg) {
  const env = tempEnv();
  const { task, execution } = await reviewReady(env);
  const automation = new ReviewerAutomation({ store: env.store, clock: env.clock });
  const requested = await automation.requestReview({
    execution_id: execution.execution_id,
    implementation_head_sha: HEAD_A,
    requested_reviewer_identity: REVIEWER_ID,
    reviewer_class: REVIEWER_CLASS,
  });
  const script = writeProviderScript(env.rootDir);
  const args = [script, "{requestPath}", "{resultPath}", mode];
  if (extraArg !== undefined) args.push(extraArg);
  const transport = new ProcessReviewerTransport({
    command: process.execPath,
    args,
    timeoutMs: 5000,
    ...transportOptions,
  });
  const service = new ReviewerTransport({
    store: env.store,
    transport,
    reviewerAutomation: automation,
    clock: env.clock,
  });
  return { env, task, execution, automation, handoff: requested.review_handoff, transport, service };
}

test("19 process argv passed without shell interpolation", async () => {
  const marker = path.join(os.tmpdir(), `jetro-v17-shell-${Date.now()}`);
  const malicious = `$(touch ${marker}); echo pwned && \`touch ${marker}\``;
  const { service, handoff, transport } = await processSetup("argv-echo", {}, malicious);
  const out = await service.invoke(handoff);
  assert.equal(out.classification, T.TRANSPORT_RESULT_RETURNED);
  assert.deepEqual(out.review.findings, [malicious]);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(transport.calls[0].shell, false);
});

test("process transport: file result and stdout result both work", async () => {
  for (const mode of ["pass", "stdout-pass"]) {
    const { service, handoff } = await processSetup(mode);
    const out = await service.invoke(handoff);
    assert.equal(out.classification, T.TRANSPORT_RESULT_RETURNED, mode);
    assert.equal(out.review.validated_verdict, "PASS", mode);
    assert.ok(Number.isInteger(out.evidence.stdout_bytes));
    assert.ok(!("stdout" in out.evidence));
  }
});

test("process transport: malformed, missing, non-zero, multiple outputs fail closed", async () => {
  const cases = [
    ["malformed", T.TRANSPORT_RESULT_INVALID],
    ["missing", T.TRANSPORT_RESULT_INVALID],
    ["nonzero", T.TRANSPORT_PROVIDER_FAILED],
    ["both", T.TRANSPORT_RESULT_INVALID],
  ];
  for (const [mode, expected] of cases) {
    const { service, handoff } = await processSetup(mode);
    const out = await service.invoke(handoff);
    assert.equal(out.classification, expected, mode);
    assert.equal(out.outcome, "BLOCKED", mode);
  }
});

test("process transport: real timeout kills provider", async () => {
  const { service, handoff } = await processSetup("sleep", { timeoutMs: 150 });
  const out = await service.invoke(handoff, { timeoutMs: 150 });
  assert.equal(out.classification, T.TRANSPORT_TIMEOUT);
  assert.equal(out.evidence.timed_out, true);
});

test("process transport: bounded stdout/stderr capture", async () => {
  const { service, handoff } = await processSetup("huge", { maxOutputBytes: 1024 });
  const out = await service.invoke(handoff);
  assert.equal(out.classification, T.TRANSPORT_RESULT_INVALID);
  assert.ok(out.evidence.stdout_bytes > 1024);
  assert.ok(!JSON.stringify(out.evidence).includes("x".repeat(100)));
});

test("18b process env allowlist: allowed passes, secret-like never reaches child or artifacts", async () => {
  const canary = "synthetic-env-canary-value";
  const { service, handoff, env } = await processSetup("env-check", {
    parentEnv: { ...process.env, ALLOWED_MARKER: "yes", FAKE_SECRET: canary },
    envAllowlist: ["ALLOWED_MARKER", "FAKE_SECRET"],
  });
  const out = await service.invoke(handoff);
  assert.equal(out.classification, T.TRANSPORT_RESULT_RETURNED);
  assert.deepEqual(out.review.findings, ["marker=yes", "secret_present=false"]);
  const artifacts = JSON.stringify({
    out,
    requests: await env.store.listReviewTransportRequests(),
    attempts: await env.store.listReviewTransportAttempts(),
    responses: await env.store.listReviewTransportResponses(),
  });
  assert.ok(!artifacts.includes(canary));
});
