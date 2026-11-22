export type DraftContentType = "markdown" | "html" | "plain_text" | "source_code";
export type RequestedContentType = DraftContentType | "auto";
export type JsonObject = Record<string, unknown>;
export type InteractionState =
  | "draft"
  | "active"
  | "waiting_for_human"
  | "waiting_for_agent"
  | "completed"
  | "rejected"
  | "canceled"
  | "expired"
  | "failed";
export type InteractionResourceType =
  | "repository"
  | "pull_request"
  | "document"
  | "draft_review"
  | "form"
  | "research_study"
  | "knowledge_brain"
  | "web_app_review";
export type InteractionResourceFilterType =
  | InteractionResourceType
  | "project"
  | "tracker"
  | "review_package"
  | "project_review_session"
  | "source_snapshot";
export type InteractionResource = { type: InteractionResourceType; id: string };
export type InteractionContent = JsonObject & {
  title: string;
  subtitle?: string | null;
  summary?: string | null;
  body?: string | null;
  blocks?: JsonObject[];
  actions?: JsonObject[];
  links?: { label: string; resource: InteractionResource; id?: string }[];
  images?: {
    url: string;
    contentType: "image/png" | "image/jpeg" | "image/webp" | "image/avif";
    width: number;
    height: number;
    alt: string;
  }[];
};
export type InteractionRevisionRequest =
  | InteractionContent
  | {
      content: InteractionContent;
      priorRevisionId?: string;
      addressedFeedbackIds?: string[];
    };
export type InteractionRevision = JsonObject & {
  id: string;
  revisionNumber: number;
  content: InteractionContent | null;
  proposalFingerprint: string;
  priorRevisionId?: string | null;
  addressedFeedbackIds?: string[];
  revisionDiff?: JsonObject | null;
};
export type Interaction = JsonObject & {
  id: string;
  state: InteractionState;
  version: number;
  resource: InteractionResource;
  currentRevisionId: string;
  revisions?: InteractionRevision[];
  createdAt?: string;
  updatedAt?: string;
};
export type InteractionListPage = {
  data: Interaction[];
  nextCursor: string | null;
};
export type InteractionDecisionOutcome =
  | "abstain"
  | "conflict"
  | "approve"
  | "reject"
  | "acknowledge"
  | "choose"
  | "answer"
  | "comment"
  | "request_revision"
  | "snooze";
export type InteractionAgentDecisionReceipt = {
  aggregate?: {
    state: "pending" | "approved" | "rejected" | "expired" | "unsatisfiable";
    approvals: number;
    required: number;
    completedSteps: number;
    totalSteps: number;
  } | null;
  id: string;
  interactionId: string;
  revisionId: string;
  actionId: string;
  proposalFingerprint: string;
  semanticAction: string;
  outcome: InteractionDecisionOutcome;
  decidedAt: string;
  expiresAt: string | null;
  terminalState: string;
  purged: boolean;
  contentPurgedAt: string | null;
};
export type InteractionDecisionPolling = {
  approval?: NonNullable<InteractionAgentDecisionReceipt["aggregate"]>;
  complete: boolean;
  timedOut?: boolean;
  retryAfterMs: number | null;
};
export type InteractionFulfillmentStatus =
  | "received"
  | "started"
  | "completed"
  | "failed"
  | "unknown";
export type InteractionFulfillmentEvidence = JsonObject;
export type InteractionFulfillmentReport = JsonObject & {
  id: string;
  interactionId: string;
  decisionId: string;
  revisionId: string;
  actionId: string;
  proposalFingerprint: string;
  status: InteractionFulfillmentStatus;
  reportingAgent: { type: "agent"; id: string };
  evidence: InteractionFulfillmentEvidence | null;
  reportedAt: string;
  contentPurgeAfter: string | null;
  contentPurgedAt: string | null;
  selfReported: true;
  verified: false;
};
export type InteractionFulfillment = {
  current: InteractionFulfillmentReport | null;
  history: InteractionFulfillmentReport[];
};
export type InteractionFulfillmentReportResult = {
  outcome: "recorded" | "replayed";
  report: InteractionFulfillmentReport;
  current: InteractionFulfillmentReport;
  interaction: Interaction;
};
export type DraftReviewMode = "draft";
export type ReviewConsensusFeedbackSignal =
  | "agree"
  | "object"
  | "blocker"
  | "needs_clarification"
  | "addressed";
export type ReviewConsensusState =
  | "pending"
  | "accepted_for_change"
  | "blocked"
  | "needs_owner_decision"
  | "rejected"
  | "out_of_scope"
  | "applied"
  | "resolved";
export type ReviewConsensusDecision = "accepted_for_change" | "rejected" | "out_of_scope" | "clear";
export type ReviewConsensusRuleMode =
  | "owner_decides"
  | "no_open_blockers"
  | "n_of_m"
  | "required_reviewers";

export type ReviewConsensusRule = {
  enabled?: boolean;
  mode?: ReviewConsensusRuleMode;
  agreementThreshold?: number;
  minResponseCount?: number;
  requiredReviewerIds?: string[];
  requiredReviewerCondition?:
    | "all_required_agree"
    | "no_required_objects"
    | "owner_plus_one_required_agrees"
    | "threshold_no_blockers";
  objectionPolicy?: "block" | "owner_decision" | "ignore";
  blockersBlock?: boolean;
  ownerOverrideAllowed?: boolean;
  countOwnerAgreement?: boolean;
  countAgentSignals?: boolean;
  autoApplyAcceptedThreads?: boolean;
  staleOnNewActivity?: boolean;
  decisionPollCompletion?: "closed" | "threshold";
  updatedAt?: string | null;
  updatedByViewerId?: string | null;
};

