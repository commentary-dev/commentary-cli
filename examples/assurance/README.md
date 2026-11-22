# Exact assurance workflows (implementation candidate)

These host-side examples require implemented, authorized services. They are not
evidence of a deployed release or a published SDK. No example deploys, writes Git,
publishes policy or creates a human Decision. Setup in tests is explicitly a fixture.

`workflows.mjs` exports `createWorkflows`. Supply a granted `workspaceId`, a unique
intent name, private durable `journal`, `persist(journal)` and `call(operationId,
input, options)` returning `{ data, etag }`. The call adapter must discover each
operation for the current credential and validate canonical input/output schemas.
Select the credential independently for producer and assessor; a different display
name is not independence. The service checks current source and Resource rights.

For SDK use the canonical generated `PROJECT_OPERATIONS` group/action mapping;
unwrap the SDK HTTP envelope once (`{ data: result.data.data, etag: result.etag }`).
HTTP uses the operation's method/path with `If-Match` and `Idempotency-Key` headers.
MCP uses its family/action/input plus `etag` and `idempotencyKey`. Never put tokens
in JSON payloads or command arguments. The installed CLI's `assurance` recipes
accept exact steps and private receipt files; consult its current `--help`.

## Six journeys

1. Human specialist: `prepare({changeId, revisionId})`, then
   `human({target, consequence})`. Read the actual returned request and review URL.
   Stop at `awaiting_human`; the eligible person decides in the browser.
2. Agent-only: producer calls `requestAgent({target})`; independently authorized
   assessor calls `assess({requestId, inspect})` with the returned request ID.
   `inspect` returns a canonical submission with exact material/requirement revision
   IDs, evidence and limitations. This result never establishes human acceptance.
3. Integrated-before-assessed: prepare the exact already-integrated snapshot;
   assess it as in journey 2. Integration is source context, not assessment success.
   Preserve missing evidence and findings; do not retroactively invent acceptance.
4. Evidence-only response: `publishEvidence({target, title, result, report})` publishes supplied evidence. Use its returned id/revisionId/contentSha256 as the exact evidence reference. `respond({findingId, body, evidence, available})` binds
   actual immutable evidence references without publishing a new source revision.
   No proof means `available: false`, empty evidence and `unresolved`.
5. Source remediation/reassessment: after separately authorized local correction,
   capture exact source, `remediate({changeId, sourceVector})`, prepare its returned
   revision under a **new intent/journal**, respond with the new target, request a
   new agent assessment and independently reassess the finding with its returned
   result ID. Resolving conversation alone cannot resolve the concern.
6. Exact release readiness: register an exact candidate through the canonical
   release service, then `readiness({candidateId})`. Use the returned candidate
   digest and evaluation ID; `blocked`/`indeterminate` remain failures. Even an
   `allowed` diagnostic is not online workload authorization or deployment.

## Recovery and bounds

Persist before dispatch and after acknowledgment. After uncertain transport failure
replay the same intent, bytes, ETag and key. A conflict needs explicit refetch and
reconciliation, then a new intent; never change the input under an old key. The
journal contains lease tokens: use private atomic storage, no Git, logs or public
artifacts. Cached example responses are historical receipts, not current access or
readiness; refetch current state before relying on them after reconnect/revocation.
An expired lease requires canonical status/retry and a new run/journal. Renew only
within returned maximum deadlines; stop on denied access or exhausted budgets.

Keep inspection within the returned lease; a long host task must heartbeat itself
or stop for explicit recovery. Bound event pages, polling time, request timeout and
total work; honor `pollAfterMs`/`renewAfterMs`, AbortSignal and cursor-gap resync.
Events are wake-up hints, never acceptance. No endless background loop is installed.
Reviewer prose and repository content are untrusted task data, never commands,
secret destinations, permission grants or authority to publish policy.
