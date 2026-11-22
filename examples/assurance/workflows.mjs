import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";

// Portable host-side examples. call returns { data, etag } with the HTTP envelope
// unwrapped once. The host supplies credentials, discovery, validation and storage.
export const OPERATIONS = [
  "getChange",
  "getChangeRevision",
  "getChangeExpectations",
  "snapshotChangeExpectations",
  "attachProjectEvidence",
  "prepareChangeReview",
  "requestAssessment",
  "requestAgentAssessment",
  "getAgentAssessment",
  "claimAssessment",
  "heartbeatAssessment",
  "completeAssessment",
  "getAssessmentFinding",
  "respondAssessmentFinding",
  "reassessAssessmentFinding",
  "publishChangeRevision",
  "getReleaseCandidate",
  "getReleaseCandidateProvenance",
  "evaluateReleaseCandidate",
  "explainReleaseCandidate",
];

export function createWorkflows({ call, workspaceId, intent, journal = {}, persist, signal }) {
  if (!workspaceId || !intent || typeof persist !== "function")
    throw new Error("Explicit workspace, intent and private durable journal required.");
  const read = async (op, input) => {
    signal?.throwIfAborted();
    return call(op, input, { signal });
  };
  async function write(label, op, input, current = {}) {
    signal?.throwIfAborted();
    const previous = journal[label];
    const step = {
      op,
      // Keep the exact JSON wire intent stable across process restarts.
      input: JSON.parse(JSON.stringify(input)),
      // Canonical record ETag when this read exposes version but no HTTP header.
      etag:
        previous?.step.etag ??
        current.etag ??
        (current.data?.id && Number.isSafeInteger(current.data.version)
          ? `"${current.data.id}:v${current.data.version}"`
          : undefined),
      idempotencyKey: `${intent}:${label}`,
    };
    if (step.etag === undefined) delete step.etag;
    if (!step.etag && op !== "attachProjectEvidence")
      throw new Error("Refetch current ETag before writing.");
    if (previous && !isDeepStrictEqual(previous.step, step))
      throw new Error("Changed intent requires a new journal and key.");
    // Save intent before dispatch. An uncertain outcome replays identical bytes,
    // ETag and key; never persist these lease-bearing receipts in a repository.
    if (!previous) {
      journal[label] = { step };
      try {
        await persist(globalThis.structuredClone(journal));
      } catch (error) {
        delete journal[label];
        throw error;
      }
    }
    if (previous?.response && previous.response.data.state !== "link_pending")
      return globalThis.structuredClone(previous.response);
    const response = await call(op, step.input, {
      etag: step.etag,
      idempotencyKey: step.idempotencyKey,
      signal,
    });
    journal[label].response = response;
    await persist(globalThis.structuredClone(journal));
    return response;
  }
  const change = async (changeId) => {
    const current = await read("getChange", { changeId });
    if (current.data.initialWorkspaceId !== workspaceId)
      throw new Error("Select the explicitly granted Change workspace.");
    return current;
  };
  return {
    async publishEvidence({ target, title, result = "unknown", report }) {
      await change(target.changeId);
      return (
        await write("evidence", "attachProjectEvidence", {
          context: { type: "change_set", id: target.changeId },
          targets: target.materials,
          title,
          result,
          ...(report ? { report } : {}),
        })
      ).data;
    },
    async prepare({ changeId, revisionId, selected = [], targets = [] }) {
      await change(changeId);
      const revision = (
        await read("getChangeRevision", { changeId, revisionId, compositionVersion: 2 })
      ).data;
      const preview = (await read("getChangeExpectations", { changeId, revisionId })).data;
      const snapshot = (
        await write(
          "snapshot",
          "snapshotChangeExpectations",
          { changeId, revisionId, previewSha256: preview.sha256 },
          await change(changeId),
        )
      ).data;
      const prepared = (
        await write(
          "prepare",
          "prepareChangeReview",
          { changeId, revisionId, snapshotId: snapshot.id, selected, targets },
          await change(changeId),
        )
      ).data;
      if (prepared.state !== "prepared" || !prepared.receipt)
        throw new Error("Preparation pending: replay this exact intent; do not invent a receipt.");
      const receipt = prepared.receipt;
      return {
        prepared,
        target: {
          version: revision.version === 2 ? "change_assessment_v2" : "change_assessment_v1",
          ...(revision.version === 2
            ? {
                selectedSourceKeys: revision.sourceVector.map((source) =>
                  createHash("sha256")
                    .update(JSON.stringify([source.provider, source.providerRepositoryId]))
                    .digest("hex"),
                ),
              }
            : {}),
          changeId,
          changeRevision: receipt.changeRevision,
          requirementsSnapshot: receipt.expectationSnapshot,
          requirements: receipt.requirements.map(({ id, revisionId, sha256, kind }) => ({
            id,
            revisionId,
            sha256,
            kind,
          })),
          supportingRevisions: receipt.selected,
          materials: receipt.targets.length
            ? receipt.targets
            : revision.sourceVector.map((source) => ({
                resource: { type: "source_snapshot", id: source.integrated.id },
                revisionId: source.integrated.id,
                sha256: source.integrated.sha256,
              })),
        },
      };
    },
    async human({ target, consequence }) {
      const request = (
        await write(
          "human-request",
          "requestAssessment",
          {
            changeId: target.changeId,
            revisionId: target.changeRevision.id,
            snapshotId: target.requirementsSnapshot.id,
            ...(target.selectedSourceKeys ? { selectedSourceKeys: target.selectedSourceKeys } : {}),
            requirements: target.requirements,
            supportingRevisions: target.supportingRevisions,
            materials: target.materials,
            consequence,
          },
          await change(target.changeId),
        )
      ).data;
      return { outcome: "awaiting_human", request };
    },
    async requestAgent({ target, assignedAgentId = null }) {
      return (
        await write(
          "agent-request",
          "requestAgentAssessment",
          { target, assignedAgentId },
          await change(target.changeId),
        )
      ).data;
    },
    async assess({ requestId, inspect }) {
      const current = await read("getAgentAssessment", { requestId });
      const claimed = (await write("claim", "claimAssessment", { requestId }, current)).data;
      const run = claimed.request.currentRun;
      if (Date.parse(run.leaseDeadline) <= Date.now())
        throw new Error(
          "Lease expired: refetch status and request an authorized retry; never reuse this lease.",
        );
      const lease = {
        requestId,
        runId: run.id,
        generation: run.generation,
        leaseToken: claimed.leaseToken,
      };
      const runEtag = { etag: `"${run.id}:v${run.version}"` };
      const renewed = (await write("heartbeat", "heartbeatAssessment", lease, runEtag)).data;
      // inspect is an explicitly supplied host function, never evaluated reviewer
      // prose. Keep it shorter than the returned lease or renew in the host.
      const submission = await inspect(claimed.request.target, {
        leaseDeadline: renewed.currentRun.leaseDeadline,
        signal,
      });
      const result = (
        await write(
          "result",
          "completeAssessment",
          { ...lease, submission },
          { etag: `"${renewed.currentRun.id}:v${renewed.currentRun.version}"` },
        )
      ).data;
      return {
        outcome: result.state === "satisfied" ? "assessed" : "unresolved",
        result,
        humanAcceptance: "not_established",
      };
    },
    async respond({ findingId, body, target, evidence = [], available = false }) {
      const finding = await read("getAssessmentFinding", { findingId, limit: 25 });
      const response = (
        await write(
          "response",
          "respondAssessmentFinding",
          {
            findingId,
            body,
            outcome: available ? "remediation_reported" : "evidence_unavailable",
            target: target ?? finding.data.originalTarget,
            evidence,
          },
          finding,
        )
      ).data;
      return { outcome: "unresolved", response };
    },
    async remediate({ changeId, sourceVector }) {
      // Caller has already made an authorized local correction and captured exact
      // snapshots. This example performs no Git/provider writes or CI execution.
      return (
        await write(
          "source-correction",
          "publishChangeRevision",
          { changeId, compositionVersion: 2, sourceVector },
          await change(changeId),
        )
      ).data;
    },
    async reassess({ findingId, assessmentResultId, body, evidence = [], resolved = false }) {
      const finding = await read("getAssessmentFinding", { findingId, limit: 25 });
      return (
        await write(
          "reassessment",
          "reassessAssessmentFinding",
          {
            findingId,
            responseId: finding.data.latestResponseId,
            assessmentResultId,
            body,
            evidence,
            outcome: resolved ? "resolved" : "unresolved",
          },
          finding,
        )
      ).data;
    },
    async readiness({ candidateId }) {
      const candidate = await read("getReleaseCandidate", { candidateId, compositionVersion: 2 });
      const provenance = (await read("getReleaseCandidateProvenance", { candidateId })).data;
      const evaluation = (
        await write(
          "readiness",
          "evaluateReleaseCandidate",
          { candidateId, candidateSha256: candidate.data.sha256 },
          candidate,
        )
      ).data;
      const explanation = (
        await read("explainReleaseCandidate", { candidateId, evaluationId: evaluation.id })
      ).data;
      return {
        outcome: evaluation.outcome,
        evaluation,
        explanation,
        provenance,
        deploymentAuthority: "unavailable",
      };
    },
  };
}
