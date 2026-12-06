import { isDeepStrictEqual } from "node:util";

// The host supplies credentials, schema validation and private durable storage.
export const OPERATIONS = [
  "getReview",
  "requestReviewResponse",
  "requestReviewAgentAssessment",
  "getReviewAgentAssessment",
  "claimReviewAssessment",
  "heartbeatReviewAssessment",
  "completeReviewAssessment",
  "getReviewAssessmentFinding",
  "respondReviewAssessmentFinding",
  "reassessReviewAssessmentFinding",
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
    if (!step.etag) throw new Error("Refetch current ETag before writing.");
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
    if (previous?.response) return globalThis.structuredClone(previous.response);
    const response = await call(op, step.input, {
      etag: step.etag,
      idempotencyKey: step.idempotencyKey,
      signal,
    });
    journal[label].response = response;
    await persist(globalThis.structuredClone(journal));
    return response;
  }
  const currentReview = async (reviewId, revisionId) => {
    const current = await read("getReview", { reviewId });
    if (current.data.workspaceId !== workspaceId || current.data.revisionId !== revisionId)
      throw new Error("Select the exact current Review in the explicitly granted workspace.");
    return current;
  };
  return {
    async human(input) {
      const current = await currentReview(input.reviewId, input.target.reviewVersionId);
      const request = (await write("human-request", "requestReviewResponse", input, current)).data;
      return { outcome: "awaiting_human", request };
    },
    async requestAgent({ reviewId, revisionId, assignedAgentId = null }) {
      const current = await currentReview(reviewId, revisionId);
      return (
        await write(
          "agent-request",
          "requestReviewAgentAssessment",
          { reviewId, revisionId, assignedAgentId },
          current,
        )
      ).data;
    },
    async assess({ requestId, inspect }) {
      const current = await read("getReviewAgentAssessment", { requestId });
      const claimed = (await write("claim", "claimReviewAssessment", { requestId }, current)).data;
      const run = claimed.request.currentRun;
      if (Date.parse(run.leaseDeadline) <= Date.now())
        throw new Error("Lease expired. Refetch status and request an authorized retry.");
      const lease = {
        requestId,
        runId: run.id,
        generation: run.generation,
        leaseToken: claimed.leaseToken,
      };
      const renewed = (
        await write("heartbeat", "heartbeatReviewAssessment", lease, {
          etag: `"${run.id}:v${run.version}"`,
        })
      ).data;
      const submission =
        journal.result?.step.input.submission ??
        (await inspect(claimed.request.target, {
          leaseDeadline: renewed.currentRun.leaseDeadline,
          signal,
        }));
      if (Date.parse(renewed.currentRun.leaseDeadline) <= Date.now() && !journal.result)
        throw new Error("Lease expired during inspection. Request an authorized retry.");
      const result = (
        await write(
          "result",
          "completeReviewAssessment",
          { ...lease, submission },
          {
            etag: `"${renewed.currentRun.id}:v${renewed.currentRun.version}"`,
          },
        )
      ).data;
      return { result, humanAcceptance: "not_established" };
    },
    async respond({ findingId, body, revisionId, evidence = [], available = false }) {
      const finding = await read("getReviewAssessmentFinding", { findingId, limit: 25 });
      const response = (
        await write(
          "response",
          "respondReviewAssessmentFinding",
          {
            findingId,
            body,
            revisionId: revisionId ?? finding.data.reviewVersionId,
            outcome: available ? "remediation_reported" : "evidence_unavailable",
            evidence,
          },
          finding,
        )
      ).data;
      return { outcome: "unresolved", response };
    },
    async reassess({
      findingId,
      assessmentResultId = null,
      body,
      evidence = [],
      resolved = false,
    }) {
      const finding = await read("getReviewAssessmentFinding", { findingId, limit: 25 });
      return (
        await write(
          "reassessment",
          "reassessReviewAssessmentFinding",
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
  };
}