export type ReviewConsensusThreadConsensus = {
  state?: ReviewConsensusState;
  actionable?: boolean;
  source?: string;
  reason?: string;
  stale?: boolean;
  acceptedByRule?: boolean;
  acceptedByOverride?: boolean;
  overrideDecision?: Exclude<ReviewConsensusDecision, "clear"> | null;
  appliedRevisions?: JsonObject[];
  requiredReviewerStatus?: JsonObject;
};

export type ReviewConsensusCounts = {
  pending?: number;
  acceptedForChange?: number;
  blocked?: number;
  needsOwnerDecision?: number;
  rejected?: number;
  outOfScope?: number;
  applied?: number;
  resolved?: number;
};

export type ReviewConsensusStateResult = {
  ok: true;
  consensusRule: ReviewConsensusRule | null;
  counts: ReviewConsensusCounts;
  filesWithActionableThreads: string[];
  filesWithBlockedThreads: string[];
  agentReady: boolean;
};

export type DraftFileInput = {
  path: string;
  content: string;
  contentType: DraftContentType;
  fileId?: string | undefined;
};

export type DraftReviewFile = {
  id: string;
  path: string;
  displayName?: string | null;
  contentType: DraftContentType;
  currentRevisionId?: string | null;
  createdAt?: string;
  updatedAt?: string;
};

export type DraftReviewFileRevision = {
  fileRevisionId: string;
  fileId: string;
  path: string;
  contentType: DraftContentType;
  contentHash: string;
  sizeBytes: number;
  createdAt?: string;
};

export type DraftReviewRevision = {
  id: string;
  revisionNumber: number;
  label?: string | null;
  origin?: string;
  summary?: string | null;
  createdAt?: string;
  files: DraftReviewFileRevision[];
};

export type DraftReviewGitBaseMetadata = {
  provider: "github";
  owner: string;
  repo: string;
  ref?: string | null;
  sha?: string | null;
  path?: string | null;
  metadata?: JsonObject | null;
};

export type DraftReviewShareAudience = "anyone" | "user";

export type DraftReviewShareLink = {
  id: string;
  audience?: DraftReviewShareAudience;
  url?: string | null;
  shareUrl?: string | null;
  recipient?: string | null;
  createdAt?: string;
  revokedAt?: string | null;
  expiresAt?: string | null;
};

export type DraftReviewAccessGrant = {
  id: string;
  recipient?: string | null;
  email?: string | null;
  userId?: string | null;
  createdAt?: string;
  revokedAt?: string | null;
};

export type DraftReviewSession = {
  id: string;
  title: string;
  mode?: DraftReviewMode;
  description?: string | null;
  sourceType?: string;
  status?: string;
  visibility?: string;
  reviewUrl: string;
  createdAt?: string;
  updatedAt?: string;
  files: DraftReviewFile[];
  latestRevision: DraftReviewRevision | null;
  gitBase?: DraftReviewGitBaseMetadata | null;
};

export type DraftThreadComment = {
  id?: string | number;
  author?: string | null;
  authorLogin?: string | null;
  agentAlias?: string | null;
  bodyMarkdown?: string | null;
  body?: string | null;
  createdAt?: string;
  updatedAt?: string;
};

export type DraftThread = {
  id: string;
  fileId: string | null;
  filePath: string;
  status: "open" | "resolved";
  anchorStatus?: string | null;
  blockId?: string | null;
  nodeType?: string | null;
  sourceLineStart?: number | null;
  sourceLineEnd?: number | null;
  selectedText?: string | null;
  prefixText?: string | null;
  suffixText?: string | null;
  feedbackSignals?: JsonObject[];
  feedbackSummary?: JsonObject | null;
  consensus?: ReviewConsensusThreadConsensus | null;
  comments: DraftThreadComment[];
  latestRevision?: {
    id: string;
    revisionNumber: number;
    fileRevisionId: string | null;
  } | null;
  createdAt?: string;
  updatedAt?: string;
};

export type DraftReviewLiveEventType =
  | "comment.created"
  | "reply.created"
  | "comment.edited"
  | "comment.resolved"
  | "comment.reopened"
  | "thread.status_changed"
  | "draft.status_changed"
  | "revision.created"
  | "draft.rebased"
  | "feedback_signal.changed"
  | "feedback.marked_addressed"
  | "draft.deleted";

export type DraftReviewLiveEvent = {
  id: string;
  type: DraftReviewLiveEventType;
  createdAt: string;
  payload: Record<string, unknown>;
  thread: DraftThread | null;
};

export type TrackedFile = {
  path: string;
  fileId?: string | undefined;
  contentType: DraftContentType;
  contentHash: string;
  sizeBytes: number;
};

export type SessionMetadata = {
  version: 1;
  reviewSessionId: string;
  reviewUrl: string;
  baseUrl: string;
  rootPath: string;
  trackedFiles: TrackedFile[];
  source: string[];
  createdAt: string;
  lastSyncedAt: string;
  lastKnownRevision: number | null;
};

export type ReviewRef =
  | { kind: "draft" | "preview" | "package" | "snapshot" | "guide"; id: string }
  | {
      kind: "pr";
      provider: "github" | "azure_devops";
      owner: string;
      repo: string;
      projectName?: string;
      prNumber: number;
    }
  | {
      kind: "branch";
      provider: "github" | "azure_devops";
      owner: string;
      repo: string;
      projectName?: string;
      branchRef: string;
    };
export type ReviewCollaboration = {
  reading?: {
    fileScope?: "auto" | "documents" | "all";
    revisionView?: "auto" | "document" | "changes";
    formPreview?: "auto" | "preview" | "on_demand";
    syncCodeComments?: boolean;
  };
  polls?: boolean;
  consensus?: { enabled?: boolean; rule?: ReviewConsensusRule; gate?: JsonObject };
};
